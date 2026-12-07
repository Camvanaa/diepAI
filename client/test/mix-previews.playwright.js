// Compare the transparent preview sprites before the browser rotates/composites them.
async (page) => {
    const url = new URL(page.url());
    if (!['127.0.0.1', 'localhost'].includes(url.hostname) || url.pathname !== '/mix/') throw new Error('Open the loopback /mix/ page first');
    const results = [];
    for (const dpr of [1, 2]) {
        const width = 1280, height = 720;
        const ctx = await page.context().browser().newContext({ viewport: { width, height }, deviceScaleFactor: dpr });
        try {
            const p = await ctx.newPage();
            await p.addInitScript(() => {
                if (!['/mix/wasm.html', '/mix/native.html'].includes(location.pathname)) return;
                localStorage.setItem('gamemode', 'sandbox');
                localStorage.removeItem('no_retina');
                const shapes = new WeakMap(), proto = CanvasRenderingContext2D.prototype;
                let captures;
                window.capturePreviews = async (frames = 1) => {
                    captures = { pending: [], paints: 0, pixels: new WeakMap() };
                    for (let i = 0; i < frames; i++) await new Promise(r => requestAnimationFrame(r));
                    const toSerialize = captures;
                    captures = undefined;
                    return { paints: toSerialize.paints, stamps: toSerialize.pending };
                };
                const originalFill = proto.fill;
                proto.fill = function (...args) {
                    // Tank-colored body paint into a standalone bitmap, not into the composed HUD.
                    if (this.canvas.width <= 220 * devicePixelRatio && this.canvas.height <= 220 * devicePixelRatio && this.fillStyle === '#00b2e1') {
                        shapes.set(this.canvas, true);
                        if (captures) captures.paints++;
                    }
                    return originalFill.apply(this, args);
                };
                const original = proto.drawImage;
                let stampFrame = null;
                proto.drawImage = function (source, ...args) {
                    if (captures && shapes.has(source)) {
                        if (!stampFrame) {
                            stampFrame = [];
                            captures.pending.push(stampFrame);
                            queueMicrotask(() => { stampFrame = null; });
                        }
                        const [x, y, w = source.width, h = source.height] = args.length === 8 ? args.slice(4) : args;
                        const m = this.getTransform(), time = performance.now();
                        const keep = Math.abs(m.b) + Math.abs(m.c) > .001 || m.a < 0;
                        let rgba = captures.pixels.get(source);
                        if (keep && !rgba) {
                            const data = source.getContext('2d').getImageData(0, 0, source.width, source.height).data;
                            rgba = Array.from(new Uint32Array(data.buffer));
                            captures.pixels.set(source, rgba);
                        }
                        if (keep) stampFrame.push({ rgba, w: source.width, h: source.height,
                            x: m.a * (x + w / 2) + m.c * (y + h / 2) + m.e,
                            y: m.b * (x + w / 2) + m.d * (y + h / 2) + m.f,
                            angle: Math.atan2(m.b, m.a), time });
                    }
                    return original.call(this, source, ...args);
                };
            });
            await p.goto(url.href);
            const ref = p.frameLocator('#wasm-layer');
            const nick = ref.locator('#textInput');
            await nick.waitFor({ state: 'visible', timeout: 18000 });
            await nick.fill('Preview');
            await nick.press('Enter');
            const wait = (stage) => p.waitForFunction(stage => {
                const state = document.querySelector('#native-layer').contentWindow.__DIEP_NATIVE__?.net.state;
                return state?.camera && (stage === 'level' ? state.camera.level === 45
                    : stage === 'death' ? state.isShowingDeathScreen() : stage === 'trapper' ? state.camera.tank === 31 : state.isAlive());
            }, stage);
            await wait('alive');
            const command = cmd => p.evaluate(cmd => document.querySelector('#wasm-layer').contentWindow.input.execute(cmd), cmd);
            const snapshot = (settle, frames) => p.evaluate(async ([settle, frames]) => {
                for (let i = 0; i < settle; i++) await new Promise(r => requestAnimationFrame(r));
                return Promise.all(['wasm', 'native'].map(layer => document.querySelector(`#${layer}-layer`).contentWindow.capturePreviews(frames)));
            }, [settle, frames]);
            await command('game_set_level 45');
            await wait('level');
            const menu = await snapshot(85, 8);
            await command('game_set_tank Trapper');
            await wait('trapper');
            // Die in the loopback sandbox; exercise the spray-shaped muzzle in the larger death bitmap.
            await p.keyboard.down('o');
            try { await wait('death'); } finally { await p.keyboard.up('o'); }
            const death = await snapshot(120, 2);
            const scene = (pair, filter, expected) => {
                const [a, b] = pair.map(r => r.stamps.find(frame => frame.filter(filter).length >= expected)?.filter(filter) ?? []);
                if (a.length !== expected || b.length !== expected) throw new Error(`DPR ${dpr}: expected ${expected} stamps: ${a.length} vs ${b.length}`);
                return a.map((src, i) => {
                    const dst = b[i], dims = [[src.w, src.h], [dst.w, dst.h]];
                    const different = src.rgba.reduce((n, pixel, i) => n + Number(pixel !== dst.rgba[i]), 0);
                    const pixels = src.w * src.h;
                    const drift = [src.x - dst.x, src.y - dst.y].map(x => +x.toFixed(3));
                    if (!url.searchParams.has('trace') && (dims[0].some((n, d) => n !== dims[1][d]) || different !== 0 || drift.some(v => Math.abs(v) > 2))) {
                        throw new Error(`DPR ${dpr} stamp ${i}: ${JSON.stringify({ dims, different, pixels, drift })}`);
                    }
                    return { dims, different, pixels, drift };
                });
            };
            const board = s => Math.abs(Math.abs(s.angle) - Math.PI) < .001 && s.x > width * dpr * .85;
            const upgrades = s => s.x < width * dpr * .3 && s.y < height * dpr / 2;
            const summary = s => Math.abs(s.angle + Math.PI / 4) < .001 && s.x > width * dpr * .4 && s.x < width * dpr * .7;
            const res = { dpr, board: scene(menu, board, 1), cards: scene(menu, upgrades, 5), death: scene(death, summary, 1),
                repaints: menu.map(r => r.paints), spin: menu.map(r => {
                    const samples = r.stamps.map(f => f.find(upgrades)).filter(Boolean);
                    const a = samples[0], b = samples.at(-1);
                    const delta = b.angle - a.angle;
                    return Math.atan2(Math.sin(delta), Math.cos(delta)) * 1000 / (b.time - a.time);
                }) };
            if (!url.searchParams.has('trace') && (res.repaints[1] !== 0 || !res.spin.every(v => v > .23 && v < .44))) {
                throw new Error(`DPR ${dpr}: expected cached previews spinning at 1/3 rad/s: ${JSON.stringify(res)}`);
            }
            results.push(res);
        } finally { await ctx.close(); }
    }
    return results;
}
