// Button usage, wall/corner deaths and off-screen chasing of a policy in training duels (argmax actions).
//   [CORNER=0..1] [HERD=0..1] [RETREAT=0..1] [EDGE=0..1] [ARENA=size] [AGGR=0..1] [FORCE_RIGHT=1|2 [FORCE_AGE=s]] node bot/out/behavior.js POLICY.dpol "gunner-hi:Penta Shot,brawler-hi:Penta Shot" EPISODES
// CORNER: share of cornered starts, HERD / RETREAT / EDGE: share of herding / retreating / edge-sniping
// opponents, ARENA: fixed arena size, AGGR: aggression index of both sides (default random),
// FORCE_RIGHT: while the enemy is off screen (and believed to be
// somewhere seen at most FORCE_AGE seconds ago), hold right click on the enemy anchor instead of the
// policy's choice (would repel chasing pay off?); 1 = also no mouse offset, 2 = the policy's offset.
import { Duel, Done } from "../../env/src/duel";
import { FRAMESKIP } from "../../env/src/action";
import { MEMORY_TICKS, OBS_DIM } from "../../env/src/obs";
import { ROSTER } from "../../env/src/roster";
import { scriptedOverrides } from "../../env/src/scripted";
import { installSeededRandom, patchHashGrid, routeConsoleToStderr } from "../../env/src/engine";
import { Policy } from "./policy";

routeConsoleToStderr();
patchHashGrid();
installSeededRandom(parseInt(process.env.SEED || "5", 10));

const [policyPath, oppsArg, epArg = "20"] = process.argv.slice(2);
const policy = new Policy(policyPath);
const episodes = parseInt(epArg, 10);
const duel = new Duel();
if (process.env.CORNER) duel.cornerChance = parseFloat(process.env.CORNER);
if (process.env.HERD) scriptedOverrides.herd = parseFloat(process.env.HERD);
if (process.env.RETREAT) scriptedOverrides.retreat = parseFloat(process.env.RETREAT);
if (process.env.EDGE) scriptedOverrides.edge = parseFloat(process.env.EDGE);
if (process.env.ARENA) duel.fixedArena = parseInt(process.env.ARENA, 10);
if (process.env.AGGR) duel.fixedAggression = parseFloat(process.env.AGGR);
const forceRight = parseInt(process.env.FORCE_RIGHT || "0", 10);
const forceAge = (parseFloat(process.env.FORCE_AGE || "60") * 25) / MEMORY_TICKS;
const obs = new Float32Array(OBS_DIM);
const act = new Int32Array(8);
const rew = new Float32Array(2);

for (const name of oppsArg.split(",")) {
    const opp = ROSTER.findIndex((r) => r.name === name);
    if (opp < 0) throw new Error(`unknown opponent ${name}`);
    const btn = { all: [0, 0, 0], close: [0, 0, 0], wall: [0, 0, 0], corner: [0, 0, 0] };
    // Enemy off screen but remembered (obs slot 42): buttons, anchors and damage dealt meanwhile.
    const off = { btn: [0, 0, 0], anchor: [0, 0, 0] };
    let w = 0, l = 0, d = 0, lossWall = 0, lossCorner = 0, wallTicks = 0, steps = 0;
    let offSteps = 0, dealt = 0, dealtOff = 0;
    // Off-screen belief from bullets: how often, and how far from the real enemy (belief vs truth).
    let bulletSteps = 0, bulletErr = 0, memErr = 0;
    let hpLeft = 0;
    for (let ep = 0; ep < episodes; ++ep) {
        duel.reset(opp);
        for (;;) {
            duel.observe(0, obs, 0);
            const dec = policy.act(obs, 0, 0);
            act[0] = dec.move;
            act[1] = dec.btn;
            act[2] = dec.anchor;
            act[3] = dec.offset;
            if (forceRight && obs[42] === 1 && obs[45] <= forceAge) {
                act[1] = 2;
                act[2] = 1;
                if (forceRight === 1) act[3] = 0;
            }
            const t0 = duel.sides[0].tank!;
            const t1 = duel.sides[1].tank!;
            const a = duel.game.arena.arenaData.values;
            const p = t0.positionData.values;
            const wx = Math.min(p.x - a.leftX, a.rightX - p.x);
            const wy = Math.min(p.y - a.topY, a.bottomY - p.y);
            const nearWall = Math.min(wx, wy) < 350;
            const inCorner = Math.max(wx, wy) < 600;
            const ed = Math.hypot(t1.positionData.values.x - p.x, t1.positionData.values.y - p.y);
            btn.all[act[1]]++;
            if (ed < 900) btn.close[act[1]]++;
            if (nearWall) btn.wall[act[1]]++;
            if (inCorner) btn.corner[act[1]]++;
            if (nearWall) wallTicks++;
            steps++;
            const remembered = obs[42] === 1;
            if (remembered) {
                off.btn[act[1]]++;
                off.anchor[act[2]]++;
                offSteps++;
                const st = duel.sides[0].st;
                const err = Math.hypot(st.seenX - t1.positionData.values.x, st.seenY - t1.positionData.values.y);
                if (st.fromBullets) {
                    bulletSteps++;
                    bulletErr += err;
                } else {
                    memErr += err;
                }
            }
            const hpBefore = t1.healthData.values.health;
            const done = duel.step(act, 0, 4, rew);
            const hpAfter = t1.hash === 0 || t1.deletionAnimation ? 0 : t1.healthData.values.health;
            const loss = Math.max(0, hpBefore - hpAfter) / t1.healthData.values.maxHealth;
            dealt += loss;
            if (remembered) dealtOff += loss;
            if (done !== Done.No) {
                const info = duel.info();
                hpLeft += info.hp0;
                if (info.outcome > 0) w++;
                else if (info.outcome < 0) {
                    l++;
                    if (nearWall) lossWall++;
                    if (inCorner) lossCorner++;
                } else d++;
                break;
            }
        }
    }
    const pct = (v: number[]) => {
        const s = v.reduce((x, y) => x + y, 0) || 1;
        return v.map((x) => `${Math.round((100 * x) / s)}%`).join("/");
    };
    const sec = (steps * FRAMESKIP) / 25 / episodes;
    console.log(`${name.padEnd(24)} W${w} L${l} D${d} | ${sec.toFixed(1)} s, hp left ${(hpLeft / episodes).toFixed(2)} | ` +
        `losses at wall ${lossWall}, in corner ${lossCorner} | time near wall ${Math.round((100 * wallTicks) / steps)}%`);
    console.log(`   buttons none/left/right: all ${pct(btn.all)}  close ${pct(btn.close)}  near wall ${pct(btn.wall)}  corner ${pct(btn.corner)}`);
    console.log(`   enemy off screen ${Math.round((100 * offSteps) / steps)}% of the time: buttons none/left/right ${pct(off.btn)}, ` +
        `anchors self/enemy/drones ${pct(off.anchor)}; damage dealt meanwhile ${Math.round((100 * dealtOff) / (dealt || 1))}% of all`);
    const memSteps = offSteps - bulletSteps;
    console.log(`   off-screen belief from bullets ${Math.round((100 * bulletSteps) / (offSteps || 1))}% (off by ${Math.round(bulletErr / (bulletSteps || 1))} on average), ` +
        `from the last sighting ${Math.round((100 * memSteps) / (offSteps || 1))}% (off by ${Math.round(memErr / (memSteps || 1))})`);
}
