// Exercise the same compiled classes and pack as the local sandbox, without weights or sockets.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { packServer } from "../../bot/game/pack-server.mjs";

const { outputFiles: [bundle] } = await build({
    stdin: { resolveDir: fileURLToPath(new URL("../../diepcustom/src/", import.meta.url)), contents: `
        export { default as Client } from "./Client";
        export { default as Game } from "./Game";
        export { default as Sandbox } from "./Gamemodes/Sandbox";
        export { default as Camera } from "./Native/Camera";
        export { default as Tank } from "./Entity/Tank/TankBody";
        export { default as Bullet } from "./Entity/Tank/Projectile/Bullet";
        export { default as Trap } from "./Entity/Tank/Projectile/Trap";
        export { default as Triangle } from "./Entity/Shape/Triangle";
        export { Inputs } from "./Entity/AI";
        export { default as tanks } from "./Const/TankDefinitions";
    ` },
    bundle: true, write: false, platform: "node", format: "cjs",
    plugins: [{ name: "no-server", setup(builder) {
        builder.onResolve({ filter: /^\.$/ }, ({ importer }) => importer.endsWith("Client.ts")
            ? { path: fileURLToPath(new URL("../../bench/stub-index.ts", import.meta.url)) } : undefined);
    } }],
});
const mod = { exports: {} };
new Function("module", "require", "__dirname", packServer(bundle.text, { bots: false }))(
    mod, createRequire(import.meta.url), fileURLToPath(new URL("../../diepcustom/", import.meta.url)));
const { Game, Sandbox, Camera, Tank, Bullet, Trap, Triangle, Inputs, tanks } = mod.exports;
const PRIMARY = 1, RIGHT = 1 << 7, F = 1 << 12;

function spawn(id) {
    const game = new Game(Sandbox, "Sandbox");
    clearInterval(game._tickInterval);
    const inputs = new Inputs();
    const camera = new Camera(game, { inputs, notify() {} });
    const tank = new Tank(game, camera, inputs);
    camera.cameraData.player = tank;
    camera.setLevel(45);
    tank.setTank(id);
    function run(flags, count = 1) {
        inputs.flags = flags;
        for (let i = 0; i < count; i++) tank.tick(++game.tick);
    }
    const fired = () => game.entities.inner.filter(e => e instanceof Bullet && e.tank === tank);
    return { game, tank, run, fired };
}

test("Stalker and Ranger use 1.6x projectile speed after upgrades", () => {
    for (const id of [21, 22]) {
        const { tank, run, fired } = spawn(id);
        tank.cameraEntity.setStat(4, 3);
        run(PRIMARY);
        assert.equal(fired()[0].baseAccel, (20 + 3 * 3) * 1.6);
    }
});

test("Predator locks the world position until a second right click", () => {
    const { tank, run } = spawn(28);
    const camera = tank.cameraEntity.cameraData.values;
    tank.inputs.mouse.x = 100;
    run(RIGHT, 3);
    assert.ok(camera.flags & 1);
    const locked = [camera.cameraX, camera.cameraY];
    tank.inputs.mouse.y = 200;
    tank.positionData.x = 50;
    run(0, 3);
    assert.deepEqual([camera.cameraX, camera.cameraY], locked);
    assert.ok(camera.flags & 1);
    run(RIGHT, 2);
    assert.equal(camera.flags & 1, 0);
});

test("Predator finishes a tapped burst before switching to a synchronized stack", () => {
    const { run, fired } = spawn(28);
    run(PRIMARY);
    run(F, 10);
    run(PRIMARY, 35);
    assert.deepEqual(fired().map(b => b.spawnTick), [1, 10, 19, 46, 46, 46]);
    assert.deepEqual(fired().map(b => b.baseAccel), [33, 33, 33, 28, 28, 28]);
    const stack = fired().slice(3);
    for (const b of stack) {
        assert.equal(b.positionData.values.x, stack[0].positionData.values.x);
        assert.equal(b.positionData.values.y, stack[0].positionData.values.y);
        assert.equal(b.movementAngle, stack[0].movementAngle);
        assert.equal(b.baseSpeed, 58);
    }
    run(PRIMARY | F, 45);
    assert.equal(fired().length, 7);
    assert.equal(fired()[6].baseAccel, 33);
});

test("Predator stacked shots share one reload cycle at every Reload level", () => {
    for (let level = 0; level <= 7; level++) {
        const { tank, run, fired } = spawn(28);
        tank.cameraEntity.setStat(1, level);
        const ticks = Math.ceil(45 * 0.914 ** level);
        run(F | PRIMARY, ticks);
        assert.equal(fired().length, 3);
        run(PRIMARY);
        assert.deepEqual(fired().map(b => b.spawnTick), [1, 1, 1, ticks + 1, ticks + 1, ticks + 1]);
    }
});

test("Predator preserves partial reload progress through an upgrade and a mode change", () => {
    const { tank, run, fired } = spawn(28);
    run(PRIMARY, 20);
    tank.cameraEntity.setStat(1, 7);
    const remaining = Math.ceil((45 - 20) * 0.914 ** 7);
    run(PRIMARY | F, remaining);
    assert.equal(fired().length, 3);
    run(PRIMARY);
    assert.equal(fired().length, 6);
    assert.ok(fired().slice(3).every(b => b.baseAccel === 28));
});

test("Manager drones keep their one-second launch boost while fading in for two seconds", () => {
    const { run, fired } = spawn(26);
    run(PRIMARY);
    const [drone] = fired();
    drone.tick(drone.spawnTick + 24);
    assert.equal(drone.styleData.values.opacity, 24 / 50);
    assert.equal(drone.baseAccel, 20 * 0.8 * 1.2);
    assert.equal(drone.ai.movementSpeed, drone.baseAccel);
    drone.tick(drone.spawnTick + 25);
    assert.equal(drone.styleData.values.opacity, 0.5);
    assert.equal(drone.baseAccel, 20 * 0.8);
    assert.equal(drone.ai.aimSpeed, drone.baseAccel);
    drone.tick(drone.spawnTick + 50);
    assert.equal(drone.styleData.values.opacity, 1);
});

test("Manager boosts existing and new drones through the cloak without stacking", () => {
    const { game, tank, run, fired } = spawn(26);
    const speed = tank.cameraEntity.cameraData.values.movementSpeed;
    run(0, 51);
    const [first] = fired();
    first.tick(game.tick);
    const normal = first.baseAccel;
    assert.equal(normal, 20 * 0.8);
    run(F);
    for (let now = game.tick; now <= 341; now++) {
        // The two drones already present when F was pressed do not count.
        // Make room for two replacements after the fourth new launch on tick 226.
        if (now === 230) for (const drone of fired().slice(0, 2)) drone.destroy(false);
        if (now > game.tick) run(now % 2 ? PRIMARY : 0);
        assert.equal(tank.cloak.active, now < 316);
        const expected = now < 316 ? speed * 0.7 : speed;
        assert.ok(Math.abs(tank.cameraEntity.cameraData.values.movementSpeed - expected) < 1e-9);
        for (const drone of fired()) {
            drone.tick(now);
            const boosted = now < 316 || now - drone.spawnTick < 25;
            assert.equal(drone.baseAccel, normal * (boosted ? 1.2 : 1));
            assert.equal(drone.ai.aimSpeed, drone.baseAccel);
            assert.equal(drone.ai.movementSpeed, drone.baseAccel);
        }
    }
    assert.equal(fired().length, 6);
});

test("Manager times out after 20s even with a full fleet and cools down from reveal", () => {
    const { game, tank, run, fired } = spawn(26);
    const camera = tank.cameraEntity.cameraData.values;
    const speed = camera.movementSpeed;
    run(0, 300);
    assert.equal(fired().length, 6);
    const [drone] = fired();
    run(F);
    run(0, 499);
    drone.tick(game.tick);
    assert.equal(tank.styleData.values.opacity, 0);
    assert.ok(Math.abs(camera.movementSpeed - speed * 0.7) < 1e-9);
    assert.equal(drone.baseAccel, 20 * 0.8 * 1.2);
    run(0);
    drone.tick(game.tick);
    assert.equal(tank.styleData.values.opacity, 1);
    assert.equal(camera.movementSpeed, speed);
    assert.equal(drone.baseAccel, 20 * 0.8);
    run(0, 747);
    run(F);
    assert.equal(tank.cloak.active, false);
    run(0);
    run(F);
    assert.ok(Math.abs(camera.movementSpeed - speed * 0.7) < 1e-9);
});

test("Manager counts six new drones, then waits 30 seconds for another F press", () => {
    const { tank, run, fired } = spawn(26);
    run(0, 300);
    assert.equal(fired().length, 6);
    assert.equal(tank.styleData.values.opacity, 1);
    run(F);
    run(0, 100);
    assert.equal(tank.styleData.values.opacity, 0);
    assert.equal(fired().length, 6);
    for (let i = 1; i <= 6; i++) {
        fired()[0].destroy(false);
        run(0);
        assert.equal(fired().length, 6);
        assert.equal(tank.styleData.values.opacity, i === 6 ? 1 : 0);
        if (i < 6) run(RIGHT, 45);
    }
    run(0, 747);
    run(F);
    assert.equal(tank.styleData.values.opacity, 1);
    run(0);
    run(F);
    assert.ok(tank.cloak.active);
    run(0, 37);
    assert.equal(tank.styleData.values.opacity, 0);
});

test("Hybrid and both Overtrapper launchers match Overlord drone speed at every upgrade", () => {
    for (let level = 0; level <= 7; level++) {
        const drones = id => {
            const { tank, run, fired } = spawn(id);
            tank.cameraEntity.setStat(4, level);
            run(0);
            return fired().filter(d => d.barrelEntity.definition.bullet.type === "drone");
        };
        const [overlord] = drones(12);
        const hybrid = drones(25), overtrapper = drones(33);
        assert.equal(hybrid.length, 1);
        assert.equal(overtrapper.length, 2);
        for (const drone of [...hybrid, ...overtrapper]) {
            assert.equal(drone.baseAccel, overlord.baseAccel);
            assert.equal(drone.ai.movementSpeed, overlord.ai.movementSpeed);
            assert.equal(drone.ai.aimSpeed, overlord.ai.aimSpeed);
        }
    }
    assert.equal(tanks[25].barrels[0].bullet.speed, 0.7);
    assert.equal(tanks[33].barrels[0].bullet.speed, 2);
});

test("Overtrapper splits eight drones between manual and autonomous steering", () => {
    const { tank, run, fired } = spawn(33);
    run(0, 400);
    assert.equal(fired().length, 8);
    assert.equal(fired().filter(d => d.canControlDrones).length, 4);
    tank.inputs.flags = PRIMARY;
    for (const drone of fired()) {
        const { x, y } = drone.positionData.values;
        Object.assign(tank.inputs.mouse, { x: x + 100, y });
        drone.ai.state = 1;
        Object.assign(drone.ai.inputs.mouse, { x, y: y + 100 });
        drone.tick(401);
        assert.equal(drone.positionData.values.angle, drone.canControlDrones ? 0 : Math.PI / 2);
    }
});

test("Falcon's sniper uses secondary input independently of the three rear barrels", () => {
    const { tank, run, fired } = spawn(59);
    const sniper = tank.barrels[0];
    run(PRIMARY, 45);
    assert.deepEqual(new Set(fired().map(e => e.barrelEntity)), new Set(tank.barrels.slice(1)));
    run(PRIMARY | RIGHT);
    assert.equal(fired().filter(e => e.barrelEntity === sniper).length, 1);
    const alone = spawn(59);
    alone.tank.styleData.flags |= 4;
    alone.run(RIGHT, 45);
    assert.equal(alone.tank.styleData.values.flags & 4, 0, "sniper fire ends spawn protection");
    assert.deepEqual(alone.fired().map(e => e.barrelEntity === alone.tank.barrels[0]), [true, true]);
});

test("Tyrant only launches rockets with F, even after a full idle or auto-fire reload", () => {
    const { run, fired } = spawn(63);
    const rockets = () => fired().filter(e => e.rocket);
    run(0, 301);
    run(PRIMARY | RIGHT, 301);
    assert.equal(rockets().length, 0);
    assert.ok(fired().some(e => e.barrelEntity.definition.bullet.type === "drone"));
    run(F);
    assert.equal(rockets().length, 2);
    const concurrent = spawn(63);
    concurrent.run(PRIMARY | F);
    assert.equal(concurrent.fired().filter(e => e.rocket).length, 2);
    const manual = spawn(63);
    manual.tank.styleData.flags |= 4;
    manual.run(F);
    assert.equal(manual.tank.styleData.values.flags & 4, 0, "rocket fire ends spawn protection");
});

test("Star has three equal guards at 1.5x, 1x and 0.5x Smasher speed", () => {
    const smasher = spawn(36);
    const ref = smasher.tank.children.find(e => e.physicsData.values.sides === 6);
    const before = ref.positionData.values.angle;
    smasher.run(0);
    const step = ref.positionData.values.angle - before;
    assert.ok(step > 0);
    const { tank, run } = spawn(74);
    assert.equal(tank.definition.name, "Star");
    const guards = tank.children.filter(e => e.physicsData.values.sides === 5);
    assert.equal(guards.length, 3);
    const initial = guards.map(g => g.positionData.values.angle);
    run(0);
    guards.forEach((g, i) => {
        assert.equal(g.styleData.values.color, ref.styleData.values.color);
        const size = tank.physicsData.values.size * 1.37 * Math.SQRT1_2;
        assert.ok(Math.abs(g.physicsData.values.size - size) < 1e-6);
        assert.ok(Math.abs(g.positionData.values.angle - initial[i] - step * [1.5, 1, 0.5][i]) < 1e-6);
    });
    tank.setTank(0);
    assert.ok(guards.every(g => !g.hash));
});

test("Star gives new triangles a 10% larger hitbox throughout the claim animation", () => {
    const { game, tank } = spawn(74);
    tank.onKill(new Triangle(game, false), tank);
    const claimed = game.entities.inner.find(e => e?.relationsData?.values.owner === tank && e.physicsData.values.sides === 3);
    for (let i = 0; i <= 11; i++) {
        if (i) claimed.tick(++game.tick);
        assert.equal(!!(claimed.styleData.values.flags & (1 << 10)), i < 10);
        assert.equal(claimed.physicsData.values.size, 55 * Math.SQRT1_2 / 2 * 1.1);
        assert.equal(claimed.physicsData.values.pushFactor, 0.5);
    }
});

test("Star gains one triangle per Health Regen point up to eleven, independently of Reload", () => {
    const { tank, game } = spawn(74);
    const camera = tank.cameraEntity;
    const ammo = () => game.entities.inner.filter(e => e?.relationsData?.values.owner === tank &&
        e.physicsData.values.sides === 3 && !e.deletionAnimation);
    assert.equal(tank.definition.stats[1].max, 0);
    assert.equal(tank.definition.stats[7].max, 10);
    for (let regen = 0; regen <= 10; regen++) {
        camera.setStat(7, regen);
        tank.onKill(new Triangle(game, false), tank);
        tank.onKill(new Triangle(game, false), tank);
        assert.equal(ammo().length, 1 + regen);
    }
    camera.setStat(7, 2);
    ammo()[0].tick(++game.tick);
    assert.equal(ammo().length, 3);
});

test("Star extends only the left-click orbit by 10%, including the fixed offset", () => {
    const { tank, game } = spawn(74);
    tank.onKill(new Triangle(game, false), tank);
    const ammo = game.entities.inner.find(e => e?.relationsData?.values.owner === tank && e.physicsData.values.sides === 3);
    const { x, y } = tank.positionData.values;
    const size = tank.physicsData.values.size, padding = 55 * Math.SQRT1_2;
    const normal = size * 2.2 + padding, tight = size + padding + 10;
    for (const [flags, radius] of [[0, normal], [PRIMARY, (size * 4.8 + padding) * 1.1],
        [RIGHT, tight], [PRIMARY | RIGHT, tight], [0, normal]]) {
        tank.inputs.flags = flags;
        for (let i = 0; i < 50; i++) {
            ammo.applyPhysics();
            ammo.tick(++game.tick);
        }
        const here = ammo.positionData.values;
        assert.ok(Math.abs(Math.hypot(here.x - x, here.y - y) - radius) < 0.01);
    }
});

test("every trap barrel and every Blaster fragment uses 1.3x the original radius", () => {
    const trappers = tanks.filter(t => t?.barrels.some(b => b.bullet.type === "trap"));
    assert.ok(trappers.length >= 5);
    for (const def of trappers) {
        const { tank, fired } = spawn(def.id);
        for (const b of tank.barrels.filter(b => b.definition.bullet.type === "trap")) {
            b.shoot();
            const trap = fired().find(e => e.barrelEntity === b);
            assert.ok(trap instanceof Trap, def.name);
            assert.equal(trap.physicsData.values.size, b.physicsData.values.width / 2 * b.definition.bullet.sizeRatio * 1.3);
        }
    }
    const { tank, run, fired } = spawn(70);
    run(PRIMARY);
    fired()[0].destroy();
    const traps = fired().filter(e => e instanceof Trap);
    assert.equal(traps.length, 10);
    for (const trap of traps) assert.equal(trap.physicsData.values.size, tank.barrels[0].physicsData.values.width / 2 * 1.3 * 0.2);
});
