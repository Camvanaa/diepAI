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

test("Star uses three black pentagons and claims half-size triangles with 0.5 push", () => {
    const { game, tank, run } = spawn(74);
    assert.equal(tank.definition.name, "Star");
    const guards = tank.children.filter(e => e.physicsData.values.sides === 5);
    assert.equal(guards.length, 3);
    const initial = guards.map(g => g.positionData.values.angle);
    run(0);
    guards.forEach((g, i) => {
        assert.equal(g.styleData.values.color, 18);
        assert.ok(Math.abs(g.positionData.values.angle - initial[i] - 0.01 * 3 ** i) < 1e-6);
    });
    tank.onKill(new Triangle(game, false), tank);
    const claimed = game.entities.inner.find(e => e?.relationsData?.values.owner === tank && e.physicsData.values.sides === 3);
    assert.equal(claimed.physicsData.values.size, 55 * Math.SQRT1_2 / 2);
    assert.equal(claimed.physicsData.values.pushFactor, 0.5);
    tank.setTank(0);
    assert.ok(guards.every(g => !g.hash));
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
