// Compare notification packets through the real /mix/ socket observer and pinned WASM canvas.
async (page) => {
    const url = new URL(page.url());
    if (!['127.0.0.1', 'localhost'].includes(url.hostname) || url.pathname !== '/mix/') throw new Error('Open the loopback /mix/ page first');
    const results = [];
    for (const dpr of [1, 2]) {
        const ctx = await page.context().browser().newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: dpr });
        try {
            const p = await ctx.newPage();
            await p.routeWebSocket('**/sandbox', ws => {
                const server = ws.connectToServer();
                server.onMessage(data => { if (data[0] !== 3) ws.send(data); }); // omit unsolicited local-sandbox tips
            });
            await p.addInitScript(() => {
                if (!['/mix/wasm.html', '/mix/native.html'].includes(location.pathname)) return;
                localStorage.setItem('gamemode', 'sandbox');
                localStorage.removeItem('no_retina');
                const proto = CanvasRenderingContext2D.prototype;
                const labels = new WeakMap();
                const colors = ['#a1b132', '#3a71a2', '#31a54a', '#161b37'];
                let now, pending = [], frame;
                const realNow = performance.now.bind(performance), raf = window.requestAnimationFrame.bind(window);
                Object.defineProperty(performance, 'now', { value: () => now ?? realNow() });
                window.requestAnimationFrame = fn => now === undefined ? raf(t => now === undefined ? fn(t) : pending.push(fn)) : pending.push(fn);
                window.freezeNoticeClock = () => { now = realNow(); };
                window.stepNotices = ms => {
                    now += ms;
                    const callbacks = pending;
                    pending = [];
                    frame = { rects: [], text: [], groups: new Map() };
                    callbacks.forEach(fn => fn(now));
                    const project = ({ canvas, alpha, box, ...op }) => {
                        const group = frame.groups.get(canvas);
                        if (!group) return null;
                        return { ...op, alpha, groupAlpha: group.alpha, box: [box[0] + group.x, box[1] + group.y, ...box.slice(2)] };
                    };
                    const result = [frame.rects.map(project).filter(Boolean), frame.text.map(project).filter(Boolean)];
                    frame = undefined;
                    return result;
                };
                const bounds = (c, x, y, width, height) => {
                    const { a, d, e, f } = c.getTransform();
                    return [a * x + e, d * y + f, a * width, d * height];
                };
                const wrap = (key, sample) => {
                    const original = proto[key];
                    proto[key] = function (...args) { sample(this, args); return original.apply(this, args); };
                };
                wrap('fillText', (c, [text]) => labels.set(c.canvas, { text, font: c.font }));
                wrap('fillRect', (c, args) => {
                    if (!frame || !colors.includes(c.fillStyle)) return;
                    frame.rects.push({ color: c.fillStyle, canvas: c.canvas, alpha: c.globalAlpha, box: bounds(c, ...args) });
                });
                wrap('drawImage', (c, [source, ...args]) => {
                    if (!frame) return;
                    const [x, y, w = source.width, h = source.height] = args.length === 8 ? args.slice(4) : args;
                    const box = bounds(c, x, y, w, h);
                    if (c.canvas.id === 'canvas') frame.groups.set(source, { x: box[0], y: box[1], alpha: c.globalAlpha });
                    const label = labels.get(source);
                    if (label && /^(Notice:|You're using an adblocker)/.test(label.text)) frame.text.push({ ...label, canvas: c.canvas, alpha: c.globalAlpha, box });
                });
            });
            await p.goto(url.href);
            const input = p.frameLocator('#wasm-layer').locator('#textInput');
            await input.waitFor({ state: 'visible', timeout: 18000 });
            await input.fill('Notices');
            await input.press('Enter');
            await p.waitForFunction(() => document.querySelector('#native-layer').contentWindow.__DIEP_NATIVE__?.net.state.isAlive());
            await p.evaluate(async () => {
                const windows = ['wasm', 'native'].map(layer => document.querySelector(`#${layer}-layer`).contentWindow);
                await Promise.all(windows.map(w => w.document.fonts.ready));
                windows.forEach(w => w.freezeNoticeClock());
                await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
                for (let i = 0; i < 14; i++) windows.forEach(w => w.stepNotices(100));
            });
            const send = (...notes) => p.evaluate(notes => {
                const w = document.querySelector('#wasm-layer').contentWindow;
                for (const [text, rgb, duration, key] of notes) {
                    const encoder = new TextEncoder();
                    const label = encoder.encode(`Notice: ${text}`), id = encoder.encode(key);
                    const data = new ArrayBuffer(11 + label.length + id.length);
                    const bytes = new Uint8Array(data), view = new DataView(data);
                    bytes[0] = 3;
                    bytes.set(label, 1);
                    view.setUint32(label.length + 2, rgb, true);
                    view.setFloat32(label.length + 6, duration, true);
                    bytes.set(id, label.length + 10);
                    w.Game.socket.dispatchEvent(new w.MessageEvent('message', { data }));
                }
            }, notes);
            let frames = 0;
            const compare = async (ms, expected) => {
                const pair = await p.evaluate(ms => ['wasm', 'native'].map(layer => document.querySelector(`#${layer}-layer`).contentWindow.stepNotices(ms)), ms);
                const [ref, actual] = pair.map(([rects, text]) => {
                    // The original build can insert a local-only adblocker message above the server stack.
                    const ad = text.find(op => op.text.startsWith("You're using an adblocker"));
                    const offset = ad ? ad.box[3] + ad.alpha * 5 * 2 / 3 * dpr : 0;
                    return [rects, text.filter(op => op.text.startsWith('Notice:'))].map(ops =>
                        ops.map(op => ({ ...op, box: [op.box[0], op.box[1] - offset, ...op.box.slice(2)] })));
                });
                for (let layer = 0; layer < 2; layer++) {
                    if (ref[layer].length !== expected || actual[layer].length !== expected) throw new Error(`DPR ${dpr} #${frames} count: ${JSON.stringify(pair)}`);
                    for (let i = 0; i < expected; i++) {
                        const a = ref[layer][i], b = actual[layer][i];
                        if (a.text !== b.text || a.color !== b.color || a.font !== b.font || Math.abs(a.alpha - b.alpha) > .002 ||
                            a.groupAlpha !== .7 || b.groupAlpha !== .7 || a.box.some((v, j) => Math.abs(v - b.box[j]) > (j < 2 ? 1.01 : .01))) {
                            throw new Error(`DPR ${dpr} #${frames} stamp ${i}: ${JSON.stringify({ a, b })}`);
                        }
                    }
                }
                frames++;
            };
            await compare(16, 0);
            await send(['alpha', 0xa1b132, 900, 'a'], ['第二条', 0x3a71a2, 1600, 'b']);
            await compare(50, 2);  // start of smoothstep entrance; compare actual font raster sizes
            await compare(100, 2);
            await compare(150, 2);
            await compare(450, 2); // first note is shrinking; second moves into its place
            await compare(200, 1);
            await send(['replace', 0x31a54a, 700, 'b'], ['persistent', 0x161b37, -1, 'p']);
            await compare(75, 3);
            await compare(225, 2);
            await compare(400, 1);
            await compare(1000, 1);
            results.push({ dpr, frames });
        } finally { await ctx.close(); }
    }
    return results;
}
