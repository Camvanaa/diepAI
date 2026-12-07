// Frame-step the connecting → lobby → play → death → lobby lifecycle of both clients.
async (page) => {
    const url = new URL(page.url());
    if (!['127.0.0.1', 'localhost'].includes(url.hostname) || url.pathname !== '/mix/') throw new Error('Open the loopback /mix/ page first');
    const result = [];
    for (const dpr of [1, 2]) {
        const context = await page.context().browser().newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: dpr });
        try {
            const p = await context.newPage();
            let release;
            await p.routeWebSocket('**/sandbox', socket => {
                const server = socket.connectToServer();
                let backlog = [];
                server.onMessage(data => backlog ? backlog.push(data) : socket.send(data));
                release = () => { const saved = backlog; backlog = null; saved.forEach(data => socket.send(data)); };
            });
            await p.addInitScript(() => {
                if (!['/mix/wasm.html', '/mix/native.html'].includes(location.pathname)) return;
                localStorage.setItem('gamemode', 'sandbox');
                localStorage.removeItem('no_retina');
                const proto = CanvasRenderingContext2D.prototype;
                const labels = new WeakMap();
                let now, pending = [], frame;
                const realNow = performance.now.bind(performance), raf = window.requestAnimationFrame.bind(window);
                Object.defineProperty(performance, 'now', { value: () => now ?? realNow() });
                window.requestAnimationFrame = fn => now === undefined ? raf(t => now === undefined ? fn(t) : pending.push(fn)) : pending.push(fn);
                window.freezeTransitionClock = () => { now = realNow(); };
                window.stepTransition = (ms, capture) => {
                    now += ms;
                    const callbacks = pending;
                    pending = [];
                    if (capture) frame = { labels: {}, dim: 0, menu: 0 };
                    callbacks.forEach(fn => fn(now));
                    if (!capture) return;
                    const input = document.querySelector('#textInput, #lobbyOverlay input');
                    const box = input.getBoundingClientRect();
                    const result = { ...frame, input: [box.x, box.y, box.width, box.height] };
                    frame = undefined;
                    return result;
                };
                const wrap = (key, sample) => {
                    const original = proto[key];
                    proto[key] = function (...args) { sample(this, args); return original.apply(this, args); };
                };
                wrap('fillText', (c, [text]) => labels.set(c.canvas, text));
                wrap('drawImage', (c, [source, x, y]) => {
                    if (!frame) return;
                    const label = labels.get(source), m = c.getTransform();
                    if (c.canvas.id === 'canvas' && c.globalAlpha === .9 && !label) frame.menu = 1;
                    if (/^(Twin|Tri-Trapper)$/.test(label)) (frame.cards ??= []).push([label, +(m.a * x + m.c * y + m.e).toFixed(3), c.globalAlpha]);
                    if (!/^(Connecting|Loading|Connected|Game mode|Changelog|This is the tale|\(press enter|You were killed by:|You died!|Time Alive:|Upgrades)/.test(label)) return;
                    frame.labels[label] = [+(m.b * x + m.d * y + m.f).toFixed(3), +c.globalAlpha.toFixed(6), c.canvas.id === 'canvas'];
                });
                wrap('fillRect', (c, [x, y, w, h]) => {
                    if (!frame || c.canvas.id !== 'canvas' || !['#000000', 'rgba(0, 0, 0, 0.4)'].includes(c.fillStyle)) return;
                    const m = c.getTransform();
                    if (m.a * w >= c.canvas.width - 1 && m.d * h >= c.canvas.height - 1) frame.dim = c.globalAlpha * (c.fillStyle === '#000000' ? 1 : .4);
                });
            });
            await p.goto(url.href);
            await p.waitForFunction(() => document.querySelector('#wasm-layer').contentWindow.Game?.socket &&
                document.querySelector('#native-layer').contentDocument.querySelector('#lobbyOverlay input'), undefined, { timeout: 18000 });
            await p.evaluate(async () => {
                const windows = ['wasm', 'native'].map(layer => document.querySelector(`#${layer}-layer`).contentWindow);
                await Promise.all(windows.map(w => w.document.fonts.ready));
                windows.forEach(w => w.freezeTransitionClock());
                await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
            });
            const step = (ms, capture = true) => p.evaluate(([ms, capture]) => ['wasm', 'native'].map(layer =>
                document.querySelector(`#${layer}-layer`).contentWindow.stepTransition(ms, capture)), [ms, capture]);
            const waitState = (stage) => p.waitForFunction(stage => {
                const state = document.querySelector('#native-layer').contentWindow.__DIEP_NATIVE__?.net.state;
                return state?.camera && (stage === 'lobby' ? state.accepted && !state.isAlive() && !state.isShowingDeathScreen()
                    : stage === 'alive' ? state.isAlive() : stage === 'upgrades' ? state.camera.level === 45
                    : stage === 'switch' ? state.camera.tank === 31 : state.isShowingDeathScreen());
            }, stage, { timeout: 5000, polling: 25 });
            const localPacket = (...bytes) => p.evaluate(bytes => {
                const w = document.querySelector('#wasm-layer').contentWindow;
                w.Game.socket.send(new Uint8Array(bytes));
            }, bytes);
            const phases = {};
            const capture = async (key, steps) => {
                phases[key] = [];
                for (const ms of steps) phases[key].push(await step(ms));
            };
            const cadence = [1000 / 60, 1000 / 60, 50, 100, 100, 100, 100, 100];
            for (let i = 0; i < 15; i++) await step(100, false);
            await capture('connecting', [100, 100, 100]);
            release();
            await waitState('lobby');
            await capture('accepted', [...cadence, 100, 100]);
            for (let i = 0; i < 18; i++) await step(100, false);
            await p.evaluate(() => document.querySelector('#wasm-layer').contentWindow.Game.spawn('Motion'));
            await waitState('alive');
            await capture('spawn', cadence);
            await p.evaluate(() => document.querySelector('#wasm-layer').contentWindow.input.execute('game_set_level 45'));
            await waitState('upgrades');
            await capture('upgrades', [...cadence, 100, 100, 100]);
            await p.evaluate(() => document.querySelector('#wasm-layer').contentWindow.input.execute('game_set_tank Trapper'));
            await waitState('switch');
            await capture('switch', cadence);
            await localPacket(1, 64, 0, 0); // sandbox Input with the standard suicide flag
            await waitState('death');
            await capture('death', [...cadence, 100, 100]);
            for (let i = 0; i < 18; i++) await step(100, false);
            await localPacket(8); // ToRespawn; existing mix-ui test exercises Enter itself
            await waitState('lobby');
            await capture('return', cadence);
            if (url.searchParams.has('trace')) result.push({ dpr, phases });
            else {
                // The new tier enters again with reference easing. Native keeps one grid,
                // unlike the reference's stacked retiring and entering cards.
                const settled = phases.upgrades.at(-1).map(f => f.cards?.find(c => c[0] === 'Twin')?.[1]);
                if (settled.some(x => x === undefined) || Math.abs(settled[0] - settled[1]) > 3 * dpr) {
                    throw new Error(`DPR ${dpr}: settled upgrade grid moved ${JSON.stringify(settled)}`);
                }
                const checkEntrance = (phase, name) => {
                    const positions = phases[phase].map(pair => pair.map(f => f.cards?.find(c => c[0] === name)?.[1]));
                    if (positions.some(pair => pair.some(x => !Number.isFinite(x))) || positions.at(-1)[1] - positions[0][1] < 6 * dpr) {
                        throw new Error(`DPR ${dpr} ${phase}: the grid did not enter: ${JSON.stringify(positions)}`);
                    }
                    const normalize = (x, i) => (x - positions[0][i]) / (positions.at(-1)[i] - positions[0][i]);
                    if (positions.some(pair => Math.abs(normalize(pair[0], 0) - normalize(pair[1], 1)) > .015)) {
                        throw new Error(`DPR ${dpr} ${phase}: entrance easing differs: ${JSON.stringify(positions)}`);
                    }
                };
                checkEntrance('upgrades', 'Twin');
                checkEntrance('switch', 'Tri-Trapper');
                const replaced = phases.switch.map(([, n]) => n.menu && n.cards?.length === 1 && n.cards[0][0] === 'Tri-Trapper' ? n.cards[0][1] : undefined);
                if (replaced.some(x => x === undefined)) throw new Error(`DPR ${dpr}: Native retained a retiring grid: ${replaced}`);
                for (const phase of ['connecting', 'accepted', 'spawn', 'upgrades', 'switch', 'death', 'return']) {
                    for (const [ref, actual] of phases[phase]) {
                        if (Math.abs(ref.dim - actual.dim) > .015) throw new Error(`DPR ${dpr} ${phase}: dim ${ref.dim} vs ${actual.dim}`);
                        if (ref.input[2] && (Math.abs(ref.input[1] - actual.input[1]) > 3 || Math.abs(ref.input[2] - actual.input[2]) > 1)) {
                            throw new Error(`DPR ${dpr} ${phase}: moving DOM input ${JSON.stringify([ref.input, actual.input])}`);
                        }
                        for (const [name, [y, alpha, main]] of Object.entries(ref.labels)) {
                            if (alpha < .025 || !main || name === 'Changelog') continue;
                            const label = actual.labels[name];
                            if (!label || Math.abs(label[0] - y) > 3 * dpr || Math.abs(label[1] - alpha) > .03) {
                                throw new Error(`DPR ${dpr} ${phase}: ${name} ${JSON.stringify([ref.labels[name], label])}`);
                            }
                        }
                    }
                }
                result.push({ dpr, phases: Object.keys(phases).length });
            }
        } finally { await context.close(); }
    }
    return result;
}
