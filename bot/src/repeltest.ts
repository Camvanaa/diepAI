// Right-click chase check: an idle tank sits off the Overlord's screen where it was last seen. With the
// enemy anchor, right click should send the drones out to it; left click stops them at the screen edge.
//   node bot/out/repeltest.js
import TankBody from "../../diepcustom/src/Entity/Tank/TankBody";
import Drone from "../../diepcustom/src/Entity/Tank/Projectile/Drone";
import { Duel } from "../../env/src/duel";
import { OBS_DIM, viewExtents } from "../../env/src/obs";
import { ROSTER } from "../../env/src/roster";
import { installSeededRandom, patchHashGrid, routeConsoleToStderr } from "../../env/src/engine";

routeConsoleToStderr();
patchHashGrid();
installSeededRandom(7);

const duel = new Duel();
duel.fixedArena = 8000;
duel.cornerChance = 0;
const opp = ROSTER.findIndex((r) => r.name === "idle:Tank");
const obs = new Float32Array(OBS_DIM);
const act = new Int32Array(8);
const rew = new Float32Array(2);

function drones(game: Duel["game"], owner: TankBody) {
    const out: Drone[] = [];
    for (let id = 0; id <= game.entities.lastId; ++id) {
        const e = game.entities.inner[id];
        if (e instanceof Drone && e.hash !== 0 && !e.deletionAnimation && e.relationsData.values.owner === owner) out.push(e);
    }
    return out;
}

for (const [dir, ex, ey] of [["above", 0, -1], ["right", 1, 0]] as const) {
    for (const [label, btn] of [["left click", 1], ["right click", 2]] as const) {
        duel.reset(opp);
        const t0 = duel.sides[0].tank as TankBody;
        const t1 = duel.sides[1].tank as TankBody;
        t0.positionData.values.x = 0;
        t0.positionData.values.y = 0;
        t1.positionData.values.x = 0;
        t1.positionData.values.y = 3000;
        act.fill(0);
        // let the drones spawn and the camera settle, enemy far away
        for (let i = 0; i < 120; ++i) duel.step(act, 0, 4, rew);
        t0.positionData.values.x = 0;
        t0.positionData.values.y = 0;
        t0.setVelocity(0, 0);
        const [vw, vh] = viewExtents(t0.cameraEntity.cameraData.values.FOV);
        const dist = 1.4 * (ex ? vw : vh);
        t1.positionData.values.x = ex * dist;
        t1.positionData.values.y = ey * dist;
        t1.setVelocity(0, 0);
        const st = duel.sides[0].st;
        st.seen = t1;
        st.seenX = t1.positionData.values.x;
        st.seenY = t1.positionData.values.y;
        st.seenVX = st.seenVY = 0;
        st.seenTick = duel.game.tick;
        const hp0 = t1.healthData.values.health;
        let best = Infinity;
        let far = 0;
        let ticks = 0;
        for (let step = 0; step < 60; ++step) {
            duel.observe(0, obs, 0);
            if (step === 0 && (obs[42] !== 1 || duel.sides[0].view?.enemy)) throw new Error("enemy should be remembered, not visible");
            act[0] = 0;
            act[1] = btn;
            act[2] = 1;
            act[3] = 0;
            duel.step(act, 0, 4, rew);
            ticks += 2;
            const ds = drones(duel.game, t0);
            const p1 = t1.positionData.values;
            for (const d of ds) {
                const p = d.positionData.values;
                best = Math.min(best, Math.hypot(p.x - p1.x, p.y - p1.y));
                far = Math.max(far, ex ? Math.abs(p.x) / vw : Math.abs(p.y) / vh);
            }
            if (t1.healthData.values.health <= 0 || t1.hash === 0) break;
        }
        const hp1 = t1.hash === 0 ? 0 : t1.healthData.values.health;
        console.log(`enemy ${dir} at ${Math.round(dist)} (screen half ${Math.round(ex ? vw : vh)}), ${label}: ` +
            `closest drone ${Math.round(best)}, drones reached ${far.toFixed(2)} screen halves, enemy hp ${Math.round((100 * hp1) / hp0)}% after ${ticks} ticks`);
    }
}
