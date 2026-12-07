// Dataset for a learned enemy-position module: training-engine duels, every decision of each policy side.
//   [SEED=n] [TEMP=t] [OPP_POLICY=b.dpol] [OPP_TEMP=t] node bot/out/beliefdata.js OUT_PREFIX POLICY.dpol "opp1,opp2,..." EPISODES
// Opponents cycle through the roster names; "self:Overlord" is played by OPP_POLICY (default POLICY) and
// then both sides are recorded. Scripted opponents get their mouse clamped to their own screen box, as
// the game server does for players (Client.ts), so the box constraint holds for every recorded enemy.
// NO_CLAMP=1 only counts scripted mice off their own screen (the training engine as it is).
// DUEL_AMBUSH=1 adds the drone-lane Overlords (ambush-push/feint[-x]:Overlord).
// FLEET=1: POLICY (and OPP_POLICY) are Overlord fleet-layout models and play the Overlord class in fleet mode, as in
// training. BELIEF=file.dbel: Overlords on BELIEF_SIDES=0|1|01 (default 01) use that learned position (duel.ts).
// AGGR=0.8 fixes aggression; FINISH=1 applies the live finish-off override on policy Overlords.
// RECORD_SIDE0=1 keeps only the learner's view even against another policy.
// OUT_PREFIX.obs: float16 [n][OBS_DIM] observations as the policy saw them (fleet: their first OBS_DIM values);
// OUT_PREFIX.lab: float32 [n][LAB].
import * as fs from "fs";
import type TankBody from "../../diepcustom/src/Entity/Tank/TankBody";
import { finishOff } from "../../env/src/action";
import { BeliefNet } from "../../env/src/beliefnet";
import { Done, Duel } from "../../env/src/duel";
import { FLEET, X_DIM } from "../../env/src/fleet";
import { OBS_DIM, mouseExtents } from "../../env/src/obs";
import { addAmbushScenarios, ROSTER } from "../../env/src/roster";
import { installSeededRandom, patchHashGrid, routeConsoleToStderr } from "../../env/src/engine";
import { Policy } from "./policy";

routeConsoleToStderr();
patchHashGrid();
const seed = parseInt(process.env.SEED || "7", 10);
installSeededRandom(seed);
if (process.env.DUEL_AMBUSH === "1") addAmbushScenarios();

/** episode, side, tick, self x/y, enemy x/y/vx/vy, enemy mouse x/y, enemy flags, enemy on screen, enemy tank id,
 *  arena half, enemy mouse half extents w/h, enemy hp fraction, opponent roster id */
export const LAB = ["ep", "side", "t", "sx", "sy", "ex", "ey", "evx", "evy", "emx", "emy", "eflags", "evis", "etank", "half", "ew", "eh", "ehp", "opp"];

const [prefix, policyPath, oppsArg, epArg = "20"] = process.argv.slice(2);
const policy = new Policy(policyPath);
const oppPolicy = process.env.OPP_POLICY ? new Policy(process.env.OPP_POLICY) : policy;
const temp = parseFloat(process.env.TEMP || "0");
const oppTemp = parseFloat(process.env.OPP_TEMP ?? process.env.TEMP ?? "0");
const episodes = parseInt(epArg, 10);
const opps = oppsArg.split(",").map((n) => {
    const i = ROSTER.findIndex((r) => r.name === n);
    if (i < 0) throw new Error(`unknown opponent ${n}`);
    return i;
});

const duel = new Duel();
const fleet = process.env.FLEET === "1";
const aggression = Number(process.env.AGGR ?? "-1");
const finish = process.env.FINISH === "1";
const side0Only = process.env.RECORD_SIDE0 === "1";
if (!Number.isFinite(aggression) || (aggression !== -1 && (aggression < 0 || aggression > 1))) {
    throw new Error("AGGR must be -1 (random) or a value in [0, 1]");
}
duel.fleet = fleet;
duel.fixedAggression = aggression;
const beliefSides = process.env.BELIEF_SIDES ?? "01";
if (process.env.BELIEF) {
    if (!/^(0|1|01)$/.test(beliefSides)) throw new Error("BELIEF_SIDES must be 0, 1 or 01");
    duel.belief = new BeliefNet(process.env.BELIEF);
    duel.beliefSides = [beliefSides.includes("0"), beliefSides.includes("1")];
}
const obs = [new Float32Array(OBS_DIM + (fleet ? X_DIM : 0)), new Float32Array(OBS_DIM + (fleet ? X_DIM : 0))];
const act = new Int32Array(8);
const rew = new Float32Array(2);
const fObs = fs.openSync(prefix + ".obs", "w");
const fLab = fs.openSync(prefix + ".lab", "w");
const half16 = new Uint16Array(OBS_DIM);
const lab = new Float32Array(LAB.length);
const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);

function toHalf(v: number) {
    f32[0] = v;
    const x = u32[0];
    const sign = (x >>> 16) & 0x8000;
    let e = ((x >>> 23) & 0xff) - 127 + 15;
    const m = x & 0x7fffff;
    if (e <= 0) return sign;
    if (e >= 31) return sign | 0x7c00;
    // round to nearest
    let h = sign | (e << 10) | (m >>> 13);
    if (m & 0x1000) h++;
    return h;
}

function record(ep: number, side: number, start: number) {
    const o = obs[side];
    for (let i = 0; i < OBS_DIM; ++i) half16[i] = toHalf(o[i]);
    fs.writeSync(fObs, new Uint8Array(half16.buffer));
    const me = duel.sides[side].tank as TankBody;
    const en = duel.sides[1 - side].tank as TankBody;
    const [w, h] = mouseExtents(en.cameraEntity.cameraData.values.FOV);
    const a = duel.game.arena.arenaData.values;
    const hp = en.healthData.values;
    lab.set([ep, side, duel.game.tick - start, me.positionData.values.x, me.positionData.values.y,
        en.positionData.values.x, en.positionData.values.y, en.velocity.x, en.velocity.y,
        en.inputs.mouse.x, en.inputs.mouse.y, en.inputs.flags, o[28], en.currentTank as number,
        (a.rightX - a.leftX) / 2, w, h, hp.maxHealth > 0 ? hp.health / hp.maxHealth : 0, duel.opp]);
    fs.writeSync(fLab, new Uint8Array(lab.buffer));
}

let rows = 0, clamped = 0, scriptedTicks = 0;
const t0 = Date.now();
const ol = FLEET.findIndex((f) => f.name === "Overlord");
function decision(side: number, pol: Policy, temperature: number) {
    const d = pol.act(obs[side], 0, temperature);
    const { st, view } = duel.sides[side];
    // Both external seats are Overlords in this generator.
    if (finish && view && finishOff(st, view, duel.game.tick)) {
        d.btn = 2; d.anchor = 1; d.offset = 0;
    }
    return d;
}
for (let ep = 0; ep < episodes; ++ep) {
    duel.reset(opps[ep % opps.length], ol, ol);
    const start = duel.game.tick;
    const s1 = duel.sides[1];
    const ctrl = s1.ctrl;
    if (ctrl) {
        const tick = ctrl.tick.bind(ctrl);
        ctrl.tick = (self, enemy, game) => {
            tick(self, enemy, game);
            const cam = self.cameraEntity.cameraData.values;
            const [w, h] = mouseExtents(cam.FOV);
            const m = self.inputs.mouse;
            const x = Math.max(cam.cameraX - w, Math.min(cam.cameraX + w, m.x));
            const y = Math.max(cam.cameraY - h, Math.min(cam.cameraY + h, m.y));
            scriptedTicks++;
            if (x !== m.x || y !== m.y) clamped++;
            if (process.env.NO_CLAMP !== "1") m.set({ x, y });
        };
    }
    const external = duel.opponentExternal;
    for (;;) {
        duel.observe(0, obs[0], 0);
        const d0 = decision(0, policy, temp);
        act.set([d0.move, d0.btn, d0.anchor, d0.offset], 0);
        record(ep, 0, start);
        rows++;
        if (external) {
            duel.observe(1, obs[1], 0);
            const d1 = decision(1, oppPolicy, oppTemp);
            act.set([d1.move, d1.btn, d1.anchor, d1.offset], 4);
            if (!side0Only) {
                record(ep, 1, start);
                rows++;
            }
        }
        if (duel.step(act, 0, 4, rew) !== Done.No) break;
    }
    if ((ep + 1) % 10 === 0) console.error(`${ep + 1}/${episodes} episodes, ${rows} rows, ${(rows / ((Date.now() - t0) / 1000)).toFixed(0)} rows/s`);
}
fs.closeSync(fObs);
fs.closeSync(fLab);
fs.writeFileSync(prefix + ".json", JSON.stringify({ obs_dim: OBS_DIM, lab: LAB, rows, episodes, policy: policyPath,
    opp_policy: process.env.OPP_POLICY ?? policyPath, temp, opp_temp: oppTemp, opps: oppsArg.split(","), fleet,
    seed, aggression, finish, side0_only: side0Only, belief: process.env.BELIEF ?? null,
    belief_sides: process.env.BELIEF ? beliefSides : null,
    scripted_mouse_clamped: scriptedTicks ? clamped / scriptedTicks : 0 }, null, 1));
console.error(`done: ${rows} rows; scripted mouse outside its own screen ${(100 * clamped / (scriptedTicks || 1)).toFixed(1)}% of ticks (clamped)`);
