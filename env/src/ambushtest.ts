// Real-engine checks for the drone-lane Overlords (roster.ts addAmbushScenarios, scripted.ts Lane): the
// roster only grows when asked, a push and a feint with one seed play the same opening (and the learner's
// observations cannot tell them apart), then separate physically, the feint off the learner's screen; the
// script acts only on what its own screen shows, with its mouse on that screen and legal buttons.
//   node env/out/ambushtest.js        (exits 1 on any failure)
import { execFileSync } from "child_process";
import type TankBody from "../../diepcustom/src/Entity/Tank/TankBody";
import { InputFlags } from "../../diepcustom/src/Const/Enums";
import { installSeededRandom, patchHashGrid, routeConsoleToStderr } from "./engine";
import { Done, Duel } from "./duel";
import { F_DIM, OBS_DIM, S_DIM, T_MAX, viewExtents } from "./obs";
import { N_ANCHOR, N_MOVE, N_OFFSET, pointerFrame } from "./action";
import { addAmbushScenarios, AMBUSH_GROUP, AMBUSH_HELDOUT_GROUP, ROSTER } from "./roster";
import { FLEET, X_DIM } from "./fleet";

routeConsoleToStderr();
patchHashGrid();

const DIM = OBS_DIM + X_DIM;
const MAX_STEPS = 500;
const PHASES = ["out", "lane", "push", "swing", "flank", "strike"];
const [OUT, LANE, PUSH, SWING, FLANK, STRIKE] = [0, 1, 2, 3, 4, 5];

let failures = 0;
function check(ok: boolean, what: string) {
    if (!ok) {
        failures++;
        console.log(`FAIL ${what}`);
    } else console.log(`ok   ${what}`);
}

/** The scripted tank's own screen test (scripted.ts canSee), for a point. */
function onScreenOf(self: TankBody, x: number, y: number) {
    const cam = self.cameraEntity.cameraData.values;
    const [vw, vh] = viewExtents(cam.FOV);
    return Math.abs(x - cam.cameraX) < vw && Math.abs(y - cam.cameraY) < vh;
}

interface Trace {
    /**
     * per step: ticks, opponent x, y, learner x, y, learner sees opponent, opponent sees learner, opponent buttons, phase,
     * learner obs hash, enemy drone tokens in the learner's observation
     */
    steps: number[][];
    outcome: number;
    ticks: number;
    mouseOut: number;
    badFlags: number;
    hidden: number;
    leaks: number;
    visible: number;
    visibleDiffer: number;
}

/**
 * One episode in a fresh process (engine state is not fully reset between games, see fleettest.ts).
 * `immortal`: neither tank takes damage (no random draws), so the geometry can be followed for long.
 */
function episode(opp: string, seed: number, learner: "idle" | "random", ambush = true, cls = 0, immortal = false): Trace {
    if (ambush) addAmbushScenarios();
    const id = ROSTER.findIndex((r) => r.name === opp);
    if (id < 0) throw new Error(`no roster entry ${opp}`);
    installSeededRandom(seed);
    const d = new Duel();
    d.fleet = true;
    d.reset(id, cls, -1);
    const [s0, s1] = d.sides;
    const t0 = s0.tank as TankBody;
    const t1 = s1.tank as TankBody;
    if (immortal) t0.damageReduction = t1.damageReduction = 0;
    const ctrl = s1.ctrl as any;
    const tr: Trace = { steps: [], outcome: 0, ticks: 0, mouseOut: 0, badFlags: 0, hidden: 0, leaks: 0, visible: 0, visibleDiffer: 0 };
    let lcg = seed * 7 + 1;
    const rnd = (n: number) => ((lcg = (Math.imul(lcg, 1103515245) + 12345) >>> 0) >>> 8) % n;

    // Counterfactual: the controller's next decision with the enemy where it is and with a ghost of it
    // elsewhere, both on or both off this tank's screen. Off screen they must not differ.
    const probe = (self: TankBody, enemy: TankBody, game: any) => {
        const vis = onScreenOf(self, enemy.positionData.values.x, enemy.positionData.values.y);
        let gx = 0, gy = 0, found = false;
        for (let k = 0; k < 30 && !found; ++k) {
            const a = (rnd(3600) / 3600) * 2 * Math.PI;
            const r = 300 + rnd(1500);
            gx = enemy.positionData.values.x + Math.cos(a) * r;
            gy = enemy.positionData.values.y + Math.sin(a) * r;
            found = onScreenOf(self, gx, gy) === vis;
        }
        if (!found) return;
        const ghost = Object.create(enemy, { positionData: { value: { values: { x: gx, y: gy } } } });
        const inp = self.inputs;
        const saved = [inp.mouse.x, inp.mouse.y, inp.movement.x, inp.movement.y, inp.flags];
        const real = Math.random;
        const decide = (e: TankBody) => {
            const c = Object.assign(Object.create(Object.getPrototypeOf(ctrl)), ctrl);
            delete c.tick; // the controller's own tick, not this wrapper
            c.nextThink = 0;
            installSeededRandom(4711);
            c.tick(self, e, game);
            const out = [inp.mouse.x, inp.mouse.y, inp.movement.x, inp.movement.y, inp.flags];
            inp.mouse.set({ x: saved[0], y: saved[1] });
            inp.movement.set({ x: saved[2], y: saved[3] });
            inp.flags = saved[4];
            return out;
        };
        const a = decide(enemy);
        const b = decide(ghost);
        Math.random = real;
        const same = a.every((v, i) => v === b[i]);
        if (vis) {
            tr.visible++;
            if (!same) tr.visibleDiffer++;
        } else {
            tr.hidden++;
            if (!same) tr.leaks++;
        }
    };
    const tick = ctrl.tick.bind(ctrl);
    ctrl.tick = (self: TankBody, enemy: TankBody, game: any) => {
        probe(self, enemy, game);
        tick(self, enemy, game);
        const f = pointerFrame(self);
        const m = self.inputs.mouse;
        if (m.x < f.x0 || m.x > f.x1 || m.y < f.y0 || m.y > f.y1) tr.mouseOut++;
        const fl = self.inputs.flags;
        if (fl !== 0 && fl !== InputFlags.leftclick && fl !== InputFlags.rightclick) tr.badFlags++;
    };

    const o = new Float32Array(DIM);
    const bits = new Uint32Array(o.buffer);
    const act = new Int32Array(8);
    const rew = new Float32Array(2);
    for (let k = 0; k < MAX_STEPS; ++k) {
        d.observe(0, o, 0);
        let h = 2166136261;
        for (let i = 0; i < DIM; ++i) h = Math.imul(h ^ bits[i], 16777619) >>> 0;
        const p0 = t0.positionData.values;
        const p1 = t1.positionData.values;
        let drones = 0;
        for (let t = 0; t < T_MAX; ++t) drones += o[S_DIM + t * F_DIM + 2];
        tr.steps.push([d.info().ticks, p1.x, p1.y, p0.x, p0.y, o[28], onScreenOf(t1, p0.x, p0.y) ? 1 : 0, t1.inputs.flags,
                       PHASES.indexOf(ctrl.phase), h, drones]);
        if (learner === "random") {
            act[0] = rnd(N_MOVE);
            act[1] = rnd(3);
            act[2] = rnd(N_ANCHOR);
            act[3] = rnd(N_OFFSET);
        }
        if (d.step(act, 0, 4, rew) !== Done.No) break;
    }
    const info = d.info();
    tr.outcome = info.outcome;
    tr.ticks = info.ticks;
    return tr;
}

const CHILD = process.env.AMBUSHTEST_CHILD;
if (CHILD) {
    const a = JSON.parse(CHILD);
    process.stdout.write(JSON.stringify(episode(a.opp, a.seed, a.learner, a.ambush, a.cls, a.immortal)) + "\n");
    process.exit(0);
}
const child = (opp: string, seed: number, learner: "idle" | "random", ambush = true, cls = 0, immortal = false): Trace =>
    JSON.parse(execFileSync(process.execPath, [__filename], { env: { ...process.env, AMBUSHTEST_CHILD: JSON.stringify({ opp, seed, learner, ambush, cls, immortal }) }, maxBuffer: 1 << 26 }).toString());

// 1. Opt-in roster: nothing changes until addAmbushScenarios(), which only appends (once).
const legacy = ROSTER.map((r) => JSON.stringify(r));
check(legacy.length === 129 && !ROSTER.some((r) => r.tactic === "push" || r.tactic === "feint"), `default roster unchanged (${legacy.length} entries, no drone lanes)`);
addAmbushScenarios();
addAmbushScenarios();
const added = ROSTER.slice(legacy.length);
check(ROSTER.slice(0, legacy.length).every((r, i) => JSON.stringify(r) === legacy[i]) && added.length === 4, "addAmbushScenarios appends 4 entries once, older ids unchanged");
const NAMES = { push: "ambush-push:Overlord", feint: "ambush-feint:Overlord", pushX: "ambush-push-x:Overlord", feintX: "ambush-feint-x:Overlord" };
check(JSON.stringify(added.map((r) => [r.name, r.group, r.tactic, !!r.heldOut, r.ctrl, r.tank])) === JSON.stringify([
    [NAMES.push, AMBUSH_GROUP, "push", false, "drone", "Overlord"], [NAMES.feint, AMBUSH_GROUP, "feint", false, "drone", "Overlord"],
    [NAMES.pushX, AMBUSH_HELDOUT_GROUP, "push", true, "drone", "Overlord"], [NAMES.feintX, AMBUSH_HELDOUT_GROUP, "feint", true, "drone", "Overlord"]]),
    "names, groups (trained / held out) and tactics");

// 2. Starts: in the open, each on the other's screen, drones out; also for other learner classes.
{
    installSeededRandom(31);
    const d = new Duel();
    d.fleet = true;
    const o = new Float32Array(DIM);
    let n = 0, bad = 0;
    const classes = [0, FLEET.findIndex((e) => e.name === "Ranger"), FLEET.findIndex((e) => e.name === "Predator"), FLEET.findIndex((e) => e.name === "Fighter")];
    for (let k = 0; k < 120; ++k) {
        const opp = ROSTER.findIndex((r) => r.name === Object.values(NAMES)[k % 4]);
        const cls = classes[k % classes.length];
        d.reset(opp, cls, -1);
        d.observe(0, o, 0);
        const t0 = d.sides[0].tank as TankBody;
        const t1 = d.sides[1].tank as TankBody;
        const a = d.game.arena.arenaData.values;
        const p0 = t0.positionData.values;
        const wall = Math.min(p0.x - a.leftX, a.rightX - p0.x, p0.y - a.topY, a.bottomY - p0.y);
        const ok = o[28] === 1 && onScreenOf(t1, p0.x, p0.y) && wall >= 1150 && a.rightX - a.leftX >= 6000 && (cls !== 0 || o[11] > 0);
        n++;
        if (!ok) bad++;
    }
    check(bad === 0, `${n} lane starts (OL, Ranger, Predator, Fighter learners): mutual sight, learner >= 1150 from walls, arena >= 6000, OL drones out (${bad} bad)`);
}

// 3. Paired episodes, each in its own process.
const SEEDS = [11, 23, 37, 41, 59, 67];
let leaks = 0, hidden = 0, visible = 0, visibleDiffer = 0, mouseOut = 0, badFlags = 0, ticks = 0;
const account = (t: Trace) => {
    leaks += t.leaks;
    hidden += t.hidden;
    visible += t.visible;
    visibleDiffer += t.visibleDiffer;
    mouseOut += t.mouseOut;
    badFlags += t.badFlags;
    ticks += t.ticks;
};
const dist = (s: number[], u: number[]) => Math.hypot(s[1] - u[1], s[2] - u[2]);
const angle = (s: number[]) => Math.atan2(s[2] - s[4], s[1] - s[3]);
const angDiff = (a: number, b: number) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));
for (const [label, push, feint] of [["trained", NAMES.push, NAMES.feint], ["held-out", NAMES.pushX, NAMES.feintX]]) {
    let sameOpen = 0, pairs = 0, laneOff = 0, apart = 0, offScreen = 0, sameLane = 0, newLane = 0, attacked = 0, long = 0;
    const branch: number[] = [], gaps: number[] = [], offTicks: number[] = [], pushTurns: number[] = [], turns: number[] = [];
    for (const seed of SEEDS) {
        // Real episodes (random learner actions, damage on) and long ones (idle learner, no damage).
        for (const [learner, immortal] of [["random", false], ["idle", true]] as ["random" | "idle", boolean][]) {
            const P = child(push, seed, learner, true, 0, immortal);
            const F = child(feint, seed, learner, true, 0, immortal);
            account(P);
            account(F);
            pairs++;
            // Same opening, step for step until the feint branches: phases, positions of both tanks, the learner's whole observation.
            const n = Math.min(P.steps.length, F.steps.length);
            let same = n > 0;
            for (let k = 0; k < n && F.steps[k][8] <= LANE; ++k) {
                const a = P.steps[k], b = F.steps[k];
                if (a[8] !== b[8] || a[1] !== b[1] || a[2] !== b[2] || a[3] !== b[3] || a[4] !== b[4] || a[9] !== b[9]) same = false;
            }
            if (same) sameOpen++;
            if (!immortal) continue;
            const kb = F.steps.findIndex((s) => s[8] >= SWING);
            if (kb < 0 || P.steps[kb][8] !== PUSH) continue;
            long++;
            const t0 = F.steps[kb][0];
            branch.push(t0);
            // Opening: both bodies off the learner's screen holding right click, their drones on it.
            if (F.steps.slice(0, kb).some((s) => s[8] === LANE && s[5] === 0 && s[7] === InputFlags.rightclick)
                && F.steps.slice(0, kb).some((s) => s[5] === 0 && s[10] >= 2)) laneOff++;
            // Physically apart within 10 s after the branch.
            const gap = Math.max(...P.steps.slice(kb, n).map((s, k) => (s[0] <= t0 + 250 ? dist(s, F.steps[kb + k]) : 0)));
            gaps.push(Math.round(gap));
            if (gap > 600) apart++;
            // The feint stays off the learner's screen while its drones are kept on the lane.
            const off = F.steps.slice(kb).filter((s) => (s[8] === SWING || s[8] === FLANK) && s[5] === 0 && s[7] === InputFlags.rightclick);
            offTicks.push(2 * off.length);
            if (off.length >= 10) offScreen++;
            // Back on the learner's screen: the push down the old lane, the feint from another side.
            const lane = angle(F.steps[kb]);
            const backP = P.steps.slice(kb).find((s) => s[5] === 1);
            if (backP) {
                const turn = angDiff(lane, angle(backP));
                pushTurns.push(Math.round((turn * 180) / Math.PI));
                if (turn < Math.PI / 6) sameLane++;
            }
            const hit = F.steps.slice(kb).find((s) => s[8] === STRIKE && s[5] === 1 && s[7] === InputFlags.leftclick);
            if (hit) {
                attacked++;
                const turn = angDiff(lane, angle(hit));
                turns.push(Math.round((turn * 180) / Math.PI));
                if (turn > Math.PI / 4) newLane++;
            }
        }
    }
    check(sameOpen === pairs, `${label}: push and feint share the opening step for step in ${sameOpen}/${pairs} pairs (phases, both tanks' positions, the learner's observation)`);
    check(long === SEEDS.length, `${label}: the feint branches off in ${long}/${SEEDS.length} long pairs (at ticks ${branch.join(",")})`);
    check(laneOff === long, `${label}: in the opening the body is off the learner's screen with right click held and its drones on screen in ${laneOff}/${long}`);
    check(apart === long, `${label}: bodies > 600 apart within 10 s after the branch in ${apart}/${long} pairs (largest gaps ${gaps.join(",")})`);
    check(offScreen === long, `${label}: feint off the learner's screen for >= 20 ticks while it changes lane in ${offScreen}/${long} (ticks ${offTicks.join(",")})`);
    check(sameLane === long, `${label}: push back on screen down the old lane (< 30 deg) in ${sameLane}/${long} (turns ${pushTurns.join(",")} deg)`);
    check(attacked >= long - 1 && newLane >= attacked - 1, `${label}: feint attacks from a new lane (> 45 deg) in ${newLane}/${attacked} (turns ${turns.join(",")} deg)`);
}

// 4. The learner's first observation is the same for all four variants (neither the tactic nor the held-out set shows).
const first = Object.values(NAMES).map((name) => child(name, 101, "idle").steps[0][9]);
check(first.every((h) => h === first[0]), `same seed: identical first observation for all 4 variants (${first.map((h) => h.toString(16)).join(",")})`);

// 5. Only what the script's screen shows, its mouse on that screen, legal buttons.
check(hidden > 500 && leaks === 0, `script decisions with the learner off its screen do not depend on where the learner is (${hidden} probes, ${leaks} differ)`);
check(visible > 500 && visibleDiffer > 0.3 * visible, `probe is sensitive while the learner is on screen (${visibleDiffer}/${visible} decisions differ)`);
check(mouseOut === 0 && badFlags === 0 && ticks > 10000, `mouse on the script's own 16:9 screen and only left / right / none in ${ticks} ticks (${mouseOut} off, ${badFlags} bad)`);

// 6. Other opponents play exactly as before when the lanes are added.
for (const opp of ["drone-hi:Overlord", "retreat-drone:Overlord", "gunner-hi:Penta Shot"]) {
    const a = child(opp, 5, "random", false);
    const b = child(opp, 5, "random", true);
    check(JSON.stringify(a.steps) === JSON.stringify(b.steps) && a.outcome === b.outcome, `${opp}: identical episode with and without the lane entries`);
}

console.log(failures ? `${failures} FAILURES` : "ambushtest OK");
process.exit(failures ? 1 : 0);
