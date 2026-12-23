// Exercise the same compiled classes and pack as the local sandbox, without weights or sockets.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { packServer } from "../../bot/game/pack-server.mjs";
import makeLiveTankTable from "../../bot/game/tank-pack.cjs";
import sandboxTanks from "../../bot/game/SandboxTankDefinitions.json" with { type: "json" };
import baseTanks from "../../diepcustom/src/Const/TankDefinitions.json" with { type: "json" };

const { outputFiles: [bundle] } = await build({
    stdin: { resolveDir: fileURLToPath(new URL("../../diepcustom/src/", import.meta.url)), contents: `
        export { default as Client } from "./Client";
        export { default as Writer } from "./Coder/Writer";
        export { default as Game } from "./Game";
        export { default as Sandbox } from "./Gamemodes/Sandbox";
        export { default as Camera } from "./Native/Camera";
        export { default as Tank } from "./Entity/Tank/TankBody";
        export { default as Bullet } from "./Entity/Tank/Projectile/Bullet";
        export { default as Trap } from "./Entity/Tank/Projectile/Trap";
        export { default as Square } from "./Entity/Shape/Square";
        export { default as Triangle } from "./Entity/Shape/Triangle";
        export { TeamEntity } from "./Entity/Misc/TeamEntity";
        export { Inputs } from "./Entity/AI";
        export { default as tanks } from "./Const/TankDefinitions";
        export { magicNum } from "./config";
        export { WorldState } from "../../client/src/protocol/state";
        export { decodePacket } from "../../client/src/protocol/decoder";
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
const { Game, Sandbox, Camera, Tank, Bullet, Trap, Square, Triangle, TeamEntity, Inputs, tanks } = mod.exports;
const PRIMARY = 1, RIGHT = 1 << 7, F = 1 << 12, NO_AUTO_TARGET = 1 << 13;

// Exercise the real TCPInit command queue. The fixture password exists only in this bundle.
function adminGame(t, password = "test-room-session", four = false) {
    const fixture = { exports: {} };
    const createArena = new Function("module", "require", "__dirname", "process",
        packServer(bundle.text, { bots: false }) + "\nreturn createFourArena;")(
        fixture, createRequire(import.meta.url), fileURLToPath(new URL("../../diepcustom/", import.meta.url)),
        { ...process, env: { ...process.env, SANDBOX_ADMIN_PASSWORD: password } });
    const { Client, Writer, Game, Sandbox } = fixture.exports;
    const game = new Game(four ? createArena() : Sandbox, four ? "4v4" : "Sandbox");
    clearInterval(game._tickInterval);
    game.entities.preTick(++game.tick);
    t.after(() => Game.games.splice(Game.games.indexOf(game), 1));
    function connect(ip, name = "Player") {
        const packets = [];
        const client = new Client({
            getUserData: () => ({ ipAddress: ip }),
            send(packet) { if (packet[0] === 0xf1 || packet[0] === 0xf2) packets.push(JSON.parse(Buffer.from(packet).subarray(1))); },
            close() { client.ws = null; client.terminate(); }
        }, game);
        client.accessLevel = 2;
        client.acceptClient();
        if (!client.terminated) client.createAndSpawnPlayer(name);
        function send(cmd, ...args) {
            const w = new Writer().u8(6).stringNT(cmd).u8(args.length);
            for (const arg of args) w.stringNT(String(arg));
            const before = packets.length;
            client.onMessage(w.write(true), true);
            client.tick(++game.tick);
            return packets[before];
        }
        return { client, packets, send, request: (...args) => send("sandbox_panel", ...args) };
    }
    return { game, connect, password, engine: fixture.exports };
}

test("4v4 starts immediately, limits each side to four, retains seats and blocks sandbox privileges", t => {
    const { game, connect, password, engine } = adminGame(t, "test-room", true);
    const peers = Array.from({ length: 9 }, (_, i) => connect("client" + i));
    const a = game.arena;
    assert.equal(game.gamemode, "4v4");
    assert.equal(a.seats.size, 8);
    assert.deepEqual(a.sides.map(side => a.getTeamPlayers(side).length), [4, 4]);
    for (const [i, side] of a.sides.entries()) {
        const base = side.base;
        assert.equal(base.physicsData.values.size, 1725);
        assert.equal(base.physicsData.values.width, 1725);
        assert.equal(base.styleData.values.color, 3 + i);
        assert.equal(base.styleData.values.opacity, .1);
        for (const player of a.getTeamPlayers(side)) {
            for (const key of ["x", "y"]) {
                const offset = Math.abs(player.positionData.values[key] - base.positionData.values[key]);
                assert.ok(offset + player.physicsData.values.size <= 1725 / 2);
            }
        }
    }
    assert.ok(!peers[8].client.camera.cameraData.player);
    assert.equal(peers[0].request("login", password), undefined);
    peers[0].send("game_set_level", "45");
    assert.equal(peers[0].client.camera.cameraData.values.level, 1);
    const c = peers[0].client;
    const upgrade = id => {
        const xor = engine.magicNum % tanks.filter(Boolean).length;
        c.onMessage(new engine.Writer().u8(4).vi(id ^ xor).write(true), true);
        c.tick(++game.tick);
        return c.camera.cameraData.player.currentTank;
    };
    assert.equal(upgrade(6), 0);
    c.camera.setLevel(45);
    assert.equal(upgrade(6), 6);
    assert.equal(upgrade(15), 15);
    assert.equal(upgrade(71), 71);
    const seat = a.seats.get(peers[2].client);
    peers[2].client.terminate();
    peers[8].client.createAndSpawnPlayer("Replacement");
    assert.equal(a.seats.get(peers[8].client), seat);
    for (const player of a.getAlivePlayers()) assert.equal(a.isValidSpawnLocation(player.positionData.x, player.positionData.y), true);
    a.refill();
    for (const slot of a.camps) assert.ok(a.isValidSpawnLocation(slot.x, slot.y), "Wall at camp " + slot.x + ", " + slot.y);
    const first = a.camps[0];
    first.shape.delete();
    a.refill();
    assert.equal(first.shape, null);
    game.tick += 300;
    a.refill();
    assert.ok(first.shape.hash);
    for (let x = -6800; x <= 6800; x += 100) {
        for (const [u, v] of [[x, 6800], [x, -6800], [-6800, x], [6800, x], [x, -x], [x, x]])
            assert.ok(a.isValidSpawnLocation(u, v), "Blocked lane");
    }
});

test("4v4 jungle squares respawn 70 seconds after death, other neutral camps still take 12 seconds", t => {
    const { game, connect, engine } = adminGame(t, "", true);
    const player = connect("blue").client.camera.cameraData.player;
    const a = game.arena;
    a.refill();
    const square = a.camps.find(slot => slot.type === engine.Square);
    const triangle = a.camps.find(slot => slot.type === engine.Triangle);
    const start = game.tick;
    for (const slot of [square, triangle]) slot.shape.receiveDamage(player, 1000);
    a.refill();
    for (const [slot, seconds] of [[triangle, 12], [square, 70]]) {
        game.tick = start + seconds * 25 - 1;
        a.refill();
        assert.equal(slot.shape, null);
        game.tick++;
        a.refill();
        assert.ok(slot.shape instanceof slot.type);
        assert.equal(slot.shape.healthData.values.health, slot.shape.healthData.values.maxHealth);
    }
});

test("T board reports authoritative XP, level and only owned slots in ordinary and team games", t => {
    for (const four of [false, true]) {
        const { connect } = adminGame(t, "", four);
        const blue = connect("one", "First");
        const red = connect("two", "Second");
        const tank = blue.client.camera.cameraData.player;
        tank.cameraEntity.addScore(3500);
        tank.equipment = [0, 37, null, null, null, 2, 3, 9];
        const rows = red.send("match_board");
        assert.equal(rows.length, 2);
        assert.equal(rows[0].level, blue.client.camera.cameraData.values.level);
        assert.equal(rows[0].xp, 3500);
        assert.equal(rows[0].name, "First");
        assert.deepEqual(rows[0].equipment, tank.equipment.slice(0, 7));
        assert.deepEqual(rows[1].equipment, []);
        assert.equal(rows[1].self, true);
        assert.deepEqual(rows.map(r => r.team), four ? [1, 2] : [0, 0]);
    }
});

test("4v4 spawns 18 opposing XP shapes every 45s, expires them after 25s and upgrades the waves", t => {
    const { game, connect } = adminGame(t, "test-room", true);
    const blue = connect("blue").client.camera.cameraData.player;
    const red = connect("red").client.camera.cameraData.player;
    const a = game.arena;
    const wave = seconds => {
        game.tick = a.startTick + seconds * 25;
        a.refill();
        return a.wave.slice();
    };
    assert.equal(wave(40).length, 0);
    assert.equal(wave(44).length, 0);
    const first = wave(45);
    assert.equal(first.length, 18);
    assert.ok(first.every(e => e.scoreReward === 500 && e.physicsData.values.sides === 4));
    const brick = first[0];
    assert.equal(brick.physicsData.values.size, 55 * Math.SQRT1_2 * 1.3);
    assert.equal(brick.relationsData.team, blue.relationsData.team);
    brick.receiveDamage(blue, 1000);
    brick.receiveDamage(a.camps[0].shape, 1000);
    assert.equal(brick.healthData.values.health, 400);
    const score = red.cameraEntity.cameraData.values.score;
    brick.receiveDamage(red, 10000);
    assert.equal(red.cameraEntity.cameraData.values.score, score + 500);
    assert.ok(wave(69).some(e => e.hash));
    assert.equal(wave(70).length, 0);
    assert.ok(first.every(e => !e.hash));
    assert.equal(red.cameraEntity.cameraData.values.score, score + 500);
    assert.equal(wave(89).length, 0);
    for (const [time, expected] of [[90, [500, 500, 500]], [225, [500, 500, 500]],
        [270, [500, 500, 1500]], [585, [500, 500, 1500]], [630, [500, 1500, 2500]]]) {
        const items = wave(time);
        assert.equal(items.length, 18);
        for (const side of a.sides) {
            const own = items.filter(e => e.relationsData.team === side);
            assert.equal(own.length, 9);
            for (let i = 0; i < 9; i += 3) assert.deepEqual(own.slice(i, i + 3).map(e => e.scoreReward).sort((x, y) => x - y), expected);
        }
    }
});

test("4v4 lane and buff HP grow in 3-minute steps, cap at 30 minutes and reset on an empty room", t => {
    const { game, connect } = adminGame(t, "", true);
    const { client } = connect("blue");
    const a = game.arena;
    const at = seconds => {
        game.tick = a.startTick + seconds * 25;
        a.refill();
    };
    at(45);
    const damaged = a.buffCamps[0].shape;
    damaged.receiveDamage(client.camera.cameraData.player, 100);
    at(179);
    assert.equal(damaged.healthData.values.health, 700);
    for (const [time, lane, buff] of [[180, 810, 1620], [360, 1220, 2440], [900, 2450, 4900],
        [1755, 4090, 8180], [1800, 4500, 9000], [1845, 4500, 9000], [3600, 4500, 9000]]) {
        at(time);
        assert.equal(a.wave.length, 18);
        assert.ok(a.wave.every(b => b.healthData.values.maxHealth === lane && b.healthData.values.health === lane));
        assert.ok(a.buffCamps.every(c => c.shape.healthData.values.maxHealth === buff));
        assert.equal(damaged.healthData.values.health, buff - 100);
        assert.equal(a.buffCamps[1].shape.healthData.values.health, buff);
    }
    client.terminate();
    a.refill();
    assert.equal(a.startTick, null);
    assert.equal(a.wave.length, 0);
    assert.ok(a.buffCamps.every(c => c.shape.healthData.values.health === 800));
});

test("4v4 buff camps respawn after 120s and transfer only the remaining 90s effect after a kill", t => {
    const { game, connect } = adminGame(t, "test-room", true);
    const a = game.arena;
    const blue = connect("blue").client.camera.cameraData.player;
    const red = connect("red").client.camera.cameraData.player;
    a.refill();
    assert.deepEqual(a.buffCamps.map(c => c.kind), ["indigo", "orange", "indigo", "orange"]);
    for (const { x, y, shape } of a.buffCamps) {
        assert.ok(a.isValidSpawnLocation(x, y));
        assert.equal(shape.healthData.values.health, 800);
        assert.equal(shape.scoreReward, 3000);
    }
    game.tick = a.startTick + 2700 * 25;
    a.refill();
    assert.equal(a.buffCamps[0].shape.healthData.values.health, 9000);
    const [indigo, orange] = a.buffCamps;
    blue.cameraEntity.setLevel(45);
    red.cameraEntity.setLevel(45);
    const camera = blue.cameraEntity.cameraData.values;
    const speed = camera.movementSpeed, reload = blue.reloadTime, score = camera.score;
    indigo.shape.receiveDamage(blue, 10000);
    assert.equal(camera.score, score + 3000);
    orange.shape.receiveDamage(blue, 10000);
    assert.equal(camera.score, score + 6000);
    assert.equal(camera.movementSpeed, speed * 1.1);
    assert.equal(blue.reloadTime, reload / 1.2);
    const expiry = game.tick + 90 * 25;
    assert.equal(blue.campEffects.orange, expiry);
    a.refill();
    for (const key of ["orangeParticles", "indigoParticles"]) {
        const parts = blue.campEffects[key];
        assert.equal(parts.length, 4);
        assert.ok(parts.every(p => p.physicsData.values.sides === 3 && !p.isPhysical));
        assert.equal(new Set(parts.map(p => p.physicsData.values.size)).size, 4);
    }
    game.tick += 20 * 25;
    blue.damageReduction = 1;
    blue.receiveDamage(red, 100000);
    a.refill();
    assert.equal(red.campEffects.orange, expiry);
    assert.equal(red.campEffects.indigo, expiry);
    assert.equal(blue.campEffects, undefined);
    game.tick = expiry - 1;
    a.refill();
    assert.equal(red.campEffects.orange, expiry);
    game.tick = expiry;
    a.refill();
    assert.equal(red.campEffects, undefined);
    assert.equal(red.reloadTime, reload);
    assert.equal(indigo.shape, null);
    game.tick += 30 * 25 - 1;
    a.refill();
    assert.equal(indigo.shape, null);
    game.tick++;
    a.refill();
    assert.equal(indigo.shape.healthData.values.health, 9000);
});

test("4v4 orange damage applies once per bullet and at 1s intervals on body or drone contact, slows for 3s", t => {
    const { game, connect, engine } = adminGame(t, "test-room", true);
    const a = game.arena;
    const blue = connect("blue").client.camera.cameraData.player;
    const red = connect("red").client.camera.cameraData.player;
    const ally = connect("ally").client.camera.cameraData.player;
    for (const tank of [blue, red, ally]) { tank.cameraEntity.setLevel(45); tank.damageReduction = 1; }
    a.refill();
    a.buffCamps[1].shape.receiveDamage(blue, 1000);
    const speed = red.cameraEntity.cameraData.values.movementSpeed;
    const hp = red.healthData.values.health;
    const shoot = () => {
        blue.inputs.flags = PRIMARY;
        for (let i = 0; i < 18; i++) blue.tick(++game.tick);
        return game.entities.inner.filter(s => s instanceof engine.Bullet && s.tank === blue).at(-1);
    };
    const bullet = shoot();
    a.orangeHit(bullet, red);
    assert.equal(red.healthData.values.health, hp - 15);
    assert.equal(red.cameraEntity.cameraData.values.movementSpeed, speed * .9);
    game.tick += 25;
    a.orangeHit(bullet, red);
    assert.equal(red.healthData.values.health, hp - 15);
    a.orangeHit(blue, ally);
    assert.equal(ally.campEffects, undefined);
    blue.setTank(12);
    const drone = shoot();
    assert.notEqual(drone, bullet);
    for (const source of [drone, blue]) {
        const before = red.healthData.values.health;
        a.orangeHit(source, red);
        game.tick += 24;
        a.orangeHit(source, red);
        assert.equal(red.healthData.values.health, before - 15);
        game.tick++;
        a.orangeHit(source, red);
        assert.equal(red.healthData.values.health, before - 30);
    }
    game.tick += 74;
    a.refill();
    assert.equal(red.cameraEntity.cameraData.values.movementSpeed, speed * .9);
    game.tick++;
    a.refill();
    assert.equal(red.cameraEntity.cameraData.values.movementSpeed, speed);
});

test("sandbox admin access is server checked, room scoped, rate limited and revocable", t => {
    const { game, connect, password } = adminGame(t);
    const host = connect("host"), guest = connect("guest", "Guest");
    assert.equal(guest.request("size", 5000).role, "guest");
    assert.equal(guest.request("status").roster, undefined);
    for (let i = 0; i < 5; i++) assert.equal(guest.request("login", "invalid").role, "guest");
    assert.match(connect("guest").request("login", password).message, /Too many/);
    assert.equal(host.request("login", password).role, "owner");
    assert.equal(host.client.accessLevel, 2);
    const roster = host.request("status").roster;
    const id = roster.find(p => p.name === "Guest").id;
    host.request("grant", id);
    assert.equal(guest.request("status").role, "admin");
    assert.equal(guest.request("size", 5000).width, 5000);
    assert.equal(guest.request("size", 99999).width, 5000);
    host.request("revoke", id);
    guest.request("size", 4000);
    assert.equal(game.arena.width, 5000);
    assert.equal(connect("host").request("status").role, "guest");
    assert.equal(host.request("logout").role, "guest");
    game.gamemode = "duel1";
    assert.equal(host.request("login", password), undefined);
});

test("sandbox admin can manage bounds, shape counts, bosses, teams and autonomous tanks", t => {
    const { game, connect, password } = adminGame(t);
    const host = connect("host");
    const second = connect("guest");
    const admin = host.request;
    admin("login", password);
    admin("size", 6200);
    game.arena.tick(++game.tick);
    assert.equal(game.arena.width, 6200);
    admin("shapes", 5);
    game.arena.tick(++game.tick);
    assert.equal(game.arena.shapes.shapes.length, 5);
    admin("shapes", 0);
    assert.equal(game.arena.shapes.shapes.length, 0);
    admin("shapes", -1);
    assert.equal(game.arena.shapes.wantedShapes, 25);
    assert.equal(admin("bots", 48, 45, 17).bots, 0);
    assert.equal(admin("bots", 48, 45, 2).bots, 2);
    const bots = game.entities.inner.filter(v => v?.nameData?.values.name.startsWith("Bot "));
    assert.equal(bots.length, 2);
    assert.ok(bots.every(v => v.currentTank === 48 && v.cameraEntity.cameraData.values.level === 45));
    const one = host.client.camera.cameraData.player;
    const two = second.client.camera.cameraData.player;
    assert.equal(admin("mode", 2).mode, 2);
    assert.notEqual(one.relationsData.team, two.relationsData.team);
    assert.equal(one.barrels[0].relationsData.team, one.relationsData.team);
    assert.equal(admin("mode", 4).mode, 4);
    assert.equal(new Set([one, two, ...bots].map(v => v.relationsData.team)).size, 4);
    for (let i = 0; i < 5; i++) {
        game.entities.tick(game.tick);
        game.entities.postTick(game.tick);
        game.entities.preTick(++game.tick);
    }
    assert.equal(admin("mode", 0).mode, 0);
    assert.equal(one.relationsData.team, host.client.camera);
    assert.equal(admin("clearBots").bots, 0);
    assert.ok(bots.every(v => !v.hash && !v.cameraEntity.hash));
    assert.equal(admin("bosses", 1).bosses, true);
    assert.equal(admin("boss").boss, true);
    assert.equal(admin("clearBoss").boss, false);
    assert.equal(admin("bosses", 0).bosses, false);
    admin("cheats", 0);
    second.send("game_set_level", "45");
    assert.equal(second.client.camera.cameraData.values.level, 1);
    admin("cheats", 1);
    second.send("game_set_level", "45");
    assert.equal(second.client.camera.cameraData.values.level, 45);
    admin("size", 0);
    assert.equal(game.arena.width, 3500);
});

test("sandbox admin bans stay local to the room and protect administrators sharing an address", t => {
    const { connect, password } = adminGame(t);
    const host = connect("local"), other = connect("local", "Shared"), peer = connect("peer", "Remote");
    const { roster } = host.request("login", password);
    const id = name => roster.find(p => p.name === name).id;
    assert.match(host.request("ban", id("Shared")).message, /Shared/);
    assert.ok(!other.client.terminated);
    host.request("kick", id("Shared"));
    assert.ok(other.client.terminated);
    assert.equal(host.request("ban", id("Remote")).bans.length, 1);
    assert.ok(peer.client.terminated);
    assert.ok(connect("peer").client.terminated);
    host.request("unban", id("Remote"));
    assert.ok(!connect("peer").client.terminated);
});

test("a board or admin refresh cannot swallow a simultaneous sandbox login", t => {
    const { connect, engine, password } = adminGame(t);
    for (const cmd of ["match_board", "sandbox_panel"]) {
        const peer = connect(cmd);
        const w = new engine.Writer().u8(6).stringNT(cmd);
        if (cmd === "match_board") w.u8(0);
        else w.u8(1).stringNT("status");
        peer.client.onMessage(w.write(true), true);
        peer.request("login", password);
        assert.equal(peer.packets.at(-1).role, "owner");
    }
});

test("sandbox admin stays disabled without a configured server password", t => {
    const { connect } = adminGame(t, "");
    assert.equal(connect("host").request("login", ""), undefined);
});

test("the packed catalog matches the definitions and keeps Sandbox upgrades out of the base tree", () => {
    const base = structuredClone(baseTanks);
    const { catalog, standard, sandbox } = makeLiveTankTable(base);
    assert.deepEqual(base, baseTanks);
    assert.deepEqual(tanks, catalog);
    assert.equal(standard.length, baseTanks.length);
    for (const tank of baseTanks.filter(Boolean)) {
        assert.deepEqual(standard[tank.id].upgrades, tank.upgrades, tank.name);
        assert.deepEqual(sandbox[tank.id].upgrades, catalog[tank.id].sandboxUpgrades ?? tank.upgrades, tank.name);
    }
    for (const tank of sandboxTanks) {
        assert.equal(standard[tank.id], undefined);
        assert.deepEqual(sandbox[tank.id], { ...tank, sandboxOnly: true }, tank.name);
        assert.equal(tank.stats.length, baseTanks[0].stats.length, tank.name);
    }
});

function spawn(id, game = new Game(Sandbox, "Sandbox")) {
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

test("every playable hull gains 50 base HP once, before level and Max Health bonuses", () => {
    const previous = new Map([[33, 72], [50, 120], [56, 180], [64, 120]]);
    for (const def of tanks.filter(Boolean)) {
        const hp = (previous.get(def.id) ?? baseTanks[def.id]?.maxHealth ?? 72) + 50;
        assert.equal(def.maxHealth, hp, def.name);
    }
    const { tank } = spawn(0);
    tank.cameraEntity.setStat(6, 3);
    for (const id of [0, 33, 50, 56, 64, 70, 0]) {
        tank.setTank(id);
        assert.equal(tank.healthData.values.maxHealth, tanks[id].maxHealth + 44 * 2 + 3 * 20, tanks[id].name);
    }
});

test("multi-barrel tanks apply the new projectile stats and timings to every intended gun", () => {
    for (const [id, count, health, damage] of [
        [2, 3, 0.8, 0.65], [4, 4, 1, 0.85], [5, 8, 1, 0.7], [14, 5, 0.9, 0.65], [18, 6, 0.9, 0.65],
    ]) {
        const { tank, fired } = spawn(id);
        for (const gun of tank.barrels) gun.shoot();
        assert.equal(fired().length, count);
        for (const bullet of fired()) {
            assert.equal(bullet.healthData.values.maxHealth, 2 * health, tanks[id].name);
            assert.equal(bullet.damagePerTick, 7 * damage, tanks[id].name);
        }
    }
    assert.ok(tanks[42].barrels.every(b => b.reload === 1.75));
    assert.ok(tanks[43].barrels.every(b => b.recoil === 0.25 && b.bullet.speed === 1.25));
    assert.ok(tanks[19].barrels.every(b => b.bullet.speed === 1.6));
    assert.ok(tanks[67].barrels.every(b => b.bullet.speed === 1.8 && b.reload === 0.8));
    assert.deepEqual(tanks[68].barrels.map(b => b.size), [60, 60, 60, 60, 85.5, 85.5, 85.5, 85.5]);
});

test("Slit Shot keeps 0.9 penetration and 0.55 damage on large rounds and reloads small pairs at 1.75x intervals", () => {
    const guns = tanks[77].barrels;
    assert.deepEqual(guns.map(g => g.angle), [-18, 18, -12, 12, -6, 6, 0].map(deg => deg * Math.PI / 180));
    assert.deepEqual(guns.map(g => g.size), [92, 92, 97, 97, 102, 102, 107]);
    assert.deepEqual(guns.map(g => g.offset), [-10, 10, -13, 13, -10, 10, 0]);
    const large = { ...tanks[14].barrels[0], bullet: { ...tanks[14].barrels[0].bullet, health: 0.9, damage: 0.55 } };
    const small = { ...tanks[20].barrels[0], reload: 1.75 };
    const references = [large, large, small, small, small, small, large];
    for (const [index, gun] of guns.entries()) {
        const source = references[index];
        assert.deepEqual(gun.bullet, source.bullet);
        assert.equal(gun.width, source.width);
        assert.equal(gun.reload, source.reload);
        assert.equal(gun.recoil, source.recoil);
    }
    for (let points = 0; points <= 7; points++) {
        const { tank, run, fired } = spawn(77);
        for (const stat of [1, 2, 3, 4]) tank.cameraEntity.setStat(stat, points);
        run(0, 2);
        assert.equal(fired().length, 0);
        // The center gun can fire twice before the second small pair fires once.
        run(PRIMARY, 3 * Math.ceil(tank.reloadTime * small.reload));
        const shots = fired();
        const first = [];
        for (const [index, barrel] of tank.barrels.entries()) {
            const source = references[index];
            const rounds = shots.filter(s => s.barrelEntity === barrel);
            assert.ok(rounds.length >= 3);
            const shot = rounds[0];
            first.push(shot.spawnTick);
            const interval = Math.ceil(tank.reloadTime * source.reload);
            for (let i = 1; i < rounds.length; i++) {
                assert.equal(rounds[i].spawnTick - rounds[i - 1].spawnTick, interval);
            }
            assert.equal(shot.physicsData.values.size, source.width * tank.scaleFactor / 2);
            assert.equal(shot.baseAccel, (20 + 3 * points) * source.bullet.speed);
            assert.equal(shot.healthData.values.maxHealth, (2 + 1.5 * points) * source.bullet.health);
            assert.equal(shot.damagePerTick, (7 + 3 * points) * source.bullet.damage);
            assert.equal(shot.physicsData.values.absorbtionFactor, source.bullet.absorbtionFactor);
        }
        assert.equal(first[0], first[1]);
        assert.equal(first[2], first[4]);
        assert.equal(first[3], first[5]);
        assert.ok(first[6] < first[3] && first[3] < first[0] && first[0] < first[2]);
    }
});

test("Fortress deals 0.85x damage with its four guns and keeps 0.7x on its four traps", () => {
    for (const points of [0, 7]) {
        const { tank, fired } = spawn(68);
        tank.cameraEntity.setStat(2, points);
        for (const gun of tank.barrels) gun.shoot();
        const shots = fired();
        assert.equal(shots.length, 8);
        assert.equal(shots.filter(shot => shot instanceof Trap).length, 4);
        for (const shot of shots) {
            assert.equal(shot.damagePerTick, (7 + 3 * points) * (shot instanceof Trap ? 0.7 : 0.85));
        }
    }
});

test("sniper and gunner bullets resist knockback without losing outgoing push", () => {
    assert.equal(tanks[22].fieldFactor, 0.6);
    for (const [id, absorption] of [[6, 0.3], [15, 0.3], [21, 0.3], [22, 0.15], [20, 0.6], [39, 0.6], [67, 0.5]]) {
        const { tank, fired } = spawn(id);
        for (const barrel of tank.barrels) barrel.shoot();
        assert.equal(fired().length, tank.barrels.length);
        for (const shot of fired()) {
            if (absorption <= 0.3) assert.equal(shot.baseAccel, 32, tanks[id].name);
            assert.equal(shot.physicsData.values.absorbtionFactor, absorption, tanks[id].name);
            assert.equal(shot.physicsData.values.pushFactor, 7 / 3 * shot.barrelEntity.definition.bullet.damage, tanks[id].name);
        }
    }
});

test("the Tri-Angle branch has no front recoil and preserves the inner thrusters", () => {
    for (const id of [9, ...tanks[9].sandboxUpgrades]) {
        const front = tanks[id].barrels[0];
        assert.equal(front.angle, 0, tanks[id].name);
        assert.equal(front.recoil, 0, tanks[id].name);
    }
    assert.deepEqual(tanks[23].barrels.map(b => b.recoil), [0, 0.5, 0.5, 2.5, 2.5]);
    assert.deepEqual(tanks[24].barrels.slice(0, 3).map(b => b.reload), [1, 1, 1]);
});

test("Harasser keeps the Tri-Angle guns and adds a pair of narrow side launchers", () => {
    const [front, rearA, rearB, ...sides] = tanks[76].barrels;
    assert.equal(tanks[76].postAddon, null);
    for (const [index, gun] of [front, rearA, rearB].entries()) {
        assert.deepEqual(gun, { ...tanks[9].barrels[index], size: index ? 78 : 88 });
    }
    assert.deepEqual(sides.map(g => g.angle), [Math.PI / 2, -Math.PI / 2]);
    assert.deepEqual(sides.map(g => g.offset), [-5, 5]);
    assert.ok(sides.every(g => g.isTrapezoid && g.trapezoidDirection === Math.PI && g.size === 69 && g.width === 26.25));
});

test("all four Battleship swarms gain 45% penetration without changing Harasser or the training table", () => {
    const { tank, run, fired } = spawn(48);
    assert.equal(tank.barrels.length, 4);
    run(PRIMARY, 30);
    for (const [i, barrel] of tank.barrels.entries()) {
        const base = baseTanks[48].barrels[i].bullet;
        assert.deepEqual(barrel.definition.bullet, { ...base, health: base.health * 1.45 });
        const swarm = fired().find(s => s.barrelEntity === barrel);
        assert.equal(swarm.healthData.values.maxHealth, 2 * 1.45);
    }
    assert.equal(tanks[76].barrels.find(b => b.bullet.type === "swarm").bullet.health, 0.45);
});

test("each Harasser launcher fires once per two Battleship volleys at every reload level", () => {
    for (let points = 0; points <= 7; points++) {
        function volleys(id) {
            const { tank, run, fired } = spawn(id);
            for (const stat of [1, 2, 3, 4]) tank.cameraEntity.setStat(stat, points);
            run(0, 2);
            assert.equal(fired().length, 0);
            run(PRIMARY, 65);
            return tank.barrels.filter(g => g.definition.bullet.type === "swarm")
                .map(g => fired().filter(s => s.barrelEntity === g));
        }
        const [reference] = volleys(48);
        const sides = volleys(76);
        assert.equal(sides.length, 2);
        for (const shots of sides) {
            assert.deepEqual(shots.map(s => s.spawnTick), reference.filter((_, i) => i % 2 === 0).map(s => s.spawnTick));
            const shot = shots[0];
            assert.equal(shot.canControlDrones, false);
            assert.equal(shot.ai.viewRange, reference[0].ai.viewRange);
            assert.equal(shot.baseAccel, reference[0].baseAccel);
            assert.ok(Math.abs(shot.physicsData.values.size - reference[0].physicsData.values.size) < 1e-6);
            assert.equal(shot.healthData.values.maxHealth, (2 + 1.5 * points) * 0.45);
            assert.equal(shot.damagePerTick, (7 + 3 * points) * 0.15);
            assert.equal(shot.lifeLength, reference[0].lifeLength * 0.75);
        }
    }
});

test("Harasser swarms ignore the gunner's aim, respect N and expire after 66 ticks", t => {
    t.mock.method(Math, "random", () => 0.5);
    const { game, tank, advance } = skillPlayer(76);
    const { tank: enemy } = skillPlayer(0, game, -580);
    tank.inputs.mouse.set({ x: 900, y: 0 });
    advance(PRIMARY, 4);
    const swarms = game.entities.inner.filter(e => e instanceof Bullet && e.tank === tank && e.ai);
    assert.equal(swarms.length, 2);
    assert.ok(swarms.every(s => s.ai.target === enemy && Math.cos(s.positionData.values.angle) < 0));
    assert.equal(tank.positionData.values.angle, 0);
    advance(NO_AUTO_TARGET, 3);
    assert.ok(swarms.every(s => !s.ai.target));
    advance(NO_AUTO_TARGET, swarms[0].spawnTick + 65 - game.tick);
    assert.ok(swarms.every(s => s.hash && !s.deletionAnimation));
    advance(NO_AUTO_TARGET);
    assert.ok(swarms.every(s => s.deletionAnimation));
});

function flameFixture(points = 7, durationPoints = 0, teamColor) {
    const { game, tank, run, fired } = spawn(61);
    const { tank: victim } = spawn(0, game);
    victim.setInvulnerability(true);
    victim.setInvulnerability(false);
    victim.regenPerTick = 0;
    if (teamColor !== undefined) TeamEntity.setTeam(new TeamEntity(game, teamColor), tank);
    tank.cameraEntity.setStat(2, points);
    tank.cameraEntity.setStat(3, durationPoints);
    run(PRIMARY);
    const flames = fired(), start = game.tick;
    const hit = (shot = flames[0]) => {
        shot.positionData.x = victim.positionData.values.x + 10;
        shot.positionData.y = victim.positionData.values.y;
        game.entities.handleCollision(shot, victim);
    };
    const embers = () => victim.children.filter(e => e.physicsData.values.sides === 4);
    const hp = () => victim.healthData.values.health;
    function advance(age, shot) {
        game.tick = start + age;
        if (shot) hit(shot);
        victim.applyPhysics();
    }
    return { game, tank, victim, flames, hit, embers, hp, advance };
}

test("only Sandbox Assassin can upgrade to Viper or Glacier, and Viper labels its damage stat", () => {
    const { standard, sandbox } = makeLiveTankTable(baseTanks);
    assert.deepEqual(sandbox[6].upgrades, baseTanks[6].upgrades);
    assert.deepEqual(sandbox[15].upgrades, [...baseTanks[15].upgrades, 71, 73]);
    assert.deepEqual(standard[15].upgrades, baseTanks[15].upgrades);
    const xor = mod.exports.magicNum % tanks.filter(Boolean).length;
    for (const id of [71, 73]) {
        assert.deepEqual(sandbox.filter(t => t?.upgrades.includes(id)).map(t => t.id), [15]);
        const { game, tank } = spawn(6);
        const client = new mod.exports.Client({ send() {} }, game);
        client.camera = tank.cameraEntity;
        const upgrade = next => {
            client.onMessage(new mod.exports.Writer().u8(4).vi(next ^ xor).write(true), true);
            client.tick(++game.tick);
            return tank.currentTank;
        };
        assert.equal(upgrade(id), 6);
        assert.equal(upgrade(15), 15);
        assert.equal(upgrade(id), id);
        if (id === 71) assert.equal(client.camera.cameraData.statNames[2], "Poison Concentration");
    }
});

test("Flame Duration scales penetration from 2 HP and extends burns independently of Reload", () => {
    for (const reload of [0, 7]) for (let points = 0; points <= 7; points++) {
        const { tank, run, fired } = spawn(61);
        const camera = tank.cameraEntity;
        assert.equal(camera.cameraData.statNames[3], "Flame Duration");
        assert.equal(camera.cameraData.statLimits[3], 7);
        camera.setStat(1, reload);
        camera.setStat(2, 7);
        camera.setStat(3, points);
        run(PRIMARY);
        const flames = fired();
        assert.equal(flames.length, 2);
        for (const shot of flames) {
            assert.equal(shot.healthData.values.maxHealth, 2 + 1.5 * points);
            assert.equal(shot.healthData.values.health, 2 + 1.5 * points);
            assert.equal(shot.burnDuration, (0.5 + 0.75 * points) * 25);
            assert.equal(shot.damagePerTick, 7);
            assert.ok(Math.abs(shot.burnDamage - 5.6) < 1e-6);
        }
    }
});

test("both flame barrels reach 1.2x the original range and lose damage linearly with distance", () => {
    function fly(id, speed, index) {
        const { game, tank, run, fired } = spawn(id);
        tank.cameraEntity.setStat(4, speed);
        tank.cameraEntity.setStat(2, 7);
        run(PRIMARY);
        const shot = fired()[index], p = shot.positionData.values;
        const x = p.x, y = p.y, peak = shot.damagePerTick;
        const distances = [], damage = [];
        for (let i = 0; i <= 25; i++) {
            game.tick = shot.spawnTick + i;
            shot.applyPhysics();
            shot.tick(game.tick);
            assert.equal(!!shot.hash, i < 25);
            if (!shot.hash) break;
            // Normalize the small random launch-speed variation on each shot.
            distances.push(Math.hypot(p.x - x, p.y - y) / shot.baseSpeed);
            damage.push(shot.damagePerTick / peak);
        }
        return { distances, damage };
    }
    for (const speed of [0, 4, 7]) for (const index of [0, 1]) {
        const original = fly(-9, speed, index), live = fly(61, speed, index);
        const range = original.distances.at(-1) * 1.2;
        assert.ok(original.damage.every(d => d === 1));
        assert.ok(Math.abs(live.distances[2] - 1) < 1e-6);
        assert.ok(Math.abs(live.distances.at(-1) - range) < 1e-6);
        live.distances.forEach((distance, i) => {
            assert.ok(Math.abs(live.damage[i] - (1 - 0.75 * distance / range)) < 1e-6);
        });
        assert.ok(Math.abs(live.damage.at(-1) - 0.25) < 1e-6);
    }
});

test("a fully upgraded max-range flame hit deals 25% direct damage and still burns for 5.6", () => {
    const { game, victim, flames, hp } = flameFixture(7, 7);
    const shot = flames[0];
    for (let age = 0; age < 25; age++) {
        game.tick = shot.spawnTick + age;
        shot.applyPhysics();
        shot.tick(game.tick);
    }
    victim.positionData.x = shot.positionData.values.x + 1;
    victim.positionData.y = shot.positionData.values.y;
    const before = hp();
    game.entities.handleCollision(shot, victim);
    assert.ok(Math.abs(before - hp() - 1.75) < 1e-6);
    shot.destroy(false);
    const direct = hp();
    for (let age = 1; age <= 13; age++) {
        game.tick++;
        victim.applyPhysics();
    }
    assert.ok(Math.abs(direct - hp() - 5.6) < 1e-6);
});

test("both barrels burn at 20% of upgraded base damage for 0.5s plus 0.75s per Flame Duration point", () => {
    for (let points = 0; points <= 7; points++) {
        const durationPoints = 7 - points;
        const { tank, victim, flames, hit, hp, advance, embers } = flameFixture(points, durationPoints);
        const shot = flames[points % 2], base = 7 + points * 3;
        const health = hp(), original = victim.applyPhysics;
        tank.cameraEntity.setStat(2, 7 - points);
        tank.cameraEntity.setStat(3, 7 - durationPoints);
        // A flame with less HP than the target's body damage only survives part of the collision.
        const fraction = Math.min(1, shot.healthData.values.health / victim.damagePerTick);
        assert.equal(shot.damagePerTick, base * 0.25);
        hit(shot);
        assert.ok(Math.abs(health - hp() - base * 0.25 * fraction) < 1e-6);
        shot.destroy(false);
        const pulses = [];
        const duration = 0.5 + 0.75 * durationPoints;
        for (let age = 0; age <= 150; age++) {
            const before = hp();
            advance(age);
            assert.equal(embers().length, age < duration * 25 ? 4 : 0);
            if (hp() === before) continue;
            assert.ok(Math.abs(before - hp() - base * 0.2) < 1e-6);
            pulses.push(age);
        }
        const expected = Array.from({ length: Math.floor(duration / 0.5) }, (_, i) => Math.ceil((i + 1) * 12.5));
        assert.deepEqual(pulses, expected);
        assert.equal(victim.applyPhysics, original);
    }
});

test("repeated flame hits extend the burn without stacking or delaying its next pulse", () => {
    const { flames, victim, hit, embers, advance, hp } = flameFixture(7, 2);
    const original = victim.applyPhysics;
    hit();
    const pulses = [];
    for (let age = 0; age <= 104; age++) {
        const before = hp();
        advance(age, age === 20 ? flames[1] : null);
        if (age === 20) {
            assert.equal(before - hp(), 7, "second direct hit");
        } else if (hp() < before) {
            pulses.push(age);
            assert.ok(Math.abs(before - hp() - 5.6) < 1e-6);
        }
        assert.equal(embers().length, age < 70 ? 4 : 0);
    }
    assert.deepEqual(pulses, [13, 25, 38, 50, 63]);
    assert.equal(victim.applyPhysics, original);
});

test("different-sized burn squares use orange or the firing team color and stay at most 80% of the flame size", () => {
    for (const index of [0, 1]) for (const color of [undefined, 3, 4, 5, 6]) {
        const { flames, victim, hit, embers, advance } = flameFixture(7, 2, color);
        const shot = flames[index];
        hit(shot);
        advance(0);
        const squares = embers();
        assert.equal(squares.length, 4);
        for (const e of squares) {
            assert.equal(e.isPhysical, false);
            assert.ok(e.relationsData.values.parent === victim);
            assert.equal(e.physicsData.values.sides, 4);
            assert.equal(e.styleData.values.color, color ?? 21);
        }
        const sizes = squares.map(e => e.physicsData.values.size);
        assert.equal(new Set(sizes).size, 4);
        assert.equal(Math.max(...sizes), shot.physicsData.values.size * 0.8);
        const first = squares[0], pos = first.positionData.values;
        advance(5);
        const near = Math.hypot(pos.x, pos.y), alpha = first.styleData.values.opacity;
        advance(16);
        assert.ok(Math.hypot(pos.x, pos.y) > near);
        assert.ok(first.styleData.values.opacity < alpha);
        for (let i = 17; i <= 50; i++) advance(i);
        assert.ok(squares.every(e => !e.hash));
        assert.equal(embers().length, 0);
    }
});

test("allies and protected tanks cannot be ignited and burn particles never expose a cloak", () => {
    for (const ally of [true, false]) {
        const { tank, victim, hit, embers, hp, advance } = flameFixture();
        if (ally) victim.relationsData.team = tank.relationsData.values.team;
        else victim.setInvulnerability(true);
        const before = hp();
        hit();
        victim.setInvulnerability(false);
        for (let i = 0; i <= 75; i++) {
            advance(i);
            assert.equal(embers().length, 0);
        }
        assert.equal(hp(), before);
    }
    const { victim, hit, advance, embers } = flameFixture();
    victim.setTank(21);
    hit();
    advance(0);
    assert.ok(embers().length);
    victim.cloak.update(true);
    advance(1);
    assert.equal(embers().length, 0);
    victim.cloak.end();
    advance(2);
    assert.ok(embers().length);
});

test("a lethal burn credits the original shooter after the flame disappears", () => {
    const { tank, victim, flames, hit, advance, embers, hp } = flameFixture();
    const kills = [];
    tank.onKill = (enemy, weapon) => kills.push([enemy, weapon]);
    victim.healthData.health = 8;
    hit();
    assert.ok(hp() > 0);
    flames[0].destroy(false);
    for (let i = 0; i <= 13; i++) advance(i);
    assert.equal(hp(), 0);
    assert.equal(kills.length, 1);
    assert.ok(kills[0][0] === victim && kills[0][1] === flames[0]);
    assert.equal(embers().length, 0);
});

test("Stalker and Ranger use 1.6x projectile speed after upgrades", () => {
    for (const id of [21, 22]) {
        const { tank, run, fired } = spawn(id);
        tank.cameraEntity.setStat(4, 3);
        run(PRIMARY);
        assert.equal(fired()[0].baseAccel, (20 + 3 * 3) * 1.6);
    }
});

test("coalesced Predator inputs retain the click direction and rapid right/F re-presses", () => {
    const { game, tank } = spawn(28);
    const client = new mod.exports.Client({ send() {} }, game);
    client.camera = tank.cameraEntity;
    tank.inputs = client.inputs;
    const send = (flags, x, y) => client.onMessage(new mod.exports.Writer().u8(1).vu(flags).vf(x).vf(y).write(true), true);
    const step = () => { client.tick(++game.tick); tank.tick(game.tick); };
    const camera = client.camera.cameraData.values;
    const controls = tank.barrels[0].predator;
    step(); // Leave the initial spectator camera before the first click.
    send(0, 100, 0);
    send(RIGHT | F, 0, 100);
    step();
    assert.ok(camera.cameraY > 1400, JSON.stringify([camera.cameraY, tank.inputs.flags, tank.inputs.mouse.x, tank.inputs.mouse.y, tank.inputs.actionPress]));
    assert.equal(controls.selected, controls.stack);
    step();
    assert.ok(camera.flags & 1);
    send(0, 0, 100);
    send(RIGHT | F, 0, 100);
    step();
    assert.equal(camera.flags & 1, 0);
    assert.equal(controls.selected, controls.burst);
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
    assert.deepEqual(fired().map(b => b.spawnTick), [1, 9, 17, 41, 41, 41]);
    assert.deepEqual(fired().map(b => b.baseAccel), [32, 32, 32, 28, 28, 28]);
    const stack = fired().slice(3);
    for (const b of stack) {
        assert.equal(b.positionData.values.x, stack[0].positionData.values.x);
        assert.equal(b.positionData.values.y, stack[0].positionData.values.y);
        assert.equal(b.movementAngle, stack[0].movementAngle);
        assert.equal(b.baseSpeed, 58);
    }
    run(PRIMARY | F, 45);
    assert.equal(fired().length, 7);
    assert.equal(fired()[6].spawnTick, 86, "switching back cannot shorten the stack's reload");
    assert.equal(fired()[6].baseAccel, 32);
});

test("Predator bursts reload 15% faster at every Reload level and retain staggered shots", () => {
    for (let level = 0; level <= 7; level++) {
        const { tank, run, fired } = spawn(28);
        tank.cameraEntity.setStat(1, level);
        const interval = 45 * 0.914 ** level / 1.15;
        run(PRIMARY, Math.ceil(interval) + 1);
        for (const barrel of tank.barrels) {
            assert.ok(Math.abs(barrel.shootCycle.reloadTime - interval) < 1e-9);
        }
        assert.deepEqual(fired().map(b => b.spawnTick),
            [1, 1 + Math.ceil(interval * 0.2), 1 + Math.ceil(interval * 0.4), 1 + Math.ceil(interval)]);
    }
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
    const remaining = Math.ceil((45 / 1.15 - 20) * 0.914 ** 7);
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

test("Annihilator gains 30% penetration and damage while Hybrid gains 10% main gun speed", () => {
    for (let points = 0; points <= 7; points++) {
        for (const id of [49, 25]) {
            const { tank, run, fired } = spawn(id);
            for (const stat of [2, 3, 4]) tank.cameraEntity.setStat(stat, points);
            run(PRIMARY);
            const shot = fired().find(p => p.barrelEntity.definition.bullet.type === "bullet");
            assert.equal(shot.healthData.values.maxHealth, (2 + 1.5 * points) * (id === 49 ? 2.6 : 2));
            assert.equal(shot.damagePerTick, (7 + 3 * points) * (id === 49 ? 3.9 : 3));
            assert.equal(shot.baseAccel, (20 + 3 * points) * (id === 49 ? 0.7 : 0.77));
        }
    }
});

test("Necromancer shares 22 square slots across both barrels and gains three per Reload point", () => {
    const { game, tank, run, fired } = spawn(17);
    const claim = (killer = tank) => killer.onKill(new Square(game, false), killer);
    run(PRIMARY, 100);
    assert.equal(fired().length, 0);
    for (let reload = 0; reload <= 7; reload++) {
        tank.cameraEntity.setStat(1, reload);
        const limit = 22 + 3 * reload;
        for (let i = fired().length; i < limit; i++) claim();
        assert.equal(fired().length, limit);
        claim(fired()[0]);
        assert.equal(fired().length, limit);
        fired()[0].destroy(false);
        assert.equal(fired().length, limit - 1);
        claim(fired()[0]);
        assert.equal(fired().length, limit);
    }
});

test("Necromancer converts squares at 0.77x drone speed at every Drone Speed level", () => {
    const { game, tank, run, fired } = spawn(17);
    assert.deepEqual(tank.barrels.map(b => b.definition.bullet.speed), [0.77, 0.77]);
    for (let speed = 0; speed <= 7; speed++) {
        tank.cameraEntity.setStat(4, speed);
        run(0);
        tank.onKill(new Square(game, false), tank);
        assert.equal(fired().at(-1).baseAccel, (20 + 3 * speed) * 0.77);
    }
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
        assert.equal(hybrid[0].ai.viewRange, 1485);
        assert.equal(overlord.ai.viewRange, 990);
        assert.ok(overtrapper.every(d => d.ai.viewRange === 990));
        for (const drone of [...hybrid, ...overtrapper]) {
            assert.equal(drone.baseAccel, overlord.baseAccel);
            assert.equal(drone.ai.movementSpeed, overlord.ai.movementSpeed);
            assert.equal(drone.ai.aimSpeed, overlord.ai.aimSpeed);
        }
    }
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

function plagueFixture(level = 0) {
    const { game, tank, run, fired } = spawn(72);
    for (const stat of [1, 2, 3, 4]) tank.cameraEntity.setStat(stat, level);
    run(0);
    const carriers = fired();
    assert.equal(carriers.length, 3);
    const children = carrier => fired().filter(d => d.launcher?.tank === carrier);
    function advance(flags, count = 1) {
        for (let i = 0; i < count; i++) {
            run(flags);
            for (const d of fired()) {
                d.applyPhysics();
                d.tick(game.tick);
            }
        }
    }
    return { game, tank, carriers, children, advance, fired };
}

test("a coalesced right click only anchors carriers already in flight", () => {
    const { game, tank, run, fired } = spawn(72);
    tank.inputs.actionPress = RIGHT;
    run(RIGHT);
    const carriers = fired();
    assert.equal(carriers.length, 3);
    for (const carrier of carriers) {
        carrier.applyPhysics();
        carrier.tick(game.tick);
        assert.equal(carrier.deployed, false);
    }
    run(RIGHT);
    for (const carrier of carriers) {
        carrier.applyPhysics();
        assert.equal(carrier.deployed, true);
    }
});

test("Plaguebringer halves carrier production and quarters poison launch rate at every Reload level", () => {
    for (let level = 0; level <= 7; level++) {
        const { tank, carriers, children, advance, fired } = plagueFixture(level);
        const interval = 15 * 0.914 ** level;
        for (const gun of tank.barrels) assert.equal(gun.shootCycle.reloadTime, 18 * interval);
        advance(PRIMARY | RIGHT, Math.ceil(interval));
        for (const carrier of carriers) {
            assert.equal(children(carrier).length, 4);
            for (const gun of carrier.launchers) {
                assert.equal(gun.shootCycle.reloadTime, interval);
                assert.ok(Math.abs(gun.physicsData.values.size / carrier.scaleFactor - 76.5) < 1e-6);
                assert.ok(Math.abs(gun.physicsData.values.width / carrier.scaleFactor - 45.36) < 1e-6);
            }
            for (const d of children(carrier)) {
                assert.ok(Math.abs(d.physicsData.values.size / carrier.scaleFactor - 25.2) < 1e-6);
            }
        }
        advance(PRIMARY);
        for (const carrier of carriers) assert.equal(children(carrier).length, 8);
        const next = Math.ceil(18 * interval);
        advance(0, next - Math.ceil(interval) - 2);
        assert.equal(fired().filter(d => !d.launcher).length, 3);
        advance(0);
        assert.equal(fired().filter(d => !d.launcher).length, 6);
    }
});

test("Plaguebringer only launches from anchored carriers while firing, with four shots per side", () => {
    for (const level of [0, 7]) {
        const { tank, carriers, children, advance, fired } = plagueFixture(level);
        tank.inputs.mouse.set({ x: 500, y: 0 });
        advance(PRIMARY, 8);
        assert.equal(fired().length, 3, "mobile carriers do not fire");
        const positions = carriers.map(d => ({ ...d.positionData.values }));
        advance(RIGHT, 2);
        advance(0, 5);
        assert.equal(fired().length, 3, "anchoring alone does not fire");
        for (const d of carriers) d.addVelocity(0, 120);
        advance(PRIMARY);
        for (const d of carriers) {
            assert.equal(d.physicsData.values.sides, 4);
            assert.deepEqual(d.launchers.map(b => b.definition.angle), [0, Math.PI / 2, Math.PI, 3 * Math.PI / 2]);
            assert.equal(children(d).length, 4);
            for (const child of children(d)) child.destroy(false);
        }
        advance(0, 10);
        assert.equal(fired().length, 3, "paused with three rounds still in each barrel");
        advance(PRIMARY | RIGHT, 46);
        for (const [i, d] of carriers.entries()) {
            const { x, y, angle } = positions[i];
            assert.equal(d.positionData.values.x, x);
            assert.equal(d.positionData.values.y, y);
            assert.equal(d.positionData.values.angle, angle);
            assert.equal(d.velocity.magnitude, 0);
            assert.equal(children(d).length, 12);
            for (const gun of d.launchers) {
                assert.equal(gun.launched, 4);
                assert.equal(children(d).filter(child => child.launcher === gun).length, 3);
            }
        }
    }
});

test("Plaguebringer spends each carrier independently, releases its slot once and ignores held right on replacements", () => {
    const { game, carriers: [first, second], children, advance, fired } = plagueFixture();
    advance(PRIMARY | RIGHT, 46);
    const brood = children(first);
    assert.equal(brood.length, 16);
    for (const d of brood.slice(1)) d.destroy();
    advance(PRIMARY | RIGHT, 8);
    assert.equal(children(first).length, 1);
    assert.ok(!first.deletionAnimation);
    brood[0].destroy();
    assert.ok(first.deletionAnimation);
    advance(RIGHT, 8);
    assert.ok(!first.hash && first.launchers.every(gun => !gun.hash && !gun.droneCount));
    assert.ok(second.hash && !second.deletionAnimation);
    assert.equal(children(second).length, 16);
    assert.equal(first.barrelEntity.droneCount, 0);
    advance(RIGHT, 271 - game.tick);
    const replacement = fired().find(d => !d.launcher && d.barrelEntity === first.barrelEntity);
    assert.ok(replacement && !replacement.deployed);
    advance(0);
    advance(RIGHT);
    assert.ok(replacement.deployed);
    assert.equal(children(replacement).length, 0);
});

test("poison drones use left-click and autonomous aiming without right-click repulsion or a timeout", () => {
    const { game, tank, carriers: [carrier], children, advance, fired } = plagueFixture(7);
    advance(RIGHT | PRIMARY);
    const [d] = children(carrier);
    assert.equal(d.lifeLength, Infinity);
    assert.equal(d.baseAccel, 41 * 0.8);
    assert.equal(d.ai.aimSpeed, d.baseAccel);
    assert.equal(d.physicsData.values.sides, 3);
    assert.equal(d.styleData.values.color, 7);
    assert.equal(d.healthData.values.maxHealth, 25);
    assert.equal(d.damagePerTick, 28 * 0.01);
    const aim = flags => {
        tank.inputs.flags = flags;
        const { x, y } = d.positionData.values;
        tank.inputs.mouse.set({ x: x + 120, y });
        d.ai.state = 1;
        d.ai.inputs.mouse.set({ x, y: y + 120 });
        d.tick(++game.tick);
        return d.positionData.values.angle;
    };
    assert.equal(aim(PRIMARY), 0);
    assert.equal(aim(PRIMARY | RIGHT), 0);
    assert.equal(aim(RIGHT), Math.PI / 2);
    assert.equal(aim(0), Math.PI / 2);
    carrier.destroy(false);
    game.tick += 3000;
    advance(0);
    assert.ok(d.hash && !d.deletionAnimation, "survives its carrier");
    tank.setTank(0);
    advance(0, 8);
    assert.equal(fired().length, 0);
});

test("poison drones have 1 outgoing push and take full knockback while carriers keep 4 push", () => {
    const { game, carriers: [carrier], children, advance } = plagueFixture(7);
    advance(RIGHT | PRIMARY);
    const [drone] = children(carrier);
    const { tank: target } = spawn(0, game);
    assert.equal(carrier.physicsData.values.pushFactor, 4);
    assert.equal(drone.physicsData.values.pushFactor, 1);
    assert.equal(drone.physicsData.values.absorbtionFactor, 1);
    target.positionData.x = drone.positionData.values.x + 10;
    drone.velocity.set({ x: 0, y: 0 });
    target.receiveKnockback(drone);
    drone.receiveKnockback(target);
    assert.ok(Math.abs(target.velocity.magnitude - 1) < 1e-6);
    assert.ok(Math.abs(drone.velocity.magnitude - target.physicsData.values.pushFactor) < 1e-6);
});

test("Plaguebringer poison drones deal double poison damage and credit their player", () => {
    const { game, tank, carriers: [carrier], children, advance } = plagueFixture();
    const { tank: victim } = spawn(0, game);
    victim.setInvulnerability(true);
    victim.setInvulnerability(false);
    victim.regenPerTick = 0;
    advance(RIGHT | PRIMARY);
    const [d] = children(carrier);
    const kills = [];
    tank.onKill = (enemy, weapon) => kills.push([enemy, weapon]);
    const hp = () => victim.healthData.values.health;
    const before = hp();
    d.positionData.x = victim.positionData.values.x + 1;
    d.positionData.y = victim.positionData.values.y;
    game.entities.handleCollision(d, victim);
    assert.ok(hp() < before);
    assert.ok(victim.children.some(e => e.styleData.values.color === 20));
    d.destroy(false);
    const direct = hp(), poison = 0.0015 * 60 / 25;
    game.tick++;
    victim.applyPhysics();
    assert.ok(Math.abs(direct - hp() - poison) < 1e-6);
    victim.healthData.health = poison;
    game.tick++;
    victim.applyPhysics();
    assert.equal(hp(), 0);
    assert.equal(kills.length, 1);
    assert.ok(kills[0][0] === victim && kills[0][1] === d);
});

function cellFixture() {
    const { game, tank, run, fired } = spawn(64);
    function step(flags, actionPress = 0) {
        tank.inputs.actionPress = actionPress;
        run(flags);
        for (const d of fired()) {
            d.applyPhysics();
            d.tick(game.tick);
        }
    }
    return { game, tank, run, fired, step };
}

test("Cell launches on left click, divides once per right press and shows health at every generation", () => {
    const { game, tank, step, fired } = cellFixture();
    const check = generation => {
        assert.equal(fired().length, 2 ** generation);
        assert.equal(tank.barrels[0].droneCount, 1);
        for (const d of fired()) {
            assert.equal(d.generation, generation);
            assert.equal(d.healthData.values.flags, 2);
            assert.equal(d.healthData.values.maxHealth, tank.healthData.values.maxHealth * 0.3 * 0.75 ** generation);
            assert.equal(d.healthData.values.health, d.healthData.values.maxHealth * (generation === 0 ? 0.3 : 1));
        }
    };
    step(RIGHT);
    assert.equal(fired().length, 0);
    step(PRIMARY);
    check(0);
    step(RIGHT, RIGHT);
    for (const d of fired()) d.tick(game.tick); // New entities can tick in the same engine pass.
    check(1);
    step(RIGHT);
    check(1);
    step(RIGHT, RIGHT); // Release and re-press coalesced in a single tick.
    check(2);
    step(0);
    step(RIGHT);
    check(2);
});

test("Cell maintains normal cursor speed from the first step of manual and on-death divisions", () => {
    for (const death of [false, true]) {
        const { game, tank, advance } = skillPlayer(64);
        const cells = () => game.entities.inner.filter(e => e instanceof Bullet && e.tank === tank);
        tank.inputs.mouse.set({ x: 3000, y: 4000 });
        advance(PRIMARY, 12);
        if (death) cells()[0].healthData.health = 0;
        advance(death ? PRIMARY : PRIMARY | RIGHT);
        const pair = cells();
        assert.equal(pair.length, 2);
        const { x, y } = pair[0].positionData.values;
        const angle = Math.atan2(4000 - y, 3000 - x), c = Math.cos(angle), s = Math.sin(angle);
        for (const cell of pair) {
            assert.equal(cell.positionData.values.x, x);
            assert.equal(cell.positionData.values.y, y);
            assert.equal(cell.velocity.magnitude, 0);
        }
        const gaps = [0];
        for (let i = 1; i <= 5; ++i) {
            advance(PRIMARY);
            const offsets = pair.map(cell => {
                const dx = cell.positionData.values.x - x, dy = cell.positionData.values.y - y;
                // Bounds both the old two-tick pause and an unwanted launch boost.
                assert.ok(Math.abs(dx * c + dy * s - i * cell.baseAccel) < 1e-6);
                return dy * c - dx * s;
            });
            assert.ok(Math.abs(offsets[0] + offsets[1]) < 0.01);
            gaps.push(Math.abs(offsets[0]));
            assert.ok(gaps[i] > gaps[i - 1]);
        }
        assert.ok(gaps[1] < gaps[3] - gaps[2] && gaps[5] - gaps[4] < gaps[3] - gaps[2]);
        assert.ok(Math.abs(gaps[5] - pair[0].physicsData.values.size * 2.2 * 0.9) < 1);
        assert.ok(pair.every(e => !e.spread && !(e.physicsData.values.flags & 8)));
        advance(PRIMARY);
        for (const cell of pair) {
            const pos = cell.positionData.values;
            assert.ok(Math.abs((pos.x - x) * c + (pos.y - y) * s - 6 * cell.baseAccel) < 0.1);
        }
        assert.ok(pair.every(e => Math.abs(e.velocity.y * c - e.velocity.x * s) < 1));
    }
});

test("Cell follows turns during division, stops at a nearby cursor and keeps external knockback", () => {
    const { game, tank, advance } = skillPlayer(64);
    tank.inputs.mouse.set({ x: 3000, y: 0 });
    advance(PRIMARY, 12);
    advance(PRIMARY | RIGHT);
    const pair = game.entities.inner.filter(e => e instanceof Bullet && e.tank === tank);
    const center = axis => (pair[0].positionData.values[axis] + pair[1].positionData.values[axis]) / 2;
    const x = center("x"), y = center("y"), speed = pair[0].baseAccel;
    for (const [targetX, targetY, expectedX, expectedY] of [
        [0, 800, 0, speed],
        [0, -800, 0, 0],
        [-3, 4, -3, 4],
        [-3, 4, -3, 4],
    ]) {
        tank.inputs.mouse.set({ x: x + targetX, y: y + targetY });
        advance(PRIMARY);
        assert.ok(Math.abs(center("x") - x - expectedX) < 1e-6);
        assert.ok(Math.abs(center("y") - y - expectedY) < 1e-6);
    }
    pair[0].addVelocity(0, 6);
    advance(PRIMARY);
    // A six-unit hit on just one half shifts their midpoint by three.
    assert.ok(Math.abs(center("x") - x) < 1e-6);
    assert.ok(Math.abs(center("y") - y - 4) < 1e-6);
    assert.ok(pair[0].velocity.x > 5 && Math.abs(pair[1].velocity.x) < 0.1);
});

test("a quick second Cell division preserves the first separation and responds to steering", () => {
    const { game, tank, advance } = skillPlayer(64);
    tank.inputs.mouse.set({ x: 4000, y: 0 });
    advance(PRIMARY, 12);
    advance(PRIMARY | RIGHT);
    advance(PRIMARY);
    advance(PRIMARY | RIGHT);
    const cells = game.entities.inner.filter(e => e instanceof Bullet && e.tank === tank);
    assert.equal(cells.length, 4);
    const starts = cells.map(e => e.positionData.values.x);
    tank.inputs.mouse.x = -4000;
    advance(PRIMARY);
    assert.ok(cells.every((e, i) => e.positionData.values.x < starts[i] - 0.9 * e.baseAccel));
    advance(PRIMARY, 4);
    cells.sort((a, b) => a.positionData.values.y - b.positionData.values.y);
    assert.ok(cells.every(e => e.velocity.x < 0 && !e.spread));
    for (let i = 1; i < cells.length; i++) {
        const gap = cells[i].positionData.values.y - cells[i - 1].positionData.values.y;
        assert.ok(gap > cells[i].physicsData.values.size * 2);
    }
});

test("Cell sends each pair with its own parent pose on the same tick, even on a rapid second split", () => {
    const { tank, state, advance } = skillPlayer(64);
    const cells = () => state.entityList.filter(e => e.ownerKey === state.camera.playerKey && e.sides === 1);
    tank.inputs.mouse.x = 1200;
    advance(PRIMARY, 12);
    assert.equal(cells().length, 1);
    assert.equal(cells()[0].division, null);
    for (const count of [2, 4]) {
        const sizes = cells().map(e => e.size);
        advance(RIGHT);
        assert.equal(cells().length, count);
        const origins = new Set(cells().map(e => e.division));
        assert.equal(origins.size, count / 2);
        for (const origin of origins) {
            assert.ok(origin && sizes.includes(origin.size));
            assert.equal(cells().filter(e => e.division === origin).length, 2);
        }
        advance();
        assert.equal(state.cellOrigins.size, 0);
        assert.ok(cells().every(e => origins.has(e.division) && !(e.styleFlags >>> 12)));
    }
});

test("Cell steers every generation with left click and returns to AI without repelling", () => {
    const { tank, step, fired } = cellFixture();
    step(PRIMARY);
    for (let generation = 0; generation <= 2; generation++) {
        if (generation) step(RIGHT);
        for (const d of fired()) {
            d.ai.state = 1;
            d.ai.inputs.mouse.set({ x: 0, y: 600 });
        }
        tank.inputs.mouse.set({ x: 600, y: 0 });
        for (const flags of [generation ? PRIMARY | RIGHT : PRIMARY, 0]) {
            step(flags);
            for (const d of fired()) {
                const { x, y, angle } = d.positionData.values;
                const aim = flags & PRIMARY ? tank.inputs.mouse : d.ai.inputs.mouse;
                assert.equal(angle, Math.atan2(aim.y - y, aim.x - x));
            }
        }
    }
});

test("Cell still splits on death, shares one slot and clears on tank change", () => {
    const { tank, step, fired, run } = cellFixture();
    step(PRIMARY);
    fired()[0].healthData.health = 0;
    step(0);
    assert.equal(fired().length, 2);
    assert.ok(fired().every(d => d.healthData.values.health === d.healthData.values.maxHealth));
    fired()[0].healthData.health = 0;
    step(RIGHT);
    assert.equal(fired().length, 4);
    assert.ok(fired().every(d => d.generation === 2));
    assert.ok(fired().every(d => d.healthData.values.health === d.healthData.values.maxHealth));
    run(PRIMARY, 460);
    assert.equal(fired().length, 4);
    for (const d of fired()) d.healthData.health = 0;
    for (let i = 0; i < 8; i++) step(0);
    assert.equal(fired().length, 0);
    assert.equal(tank.barrels[0].droneCount, 0);
    step(PRIMARY);
    assert.equal(fired().length, 1);
    assert.equal(fired()[0].healthData.values.health, fired()[0].healthData.values.maxHealth * 0.3);
    tank.setTank(0);
    for (let i = 0; i < 8; i++) step(RIGHT);
    assert.equal(fired().length, 0);
});

function targetingFixture(id, flags = 0) {
    const { game, tank, run, fired } = spawn(id);
    run(flags);
    const weapon = fired().find(e => e.ai) ?? tank.children.find(e => e.ai);
    const ai = weapon.ai;
    const place = (e, x, y = 0) => Object.assign(e.positionData.values, { x, y });
    if (weapon.tank) place(weapon, 0);
    const player = (x, type = 0) => {
        const other = spawn(type, game);
        place(other.tank, x);
        return other.tank;
    };
    function scan(ticks = 2, scanner = ai) {
        for (let i = 0; i < ticks; i++) {
            game.entities.preTick(++game.tick);
            scanner.tick(game.tick);
            game.entities.postTick(game.tick);
        }
        return scanner.target;
    }
    return { game, tank, weapon, ai, place, player, scan };
}

test("only Auto 3 and Auto 5 get longer and faster ring turrets", () => {
    for (const [id, count] of [[40, 5], [41, 3], [39, 1], [44, 1]]) {
        const { tank, run } = spawn(id);
        run(0, 2);
        const mounts = tank.children.filter(e => e.ai);
        assert.equal(mounts.length, count);
        for (const { turret, ai } of mounts) {
            assert.equal(turret.definition.size, count > 1 ? 60.5 : 55);
            assert.equal(turret.bulletAccel, count > 1 ? 25 : 24);
            assert.equal(turret.definition.bullet.absorbtionFactor, 1);
            assert.equal(ai.viewRange, count > 1 ? 960 / tank.cameraEntity.cameraData.values.FOV : 1870);
        }
    }
});

test("Auto 5 and Auto 3 scan a square as wide as the horizontal view and follow FOV changes", () => {
    for (const id of [40, 41]) {
        const { tank, ai, scan, player, place } = targetingFixture(id);
        const camera = tank.cameraEntity.cameraData.values;
        const half = 960 / camera.FOV;
        const enemy = player(half - 1);
        for (const sign of [-1, 1]) {
            place(enemy, half - 1, sign * (half - 1));
            assert.ok(scan() === enemy, tanks[id].name);
            place(enemy, half - 1, sign * (half + 1));
            assert.ok(scan(1) === null && scan() === null);
        }
        place(enemy, half + 1);
        assert.ok(scan() === null);
        camera.FOV *= 0.9;
        assert.equal(ai.viewRange, 960 / camera.FOV);
        assert.ok(scan() === enemy);
    }
});

test("turret fire intercepts crossing, approaching and receding players using actual bullet motion", t => {
    t.mock.method(Math, "random", () => 0.5);
    for (const [id, distance, vx, vy] of [[39, 900, 0, 9], [39, 1200, 5, -10], [39, 1750, -5, 12],
        [40, 1000, 0, 9], [41, 1000, 0, 9], [44, 1500, 0, -12], [50, 1000, 0, 9]]) {
        const { game, weapon, player, scan } = targetingFixture(id);
        const enemy = player(distance);
        Object.assign(enemy.velocity, { x: vx, y: vy });
        assert.ok(scan() === enemy);
        weapon.tick(++game.tick);
        weapon.turret.shoot();
        const shot = game.entities.inner.find(e => e instanceof Bullet && e.tank === weapon);
        let closest = Infinity;
        for (let age = 1; age <= 75; age++) {
            shot.applyPhysics();
            shot.tick(++game.tick);
            const { x, y } = shot.positionData.values;
            closest = Math.min(closest, Math.hypot(x - distance - vx * (age + 1), y - vy * (age + 1)));
        }
        assert.ok(closest < 30, `${tanks[id].name} missed by ${closest}`);
    }
});

test("other turrets and drones keep their circular range limits independently of FOV", () => {
    for (const [id, radius] of [[39, 1870], [44, 1870], [50, 1870], [12, 990], [25, 1485], [52, 990], [72, 990], [48, 2200]]) {
        const { tank, ai, scan, player, place } = targetingFixture(id, id === 48 ? PRIMARY : 0);
        tank.cameraEntity.cameraData.values.FOV *= 0.8;
        assert.equal(ai.viewRange, radius, tanks[id].name);
        const enemy = player(radius - 1);
        assert.ok(scan() === enemy, tanks[id].name);
        assert.ok(scan() === enemy);
        place(enemy, radius + 1);
        assert.ok(scan() === null);
        place(enemy, radius * 0.8, radius * 0.8);
        assert.ok(scan() === null);
        assert.equal(ai.viewRange, radius);
    }
    for (const [id, flags] of [[63, F], [64, PRIMARY]]) {
        const { tank, run, fired } = spawn(id);
        run(flags);
        const special = fired().find(d => d.rocket || d.generation === 0);
        assert.ok(Math.abs(special.ai.viewRange - 1375 * tank.scaleFactor) < 1e-6);
    }
});

test("N clears pending shots and pursuit before the next scan, then restores normal targeting", () => {
    for (const id of [39, 41, 50, 12, 25, 52, 72, 64]) {
        const { game, tank, weapon, ai, scan, player, place } = targetingFixture(id, id === 64 ? PRIMARY : 0);
        const enemy = player(350);
        assert.ok(scan() === enemy, tanks[id].name);
        tank.inputs.flags = NO_AUTO_TARGET;
        if (weapon.tank) weapon.tick(++game.tick);
        else tank.tick(++game.tick);
        assert.ok(ai.target === null && !ai.inputs.attemptingShot(), tanks[id].name);
        assert.equal(ai.inputs.movement.magnitude, 0);
        assert.ok(!game.entities.inner.some(e => e instanceof Bullet && e.tank === weapon));
        place(new Triangle(game, false), 100);
        assert.ok(scan(4) === null);
        tank.inputs.flags = 0;
        assert.ok(scan() === enemy);
    }
});

test("N is per player and leaves manual turret aim, drone control and repulsion available", () => {
    const { game, tank, weapon, ai, scan, player } = targetingFixture(41);
    const other = player(300, 12);
    other.tick(++game.tick);
    const drone = game.entities.inner.find(e => e?.tank === other && e.ai);
    tank.inputs.flags = NO_AUTO_TARGET | PRIMARY;
    tank.inputs.mouse.set({ x: 400, y: 80 });
    assert.ok(scan() === null);
    tank.tick(game.tick);
    assert.ok(ai.inputs.attemptingShot() && weapon.positionData.values.angle > 0);
    assert.ok(scan(2, drone.ai) === tank);
    const { x, y } = drone.positionData.values;
    other.inputs.mouse.set({ x: x + 120, y });
    for (const [flags, angle] of [[PRIMARY, 0], [RIGHT, Math.PI]]) {
        other.inputs.flags = NO_AUTO_TARGET | flags;
        drone.tick(++game.tick);
        assert.ok(drone.ai.target === null);
        assert.equal(drone.positionData.values.angle, angle);
    }
});

test("N keeps Plaguebringer deployment and production active but prevents new poison drones from locking on", () => {
    const { game, tank, weapon, player, scan } = targetingFixture(72);
    const enemy = player(350);
    tank.inputs.flags = NO_AUTO_TARGET | RIGHT | PRIMARY;
    weapon.tick(++game.tick);
    const children = game.entities.inner.filter(e => e?.launcher?.tank === weapon);
    assert.equal(children.length, 4);
    const { ai } = children[0];
    assert.equal(ai.viewRange, 990);
    tank.inputs.flags = NO_AUTO_TARGET;
    assert.ok(scan(2, ai) === null);
    weapon.destroy(false);
    tank.inputs.flags = 0;
    assert.ok(scan(2, ai) === enemy);
    tank.inputs.flags = NO_AUTO_TARGET;
    assert.ok(scan(1, ai) === null);
});

test("coalesced input packets use the latest N state while retaining quick F taps", () => {
    const { game, tank } = spawn(12);
    const client = new mod.exports.Client({ send() {} }, game);
    client.camera = tank.cameraEntity;
    tank.inputs = client.inputs;
    const send = flags => client.onMessage(new mod.exports.Writer().u8(1).vu(flags).vf(0).vf(0).write(true), true);
    for (const [first, last] of [[0, NO_AUTO_TARGET], [NO_AUTO_TARGET, 0]]) {
        send(first);
        send(F);
        send(last);
        client.tick(++game.tick);
        assert.equal(tank.inputs.flags, last | F);
        send(first);
        client.tick(++game.tick);
        assert.equal(tank.inputs.flags, first);
    }
});

for (const id of [39, 50, 12, 25, 52]) {
    test(`${tanks[id].name} switches from a shape to a visible enemy and drops invalid locks`, () => {
        const { game, tank, ai, place, player, scan } = targetingFixture(id);
        const shape = new Triangle(game, false);
        place(shape, 100);
        const ally = player(150);
        ally.relationsData.team = tank.relationsData.values.team;
        const far = player(ai.viewRange + 10);
        assert.ok(scan() === shape);
        const enemy = player(550);
        const closer = player(400);
        assert.ok(scan() === closer, "nearest enemy takes priority over a closer shape");
        place(enemy, 200);
        assert.ok(scan() === closer, "keep the lock while it is valid");
        closer.healthData.health = 0;
        assert.ok(scan() === enemy, "retarget on death");
        place(enemy, ai.viewRange + 1);
        assert.ok(scan() === shape, "drop out-of-range players");
        place(far, 500);
        assert.ok(scan() === far);
        far.relationsData.team = tank.relationsData.values.team;
        assert.ok(scan() === shape, "drop a player who changes teams");
    });
}

test("drones and turrets drop all three cloaks immediately, through fading and partial visibility", () => {
    for (const id of [12, 41]) for (const type of [21, 26, 38]) {
        const { game, player, scan, ai } = targetingFixture(id);
        const enemy = player(350, type);
        assert.ok(scan() === enemy);
        assert.ok(ai.inputs.attemptingShot());
        enemy.inputs.flags = type === 26 ? F : RIGHT;
        enemy.tick(++game.tick);
        assert.equal(enemy.styleData.values.opacity, 1);
        assert.ok(ai.target === null && !ai.inputs.attemptingShot(), "clear before any AI tick");
        assert.ok(scan() === null, "no lock during the fade");
        enemy.inputs.flags = 0;
        for (let i = 0; i < 51; i++) enemy.tick(++game.tick);
        assert.equal(enemy.styleData.values.opacity, 0);
        assert.ok(scan() === null, "even a nearby Landmine stays untargetable");
        enemy.cloak.end();
        assert.ok(scan() === enemy, "reacquire after reveal");
    }
});

test("Auto Smasher uses one rotating twin mount during idle, target switches and staggered fire", () => {
    const { game, tank, weapon, player, scan, ai } = targetingFixture(50);
    const barrels = tank.children.filter(e => e.barrelData);
    assert.equal(tank.children.filter(e => e.ai).length, 1);
    assert.equal(barrels.length, 2);
    assert.ok(barrels.every(e => e.tank === weapon && e.relationsData.values.parent === weapon));
    assert.deepEqual(barrels.map(b => b.definition.offset), [-12, 12]);
    const turn = () => {
        scan(1);
        tank.tick(game.tick);
        assert.ok(barrels.every(b => b.positionData.values.angle === 0));
        assert.equal(barrels[0].positionData.values.y, -barrels[1].positionData.values.y);
    };
    turn();
    const first = player(350), second = player(-500);
    turn();
    turn();
    assert.ok(ai.target === first);
    // Let both barrels fire before switching, regardless of the AI's scan phase.
    turn();
    turn();
    first.healthData.health = 0;
    turn();
    turn();
    assert.ok(ai.target === second);
    assert.ok(Math.abs(Math.abs(weapon.positionData.values.angle) - Math.PI) < 1e-6);
    for (let i = 0; i < 16; i++) turn();
    const bullets = game.entities.inner.filter(e => e instanceof Bullet && e.tank === weapon);
    assert.deepEqual(bullets.map(b => b.barrelEntity.definition.offset), [-12, 12, -12, 12, -12, 12]);
    assert.equal(bullets[1].spawnTick - bullets[0].spawnTick, 2);
});

test("Auto 3 drops a player outside its turret arc and selects a reachable target", () => {
    const { player, place, scan, ai } = targetingFixture(41);
    const enemy = player(350);
    assert.ok(scan() === enemy);
    place(enemy, -350);
    assert.equal(ai.targetFilter(enemy.positionData.values), false);
    const other = player(550);
    assert.ok(scan() === other);
});

test("drone aim leads crossing players, compensates lateral drift and yields to manual controls", () => {
    const { game, tank, weapon, player, scan, ai } = targetingFixture(12);
    const enemy = player(300);
    enemy.velocity.y = 8;
    assert.ok(scan() === enemy);
    const lead = ai.inputs.mouse.y;
    assert.ok(lead > 0 && lead <= 8 * 20);
    weapon.velocity.y = 8;
    scan(1);
    assert.ok(ai.inputs.mouse.y < lead);
    enemy.velocity.y = -8;
    scan(1);
    assert.ok(ai.inputs.mouse.y < 0);
    tank.inputs.mouse.set({ x: 100, y: 0 });
    tank.inputs.flags = PRIMARY;
    weapon.tick(++game.tick);
    assert.equal(weapon.positionData.values.angle, 0);
    tank.inputs.flags = RIGHT;
    weapon.tick(++game.tick);
    assert.equal(weapon.positionData.values.angle, Math.PI);
});

test("an unupgraded Overlord drone intercepts a crossing tank before it leaves range", () => {
    const { game, weapon, player, place, scan } = targetingFixture(12);
    const enemy = player(365);
    place(enemy, 365, -200);
    enemy.velocity.y = 11;
    const contact = weapon.physicsData.values.size + enemy.physicsData.values.size;
    for (let tick = 0; tick < 60; tick++) {
        scan(1);
        weapon.applyPhysics();
        weapon.tick(game.tick);
        enemy.positionData.y += enemy.velocity.y;
        const drone = weapon.positionData.values, body = enemy.positionData.values;
        if (Math.hypot(drone.x - body.x, drone.y - body.y) < contact) return;
    }
    assert.fail("drone missed the crossing tank");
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

// Simulate the full tick order, including collisions and each camera's wire packets.
function skillPlayer(id, room, x = 0) {
    const { game, tank } = spawn(id, room);
    const state = new mod.exports.WorldState();
    class Capture extends mod.exports.Writer {
        send() { mod.exports.decodePacket(this.write(true), state, game.tick * 40); }
    }
    tank.cameraEntity.client.write = () => new Capture();
    tank.positionData.x = x;
    tank.setInvulnerability(true);
    tank.setInvulnerability(false);
    function advance(flags = 0, count = 1) {
        tank.inputs.flags = flags;
        for (let i = 0; i < count; i++) {
            game.entities.preTick(++game.tick);
            game.entities.tick(game.tick);
            game.entities.postTick(game.tick);
        }
    }
    return { game, tank, state, advance };
}

test("Spike scales acceleration duration, speed, damage and all four guards without compounding", () => {
    for (let points = 0; points <= 10; points++) {
        const { tank, state, advance } = skillPlayer(51);
        const cam = tank.cameraEntity;
        assert.equal(cam.cameraData.statNames[1], "Acceleration");
        assert.equal(cam.cameraData.statLimits[1], 10);
        cam.setStat(1, points);
        cam.setStat(5, 6);
        const speed = cam.cameraData.values.movementSpeed;
        const damage = tank.damagePerTick;
        assert.equal(tank.children.length, 4);
        const checkRotation = (flags, expected) => {
            const angles = tank.children.map(g => g.positionData.values.angle);
            advance(flags);
            assert.ok(tank.children.every((g, i) => Math.abs(g.positionData.values.angle - angles[i] - expected) < 1e-6));
        };
        checkRotation(0, 0.1275);
        checkRotation(RIGHT, 0.255);
        tank.calculateStatData();
        assert.ok(tank.children.every(g => g.radiansPerTick === 0.17 * 1.5));
        assert.equal(tank.damagePerTick, damage * 2);
        assert.ok(Math.abs(state.camera.movementSpeed - speed * 1.3) < 1e-5);
        assert.equal(state.camera.statNames[1], "Acceleration");
        advance(RIGHT, Math.round((1 + 0.25 * points) * 25) - 1);
        assert.equal(tank.damagePerTick, damage * 2);
        assert.equal(state.getPlayer().healthFlags & 0xffc, 4);
        checkRotation(RIGHT, 0.1275);
        assert.equal(tank.damagePerTick, damage);
        assert.equal(cam.cameraData.values.movementSpeed, speed);
    }
});

test("Spike doubles contact damage on the first held tick, releases immediately and can reuse a partial charge", () => {
    const { game, tank, advance } = skillPlayer(51);
    const { tank: victim } = skillPlayer(0, game, 125);
    tank.cameraEntity.setStat(1, 4); // 2s at full charge
    victim.regenPerTick = 0;
    const hp = victim.healthData.values.health;
    const base = tank.damagePerTick;
    advance(RIGHT);
    assert.equal(hp - victim.healthData.values.health, base * 2 * 6);
    victim.positionData.x = 850;
    advance(RIGHT, 24);
    assert.ok(Math.abs(tank.smasherSkill.charge - .5) < 1e-6);
    advance();
    assert.equal(tank.damagePerTick, base);
    assert.ok(tank.children.every(g => g.radiansPerTick === 0.1275));
    assert.ok(Math.abs(tank.smasherSkill.charge - (.5 + .04 / 25)) < 1e-6);
    advance(0, 24);
    assert.ok(Math.abs(tank.smasherSkill.charge - .54) < 1e-6);
    advance(RIGHT);
    assert.equal(tank.damagePerTick, base * 2);
    assert.ok(Math.abs(tank.smasherSkill.charge - .52) < 1e-6);
    tank.setTank(0);
    assert.equal(tank.damagePerTick, 5);
    assert.equal(tank.healthData.values.flags & 0xffc, 0);
    assert.equal(tank.cameraEntity.cameraData.statNames[1], "Reload");
});

test("Spike recharges immediately from empty at 4% per second at every Health Regen level", () => {
    for (let regen = 0; regen <= 10; regen++) {
        const { tank, advance, state } = skillPlayer(51);
        tank.cameraEntity.setStat(7, regen);
        advance(RIGHT, 25);
        assert.equal(tank.smasherSkill.charge, 0);
        advance(RIGHT);
        assert.ok(Math.abs(tank.smasherSkill.charge - .04 / 25) < 1e-6);
        assert.equal(tank.smasherSkill.active, false);
        advance(0, 24);
        assert.ok(Math.abs(tank.smasherSkill.charge - .04) < 1e-6);
        assert.equal(state.getPlayer().healthFlags & 0xffc, 4 | (Math.round(.04 * 255) << 4));
        advance(RIGHT);
        assert.equal(tank.smasherSkill.active, true);
    }
});

test("Spike reaches full charge after 25 seconds (625 recovery ticks) and never exceeds it", () => {
    const { tank, advance, state } = skillPlayer(51);
    advance(RIGHT, 25);
    advance(0, 624);
    assert.ok(Math.abs(tank.smasherSkill.charge - .9984) < 1e-6);
    advance();
    assert.equal(tank.smasherSkill.charge, 1);
    assert.equal(state.getPlayer().healthFlags & 0xffc, 4 | (255 << 4));
    advance(0, 25);
    assert.equal(tank.smasherSkill.charge, 1);
});

test("Mega Smasher stacks 15-second shields at current max HP and regen, absorbs first and caps at 100%", () => {
    const { game, tank, advance, state } = skillPlayer(56);
    const shield = () => tank.smasherSkill.shield;
    const hp = () => tank.healthData.values.health;
    const full = hp();
    game.tick = 373;
    advance();
    assert.equal(shield(), 0);
    assert.equal(state.getPlayer().healthFlags & 0xffc, 8);
    advance();
    assert.equal(shield(), full * .08);
    assert.equal(state.getPlayer().healthFlags >>> 4 & 255, 20);
    const gainMs = game.tick * 40;
    assert.equal(state.getPlayer().evalGaugeFill(gainMs), 0);
    assert.equal(state.getPlayer().evalGaugeFill(gainMs + 125), 10 / 255);
    assert.equal(state.getPlayer().evalGaugeFill(gainMs + 250), 20 / 255);
    const hit = new Triangle(game, false);
    hit.positionData.x = 800;
    tank.receiveDamage(hit, 5);
    assert.equal(hp(), full);
    assert.equal(shield(), full * .08 - 5);
    tank.cameraEntity.setStat(7, 1);
    game.tick = 749;
    advance();
    assert.equal(shield(), full * .08 - 5 + full * .11);
    tank.receiveDamage(hit, shield() + 7, false);
    assert.equal(hp(), full - 7);
    assert.equal(shield(), 0);
    tank.cameraEntity.setStat(6, 10);
    tank.cameraEntity.setStat(7, 10);
    const max = tank.healthData.values.maxHealth;
    for (let i = 1; i <= 4; i++) {
        game.tick += 374;
        advance();
        assert.ok(Math.abs(shield() - Math.min(1, i * .38) * max) < 1e-6);
    }
    assert.equal(state.getPlayer().healthFlags >>> 4 & 255, 255);
    tank.setTank(0);
    assert.equal(tank.healthData.values.flags & 0xffc, 0);
    const before = hp();
    tank.receiveDamage(hit, 10);
    assert.equal(hp(), before - 10);
});

test("Mega Smasher shields take both the impact and subsequent burn without losing HP", () => {
    const { game, tank, advance } = skillPlayer(56);
    tank.cameraEntity.setStat(7, 10);
    game.tick = 374;
    advance();
    const { run, fired } = spawn(61, game);
    run(PRIMARY);
    const shot = fired()[0], max = tank.healthData.values.health;
    const start = tank.smasherSkill.shield;
    shot.positionData.x = tank.positionData.values.x + 15;
    game.entities.handleCollision(shot, tank);
    const afterHit = tank.smasherSkill.shield;
    assert.ok(afterHit > 0 && afterHit < start);
    game.tick += 13;
    tank.applyPhysics();
    assert.ok(Math.abs(tank.smasherSkill.shield - afterHit + shot.burnDamage) < 1e-6);
    assert.equal(tank.healthData.values.health, max);
});

test("a shield counts toward lethal collision limits and excess damage still grants exactly one kill", () => {
    for (const reversed of [true, false]) {
        const { game, tank, advance } = skillPlayer(56);
        const { tank: attacker } = skillPlayer(0, game, 700);
        game.tick = 374;
        advance();
        tank.healthData.health = 3;
        attacker.damagePerTick = 2;
        let kills = 0;
        attacker.onKill = () => ++kills;
        attacker.positionData.x = 100;
        const collide = () => reversed ? game.entities.handleCollision(attacker, tank) : game.entities.handleCollision(tank, attacker);
        const initial = tank.smasherSkill.shield;
        collide();
        assert.equal(tank.healthData.values.health, 3);
        assert.ok(Math.abs(tank.smasherSkill.shield - initial + 12) < 1e-6);
        tank.damagedEntities.length = attacker.damagedEntities.length = 0;
        attacker.damagePerTick = 30;
        collide();
        collide();
        assert.equal(tank.healthData.values.health, 0);
        assert.equal(kills, 1);
    }
});

test("Landmine marks the threatened enemy for nearby cameras, scales with the nearest cloak and clears on reveal", () => {
    const { game, tank: mine, advance, state: driver } = skillPlayer(38, undefined, 720);
    const { tank: target, state: own } = skillPlayer(51, game, 0);
    const { tank: ally, state: observer } = skillPlayer(0, game, 230);
    ally.positionData.y = 280;
    ally.relationsData.team = mine.relationsData.values.team;
    const { tank: other } = skillPlayer(38, game, -540);
    other.relationsData.team = mine.relationsData.values.team;
    const warning = e => (e.healthFlags >>> 12) & 255;
    advance(RIGHT);
    assert.equal(warning(own.getPlayer()), 0);
    mine.positionData.x = 719;
    advance();
    assert.equal(warning(own.getPlayer()), 1);
    mine.positionData.x = 660;
    advance(0, 50);
    assert.equal(warning(own.getPlayer()), 22);
    assert.ok(!own.entities.has(driver.getPlayer().key), "the warning extends beyond the 600-unit visibility radius");
    mine.positionData.x = 540;
    advance();
    const key = own.getPlayer().key;
    assert.equal(warning(own.getPlayer()), 64);
    assert.equal(warning(observer.getPlayer()), 0);
    mine.positionData.x = 360;
    advance();
    for (const view of [own, driver, observer]) {
        const visible = view.entities.get(key);
        assert.equal(warning(visible), 128);
        assert.equal(visible.healthFlags & 0xffc, 4 | (255 << 4));
    }
    assert.equal(warning(driver.getPlayer()), 0);
    other.inputs.flags = RIGHT;
    advance();
    assert.equal(warning(own.getPlayer()), 128);
    advance(RIGHT);
    assert.equal(warning(own.getPlayer()), 64);
    other.setTank(0);
    advance();
    assert.equal(warning(own.getPlayer()), 0);
    assert.equal(target.healthData.values.flags, 4 | (255 << 4));
});

test("Smasher upgrades change movement and incoming knockback independently of outgoing push", () => {
    const { game, tank, run } = spawn(0);
    const camera = tank.cameraEntity.cameraData.values;
    const normalSpeed = camera.movementSpeed, normalPush = tank.physicsData.values.pushFactor;
    const collider = new Triangle(game, false);
    collider.positionData.x = tank.positionData.values.x - 10;
    for (const [id, speed, absorption] of [
        [38, 1.15, 0.8], [50, 1.15, 0.8], [51, 1.1, 0.8], [56, 1.1, 0.1], [64, 1.15, 0.8],
        [36, 1, 1], [74, 1, 0.8], [0, 1, 1],
    ]) {
        tank.setTank(id);
        assert.ok(Math.abs(camera.movementSpeed / normalSpeed - speed) < 1e-6);
        assert.equal(tank.physicsData.values.pushFactor, normalPush);
        assert.equal(tank.physicsData.values.absorbtionFactor, absorption);
        tank.setInvulnerability(true);
        assert.equal(tank.physicsData.values.absorbtionFactor, 0);
        tank.setInvulnerability(false);
        assert.equal(tank.physicsData.values.absorbtionFactor, absorption);
        tank.velocity.set({ x: 0, y: 0 });
        tank.receiveKnockback(collider);
        assert.ok(Math.abs(tank.velocity.magnitude - collider.physicsData.values.pushFactor * absorption) < 1e-6);
    }
    tank.setTank(38);
    run(RIGHT);
    assert.ok(Math.abs(camera.movementSpeed / normalSpeed - 1.15 * 1.2) < 1e-6);
});

test("Star scales its hull to 85% and keeps 1x speed across upgrades and tank changes", () => {
    const { tank } = spawn(0);
    const camera = tank.cameraEntity;
    for (const level of [1, 30, 45]) {
        camera.setLevel(level);
        camera.setStat(0, level === 1 ? 0 : 5);
        const normalSize = tank.physicsData.values.size;
        const normalSpeed = camera.cameraData.values.movementSpeed;
        tank.setTank(74);
        assert.equal(tank.definition.speed, 1);
        assert.equal(tank.baseSize, 42.5);
        assert.ok(Math.abs(tank.physicsData.values.size - normalSize * 0.85) < 1e-6);
        assert.equal(camera.cameraData.values.movementSpeed, normalSpeed);
        tank.setTank(0);
        assert.ok(Math.abs(tank.physicsData.values.size - normalSize) < 1e-6);
    }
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
    const triangle = new Triangle(game, false);
    tank.onKill(triangle, tank);
    const claimed = game.entities.inner.find(e => e?.relationsData?.values.owner === tank && e.physicsData.values.sides === 3);
    for (let i = 0; i <= 11; i++) {
        if (i) claimed.tick(++game.tick);
        assert.equal(!!(claimed.styleData.values.flags & (1 << 10)), i < 10);
        assert.equal(claimed.physicsData.values.size, 55 * Math.SQRT1_2 / 2 * 1.1);
        assert.equal(claimed.physicsData.values.pushFactor, triangle.physicsData.values.pushFactor);
        assert.equal(claimed.physicsData.values.absorbtionFactor, 0.5);
    }
    const other = spawn(0, game).tank;
    other.positionData.x = claimed.positionData.values.x + 20;
    claimed.velocity.set({ x: 0, y: 0 });
    claimed.receiveKnockback(other);
    other.receiveKnockback(claimed);
    assert.ok(Math.abs(claimed.velocity.magnitude - 0.5 * other.physicsData.values.pushFactor) < 1e-6);
    assert.ok(Math.abs(other.velocity.magnitude - triangle.physicsData.values.pushFactor) < 1e-6);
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
    const size = spawn(0).tank.physicsData.values.size, padding = 55 * Math.SQRT1_2;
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

function sandboxUpgradeAt45(from, to) {
    const { standard, sandbox } = makeLiveTankTable(baseTanks);
    assert.equal(standard[to], undefined);
    assert.deepEqual(standard[from].upgrades, baseTanks[from].upgrades);
    assert.deepEqual(sandbox.filter(t => t?.upgrades.includes(to)).map(t => t.id), [from]);
    const { game, tank } = spawn(from);
    const client = new mod.exports.Client({ send() {} }, game);
    client.camera = tank.cameraEntity;
    const code = to ^ (mod.exports.magicNum % tanks.filter(Boolean).length);
    for (const level of [44, 45]) {
        client.camera.setLevel(level);
        client.onMessage(new mod.exports.Writer().u8(4).vi(code).write(true), true);
        client.tick(++game.tick);
        assert.equal(tank.currentTank, level === 44 ? from : to);
    }
    return tank;
}

test("Slit Shot, Harasser and Glider have no upgrade notices", () => {
    for (const id of [77, 76, 75]) assert.equal(tanks[id].upgradeMessage, "");
});

test("Slit Shot is a level 45 Sandbox upgrade only from Triple Shot, including the wire upgrade", () => {
    assert.equal(sandboxUpgradeAt45(3, 77).definition.name, "Slit Shot");
});

test("Harasser is a level 45 Sandbox upgrade only from Tri-Angle, including the wire upgrade", () => {
    assert.equal(sandboxUpgradeAt45(9, 76).definition.name, "Harasser");
});

test("Glider is a level 45 Sandbox upgrade only from Destroyer, including the wire upgrade", () => {
    const tank = sandboxUpgradeAt45(10, 75);
    assert.equal(tank.definition.name, "Glider");
    const [muzzle, barrel] = tank.children.map(child => child.physicsData.values);
    assert.equal(muzzle.flags & 1, 0);
    assert.equal(barrel.flags & 1, 1);
    assert.ok(muzzle.size > barrel.size && muzzle.width < barrel.width);
    assert.equal(tank.barrels[0].definition.trapezoidDirection, Math.PI);
});

test("Glider has 4 main reload, Skimmer and Rocketeer keep 3.5 and all three retain their own projectile stats", () => {
    for (const id of [54, 55, 75]) for (let points = 0; points <= 7; points++) {
        const { tank, game, run, fired } = spawn(id);
        for (const stat of [1, 2, 3, 4]) tank.cameraEntity.setStat(stat, points);
        run(0); // Let the launcher's cycle settle after rescaling its reload.
        run(PRIMARY);
        const main = tank.barrels[0], missile = fired()[0];
        const hp = 2 + 1.5 * points, damage = 7 + 3 * points;
        assert.equal(main.shootCycle.reloadTime, tank.reloadTime * (id === 75 ? 4 : 3.5));
        assert.equal(main.definition.recoil, 3);
        assert.equal(missile.healthData.values.maxHealth, hp * (id === 55 ? 8 : 4));
        assert.equal(missile.damagePerTick, damage);
        assert.equal(missile.baseAccel, (20 + 3 * points) * (id === 55 ? 0.3 : 0.5));
        assert.equal(missile.physicsData.values.size, main.physicsData.values.width / 2 * (id === 54 ? 1.15 : 1));
        missile.tick(++game.tick);
        if (id === 55) {
            assert.equal(missile.children[0].definition.bullet.health, 0.3);
            continue;
        }
        const shots = game.entities.inner.filter(e => e instanceof Bullet && e.tank === missile);
        assert.equal(shots.length, 2);
        for (const shot of shots) {
            assert.equal(shot.damagePerTick, damage * 0.6);
            assert.equal(shot.healthData.values.maxHealth, hp * (id === 54 ? 0.4 : 0.6));
            if (id === 54) assert.equal(shot.physicsData.values.size, 42 / 2 * 1.15);
            else {
                assert.equal(shot.baseAccel, 20 + 3 * points);
                assert.equal(shot.barrelEntity.shootCycle.reloadTime, tank.reloadTime * 0.75);
                assert.equal(shot.barrelEntity.definition.recoil, 3.2);
            }
        }
    }
});

test("Glider fires symmetric rear pairs that propel the missile and expire independently", t => {
    t.mock.method(Math, "random", () => 0.5);
    const { game, tank, advance } = skillPlayer(75);
    advance(PRIMARY);
    const missile = game.entities.inner.find(e => e instanceof Bullet && e.tank === tank);
    const shots = () => game.entities.inner.filter(e => e instanceof Bullet && e.tank === missile);
    assert.equal(missile.lifeLength, 100);
    assert.equal(missile.guns.length, 2);
    const before = missile.velocity.x;
    advance();
    const firstPair = shots();
    assert.equal(firstPair.length, 2);
    assert.deepEqual(firstPair.map(b => b.movementAngle), [Math.PI * 4 / 5, -Math.PI * 4 / 5]);
    assert.ok(Math.abs(missile.velocity.y) < 1e-6);
    assert.ok(Math.abs(missile.velocity.x - before * 0.9 - missile.baseSpeed - 4 * 3.2 * Math.cos(Math.PI / 5)) < 1e-6);
    advance(0, 11);
    assert.equal(shots().length, 2);
    advance();
    assert.equal(shots().length, 4);
    advance(0, 25);
    for (const child of firstPair) {
        assert.equal(child.lifeLength, 37.5);
        assert.ok(!child.deletionAnimation);
    }
    advance();
    assert.ok(firstPair.every(child => child.deletionAnimation));
    advance(0, missile.spawnTick + 99 - game.tick);
    assert.ok(!missile.deletionAnimation);
    advance();
    assert.ok(missile.deletionAnimation);
    assert.ok(shots().some(b => !b.deletionAnimation));
    advance(0, 46);
    assert.ok(!missile.hash && !shots().length);
});

test("Blaster sends a 15% smaller round shell with three fins, three seams and a dark red center", () => {
    const { game, tank, state, advance } = skillPlayer(70);
    advance(PRIMARY);
    const rocket = game.entities.inner.find(e => e instanceof Bullet && e.tank === tank);
    const radius = tank.barrels[0].physicsData.values.width / 2 * 0.85;
    assert.equal(rocket.physicsData.values.size, radius);
    assert.equal(rocket.physicsData.values.sides, 1);
    assert.equal(rocket.children.length, 7);
    assert.ok(rocket.children.every(child => !child.isPhysical));
    advance(); // The next spatial query includes the new projectile.
    const shell = state.entityList.find(e => e.sides === 1 && e.ownerKey === state.getPlayer().key);
    assert.equal(shell.size, Math.fround(radius));
    assert.equal(shell.color, state.getPlayer().color);
    const parts = state.entityList.filter(e => e.parentKey === shell.key);
    const fins = parts.filter(e => e.sides === 2 && !(e.styleFlags & 64));
    const seams = parts.filter(e => e.sides === 2 && (e.styleFlags & 64));
    assert.equal(fins.length, 3);
    assert.equal(seams.length, 3);
    const smasherGuard = spawn(36).tank.children.find(e => e.physicsData.values.sides === 6);
    for (const seam of seams) {
        assert.equal(seam.color, 23);
        assert.equal(seam.width, shell.borderWidth);
        assert.equal(seam.borderWidth, 0);
    }
    for (const [i, fin] of fins.entries()) {
        assert.ok(Math.abs(fin.angle - i * Math.PI * 2 / 3) < 0.02);
        assert.ok(Math.hypot(fin.x, fin.y) + fin.size / 2 > shell.size);
        assert.ok(seams.some(s => s.angle === fin.angle && s.width < fin.width));
        assert.equal(fin.color, smasherGuard.styleData.values.color);
    }
    const dot = parts.find(e => e.color === 22);
    assert.equal(dot.sides, 1);
    assert.equal(dot.x, 0);
    assert.equal(dot.y, 0);
    assert.ok(dot.styleFlags & 64);
    // The native client reuses the discarded objects for the new traps.
    const shellKeys = [shell.key, ...parts.map(part => part.key)];
    advance(RIGHT);
    advance();
    assert.ok(shellKeys.every(key => !state.entities.has(key)));
    assert.equal(state.entityList.filter(e => e.sides === 3 && e.ownerKey === state.getPlayer().key).length, 24);
});

test("Blaster also removes all shell parts and releases 24 traps on natural expiry", t => {
    t.mock.method(Math, "random", () => 0.5);
    const { game, tank, advance } = skillPlayer(70);
    advance(PRIMARY);
    const rocket = game.entities.inner.find(e => e instanceof Bullet && e.tank === tank);
    const parts = [...rocket.children];
    advance(0, 87);
    assert.ok(rocket.hash && parts.every(e => e.hash));
    advance();
    assert.ok(!rocket.hash && parts.every(e => !e.hash));
    assert.equal(game.entities.inner.filter(e => e instanceof Trap && e.tank === tank).length, 24);
});

test("Blaster fragments keep the staggered hexagons through real collision and movement ticks", t => {
    t.mock.method(Math, "random", () => 0.5);
    const { game, tank, advance } = skillPlayer(70);
    tank.inputs.mouse.set({ x: 300, y: 200 });
    advance(PRIMARY);
    advance(0, 3);
    const rocket = game.entities.inner.find(e => e instanceof Bullet && e.tank === tank);
    advance(RIGHT, 22);
    const { x, y, angle } = rocket.positionData.values;
    const traps = game.entities.inner.filter(e => e instanceof Trap && e.tank === tank);
    assert.equal(traps.length, 24);
    const distances = traps.map(e => Math.hypot(e.positionData.values.x - x, e.positionData.values.y - y));
    const outer = Math.max(...distances);
    for (const [index, trap] of traps.entries()) {
        const ring = Math.floor(index / 6);
        const aim = angle + index % 6 * Math.PI / 3 + (ring % 2 ? 0 : Math.PI / 6);
        const radius = outer * [48, 75, 104, 128][ring] / 128;
        assert.ok(Math.abs(trap.positionData.values.x - x - Math.cos(aim) * radius) < 1e-5);
        assert.ok(Math.abs(trap.positionData.values.y - y - Math.sin(aim) * radius) < 1e-5);
        assert.equal(trap.physicsData.values.sides, 3);
        assert.equal(trap.healthData.values.maxHealth, 2);
        assert.equal(trap.damagePerTick, 7);
        assert.equal(trap.lifeLength, 37);
    }
});

test("Blaster right click detonates only the shooter's airborne rockets, once per press", () => {
    const { game, tank, advance } = skillPlayer(70);
    const { tank: other } = skillPlayer(70, game, -2000);
    const shots = owner => game.entities.inner.filter(e => e instanceof Bullet && e.tank === owner);
    const fragments = () => shots(tank).filter(e => e instanceof Trap);
    other.barrels[0].shoot();
    advance(PRIMARY);
    advance(0, 5);
    tank.barrels[0].shoot();
    advance();
    assert.equal(shots(tank).length, 2);
    assert.equal(fragments().length, 0);
    advance(RIGHT);
    assert.equal(shots(tank).length, 48);
    assert.equal(fragments().length, 48);
    assert.equal(shots(other).length, 1);
    assert.ok(!(shots(other)[0] instanceof Trap));

    tank.barrels[0].shoot();
    advance(RIGHT, 3);
    assert.equal(shots(tank).length, 49);
    assert.equal(fragments().length, 48);
    advance();
    advance(RIGHT);
    assert.equal(fragments().length, 72);
    assert.equal(shots(other).length, 1);
});

test("Blaster rockets born on the click wait for a new press, including a fast re-press", () => {
    const { game, tank, run, fired } = spawn(70);
    tank.inputs.actionPress = RIGHT;
    run(PRIMARY | RIGHT);
    const rocket = fired()[0];
    rocket.tick(game.tick);
    tank.inputs.actionPress = 0;
    run(RIGHT);
    rocket.tick(game.tick);
    assert.equal(fired()[0], rocket);
    tank.inputs.actionPress = RIGHT;
    run(RIGHT);
    const { x, y } = rocket.positionData.values;
    rocket.tick(game.tick);
    assert.equal(fired().length, 24);
    assert.ok(fired().every(e => e instanceof Trap && e.positionData.values.x === x && e.positionData.values.y === y));
});

test("Blaster slows to rest at 37.5% of the horizontal half-view and can still detonate", () => {
    let lastTravelTime = Infinity;
    for (let level = 0; level <= 7; level++) {
        const { game, tank, advance } = skillPlayer(70);
        tank.cameraEntity.setStat(4, level);
        tank.inputs.mouse.x = level % 2 ? -4000 : 4000;
        const reach = 0.375 * 960 / tank.cameraEntity.cameraData.values.FOV;
        advance(PRIMARY);
        const shell = game.entities.inner.find(e => e instanceof Bullet && e.tank === tank);
        const pos = shell.positionData.values;
        const radius = () => Math.hypot(pos.x, pos.y);
        advance();
        let speed = shell.velocity.magnitude, travel = 0;
        while (speed > 0 && travel < 70) {
            advance();
            assert.ok(shell.velocity.magnitude < speed);
            assert.ok(radius() <= reach + 1e-6);
            speed = shell.velocity.magnitude;
            travel++;
        }
        assert.ok(Math.abs(radius() - reach) < 1e-6);
        assert.ok(travel < lastTravelTime);
        lastTravelTime = travel;
        const { x, y } = pos;
        advance(0, 10);
        assert.equal(pos.x, x);
        assert.equal(pos.y, y);
        if (level % 2) shell.healthData.health = 0;
        advance(level % 2 ? 0 : RIGHT);
        assert.equal(shell.hash, 0);
        assert.equal(game.entities.inner.filter(e => e instanceof Trap && e.tank === tank).length, 24);
    }
});

test("Blaster trap fragments keep 90% of the previous 0.675 range at every Bullet Speed level", t => {
    t.mock.method(Math, "random", () => 0.5);
    for (let level = 0; level <= 7; level++) {
        const { game, tank, run, fired } = spawn(70);
        tank.cameraEntity.setStat(4, level);
        run(PRIMARY);
        const rocket = fired()[0], accel = (20 + 3 * level) * 0.7;
        assert.equal(rocket.baseAccel, 0);
        const { x, y } = rocket.positionData.values;
        rocket.destroy();
        const fragments = fired().filter(e => e instanceof Trap);
        assert.equal(fragments.length, 24);
        // The original burst starts at 100, then Trap adds its own impulse after one tick.
        let speed = 100, distance = 0;
        for (let age = 0; age < 37; age++) {
            game.tick = rocket.spawnTick + age;
            distance += speed;
            speed *= 0.9;
            if (age === 1) speed += accel / 2 + 30 - 0.5;
            for (const [index, trap] of fragments.entries()) {
                trap.applyPhysics();
                trap.tick(game.tick);
                const pos = trap.positionData.values;
                const radius = [48, 75, 104, 128][Math.floor(index / 6)] / 128;
                assert.ok(Math.abs(Math.hypot(pos.x - x, pos.y - y) - distance * 0.675 * 0.9 * radius) < 1e-6);
            }
        }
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
    assert.equal(traps.length, 24);
    for (const trap of traps) assert.equal(trap.physicsData.values.size, tank.barrels[0].physicsData.values.width / 2 * 1.3 * 0.2);
});
