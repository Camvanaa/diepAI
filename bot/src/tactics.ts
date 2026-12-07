// Forced-technique experiments: duels with argmax actions where, in one kind of situation, a technique
// from player guides (PLAN 11.23) replaces the policy's buttons and mouse, to see whether it pays off there.
//   [SEED=n] [ARENA=size] [AGGR=0..1] [CORNER=0..1] [OPP_POLICY=other.dpol] [FORCE=mode]
//   node bot/out/tactics.js POLICY.dpol "self:Overlord,retreat-drone:Overlord" EPISODES
// Every episode is reseeded from (SEED, opponent, episode), so each mode starts from the same positions.
// self:Overlord puts the policy (or OPP_POLICY) on the other side too; it is never forced.
// Situations (a step can be in several) and what each mode does there:
//   off      enemy off screen, located at most 6 s ago     chase: right click on the enemy anchor (repel after it)
//   outer    enemy on screen, in its outer 40%             chip: right click on the enemy anchor (repel reaches further)
//   low      enemy below 30% health (on screen, or seen    finish: right click on the enemy anchor
//            like that at most 6 s ago)
//   lowoff   enemy just left the screen (seen at most      finishoff: right click on the enemy anchor
//            FIN_AGE s ago, default 2) below FIN_HP of
//            its health then (default 0.5)
//   pinned   within 450 of a wall, the enemy within 2600   shield: drones held 250 in front of the tank, towards the
//            and nearer the arena centre (on screen or        enemy (left click, own-tank anchor), the policy moves;
//            located at most 6 s ago)                         shieldrun: the same while running from the enemy along the wall
// FORCE_OPP=chase (or chasefar: only beyond 2000) forces the self-play opponent instead: right click on its
// enemy anchor while the agent is off its screen and located at most 6 s ago, as the players who beat the
// bot did (PLAN 11.23).
// Prints per opponent: wins/losses/draws, health left, seconds, and per situation its share of the steps,
// the policy's own buttons there (none/left/right), and the health both sides lost in it per second.
import type TankBody from "../../diepcustom/src/Entity/Tank/TankBody";
import { Duel, Done } from "../../env/src/duel";
import { finishOff, FINISH_HP, FINISH_TICKS, N_OFFSET, OFFSET_DIRS, OFFSET_RADII, quantizeMove } from "../../env/src/action";
import { OBS_DIM, viewExtents } from "../../env/src/obs";
import { ROSTER } from "../../env/src/roster";
import { installSeededRandom, patchHashGrid, routeConsoleToStderr } from "../../env/src/engine";
import { Policy } from "./policy";

routeConsoleToStderr();
patchHashGrid();

const [policyPath, oppsArg, epArg = "20"] = process.argv.slice(2);
const policy = new Policy(policyPath);
const oppPolicy = process.env.OPP_POLICY ? new Policy(process.env.OPP_POLICY) : policy;
const episodes = parseInt(epArg, 10);
const seed = parseInt(process.env.SEED || "5", 10);
const mode = process.env.FORCE || "none";
const MODES = ["none", "chase", "chip", "finish", "finishoff", "shield", "shieldrun"];
if (!MODES.includes(mode)) throw new Error(`FORCE must be one of ${MODES.join(", ")}`);
const oppMode = process.env.FORCE_OPP || "none";
if (!["none", "chase", "chasefar"].includes(oppMode)) throw new Error("FORCE_OPP must be none, chase or chasefar");
const duel = new Duel();
if (process.env.ARENA) duel.fixedArena = parseInt(process.env.ARENA, 10);
if (process.env.AGGR) duel.fixedAggression = parseFloat(process.env.AGGR);
if (process.env.CORNER) duel.cornerChance = parseFloat(process.env.CORNER);

const TPS = 25;
/** obs slots (env/src/obs.ts): enemy on screen, its health; belief flag and age (1 = 60 s). */
const SEES = 28, ENEMY_HP = 32, BELIEF = 42, BELIEF_AGE = 45;
const RECENT = 0.1;
const OUTER = 0.6;
const LOW_HP = 0.3;
const FIN_HP = parseFloat(process.env.FIN_HP || "0.5");
const FIN_AGE = parseFloat(process.env.FIN_AGE || "2");
const PIN_WALL = 450;
const PIN_RANGE = 2600;
const SHIELD_RADIUS = OFFSET_RADII.indexOf(250);
const SITUATIONS = ["off", "outer", "low", "lowoff", "pinned"] as const;
type Situation = (typeof SITUATIONS)[number];
const FORCED: Record<string, Situation> = { chase: "off", chip: "outer", finish: "low", finishoff: "lowoff", shield: "pinned", shieldrun: "pinned" };

const obs0 = new Float32Array(OBS_DIM);
const obs1 = new Float32Array(OBS_DIM);
const act = new Int32Array(8);
const rew = new Float32Array(2);

/** Mouse offset towards `angle` at OFFSET_RADII[radius] (action.ts applyPointer). */
function offsetToward(angle: number, radius: number) {
    const k = ((Math.round(angle / ((2 * Math.PI) / OFFSET_DIRS)) % OFFSET_DIRS) + OFFSET_DIRS) % OFFSET_DIRS;
    const off = 1 + k + OFFSET_DIRS * radius;
    return off < N_OFFSET ? off : 0;
}

const pct = (v: number[]) => {
    const s = v.reduce((x, y) => x + y, 0);
    return s ? v.map((x) => `${Math.round((100 * x) / s)}`).join("/") : "-";
};

for (const name of oppsArg.split(",")) {
    const opp = ROSTER.findIndex((r) => r.name === name);
    if (opp < 0) throw new Error(`unknown opponent ${name}`);
    let w = 0, l = 0, d = 0, hpLeft = 0, steps = 0, ruleDiff = 0;
    const sit = Object.fromEntries(SITUATIONS.map((s) => [s, { steps: 0, btn: [0, 0, 0], dealt: 0, taken: 0 }]));
    for (let ep = 0; ep < episodes; ++ep) {
        installSeededRandom((seed * 1000003 + opp * 1009 + ep) >>> 0);
        duel.reset(opp);
        const external = duel.opponentExternal;
        let lastHp = 1;
        let lastHpTick = -1e9;
        for (;;) {
            duel.observe(0, obs0, 0);
            const dec = policy.act(obs0, 0, 0);
            act[0] = dec.move;
            act[1] = dec.btn;
            act[2] = dec.anchor;
            act[3] = dec.offset;
            if (external) {
                duel.observe(1, obs1, 0);
                const d1 = oppPolicy.act(obs1, 0, 0);
                act[4] = d1.move;
                act[5] = d1.btn;
                act[6] = d1.anchor;
                act[7] = d1.offset;
                const far = Math.hypot(obs1[BELIEF + 1], obs1[BELIEF + 2]) * 1000 > 2000;
                if (oppMode !== "none" && obs1[SEES] !== 1 && obs1[BELIEF] === 1 && obs1[BELIEF_AGE] <= RECENT && (oppMode === "chase" || far)) {
                    act[5] = 2;
                    act[6] = 1;
                    act[7] = 0;
                }
            }
            const t0 = duel.sides[0].tank as TankBody;
            const t1 = duel.sides[1].tank as TankBody;
            const st = duel.sides[0].st;
            const tick = duel.game.tick;
            const p = t0.positionData.values;
            const sees = obs0[SEES] === 1;
            const recent = obs0[BELIEF] === 1 && obs0[BELIEF_AGE] <= RECENT;
            if (sees) {
                lastHp = obs0[ENEMY_HP];
                lastHpTick = tick;
            }
            // Where the enemy is as far as the agent knows: on screen, or its recent belief.
            const known = sees || recent;
            const ex = sees ? t1.positionData.values.x : st.seenX;
            const ey = sees ? t1.positionData.values.y : st.seenY;
            const cam = t0.cameraEntity.cameraData.values;
            const [vw, vh] = viewExtents(cam.FOV);
            const a = duel.game.arena.arenaData.values;
            const mx = (a.leftX + a.rightX) / 2, my = (a.topY + a.bottomY) / 2;
            const wall = Math.min(p.x - a.leftX, a.rightX - p.x, p.y - a.topY, a.bottomY - p.y);
            const now: Record<Situation, boolean> = {
                off: !sees && recent,
                outer: sees && (Math.abs(ex - cam.cameraX) > OUTER * vw || Math.abs(ey - cam.cameraY) > OUTER * vh),
                low: (sees && obs0[ENEMY_HP] < LOW_HP) || (!sees && recent && lastHp < LOW_HP && tick - lastHpTick <= 6 * TPS),
                lowoff: !sees && obs0[BELIEF] === 1 && lastHp < FIN_HP && tick - lastHpTick <= FIN_AGE * TPS,
                pinned: known && wall < PIN_WALL && Math.hypot(ex - p.x, ey - p.y) < PIN_RANGE &&
                    Math.max(Math.abs(ex - mx), Math.abs(ey - my)) < Math.max(Math.abs(p.x - mx), Math.abs(p.y - my)),
            };
            // The in-server finish-off rule must fire exactly in "lowoff" at the default FIN_HP / FIN_AGE.
            if (finishOff(st, duel.sides[0].view!, tick) !== now.lowoff) ruleDiff++;
            for (const s of SITUATIONS) if (now[s]) sit[s].btn[act[1]]++;
            const target = FORCED[mode];
            if (target && now[target]) {
                if (mode === "shield" || mode === "shieldrun") {
                    act[1] = 1;
                    act[2] = 0;
                    act[3] = offsetToward(Math.atan2(ey - p.y, ex - p.x), SHIELD_RADIUS);
                    if (mode === "shieldrun") {
                        const dd = Math.hypot(p.x - ex, p.y - ey) || 1;
                        let rx = (p.x - ex) / dd, ry = (p.y - ey) / dd;
                        // Not into the wall: the component towards a near wall turns into a push off it.
                        if (p.x - a.leftX < PIN_WALL) rx = Math.max(rx, 0.6);
                        if (a.rightX - p.x < PIN_WALL) rx = Math.min(rx, -0.6);
                        if (p.y - a.topY < PIN_WALL) ry = Math.max(ry, 0.6);
                        if (a.bottomY - p.y < PIN_WALL) ry = Math.min(ry, -0.6);
                        act[0] = quantizeMove(rx, ry);
                    }
                } else {
                    act[1] = 2;
                    act[2] = 1;
                    act[3] = 0;
                }
            }
            const hp0 = t0.healthData.values.health, hp1 = t1.healthData.values.health;
            const done = duel.step(act, 0, 4, rew);
            const lost0 = Math.max(0, hp0 - (t0.hash === 0 || t0.deletionAnimation ? 0 : t0.healthData.values.health)) / t0.healthData.values.maxHealth;
            const lost1 = Math.max(0, hp1 - (t1.hash === 0 || t1.deletionAnimation ? 0 : t1.healthData.values.health)) / t1.healthData.values.maxHealth;
            steps++;
            for (const s of SITUATIONS) {
                if (!now[s]) continue;
                sit[s].steps++;
                sit[s].dealt += lost1;
                sit[s].taken += lost0;
            }
            if (done !== Done.No) {
                const info = duel.info();
                hpLeft += info.hp0;
                if (info.outcome > 0) w++;
                else if (info.outcome < 0) l++;
                else d++;
                break;
            }
        }
    }
    const secs = (n: number) => (n * 2) / TPS;
    if (FIN_HP === FINISH_HP && FIN_AGE * TPS === FINISH_TICKS && ruleDiff) console.log(`   finish rule differs from lowoff in ${ruleDiff} steps`);
    const label = oppMode === "none" ? mode : `${mode}, opponent ${oppMode}`;
    console.log(`${name} [${label}]: W${w} L${l} D${d}, hp left ${(hpLeft / episodes).toFixed(2)}, ${(secs(steps) / episodes).toFixed(1)} s`);
    for (const s of SITUATIONS) {
        const x = sit[s];
        if (!x.steps) continue;
        console.log(`   ${s.padEnd(7)} ${String(Math.round((100 * x.steps) / steps)).padStart(3)}% of steps, policy buttons ${pct(x.btn).padEnd(9)} ` +
            `| per second: enemy lost ${((100 * x.dealt) / secs(x.steps)).toFixed(1)}% hp, bot lost ${((100 * x.taken) / secs(x.steps)).toFixed(1)}%`);
    }
}
