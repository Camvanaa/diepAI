// A/B of the learned enemy-position module with an unchanged policy, in the training engine:
//   [SEED=n] [AGGR=0.8] node bot/out/beliefab.js POLICY.dpol BELIEF.dbel PAIRS [OPP=self:Overlord]
// Each pair plays the same seeded episode twice with the learned belief on side 0, then on side 1; the
// other side keeps the hand-made belief (obs.ts). Both sides argmax. Prints the learned side's score and
// the off-screen position error of both beliefs against the engine's truth.
import type TankBody from "../../diepcustom/src/Entity/Tank/TankBody";
import { BeliefNet, useBelief } from "../../env/src/beliefnet";
import { Done, Duel } from "../../env/src/duel";
import { installSeededRandom, patchHashGrid, routeConsoleToStderr } from "../../env/src/engine";
import { OBS_DIM } from "../../env/src/obs";
import { ROSTER } from "../../env/src/roster";
import { Policy } from "./policy";

routeConsoleToStderr();
patchHashGrid();
const [policyPath, beliefPath, pairsArg = "20", oppName = "self:Overlord"] = process.argv.slice(2);
const policy = new Policy(policyPath);
const net = new BeliefNet(beliefPath);
const pairs = parseInt(pairsArg, 10);
const seed = parseInt(process.env.SEED || "481027", 10);
const opp = ROSTER.findIndex((r) => r.name === oppName);
if (opp < 0 || ROSTER[opp].ctrl !== "external") throw new Error("OPP must be a policy opponent (self:Overlord)");
const duel = new Duel();
duel.fixedAggression = parseFloat(process.env.AGGR ?? "0.8");
const obs = [new Float32Array(OBS_DIM), new Float32Array(OBS_DIM)];
const mem = [net.newState(), net.newState()];
const act = new Int32Array(8);
const rew = new Float32Array(2);
let w = 0, l = 0, d = 0;
const err: Record<string, number[][]> = { learned: [[], [], [], [], []], handmade: [[], [], [], [], []] };
const bins = [0, 1, 2, 4, 8, Infinity];
const t0 = Date.now();
for (let g = 0; g < 2 * pairs; ++g) {
    const learnedSide = g % 2;
    installSeededRandom(seed + Math.floor(g / 2));
    duel.reset(opp);
    mem[0].reset();
    mem[1].reset();
    const lost = [0, 0];
    for (;;) {
        for (const side of [0, 1]) {
            const s = duel.sides[side];
            duel.observe(side, obs[side], 0);
            const me = s.tank as TankBody, en = duel.sides[1 - side].tank as TankBody;
            net.step(mem[side], obs[side], 0);
            const visible = obs[side][28] > 0.5;
            lost[side] = visible ? 0 : lost[side] + 1;
            const ep = en.positionData.values;
            const sec = (lost[side] * 2) / 25;
            const b = bins.findIndex((x, i) => sec >= x && sec < bins[i + 1]);
            const kind = side === learnedSide ? "learned" : "handmade";
            if (side === learnedSide) {
                useBelief(duel.game, s.st, s.view!, obs[side], 0, mem[side], { x: me.positionData.values.x, y: me.positionData.values.y, fov: me.cameraEntity.cameraData.values.FOV });
            }
            if (!visible && s.st.sightTick >= 0 && obs[side][42] === 1) err[kind][b].push(Math.hypot(s.st.seenX - ep.x, s.st.seenY - ep.y));
            const dd = policy.act(obs[side], 0, 0);
            act.set([dd.move, dd.btn, dd.anchor, dd.offset], 4 * side);
        }
        if (duel.step(act, 0, 4, rew) !== Done.No) break;
    }
    const info = duel.info();
    const out = learnedSide === 0 ? info.outcome : -info.outcome;
    if (out > 0) w++;
    else if (out < 0) l++;
    else d++;
    if ((g + 1) % 20 === 0) console.error(`${g + 1}/${2 * pairs}: learned side W${w} L${l} D${d} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
}
const n = w + l + d;
const med = (v: number[]) => (v.length ? Math.round(v.slice().sort((a, b) => a - b)[v.length >> 1]) : NaN);
console.log(JSON.stringify({
    policy: policyPath, belief: beliefPath, games: n, wins: w, losses: l, draws: d, score: (w + d / 2) / n,
    offscreen_median: Object.fromEntries(Object.entries(err).map(([k, v]) => [k, v.map((x, i) => ({ from: bins[i], n: x.length, median: med(x) }))])),
}));
