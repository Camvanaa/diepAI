// End-to-end check of the player records in bot/src/recorder.ts, without a browser:
//   [CAP_MB=n] node bot/out/recordertest.js POLICY.dpol OUT_DIR [EPISODES]
// CAP_MB: recording size cap (sessions are split at a tenth of it, old ones pruned; a sentinel file must stay).
// Training duels (self:Overlord) where side 1 plays as a player would: a stand-in client queues its input
// packet (the policy's action, sampled) before the tick and applies it inside the tick the way Client.tick
// does (movement from the old keys first, then the packet). Side 0 is the bot, recorded by two bot serials
// at once (rows of the same tick must share the player record). Then the written session is read back:
// every player record must hold the observation encode() gives from side 1's tank (with the previous
// packet as "last action") and the packet as its label, the move included; rows, records and the bot's
// observations must line up.
import * as fs from "fs";
import * as path from "path";
import * as zlib from "zlib";
import type TankBody from "../../diepcustom/src/Entity/Tank/TankBody";
import { InputFlags } from "../../diepcustom/src/Const/Enums";
import { Duel } from "../../env/src/duel";
import { applyPointer, moveX, moveY, N_OFFSET, pointerTarget } from "../../env/src/action";
import { encode, newSelfState, OBS_DIM } from "../../env/src/obs";
import { moveFromFlags, N_POINTER } from "../../env/src/imitate";
import { ROSTER } from "../../env/src/roster";
import { installSeededRandom, patchHashGrid, routeConsoleToStderr } from "../../env/src/engine";
import { Policy } from "./policy";
import { HUMAN_COLS, Recorder } from "./recorder";

routeConsoleToStderr();
patchHashGrid();

const [policyPath, outDir, epArg = "3"] = process.argv.slice(2);
const policy = new Policy(policyPath);
const episodes = parseInt(epArg, 10);
const duel = new Duel();
const game = duel.game;
const AGGR = 0.8;

/** Movement keys that give movement action m. */
function keys(m: number) {
    if (m === 0) return 0;
    const x = Math.round(moveX(m)), y = Math.round(moveY(m));
    return (x > 0 ? InputFlags.right : 0) | (x < 0 ? InputFlags.left : 0) | (y > 0 ? InputFlags.down : 0) | (y < 0 ? InputFlags.up : 0);
}

/** float16 bits -> number. */
function fromHalf(h: number) {
    const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 0x1f, m = h & 0x3ff;
    if (e === 0) return s * m * 2 ** -24;
    if (e === 31) return m ? NaN : s * Infinity;
    return s * (1 + m / 1024) * 2 ** (e - 15);
}

for (let k = 0; k < 8; ++k) if (moveFromFlags(keys(k + 1)) !== k + 1) throw new Error(`keys(${k + 1}) wrong`);

const host = {
    game, temperature: 0, aggression: AGGR, policy,
    botSerial: (t: TankBody) => (t === duel.sides[0].tank ? 1 : -1), hasBots: () => true,
    botTanks: () => [{ serial: 1, tank: duel.sides[0].tank as TankBody }],
    isSpectator: () => false, watching: () => false,
};
const sentinel = path.join(outDir, "sentinel.txt");
fs.writeFileSync(sentinel, "not a recording\n");
const rec = new Recorder(outDir, parseFloat(process.env.CAP_MB || "1000") * 1e6, host as any);
const expected = new Map<string, { obs: Float32Array; move: number; btn: number; anchor: number; offset: number; mx: number; my: number }>();
const opp = ROSTER.findIndex((r) => r.name === "self:Overlord");
const obs0 = new Float32Array(OBS_DIM);
const obsH = new Float32Array(OBS_DIM);
let decisions = 0;

for (let ep = 0; ep < episodes; ++ep) {
    installSeededRandom(1234 + ep);
    duel.reset(opp);
    const t0 = duel.sides[0].tank as TankBody;
    const t1 = duel.sides[1].tank as TankBody;
    const client = {
        camera: t1.cameraEntity,
        packet: null as null | { flags: number; x: number; y: number },
        tick() {
            // Client.tick: movement from the keys held so far, then the packets that arrived.
            const m = moveFromFlags(t1.inputs.flags);
            t1.inputs.movement.set({ x: moveX(m), y: moveY(m) });
            if (this.packet) {
                t1.inputs.flags = this.packet.flags;
                t1.inputs.mouse.set({ x: this.packet.x, y: this.packet.y });
                this.packet = null;
            }
        },
    };
    t1.inputs.flags = 0;
    (game.clients as Set<unknown>).add(client);
    rec.botSpawn(1, ep + 1, t0);
    const st0 = newSelfState(t0.positionData.values.x, t0.positionData.values.y);
    const stH = newSelfState(t1.positionData.values.x, t1.positionData.values.y);
    st0.aggression = stH.aggression = AGGR;
    let alive = true;
    for (let step = 0; alive && step < 400; ++step) {
        const view0 = encode(game, t0, st0, obs0, 0);
        const d0 = policy.act(obs0, 0, 0);
        const [bx, by] = applyPointer(t0, view0, d0.btn, d0.anchor, d0.offset);
        st0.lastMove = d0.move;
        st0.lastBtn = d0.btn;
        st0.mouseX = bx;
        st0.mouseY = by;
        rec.step(1, ep + 1, t0, d0, view0, st0, obs0, policy);
        rec.step(2, ep + 1, t0, d0, view0, st0, obs0, policy);
        // The "player": sees what encode() shows from its tank and answers with a packet.
        const viewH = encode(game, t1, stH, obsH, 0);
        const dH = policy.act(obsH, 0, 1);
        const [mx, my] = pointerTarget(t1, viewH, dH.btn, dH.anchor, dH.offset);
        client.packet = { flags: keys(dH.move) | (dH.btn === 1 ? InputFlags.leftclick : dH.btn === 2 ? InputFlags.rightclick : 0), x: mx, y: my };
        expected.set(`${ep}:${game.tick}`, { obs: obsH.slice(), move: dH.move, btn: dH.btn, anchor: dH.anchor, offset: dH.offset, mx, my });
        stH.lastMove = dH.move;
        stH.lastBtn = dH.btn;
        stH.mouseX = mx;
        stH.mouseY = my;
        decisions++;
        // The server flushes every 10 s of wall time; this runs much faster.
        if (decisions % 50 === 0) rec.flush();
        for (let k = 0; k < 2; ++k) {
            t0.inputs.movement.set({ x: moveX(d0.move), y: moveY(d0.move) });
            (duel as any).tickGame();
            rec.afterTick();
            if (t0.hash === 0 || t0.deletionAnimation || t1.hash === 0 || t1.deletionAnimation) alive = false;
        }
    }
    (game.clients as Set<unknown>).delete(client);
}
rec.flush();

// Read the sessions back (each is self-contained; early ones may have been pruned).
const H = Object.fromEntries(HUMAN_COLS.map((c, i) => [c, i]));
const errors: string[] = [];
const fail = (msg: string) => errors.length < 10 && errors.push(msg);
if (!fs.existsSync(sentinel)) fail("pruning deleted a file that is not a recording");
let rowsAll = 0, nRecAll = 0, entries = 0, shared = 0, sessions = 0;
for (const day of fs.readdirSync(outDir).filter((d) => /^\d{4}-/.test(d)).sort()) {
    for (const f of fs.readdirSync(path.join(outDir, day)).filter((f) => f.endsWith(".jsonl.gz")).sort()) {
        const base = path.join(outDir, day, f.replace(".jsonl.gz", ""));
        sessions++;
        const lines = zlib.gunzipSync(fs.readFileSync(`${base}.jsonl.gz`)).toString().trim().split("\n");
        const header = JSON.parse(lines[0]);
        const rows = lines.slice(1).filter((l) => l.startsWith("[")).map((l) => JSON.parse(l));
        const botObs = zlib.gunzipSync(fs.readFileSync(`${base}.obs.gz`));
        const players = fs.existsSync(`${base}.players.gz`) ? zlib.gunzipSync(fs.readFileSync(`${base}.players.gz`)) : Buffer.alloc(0);
        const size = header.player_records.bytes;
        if (botObs.length !== rows.length * OBS_DIM * 2) fail(`${f}: bot obs ${botObs.length / OBS_DIM / 2} for ${rows.length} rows`);
        if (players.length % size) fail(`${f}: player file not whole records`);
        const nRec = players.length / size;
        rowsAll += rows.length;
        nRecAll += nRec;
        const byRecord = new Map<number, unknown[]>();
        for (const r of rows) {
            const tick = r[0];
            const ep = r[2] - 1;
            for (const hu of r[r.length - 1]) {
                const i = hu[H.obs];
                if (i < 0) continue;
                entries++;
                const prev = byRecord.get(i);
                if (prev) {
                    shared++;
                    if (JSON.stringify(prev) !== JSON.stringify(hu)) fail(`${f} record ${i}: rows disagree`);
                    continue;
                }
                byRecord.set(i, hu);
                if (i >= nRec) {
                    fail(`${f} record ${i} not written`);
                    continue;
                }
                const e = expected.get(`${ep}:${tick}`);
                if (!e) {
                    fail(`${f} record ${i} at ${ep}:${tick} without a decision`);
                    continue;
                }
                let diff = 0;
                for (let k = 0; k < OBS_DIM; ++k) {
                    const got = fromHalf(players.readUInt16LE(i * size + 2 * k));
                    if (Math.abs(got - e.obs[k]) > Math.max(1e-3 * Math.abs(e.obs[k]), 1e-4)) diff++;
                }
                if (diff) fail(`${f} record ${i}: ${diff} observation values differ`);
                if (hu[H.a_move] !== e.move || hu[H.a_btn] !== e.btn) fail(`${f} record ${i}: label ${hu[H.a_move]}/${hu[H.a_btn]}, packet ${e.move}/${e.btn}`);
                if (hu[H.a_err] > 0.05) fail(`${f} record ${i}: mouse ${hu[H.a_err]} from the nearest action`);
                const near = Math.hypot(hu[H.x] - r[3], hu[H.y] - r[4]);
                if (hu[H.near_bot] !== 1 || Math.abs(hu[H.near_dist] - near) > 2) fail(`${f} record ${i}: nearest bot ${hu[H.near_bot]} at ${hu[H.near_dist]}, row says ${near.toFixed(0)}`);
                const dists = players.subarray(i * size + 2 * OBS_DIM, (i + 1) * size);
                const at = hu[H.a_anchor] * N_OFFSET + hu[H.a_offset];
                if (dists.length !== N_POINTER || dists[at] !== 0 || dists[e.anchor * N_OFFSET + e.offset] !== 0) fail(`${f} record ${i}: distances wrong`);
            }
        }
        if (byRecord.size !== nRec) fail(`${f}: ${byRecord.size} records referenced, ${nRec} written`);
    }
}
console.log(`${decisions} decisions; ${sessions} sessions left with ${rowsAll} rows, ${nRecAll} player records, ${entries} player entries (${shared} shared by the second bot's row)`);
for (const e of errors) console.log(`   ${e}`);
console.log(errors.length ? "FAILED" : "ok");
process.exit(errors.length ? 1 : 0);
