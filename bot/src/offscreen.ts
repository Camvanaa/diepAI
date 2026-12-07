// Off-screen study: how well the bot knows where an enemy it cannot see is, and how its chases go right
// after losing sight. Training duels with argmax actions, measured against the ground truth the bot lacks.
//   [SEED=n] [ARENA=size] [AGGR=0..1] [OPP_POLICY=other.dpol] [FORCE_RIGHT=1] node bot/out/offscreen.js POLICY.dpol "self:Overlord,retreat-drone:Overlord" EPISODES
// self:Overlord puts the policy (or OPP_POLICY) on the other side too. FORCE_RIGHT holds right click on
// the enemy anchor for the first FORCE_SEC (default 3) seconds after losing sight, for comparison.
// Estimators of where the enemy is (median error in units, by time since it left the screen):
//   belief     what the bot uses (obs.ts: last sighting, or its bullets)
//   last seen  where it was last on screen
//   DR Hs      last seen + last seen velocity for up to H seconds (dead reckoning), kept inside the arena
//   drones     centroid of its drones on the bot's screen (only when some are)
//   behind R   R units behind that centroid, as seen from the bot (an Overlord steers its drones from
//              up to its screen size away, so it is usually beyond them)
//   DR2+dir    DR 2s, but moved onto the line from the bot through the drone centroid at the same distance
import Drone from "../../diepcustom/src/Entity/Tank/Projectile/Drone";
import type TankBody from "../../diepcustom/src/Entity/Tank/TankBody";
import { Duel, Done } from "../../env/src/duel";
import { OBS_DIM, viewExtents } from "../../env/src/obs";
import { ROSTER } from "../../env/src/roster";
import { installSeededRandom, patchHashGrid, routeConsoleToStderr } from "../../env/src/engine";
import { Policy } from "./policy";

routeConsoleToStderr();
patchHashGrid();
installSeededRandom(parseInt(process.env.SEED || "5", 10));

const [policyPath, oppsArg, epArg = "20"] = process.argv.slice(2);
const policy = new Policy(policyPath);
const oppPolicy = process.env.OPP_POLICY ? new Policy(process.env.OPP_POLICY) : policy;
const episodes = parseInt(epArg, 10);
const forceRight = process.env.FORCE_RIGHT === "1";
const forceSec = parseFloat(process.env.FORCE_SEC || "3");
const duel = new Duel();
if (process.env.ARENA) duel.fixedArena = parseInt(process.env.ARENA, 10);
if (process.env.AGGR) duel.fixedAggression = parseFloat(process.env.AGGR);
const obs0 = new Float32Array(OBS_DIM);
const obs1 = new Float32Array(OBS_DIM);
const act = new Int32Array(8);
const rew = new Float32Array(2);
const TPS = 25;
const BINS = [0, 0.5, 1, 2, 4, 8, 16, Infinity];
const DR = [0.5, 1, 2, 4];
const BEHIND = [800, 1500];
const EST = ["belief", "last seen", ...DR.map((h) => `DR ${h}s`), "drones", ...BEHIND.map((r) => `behind ${r}`), "DR2+dir"];

function binOf(sec: number) {
    for (let i = 0; i + 1 < BINS.length; ++i) if (sec < BINS[i + 1]) return i;
    return BINS.length - 2;
}

function binLabel(i: number) {
    return BINS[i + 1] === Infinity ? `>${BINS[i]}s` : `${BINS[i]}-${BINS[i + 1]}s`;
}

function median(v: number[]) {
    if (!v.length) return NaN;
    const s = v.slice().sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
}

/** Centroid of `owner`'s drones on `viewer`'s screen, or null. */
function visibleDrones(viewer: TankBody, owner: TankBody): [number, number] | null {
    const cam = viewer.cameraEntity.cameraData.values;
    const [vw, vh] = viewExtents(cam.FOV);
    const ents = duel.game.entities;
    let n = 0, sx = 0, sy = 0;
    for (let id = 0; id <= ents.lastId; ++id) {
        const e = ents.inner[id];
        if (!(e instanceof Drone) || e.hash === 0 || e.deletionAnimation || e.relationsData.values.owner !== owner) continue;
        const p = e.positionData.values;
        if (Math.abs(p.x - cam.cameraX) >= vw || Math.abs(p.y - cam.cameraY) >= vh) continue;
        n++;
        sx += p.x;
        sy += p.y;
    }
    return n ? [sx / n, sy / n] : null;
}

const pad = (s: string | number, n: number) => String(s).padEnd(n);

for (const name of oppsArg.split(",")) {
    const opp = ROSTER.findIndex((r) => r.name === name);
    if (opp < 0) throw new Error(`unknown opponent ${name}`);
    const err: number[][][] = BINS.slice(1).map(() => EST.map(() => []));
    let steps = 0, offSteps = 0, beliefSteps = 0, droneSteps = 0;
    // Spells off screen: count, right clicks in their first second, back on screen within 3 s,
    // enemy health lost in their first 3 s, and duels that ended during one (won / lost).
    let spells = 0, first = 0, firstRight = 0, back3 = 0, hpLost3 = 0, endWin = 0, endLoss = 0;
    let w = 0, l = 0, d = 0;
    for (let ep = 0; ep < episodes; ++ep) {
        duel.reset(opp);
        const external = duel.opponentExternal;
        let seen: { tick: number; x: number; y: number; vx: number; vy: number } | null = null;
        let spell: { start: number; hp: number; counted3: boolean } | null = null;
        for (;;) {
            duel.observe(0, obs0, 0);
            const d0 = policy.act(obs0, 0, 0);
            act[0] = d0.move;
            act[1] = d0.btn;
            act[2] = d0.anchor;
            act[3] = d0.offset;
            if (external) {
                duel.observe(1, obs1, 0);
                const d1 = oppPolicy.act(obs1, 0, 0);
                act[4] = d1.move;
                act[5] = d1.btn;
                act[6] = d1.anchor;
                act[7] = d1.offset;
            }
            const t0 = duel.sides[0].tank as TankBody;
            const t1 = duel.sides[1].tank as TankBody;
            const tick = duel.game.tick;
            const ep1 = t1.positionData.values;
            const hp1 = t1.healthData.values.health / t1.healthData.values.maxHealth;
            const sees = obs0[28] === 1;
            steps++;
            if (sees) {
                if (spell && !spell.counted3) {
                    if (tick - spell.start <= 3 * TPS) back3++;
                    hpLost3 += Math.max(0, spell.hp - hp1);
                }
                spell = null;
                seen = { tick, x: ep1.x, y: ep1.y, vx: t1.velocity.x, vy: t1.velocity.y };
            } else if (seen) {
                offSteps++;
                if (!spell) {
                    spell = { start: tick, hp: hp1, counted3: false };
                    spells++;
                }
                const since = tick - spell.start;
                if (forceRight && since <= forceSec * TPS) {
                    act[1] = 2;
                    act[2] = 1;
                }
                if (since <= TPS) {
                    first++;
                    if (act[1] === 2) firstRight++;
                }
                if (!spell.counted3 && since > 3 * TPS) {
                    spell.counted3 = true;
                    hpLost3 += Math.max(0, spell.hp - hp1);
                }
                const b = binOf((tick - seen.tick) / TPS);
                const st = duel.sides[0].st;
                const e = err[b];
                if (obs0[42] === 1) {
                    beliefSteps++;
                    e[0].push(Math.hypot(st.seenX - ep1.x, st.seenY - ep1.y));
                }
                e[1].push(Math.hypot(seen.x - ep1.x, seen.y - ep1.y));
                const a = duel.game.arena.arenaData.values;
                const clampX = (x: number) => Math.max(a.leftX + 50, Math.min(a.rightX - 50, x));
                const clampY = (y: number) => Math.max(a.topY + 50, Math.min(a.bottomY - 50, y));
                const k0 = tick - seen.tick;
                let dr2x = 0, dr2y = 0;
                DR.forEach((h, i) => {
                    const k = Math.min(k0, h * TPS);
                    const x = clampX(seen!.x + seen!.vx * k);
                    const y = clampY(seen!.y + seen!.vy * k);
                    if (h === 2) [dr2x, dr2y] = [x, y];
                    e[2 + i].push(Math.hypot(x - ep1.x, y - ep1.y));
                });
                const dr = visibleDrones(t0, t1);
                if (dr) {
                    droneSteps++;
                    const j = 2 + DR.length;
                    e[j].push(Math.hypot(dr[0] - ep1.x, dr[1] - ep1.y));
                    const p0 = t0.positionData.values;
                    const len = Math.hypot(dr[0] - p0.x, dr[1] - p0.y) || 1;
                    const ux = (dr[0] - p0.x) / len;
                    const uy = (dr[1] - p0.y) / len;
                    BEHIND.forEach((r, i) => e[j + 1 + i].push(Math.hypot(clampX(dr[0] + ux * r) - ep1.x, clampY(dr[1] + uy * r) - ep1.y)));
                    const dd = Math.hypot(dr2x - p0.x, dr2y - p0.y);
                    e[j + 1 + BEHIND.length].push(Math.hypot(clampX(p0.x + ux * dd) - ep1.x, clampY(p0.y + uy * dd) - ep1.y));
                }
            }
            const done = duel.step(act, 0, 4, rew);
            if (done !== Done.No) {
                const info = duel.info();
                if (info.outcome > 0) w++;
                else if (info.outcome < 0) l++;
                else d++;
                if (spell) {
                    if (info.outcome > 0) endWin++;
                    else if (info.outcome < 0) endLoss++;
                    if (!spell.counted3) hpLost3 += Math.max(0, spell.hp - info.hp1);
                }
                break;
            }
        }
    }
    console.log(`\n${name}: W${w} L${l} D${d}, enemy off screen ${Math.round((100 * offSteps) / steps)}% of the time ` +
        `(bot has a belief ${Math.round((100 * beliefSteps) / (offSteps || 1))}% of it, enemy drones visible ${Math.round((100 * droneSteps) / (offSteps || 1))}%)`);
    console.log(`   lost sight ${spells} times: right click in the first second ${Math.round((100 * firstRight) / (first || 1))}%, ` +
        `back on screen within 3 s ${Math.round((100 * back3) / (spells || 1))}%, enemy health lost in the first 3 s ${(100 * hpLost3 / (spells || 1)).toFixed(1)}% on average, ` +
        `duels ending while off screen: ${endWin} won, ${endLoss} lost`);
    console.log(`   ${pad("since lost", 11)}${pad("steps", 7)}${EST.map((s) => pad(s, 11)).join("")}`);
    err.forEach((row, b) => {
        const n = row[1].length;
        if (!n) return;
        console.log(`   ${pad(binLabel(b), 11)}${pad(n, 7)}${row.map((v) => pad(v.length ? Math.round(median(v)) : "-", 11)).join("")}`);
    });
}
