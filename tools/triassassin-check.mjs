// Boot a release bundle on loopback and check the Sandbox Star over the real client protocol:
// claiming, the 1 + Health Regen limit, ring spacing and radius per mouse button, turn rate, stats and contact.
//   node tools/triassassin-check.mjs SERVER_JS DEFAULT_DPOL SPEC_DPOL
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const [server, policy, spec] = process.argv.slice(2);
assert(server && policy && spec, "usage: node tools/triassassin-check.mjs SERVER_JS DEFAULT_DPOL SPEC_DPOL");
const port = process.env.TEST_PORT || "18198";
const password = "triassassin-check";
const sleep = ms => new Promise(r => setTimeout(r, ms));
const { outputFiles: [protocol] } = await build({
    stdin: {
        contents: `export { WorldState } from './client/src/protocol/state';
                   export { PacketWriter } from './client/src/protocol/coder';
                   export { decodePacket } from './client/src/protocol/decoder';
                   export { BUILD_HASH } from './client/src/protocol/constants';`,
        resolveDir: root,
    },
    bundle: true, write: false, platform: "node", format: "esm",
});
const { WorldState, PacketWriter, decodePacket, BUILD_HASH } =
    await import(`data:text/javascript;base64,${Buffer.from(protocol.text).toString("base64")}`);
const proc = spawn(process.execPath, [resolve(server)], {
    cwd: resolve(root, "diepcustom"),
    env: { HOST: "127.0.0.1", PORT: port, NODE_PATH: resolve(root, "node_modules"), BOT_POLICY: resolve(policy),
        BOT_SPEC_POLICY: resolve(spec), BOT_DUEL_ROOMS: "0", BOT_RECORD: "",
        DEV_PASSWORD_HASH: createHash("sha256").update(password).digest("hex") },
    stdio: ["ignore", "pipe", "inherit"],
});
let running = true, listening = false;
proc.stdout.on("data", chunk => { listening ||= chunk.toString().includes(`Listening on port ${port}`); });
proc.once("exit", () => { running = false; });

async function until(read, label, timeout = 4000) {
    const deadline = Date.now() + timeout;
    do {
        const result = await read();
        if (result) return result;
        if (!running) break;
        await sleep(15);
    } while (Date.now() < deadline);
    throw new Error(`Timed out: ${label}`);
}

const TRIANGLE_SIZE = 55 * Math.SQRT1_2, TANK = 2, ENEMY_TANK = 15;
const LEFT = 1, UP = 2, RIGHT_CLICK = 128;

async function connect(name) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/sandbox`);
    ws.binaryType = "arraybuffer";
    const state = new WorldState(), writer = new PacketWriter();
    ws.onmessage = ({ data }) => decodePacket(new Uint8Array(data), state, performance.now());
    const send = packet => { writer.reset(); packet(writer); ws.send(writer.toUint8Array()); };
    const c = {
        state, ws,
        // The server handles one packet of each kind per tick, so wait a little after each.
        command: async (cmd, ...args) => {
            send(w => { w.u8(6).stringNT(cmd).u8(args.length); for (const a of args) w.stringNT(a); });
            await c.ticks(2);
        },
        input: async (flags, x = 0, y = 0) => { send(w => w.u8(1).vu(flags).vf(x).vf(y)); await c.ticks(2); },
        player: () => state.getPlayer(),
        // Our claimed triangles that are not fading out.
        triangles: () => {
            const key = state.camera?.playerKey;
            return key ? state.entityList.filter(e => e.ownerKey === key && e.sides === 3 && e.opacity > .99) : [];
        },
        // Wait for this many later world updates.
        ticks: async n => { const start = state.tick; await until(() => state.tick >= start + n, `${name}: ${n} ticks`, n * 120 + 2000); },
    };
    await until(() => ws.readyState === WebSocket.OPEN, `${name}: connect`);
    send(w => w.u8(0).stringNT(BUILD_HASH).stringNT(password));
    await until(() => state.accepted, `${name}: accept`);
    send(w => w.u8(2).stringNT(name));
    await until(() => state.isAlive(), `${name}: spawn`);
    return c;
}

// Distances from the body and angles around it, in the same update.
function ring(c) {
    const p = c.player();
    return c.triangles().map(e => ({ key: e.key, d: Math.hypot(e.x - p.x, e.y - p.y), a: Math.atan2(e.y - p.y, e.x - p.x) }));
}

async function expectRadius(c, flags, radius, label) {
    const p = c.player();
    await c.input(flags, p.x + 500, p.y);
    await c.ticks(40);
    const r = ring(c);
    for (const { d } of r) assert(Math.abs(d - radius) < 10, `${label}: distance ${d.toFixed(1)}, want ${radius.toFixed(1)}`);
    const angles = r.map(t => t.a).sort((x, y) => x - y);
    angles.forEach((a, i) => {
        const gap = (i + 1 < angles.length ? angles[i + 1] : angles[0] + 2 * Math.PI) - a;
        assert(Math.abs(gap - 2 * Math.PI / angles.length) < .08, `${label}: gap ${gap.toFixed(3)} for ${angles.length} triangles`);
    });
    console.log(`PASS ${label}: ${r.length} triangles at ${radius.toFixed(0)}, evenly spaced`);
}

async function turnRate(c) {
    const first = ring(c), t0 = c.state.tick;
    await c.ticks(10);
    const later = new Map(ring(c).map(t => [t.key, t.a]));
    const t = first.find(t => later.has(t.key));
    let da = later.get(t.key) - t.a;
    da -= 2 * Math.PI * Math.round(da / (2 * Math.PI));
    return da / (c.state.tick - t0);
}

async function claimAt(c, dx, dy, label) {
    const before = c.triangles().length;
    await c.command("admin_summon", "Triangle", "1", `~${dx}`, `~${dy}`);
    await until(() => c.triangles().length === before + 1, `${label}: claimed`);
}

try {
    await until(async () => listening && (await fetch(`http://127.0.0.1:${port}/api/servers`).then(r => r.json()).catch(() => []))
        .some(room => room.gamemode === "sandbox"), "test server with a Sandbox room", 20000);
    const a = await connect("tri-a");
    await a.command("admin_kill_all");
    // Build digits in key order: regen, max health, body damage, (bullet x3), reload, movement.
    await a.command("bot_me", "star", "00000000");
    await until(() => a.state.camera?.tank === 74 && a.state.camera.level === 45, "Star lv45");
    await a.input(LEFT);
    await a.input(0); // ends spawn protection

    await claimAt(a, 0, 0, "body kill");
    const one = a.triangles()[0];
    assert.equal(one.color, TANK);
    assert(Math.abs(one.size - TRIANGLE_SIZE * 0.55) < 1e-4);
    assert.equal(one.pushFactor, 8);
    assert.equal(one.absorbtionFactor, 0.5);
    assert.equal(one.maxHealth, 30);
    await a.command("admin_summon", "Triangle", "1", "~0", "~0");
    await a.ticks(25);
    assert.equal(a.triangles().length, 1, "Health Regen 0 keeps one triangle");
    console.log("PASS claim by the body; the limit is 1 + Health Regen");

    await a.command("bot_me", "star", "30000000");
    await until(() => a.state.camera.statLevels[7] === 3, "Health Regen 3");
    for (let i = 0; i < 2; ++i) await claimAt(a, 0, 0, `body kill ${i + 2}`);
    const size = 50 * 1.01 ** 44;
    assert(Math.abs(a.player().size - size * 0.85) < 1e-4);
    const radius = { normal: size * 2.2 + TRIANGLE_SIZE, wide: (size * 4.8 + TRIANGLE_SIZE) * 1.1, tight: size + TRIANGLE_SIZE + 10 };
    await expectRadius(a, 0, radius.normal, "default ring");
    // A triangle on the ring is killed by an orbiting triangle, not the body.
    await claimAt(a, Math.round(radius.normal), 0, "kill by an orbiting triangle");
    for (let i = 0; i < 2; ++i) await a.command("admin_summon", "Triangle", "1", "~0", "~0");
    await a.ticks(25);
    assert.equal(a.triangles().length, 4, "Health Regen 3 keeps four triangles");
    console.log("PASS claim by a triangle; four with Health Regen 3");

    await expectRadius(a, 0, radius.normal, "default ring with four");
    await expectRadius(a, LEFT, radius.wide, "left button widens");
    await expectRadius(a, RIGHT_CLICK, radius.tight, "right button tightens");
    await expectRadius(a, LEFT | RIGHT_CLICK, radius.tight, "right button wins over left");
    await expectRadius(a, 0, radius.normal, "released");

    const slow = await turnRate(a);
    assert(Math.abs(slow - .06 * a.state.camera.movementSpeed) < .006, `turn ${slow} vs ${a.state.camera.movementSpeed}`);
    await a.command("bot_me", "star", "37500009");
    await until(() => a.state.camera.statLevels[0] === 9 && a.state.camera.statLevels[6] === 7, "Movement 9, Max Health 7");
    await a.ticks(5);
    const fast = await turnRate(a);
    assert(fast / slow > 1.07 ** 9 - .08, `turn rate ratio ${fast / slow}`);
    console.log(`PASS turn rate follows Movement Speed: ${slow.toFixed(4)} → ${fast.toFixed(4)} rad/tick`);
    for (const t of a.triangles()) assert.equal(t.maxHealth, 100, "Max Health 7: 30 + 7 x 10");
    console.log("PASS triangle health 30 + 10 per Max Health point");

    // Contact: another player put on the ring loses health and sees enemy-coloured triangles.
    const b = await connect("tri-b");
    await b.input(UP);
    await b.input(0);
    const pa = a.player();
    await b.command("game_teleport", String(Math.round(pa.x + radius.normal)), String(Math.round(pa.y)));
    await until(() => b.player() && b.player().health < b.player().maxHealth, "player on the ring takes damage", 3000);
    const seen = b.state.entityList.filter(e => e.ownerKey === a.state.camera.playerKey && e.sides === 3);
    assert(seen.length && seen.every(e => e.color === ENEMY_TANK), "B sees enemy triangles");
    console.log("PASS contact damage; other players see enemy triangles");
    b.ws.close();

    await a.command("bot_me", "smasher");
    await until(() => a.state.camera.tank === 36 && a.triangles().length === 0, "triangles removed with the class");
    console.log("PASS triangles leave with the class");
    a.ws.close();
} finally {
    proc.kill();
}
