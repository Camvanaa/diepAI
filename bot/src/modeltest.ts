// Checks bot_model (PLAN 11.30): the model library and how recordings attribute rows and kills to models.
//   node bot/out/modeltest.js POLICY.dpol WORK_DIR
// Library: names and lookups (no paths from the query), cached loads, and rejected files (truncated, an
// inner layer narrower than the spec says, a NaN weight). Recorder: a switch between two bot decisions
// followed by a kill and a switch back must log the new model before the kill; a switch while no bot is
// in the game must be logged once a bot plays again.
import * as fs from "fs";
import * as path from "path";
import * as zlib from "zlib";
import type TankBody from "../../diepcustom/src/Entity/Tank/TankBody";
import { Duel } from "../../env/src/duel";
import { encode, newSelfState, OBS_DIM } from "../../env/src/obs";
import { ROSTER } from "../../env/src/roster";
import { installSeededRandom, patchHashGrid, routeConsoleToStderr } from "../../env/src/engine";
import { ModelLibrary } from "./bot";
import { Policy } from "./policy";
import { Recorder } from "./recorder";

routeConsoleToStderr();
patchHashGrid();

const [policyPath, work] = process.argv.slice(2);
const errors: string[] = [];
const check = (ok: boolean, what: string) => ok || errors.push(what);
const throws = (fn: () => unknown) => {
    try {
        fn();
        return false;
    } catch {
        return true;
    }
};

// --- library -------------------------------------------------------------------------------
const dir = path.join(work, "models");
fs.mkdirSync(dir, { recursive: true });
const good = fs.readFileSync(policyPath);
const len = good.readUInt32LE(4);
const header = JSON.parse(good.toString("utf8", 8, 8 + len));
/** The good file with a changed header (same length padding is not needed: the header length is rewritten). */
function withHeader(h: unknown, data = good.subarray(8 + len)) {
    const json = Buffer.from(JSON.stringify(h), "utf8");
    const out = Buffer.alloc(8 + json.length + data.length);
    out.write("DPOL", 0, "latin1");
    out.writeUInt32LE(json.length, 4);
    json.copy(out, 8);
    Buffer.from(data).copy(out, 8 + json.length);
    return out;
}
fs.copyFileSync(policyPath, path.join(dir, "current.dpol"));
fs.copyFileSync(policyPath, path.join(dir, "snap_00830.0M.dpol"));
fs.copyFileSync(policyPath, path.join(dir, "teach980M.dpol"));
fs.writeFileSync(path.join(dir, "truncated.dpol"), good.subarray(0, 8 + len + 4000));
const narrow = JSON.parse(JSON.stringify(header));
narrow.tensors["offset.0.weight"].shape = [narrow.tensors["offset.0.weight"].shape[0], narrow.tensors["offset.0.weight"].shape[1] - 1];
fs.writeFileSync(path.join(dir, "narrow.dpol"), withHeader(narrow));
const nanData = Buffer.from(good.subarray(8 + len));
nanData.writeFloatLE(NaN, 4 * header.tensors["btn.weight"].offset);
fs.writeFileSync(path.join(dir, "nan.dpol"), withHeader(header, nanData));
fs.writeFileSync(path.join(dir, ".hidden.dpol"), good);
fs.writeFileSync(path.join(dir, "current.dpol.new"), good);

const def = new Policy(path.join(dir, "current.dpol"));
const lib = new ModelLibrary(dir, "current.dpol");
const names = lib.list().map((e) => e.name);
check(JSON.stringify(names) === JSON.stringify(["830M", "nan", "narrow", "teach980M", "truncated"]), `list ${JSON.stringify(names)}`);
for (const q of ["830", "830M", "830m", "snap_00830.0M", "snap_00830.0M.dpol", "SNAP_00830.0M.DPOL"]) check(lib.find(q)?.name === "830M", `find ${q}`);
for (const q of ["", "8", "../snap_00830.0M", "models/snap_00830.0M.dpol", "current", "hidden", "/etc/passwd"]) check(lib.find(q) === null, `find '${q}' should fail`);
check(lib.find("teach980")?.name === "teach980M", "find teach980");
const e830 = lib.find("830")!;
const p830 = lib.load(e830, def);
check(p830.name === "830M" && lib.load(e830, def) === p830, "load 830M (cached)");
for (const bad of ["truncated", "narrow", "nan"]) check(throws(() => lib.load(lib.find(bad)!, def)), `${bad} must be rejected`);

// --- recorder attribution ----------------------------------------------------------------
const duel = new Duel();
const game = duel.game;
const A = def;
const B = lib.load(lib.find("teach980")!, def);
const host = {
    game, temperature: 0, aggression: 0.8, policy: A, bots: true,
    botSerial: (t: TankBody) => (t === duel.sides[0].tank ? 1 : -1), hasBots() {
        return this.bots;
    },
    botTanks: () => [{ serial: 1, tank: duel.sides[0].tank as TankBody }],
    isSpectator: () => false, watching: () => false,
};
const recDir = path.join(work, "rec");
fs.mkdirSync(recDir, { recursive: true });
const rec = new Recorder(recDir, 1e9, host as any);
installSeededRandom(7);
duel.reset(ROSTER.findIndex((r) => r.name === "self:Overlord"));
const t0 = duel.sides[0].tank as TankBody;
const t1 = duel.sides[1].tank as TankBody;
(game.clients as Set<unknown>).add({ camera: t1.cameraEntity, tick() {} });
rec.botSpawn(1, 1, t0);
const st = newSelfState(t0.positionData.values.x, t0.positionData.values.y);
const obs = new Float32Array(OBS_DIM);
const decide = (n: number) => {
    for (let i = 0; i < n; ++i) {
        const view = encode(game, t0, st, obs, 0);
        const d = host.policy.act(obs, 0, 0);
        rec.step(1, 1, t0, d, view, st, obs, host.policy);
        for (let k = 0; k < 2; ++k) {
            (duel as any).tickGame();
            rec.afterTick();
        }
    }
};
decide(5);
host.policy = B; // bot_model between two decisions ...
rec.death(t1, t0); // ... a kill before the bot decides again ...
host.policy = A; // ... and back
decide(3);
host.bots = false; // no bot in the game (bot_remove), then a switch and a death between players
host.policy = B;
rec.death(t1, t1);
host.bots = true;
decide(3);
rec.flush(true);

const files = fs.readdirSync(path.join(recDir, fs.readdirSync(recDir)[0]));
const jsonl = files.find((f) => f.endsWith(".jsonl.gz"))!;
const day = fs.readdirSync(recDir)[0];
const lines = zlib.gunzipSync(fs.readFileSync(path.join(recDir, day, jsonl))).toString().trim().split("\n").map((l) => JSON.parse(l));
check(lines[0].model === A.name, `header model ${lines[0].model}`);
// The model in force for every row and event, replayed from the policy events.
let cur = lines[0].model;
const seq: string[] = [];
for (const l of lines.slice(1)) {
    if (Array.isArray(l)) seq.push(`row:${cur}`);
    else if (l.ev === "policy") {
        cur = l.model;
        seq.push(`policy:${cur}`);
    } else if (l.ev === "death") seq.push(`death:${cur}`);
}
const compact = seq.filter((s, i) => s !== seq[i - 1]).join(" ");
const want = `row:${A.name} policy:${B.name} death:${B.name} policy:${A.name} row:${A.name} policy:${B.name} row:${B.name}`;
check(compact === want, `sequence\n  got  ${compact}\n  want ${want}`);

if (errors.length) {
    console.log(`FAILED:\n${errors.join("\n")}`);
    process.exit(1);
}
console.log(`ok: ${names.length} models listed, lookups and rejections as expected; recording ${compact}`);
