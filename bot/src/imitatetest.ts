// Checks the player reading of env/src/imitate.ts (what the recorder stores for learning from players)
// on training duels, where the other side's actions are known:
//   [SEED=n] node bot/out/imitatetest.js POLICY.dpol "self:Overlord,retreat-drone:Overlord" EPISODES
// self:Overlord: the other side is the policy. PlayerView's observation must equal the duel's own one
// for that side, and its label must give the policy's buttons and a mouse position the same action puts
// the mouse at (err 0; a different (anchor, offset) only where two of them give the same position).
// Scripted opponents: no ground truth, only how far their mouse is from the nearest action (err).
import type TankBody from "../../diepcustom/src/Entity/Tank/TankBody";
import { Duel, Done } from "../../env/src/duel";
import { applyPointer, pointerTarget } from "../../env/src/action";
import { AGGRESSION_SLOT, OBS_DIM } from "../../env/src/obs";
import { PlayerView } from "../../env/src/imitate";
import { ROSTER } from "../../env/src/roster";
import { installSeededRandom, patchHashGrid, routeConsoleToStderr } from "../../env/src/engine";
import { Policy } from "./policy";

routeConsoleToStderr();
patchHashGrid();

const [policyPath, oppsArg, epArg = "4"] = process.argv.slice(2);
const policy = new Policy(policyPath);
const episodes = parseInt(epArg, 10);
const seed = parseInt(process.env.SEED || "3", 10);
const duel = new Duel();
const obs0 = new Float32Array(OBS_DIM);
const obs1 = new Float32Array(OBS_DIM);
const obsP = new Float32Array(OBS_DIM);
const act = new Int32Array(8);
const rew = new Float32Array(2);
let failed = false;

const quantile = (v: number[], q: number) => {
    if (!v.length) return NaN;
    const s = [...v].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor(q * s.length))];
};

for (const name of oppsArg.split(",")) {
    const opp = ROSTER.findIndex((r) => r.name === name);
    if (opp < 0) throw new Error(`unknown opponent ${name}`);
    let steps = 0, obsBad = 0, maxDiff = 0, btnBad = 0, moveBad = 0, exact = 0, same = 0, other = 0;
    const errs: number[] = [];
    const btns = [0, 0, 0];
    for (let ep = 0; ep < episodes; ++ep) {
        installSeededRandom((seed * 1000003 + opp * 1009 + ep) >>> 0);
        duel.reset(opp);
        const external = duel.opponentExternal;
        const t1 = duel.sides[1].tank as TankBody;
        // The duel starts its mouse where it meant to place the tank (just before placement nudges it).
        const st1 = duel.sides[1].st;
        const pv = external ? new PlayerView(st1.mouseX, st1.mouseY) : new PlayerView(t1.positionData.values.x, t1.positionData.values.y);
        for (;;) {
            duel.observe(0, obs0, 0);
            const d0 = policy.act(obs0, 0, 0);
            act[0] = d0.move;
            act[1] = d0.btn;
            act[2] = d0.anchor;
            act[3] = d0.offset;
            if (external) duel.observe(1, obs1, 0);
            pv.observe(duel.game, t1, obsP, 0, external ? obs1[AGGRESSION_SLOT] : 0);
            if (external) {
                let bad = false;
                for (let i = 0; i < OBS_DIM; ++i) {
                    const diff = Math.abs(obsP[i] - obs1[i]);
                    if (diff > 0) {
                        if (process.env.DEBUG && !bad) console.log(`   ep ${ep} step ${steps}: slot ${i} ${obsP[i]} vs ${obs1[i]}`);
                        bad = true;
                    }
                    maxDiff = Math.max(maxDiff, diff);
                }
                if (bad) obsBad++;
                const d1 = policy.act(obs1, 0, 0);
                act[4] = d1.move;
                act[5] = d1.btn;
                act[6] = d1.anchor;
                act[7] = d1.offset;
                // What duel.step is about to do (same view, so the same mouse and buttons).
                applyPointer(t1, pv.view!, d1.btn, d1.anchor, d1.offset);
                const lab = pv.label(t1, d1.move);
                if (lab.move !== d1.move) moveBad++;
                if (lab.btn !== d1.btn) btnBad++;
                errs.push(lab.err);
                btns[lab.btn]++;
                if (lab.anchor === d1.anchor && lab.offset === d1.offset) exact++;
                else {
                    const [ax, ay] = pointerTarget(t1, pv.view!, d1.btn, d1.anchor, d1.offset);
                    const [bx, by] = pointerTarget(t1, pv.view!, lab.btn, lab.anchor, lab.offset);
                    if (ax === bx && ay === by) same++;
                    else other++;
                }
            } else {
                const lab = pv.label(t1);
                errs.push(lab.err);
                btns[lab.btn]++;
            }
            steps++;
            if (duel.step(act, 0, 4, rew) !== Done.No) break;
        }
    }
    const e = (q: number) => quantile(errs, q).toFixed(1);
    console.log(`${name}: ${steps} steps, buttons none/left/right ${btns.join("/")}, mouse err median ${e(0.5)} p90 ${e(0.9)} p99 ${e(0.99)} max ${e(1)}`);
    if (duel.opponentExternal) {
        console.log(`   obs differing in ${obsBad} steps (max diff ${maxDiff}), move wrong ${moveBad}, button wrong ${btnBad}, ` +
            `(anchor, offset) exact ${exact}, other but same mouse ${same}, different mouse ${other}`);
        if (obsBad || moveBad || btnBad || other || quantile(errs, 1) > 1e-6) failed = true;
    }
}
console.log(failed ? "FAILED" : "ok");
process.exit(failed ? 1 : 0);
