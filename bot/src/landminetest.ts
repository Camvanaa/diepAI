// Run with node --test bot/out/landminetest.js. No model or network required.
import assert from "node:assert/strict";
import { test } from "node:test";
import GameServer from "../../diepcustom/src/Game";
import SandboxArena from "../../diepcustom/src/Gamemodes/Sandbox";
import ClientCamera from "../../diepcustom/src/Native/Camera";
import TankBody from "../../diepcustom/src/Entity/Tank/TankBody";
import { AI, Inputs } from "../../diepcustom/src/Entity/AI";
import { InputFlags, Stat } from "../../diepcustom/src/Const/Enums";
import { getTankByName } from "../../diepcustom/src/Const/TankDefinitions";
import Writer from "../../diepcustom/src/Coder/Writer";
import { tps } from "../../diepcustom/src/config";
import { WorldState } from "../../client/src/protocol/state";
import { StyleFlags } from "../../client/src/protocol/constants";
import { decodePacket } from "../../client/src/protocol/decoder";
import { encode, newSelfState, OBS_DIM } from "../../env/src/obs";
import { LANDMINE_OUTLINE } from "../../shared/landmine";

const right = InputFlags.rightclick;
const landmine = getTankByName("Landmine")!.id;
function fixture() {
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
        body.setInvulnerability(false);
        return { body, state, camera };
    }
    const { body, camera, state } = player(0);
    body.setTank(landmine);
    function tick(now: number, flags = right) {
        game.tick = now;
        body.inputs.flags = flags;
        body.tick(now);
        return body.styleData.values.opacity;
    }
    return { game, body, camera, state, player, tick };
}

test("only holding secondary cloaks, including while moving, with a non-stacking speed bonus", () => {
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
    assert.equal(tick(460, 0), 1);
    assert.ok(Math.abs(camera.cameraData.values.movementSpeed - boosted / 1.2) < 1e-9);
    assert.equal(tick(460 + 30 * tps - 1), 1);
    tick(460 + 30 * tps);
    assert.equal(tick(460 + 32 * tps), 0);
});

test("20s cap includes the fade, then 30s of cooldown even if still held", () => {
    const { tick } = fixture();
    tick(1);
    assert.equal(tick(20 * tps), 0);
    assert.equal(tick(20 * tps + 1), 1);
    assert.equal(tick(50 * tps), 1);
    tick(50 * tps + 1);
    assert.equal(tick(51 * tps + 1), 0.5);
});

test("accumulated damage must exceed 10% of maximum health, healing does not erase damage", () => {
    const { body, camera, tick, player } = fixture();
    const attacker = player(400).body;
    const base = camera.cameraData.values.movementSpeed;
    const limit = body.healthData.values.maxHealth / 10;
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

test("switching tank cancels the cloak and leaves Stalker passive invisibility intact", () => {
    const { body, tick } = fixture();
    tick(1);
    assert.equal(tick(1 + 2 * tps), 0);
    body.setTank(getTankByName("Stalker")!.id);
    assert.equal(body.styleData.values.flags & LANDMINE_OUTLINE, 0);
    assert.equal(tick(52, 0), 0.97);
    body.setTank(landmine);
    assert.equal(tick(60), 1);
    assert.equal(tick(61), 1);
});

test("real camera packets disclose the outline per enemy and update when only the viewer moves", () => {
    assert.equal(StyleFlags.landmineOutline, LANDMINE_OUTLINE);
    const { game, player, tick, body, state } = fixture();
    const near = player(300), far = player(610), ally = player(200);
    ally.body.relationsData.team = body.relationsData.values.team;
    const key = body.hash * 0x10000 + body.id;
    const frame = (now: number, flags = right) => {
        tick(now, flags);
        game.entities.preTick(now);
        for (const id of game.entities.cameras) game.entities.inner[id]!.tick(now);
        game.entities.postTick(now);
    };
    frame(1);
    assert.equal(far.state.entities.get(key)?.opacity, 1);
    frame(1 + 2 * tps);
    const outline = near.state.entities.get(key)!;
    assert.ok(outline.styleFlags & LANDMINE_OUTLINE);
    assert.equal(outline.opacity, Math.fround(0.175));
    assert.equal(far.state.entities.has(key), false);
    assert.equal(ally.state.entities.has(key), false);
    assert.equal(state.entities.get(key)?.opacity, 0.25);
    near.body.positionData.x = 150;
    far.body.positionData.x = 450;
    frame(52);
    assert.equal(outline.opacity, Math.fround(0.2625));
    assert.equal(far.state.entities.get(key)?.opacity, Math.fround(0.0875));
    near.body.positionData.x = 600;
    frame(53);
    assert.equal(near.state.entities.has(key), false);
    frame(54, 0);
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

test("automatic aiming loses distant targets even between scans, then reacquires up close", () => {
    const { game, body, player, tick } = fixture();
    const owner = player(650).body;
    const ai = new AI(owner);
    ai.target = body;
    tick(1);
    tick(1 + 2 * tps);
    game.entities.preTick(51);
    assert.equal(ai.findTarget(51), null);
    assert.equal(ai.findTarget(52), null);
    owner.positionData.x = 250;
    assert.equal(ai.findTarget(53) ?? ai.findTarget(54), body);
    game.entities.postTick(51);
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
