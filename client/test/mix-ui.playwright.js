// Compare the visible lobby and upgrade menus on the local sandbox. ?trace returns the Canvas calls.
async (page) => {
    const url = new URL(page.url());
    if (!['127.0.0.1', 'localhost'].includes(url.hostname) || url.pathname !== '/mix/') throw new Error('Open the loopback /mix/ page first');
    const results = [];
    for (const dpr of [1, 2]) {
        const ctx = await page.context().browser().newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: dpr });
        try {
            const p = await ctx.newPage();
            await p.addInitScript(() => {
                if (!['/mix/wasm.html', '/mix/native.html'].includes(location.pathname)) return;
                localStorage.setItem('gamemode', 'sandbox');
                localStorage.removeItem('no_retina');
                const labels = new WeakMap();
                const paths = new WeakMap();
                const surfaceIds = new WeakMap();
                let nextSurface = 0;
                const id = image => {
                    if (!surfaceIds.has(image)) surfaceIds.set(image, ++nextSurface);
                    return surfaceIds.get(image);
                };
                const proto = CanvasRenderingContext2D.prototype;
                const calls = () => window.__uiCalls;
                const round = (v) => Math.round(v * 1000) / 1000;
                const box = (c, x, y, w, h) => {
                    const m = c.getTransform();
                    return [m.a*x+m.c*y+m.e, m.b*x+m.d*y+m.f, m.a*w, m.b*w, m.c*h, m.d*h].map(round);
                };
                const wrap = (name, record) => {
                    const original = proto[name];
                    proto[name] = function (...args) {
                        record(this, args);
                        return original.apply(this, args);
                    };
                };
                wrap('fillText', (c, [text, x, y]) => {
                    const label = { text, font: c.font, fill: c.fillStyle, stroke: c.strokeStyle };
                    if (c.canvas.id === 'canvas') calls()?.text.push({ ...label, box: box(c, x, y, 0, 0), alpha: c.globalAlpha, surface: id(c.canvas) });
                    else if (c.canvas.width < innerWidth * devicePixelRatio / 2) labels.set(c.canvas, label);
                });
                wrap('drawImage', (c, [im, ...args]) => {
                    if (!calls()) return;
                    const [x, y, w = im.width, h = im.height] = args.length === 8 ? args.slice(4) : args;
                    const bounds = box(c, x, y, w, h);
                    if (labels.has(im)) calls().text.push({ ...labels.get(im), box: bounds, alpha: c.globalAlpha, surface: id(c.canvas) });
                    else calls().layers.push({ box: bounds, width: im.width, height: im.height, alpha: c.globalAlpha,
                        main: c.canvas.id === 'canvas', source: id(im), surface: id(c.canvas) });
                });
                wrap('beginPath', c => { if (calls()) paths.set(c, []); });
                for (const name of ['moveTo', 'lineTo', 'rect', 'arc', 'arcTo']) {
                    wrap(name, (c, args) => {
                        if (calls()) paths.get(c)?.push([name, box(c, args[0], args[1], args[2] ?? 0, args[3] ?? 0)]);
                    });
                }
                for (const name of ['fill', 'stroke']) {
                    wrap(name, c => {
                        if (calls() && paths.get(c)?.length) calls().paths.push({ name, color: name === 'fill' ? c.fillStyle : c.strokeStyle,
                            path: paths.get(c).slice(), alpha: c.globalAlpha, line: c.lineWidth * Math.hypot(c.getTransform().a, c.getTransform().b),
                            surface: id(c.canvas) });
                    });
                }
            });
            await p.goto(url.href);
            await p.waitForFunction(() => {
                const n = document.querySelector('#native-layer').contentWindow.__DIEP_NATIVE__;
                const w = document.querySelector('#wasm-layer').contentDocument.querySelector('#textInput');
                return n?.net.state.accepted && n.net.state.arena && w?.getBoundingClientRect().width > 0;
            }, undefined, { timeout: 18000 });
            const sample = (settle) => p.evaluate(async (frames) => {
                const windows = ['wasm', 'native'].map(id => document.querySelector(`#${id}-layer`).contentWindow);
                const raf = w => new Promise(r => w.requestAnimationFrame(r));
                await Promise.all(windows.map(w => w.document.fonts.ready));
                for (let i = 0; i < frames; i++) await raf(window);
                return Promise.all(windows.map(async (w, i) => {
                    const el = i ? w.document.querySelector('#lobbyOverlay input') : w.document.querySelector('#textInput');
                    const b = el.getBoundingClientRect();
                    w.__uiCalls = { text: [], layers: [], paths: [] };
                    await raf(w);
                    const captures = w.__uiCalls;
                    w.__uiCalls = null;
                    return { input: [b.x, b.y, b.width, b.height], ...captures };
                }));
            }, settle);
            // These are settled-layout checks. Motion timing has its own frame-stepped test;
            // 85 parent frames could still catch the 500ms handoff / .95 entrance mid-flight.
            const lobby = await sample(180);
            // Typed name and Enter exercise the reference lobby and avoid growing a second connection.
            const nickname = p.frameLocator('#wasm-layer').locator('#textInput');
            await nickname.fill('UICompare');
            await p.waitForFunction(() => document.querySelector('#native-layer').contentDocument.querySelector('#lobbyOverlay input')?.value === 'UICompare');
            await nickname.press('Enter');
            await p.waitForFunction(() => document.querySelector('#native-layer').contentWindow.__DIEP_NATIVE__?.net.state.isAlive());
            await p.evaluate(() => document.querySelector('#wasm-layer').contentWindow.input.execute('game_set_level 45'));
            await p.waitForFunction(() => document.querySelector('#native-layer').contentWindow.__DIEP_NATIVE__?.net.state.camera?.level === 45);
            await p.mouse.move(570, 280);
            const upgrades = await sample(180);
            await p.mouse.click(105, 278);
            await p.waitForFunction(() => document.querySelector('#native-layer').contentWindow.__DIEP_NATIVE__?.hud.upgradesIgnored);
            const ignored = await sample(24);
            await p.mouse.move(5, 50);
            await p.waitForFunction(() => !document.querySelector('#native-layer').contentWindow.__DIEP_NATIVE__?.hud.upgradesIgnored);
            await p.mouse.move(570, 280);
            // Standard game input: in the local sandbox O triggers the death screen.
            await p.keyboard.down('o');
            try {
                await p.waitForFunction(() => document.querySelector('#native-layer').contentWindow.__DIEP_NATIVE__?.net.state.isShowingDeathScreen(), undefined, { timeout: 3500 });
            } finally { await p.keyboard.up('o'); }
            const death = await sample(180);
            const describe = (pair, patterns) => pair.map(({ input, text, layers, paths }) => {
                const composites = layers.filter(l => l.main && (l.alpha === .9 || l.alpha === .7));
                const place = (box, parent) => {
                    const [x, y] = parent?.box ?? [0, 0];
                    // The UI groups here use identity-scale blits, in whole backing pixels.
                    return [box[0] + x, box[1] + y, ...box.slice(2)];
                };
                const parent = op => composites.find(c => c.source === op.surface);
                const main = layers.find(l => l.main)?.surface;
                return { input,
                    text: text.filter(o => patterns.test(o.text) && o.alpha > .01 && (o.surface === main || parent(o)))
                        .map(o => ({ text: o.text, font: o.font, box: place(o.box, parent(o)), alpha: o.alpha * (parent(o)?.alpha ?? 1) })),
                    stats: paths.filter(o => o.name === 'stroke' && o.path.length === 2 && o.color === '#000000' && parent(o)?.alpha === .7)
                        .map(o => ({ line: o.line, path: o.path.map(p => place(p[1], parent(o)).slice(0, 2)), alpha: o.alpha })),
                    composites: composites.map(({ box, alpha }) => ({ box, alpha })),
                };
            });
            const result = { dpr,
                lobby: describe(lobby, /This is the tale|enter to spawn|Game mode|Sandbox|FFA|1v1|Changelog/),
                upgrades: describe(upgrades, /^(Upgrades|Twin|Sniper|Machine Gun|Flank Guard|Smasher|Health Regen|Movement Speed|x33|\[[18]\])$/),
                ignored: describe(ignored, /^(Upgrades|Twin|Sniper)$/),
                death: describe(death, /^(You were killed by:|UICompare|Score:|Level:|Time Alive:|23,536|45|\(press enter to continue\))$/),
            };
            if (!url.searchParams.has('trace')) {
                const [ref, native] = result.lobby;
                if (ref.input.some((v, i) => Math.abs(v - native.input[i]) > 1)) {
                    throw new Error(`DPR ${dpr}: lobby form differs: ${JSON.stringify([ref.input, native.input])}`);
                }
                const compareLabels = (scene, expected) => {
                    const [a, b] = result[scene];
                    for (const name of expected) {
                        const ref = a.text.find(t => t.text === name), native = b.text.find(t => t.text === name);
                        if (!ref || !native || ref.font !== native.font || ref.box.some((v, i) => Math.abs(v - native.box[i]) > (i < 2 ? 2 : 0)) ||
                            Math.abs(ref.alpha - native.alpha) > .01) {
                            throw new Error(`DPR ${dpr} ${scene} ${name}: ${JSON.stringify({ ref, native })}`);
                        }
                    }
                };
                compareLabels('lobby', ['Game mode', 'This is the tale of...', '(press enter to spawn)']);
                if (!ref.text.some(t => t.text === 'Changelog') || native.text.some(t => t.text === 'Changelog')) {
                    throw new Error('Only the pinned WASM should show Changelog');
                }
                compareLabels('upgrades', ['Upgrades', 'Twin', 'Sniper', 'Machine Gun', 'Flank Guard', 'Smasher', 'Health Regen', 'Movement Speed', '[1]', '[8]', 'x33']);
                compareLabels('death', ['You were killed by:', 'UICompare', 'Score:', 'Level:', 'Time Alive:', '(press enter to continue)']);
                const stroke = ({ stats }) => stats.find(({ path }) => Math.abs(path[0][1] / dpr - 581) < 1 && Math.abs(path[0][0] / dpr - 26) < 1);
                const [a, b] = result.upgrades.map(stroke);
                if (!a || !b || a.alpha !== 1 || b.alpha !== 1 || Math.abs(a.line - b.line) > .01 || JSON.stringify(a.path) !== JSON.stringify(b.path)) {
                    throw new Error(`DPR ${dpr}: stats must use equal opaque strokes in the HUD group: ${JSON.stringify({ a, b })}`);
                }
                const menu = result.upgrades[1].composites.find(l => l.alpha === .9);
                if (!menu || menu.box[2] * menu.box[5] >= 1280 * 720 * dpr * dpr * .08) throw new Error('Expected a cropped upgrade menu layer');
                if (result.ignored[1].text.length || result.ignored[1].composites.some(l => l.alpha === .9)) throw new Error('Passive menu ignored the reference Ignore click');
            }
            await p.keyboard.press('Enter');
            await p.waitForFunction(() => !document.querySelector('#native-layer').contentWindow.__DIEP_NATIVE__?.net.state.isShowingDeathScreen());
            results.push(url.searchParams.has('trace') ? result : { dpr, menuLabels: 11, lobbyLabels: 3, deathLabels: 6 });
        } finally {
            await ctx.close();
        }
    }
    return results;
}
