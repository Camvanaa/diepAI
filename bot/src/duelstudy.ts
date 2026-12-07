// Where a fleet candidate's Overlord loses to 690M: paired episodes in the training engine with the official
// duel settings (argmax both, aggression 0.8, 20% wall starts, 3000 ticks), one JSON line per game on stdout.
//   [SEED=n] [AGGR=0.8] [CORNER=0.2] node bot/out/duelstudy.js CAND.dpol ANCHOR.dpol FIRST COUNT [BELIEF.dbel] > out.jsonl
// Episode k (FIRST <= k < FIRST + COUNT) is seeded SEED + k and played twice: the candidate on side 0, then on
// side 1 (in wall starts side 0 is the pinned one). BELIEF: the candidate's learned enemy position (duel.ts).
// Per step (2 ticks) both sides: health, sees the enemy, own drones alive, within 400 of the enemy tank and
// entirely off its own screen (out), button, mouse anchor, distance to the nearest wall; the tank distance; and
// whether the candidate's decision was overridden (fin: the finish-off rule or the probe).
// ANCHOR_BELIEF=X.dbel: the anchor's own learned enemy position (e.g. 185EMAv4c with v4c), else hand-made.
// STUDY_TEMP=1: sample both sides as in league play (default 0, argmax). STUDY_FRESH=1: isolate each game.
// FINISH=1: the live server's finish-off rule on the candidate (env/src/action.ts finishOff, as bot/src/bot.ts).
// LONG_ORACLE=0.75 moves only the candidate's position estimate toward truth (offline only).
// ORACLE_WINDOW=long (default) requires >6 s without sight; all uses any step where v5 supplies an estimate.
// Probe CAND_OFF=none|right|chase: whenever the candidate does not see the enemy tank (with CAND_OFF_SEC=s only in
// the first s seconds after it last saw it), its button is forced to none (drones idle around it) or right (repel),
// the rest of its decision unchanged; chase = right click on the enemy anchor without offset (finishOff's override).
// CAND_OFF_IF=engaged: only after losing sight while at least ENGAGE_N (2) of its drones were within 400 of the enemy.
// ANCHOR_JITTER=R [JITTER_TICKS=12]: a fast mouse on the anchor side (player report 2): its mouse circles R units
// around where its action puts it, one turn per JITTER_TICKS ticks, inside its mouse box. JITTER_MODE=self circles
// around its own tank instead (its drones orbit it: a shield), JITTER_BTN=left|right holds that button meanwhile
// (right with the own-tank anchor: plain repel, the drones pushed outwards all around). JITTER_WHEN=attacked: only
// while at least 2 of the candidate's drones were within 400 of the anchor's tank at the last step (jit: on or off).
// SPIN_OBS=tank|all [SPIN_R=1200] [SPIN_TICKS=40]: only the candidate's observation changes, the game does not: it
// sees the enemy as if the enemy's mouse circled SPIN_R around the enemy tank once per SPIN_TICKS ticks, i.e. the
// angle of the enemy tank token (a tank faces its mouse) and, with all, of the enemy drones that face its mouse
// (left click) or away from it (right click).
// Also per step: the candidate's estimate error while the enemy is off its screen (berr, -1 otherwise), both
// sides' drones' mean distance to the enemy tank (dd, -1 without drones) and the candidate's mouse distance from the
// enemy tank after its action while it sees it (aim, -1 otherwise).
import type TankBody from "../../diepcustom/src/Entity/Tank/TankBody";
import Drone from "../../diepcustom/src/Entity/Tank/Projectile/Drone";
import { finishOff, pointerFrame } from "../../env/src/action";
import { BeliefNet } from "../../env/src/beliefnet";
import { Done, Duel } from "../../env/src/duel";
import { installSeededRandom, patchHashGrid, routeConsoleToStderr } from "../../env/src/engine";
import { FLEET_OL } from "../../env/src/fleet";
import { F_DIM, S_DIM, T_MAX, viewExtents } from "../../env/src/obs";
import { ROSTER } from "../../env/src/roster";
import { Policy } from "./policy";

routeConsoleToStderr();
patchHashGrid();
const [candPath, anchorPath, firstArg, countArg, beliefPath] = process.argv.slice(2);
const cand = new Policy(candPath);
const anchor = new Policy(anchorPath);
const first = parseInt(firstArg, 10), count = parseInt(countArg, 10);
const seat = process.env.STUDY_SEAT;
if (seat !== undefined && seat !== "0" && seat !== "1") throw new Error("STUDY_SEAT must be 0 or 1");
const seed = parseInt(process.env.SEED || "915311", 10);
const temperature = Number(process.env.STUDY_TEMP ?? 0);
if (!Number.isFinite(temperature) || temperature < 0) throw new Error("STUDY_TEMP must be non-negative");
const fresh = process.env.STUDY_FRESH === "1";
const opp = ROSTER.findIndex((r) => r.name === "self:Overlord");
const candBelief = beliefPath ? new BeliefNet(beliefPath) : null;
const anchorBelief = process.env.ANCHOR_BELIEF ? new BeliefNet(process.env.ANCHOR_BELIEF) : null;
const longOracle = process.env.LONG_ORACLE;
const oracleWindow = process.env.ORACLE_WINDOW ?? "long";
if (oracleWindow !== "long" && oracleWindow !== "all") throw new Error("ORACLE_WINDOW must be long or all");
const oracleScale = Number(longOracle ?? 1);
if (longOracle !== undefined) {
    if (!candBelief || !longOracle.trim() || !Number.isFinite(oracleScale) || oracleScale < 0 || oracleScale > 1) {
        throw new Error("LONG_ORACLE requires a candidate belief and a scale in [0, 1]");
    }
}
const finish = process.env.FINISH === "1";
const candOff = { "": -1, none: 0, right: 2, chase: 2 }[process.env.CAND_OFF ?? ""];
if (candOff === undefined) throw new Error("CAND_OFF is none, right or chase");
const chase = process.env.CAND_OFF === "chase";
const offTicks = process.env.CAND_OFF_SEC ? parseFloat(process.env.CAND_OFF_SEC) * 25 : Infinity;
const offIf = process.env.CAND_OFF_IF ?? "";
if (offIf !== "" && offIf !== "engaged") throw new Error("CAND_OFF_IF is engaged");
const engageN = parseInt(process.env.ENGAGE_N ?? "2", 10);
const jitterR = parseFloat(process.env.ANCHOR_JITTER ?? "0");
const jitterTicks = parseFloat(process.env.JITTER_TICKS ?? "12");
const jitterSelf = process.env.JITTER_MODE === "self";
if (!["", "target", "self"].includes(process.env.JITTER_MODE ?? "")) throw new Error("JITTER_MODE is target or self");
const jitterBtn = { "": -1, keep: -1, left: 1, right: 2 }[process.env.JITTER_BTN ?? ""];
if (jitterBtn === undefined) throw new Error("JITTER_BTN is keep, left or right");
const jitterWhen = process.env.JITTER_WHEN ?? "";
if (jitterWhen !== "" && jitterWhen !== "attacked") throw new Error("JITTER_WHEN is attacked");
const spinObs = process.env.SPIN_OBS ?? "";
if (!["", "tank", "all"].includes(spinObs)) throw new Error("SPIN_OBS is tank or all");
const spinR = parseFloat(process.env.SPIN_R ?? "1200");
const spinTicks = parseFloat(process.env.SPIN_TICKS ?? "40");
process.stderr.write(`duelstudy: seed ${seed}, belief ${beliefPath || "hand-made"}, anchor belief ${process.env.ANCHOR_BELIEF || "hand-made"}, ` +
    `finish rule ${finish ? "on" : "off"}, probe ${process.env.CAND_OFF || "none"}${process.env.CAND_OFF_SEC ? ` for ${process.env.CAND_OFF_SEC} s` : ""}` +
    `${offIf ? ` if ${offIf} (${engageN} drones)` : ""}${jitterR > 0 ? `, anchor mouse circling ${jitterR} per ${jitterTicks} ticks around ` +
        `${jitterSelf ? "its tank" : "its target"}${jitterBtn > 0 ? ` holding ${process.env.JITTER_BTN}` : ""}${jitterWhen ? ` when ${jitterWhen}` : ""}` : ""}` +
    `${spinObs ? `, candidate sees the enemy's ${spinObs === "all" ? "tank and drone" : "tank"} angles as if its mouse circled ${spinR} per ${spinTicks} ticks` : ""}\n`);

/** SPIN_OBS: rewrites the enemy tank and drone token angles in the candidate's observation (env/src/obs.ts layout). */
const spun = { tank: 0, toward: 0, away: 0, kept: 0 };
function spinAngles(o: Float32Array, self: TankBody, enemy: TankBody) {
    const sp = self.positionData.values, ep = enemy.positionData.values, rm = enemy.inputs.mouse;
    const th = (2 * Math.PI * duel.game.tick) / spinTicks;
    const fx = ep.x + spinR * Math.cos(th), fy = ep.y + spinR * Math.sin(th);
    for (let k = 0; k < T_MAX; ++k) {
        const b = S_DIM + k * F_DIM;
        const isTank = o[b + 1] === 1, isDrone = o[b + 2] === 1;  // Tok.EnemyTank, Tok.EnemyDrone
        if (!isTank && !(isDrone && spinObs === "all")) continue;
        const x = sp.x + o[b + 8] * 1000, y = sp.y + o[b + 9] * 1000;
        let ang = Math.atan2(fy - y, fx - x);
        if (isDrone) {
            const cur = Math.atan2(o[b + 20], o[b + 19]), toMouse = Math.atan2(rm.y - y, rm.x - x);
            const diff = Math.abs(Math.atan2(Math.sin(cur - toMouse), Math.cos(cur - toMouse)));
            if (Math.PI - diff < 0.15) {
                ang += Math.PI;
                spun.away++;
            } else if (diff < 0.15) {
                spun.toward++;
            } else {
                spun.kept++;  // not steered by the mouse (idle or auto-attacking)
                continue;
            }
        } else {
            spun.tank++;
        }
        o[b + 19] = Math.cos(ang);
        o[b + 20] = Math.sin(ang);
    }
}

// Start conditions duel.reset() draws internally.
let cornered = false, filled = 0;
let jitterSide = -1, jitterOn = false;
function newDuel() {
const duel = new Duel();
duel.fleet = true;
duel.fixedAggression = parseFloat(process.env.AGGR ?? "0.8");
duel.cornerChance = parseFloat(process.env.CORNER ?? "0.2");
duel.beliefOracleScale = oracleScale;
duel.beliefOracleMinUnseenTicks = oracleWindow === "long" ? 6 * 25 : 0;
duel.beliefOraclePositionOnly = true;
const d = duel as any;
const placeCornered = d.placeCornered.bind(duel), fillDrones = d.fillDrones.bind(duel);
d.placeCornered = (...a: unknown[]) => ((cornered = true), placeCornered(...a));
d.fillDrones = (...a: unknown[]) => (filled++, fillDrones(...a));
// The anchor's fast mouse goes on top of its applied action, before the ticks (duel.step applies both, then ticks).
if (jitterR > 0) {
    const applyAction = d.applyAction.bind(duel);
    d.applyAction = (s: { tank: TankBody; st: { mouseX: number; mouseY: number } }, a: Int32Array, o: number) => {
        applyAction(s, a, o);
        if (jitterSide < 0 || s !== duel.sides[jitterSide] || !jitterOn) return;
        const f = pointerFrame(s.tank), m = s.tank.inputs.mouse;
        const th = (2 * Math.PI * duel.game.tick) / jitterTicks;
        const cx = jitterSelf ? f.x : m.x, cy = jitterSelf ? f.y : m.y;
        const x = Math.max(f.x0, Math.min(f.x1, cx + jitterR * Math.cos(th)));
        const y = Math.max(f.y0, Math.min(f.y1, cy + jitterR * Math.sin(th)));
        s.tank.inputs.mouse.set({ x, y });
        s.st.mouseX = x;
        s.st.mouseY = y;
    };
}
return duel;
}

let duel = newDuel();
const obs = [new Float32Array(duel.obsDim), new Float32Array(duel.obsDim)];
const act = new Int32Array(8);
const rew = new Float32Array(2);
const r1 = (x: number) => Math.round(x);
const r3 = (x: number) => Math.round(x * 1000) / 1000;

for (let k = first; k < first + count; ++k) {
    for (const cs of seat === undefined ? [0, 1] : [Number(seat)]) {
        installSeededRandom(seed + k);
        // A reused engine carries tick/entity state across rounds. Isolate every A/B round.
        if (fresh || longOracle !== undefined) duel = newDuel();
        // Each side's own module: side 0 uses duel.belief, side 1 duel.belief1 if set (else duel.belief).
        const nets = cs === 0 ? [candBelief, anchorBelief] : [anchorBelief, candBelief];
        duel.belief = nets[0] ?? nets[1];
        duel.belief1 = nets[0] && nets[1] ? nets[1] : null;
        duel.beliefSides = [!!nets[0], !!nets[1]];
        duel.beliefOracle = longOracle === undefined || duel.beliefOracleScale === 1 ? -1 : cs;
        (duel as any).beliefMem = null;  // made again for this pair of modules at reset
        cornered = false;
        filled = 0;
        duel.reset(opp, FLEET_OL, FLEET_OL);
        const t = [duel.sides[0].tank as TankBody, duel.sides[1].tank as TankBody];
        const a = duel.game.arena.arenaData.values;
        const wall = (p: { x: number; y: number }) => Math.min(p.x - a.leftX, a.rightX - p.x, p.y - a.topY, a.bottomY - p.y);
        const hp = (i: number) => t[i].healthData.values.health / t[i].healthData.values.maxHealth;
        const pol = cs === 0 ? [cand, anchor] : [anchor, cand];
        const ts: Record<string, number[][]> = { hp: [[], []], vis: [[], []], dr: [[], []], near: [[], []], out: [[], []], dd: [[], []],
            btn: [[], []], anc: [[], []], wall: [[], []], dist: [[]], fin: [[]], berr: [[]], msp: [[], []], jit: [[]], aim: [[]] };
        const relPrev: ([number, number] | null)[] = [null, null];
        const p0 = t[0].positionData.values, p1 = t[1].positionData.values;
        const start = { size: r1(a.rightX - a.leftX), cornered, filled: filled > 0, hp: [r3(hp(0)), r3(hp(1))], dist: r1(Math.hypot(p1.x - p0.x, p1.y - p0.y)) };
        jitterSide = jitterR > 0 ? 1 - cs : -1;
        let nearAtSight = 0;  // candidate drones within 400 of the enemy at the last step it saw it
        let attacked = 0;     // candidate drones within 400 of the anchor's tank at the last step
        let done: Done;
        do {
            let fin = 0;
            jitterOn = jitterR > 0 && (jitterWhen !== "attacked" || attacked >= 2);
            ts.jit[0].push(jitterOn ? 1 : 0);
            for (const s of [0, 1]) {
                duel.observe(s, obs[s], 0);
                if (spinObs && s === cs) spinAngles(obs[s], t[s], t[1 - s]);
                const dec = pol[s].act(obs[s], 0, temperature);
                if (s === cs) {
                    const side = duel.sides[s];
                    const sinceSight = side.st.sightTick >= 0 ? duel.game.tick - side.st.sightTick : Infinity;
                    const engaged = offIf !== "engaged" || nearAtSight >= engageN;
                    if (finish && side.view && finishOff(side.st, side.view, duel.game.tick)) {
                        dec.btn = 2; dec.anchor = 1; dec.offset = 0; fin = 1;
                    } else if (candOff >= 0 && obs[s][28] <= 0.5 && sinceSight <= offTicks && engaged) {
                        dec.btn = candOff;
                        if (chase) { dec.anchor = 1; dec.offset = 0; }
                        fin = 2;
                    }
                    const v = side.view, e = t[1 - s].positionData.values;
                    ts.berr[0].push(obs[s][28] <= 0.5 && v && v.hasTarget ? r1(Math.hypot(v.targetX - e.x, v.targetY - e.y)) : -1);
                } else if (s === jitterSide && jitterOn && jitterBtn > 0) {
                    dec.btn = jitterBtn;
                    if (jitterBtn === 2) dec.anchor = 0;  // plain repel, not the steering of right click on the enemy
                }
                act.set([dec.move, dec.btn, dec.anchor, dec.offset], 4 * s);
                ts.vis[s].push(obs[s][28] > 0.5 ? 1 : 0);
                ts.btn[s].push(dec.btn);
                ts.anc[s].push(dec.anchor);
            }
            ts.fin[0].push(fin);
            const dr = [0, 0], near = [0, 0], out = [0, 0], dsum = [0, 0];
            const cams = [t[0].cameraEntity.cameraData.values, t[1].cameraEntity.cameraData.values];
            const ext = [viewExtents(cams[0].FOV), viewExtents(cams[1].FOV)];
            const ents = duel.game.entities;
            for (let id = 0; id <= ents.lastId; ++id) {
                const e = ents.inner[id];
                if (!(e instanceof Drone) || e.hash === 0 || e.deletionAnimation) continue;
                const o = e.relationsData.values.owner === t[0] ? 0 : e.relationsData.values.owner === t[1] ? 1 : -1;
                if (o < 0) continue;
                dr[o]++;
                const q = t[1 - o].positionData.values, p = e.positionData.values;
                const dq = Math.hypot(p.x - q.x, p.y - q.y);
                dsum[o] += dq;
                if (dq < 400) near[o]++;
                // Entirely off its owner's 16:9 screen (the test env/src/obs.ts uses for what a tank sees).
                const r = e.physicsData.values.size, c = cams[o], [vw, vh] = ext[o];
                if (p.x - r >= c.cameraX + vw || p.x + r <= c.cameraX - vw || p.y - r >= c.cameraY + vh || p.y + r <= c.cameraY - vh) out[o]++;
            }
            for (const s of [0, 1]) {
                ts.hp[s].push(r3(hp(s)));
                ts.dr[s].push(dr[s]);
                ts.near[s].push(near[s]);
                ts.out[s].push(out[s]);
                ts.dd[s].push(dr[s] ? r1(dsum[s] / dr[s]) : -1);
                ts.wall[s].push(r1(wall(t[s].positionData.values)));
            }
            if (ts.vis[cs][ts.vis[cs].length - 1]) nearAtSight = near[cs];
            attacked = near[cs];
            ts.dist[0].push(r1(Math.hypot(p1.x - p0.x, p1.y - p0.y)));
            done = duel.step(act, 0, 4, rew);
            // Mouse speed relative to the own tank per decision (as human_sight.py measures players).
            for (const s of [0, 1]) {
                const m = t[s].inputs.mouse, p = t[s].positionData.values;
                const rx = m.x - p.x, ry = m.y - p.y;
                ts.msp[s].push(relPrev[s] ? r1(Math.hypot(rx - relPrev[s][0], ry - relPrev[s][1])) : -1);
                relPrev[s] = [rx, ry];
            }
            const cm = t[cs].inputs.mouse, ep = t[1 - cs].positionData.values;
            ts.aim[0].push(ts.vis[cs][ts.vis[cs].length - 1] ? r1(Math.hypot(cm.x - ep.x, cm.y - ep.y)) : -1);
        } while (done === Done.No);
        const info = duel.info();
        process.stdout.write(JSON.stringify({ k, cs, outcome: cs === 0 ? info.outcome : -info.outcome, ticks: info.ticks, end_hp: [r3(info.hp0), r3(info.hp1)], start, ts }) + "\n");
    }
}
if (spinObs) process.stderr.write(`duelstudy: angles rewritten: ${spun.tank} enemy tank tokens, enemy drone tokens ${spun.toward} facing its mouse, ` +
    `${spun.away} facing away, ${spun.kept} kept\n`);
