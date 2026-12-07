// Simulation worker: N duels in one process, driven by the Python learner over stdin/stdout.
//
// Python -> worker: int32 header [cmd, shapingPerMille, maxTicks, 0], then
//   cmd 1 STEP : int32[E][9] = learner action (4), opponent action (4), next opponent id
//   cmd 2 RESET: int32[E]    = opponent id per env
//   cmd 3 QUIT
// worker -> Python (after STEP/RESET):
//   int32 [nExt, nTrunc, nInfo, E]; float32 r0[E], r1[E]; uint8 done[E], ext[E], pad to 4 bytes;
//   float32 obs0[E][OBS_DIM];
//   nExt   x (int32 env, float32 obs1[OBS_DIM])          opponent observations for external opponents
//   nTrunc x (int32 env, float32 finalObs0[OBS_DIM])     last observation before a timeout reset (bootstrap)
//   nInfo  x (int32 env, opp, outcome, ticks, float32 dealt, taken, hp0, hp1)
// Fleet mode (FLEET=1, env/src/fleet.ts): observations are OBS_DIM + X_DIM long, STEP rows are int32[11]
// (+ next learner class, next opponent class), RESET rows int32[3] (opponent id, learner class, opponent
// class) and info records end with int32 cls0, cls1. The handshake then has "fleet" and "info_ints".
// DUEL_AMBUSH=1 appends the drone-lane Overlords to the roster (roster.ts addAmbushScenarios); unset,
// the roster and handshake are as before. DUEL_EPISODE_SEEDS=1 (one env per worker, paired evaluation)
// reseeds the engine at every reset from SEED and the episode number.
import * as fs from "fs";
import { installSeededRandom, patchHashGrid, routeConsoleToStderr } from "./engine";
import { Done, Duel, FRAMESKIP, DEFAULT_MAX_TICKS } from "./duel";
import { OBS_DIM, S_DIM, T_MAX, F_DIM, N_TYPES } from "./obs";
import { ACTION_HEADS, N_BTN_FLEET } from "./action";
import { addAmbushScenarios, ROSTER } from "./roster";
import { fleetHello, X_DIM } from "./fleet";
import { BeliefNet } from "./beliefnet";

routeConsoleToStderr();
patchHashGrid();

const E = parseInt(process.env.N_ENVS || "4", 10);
const SEED = parseInt(process.env.SEED || "1", 10);
installSeededRandom(SEED);
if (process.env.DUEL_AMBUSH === "1") addAmbushScenarios();
// Envs of one worker share Math.random, so only a single env can replay an episode's seed exactly.
const EPISODE_SEEDS = process.env.DUEL_EPISODE_SEEDS === "1";
if (EPISODE_SEEDS && E !== 1) throw new Error("DUEL_EPISODE_SEEDS=1 needs N_ENVS=1");
let episodes = 0;
const FLEET = process.env.FLEET === "1";
const DIM = FLEET ? OBS_DIM + X_DIM : OBS_DIM;
const STEP_INTS = FLEET ? 11 : 9;
const RESET_INTS = FLEET ? 3 : 1;
const INFO_BYTES = FLEET ? 40 : 32;

const sleeper = new Int32Array(new SharedArrayBuffer(4));

function writeAll(bytes: Uint8Array, len: number) {
    let off = 0;
    while (off < len) {
        try {
            off += fs.writeSync(1, bytes, off, len - off);
        } catch (err: any) {
            if (err.code !== "EAGAIN") throw err;
            Atomics.wait(sleeper, 0, 0, 1);
        }
    }
}

function readExact(bytes: Uint8Array, len: number): boolean {
    let off = 0;
    while (off < len) {
        let n = 0;
        try {
            n = fs.readSync(0, bytes, off, len - off, null);
        } catch (err: any) {
            if (err.code === "EAGAIN") {
                Atomics.wait(sleeper, 0, 0, 1);
                continue;
            }
            if (err.code === "EOF") return false;
            throw err;
        }
        if (n === 0) return false;
        off += n;
    }
    return true;
}

const duels = Array.from({ length: E }, () => new Duel());
for (const d of duels) d.fleet = FLEET;
// BELIEF=file.dbel [BELIEF_SIDES=0|1|01]: the learned enemy position for the Overlord on those sides (duel.ts).
const BELIEF = process.env.BELIEF || "";
const BELIEF_SIDES = process.env.BELIEF_SIDES ?? "0";
if (BELIEF) {
    if (!/^(0|1|01)$/.test(BELIEF_SIDES)) throw new Error(`BELIEF_SIDES must be 0, 1 or 01, not ${BELIEF_SIDES}`);
    const net = new BeliefNet(BELIEF);
    for (const d of duels) {
        d.belief = net;
        d.beliefSides = [BELIEF_SIDES.includes("0"), BELIEF_SIDES.includes("1")];
    }
}
// Experiment only: BELIEF_SIDE1=other.dbel gives side 1 another learned position (A/B of two modules).
const BELIEF_SIDE1 = process.env.BELIEF_SIDE1 || "";
if (BELIEF_SIDE1) {
    if (!BELIEF || !BELIEF_SIDES.includes("1")) throw new Error("BELIEF_SIDE1 needs BELIEF with side 1 in BELIEF_SIDES");
    const net1 = new BeliefNet(BELIEF_SIDE1);
    for (const d of duels) d.belief1 = net1;
    process.stderr.write(`belief side 1: ${BELIEF_SIDE1}\n`);
}
// Experiment only: BELIEF_ORACLE=0|1 [BELIEF_ORACLE_SCALE=f, default 0] moves that learned-position side's estimate
// towards the true enemy position (duel.ts beliefOracle): how much a better learned position could be worth.
const ORACLE = process.env.BELIEF_ORACLE ?? "";
const ORACLE_SCALE = parseFloat(process.env.BELIEF_ORACLE_SCALE ?? "0");
if (ORACLE) {
    if (!/^[01]$/.test(ORACLE) || !BELIEF || !BELIEF_SIDES.includes(ORACLE) || !Number.isFinite(ORACLE_SCALE)) {
        throw new Error("BELIEF_ORACLE must be a BELIEF_SIDES side (0 or 1) and BELIEF_ORACLE_SCALE a number");
    }
    for (const d of duels) {
        d.beliefOracle = +ORACLE;
        d.beliefOracleScale = ORACLE_SCALE;
    }
    process.stderr.write(`belief oracle: side ${ORACLE}, scale ${ORACLE_SCALE}\n`);
}
// Evaluation can fix the aggression index of both sides (train/evaluate.py --aggression) and the share
// of episodes that start with the agent pinned against a wall (--corner).
const AGGRESSION = parseFloat(process.env.DUEL_AGGRESSION ?? "");
if (Number.isFinite(AGGRESSION)) for (const d of duels) d.fixedAggression = AGGRESSION;
const CORNER = parseFloat(process.env.DUEL_CORNER ?? "");
if (Number.isFinite(CORNER)) for (const d of duels) d.cornerChance = CORNER;
const PARTIAL_HP = parseFloat(process.env.DUEL_PARTIAL_HP ?? "");
if (Number.isFinite(PARTIAL_HP)) for (const d of duels) d.partialHpChance = PARTIAL_HP;

const hello: Record<string, unknown> = {
    type: "hello",
    version: 1,
    obs_dim: DIM,
    s_dim: S_DIM,
    t_max: T_MAX,
    f_dim: F_DIM,
    n_types: N_TYPES,
    heads: FLEET ? [ACTION_HEADS[0], N_BTN_FLEET, ACTION_HEADS[2], ACTION_HEADS[3]] : ACTION_HEADS,
    frameskip: FRAMESKIP,
    max_ticks: DEFAULT_MAX_TICKS,
    n_envs: E,
    roster: ROSTER.map((s) => ({ name: s.name, tank: s.tank, ctrl: s.ctrl, group: s.group })),
};
if (BELIEF) hello.belief = { file: BELIEF, sides: BELIEF_SIDES };
if (ORACLE) hello.belief_oracle = { side: +ORACLE, scale: ORACLE_SCALE };
if (BELIEF_SIDE1) hello.belief_side1 = BELIEF_SIDE1;
if (Number.isFinite(PARTIAL_HP)) hello.partial_hp = PARTIAL_HP;
if (FLEET) {
    hello.x_dim = X_DIM;
    hello.info_ints = INFO_BYTES / 4;
    hello.fleet = fleetHello();
}
const helloBytes = Buffer.from(JSON.stringify(hello) + "\n", "utf8");
writeAll(helloBytes, helloBytes.length);

// Response buffer (max size: every env external, truncated and finished in the same step).
const flagBytes = (2 * E + 3) & ~3;
const fixedBytes = 16 + 8 * E + flagBytes + 4 * E * DIM;
const blockBytes = 4 + 4 * DIM;
const out = new ArrayBuffer(fixedBytes + 2 * E * blockBytes + INFO_BYTES * E);
const outF = new Float32Array(out);
const outI = new Int32Array(out);
const outU = new Uint8Array(out);
const truncStage = new ArrayBuffer(E * blockBytes);
const truncF = new Float32Array(truncStage);
const truncI = new Int32Array(truncStage);

const header = new Int32Array(4);
const headerU = new Uint8Array(header.buffer);
const stepIn = new Int32Array(E * STEP_INTS);
const stepInU = new Uint8Array(stepIn.buffer);
const resetIn = new Int32Array(E * RESET_INTS);
const resetInU = new Uint8Array(resetIn.buffer);
const rew = new Float32Array(2);
const infos: [number, ReturnType<Duel["info"]>][] = [];

function reset(i: number, opp: number, cls0: number, cls1: number) {
    if (EPISODE_SEEDS) installSeededRandom((Math.imul(SEED, 0x9e3779b1) ^ Math.imul(++episodes, 0x85ebca77)) >>> 0);
    if (FLEET) duels[i].reset(opp, cls0, cls1);
    else duels[i].reset(opp);
}

function respond(nTrunc: number) {
    const flags = 16 + 8 * E;
    const obs0 = fixedBytes / 4 - E * DIM;
    let nExt = 0;
    let cursor = fixedBytes;
    for (let i = 0; i < E; ++i) {
        const d = duels[i];
        d.observe(0, outF, obs0 + i * DIM);
        const ext = d.opponentExternal;
        outU[flags + E + i] = ext ? 1 : 0;
        if (ext) {
            outI[cursor / 4] = i;
            d.observe(1, outF, cursor / 4 + 1);
            cursor += blockBytes;
            nExt++;
        }
    }
    if (nTrunc) {
        outU.set(new Uint8Array(truncStage, 0, nTrunc * blockBytes), cursor);
        cursor += nTrunc * blockBytes;
    }
    for (const [env, info] of infos) {
        const b = cursor / 4;
        outI[b] = env;
        outI[b + 1] = info.opp;
        outI[b + 2] = info.outcome;
        outI[b + 3] = info.ticks;
        outF[b + 4] = info.dealt;
        outF[b + 5] = info.taken;
        outF[b + 6] = info.hp0;
        outF[b + 7] = info.hp1;
        if (FLEET) {
            outI[b + 8] = info.cls0 ?? -1;
            outI[b + 9] = info.cls1 ?? -1;
        }
        cursor += INFO_BYTES;
    }
    outI[0] = nExt;
    outI[1] = nTrunc;
    outI[2] = infos.length;
    outI[3] = E;
    writeAll(outU, cursor);
}

for (;;) {
    if (!readExact(headerU, 16)) break;
    const cmd = header[0];
    const shaping = header[1] / 1000;
    const maxTicks = header[2] > 0 ? header[2] : DEFAULT_MAX_TICKS;
    if (cmd === 3) break;
    for (const d of duels) {
        d.shapingWeight = shaping;
        d.maxTicks = maxTicks;
    }
    infos.length = 0;
    const flags = 16 + 8 * E;
    if (cmd === 2) {
        if (!readExact(resetInU, 4 * E * RESET_INTS)) break;
        for (let i = 0; i < E; ++i) {
            if (FLEET) reset(i, resetIn[3 * i], resetIn[3 * i + 1], resetIn[3 * i + 2]);
            else reset(i, resetIn[i], -1, -1);
            outF[4 + i] = 0;
            outF[4 + E + i] = 0;
            outU[flags + i] = 0;
        }
        respond(0);
    } else if (cmd === 1) {
        if (!readExact(stepInU, 4 * E * STEP_INTS)) break;
        let nTrunc = 0;
        for (let i = 0; i < E; ++i) {
            const d = duels[i];
            const base = i * STEP_INTS;
            const done = d.step(stepIn, base, base + 4, rew);
            outF[4 + i] = rew[0];
            outF[4 + E + i] = rew[1];
            outU[flags + i] = done;
            if (done !== Done.No) {
                infos.push([i, d.info()]);
                if (done === Done.Truncated) {
                    const b = (nTrunc * blockBytes) / 4;
                    truncI[b] = i;
                    d.observe(0, truncF, b + 1);
                    nTrunc++;
                }
                if (FLEET) reset(i, stepIn[base + 8], stepIn[base + 9], stepIn[base + 10]);
                else reset(i, stepIn[base + 8], -1, -1);
            }
        }
        respond(nTrunc);
    } else {
        process.stderr.write(`unknown command ${cmd}\n`);
        break;
    }
}
process.exit(0);
