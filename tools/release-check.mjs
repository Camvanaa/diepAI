// Read-only release probe: catalog, room capabilities, default model and optional public frontend.
// node tools/release-check.mjs http://127.0.0.1:8091 main|sh [FRONTEND_URL]
import assert from "node:assert/strict";

const [base, site, frontend] = process.argv.slice(2);
assert(base && ["main", "sh"].includes(site), "usage: release-check.mjs BACKEND_URL main|sh [FRONTEND_URL]");
const LIBRARY = ["680EMAv5", "690M", "Cw40", "Cwarm2", "NGs1", "R4grus1", "R5cw22", "R5cw42", "R5r4s1"];
const BUILD = "6f59094d60f98fafc14371671d3ff31ef4d75d9e";
const nt = s => Buffer.from(`${s}\0`);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function get(path, origin = base) {
    const response = await fetch(new URL(path, origin), { signal: AbortSignal.timeout(10000), cache: "no-store" });
    assert(response.ok, `${path}: HTTP ${response.status}`);
    return response;
}

async function connect(room, chat = false) {
    const url = new URL(`/${room}`, base);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    const lines = [];
    let accepted = false, ready = false, closed = false;
    const send = (header, ...parts) => ws.send(Buffer.concat([Buffer.from([header]), ...parts]));
    ws.onopen = () => send(0, nt(BUILD), nt(""), ...(chat ? [nt(""), nt(""), nt("diepai.chat.v1")] : []));
    ws.onclose = () => { closed = true; };
    ws.onmessage = ({ data }) => {
        const bytes = Buffer.from(data);
        if (bytes[0] === 7) accepted = true;
        if (bytes[0] === 0xf0 && bytes[1] === 0) ready = true;
        if (bytes[0] === 3) lines.push(bytes.toString("utf8", 1, bytes.indexOf(0, 1)));
    };
    const wait = async (read, label) => {
        const deadline = Date.now() + 10000;
        while (!read()) {
            if (closed || Date.now() >= deadline) throw new Error(`${room}: ${label}; ${lines.slice(-3).join(" | ")}`);
            await pause(25);
        }
    };
    try {
        await wait(() => accepted && (!chat || ready), "handshake");
    } catch (error) {
        ws.close();
        throw error;
    }
    return {
        ws, lines, wait,
        command(id, ...args) {
            lines.length = 0;
            send(6, nt(id), Buffer.from([args.length]), ...args.map(nt));
        },
    };
}

const rooms = (await (await get("/api/servers")).json()).map(room => room.gamemode);
for (const room of ["ffa", "sandbox", "duel1", "duel2", "duel3"]) assert(rooms.includes(room), `missing ${room}`);
assert.equal(rooms.includes("spec"), site === "sh", "Spec room setting preserved");
const tanks = await (await get("/api/tanks")).json();
assert.equal(tanks.filter(Boolean).length, 76);
assert.deepEqual(tanks.filter(tank => tank?.sandboxOnly).map(tank => tank.id), Array.from({ length: 22 }, (_, i) => 56 + i));
assert.equal(tanks[77].name, "Split Shot");
assert.ok(tanks[3].sandboxUpgrades.includes(77) && !tanks[3].upgrades.includes(77));
assert.equal(tanks[76].name, "Harasser");
assert.ok(tanks[9].sandboxUpgrades.includes(76) && !tanks[9].upgrades.includes(76));
assert.equal(tanks[75].name, "Glider");
assert.ok(tanks[10].sandboxUpgrades.includes(75) && !tanks[10].upgrades.includes(75));
assert.equal(tanks[74].name, "Star");
assert.equal(tanks[74].flags.canClaimTriangles, true);
assert.deepEqual(tanks[36].upgrades, [38, 50, 51]);
assert.deepEqual(tanks[36].sandboxUpgrades, [38, 50, 51, 56, 64, 74]);
assert.equal(tanks[33].maxHealth, 122);
assert.equal(tanks[61].stats[3].name, "Flame Duration");
assert.equal(tanks[61].barrels[0].bullet.rangeFactor, 1.2);
assert.equal(tanks[50].postAddon, "autotwinsmasher");

if (site === "sh") {
    const chat = await connect("sandbox", true);
    chat.ws.close();
}
let defaults = 0;
for (const room of ["duel1", "duel2", "duel3"]) {
    const client = await connect(room);
    try {
        client.command("bot_model");
        await client.wait(() => client.lines.some(line => line.startsWith("AI model now:")), "model notice");
        const current = client.lines.find(line => line.startsWith("AI model now:"));
        if (!current.includes("(default)")) continue; // Do not change a player's selected model.
        assert(current.includes("NGs1 (default)"), current);
        defaults++;
        client.command("bot_me", "models");
        const expected = `可用驾驶模型：default, ${site === "sh" ? "latest, " : ""}${LIBRARY.join(", ")}。自己：手动`;
        await client.wait(() => client.lines.includes(expected), "unchanged model library");
        client.command("bot_me", "star");
        await client.wait(() => client.lines.some(line => line.includes("only available in Sandbox")), "Sandbox-only restriction");
    } finally {
        client.ws.close();
    }
}
assert(defaults > 0, "no default room to verify");

if (frontend) {
    const html = await (await get("/", frontend)).text();
    assert(html.includes("#arena-hud"), "DOM HUD style missing");
    const app = await (await get("/app.js", frontend)).text();
    assert(app.includes("drawMinimapView") && app.includes("drawLandmine") && app.includes("evalGaugeFill")
        && !app.includes("drawLandmineOutline"), "integrated client missing");
    for (const path of ["/mix/", "/static/", "/mix/config.js", "/loader.js"]) await get(path, frontend);
}
console.log(`PASS ${site}: 76 tanks, Sandbox-only Star, Glider, Harasser and Split Shot, NGs1 default (${defaults} rooms), unchanged model library${site === "sh" ? ", chat/Spec preserved" : ""}${frontend ? ", Native/mix/WASM HTTP checks" : ""}`);
