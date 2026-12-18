// End-to-end Headless Chrome verification + visual screenshot capture + Canvas 2D performance benchmark.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const shotDir = process.argv[2] || "/tmp/diep-native-shots";
fs.mkdirSync(shotDir, { recursive: true });

const BACKEND_PORT = 18193;
const PROXY_PORT = 18183;
const CDP_PORT = 19223;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 1. Start ephemeral backend + native dev proxy
const backend = spawn(process.execPath, [path.join(root, "bot/out/server.js")], {
    cwd: path.join(root, "diepcustom"),
    env: { ...process.env, HOST: "127.0.0.1", PORT: String(BACKEND_PORT), BOT_DUEL_ROOMS: "1" },
    stdio: ["ignore", "pipe", "pipe"],
});
const proxy = spawn(process.execPath, [path.join(root, "client/dev-proxy.mjs"), String(PROXY_PORT), String(BACKEND_PORT)], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
});

async function waitHttp(url, timeout = 8000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
        try {
            const r = await fetch(url);
            if (r.ok) return r;
        } catch {}
        await sleep(100);
    }
    throw new Error(`Timed out waiting for ${url}`);
}

let chrome;
try {
    await waitHttp(`http://127.0.0.1:${BACKEND_PORT}/api/servers`);
    await waitHttp(`http://127.0.0.1:${PROXY_PORT}/index.html`);

    // 2. Launch headless Chrome
    chrome = spawn(
        "/usr/bin/google-chrome",
        [
            "--headless=new",
            "--disable-gpu",
            "--no-sandbox",
            "--disable-dev-shm-usage",
            "--window-size=1920,1080",
            `--remote-debugging-port=${CDP_PORT}`,
            "about:blank",
        ],
        { stdio: ["ignore", "pipe", "pipe"] }
    );

    const targetsRes = await waitHttp(`http://127.0.0.1:${CDP_PORT}/json/list`, 10000);
    const targets = await targetsRes.json();
    const pageTarget = targets.find((t) => t.type === "page");
    assert(pageTarget && pageTarget.webSocketDebuggerUrl, "Chrome CDP page target found");

    // Minimal zero-dep CDP client over Node 22 WebSocket
    const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

    let msgId = 1;
    const pending = new Map();
    const requests = [];
    const jsErrors = [];
    const consoleErrors = [];

    ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.id && pending.has(msg.id)) {
            const { res, rej } = pending.get(msg.id);
            pending.delete(msg.id);
            if (msg.error) rej(new Error(msg.error.message));
            else res(msg.result);
        } else if (msg.method === "Network.requestWillBeSent") {
            requests.push(msg.params.request.url);
        } else if (msg.method === "Runtime.exceptionThrown") {
            jsErrors.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text || "exception");
        } else if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
            consoleErrors.push(msg.params.args.map((a) => a.value ?? a.description).join(" "));
        }
    };

    const send = (method, params = {}) =>
        new Promise((res, rej) => {
            const id = msgId++;
            pending.set(id, { res, rej });
            ws.send(JSON.stringify({ id, method, params }));
        });

    const evalJs = async (expression) => {
        const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ": " + JSON.stringify(r.exceptionDetails.exception));
        return r.result?.value;
    };

    const screenshot = async (name) => {
        const { data } = await send("Page.captureScreenshot", { format: "png" });
        const out = path.join(shotDir, name);
        fs.writeFileSync(out, Buffer.from(data, "base64"));
        return out;
    };

    await send("Emulation.setDeviceMetricsOverride", {
        width: 1920,
        height: 1080,
        deviceScaleFactor: 1,
        mobile: false,
    });
    await send("Network.enable");
    await send("Runtime.enable");
    await send("Page.enable");

    // Navigate to native client (Sandbox with perf HUD enabled)
    await send("Page.navigate", { url: `http://127.0.0.1:${PROXY_PORT}/?mode=sandbox&perf=1` });

    // Wait for WebSocket handshake & initial arena render
    for (let i = 0; i < 60; i++) {
        const ready = await evalJs(`Boolean(window.__DIEP_NATIVE__?.net?.state?.accepted && window.__DIEP_NATIVE__?.net?.state?.arena)`);
        if (ready) break;
        await sleep(100);
    }
    const accepted = await evalJs(`window.__DIEP_NATIVE__.net.state.accepted`);
    assert.equal(accepted, true, "Browser native client connected and accepted");

    await sleep(400);
    await screenshot("01-lobby.png");

    // Verify ZERO external requests and ZERO wasm requests!
    const externalReqs = requests.filter((u) => !u.startsWith(`http://127.0.0.1:${PROXY_PORT}/`) && !u.startsWith(`ws://127.0.0.1:${PROXY_PORT}/`) && u !== "about:blank");
    const wasmReqs = requests.filter((u) => /\.wasm/i.test(u));
    assert.equal(externalReqs.length, 0, `Unexpected external requests: ${externalReqs.join(", ")}`);
    assert.equal(wasmReqs.length, 0, `Unexpected wasm requests: ${wasmReqs.join(", ")}`);
    console.log(`PASS Network Isolation: ${requests.length} requests, 0 external domains, 0 WASM`);

    // A composition-confirming Enter must not submit the native name field.
    await evalJs(`(() => {
        const name = document.querySelector('#arena-hud input[aria-label=Nickname]');
        name.focus();
        name.value = 'NativeHero';
        name.dispatchEvent(new KeyboardEvent('keydown', { code: 'Enter', key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
    })()`);
    await sleep(120);
    assert.equal(await evalJs(`window.__DIEP_NATIVE__.net.state.isAlive()`), false, 'IME confirmation does not spawn');
    await evalJs(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { code: 'Enter', key: 'Enter', bubbles: true, cancelable: true }))`);
    for (let i = 0; i < 40; i++) {
        if (await evalJs(`window.__DIEP_NATIVE__.net.state.isAlive()`)) break;
        await sleep(50);
    }
    assert.equal(await evalJs(`window.__DIEP_NATIVE__.net.state.isAlive()`), true, "Player spawned");

    // A numeric stat key with no points must not be queued as a pre-upgrade. Otherwise
    // the pending queue keeps the empty/disabled stat menu open indefinitely.
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "8", code: "Digit8", windowsVirtualKeyCode: 56, nativeVirtualKeyCode: 56 });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "8", code: "Digit8", windowsVirtualKeyCode: 56, nativeVirtualKeyCode: 56 });
    await sleep(100);
    const noPointStat = await evalJs(`({
        available: window.__DIEP_NATIVE__.net.state.camera.statsAvailable,
        queued: window.__DIEP_NATIVE__.input.statQueue.length,
        menuOpen: document.querySelector('#arena-hud .ah-stats').classList.contains('is-open'),
    })`);
    assert.equal(noPointStat.available, 0, `Fixture should have no stat points: ${JSON.stringify(noPointStat)}`);
    assert.equal(noPointStat.queued, 0, `Unavailable numeric allocation must not queue: ${JSON.stringify(noPointStat)}`);
    assert.equal(noPointStat.menuOpen, false, `Empty stat menu should close: ${JSON.stringify(noPointStat)}`);

    // Measure first-frame local aim before spawning a combat bot that can end this life.
    assert.equal(jsErrors.length, 0, `No rendering errors after spawn: ${JSON.stringify(jsErrors)}`);
    const aimCheck = await evalJs(`(async () => {
        const { renderer, net, input } = window.__DIEP_NATIVE__;
        const nextFrame = () => new Promise(r => requestAnimationFrame(r));
        await nextFrame();
        input.mouseScreenY = renderer.viewH / 2;
        input.mouseScreenX = renderer.viewW * .85;
        await nextFrame();
        const angleRight = net.state.getPlayer()?.worldAngle ?? 999;
        input.mouseScreenX = renderer.viewW * .15;
        await nextFrame();
        return { angleRight, angleLeft: net.state.getPlayer()?.worldAngle ?? 999 };
    })()`);
    assert(Math.abs(aimCheck.angleRight) < 0.05, `0ms aim right expected ~0, got ${aimCheck.angleRight}`);
    assert(Math.abs(Math.abs(aimCheck.angleLeft) - Math.PI) < 0.05, `0ms aim left expected ~pi, got ${aimCheck.angleLeft}`);

    // Level 45 Tank -> capture Upgrade Cards + 8-Stat Upgrade Panel!
    await evalJs(`
        window.input.execute("game_set_level 45");
        window.input.execute("ren_minimap_viewport true");
        window.input.execute("ren_raw_health_values true");
    `);
    await sleep(300);
    // Spend partial stats so both filled segments and remaining xN points show cleanly
    await evalJs(`
        const n = window.__DIEP_NATIVE__.net;
        for (let i = 0; i < 5; i++) { n.sendStatUpgrade(4); n.sendStatUpgrade(3); n.sendStatUpgrade(2); n.sendStatUpgrade(1); }
        n.sendStatUpgrade(0); n.sendStatUpgrade(0);
    `);
    await sleep(300);
    await screenshot("02-lv45-upgrades-stats.png");

    // Switch to Overlord + spawn scripted enemy Pentashot + shoot to break spawn shield!
    await evalJs(`
        window.input.execute("game_set_tank Overlord");
        window.input.execute("bot_vs pentashot hi");
        window.__DIEP_NATIVE__.input.autoFire = true;
    `);
    await sleep(900);
    await evalJs(`window.__DIEP_NATIVE__.input.autoFire = false;`);
    await screenshot("03-overlord-gameplay.png");

    await evalJs(`
        window.input.execute('game_set_tank Trapper');
        window.__DIEP_NATIVE__.input.mouseScreenX = 1400;
        window.__DIEP_NATIVE__.input.mouseScreenY = 540;
        window.__DIEP_NATIVE__.input.autoFire = true;
    `);
    await sleep(300);
    await evalJs(`window.__DIEP_NATIVE__.input.autoFire = false;`);
    await screenshot("05-trapper-gameplay.png");

    // Test quoted tank name ("Auto 5") + Console open
    await evalJs(`
        window.input.execute('game_set_tank "Auto 5"');
        window.__DIEP_NATIVE__.console.setOpen(true);
        window.input.execute("help");
    `);
    await sleep(350);
    const auto5TankId = await evalJs(`window.__DIEP_NATIVE__.net.state.camera.tank`);
    assert.equal(auto5TankId, 40, "Quoted command game_set_tank \"Auto 5\" worked");
    await screenshot("04-auto5-console.png");
    await evalJs(`window.__DIEP_NATIVE__.console.setOpen(false);`);

    // Verify steady-state TextCache reuse and jitter-free interpolation.
    const feelCheck = await evalJs(`(async () => {
        const { renderer, net } = window.__DIEP_NATIVE__;
        const nextFrame = () => new Promise(r => requestAnimationFrame(r));
        // Warmup a couple frames
        for (let i = 0; i < 6; i++) await nextFrame();
        const missesStart = renderer.textCache.misses;
        for (let i = 0; i < 30; i++) await nextFrame();
        const missesDuring30Frames = renderer.textCache.misses - missesStart;

        // Test exact WASM 100ms InterpFloat monotonicity under jittery 25ms/60ms/20ms/55ms arrival!
        const StateCtor = net.state.constructor;
        const st = new StateCtor();
        const ent = st.acquireEntity(1 * 0x10000 + 50, (1 << 3) | (1 << 10) | (1 << 11), 10, 0);
        ent.x = 0; ent.y = 0; ent.sides = 1; ent.size = 30;
        ent.initInterp(0);
        st.tick = 10;
        // Feed 10 ticks at constant velocity +20/tick (every 40ms)
        let simT = 0;
        for (let tk = 11; tk <= 20; tk++) {
            simT += 40;
            ent.updateX((tk - 10) * 20, simT);
            st.tick = tk;
        }
        const testRenderer = new renderer.constructor(renderer.palette, renderer.textCache);
        const xs = [];
        const baseT = simT;
        for (let f = 0; f < 30; f++) {
            const nowF = baseT + f * 16.6;
            // Simulate jittery server tick advance every ~2-3 frames
            if (f === 2 || f === 6 || f === 7 || f === 11 || f === 13 || f === 17) {
                st.tick++;
                ent.updateX((st.tick - 10) * 20, nowF);
            }
            testRenderer.prepareFrame(st, 1920, 1080, nowF, 0.0166);
            xs.push(ent.worldX);
        }
        let backwardSnaps = 0;
        let maxStep = 0;
        for (let i = 1; i < xs.length; i++) {
            const dx = xs[i] - xs[i - 1];
            if (dx < -0.01) backwardSnaps++;
            if (dx > maxStep) maxStep = dx;
        }

        // Test WASM net_predict_movement A -> D reversal under 40ms RTT: verify ZERO backward velocity jerk!
        const predSt = new StateCtor();
        const predCam = predSt.acquireEntity(1 * 0x10000 + 2, (1 << 9), 1, 1000);
        const predP = predSt.acquireEntity(1 * 0x10000 + 3, (1 << 3) | (1 << 10) | (1 << 11), 1, 1000);
        predCam.playerKey = predP.key; predCam.movementSpeed = 3.0; predCam.cameraFlags = 0;
        predP.x = 0; predP.y = 0; predP.sides = 1; predP.size = 50; predP.opacity = 1;
        predP.initInterp(1000);
        predSt.tick = 1;
        const pred = new renderer.predictor.constructor();
        // Hold Left (flag 1<<2) for 12 frames (~200ms), server stepping left
        let simNow = 1000;
        let srvX = 0, srvVx = 0;
        for (let f = 0; f < 12; f++) {
            simNow += 16.6;
            if (f % 2 === 1) {
                srvVx = srvVx * 0.9 - 3.0;
                srvX += srvVx;
                predSt.tick++;
                predP.updateX(Math.trunc(srvX), simNow);
            }
            pred.step(predSt, predP, 1 << 2, 40, simNow, 0.0166);
        }
        // Now reverse to Right (1<<4); 1 stale server tick still moving Left arrives at +16.6ms!
        let reversalGlitch = 0;
        let prevPredVx = pred.vx;
        for (let f = 0; f < 6; f++) {
            simNow += 16.6;
            if (f === 1) {
                // Stale server tick from BEFORE the reversal (still moving Left!)
                srvVx = srvVx * 0.9 - 3.0;
                srvX += srvVx;
                predSt.tick++;
                predP.updateX(Math.trunc(srvX), simNow);
            } else if (f === 3 || f === 5) {
                // Server now processed Right!
                srvVx = srvVx * 0.9 + 3.0;
                srvX += srvVx;
                predSt.tick++;
                predP.updateX(Math.trunc(srvX), simNow);
            }
            pred.step(predSt, predP, 1 << 4, 40, simNow, 0.0166);
            // Velocity should monotonically increase toward right (never jerk backward left!)
            if (pred.vx < prevPredVx - 1.5) reversalGlitch++;
            prevPredVx = pred.vx;
        }

        return { missesDuring30Frames, backwardSnaps, maxStep: Number(maxStep.toFixed(2)), reversalGlitch };
    })()`);
    // Allow <=4 misses across 30 frames for legitimate 1Hz scoreboard score increments during live Auto 5 shooting
    // (before fixing perf HUD churn, 30 frames caused ~60 misses!)
    assert(feelCheck.missesDuring30Frames <= 4, `TextCache should not churn per frame with perf HUD on, got ${feelCheck.missesDuring30Frames} misses in 30 frames`);
    assert.equal(feelCheck.backwardSnaps, 0, `PLL interpolation must have 0 backward snaps under jitter, got ${feelCheck.backwardSnaps}`);
    assert.equal(feelCheck.reversalGlitch, 0, `A->D reversal predictor must have 0 backward velocity jerks on stale tick, got ${feelCheck.reversalGlitch}`);
    console.log("PASS Game-Feel & Jitter Checks:", JSON.stringify({ ...aimCheck, ...feelCheck }));

    // Successive blits from the shared scratch bitmap must survive both clears and resizes.
    const counterPixels = await evalJs(`(() => {
        const Cache = window.__DIEP_NATIVE__.renderer.textCache.constructor;
        const paint = (dpr, transient) => {
            const c = document.createElement('canvas');
            c.width = 192 * dpr; c.height = 48 * dpr;
            const ctx = c.getContext('2d', {willReadFrequently:true});
            const cache = new Cache();
            for (const [i, text] of ['111', '102', '12.2k', '100.0', '三角'].entries()) {
                const { canvas, width, height } = cache.getWorldText(text, 18, dpr / 2, '#ffffff', '#555555', transient);
                ctx.globalAlpha = .7;
                ctx.drawImage(canvas, (7.25 + 35 * i) * dpr, 11.5 * dpr, width, height);
            }
            return ctx.getImageData(0, 0, c.width, c.height).data;
        };
        return [1, 2].map(dpr => {
            const cached = paint(dpr, false), scratch = paint(dpr, true);
            let painted = 0, differing = 0;
            for (let i = 0; i < cached.length; i += 4) {
                if (cached[i + 3]) painted++;
                if (cached[i] !== scratch[i] || cached[i + 1] !== scratch[i + 1] ||
                    cached[i + 2] !== scratch[i + 2] || cached[i + 3] !== scratch[i + 3]) differing++;
            }
            return { dpr, painted, differing };
        });
    })()`);
    assert(counterPixels.every(({ painted, differing }) => painted > 0 && differing === 0), JSON.stringify(counterPixels));
    console.log('PASS World text scratch/cached pixel parity at DPR 1 and 2');

    // Sample interiors, not antialiased edges: nested alpha, an upper part above a zero-alpha
    // body, the full barrel tip, and the same pixels after shrinking the reused surface.
    const entityPixels = await evalJs(`(() => {
        const { renderer, net } = window.__DIEP_NATIVE__;
        const palette = new renderer.palette.constructor();
        palette.loadMap({2: 0xf14e54, 4: 0xbf7ff5, 6: 0x8aff69, 7: 0x00b2e1});
        const world = new renderer.constructor(palette, renderer.textCache);
        world.config.showGrid = false;
        const state = new net.state.constructor();
        const shape = (key, props) => {
            const part = state.acquireEntity(65536 + key, (1<<0) | (1<<3) | (1<<10) | (1<<11), 1, 100);
            Object.assign(part, { styleFlags: 1, color: 2, opacity: 1, sides: 2, size: 28, width: 28, borderWidth: 0 }, props);
            part.initInterp(100);
            return part;
        };
        const body = shape(1, { sides: 1, size: 36, opacity: .5 });
        const barrel = shape(2, { parentKey: body.key, x: 111, size: 218, width: 36, color: 4 });
        shape(3, { parentKey: body.key, x: 22, styleFlags: 65, color: 6, opacity: .8 });
        const zero = shape(4, { x: -95, opacity: 0 });
        shape(5, { parentKey: zero.key, x: -36, styleFlags: 65, color: 6, opacity: .8 });
        const nested = shape(6, { parentKey: body.key, x: 110, y: 64, color: 7, opacity: .25 });
        shape(7, { parentKey: nested.key, x: 17, width: 20, color: 4 });
        const results = [];
        for (const dpr of [1, 2]) {
            const canvas = document.createElement('canvas');
            canvas.width = 960 * dpr;
            canvas.height = 540 * dpr;
            const ctx = canvas.getContext('2d', {willReadFrequently:true});
            const read = (x, y) => {
                const p = {x:0, y:0};
                world.worldToScreen(x,y,p);
                return Array.from(ctx.getImageData(Math.round(p.x*dpr),Math.round(p.y*dpr),1,1).data);
            };
            world.render(ctx, state, 960, 540, dpr, 200, 1/60);
            const pixels = { dpr, tip: read(195,0), body: read(-18,0), upper: read(22,0), zero: read(-95,0),
                aboveZero: read(-131,0), nested: read(110,64), nestedBarrel: read(133,64) };
            barrel.updateSize(100, 200);
            world.render(ctx, state, 960, 540, dpr, 400, 1/60);
            pixels.afterShrink = read(195,0);
            barrel.updateSize(218, 400);
            // Complete the size change before rendering the second DPR's first frame.
            barrel.initInterp(100);
            results.push(pixels);
        }
        return results;
    })()`);
    const bg = [205, 205, 205], red = [241, 78, 84], purple = [191, 127, 245], green = [138, 255, 105], blue = [0, 178, 225];
    const over = (dst, src, alpha) => dst.map((c, i) => Math.round(c * (1 - alpha) + src[i] * alpha));
    const expectedPixels = { tip: over(bg, purple, .5), body: over(bg, red, .5), upper: over(over(bg, red, .5), green, .8),
        zero: bg, aboveZero: over(bg, green, .8), nested: over(bg, blue, .125), nestedBarrel: over(bg, purple, .125), afterShrink: bg };
    for (const pixels of entityPixels) {
        for (const [name, color] of Object.entries(expectedPixels)) {
            assert(pixels[name][3] === 255 && color.every((c, i) => Math.abs(pixels[name][i] - c) <= 2),
                `DPR ${pixels.dpr} entity ${name}: expected ${color}, got ${pixels[name]}`);
        }
    }
    console.log('PASS Nested entity alpha and reused layer pixels at DPR 1 and 2');


    // 3. Real Chrome Canvas 2D Render Performance Benchmark (1920x1080, real rAF pacing)
    // Inject synthetic dense entity counts (100, 300, 600, 1000) directly into a separate WorldState
    // and benchmark renderer.render() + hud.render() on real rAF ticks so Skia flushes 1 frame at a time.
    const perfResult = await evalJs(`(async () => {
        const { renderer, hud, net } = window.__DIEP_NATIVE__;
        const canvas = document.getElementById("canvas");
        const ctx = canvas.getContext("2d", { alpha: false });
        const nextFrame = () => new Promise(r => requestAnimationFrame(r));

        function makeStressState(total) {
            const StateCtor = net.state.constructor;
            const st = new StateCtor();
            const nowInit = performance.now() - 1000;
            const arena = st.acquireEntity(1 * 0x10000 + 1, (1 << 7), 100, nowInit);
            arena.leftX = -4000; arena.rightX = 4000; arena.topY = -4000; arena.bottomY = 4000;
            arena.scoreboardAmount = 8;
            for (let i = 0; i < 8; i++) {
                arena.scoreboardNames[i] = "Player_" + (i + 1);
                arena.scoreboardScores[i] = (10 - i) * 12500;
                arena.scoreboardColors[i] = 13;
                arena.scoreboardTanks[i] = 12;
            }
            const cam = st.acquireEntity(1 * 0x10000 + 2, (1 << 9), 100, nowInit);
            cam.cameraX = 0; cam.cameraY = 0; cam.fov = 0.4; cam.level = 45; cam.tank = 12;
            cam.cameraFlags = 1; // usesCameraCoords
            cam.statsAvailable = 5;
            for (let i = 0; i < 8; i++) { cam.statLimits[i] = 7; cam.statLevels[i] = 3; cam.statNames[i] = "Stat " + i; }

            let nextId = 10;
            for (let i = 0; i < total; i++) {
                const isTank = i % 10 === 0;
                const mask = (1 << 0) | (1 << 3) | (1 << 4) | (1 << 10) | (1 << 11) | (isTank ? (1 << 8) : 0);
                const e = st.acquireEntity(1 * 0x10000 + nextId++, mask, 100, nowInit);
                e.x = ((i * 211) % 4400) - 2200;
                e.y = ((i * 157) % 2400) - 1200;
                e.angle = (i * 0.43) % 6.28;
                e.sides = isTank ? 1 : (i % 5 === 0 ? 3 : i % 5 === 1 ? 4 : i % 5 === 2 ? 5 : 1);
                e.size = isTank ? 55 : 22 + (i % 25);
                e.color = (i % 16) + 2;
                e.borderWidth = 7.5;
                e.opacity = 1;
                e.zIndex = i;
                e.maxHealth = 100;
                e.health = i % 3 === 0 ? 60 : 100;
                if (isTank) e.name = "Bot_" + i;
                e.initInterp(nowInit);
                if (isTank) {
                    for (let b = 0; b < 4; b++) {
                        const br = st.acquireEntity(1 * 0x10000 + nextId++, (1 << 0) | (1 << 2) | (1 << 3) | (1 << 10) | (1 << 11), 100, nowInit);
                        br.parentKey = e.key;
                        const a = b * Math.PI * 0.5;
                        br.x = Math.cos(a) * 35; br.y = Math.sin(a) * 35; br.angle = a;
                        br.sides = 2; br.size = 70; br.width = 42; br.physFlags = 1;
                        br.color = 1; br.borderWidth = 7.5; br.opacity = 1; br.zIndex = i;
                        br.initInterp(nowInit);
                    }
                }
            }
            st.tick = 100;
            st.lastUpdateTime = performance.now();
            return st;
        }

        const results = [];
        for (const count of [100, 300, 600, 1000]) {
            const st = makeStressState(count);
            renderer.resetCamera();
            renderer.config.rawHealthValues = false;
            // Warmup 5 real rAF frames
            for (let f = 0; f < 5; f++) {
                const now = await nextFrame();
                renderer.render(ctx, st, 1920, 1080, 1, now, 0.0166);
                hud.render(ctx, st, 1920, 1080, 1, now, 0.0166);
            }
            const FRAMES = 25;
            const ms = [];
            for (let f = 0; f < FRAMES; f++) {
                const now = await nextFrame();
                const t0 = performance.now();
                renderer.render(ctx, st, 1920, 1080, 1, now, 0.0166);
                hud.render(ctx, st, 1920, 1080, 1, now, 0.0166);
                ms.push(performance.now() - t0);
            }
            ms.sort((a, b) => a - b);
            const avg = ms.reduce((a, b) => a + b, 0) / FRAMES;
            results.push({
                roots: count,
                totalDrawn: renderer.perf.visibleEntities,
                avgMs: Number(avg.toFixed(2)),
                p50Ms: Number(ms[Math.floor(FRAMES * 0.5)].toFixed(2)),
                p95Ms: Number(ms[Math.floor(FRAMES * 0.95)].toFixed(2)),
                theoreticalFps: Math.round(1000 / Math.max(0.1, avg)),
            });
        }

        // Legacy WASM runASMConst JS-trampoline overhead alone
        const heapU8 = new Uint8Array(65536);
        const heap32 = new Int32Array(heapU8.buffer);
        const heapF64 = new Float64Array(heapU8.buffer);
        heapU8[64] = 105; heapU8[65] = 105; heapU8[66] = 105; heapU8[67] = 0;
        const asmMap = { 13414: "setFill" };
        const fakeCtx = { fillStyle: "", strokeStyle: "" };
        const asmImpl = { setFill: (c, r, g, b) => { fakeCtx.fillStyle = "rgb(" + r + "," + g + "," + b + ")"; } };
        const runASMConst = (code, sigPtr, argbuf) => {
            const args = [];
            let ch;
            argbuf >>= 2;
            while ((ch = heapU8[sigPtr++])) {
                const dbl = ch < 105;
                if (dbl && argbuf & 1) argbuf++;
                args.push(dbl ? heapF64[argbuf++ >> 1] : heap32[argbuf]);
                ++argbuf;
            }
            return asmImpl[asmMap[code]].apply(null, args);
        };
        const CALLS = 600 * 9;
        for (let w = 0; w < 20; w++) for (let i = 0; i < CALLS; i++) runASMConst(13414, 64, 128);
        const tA = performance.now();
        for (let f = 0; f < 100; f++) for (let i = 0; i < CALLS; i++) runASMConst(13414, 64, 128);
        const asmBridgeMsPerFrame = Number(((performance.now() - tA) / 100).toFixed(2));

        return { results, asmBridgeMsPerFrame };
    })()`);

    // Compare cropped HUD bands to the prior full-surface pipeline, using the same drawing routines.
    // The reference canvas HUD now runs only in the comparison layer, so check it there.
    await send("Page.navigate", { url: `http://127.0.0.1:${PROXY_PORT}/mix/` });
    for (let i = 0; i < 80; i++) {
        if (await evalJs(`Boolean(document.querySelector('#native-layer')?.contentWindow?.__DIEP_NATIVE__?.hud?.drawBaseHud)`)) break;
        await sleep(100);
    }
    // A fresh frame must not switch from a fallback face to Ubuntu between the two draws.
    await evalJs(`document.querySelector('#native-layer').contentWindow.document.fonts.load('700 20px Ubuntu').then(f => f.length)`);
    const hudSurfaces = await evalJs(`(() => {
        const layer = document.querySelector('#native-layer').contentWindow;
        const { renderer, hud: comparisonHud, net } = layer.__DIEP_NATIVE__;
        // Same class in its interactive configuration, as the standalone page used it before.
        const holder = layer.document.createElement('div');
        holder.append(layer.document.createElement('canvas'));
        const hud = new comparisonHud.constructor(holder.firstChild, net, renderer, renderer.palette, renderer.textCache, undefined, true);
        const uiScale = renderer.uiScale;
        const makeContext = (w, h) => {
            const c = layer.document.createElement('canvas'); // fonts are per document
            c.width = w; c.height = h;
            return c.getContext('2d', {willReadFrequently:true});
        };
        const out = [];
        try {
            for (const [w, h, dpr, rows, notes] of [[1280,720,1,1], [1280,720,2,1], [959,541,1.25,4], [380,650,2,10], [270,240,2,10], [1280,720,2,1,7]]) {
                const st = new net.state.constructor();
                const arena = st.acquireEntity(65537, 1<<7, 1, 0);
                Object.assign(arena, { leftX:-1000, rightX:1000, topY:-1000, bottomY:1000 });
                st.globalPlayerCount = 12;
                const cam = st.acquireEntity(65538, 1<<9, 1, 0);
                const player = st.acquireEntity(65539, 1<<8, 1, 0);
                cam.playerKey = player.key;
                cam.cameraScore = hud.displayScore;
                cam.levelbarMax = 100;
                cam.levelbarProgress = 100 * hud.displayLevelProgress;
                cam.level = 45;
                cam.tank = 0;
                player.name = 'WWWWWW百合 ▷';
                arena.scoreboardAmount = rows;
                for (let i = 0; i < rows; i++) {
                    arena.scoreboardScores[i] = (rows-i) * 100;
                    arena.scoreboardNames[i] = i + '_' + player.name;
                    arena.scoreboardSuffixes[i] = 'Tank';
                    arena.scoreboardColors[i] = 13;
                    arena.scoreboardTanks[i] = 0;
                }
                renderer.uiScale = Math.max(.65, Math.min(1.5, Math.max(w/1920,h/1080)));
                const bw = Math.trunc(w*dpr), bh = Math.trunc(h*dpr);
                const now = 1000, scale = Math.fround(Math.max(bw/1920,bh/1080));
                for (let i = 0; i < (notes ?? 0); i++) st.pushNotification('Notification ' + i, 0x161b37, 2000, '', i * 140);
                const full = makeContext(bw, bh), expected = makeContext(bw, bh), actual = makeContext(bw, bh);
                for (const c of [expected, actual]) { c.fillStyle = '#adadad'; c.fillRect(0,0,bw,bh); }
                full.setTransform(dpr, 0, 0, dpr, 0, 0);
                renderer.layoutMinimap(st, bw, bh, dpr);
                renderer.drawMinimap(full, st, dpr);
                hud.drawScoreboard(full, st, w, dpr);
                hud.drawLevelAndScoreBar(full, st, w, h, dpr, 0);
                if (notes) hud.drawNotifications(full, st, now, scale, Math.fround(24*scale));
                expected.globalAlpha = 0.7;
                expected.drawImage(full.canvas, 0, 0);
                const realBlit = actual.drawImage;
                let pixels = 0, composites = 0;
                actual.drawImage = function (image, ...args) {
                    pixels += image.width * image.height; composites++;
                    return realBlit.call(this, image, ...args);
                };
                hud.drawBaseHud(actual, st, w, h, dpr, now, 0, 0);
                const a = actual.getImageData(0,0,bw,bh).data, b = expected.getImageData(0,0,bw,bh).data;
                let different = 0, nonBlank = 0;
                for (let i = 0; i < a.length; i+=4) {
                    if (a[i] !== b[i] || a[i+1] !== b[i+1] || a[i+2] !== b[i+2] || a[i+3] !== b[i+3]) different++;
                    if (b[i] !== 173 || b[i+1] !== 173 || b[i+2] !== 173) nonBlank++;
                }
                out.push({w,h,dpr,rows,different,nonBlank,composites,pixels,fullPixels:bw*bh});
            }
        } finally { renderer.uiScale = uiScale; }
        return out;
    })()`);
    for (const example of hudSurfaces) {
        assert(example.nonBlank > 100, 'HUD regression must draw non-empty content');
        assert.equal(example.different, 0, `HUD pixels changed: ${JSON.stringify(example)}`);
        if (example.h === 240) assert.equal(example.composites, 1, 'Overlap must be composited once');
        else assert(example.composites === 2 && example.pixels < example.fullPixels, `HUD did not crop: ${JSON.stringify(example)}`);
    }
    console.log('PASS HUD full/cropped pixel parity:', JSON.stringify(hudSurfaces));

    assert.equal(jsErrors.length, 0, `Uncaught JS errors: ${jsErrors.join("; ")}`);
    assert.equal(consoleErrors.length, 0, `Console errors: ${consoleErrors.join("; ")}`);

    console.log("PASS Headless Chrome E2E: 0 JS exceptions, 0 console errors, screenshots saved to", shotDir);
    console.log("=== Chrome Headless (software Skia, 1920x1080) Native Canvas 2D Render Benchmark ===");
    for (const r of perfResult.results) {
        console.log(
            `roots=${String(r.roots).padStart(4)} (drawn=${String(r.totalDrawn).padStart(4)} shapes) | ` +
            `avg=${r.avgMs.toFixed(2).padStart(5)} ms | p50=${r.p50Ms.toFixed(2).padStart(5)} ms | ` +
            `p95=${r.p95Ms.toFixed(2).padStart(5)} ms | estFPS=${r.theoreticalFps}`
        );
    }
    console.log(`Legacy WASM runASMConst JS-trampoline overhead alone (600 entities x 9 calls/frame, excl. actual Canvas draw): ~${perfResult.asmBridgeMsPerFrame} ms/frame`);
    ws.close();
} finally {
    chrome?.kill("SIGTERM");
    proxy.kill("SIGTERM");
    backend.kill("SIGTERM");
}
