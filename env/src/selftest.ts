// Local checks for the duel environment: plays episodes with a heuristic or random learner policy,
// validates observations and prints outcomes, speed and a determinism hash.
// Env: PATCH=0|1, SEED, EPISODES (per opponent), OPPS (comma-separated roster indices or "all"), POLICY=heuristic|random
import { installSeededRandom, patchHashGrid } from "./engine";
import { Done, Duel } from "./duel";
import { OBS_DIM, S_DIM, T_MAX, F_DIM, N_TYPES } from "./obs";
import { N_MOVE, N_BTN, N_ANCHOR, N_OFFSET, quantizeMove } from "./action";
import { ROSTER } from "./roster";

if (process.env.PATCH !== "0") patchHashGrid();
installSeededRandom(parseInt(process.env.SEED || "7", 10));
const EPISODES = parseInt(process.env.EPISODES || "2", 10);
const POLICY = process.env.POLICY || "heuristic";
const OPPS = !process.env.OPPS || process.env.OPPS === "all" ? ROSTER.map((_, i) => i) : process.env.OPPS.split(",").map(Number);

const duel = new Duel();
const obs = new Float32Array(OBS_DIM * 2);
const act = new Int32Array(9);
const rew = new Float32Array(2);
let hash = 2166136261;
const bits = new Uint32Array(obs.buffer);

function policy(o: Float32Array, base: number, out: Int32Array, at: number) {
    if (POLICY === "random") {
        out[at] = Math.floor(Math.random() * N_MOVE);
        out[at + 1] = Math.floor(Math.random() * N_BTN);
        out[at + 2] = Math.floor(Math.random() * N_ANCHOR);
        out[at + 3] = Math.floor(Math.random() * N_OFFSET);
        return;
    }
    const seen = o[base + 28] > 0.5;
    if (!seen) {
        out[at] = quantizeMove(-o[base + 4], -o[base + 5]);
        out[at + 1] = 0;
        out[at + 2] = 0;
        out[at + 3] = 0;
        return;
    }
    const dx = o[base + 29];
    const dy = o[base + 30];
    const dist = o[base + 31] * 1000;
    let ang = Math.atan2(dy, dx) + Math.PI / 2;
    if (dist > 1100) ang = Math.atan2(dy, dx);
    else if (dist < 600) ang = Math.atan2(dy, dx) + Math.PI;
    out[at] = quantizeMove(Math.cos(ang), Math.sin(ang));
    out[at + 1] = 1;
    out[at + 2] = 1;
    out[at + 3] = 0;
}

const typeCounts = new Float64Array(N_TYPES);
let obsChecked = 0;
let bad = 0;
let maxAbs = 0;

function check(o: Float32Array, base: number) {
    obsChecked++;
    for (let i = base; i < base + OBS_DIM; ++i) {
        const v = o[i];
        if (!Number.isFinite(v)) bad++;
        else if (Math.abs(v) > maxAbs) maxAbs = Math.abs(v);
    }
    for (let t = 0; t < T_MAX; ++t) {
        const tb = base + S_DIM + t * F_DIM;
        let s = 0;
        for (let k = 0; k < N_TYPES; ++k) {
            s += o[tb + k];
            typeCounts[k] += o[tb + k];
        }
        if (s > 1.0001) bad++;
    }
}

const results: Record<string, { w: number; l: number; d: number; ticks: number; dealt: number; taken: number }> = {};
const t0 = process.hrtime.bigint();
const tick0 = duel.game.tick;
let steps = 0;
for (const opp of OPPS) {
    const name = ROSTER[opp].name;
    const r = (results[name] = { w: 0, l: 0, d: 0, ticks: 0, dealt: 0, taken: 0 });
    for (let ep = 0; ep < EPISODES; ++ep) {
        duel.reset(opp);
        for (;;) {
            duel.observe(0, obs, 0);
            check(obs, 0);
            policy(obs, 0, act, 0);
            if (duel.opponentExternal) {
                duel.observe(1, obs, OBS_DIM);
                check(obs, OBS_DIM);
                policy(obs, OBS_DIM, act, 4);
            }
            for (let i = 0; i < OBS_DIM; i += 97) hash = Math.imul(hash ^ bits[i], 16777619) >>> 0;
            const done = duel.step(act, 0, 4, rew);
            steps++;
            if (done !== Done.No) {
                const info = duel.info();
                if (info.outcome > 0) r.w++;
                else if (info.outcome < 0) r.l++;
                else r.d++;
                r.ticks += info.ticks;
                r.dealt += info.dealt;
                r.taken += info.taken;
                break;
            }
        }
    }
}
const sec = Number(process.hrtime.bigint() - t0) / 1e9;
const ticks = duel.game.tick - tick0;
const rows = Object.entries(results).map(([name, r]) => `${name.padEnd(26)} W${r.w} L${r.l} D${r.d} avgTicks=${Math.round(r.ticks / EPISODES)} dealt=${Math.round(r.dealt / EPISODES)} taken=${Math.round(r.taken / EPISODES)}`);
console.log(rows.join("\n"));
const total = Object.values(results).reduce((a, r) => ({ w: a.w + r.w, l: a.l + r.l, d: a.d + r.d }), { w: 0, l: 0, d: 0 });
console.log(JSON.stringify({
    policy: POLICY,
    patch: process.env.PATCH !== "0",
    episodes: EPISODES * OPPS.length,
    ...total,
    steps,
    ticksPerSec: Math.round(ticks / sec),
    stepsPerSec: Math.round(steps / sec),
    obsChecked,
    badValues: bad,
    maxAbs: +maxAbs.toFixed(2),
    avgTokensPerObs: Array.from(typeCounts, (c) => +(c / obsChecked).toFixed(2)),
    hash: hash.toString(16),
}));
