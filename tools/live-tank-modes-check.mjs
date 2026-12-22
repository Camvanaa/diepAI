// Boot a release bundle on loopback and exercise the real client protocol, not the training engine.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const [server, policy, spec] = process.argv.slice(2);
assert(server && policy && spec, "usage: node tools/live-tank-modes-check.mjs SERVER_JS DEFAULT_DPOL SPEC_DPOL");
const port = process.env.TEST_PORT || "18197";
const sleep = ms => new Promise(r => setTimeout(r, ms));
const { outputFiles: [protocol] } = await build({
    stdin: {
        contents: `export { WorldState } from './client/src/protocol/state';
                   export { PacketWriter } from './client/src/protocol/coder';
                   export { decodePacket } from './client/src/protocol/decoder';
                   export { MAGIC_NUM, BUILD_HASH } from './client/src/protocol/constants';`,
        resolveDir: root,
    },
    bundle: true, write: false, platform: "node", format: "esm",
});
const { WorldState, PacketWriter, decodePacket, MAGIC_NUM, BUILD_HASH } =
    await import(`data:text/javascript;base64,${Buffer.from(protocol.text).toString("base64")}`);
const proc = spawn(process.execPath, [resolve(server)], {
    cwd: resolve(root, "diepcustom"),
    env: { HOST: "127.0.0.1", PORT: port, NODE_PATH: resolve(root, "node_modules"),
        BOT_POLICY: resolve(policy), BOT_SPEC_POLICY: resolve(spec), BOT_DUEL_ROOMS: "3" },
    stdio: ["ignore", "pipe", "inherit"],
});
let running = true;
let listening = false;
proc.stdout.on("data", chunk => { listening ||= chunk.toString().includes(`Listening on port ${port}`); });
proc.once("exit", () => { running = false; });
const api = name => fetch(`http://127.0.0.1:${port}/api/${name}`).then(res => res.json());
async function until(read, label, timeout = 3500) {
    const deadline = Date.now() + timeout;
    do {
        const result = await read();
        if (result) return result;
        if (!running) break;
        await sleep(15);
    } while (Date.now() < deadline);
    throw new Error(`Timed out: ${label}`);
}

async function checkRoom(mode, xor) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/${mode}`);
    ws.binaryType = "arraybuffer";
    const state = new WorldState(), writer = new PacketWriter();
    const observedTanks = [];
    ws.onmessage = ({ data }) => {
        if (decodePacket(new Uint8Array(data), state, performance.now()) === 0 && state.camera) {
            observedTanks.push(state.camera.tank);
        }
    };
    const send = packet => { writer.reset(); packet(writer); ws.send(writer.toUint8Array()); };
    const command = (cmd, arg) => send(w => w.u8(6).stringNT(cmd).u8(1).stringNT(arg));
    const upgrade = id => send(w => w.u8(4).vi(id ^ xor));
    const cycleTank = () => send(w => w.u8(1).vu(1 << 10).vf(0).vf(0));
    const expectTank = (id, label) => until(() => state.camera?.tank === id, `${mode}: ${label}`);
    const keepTank = async (id, action, label) => {
        const start = observedTanks.length;
        action();
        await until(() => observedTanks.length >= start + 4, `${mode}: ${label} processed`);
        assert(observedTanks.slice(start).every(tank => tank === id),
            `${mode}: ${label} should keep tank ${id}; got ${observedTanks.slice(start)}`);
    };
    try {
        await until(() => ws.readyState === WebSocket.OPEN, `${mode}: connect`);
        send(w => w.u8(0).stringNT(BUILD_HASH).stringNT(""));
        await until(() => state.accepted, `${mode}: accept`);
        send(w => w.u8(2).stringNT("tank-modes-check"));
        await until(() => state.isAlive(), `${mode}: spawn`, mode === "ffa" ? 15000 : 3500);
        command("bot_me", "sniper");
        await expectTank(6, "old bot_me");
        assert.equal(state.camera.level, 45);
        for (const id of [71, 73]) await keepTank(6, () => upgrade(id), `Sniper cannot directly upgrade to ${id}`);
        upgrade(15);
        await expectTank(15, "Sniper → Assassin");
        if (mode === "sandbox") {
            upgrade(71);
            await expectTank(71, "Assassin → Viper");
            assert.equal(state.camera.statNames[2], "Poison Concentration");
            command("bot_me", "assassin");
            await expectTank(15, "return to Assassin");
            upgrade(73);
            await expectTank(73, "Assassin → Glacier");
            command("bot_me", "cell");
            await expectTank(64, "new bot_me");
            command("game_set_tank", "Pounder");
            await expectTank(65, "Pounder via manual selection");
            cycleTank();
            await expectTank(64, "new tank via H cycling");
            command("bot_me", "smasher");
            await expectTank(36, "Smasher");
            upgrade(74);
            await expectTank(74, "Smasher → Star through the upgrade tree");
            command("bot_me", "destroyer");
            await expectTank(10, "Destroyer");
            upgrade(75);
            await expectTank(75, "Destroyer → Glider through the upgrade tree");
            command("bot_me", "triangle");
            await expectTank(9, "Tri-Angle");
            upgrade(76);
            await expectTank(76, "Tri-Angle → Harasser through the upgrade tree");
            command("bot_me", "tripleshot");
            await expectTank(3, "Triple Shot");
            upgrade(77);
            await expectTank(77, "Triple Shot → Split Shot through the upgrade tree");
        } else {
            for (const id of [71, 73]) await keepTank(15, () => upgrade(id), `Assassin cannot upgrade to ${id} outside Sandbox`);
            await keepTank(15, () => command("bot_me", "glacier"), "bot_me Glacier");
            await keepTank(15, () => command("game_set_tank", "Pounder"), "game_set_tank Pounder");
            await keepTank(15, () => command("bot_me", "star"), "bot_me Star");
            command("bot_me", "smasher");
            await expectTank(36, "Smasher");
            await keepTank(36, () => upgrade(74), "Star upgrade");
            command("bot_me", "destroyer");
            await expectTank(10, "Destroyer");
            await keepTank(10, () => upgrade(75), "Glider upgrade");
            await keepTank(10, () => command("game_set_tank", "Glider"), "Glider command");
            command("bot_me", "triangle");
            await expectTank(9, "Tri-Angle");
            await keepTank(9, () => upgrade(76), "Harasser upgrade");
            await keepTank(9, () => command("game_set_tank", "Harasser"), "Harasser command");
            command("bot_me", "tripleshot");
            await expectTank(3, "Triple Shot");
            await keepTank(3, () => upgrade(77), "Split Shot upgrade");
            await keepTank(3, () => command("game_set_tank", "Split Shot"), "Split Shot command");
            command("bot_me", "tank");
            await expectTank(0, "return to Basic");
            if (mode === "ffa") {
                cycleTank();
                await expectTank(55, "H cycles to the old Rocketeer, not a sandbox tank");
            } else {
                await keepTank(0, cycleTank, "1v1 continues to disable H cycling");
            }
            command("bot_me", "sniper");
            await expectTank(6, "return to Sniper");
            upgrade(11);
            await expectTank(11, "Sniper → Overseer through the old upgrade tree");
        }
        console.log(`PASS ${mode}: selection rules and upgrade protocol`);
    } finally {
        ws.close();
    }
}

try {
    await until(async () => {
        if (!listening) return false;
        const rooms = await api("servers").catch(() => []);
        return rooms.some(room => room.gamemode === "spec");
    }, "test server with a Spec room");
    const tanks = await api("tanks");
    assert.equal(tanks.filter(Boolean).length, 76, "shared protocol registry: 54 base tanks and 22 additions");
    const xor = MAGIC_NUM % tanks.filter(Boolean).length;
    const modes = ["sandbox", "duel1", "duel2", "duel3", "spec", "ffa"];
    await Promise.all(modes.map(mode => checkRoom(mode, xor)));

    const base = JSON.parse(readFileSync(resolve(root, "diepcustom/src/Const/TankDefinitions.json"), "utf8"));
    for (const tank of base.filter(Boolean)) assert.deepEqual(tanks[tank.id].upgrades, tank.upgrades, tank.name);
    const newTanks = tanks.filter(t => t?.sandboxOnly);
    assert.deepEqual(newTanks.map(t => t.id), Array.from({ length: 22 }, (_, i) => i + 56));
    const reachable = new Set(), queue = [0];
    for (const id of queue) if (!reachable.has(id)) {
        reachable.add(id);
        queue.push(...(tanks[id].sandboxUpgrades ?? tanks[id].upgrades));
    }
    assert.deepEqual(newTanks.filter(t => !reachable.has(t.id)).map(t => t.name), ["Pounder"]);
    assert.equal(tanks[33].maxHealth, 122);
    assert.equal(tanks[50].postAddon, "autotwinsmasher");
    assert.deepEqual(tanks[36].sandboxUpgrades, [38, 50, 51, 56, 64, 74]);
    assert.equal(tanks[74].barrels.length, 0);
    assert.equal(tanks[75].name, "Glider");
    assert.ok(tanks[10].sandboxUpgrades.includes(75));
    assert.equal(tanks[76].name, "Harasser");
    assert.deepEqual(tanks[9].sandboxUpgrades, [23, 24, 57, 58, 59, 76]);
    assert.equal(tanks[77].name, "Split Shot");
    assert.deepEqual(tanks[3].sandboxUpgrades, [2, 14, 42, 77]);
    console.log("PASS catalog: old tree preserved; all 22 additions marked Sandbox-only (21 in its tree)");
} finally {
    proc.kill();
}
