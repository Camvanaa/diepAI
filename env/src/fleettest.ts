// Checks for fleet mode (env/src/fleet.ts): the catalog against the upgrade tree, legal builds, every
// class on both sides with matching observations, class-specific controls (Predator zoom / fire, drone
// repel), and that the Overlord plays exactly as in the Overlord-only env. Exits 1 on any failure.
//   node env/out/fleettest.js
import { execFileSync } from "child_process";
import TankDefinitions from "../../diepcustom/src/Const/TankDefinitions.json";
import TankBody from "../../diepcustom/src/Entity/Tank/TankBody";
import { CameraFlags, InputFlags } from "../../diepcustom/src/Const/Enums";
import { installSeededRandom, patchHashGrid, routeConsoleToStderr } from "./engine";
import { Done, Duel } from "./duel";
import { OBS_DIM } from "./obs";
import { N_ANCHOR, N_MOVE, N_OFFSET, pointerTargetIn, pointerFrame } from "./action";
import { AGENT_BUILD, ROSTER, statLimits } from "./roster";
import { FLEET, X_CLASSES, X_DIM } from "./fleet";

routeConsoleToStderr();
patchHashGrid();
// Child mode for check 4: one equivalence run per process (engine state is not fully reset between games).
const EQUIV = process.env.FLEETTEST_EQUIV;

let failures = 0;
function check(ok: boolean, what: string) {
    if (!ok) {
        failures++;
        console.log(`FAIL ${what}`);
    }
}

// Offsets inside the fleet block (fleet.ts).
const X_CAPS = 32, X_STATS = 43, X_ZOOMED = 52, X_CAM = 53, X_BOTH = 57, X_SHOTS = 58;
const DIM = OBS_DIM + X_DIM;
const SELF = ROSTER.findIndex((r) => r.ctrl === "external");
const IDLE = ROSTER.findIndex((r) => r.name === "idle:Tank");
const GUNNER = ROSTER.findIndex((r) => r.name === "gunner-hi:Penta Shot");

let lcg = 12345;
function rnd(n: number) {
    lcg = (Math.imul(lcg, 1103515245) + 12345) >>> 0;
    return (lcg >>> 8) % n;
}

if (EQUIV) {
    const [fleet, both] = EQUIV.split(",").map((x) => x === "1");
    process.stdout.write(JSON.stringify(run(fleet, both)) + "\n");
    process.exit(0);
}

// 1. Catalog: an independent breadth-first walk of the upgrade tree.
const defs = (TankDefinitions as any[]).filter(Boolean);
const byId = new Map(defs.map((d: any) => [d.id, d]));
const reach = new Set<number>([0]);
const queue = [0];
while (queue.length) for (const u of byId.get(queue.shift() as number).upgrades) if (!reach.has(u)) reach.add(u), queue.push(u);
const expected = defs.filter((d: any) => reach.has(d.id) && !d.upgrades.length && d.levelRequirement === 45 && !d.flags.devOnly).map((d: any) => d.name).sort();
check(FLEET.length === 31 && FLEET.length <= X_CLASSES, `catalog has ${FLEET.length} classes`);
check(JSON.stringify(FLEET.map((e) => e.name).sort()) === JSON.stringify(expected), "catalog = terminal level 45 tanks of the upgrade tree");
check(FLEET[0].name === "Overlord" && FLEET[0].keyBuild === "0/2/3/7/7/7/0/7" && JSON.stringify(FLEET[0].build) === JSON.stringify(AGENT_BUILD), "Overlord first with 02377707");
for (const e of FLEET) {
    const lim = statLimits(e.id);
    const budget = Math.min(33, lim.reduce((a, b) => a + b, 0));
    check(e.build.every((v, i) => v >= 0 && v <= lim[i]) && e.build.reduce((a, b) => a + b, 0) === budget, `${e.name} build ${e.keyBuild} legal`);
    check(byId.get(e.id).levelRequirement === 45, `${e.name} needs level 45`);
}
const caps = (name: string) => FLEET.find((e) => e.name === name)!;
check(caps("Predator").zoom && !caps("Predator").drones, "Predator: zoom, no drones");
check(caps("Overlord").controlDrones && caps("Manager").controlDrones && caps("Factory").controlDrones && caps("Necromancer").controlDrones, "mouse drone classes");
check(caps("Hybrid").drones && !caps("Hybrid").controlDrones && caps("Overtrapper").drones && !caps("Overtrapper").controlDrones, "AI drone classes");
check(caps("Spike").bodyOnly && caps("Landmine").bodyOnly && caps("Landmine").invis && !caps("Auto Smasher").bodyOnly, "body-only classes");
console.log(`catalog: ${FLEET.map((e, i) => `${i}:${e.name} ${e.keyBuild}`).join(", ")}`);

// 2. Every class as learner and as self-play opponent, plus against a scripted tank.
installSeededRandom(99);
const duel = new Duel();
duel.fleet = true;
const obs = new Float32Array(2 * DIM);
const act = new Int32Array(8);
const rew = new Float32Array(2);
const C = FLEET.length;
let steps = 0, bad = 0, episodes = 0;
for (let c = 0; c < C; ++c) {
    for (const [opp, c1] of [[SELF, (c * 7 + 3) % C], [GUNNER, -1]] as [number, number][]) {
        duel.reset(opp, c, c1);
        const [s0, s1] = duel.sides;
        const t0 = s0.tank as TankBody, t1 = s1.tank as TankBody;
        check(t0.currentTank === FLEET[c].id, `learner ${FLEET[c].name} spawned`);
        const lv = t0.cameraEntity.cameraData.values.statLevels.values;
        check(FLEET[c].build.every((v, i) => lv[i] === v) && t0.cameraEntity.cameraData.values.level === 45, `learner ${FLEET[c].name} build/level`);
        if (opp === SELF) {
            check(t1.currentTank === FLEET[c1].id, `opponent ${FLEET[c1].name} spawned`);
            const lv1 = t1.cameraEntity.cameraData.values.statLevels.values;
            check(FLEET[c1].build.every((v, i) => lv1[i] === v), `opponent ${FLEET[c1].name} build`);
        } else check(s1.cls === -1 && t1.currentTank === ROSTER[GUNNER].tankId, "scripted opponent stays a roster tank");
        for (let k = 0; k < 40; ++k) {
            duel.observe(0, obs, 0);
            const ext = duel.opponentExternal;
            if (ext) duel.observe(1, obs, DIM);
            for (let i = 0; i < (ext ? 2 * DIM : DIM); ++i) if (!Number.isFinite(obs[i])) bad++;
            if (k === 0) {
                check(obs[OBS_DIM + c] === 1 && obs.slice(OBS_DIM, OBS_DIM + X_CLASSES).reduce((a, b) => a + b, 0) === 1, `learner ${FLEET[c].name} class one-hot`);
                check(obs[OBS_DIM + X_CAPS + 4] === (FLEET[c].zoom ? 1 : 0) && Math.abs(obs[OBS_DIM + X_STATS] - FLEET[c].build[0] / 10) < 1e-6, `learner ${FLEET[c].name} caps/stats`);
                if (ext) check(obs[DIM + OBS_DIM + c1] === 1 && obs.slice(DIM + OBS_DIM, DIM + OBS_DIM + X_CLASSES).reduce((a, b) => a + b, 0) === 1, `opponent ${FLEET[c1].name} class one-hot`);
            }
            for (const at of [0, 4]) {
                act[at] = rnd(N_MOVE);
                act[at + 1] = rnd(4);
                act[at + 2] = rnd(N_ANCHOR);
                act[at + 3] = rnd(N_OFFSET);
            }
            const done = duel.step(act, 0, 4, rew);
            steps++;
            if (done !== Done.No) {
                const info = duel.info();
                check(info.cls0 === c && info.cls1 === (opp === SELF ? c1 : -1), `info classes ${FLEET[c].name}`);
                episodes++;
                break;
            }
        }
        const info = duel.info();
        check(info.cls0 === c && info.cls1 === (opp === SELF ? c1 : -1), `info classes ${FLEET[c].name}`);
    }
}
check(bad === 0, `${bad} non-finite observation values`);
console.log(`every class: ${2 * C} duels, ${steps} steps, ${episodes} ended early, bad values ${bad}`);

// 3. Controls, against an idle tank (no interference). hold(btn, anchor) for n steps from a fresh spawn.
function trial(cls: number, btn: number, anchor: number, n: number) {
    installSeededRandom(5);
    const d = new Duel();
    d.fleet = true;
    d.cornerChance = 0;
    d.reset(IDLE, cls, -1);
    const t0 = d.sides[0].tank as TankBody;
    const t1 = d.sides[1].tank as TankBody;
    // Enemy close and on screen, to the right.
    t1.positionData.values.x = t0.positionData.values.x + 600;
    t1.positionData.values.y = t0.positionData.values.y;
    const o = new Float32Array(DIM);
    const a = new Int32Array(8);
    let shots = 0, zoomed = 0, camDx = 0, drones = 0, steps = 0;
    for (let k = 0; k < n; ++k) {
        steps++;
        d.observe(0, o, 0);
        shots = Math.max(shots, o[OBS_DIM + X_SHOTS]);
        drones = Math.max(drones, o[11]);
        a[0] = 0;
        a[1] = btn;
        a[2] = anchor;
        a[3] = 0;
        if (d.step(a, 0, 4, rew) !== Done.No) break;
        const cam = t0.cameraEntity.cameraData.values;
        if (cam.flags & CameraFlags.usesCameraCoords) zoomed++;
        camDx = cam.cameraX - t0.positionData.values.x;
    }
    d.observe(0, o, 0);
    return { steps, shots, zoomed, camDx, drones, flags: t0.inputs.flags, both: o[OBS_DIM + X_BOTH], xz: o[OBS_DIM + X_ZOOMED], xcam: o[OBS_DIM + X_CAM] };
}
const PRED = FLEET.findIndex((e) => e.name === "Predator");
const zoomFire = trial(PRED, 3, 1, 30);
check(zoomFire.zoomed >= zoomFire.steps - 1 && zoomFire.steps >= 5 && zoomFire.camDx > 1400 && zoomFire.shots > 0 && zoomFire.xz === 1 && zoomFire.xcam > 1.4 && zoomFire.both === 1, `Predator left+right: zooms towards the enemy and fires ${JSON.stringify(zoomFire)}`);
check(zoomFire.flags === (InputFlags.leftclick | InputFlags.rightclick), "button 3 holds both buttons");
const zoomOnly = trial(PRED, 2, 1, 30);
check(zoomOnly.zoomed >= zoomOnly.steps - 1 && zoomOnly.steps === 30 && zoomOnly.camDx > 1400 && zoomOnly.shots === 0, `Predator right: zooms towards the enemy (not away, no repel steering) without firing ${JSON.stringify(zoomOnly)}`);
const fireOnly = trial(PRED, 1, 1, 30);
check(fireOnly.zoomed === 0 && fireOnly.shots > 0, `Predator left: fires without zoom ${JSON.stringify(fireOnly)}`);
const penta = trial(FLEET.findIndex((e) => e.name === "Penta Shot"), 1, 1, 20);
check(penta.shots > 0 && penta.drones === 0, `Penta Shot fires bullets, has no drones ${JSON.stringify(penta)}`);
for (const name of ["Overlord", "Manager", "Factory", "Overtrapper", "Hybrid"]) {
    const r = trial(FLEET.findIndex((e) => e.name === name), 1, 1, 60);
    check(r.drones > 0, `${name} gets drones ${JSON.stringify(r)}`);
}
// Right click on the enemy: repel steering for mouse drones (as the Overlord always had), straight aim otherwise.
{
    installSeededRandom(8);
    const d = new Duel();
    d.fleet = true;
    for (const [name, steer] of [["Overlord", true], ["Predator", false], ["Hybrid", false]] as [string, boolean][]) {
        d.reset(IDLE, FLEET.findIndex((e) => e.name === name), -1);
        const o = new Float32Array(DIM);
        d.observe(0, o, 0);
        const s0 = d.sides[0];
        const t0 = s0.tank as TankBody;
        const view = { ...s0.view!, hasTarget: true, targetX: t0.positionData.values.x + 300, targetY: t0.positionData.values.y + 100 };
        const a = new Int32Array([0, 2, 1, 0, 0, 0, 0, 0]);
        const legacy = pointerTargetIn(pointerFrame(t0), view, 2, 1, 0);
        s0.view = view;
        (d as any).applyAction(s0, a, 0);
        const m = t0.inputs.mouse;
        const atTarget = Math.hypot(m.x - view.targetX, m.y - view.targetY) < 1e-6;
        const asLegacy = Math.hypot(m.x - legacy[0], m.y - legacy[1]) < 1e-6;
        check(steer ? asLegacy && !atTarget : atTarget, `${name} right click on the enemy: ${steer ? "repel steering" : "mouse on the enemy"}`);
    }
}

// 4. The Overlord in fleet mode = the Overlord-only env (first OBS_DIM values, rewards, outcomes), against
//    self-play and scripted opponents; and its button 3 = button 2 apart from the fleet block.
function run(fleet: boolean, both: boolean): { h: number; out: string } {
    const d = new Duel();
    d.fleet = fleet;
    installSeededRandom(4242);
    lcg = 777;
    const out: number[] = [];
    let h = 2166136261;
    const o = new Float32Array(2 * DIM);
    const bits = new Uint32Array(o.buffer);
    const a = new Int32Array(8);
    const rew = new Float32Array(2);
    for (const opp of [SELF, GUNNER, ROSTER.findIndex((r) => r.name === "drone-hi:Overlord"), SELF]) {
        if (fleet) d.reset(opp, 0, 0);
        else d.reset(opp);
        for (let k = 0; k < 150; ++k) {
            const dim = d.obsDim;
            d.observe(0, o, 0);
            if (d.opponentExternal) d.observe(1, o, dim);
            for (let i = 0; i < OBS_DIM; ++i) h = Math.imul(h ^ bits[i], 16777619) >>> 0;
            if (d.opponentExternal) for (let i = 0; i < OBS_DIM; ++i) h = Math.imul(h ^ bits[dim + i], 16777619) >>> 0;
            for (const at of [0, 4]) {
                a[at] = rnd(N_MOVE);
                const b = rnd(3);
                a[at + 1] = both && b === 2 ? 3 : b;
                a[at + 2] = rnd(N_ANCHOR);
                a[at + 3] = rnd(N_OFFSET);
            }
            const done = d.step(a, 0, 4, rew);
            out.push(rew[0]);
            if (done !== Done.No) {
                out.push(d.info().outcome, d.info().ticks);
                break;
            }
        }
    }
    return { h, out: out.join(",") };
}
const child = (mode: string) => JSON.parse(execFileSync(process.execPath, [__filename], { env: { ...process.env, FLEETTEST_EQUIV: mode } }).toString());
const legacy = child("0,0");
const legacy2 = child("0,0");
const fleetOL = child("1,0");
const fleetBoth = child("1,1");
check(legacy.h === legacy2.h && legacy.out === legacy2.out, "Overlord-only env reproducible");
check(legacy.h === fleetOL.h && legacy.out === fleetOL.out, "fleet Overlord = Overlord-only env");
check(legacy.h === fleetBoth.h && legacy.out === fleetBoth.out, "Overlord button 3 = button 2");
console.log(`overlord equivalence hash ${legacy.h.toString(16)} / ${fleetOL.h.toString(16)} / ${fleetBoth.h.toString(16)}`);

console.log(failures ? `${failures} FAILURES` : "fleettest OK");
process.exit(failures ? 1 : 0);
