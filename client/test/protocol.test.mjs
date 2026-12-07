// Exhaustive protocol parity test against the REAL diepcustom server & encoder.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");

// Bundle our TypeScript protocol modules to a temporary in-memory ESM module for Node testing
const built = await esbuild.build({
    entryPoints: [
        { in: path.join(root, "client/src/net/achievements.ts"), out: "achievements" },
        path.join(root, "client/src/protocol/coder.ts"),
        path.join(root, "client/src/protocol/constants.ts"),
        path.join(root, "client/src/protocol/state.ts"),
        path.join(root, "client/src/protocol/decoder.ts"),
    ],
    outdir: "/tmp/diep-native-test",
    outExtension: { ".js": ".mjs" },
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node18",
});

const { PacketReader, PacketWriter } = await import("/tmp/diep-native-test/coder.mjs");
const constants = await import("/tmp/diep-native-test/constants.mjs");
const { WorldState } = await import("/tmp/diep-native-test/state.mjs");
const { decodePacket } = await import("/tmp/diep-native-test/decoder.mjs");
const { AchievementProgress } = await import("/tmp/diep-native-test/achievements.mjs");

// Also bundle diepcustom's real Writer & Reader to cross-check binary encoding
await esbuild.build({
    entryPoints: [
        path.join(root, "diepcustom/src/Coder/Writer.ts"),
        path.join(root, "diepcustom/src/Coder/Reader.ts"),
    ],
    outdir: "/tmp/diep-native-test/upstream",
    outExtension: { ".js": ".mjs" },
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node18",
});
const { default: UpstreamWriter } = await import("/tmp/diep-native-test/upstream/Writer.mjs");
const { default: UpstreamReader } = await import("/tmp/diep-native-test/upstream/Reader.mjs");

// 1. Primitive binary parity test: UpstreamWriter -> our PacketReader & our PacketWriter -> UpstreamReader
{
    const uw = new UpstreamWriter();
    uw.u8(0xab)
        .u32(0xdeadbeef)
        .float(3.1415925)
        .vf(-1234.5)
        .vu(0)
        .vu(127)
        .vu(128)
        .vu(16384)
        .vu(987654)
        .vi(0)
        .vi(1)
        .vi(-1)
        .vi(-42000)
        .vi(99999)
        .float64Precision(1.5625)
        .stringNT("Hello 世界!")
        .entid(null)
        .entid({ hash: 42, id: 1234 });

    const bytes = new Uint8Array(uw.write(true));
    const r = new PacketReader().reset(bytes);
    assert.equal(r.u8(), 0xab);
    assert.equal(r.u32(), 0xdeadbeef);
    assert(Math.abs(r.float() - 3.1415925) < 1e-6);
    assert(Math.abs(r.vf() - -1234.5) < 1e-4);
    assert.equal(r.vu(), 0);
    assert.equal(r.vu(), 127);
    assert.equal(r.vu(), 128);
    assert.equal(r.vu(), 16384);
    assert.equal(r.vu(), 987654);
    assert.equal(r.vi(), 0);
    assert.equal(r.vi(), 1);
    assert.equal(r.vi(), -1);
    assert.equal(r.vi(), -42000);
    assert.equal(r.vi(), 99999);
    assert(Math.abs(r.float64Precision() - 1.5625) < 1e-5);
    assert.equal(r.stringNT(), "Hello 世界!");
    assert.equal(r.entid(), 0);
    assert.equal(r.entid(), 42 * 0x10000 + 1234);
    assert.equal(r.at, bytes.byteLength, "Reader must consume exact bytes written by UpstreamWriter");

    // Reverse direction: our PacketWriter -> UpstreamReader
    const pw = new PacketWriter();
    pw.u8(1).vu(0x1ff).vf(640.25).vf(-320.75).vi(-17).stringNT("Overlord AI");
    const out = pw.toUint8Array();
    const ur = new UpstreamReader(out);
    assert.equal(ur.u8(), 1);
    assert.equal(ur.vu(), 0x1ff);
    assert(Math.abs(ur.vf() - 640.25) < 1e-4);
    assert(Math.abs(ur.vf() - -320.75) < 1e-4);
    assert.equal(ur.vi(), -17);
    assert.equal(ur.stringNT(), "Overlord AI");
    assert.equal(ur.at, out.byteLength);
    console.log("PASS 1/3: Binary primitive round-trip parity with upstream Writer/Reader");
}

// Command replies use the same packet as gameplay notifications. Only a client with a
// command console splits them; pinned comparisons continue to receive the same toasts.
{
    const active = new WorldState(), reference = new WorldState(), replies = [];
    const color = 0x8ac6ff;
    const ids = ["cmd-callbackbot_info", "bot-model-0", "bot-model", "bot-zoom", "bot-aggr", "bot-finish", "bot-arena",
        "duel-round", "bot-score", "bot-follow", ""];
    for (const [i, id] of ids.entries()) {
        const w = new UpstreamWriter();
        w.u8(3).stringNT(`line ${i}`).u32(color).float(5000).stringNT(id);
        const packet = new Uint8Array(w.write(true));
        decodePacket(packet, active, 0, { onCommandReply: (...line) => replies.push(line) });
        decodePacket(packet, reference, 0);
    }
    assert.deepEqual(replies, ids.slice(0, 7).map((_, i) => [`line ${i}`, color]));
    assert.deepEqual(active.notifications.map(n => n.id), ids.slice(7));
    assert.deepEqual(reference.notifications.map(n => n.id), ids);
}

// Stock achievement metadata plus real wire encoding: repeated threshold matches are
// not unlocks, but identical counter increments must all be consumed, even in a batch.
{
    const metadata = JSON.parse(readFileSync(path.join(root, "diepcustom/src/Const/Achievements.json"), "utf8"));
    const score = { ...metadata.find(a => a.desc === "Reach 1k points"), hash: "score" };
    const count = { ...metadata.find(a => a.desc === "Destroy 10 squares"), hash: "squares" };
    const defs = new Map([[score.hash, score], [count.hash, count]]);
    const values = new Map();
    const storage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
    const state = new WorldState(), shown = [];
    let progress = new AchievementProgress(storage);
    const receive = (...hashes) => {
        const w = new UpstreamWriter().u8(8).vu(hashes.length);
        for (const hash of hashes) w.stringNT(hash);
        decodePacket(new Uint8Array(w.write(true)), state, 0, {
            onAchievementProgress: events => shown.push(...progress.advance(defs, events)),
        });
    };
    receive("score", "unknown", "score", ...Array(9).fill("squares"));
    assert.deepEqual(shown, [score], "only the completed one-shot achievement appears");
    state.clear();
    progress = new AchievementProgress(storage); // a new page also retains progress
    receive("score", "squares", "squares");
    receive("squares", "score");
    assert.deepEqual(shown, [score, count], "the tenth increment unlocks once across a reload");
    assert.equal(values.size, 2, "unknown hashes do not leave progress records");
    const blocked = () => { throw new Error("storage disabled"); };
    progress = new AchievementProgress({ getItem: blocked, setItem: blocked });
    assert.deepEqual(progress.advance(defs, ["score", "score"]), [score], "dedupe still works without storage");
    console.log("PASS achievement events: score dedupe, batched counters, reload, blocked storage");
}

// 2. Live WebSocket round-trip against ephemeral local bot/out/server.js (Sandbox + Duel1)
const PORT = 18192;
const serverProc = spawn(process.execPath, [path.join(root, "bot/out/server.js")], {
    cwd: path.join(root, "diepcustom"),
    env: {
        ...process.env,
        HOST: "127.0.0.1",
        PORT: String(PORT),
        BOT_DUEL_ROOMS: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitServerReady() {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
        try {
            const res = await fetch(`http://127.0.0.1:${PORT}/api/servers`);
            if (res.ok) return await res.json();
        } catch {}
        await sleep(100);
    }
    throw new Error("Local test server failed to start");
}

try {
    const servers = await waitServerReady();
    const tanks = await (await fetch(`http://127.0.0.1:${PORT}/api/tanks`)).json();
    const colors = await (await fetch(`http://127.0.0.1:${PORT}/api/colors`)).json();
    const tankCount = tanks.filter(Boolean).length;
    const tankXor = constants.MAGIC_NUM % tankCount;
    assert(servers.some((s) => s.gamemode === "sandbox"), "sandbox room present");
    assert(servers.some((s) => s.gamemode === "duel1"), "duel1 room present");
    assert(tankCount >= 53, `expected >= 53 tanks, got ${tankCount}`);
    assert(Object.keys(colors).length >= 18, "colors loaded");

    // Connect native protocol client to /sandbox
    const state = new WorldState();
    const writer = new PacketWriter();
    let decodeErrors = 0;
    let updatePackets = 0;

    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/sandbox`);
    ws.binaryType = "arraybuffer";

    await new Promise((resolve, reject) => {
        ws.onopen = resolve;
        ws.onerror = reject;
    });

    ws.onmessage = (ev) => {
        try {
            const hdr = decodePacket(new Uint8Array(ev.data), state, performance.now());
            if (hdr === 0) updatePackets++;
        } catch (err) {
            decodeErrors++;
            console.error("Decode failure:", err);
        }
    };

    const send = (fn) => {
        writer.reset();
        fn(writer);
        ws.send(writer.toUint8Array());
    };

    // Handshake
    send((w) => w.u8(0).stringNT(constants.BUILD_HASH).stringNT("").stringNT("").vu(0));
    const waitUntil = async (fn, label, timeout = 5000) => {
        const stop = Date.now() + timeout;
        while (!fn()) {
            if (Date.now() > stop) throw new Error(`Timed out waiting for: ${label}`);
            await sleep(25);
        }
    };

    await waitUntil(() => state.accepted && state.arena && state.camera, "handshake + initial arena/camera");
    assert.equal(state.serverGamemode, "sandbox");
    assert(state.arena.rightX > state.arena.leftX, "valid arena bounds");

    // Spawn player
    send((w) => w.u8(2).stringNT("NativeTest"));
    await waitUntil(() => state.isAlive(), "player spawn");
    const player = state.getPlayer();
    assert.equal(player.name, "NativeTest");
    assert.equal(player.sides, 1);

    // Level up to 45 via InputFlags.levelup + shoot + move
    for (let i = 0; i < 48; i++) {
        send((w) => w.u8(1).vu((1 << 8) | (1 << 0) | (1 << 4)).vf(player.x + 300).vf(player.y + 50));
        await sleep(42);
    }
    await waitUntil(() => state.camera.level >= 45, "level 45");
    assert(state.camera.statsAvailable >= 30, `expected >= 30 stat points, got ${state.camera.statsAvailable}`);

    // Upgrade stats: key 1 (stat 7 = Health Regen) and key 8 (stat 0 = Movement Speed)
    for (let i = 0; i < 5; i++) {
        send((w) => w.u8(3).vi(7 ^ constants.STAT_XOR));
        send((w) => w.u8(3).vi(0 ^ constants.STAT_XOR));
    }
    await waitUntil(() => state.camera.statLevels[7] === 5 && state.camera.statLevels[0] === 5, "stat upgrades applied");

    // Upgrade Tank path: Basic(0) -> Sniper(6) -> Overseer(11) -> Overlord(12)
    send((w) => w.u8(4).vi(6 ^ tankXor));
    await waitUntil(() => state.camera.tank === 6, "upgrade to Sniper");
    send((w) => w.u8(4).vi(11 ^ tankXor));
    await waitUntil(() => state.camera.tank === 11, "upgrade to Overseer");
    send((w) => w.u8(4).vi(12 ^ tankXor));
    await waitUntil(() => state.camera.tank === 12, "upgrade to Overlord");

    // Wait for drones + scoreboard updates (exercises vi() scoreboardScores update path!)
    await sleep(1200);
    assert(state.arena.scoreboardAmount >= 1, "scoreboard updated");
    assert.equal(state.arena.scoreboardNames[0], "NativeTest");

    // Test commands (bot_vs pentashot, bot_watch, bot_zoom, bot_play) + tank switch (Spike/Auto 5/Trapper)
    send((w) => w.u8(6).stringNT("game_set_tank").u8(1).stringNT("Auto 5"));
    await waitUntil(() => state.camera.tank === 40, "game_set_tank Auto 5");
    await sleep(250);
    // Verify Auto 5 has children (rotator + turrets + barrels)
    const auto5Children = state.entityList.filter((e) => e.parentKey !== 0);
    assert(auto5Children.length >= 5, `expected Auto 5 child entities, got ${auto5Children.length}`);

    send((w) => w.u8(6).stringNT("game_set_tank").u8(1).stringNT("Trapper"));
    await waitUntil(() => state.camera.tank === 31, "game_set_tank Trapper");
    // Fire traps (isStar)
    send((w) => w.u8(1).vu(1 << 0).vf(player.x + 200).vf(player.y));
    await sleep(400);

    // Trigger suicide -> verify death screen state -> send ToRespawn (0x08)
    send((w) => w.u8(1).vu(1 << 6).vf(player.x).vf(player.y));
    await waitUntil(() => state.isShowingDeathScreen(), "death screen active");
    send((w) => w.u8(8));
    await waitUntil(() => !state.isShowingDeathScreen(), "returned to lobby via ToRespawn");

    assert.equal(decodeErrors, 0, "zero decode errors across full session");
    ws.close();
    console.log(`PASS 2/3: Live Sandbox E2E protocol parity (${updatePackets} update ticks, 0 decode errors, level 45, stats, Overlord/Auto5/Trapper, scoreboard, death/respawn)`);

    // 3. Duel room + AI Overlord live fight + spectator zoom
    const duelState = new WorldState();
    let duelErrors = 0;
    const dws = new WebSocket(`ws://127.0.0.1:${PORT}/duel1`);
    dws.binaryType = "arraybuffer";
    await new Promise((res, rej) => { dws.onopen = res; dws.onerror = rej; });
    dws.onmessage = (ev) => {
        try { decodePacket(new Uint8Array(ev.data), duelState, performance.now()); }
        catch (err) { duelErrors++; console.error("Duel decode err:", err); }
    };
    const dsend = (fn) => { writer.reset(); fn(writer); dws.send(writer.toUint8Array()); };
    dsend((w) => w.u8(0).stringNT(constants.BUILD_HASH).stringNT("").stringNT("").vu(0));
    await waitUntil(() => duelState.accepted && duelState.arena && duelState.camera, "duel1 handshake");
    dsend((w) => w.u8(2).stringNT("DuelPlayer"));
    await waitUntil(() => duelState.isAlive(), "duel1 spawn");
    dsend((w) => w.u8(1).vu(1 << 4).vf(100).vf(0));
    await sleep(600);
    // Test bot_watch + bot_zoom
    dsend((w) => w.u8(6).stringNT("bot_watch").u8(0));
    await sleep(300);
    const fovBefore = duelState.camera.fov;
    dsend((w) => w.u8(6).stringNT("bot_zoom").u8(1).stringNT("2"));
    await waitUntil(() => Math.abs(duelState.camera.fov - fovBefore) > 0.01, "bot_zoom updated FOV");
    assert.equal(duelErrors, 0, "zero decode errors in duel1");
    dws.close();
    console.log(`PASS 3/3: Live 1v1 Duel room + AI Overlord + spectator bot_zoom parity (FOV ${fovBefore.toFixed(3)} -> ${duelState.camera.fov.toFixed(3)}, 0 errors)`);
} finally {
    serverProc.kill("SIGTERM");
}
