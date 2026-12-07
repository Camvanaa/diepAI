import GameServer from "../diepcustom/src/Game";
import ArenaEntity, { ArenaState } from "../diepcustom/src/Native/Arena";
import ShapeManager from "../diepcustom/src/Misc/ShapeManager";
import TankBody from "../diepcustom/src/Entity/Tank/TankBody";
import HashGrid from "../diepcustom/src/Physics/HashGrid";
import ObjectEntity from "../diepcustom/src/Entity/Object";
import { CameraEntity } from "../diepcustom/src/Native/Camera";
import { Inputs } from "../diepcustom/src/Entity/AI";
import { InputFlags, Tank } from "../diepcustom/src/Const/Enums";

const SCENARIO = process.env.SCENARIO || "duel";
const N_GAMES = parseInt(process.env.N_GAMES || "1");
const TICKS = parseInt(process.env.TICKS || "5000");
const PATCH = process.env.PATCH === "1";
const ARENA_SIZE = parseInt(process.env.ARENA || "3000");
const SHAPES = parseInt(process.env.SHAPES || "20");

if (PATCH) {
    // Same iteration order and dedupe semantics, but only clears the words it touched
    // instead of zero-filling the full 16.8 MB bitset every tick.
    (HashGrid.prototype as any).forEachCollisionPair = function (callback: (a: ObjectEntity, b: ObjectEntity) => void) {
        const seen: Uint32Array = this.collisionPairsSeen;
        const touched: number[] = this._touched || (this._touched = []);
        for (let i = 0; i < touched.length; ++i) seen[touched[i]] = 0;
        touched.length = 0;
        const inner = this.game.entities.inner;
        for (let i = 0; i < this.hashMap.length; ++i) {
            const cell = this.hashMap[i];
            if (!cell || cell.length < 2) continue;
            for (let a = 0; a < cell.length - 1; ++a) {
                const eidA = cell[a];
                const entityA = inner[eidA];
                if (!entityA || entityA.hash === 0) continue;
                for (let b = a + 1; b < cell.length; ++b) {
                    const eidB = cell[b];
                    if (eidA === eidB) continue;
                    const entityB = inner[eidB];
                    if (!entityB || entityB.hash === 0) continue;
                    const lo = eidA < eidB ? eidA : eidB;
                    const hi = eidA < eidB ? eidB : eidA;
                    const tri = Math.floor(hi * (hi - 1) / 2) + lo;
                    const idx = tri >>> 5;
                    const mask = 1 << (tri & 31);
                    if ((seen[idx] & mask) !== 0) continue;
                    if (seen[idx] === 0) touched.push(idx);
                    seen[idx] |= mask;
                    if (eidA < eidB) callback(entityA, entityB);
                    else callback(entityB, entityA);
                }
            }
        }
    };
}

class BenchShapes extends ShapeManager {
    protected get wantedShapes() {
        return SHAPES;
    }
}

class BenchArena extends ArenaEntity {
    static GAMEMODE_ID = "bench";
    public constructor(game: GameServer) {
        super(game);
        this.updateBounds(ARENA_SIZE, ARENA_SIZE);
        (this as any).shapes = new BenchShapes(this);
        this.bossManager = null;
        this.state = ArenaState.OPEN;
        game.enableAchievements = false;
    }
}

// Overlord build: MovementSpeed, Reload, Drone Damage, Drone Health, Drone Speed, Body Damage, Max Health, Health Regen (33 points)
const OVERLORD_BUILD = [5, 2, 7, 7, 7, 0, 3, 2];
const BULLET_BUILD = [3, 7, 7, 7, 7, 0, 2, 0];

function spawnTank(game: GameServer, tankId: number, build: number[]) {
    const camera = new CameraEntity(game);
    const inputs = new Inputs();
    const tank = new TankBody(game, camera, inputs);
    camera.cameraData.player = tank;
    tank.setTank(tankId);
    camera.setLevel(45);
    for (let i = 0; i < 8; ++i) camera.setStat(i, Math.min(build[i], camera.cameraData.values.statLimits.values[i]));
    const half = ARENA_SIZE / 2 - 200;
    tank.positionData.values.x = (Math.random() * 2 - 1) * half;
    tank.positionData.values.y = (Math.random() * 2 - 1) * half;
    return tank;
}

interface Slot { tankId: number; build: number[]; tank: TankBody; }

function makeGame(): { game: GameServer; slots: Slot[] } {
    const game = new GameServer(BenchArena as any, "bench");
    clearInterval((game as any)._tickInterval);
    let lineup: [number, number[]][];
    if (SCENARIO === "duel") lineup = [[Tank.Overlord, OVERLORD_BUILD], [Tank.Overlord, OVERLORD_BUILD]];
    else if (SCENARIO === "bullets") lineup = [[Tank.Overlord, OVERLORD_BUILD], [Tank.PentaShot, BULLET_BUILD]];
    else lineup = [
        [Tank.Overlord, OVERLORD_BUILD], [Tank.Overlord, OVERLORD_BUILD], [Tank.PentaShot, BULLET_BUILD], [Tank.Triplet, BULLET_BUILD],
        [Tank.Ranger, BULLET_BUILD], [Tank.Annihilator, BULLET_BUILD], [Tank.Necromancer, OVERLORD_BUILD], [Tank.Factory, OVERLORD_BUILD],
    ];
    // tick once so the hash grid is unlocked for spawn-location queries
    const slots = lineup.map(([tankId, build]) => ({ tankId, build, tank: null as unknown as TankBody }));
    (game as any).tickLoop();
    return { game, slots };
}

function scriptedPolicy(self: TankBody, enemies: TankBody[]) {
    let target: TankBody | null = null;
    let best = Infinity;
    const sx = self.positionData.values.x, sy = self.positionData.values.y;
    for (const e of enemies) {
        if (e === self || e.hash === 0 || e.deletionAnimation) continue;
        const d = (e.positionData.values.x - sx) ** 2 + (e.positionData.values.y - sy) ** 2;
        if (d < best) { best = d; target = e; }
    }
    const inputs = self.inputs;
    if (!target) { inputs.flags = 0; return; }
    const tx = target.positionData.values.x, ty = target.positionData.values.y;
    const dist = Math.sqrt(best);
    inputs.mouse.set({ x: tx, y: ty });
    inputs.flags = InputFlags.leftclick;
    const ang = Math.atan2(ty - sy, tx - sx);
    let moveAng = ang + Math.PI / 2;
    if (dist > 1100) moveAng = ang;
    else if (dist < 600) moveAng = ang + Math.PI;
    inputs.movement.set({ x: Math.cos(moveAng), y: Math.sin(moveAng) });
}

const games = Array.from({ length: N_GAMES }, makeGame);
let deaths = 0;
let entitySamples = 0, entitySum = 0;

function respawnMissing(g: { game: GameServer; slots: Slot[] }) {
    for (const s of g.slots) {
        if (!s.tank || s.tank.hash === 0) {
            if (s.tank) deaths++;
            s.tank = spawnTank(g.game, s.tankId, s.build);
        }
    }
}

const rssBefore = process.memoryUsage().rss;
const t0 = process.hrtime.bigint();
for (let t = 0; t < TICKS; ++t) {
    for (const g of games) {
        respawnMissing(g);
        const tanks = g.slots.map((s) => s.tank);
        for (const tank of tanks) if (!tank.deletionAnimation) scriptedPolicy(tank, tanks);
        (g.game as any).tickLoop();
        if ((t & 63) === 0) {
            let n = 0;
            const inner = g.game.entities.inner;
            for (let i = 0; i <= g.game.entities.lastId; ++i) if (inner[i]) n++;
            entitySum += n; entitySamples++;
        }
    }
}
const t1 = process.hrtime.bigint();
const sec = Number(t1 - t0) / 1e9;
const totalTicks = TICKS * N_GAMES;
console.log(JSON.stringify({
    scenario: SCENARIO, patch: PATCH, games: N_GAMES, arena: ARENA_SIZE, shapes: SHAPES,
    ticksPerSec: Math.round(totalTicks / sec),
    realtimeX: +((totalTicks / sec) / 25).toFixed(1),
    msPerTick: +((sec * 1000) / totalTicks).toFixed(3),
    avgEntities: Math.round(entitySum / Math.max(1, entitySamples)),
    deaths,
    rssMB: Math.round(process.memoryUsage().rss / 1e6),
    rssDeltaMB: Math.round((process.memoryUsage().rss - rssBefore) / 1e6),
}));
