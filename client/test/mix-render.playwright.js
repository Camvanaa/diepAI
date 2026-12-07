// Browser differential test against the real reference Canvas2D calls (local sandbox only).
// Start dev-proxy.mjs, navigate to /mix/?trace to print unaudited values; omit ?trace to assert parity.
async (page) => {
    const url = new URL(page.url());
    if (!['127.0.0.1', 'localhost'].includes(url.hostname) || url.pathname !== '/mix/') throw new Error('Navigate to the loopback /mix/ dev page first');
    const results = [];
    for (const dpr of [1, 2]) {
        const context = await page.context().browser().newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: dpr });
        try {
            const test = await context.newPage();
            // Measure the base HUD in isolation; notification stacking has its own composition test.
            await test.routeWebSocket('**/sandbox', socket => {
                socket.connectToServer().onMessage(data => { if (data[0] !== 3) socket.send(data); });
            });
            await test.addInitScript(() => {
                if (!['/mix/wasm.html', '/mix/native.html'].includes(location.pathname)) return;
                localStorage.removeItem('no_retina');
                localStorage.setItem('gamemode', 'sandbox');
                // Scoped instrumentation; kept entirely in the test browser.
                const proto = CanvasRenderingContext2D.prototype;
                const labels = new WeakMap();
                const paths = new WeakMap();
                const tileStroke = new WeakMap();
                const patternSource = new WeakMap();
                const surfaces = new WeakMap();
                let nextSurface = 1;
                const surfaceId = (canvas) => {
                    if (!surfaces.has(canvas)) surfaces.set(canvas, nextSurface++);
                    return surfaces.get(canvas);
                };
                const main = (ctx) => ctx.canvas.id === 'canvas';
                const surface = (ctx) => main(ctx) || ctx.canvas.width > innerWidth / 2;
                const wrap = (name, before) => {
                    const original = proto[name];
                    proto[name] = function (...args) {
                        before(this, ...args);
                        return original.apply(this, args);
                    };
                };
                const pt = (ctx, x, y) => {
                    const m = ctx.getTransform();
                    return [(m.a * x + m.c * y + m.e) / devicePixelRatio, (m.b * x + m.d * y + m.f) / devicePixelRatio];
                };
                const trace = () => window.__paintCapture;
                const raf = window.requestAnimationFrame.bind(window);
                let resolveCapture;
                window.__captureRender = () => new Promise((resolve) => { resolveCapture = resolve; });
                window.requestAnimationFrame = (step) => raf((now) => {
                    if (!resolveCapture) return step(now);
                    const captured = { rects: [], strokes: [], text: [], composites: [], borders: [], triangles: [] };
                    window.__paintCapture = captured;
                    try {
                        step(now);
                    } finally {
                        window.__paintCapture = null;
                        // Skip callbacks unrelated to drawing, and never combine draws from two frames.
                        if (captured.rects.some((op) => op.main)) {
                            const done = resolveCapture;
                            resolveCapture = undefined;
                            done(captured);
                        }
                    }
                });
                const createPattern = proto.createPattern;
                proto.createPattern = function (source, ...args) {
                    const pattern = createPattern.call(this, source, ...args);
                    if (pattern) patternSource.set(pattern, tileStroke.get(source));
                    return pattern;
                };
                wrap('beginPath', (ctx) => { if (surface(ctx) && trace()) paths.set(ctx, []); });
                for (const name of ['moveTo', 'lineTo']) {
                    wrap(name, (ctx, x, y) => { if (surface(ctx) && trace()) paths.get(ctx)?.push(pt(ctx, x, y)); });
                }
                wrap('stroke', (ctx) => {
                    if (ctx.canvas.width === 50 && ctx.canvas.height === 50) {
                        tileStroke.set(ctx.canvas, { alpha: ctx.globalAlpha, width: ctx.lineWidth });
                    }
                    if (!surface(ctx) || !trace()) return;
                    const path = paths.get(ctx) ?? [];
                    if (path.length === 2) trace().strokes.push({ path, width: ctx.lineWidth * Math.hypot(ctx.getTransform().a, ctx.getTransform().b) / devicePixelRatio, alpha: ctx.globalAlpha, style: ctx.strokeStyle, main: main(ctx), surface: surfaceId(ctx.canvas) });
                });
                wrap('strokeRect', (ctx, x, y, w, h) => {
                    if (!surface(ctx) || !trace()) return;
                    trace().borders.push({ at: pt(ctx, x, y), end: pt(ctx, x + w, y + h),
                        width: ctx.lineWidth * ctx.getTransform().a / devicePixelRatio,
                        color: ctx.strokeStyle, alpha: ctx.globalAlpha, surface: surfaceId(ctx.canvas), main: main(ctx) });
                });
                wrap('fill', (ctx) => {
                    if (!surface(ctx) || !trace() || ctx.fillStyle !== '#000000') return;
                    const path = paths.get(ctx);
                    if (path?.length === 3) trace().triangles.push({ path, alpha: ctx.globalAlpha, surface: surfaceId(ctx.canvas), main: main(ctx) });
                });
                wrap('fillRect', (ctx, x, y, w, h) => {
                    if (!surface(ctx) || !trace()) return;
                    const pattern = typeof ctx.fillStyle !== 'string';
                    trace().rects.push({ p0: pt(ctx, x, y), p1: pt(ctx, x + w, y + h), style: pattern ? 'pattern' : ctx.fillStyle,
                        projectedScale: pattern ? ctx.getTransform().a : undefined, tile: pattern ? patternSource.get(ctx.fillStyle) : undefined,
                        alpha: ctx.globalAlpha, surface: surfaceId(ctx.canvas), main: main(ctx) });
                });
                wrap('fillText', (ctx, text, x, y) => {
                    if (!surface(ctx)) {
                        const m = ctx.getTransform();
                        labels.set(ctx.canvas, { text, font: ctx.font, inkOrigin: [m.a * x + m.c * y + m.e, m.b * x + m.d * y + m.f],
                            baseline: ctx.textBaseline, align: ctx.textAlign, lineWidth: ctx.lineWidth, stroke: ctx.strokeStyle,
                            measuredWidth: ctx.measureText(text).width, size: [ctx.canvas.width, ctx.canvas.height] });
                    }
                    else if (trace()) trace().text.push({ text, at: pt(ctx, x, y), font: ctx.font, baseline: ctx.textBaseline, alpha: ctx.globalAlpha, main: main(ctx) });
                });
                wrap('drawImage', (ctx, img, x, y) => {
                    if (!surface(ctx) || !trace()) return;
                    if (main(ctx) && img.width === ctx.canvas.width) trace().composites.push({ alpha: ctx.globalAlpha, at: pt(ctx, x, y), area: img.width * img.height, surface: surfaceId(img) });
                    const label = labels.get(img);
                    if (label) trace().text.push({ ...label, blit: pt(ctx, x, y), alpha: ctx.globalAlpha, main: main(ctx), surface: surfaceId(ctx.canvas) });
                });
            });
            await test.goto(url.href);
            await test.waitForFunction(() => {
                const n = document.getElementById('native-layer').contentWindow.__DIEP_NATIVE__;
                return n?.net.state.accepted && n.net.state.camera;
            });
            const captureScene = (settleFrames) => test.evaluate(async (settleFrames) => {
                const wasm = document.getElementById('wasm-layer').contentWindow;
                const native = document.getElementById('native-layer').contentWindow;
                const n = native.__DIEP_NATIVE__;
                await Promise.all([wasm.document.fonts.ready, native.document.fonts.ready]);
                const raf = (w) => new Promise((resolve) => w.requestAnimationFrame(resolve));
                for (let i = 0; i < settleFrames; i++) await raf(native);
                const summary = ({ rects, strokes, text, composites, borders, triangles }) => {
                    const hud = composites.filter((blit) => blit.alpha === 0.7);
                    const origin = (op) => op.main ? [0, 0] : hud.find(({ surface }) => surface === op.surface)?.at;
                    const project = (p, at) => [p[0] + at[0], p[1] + at[1]];
                    const bars = [];
                    for (const s of strokes) {
                        const offset = !s.main && origin(s);
                        if (!offset || Math.abs(s.path[0][1] - s.path[1][1]) >= 1e-4 || s.width <= 5 || s.path[1][0] - s.path[0][0] <= 80) continue;
                        bars.push({ ...s, path: s.path.map((p) => project(p, offset)) });
                    }
                    const border = borders.flatMap((op) => {
                        const at = origin(op);
                        return at && op.color === '#555555' ? [{ ...op, at: project(op.at, at), end: project(op.end, at) }] : [];
                    }).find((op) => op.at[0] > innerWidth * .8 && op.at[1] > innerHeight * .7);
                    const pointer = border && triangles.flatMap((op) => {
                        const at = origin(op);
                        return at ? [{ ...op, path: op.path.map((p) => project(p, at)) }] : [];
                    }).find((op) => op.path.every(([x, y]) => x >= border.at[0] - 6 && x <= border.end[0] + 6 && y >= border.at[1] - 6 && y <= border.end[1] + 6));
                    const mapLabels = text.flatMap((op) => {
                        const at = origin(op);
                        return at && op.blit && /^(diep\.io|\d+ players?)$/.test(op.text) ? [{ ...op, blit: project(op.blit, at) }] : [];
                    });
                    const mapBg = border && rects.find((op) => {
                        const at = origin(op);
                        return at && op.surface === border.surface && op.style === '#cdcdcd' &&
                            project(op.p0, at).every((v, i) => Math.abs(v - border.at[i]) < .01) &&
                            project(op.p1, at).every((v, i) => Math.abs(v - border.end[i]) < .01);
                    });
                    return {
                        grid: rects.find((r) => r.style === 'pattern'),
                        backgrounds: rects.filter((r) => r.main).slice(0, 5),
                        bars, hud, minimap: { border, pointer, background: mapBg?.alpha, labels: mapLabels },
                        labels: text.filter((s) => /^(Lvl |Score:|Scoreboard|ParityTank)/.test(s.text)),
                    };
                };
                const [w, j] = await Promise.all([wasm.__captureRender(), native.__captureRender()]);
                return { wasm: summary(w), native: summary(j), scale: n.renderer.scale };
            }, settleFrames);
            const lobby = await captureScene(30);
            await test.evaluate(() => document.getElementById('wasm-layer').contentWindow.Game.spawn('ParityTank'));
            await test.waitForFunction(() => document.getElementById('native-layer').contentWindow.__DIEP_NATIVE__.net.state.isAlive());
            await test.mouse.move(1100, 360);
            const trace = await captureScene(100);
            if (dpr === 1) {
                // Sample the actual browser compositor, not just CSS opacity properties.
                await test.evaluate(() => {
                    for (const [id, color] of [['wasm-layer', '#f00'], ['native-layer', '#00f']]) {
                        const doc = document.getElementById(id).contentDocument;
                        const cover = doc.createElement('div');
                        cover.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:' + color;
                        doc.body.appendChild(cover);
                    }
                });
                const png = await test.screenshot({ clip: { x: 4, y: 4, width: 1, height: 1 } });
                trace.blend = await test.evaluate(async (src) => {
                    const img = new Image();
                    img.src = src;
                    await img.decode();
                    const ctx = document.createElement('canvas').getContext('2d');
                    ctx.drawImage(img, 0, 0);
                    return Array.from(ctx.getImageData(0, 0, 1, 1).data);
                }, `data:image/png;base64,${png.toString('base64')}`);
            }
            results.push({ dpr, ...trace, lobby: { wasm: lobby.wasm.minimap, native: lobby.native.minimap } });
        } finally {
            await context.close();
        }
    }
    if (!url.searchParams.has('trace')) {
        for (const { dpr, native, wasm, blend, lobby } of results) {
            if (!native.grid?.tile || !wasm.grid?.tile || Math.abs(native.grid.tile.alpha - wasm.grid.tile.alpha) > 0.006 ||
                Math.abs(native.grid.tile.width * native.grid.projectedScale - 1) > 0.001 ||
                Math.abs(native.grid.projectedScale - wasm.grid.projectedScale) > 0.005) {
                throw new Error(`DPR ${dpr} grid pattern/alpha mismatch: ${JSON.stringify({ native: native.grid, wasm: wasm.grid })}`);
            }
            if (native.hud.length !== 2 || wasm.hud.length !== 1 || native.hud.reduce((sum, layer) => sum + layer.area, 0) >= 0.33 * wasm.hud[0].area) {
                throw new Error(`DPR ${dpr} unexpected HUD alpha composition: ${JSON.stringify([native.hud, wasm.hud])}`);
            }
            // The live sandbox can grant XP by collision. The five fixed strokes exclude the
            // smoothed yellow XP fill, which can differ if the two sample times straddle a packet.
            const fixedStrokes = (layer) => layer.bars.filter((bar) => bar.style !== '#ffde43');
            const refs = fixedStrokes(wasm), draws = fixedStrokes(native);
            if (refs.length !== 5 || draws.length !== refs.length) {
                throw new Error(`DPR ${dpr} expected five fixed HUD strokes: ${JSON.stringify([refs, draws])}`);
            }
            for (let i = 0; i < refs.length; i++) {
                const ref = refs[i], bar = draws[i];
                if (bar.main || bar.alpha !== 1 || bar.style !== ref.style || Math.abs(bar.width - ref.width) >= .07 ||
                    !bar.path.every((p, k) => p.every((v, j) => Math.abs(v - ref.path[k][j]) < .15))) {
                    throw new Error(`DPR ${dpr} HUD bar mismatch: ${JSON.stringify([ref, bar])}`);
                }
            }
            // CSS compositing can leave one LSB of the backdrop through premultiplied-alpha rounding.
            if (blend && !(Math.abs(blend[0] - 128) <= 1 && blend[1] <= 1 && Math.abs(blend[2] - 128) <= 1 && blend[3] === 255)) {
                throw new Error(`Expected equal WASM/native pixel blend, got ${blend}`);
            }
            for (const pattern of [/^Scoreboard$/, /^Lvl \d+ Tank$/, /^Score:/]) {
                const left = wasm.labels.find((label) => pattern.test(label.text));
                const right = native.labels.find((label) => pattern.test(label.text));
                if (!left || !right || Math.abs(parseFloat(left.font) - parseFloat(right.font)) > 0.01) throw new Error(`DPR ${dpr} HUD font mismatch: ${pattern}`);
            }
            const near = (a, b, eps) => a && b && a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) <= eps);
            const { border: wMap, pointer: wPointer } = wasm.minimap;
            const { border: nMap, pointer: nPointer } = native.minimap;
            if (!wMap || !nMap || wMap.main || nMap.main || wMap.alpha !== 1 || nMap.alpha !== 1 ||
                wasm.minimap.background !== 1 || native.minimap.background !== 1 ||
                !near(nMap.at, wMap.at, .01) || !near(nMap.end, wMap.end, .01) || Math.abs(nMap.width - wMap.width) > .01) {
                throw new Error(`DPR ${dpr} minimap did not draw opaque matching bounds: ${JSON.stringify([wasm.minimap, native.minimap])}`);
            }
            if (!wPointer || !nPointer || nPointer.surface !== nMap.surface || nPointer.alpha !== 1 ||
                !nPointer.path.every((p, i) => near(p, wPointer.path[i], .35))) {
                throw new Error(`DPR ${dpr} minimap pointer mismatch: ${JSON.stringify([wPointer, nPointer])}`);
            }
            if (lobby.wasm.border || lobby.native.border) throw new Error(`DPR ${dpr} minimap box should be absent in the lobby`);
            for (const [reference, observed] of [[wasm.minimap, native.minimap], [lobby.wasm, lobby.native]]) {
                if (reference.labels.length !== 2 || observed.labels.length !== 2) throw new Error(`DPR ${dpr} expected two minimap labels`);
                for (const l of reference.labels) {
                    const r = observed.labels.find(({ text }) => text === l.text);
                    if (!r || r.main || r.alpha !== 1 || Math.abs(parseFloat(l.font) - parseFloat(r.font)) > .01 ||
                        !near(l.blit, r.blit, 1 / dpr) || !near(l.size, r.size, 1) || !near(l.inkOrigin, r.inkOrigin, 0)) {
                        throw new Error(`DPR ${dpr} minimap label mismatch: ${JSON.stringify([l, r])}`);
                    }
                }
            }
        }
    }
    return results;
}
