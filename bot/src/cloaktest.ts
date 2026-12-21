// Run with node --test bot/out/cloaktest.js. No model or network required.
import assert from "node:assert/strict";
import { test } from "node:test";
import GameServer from "../../diepcustom/src/Game";
import SandboxArena from "../../diepcustom/src/Gamemodes/Sandbox";
import ClientCamera from "../../diepcustom/src/Native/Camera";
import TankBody from "../../diepcustom/src/Entity/Tank/TankBody";
import Bullet from "../../diepcustom/src/Entity/Tank/Projectile/Bullet";
import LivingEntity from "../../diepcustom/src/Entity/Live";
import { AI, Inputs } from "../../diepcustom/src/Entity/AI";
import { InputFlags, Stat } from "../../diepcustom/src/Const/Enums";
import { getTankByName } from "../../diepcustom/src/Const/TankDefinitions";
import Writer from "../../diepcustom/src/Coder/Writer";
import { tps } from "../../diepcustom/src/config";
import { WorldState } from "../../client/src/protocol/state";
import { StyleFlags } from "../../client/src/protocol/constants";
import { decodePacket } from "../../client/src/protocol/decoder";
import { encode, newSelfState, OBS_DIM } from "../../env/src/obs";
import { LANDMINE_OUTLINE, SPECIAL_ACTION, STALKER_SLOWED } from "../../shared/cloak";

const right = InputFlags.rightclick;
const landmine = getTankByName("Landmine")!.id;
const stalker = getTankByName("Stalker")!.id;
function fixture(tank = landmine) {
    const game = new GameServer(SandboxArena as any, "sandbox");
    clearInterval((game as any)._tickInterval);
    function player(x: number) {
        const state = new WorldState();
        const inputs = new Inputs();
        class Capture extends Writer {
            send() { decodePacket(this.write(true), state, game.tick * 40); }
        }
        const camera = new ClientCamera(game, { inputs, notify() {}, write: () => new Capture() } as any);
        const body = new TankBody(game, camera, inputs);
        camera.cameraData.player = body;
        camera.setLevel(45);
        body.positionData.x = x;
        // End spawn protection before exercising actual collision damage.
        body.setInvulnerability(true);
        body.setInvulnerability(false);
        return { body, state, camera };
    }
    const { body, camera, state } = player(0);
    body.setTank(tank);
    function tick(now: number, flags = right) {
        game.tick = now;
        body.inputs.flags = flags;
        body.tick(now);
        return body.styleData.values.opacity;
    }
    function frame(now: number, flags = right) {
        tick(now, flags);
        game.entities.preTick(now);
        for (const ai of game.entities.AIs) ai.tick(now);
        for (const id of game.entities.cameras) game.entities.inner[id]!.tick(now);
        game.entities.postTick(now);
    }
    return { game, body, camera, state, player, tick, frame };
}

test("secondary click toggles cloak, including while moving, with a non-stacking speed bonus", () => {
    const { body, camera, tick } = fixture();
    const base = camera.cameraData.values.movementSpeed;
    for (let i = 1; i <= 400; i++) assert.equal(tick(i, 0), 1);
    tick(401);
    assert.ok(Math.abs(camera.cameraData.values.movementSpeed - base * 1.2) < 1e-9);
    assert.equal(tick(401 + tps, right | InputFlags.leftclick), 0.5);
    camera.setStat(Stat.MovementSpeed, 3);
    body.inputs.movement.x = 1;
    assert.equal(tick(401 + 2 * tps, right | InputFlags.right), 0);
    const boosted = camera.cameraData.values.movementSpeed;
    assert.ok(Math.abs(boosted - base * 1.07 ** 3 * 1.2) < 1e-9);
    assert.equal(tick(459, 0), 0);
    assert.equal(tick(460), 1);
    assert.ok(Math.abs(camera.cameraData.values.movementSpeed - boosted / 1.2) < 1e-9);
    assert.equal(tick(460 + 30 * tps - 1, 0), 1);
    tick(460 + 30 * tps);
    assert.equal(tick(460 + 32 * tps), 0);
});

test("20s cap includes the fade, then 30s of cooldown even if still held", () => {
    const { tick } = fixture();
    tick(1);
    assert.equal(tick(20 * tps), 0);
    assert.equal(tick(20 * tps + 1), 1);
    assert.equal(tick(50 * tps), 1);
    assert.equal(tick(51 * tps + 1), 1); // Holding through cooldown never toggles again.
    tick(51 * tps + 2, 0);
    tick(51 * tps + 3);
    assert.equal(tick(52 * tps + 3, 0), 0.5);
});

test("accumulated damage must exceed 20% of maximum health, healing does not erase damage", () => {
    const { body, camera, tick, player } = fixture();
    const attacker = player(400).body;
    const base = camera.cameraData.values.movementSpeed;
    const limit = body.healthData.values.maxHealth / 5;
    tick(1);
    body.receiveDamage(attacker, limit / 2);
    body.healthData.health = body.healthData.values.maxHealth;
    assert.equal(tick(1 + 2 * tps), 0);
    body.receiveDamage(attacker, limit / 2);
    assert.equal(body.styleData.values.opacity, 0);
    body.receiveDamage(attacker, 0.01);
    assert.equal(body.styleData.values.opacity, 1);
    assert.equal(camera.cameraData.values.movementSpeed, base);
    assert.equal(tick(32 * tps), 1);
});

test("switching tanks cancels the cloak and Manager no longer fades passively", () => {
    const { body, tick } = fixture();
    tick(1);
    assert.equal(tick(1 + 2 * tps), 0);
    body.setTank(getTankByName("Manager")!.id);
    assert.equal(body.styleData.values.flags & LANDMINE_OUTLINE, 0);
    assert.equal(tick(52, 0), 1);
    body.setTank(landmine);
    assert.equal(tick(60), 1);
    assert.equal(tick(61), 1);
});

test("Stalker and Manager fade continuously within 1.5s for both cameras", () => {
    const fadeTicks = Math.floor(1.5 * tps);
    for (const [id, trigger] of [[stalker, right], [getTankByName("Manager")!.id, SPECIAL_ACTION]]) {
        const { body, player, frame, state } = fixture(id);
        const enemy = player(250);
        const key = body.hash * 0x10000 + body.id;
        for (let age = 0; age <= fadeTicks; age++) {
            frame(1 + age, age === 0 ? trigger : 0);
            const opacity = 1 - age / fadeTicks;
            assert.equal(body.styleData.values.opacity, opacity);
            assert.equal(state.entities.get(key)?.opacity, Math.fround(0.25 + 0.75 * opacity));
            if (age < fadeTicks) assert.equal(enemy.state.entities.get(key)?.opacity, Math.fround(opacity));
            else assert.equal(enemy.state.entities.has(key), false);
        }
    }
});

test("Manager drones fade in over 2s independently of the owner's cloak", () => {
    const { game, body, player, frame, state } = fixture(getTankByName("Manager")!.id);
    const enemy = player(250);
    frame(1, SPECIAL_ACTION);
    const drone = game.entities.inner.find((e): e is Bullet =>
        e instanceof Bullet && e.relationsData.values.owner === body)!;
    const droneKey = drone.hash * 0x10000 + drone.id;
    const bodyKey = body.hash * 0x10000 + body.id;
    assert.equal(state.entities.get(droneKey)?.opacity, 0.25);
    assert.equal(enemy.state.entities.has(droneKey), false);
    for (let age = 1; age <= 2 * tps; age++) {
        game.tick = 1 + age;
        drone.tick(game.tick);
        frame(game.tick, 0);
        const opacity = age / (2 * tps);
        assert.equal(state.entities.get(droneKey)?.opacity, Math.fround(0.25 + 0.75 * opacity));
        assert.equal(enemy.state.entities.get(droneKey)?.opacity, Math.fround(opacity));
    }
    assert.equal(state.entities.get(bodyKey)?.opacity, 0.25);
    assert.equal(enemy.state.entities.has(bodyKey), false);
});

test("Landmine fades over two seconds to 25% for its driver and to the distance floor for each enemy", () => {
    const { player, frame, body, state } = fixture();
    const near = player(300), far = player(660);
    const key = body.hash * 0x10000 + body.id;
    for (let age = 0; age <= 2 * tps; age++) {
        frame(1 + age, age === 0 ? right : 0);
        const opacity = 1 - age / (2 * tps);
        assert.equal(state.entities.get(key)?.opacity, Math.fround(0.25 + 0.75 * opacity));
        assert.equal(near.state.entities.get(key)?.opacity, Math.fround(opacity + (1 - opacity) * 0.175));
        if (age < 2 * tps) assert.equal(far.state.entities.get(key)?.opacity, Math.fround(opacity));
        else assert.equal(far.state.entities.has(key), false);
    }
});

test("real camera packets update Landmine opacity when only the viewer moves", () => {
    assert.equal(StyleFlags.landmineOutline, LANDMINE_OUTLINE);
    const { player, frame, body, state } = fixture();
    const near = player(300), far = player(610), ally = player(200);
    ally.body.relationsData.team = body.relationsData.values.team;
    const key = body.hash * 0x10000 + body.id;
    frame(1);
    assert.equal(far.state.entities.get(key)?.opacity, 1);
    frame(1 + 2 * tps);
    const visible = near.state.entities.get(key)!;
    assert.ok(visible.styleFlags & LANDMINE_OUTLINE);
    assert.equal(visible.opacity, Math.fround(0.175));
    assert.equal(far.state.entities.has(key), false);
    assert.equal(ally.state.entities.has(key), false);
    assert.equal(state.entities.get(key)?.opacity, 0.25);
    near.body.positionData.x = 150;
    far.body.positionData.x = 450;
    frame(52);
    assert.equal(visible.opacity, Math.fround(0.2625));
    assert.equal(far.state.entities.get(key)?.opacity, Math.fround(0.0875));
    near.body.positionData.x = 600;
    frame(53);
    assert.equal(near.state.entities.has(key), false);
    frame(54, 0);
    assert.equal(near.state.entities.has(key), false);
    assert.equal(far.state.entities.get(key)?.opacity, Math.fround(0.0875));
    frame(55);
    assert.equal(near.state.entities.get(key)?.opacity, 1);
    assert.equal(far.state.entities.get(key)!.styleFlags & LANDMINE_OUTLINE, 0);
});

test("policy observations follow the same detection radius", () => {
    const { game, body, player, tick } = fixture();
    const bot = player(610).body;
    const observe = () => encode(game, bot, newSelfState(), new Float32Array(OBS_DIM), 0);
    tick(1);
    tick(1 + 2 * tps);
    assert.equal(observe().enemy, null);
    bot.positionData.x = 300;
    assert.equal(observe().enemy, body);
});

test("auto aim drops on activation, ignores translucent Landmines and resumes on reveal", () => {
    const { game, body, player, tick } = fixture();
    const owner = player(650).body;
    const ai = new AI(owner);
    ai.target = body;
    ai.inputs.flags = InputFlags.leftclick;
    assert.equal(tick(1), 1);
    assert.ok(ai.target === null);
    assert.equal(ai.inputs.flags, 0);
    game.entities.preTick(1);
    assert.ok(ai.findTarget(1) === null && ai.findTarget(2) === null);
    game.entities.postTick(1);
    tick(1 + 2 * tps);
    game.entities.preTick(51);
    assert.equal(ai.findTarget(51), null);
    assert.equal(ai.findTarget(52), null);
    owner.positionData.x = 250;
    assert.ok(ai.findTarget(53) === null && ai.findTarget(54) === null);
    game.entities.postTick(51);
    tick(55, 0);
    tick(56);
    game.entities.preTick(56);
    assert.ok((ai.findTarget(56) ?? ai.findTarget(57)) === body);
    game.entities.postTick(56);
});

test("disconnecting during a cloak restores normal visibility and movement", () => {
    const { body, camera, tick } = fixture();
    const base = camera.cameraData.values.movementSpeed;
    tick(1);
    assert.equal(tick(1 + 2 * tps), 0);
    body.inputs.deleted = true;
    assert.equal(tick(2 + 2 * tps), 1);
    assert.equal(body.styleData.values.flags & LANDMINE_OUTLINE, 0);
    assert.equal(camera.cameraData.values.movementSpeed, base);
});

function stalkerFixture() {
    const scene = fixture(stalker);
    const { game, body, camera, player } = scene;
    camera.setStat(Stat.BulletDamage, 5);
    camera.setStat(Stat.BulletPenetration, 7);
    const bullets = () => game.entities.inner.filter((e): e is Bullet =>
        e instanceof Bullet && e.relationsData.values.owner === body);
    function hit(bullet: Bullet) {
        const target = player(800).body;
        const hp = target.healthData.values.health;
        LivingEntity.handleCollision(bullet, target);
        return hp - target.healthData.values.health;
    }
    return { ...scene, bullets, hit };
}

test("Stalker can take damage while moving unseen at 70% speed for up to 20s", () => {
    const { game, body, camera, state, player, frame, tick } = stalkerFixture();
    const enemy = player(200);
    const key = body.hash * 0x10000 + body.id;
    const speed = camera.cameraData.values.movementSpeed;
    for (let i = 1; i < 100; i++) assert.equal(tick(i, 0), 1);
    frame(100);
    const hp = body.healthData.values.health;
    body.receiveDamage(enemy.body, 20);
    frame(100 + tps);
    assert.equal(enemy.state.entities.get(key)?.opacity, Math.fround(1 - tps / Math.floor(1.5 * tps)));
    body.inputs.movement.x = 1;
    frame(100 + 2 * tps, right | InputFlags.right);
    assert.ok(Math.abs(camera.cameraData.values.movementSpeed - speed * 0.7) < 1e-9);
    assert.equal(body.styleData.values.opacity, 0);
    assert.equal(enemy.state.entities.has(key), false);
    assert.equal(state.entities.get(key)?.opacity, 0.25);
    body.receiveDamage(enemy.body, 25);
    assert.equal(body.healthData.values.health, hp - 45);
    assert.equal(body.styleData.values.opacity, 0);
    assert.equal(encode(game, enemy.body, newSelfState(), new Float32Array(OBS_DIM), 0).enemy, null);
    const ai = new AI(enemy.body);
    ai.target = body;
    frame(100 + 2 * tps + 1);
    assert.equal(ai.target, null);
    frame(100 + 2 * tps + 2);
    assert.equal(ai.target, null);
    frame(100 + 20 * tps - 1);
    assert.equal(enemy.state.entities.has(key), false);
    assert.ok(Math.abs(camera.cameraData.values.movementSpeed - speed * 0.7) < 1e-9);
    frame(100 + 20 * tps);
    assert.equal(enemy.state.entities.get(key)?.opacity, 1);
    assert.ok(Math.abs(camera.cameraData.values.movementSpeed - speed * 0.75) < 1e-9);
});

test("Stalker and Manager apply a 30% slow to upgraded movement speed from the first fade tick", () => {
    for (const [id, trigger] of [[stalker, right], [getTankByName("Manager")!.id, SPECIAL_ACTION]]) {
        const { camera, tick } = fixture(id);
        const base = camera.cameraData.values.movementSpeed;
        tick(1, trigger);
        assert.ok(Math.abs(camera.cameraData.values.movementSpeed - base * 0.7) < 1e-9);
        camera.setStat(Stat.MovementSpeed, 4);
        const expected = base * 1.07 ** 4 * 0.7;
        for (let i = 2; i <= 2 * tps; i++) {
            tick(i, 0);
            assert.ok(Math.abs(camera.cameraData.values.movementSpeed - expected) < 1e-9);
        }
    }
});

test("Stalker boosts exactly three emitted bullets, including the reveal shot, across reloads", () => {
    const { body, camera, tick, bullets, hit } = stalkerFixture();
    const base = camera.cameraData.values.movementSpeed;
    const fire = right | InputFlags.leftclick;
    // A held trigger produces one shot every 30 ticks with this build.
    for (let i = 1; i <= 60; ++i) tick(i, fire);
    assert.equal(bullets().length, 2);
    assert.equal(body.styleData.values.opacity, 0);
    assert.ok(Math.abs(camera.cameraData.values.movementSpeed - base * 0.7) < 1e-9);
    assert.equal(tick(61, fire), 1);
    assert.equal(bullets().length, 3);
    assert.ok(Math.abs(camera.cameraData.values.movementSpeed - base * 0.75) < 1e-9);
    for (let i = 62; i <= 91; ++i) assert.equal(tick(i, fire), 1);
    // All four land after the cloak ends. Only the first three deal 1.5x damage.
    assert.deepEqual(bullets().map(hit), [33, 33, 33, 22]);
    tick(61 + 8 * tps - 1);
    assert.ok(Math.abs(camera.cameraData.values.movementSpeed - base * 0.75) < 1e-9);
    tick(61 + 8 * tps);
    assert.equal(camera.cameraData.values.movementSpeed, base);
    assert.equal(tick(61 + 30 * tps - 1, 0), 1);
    tick(61 + 30 * tps);
    for (let i = 1; i <= 90; ++i) tick(61 + 30 * tps + i, fire);
    assert.equal(bullets().length, 7);
    assert.deepEqual(bullets().slice(4).map(hit), [33, 33, 33]);
    assert.equal(body.styleData.values.opacity, 1);
});

test("manual cancellation and timeout both slow Stalker for 8s and remove the bonus before the barrel fires", () => {
    for (const [elapsed, flags] of [[2 * tps, right], [20 * tps, 0]]) {
        const { camera, tick, bullets, hit } = stalkerFixture();
        const base = camera.cameraData.values.movementSpeed;
        tick(1);
        tick(2, 0);
        assert.equal(tick(1 + elapsed, flags | InputFlags.leftclick), 1);
        assert.deepEqual(bullets().map(hit), [22]);
        assert.ok(Math.abs(camera.cameraData.values.movementSpeed - base * 0.75) < 1e-9);
        assert.equal(tick(2 + elapsed, right), 1);
        tick(elapsed + 8 * tps, flags);
        assert.ok(Math.abs(camera.cameraData.values.movementSpeed - base * 0.75) < 1e-9);
        tick(1 + elapsed + 8 * tps, flags);
        assert.equal(camera.cameraData.values.movementSpeed, base);
    }
});

test("Stalker slow scales with movement upgrades without stacking or delaying cooldown", () => {
    const { camera, tick } = stalkerFixture();
    const upgraded = camera.cameraData.values.movementSpeed * 1.07 ** 3;
    tick(0);
    tick(1, 0);
    tick(2); // A second click during the fade also counts.
    camera.setStat(Stat.MovementSpeed, 3);
    for (let i = 1; i < 8 * tps; i++) {
        tick(2 + i, i % 2 ? right : 0);
        assert.ok(Math.abs(camera.cameraData.values.movementSpeed - upgraded * 0.75) < 1e-9);
    }
    tick(2 + 8 * tps);
    assert.ok(Math.abs(camera.cameraData.values.movementSpeed - upgraded) < 1e-9);
    assert.equal(tick(2 + 30 * tps - 1, 0), 1);
    tick(2 + 30 * tps);
    assert.equal(tick(2 + 31 * tps), 1 - tps / Math.floor(1.5 * tps));
});

test("Stalker slow never transfers to Landmine or starts on disconnect", () => {
    const { body, camera, tick } = fixture(landmine);
    const landmineSpeed = camera.cameraData.values.movementSpeed;
    body.setTank(stalker);
    const base = camera.cameraData.values.movementSpeed;
    tick(1);
    tick(2, 0);
    tick(1 + 2 * tps);
    body.setTank(landmine);
    assert.equal(camera.cameraData.values.movementSpeed, landmineSpeed);
    body.setTank(stalker);
    assert.ok(Math.abs(camera.cameraData.values.movementSpeed - base * 0.75) < 1e-9);
    tick(32 * tps, 0);
    tick(1 + 32 * tps);
    assert.ok(Math.abs(camera.cameraData.values.movementSpeed - base * 0.7) < 1e-9);
    body.inputs.deleted = true;
    tick(2 + 32 * tps);
    assert.equal(camera.cameraData.values.movementSpeed, base);
});

test("Stalker and enemies see the same slow during upgrades, class changes and recovery", () => {
    assert.equal(StyleFlags.stalkerSlowed, STALKER_SLOWED);
    for (const [elapsed, flags] of [[2 * tps, right], [20 * tps, 0]]) {
        const { body, camera, frame, player, state } = stalkerFixture();
        const enemy = player(300);
        const start = 1 + elapsed;
        const key = body.hash * 0x10000 + body.id;
        const indicator = () => {
            const slowed = !!(state.getPlayer()!.styleFlags & StyleFlags.stalkerSlowed);
            assert.equal(!!(enemy.state.entities.get(key)!.styleFlags & StyleFlags.stalkerSlowed), slowed);
            return slowed;
        };
        frame(1);
        frame(2, 0);
        assert.equal(indicator(), false);
        frame(start, flags);
        assert.equal(indicator(), true);
        camera.setStat(Stat.MovementSpeed, 2);
        frame(start + 1, 0);
        assert.equal(indicator(), true);
        body.setTank(landmine);
        frame(start + 2, 0);
        assert.equal(indicator(), false);
        body.setTank(stalker);
        frame(start + 8 * tps - 1, 0);
        assert.equal(indicator(), true);
        frame(start + 8 * tps, 0);
        assert.equal(indicator(), false);
    }
});

test("the enemy camera sees Stalker return on the third shot, even when all three miss", () => {
    const { body, player, frame, tick, bullets, state } = stalkerFixture();
    const enemy = player(400);
    const key = body.hash * 0x10000 + body.id;
    const fire = right | InputFlags.leftclick;
    frame(1);
    frame(1 + 2 * tps);
    for (let shot = 1; shot <= 3; shot++) {
        const now = 2 + 2 * tps + (shot - 1) * 30;
        frame(now, fire);
        assert.equal(bullets().length, shot);
        assert.equal(enemy.state.entities.has(key), shot === 3);
        assert.equal(!!(state.getPlayer()!.styleFlags & StyleFlags.stalkerSlowed), shot === 3);
        if (shot === 3) assert.ok(enemy.state.entities.get(key)!.styleFlags & StyleFlags.stalkerSlowed);
        for (let i = 1; i < 30; i++) tick(now + i);
    }
    assert.equal(enemy.state.entities.get(key)?.opacity, 1);
});
