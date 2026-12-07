// Frame-step the pinned WASM and Native against the same real Sandbox upgrade packets.
async (page) => {
    const url = new URL(page.url());
    if (!['127.0.0.1', 'localhost'].includes(url.hostname) || url.pathname !== '/mix/') throw new Error('Open loopback /mix/ first');
    const results = [];
    for (const dpr of [1, 2]) {
        const context = await page.context().browser().newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: dpr });
        try {
            await context.addInitScript(() => {
                if (!['/mix/wasm.html', '/mix/native.html'].includes(location.pathname)) return;
                localStorage.setItem('gamemode', 'sandbox');
                localStorage.removeItem('no_retina');
                const names = new WeakMap(), paths = new WeakMap();
                const proto = CanvasRenderingContext2D.prototype;
                const raf = window.requestAnimationFrame.bind(window), realNow = performance.now.bind(performance);
                let now, pending = [], sample;
                Object.defineProperty(performance, 'now', { value: () => now ?? realNow() });
                window.requestAnimationFrame = fn => now === undefined ? raf(t => now === undefined ? fn(t) : pending.push(fn)) : pending.push(fn);
                window.freezeUpgradeFrames = () => { now = realNow(); };
                window.stepUpgradeFrame = (ms, capture) => {
                    now += ms;
                    if (capture) sample = { groups: new Map(), text: [], lines: [] };
                    const callbacks = pending;
                    pending = [];
                    callbacks.forEach(fn => fn(now));
                    if (!sample) return;
                    const rounded = x => +x.toFixed(3);
                    const surface = (records, alpha) => records.flatMap(([canvas, ...values]) => {
                        const group = sample.groups.get(canvas);
                        if (group?.[0] !== alpha) return [];
                        const [label, x, y, ...rest] = values, [, dx, dy] = group;
                        return [[label, rounded(x + dx), rounded(y + dy), ...rest]];
                    });
                    const stats = surface(sample.lines, .7).sort((a, b) => a[2] - b[2]);
                    const labels = surface(sample.text, .7).filter(([label]) => /^(\[[1-8]\]|x\d+|Body Damage|Max Health|Health Regen|Movement Speed)$/.test(label));
                    const cards = surface(sample.text, .9);
                    let rowPixels;
                    if (capture === 'pixels') {
                        const row = sample.lines.filter(([canvas]) => sample.groups.get(canvas)?.[0] === .7).sort((a, b) => b[3] - a[3])[0];
                        if (row) {
                            const [canvas, , x, y] = row, scale = Math.max(innerWidth / 1920, innerHeight / 1080) * devicePixelRatio;
                            // Interior of the first two filled segments: exclude text and the pill's curved cap.
                            rowPixels = Array.from(canvas.getContext('2d').getImageData(Math.ceil(x + 1), Math.ceil(y - 8 * scale + 1),
                                Math.floor(45 * scale) - 1, Math.floor(16 * scale) - 2).data);
                        }
                    }
                    sample = undefined;
                    return { stats, labels, cards, rowPixels };
                };
                const wrap = (key, record) => {
                    const original = proto[key];
                    proto[key] = function (...args) {
                        if (sample || key === 'fillText') record(this, args);
                        return original.apply(this, args);
                    };
                };
                const point = (ctx, x, y) => {
                    const m = ctx.getTransform();
                    return [m.a * x + m.c * y + m.e, m.b * x + m.d * y + m.f];
                };
                wrap('fillText', (ctx, [name]) => names.set(ctx.canvas, name));
                wrap('drawImage', (ctx, [source, ...args]) => {
                    const [x, y] = args.length === 8 ? args.slice(4) : args;
                    if (ctx.canvas.id === 'canvas' && (ctx.globalAlpha === .7 || ctx.globalAlpha === .9)) {
                        sample.groups.set(source, [ctx.globalAlpha, ...point(ctx, x, y)]);
                    } else {
                        const label = names.get(source);
                        if (label) sample.text.push([ctx.canvas, label, ...point(ctx, x, y)]);
                    }
                });
                wrap('beginPath', ctx => paths.set(ctx, []));
                for (const key of ['moveTo', 'lineTo']) wrap(key, (ctx, args) => paths.get(ctx)?.push(point(ctx, ...args)));
                wrap('stroke', ctx => {
                    if (ctx.strokeStyle !== '#000000' || ctx.lineCap !== 'round') return;
                    const path = paths.get(ctx);
                    if (!path || path.length !== 2) return;
                    const [a, b] = path;
                    const size = Math.max(innerWidth / 1920, innerHeight / 1080) * devicePixelRatio;
                    const length = (b[0] - a[0]) / size;
                    if (a[0] < 80 * size && length > 100 && length < 440 && Math.abs(b[1] - a[1]) < .01) {
                        const site = location.search.includes('trace') ? new Error().stack.match(/wasm-function\[\d+\]:0x[0-9a-f]+/)?.[0] : undefined;
                        sample.lines.push([ctx.canvas, 'bar', ...a, +length.toFixed(3), site]);
                    }
                });
            });
            const p = await context.newPage();
            await p.goto(url.href);
            await p.frameLocator('#wasm-layer').locator('#textInput').waitFor({ timeout: 15000 });
            const action = (command) => p.evaluate(command => {
                const w = document.querySelector('#wasm-layer').contentWindow;
                if (command) w.input.execute(command);
                else w.Game.spawn('UpgradeTrace');
            }, command);
            const wait = (tank, level) => p.waitForFunction(([tank, level]) => {
                const game = document.querySelector('#native-layer').contentWindow.__DIEP_NATIVE__;
                return game?.net.state.isAlive() && game.net.state.camera.tank === tank && game.net.state.camera.level === level;
            }, [tank, level], { timeout: 5000, polling: 25 });
            await p.mouse.move(600, 360);
            await action(null);
            await wait(0, 1);
            await p.evaluate(async () => {
                const views = ['wasm', 'native'].map(id => document.querySelector(`#${id}-layer`).contentWindow);
                await Promise.all(views.map(w => w.document.fonts.ready));
                views.forEach(w => w.freezeUpgradeFrames());
                await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
            });
            const step = (ms, capture = true) => p.evaluate(([ms, capture]) => ['wasm', 'native'].map(id =>
                document.querySelector(`#${id}-layer`).contentWindow.stepUpgradeFrame(ms, capture)), [ms, capture]);
            const settle = async () => { for (let i = 0; i < 36; i++) await step(100, false); return step(100); };
            const capture = async (durations) => {
                const frames = [];
                for (const ms of durations) frames.push(await step(ms));
                return frames;
            };
            const dt = 1000 / 60, durations = [dt, dt, dt, 50, 100, 100];
            await settle(); // begin with both stat panels fully closed, independent of spawn timing
            await action('game_set_level 45');
            await wait(0, 45);
            const opening = await capture(durations);
            const basic = await settle();
            await action('game_set_tank Smasher');
            await wait(36, 45);
            const swap = await capture(durations);
            const smasher = await settle();
            await p.mouse.click(640, 360);
            for (let points = 1; points <= 3; points++) {
                await p.keyboard.down('8');
                await step(dt, false);
                await p.keyboard.up('8');
                await step(dt, false);
                await p.waitForFunction(points => document.querySelector('#native-layer').contentWindow.__DIEP_NATIVE__.net.state.camera.statLevels[0] === points,
                    points, { timeout: 4000, polling: 25 });
            }
            await settle();
            const filled = await step(100, 'pixels');
            if (url.searchParams.has('trace')) {
                results.push({ dpr, opening, basic, swap, smasher, filled });
                continue;
            }
            const cardX = (f, name) => f.cards.find(x => x[0] === name)?.[1];
            const expected = smasher[0].stats.map(x => x.slice(1, 4));
            const actual = smasher[1].stats.map(x => x.slice(1, 4));
            const badge = smasher.map(x => x.labels.find(y => /^x\d+$/.test(y[0])));
            const first = swap[0].map(f => cardX(f, 'Landmine'));
            const end = smasher.map(f => cardX(f, 'Landmine'));
            const errors = [];
            const statEntrance = opening.map(pair => pair.map(f => f.stats.at(-1)?.[1]));
            if (statEntrance.some(pair => pair.some(x => !Number.isFinite(x)) || Math.abs(pair[0] - pair[1]) > 1)) {
                errors.push(`Stat panel entrance [WASM,Native]: ${JSON.stringify(statEntrance)}`);
            }
            if (expected.length !== 4 || actual.length !== 4 || expected.some((row, i) =>
                row.some((value, j) => Math.abs(value - actual[i][j]) > 1))) {
                errors.push(`Smasher stat rows [x,y,length]: WASM ${JSON.stringify(expected)}, Native ${JSON.stringify(actual)}`);
            }
            for (const name of ['[8]', '[3]', '[2]', '[1]', 'Movement Speed', 'Body Damage', 'Max Health', 'Health Regen', 'x33']) {
                const labels = smasher.map(f => f.labels.find(x => x[0] === name));
                if (labels.some(x => !x) || [1, 2].some(i => Math.abs(labels[0][i] - labels[1][i]) > (name === 'x33' ? .1 : 1))) {
                    errors.push(`${name} placement: ${JSON.stringify(labels)}`);
                }
            }
            if (first.some((x, i) => !Number.isFinite(x) || !(end[i] - x > 6 * dpr))) {
                errors.push(`Next-tier cards must enter from the left: WASM/Native first ${first}, settled ${end}`);
            }
            const trajectory = swap.map(pair => pair.map((f, i) => (end[i] - cardX(f, 'Landmine')) / (end[i] - first[i])));
            if (trajectory.some(pair => pair.some(x => !Number.isFinite(x)) || Math.abs(pair[0] - pair[1]) > .015)) {
                errors.push(`Next-tier entrance easing: ${JSON.stringify(trajectory)}`);
            }
            if (swap.some(pair => pair[1].cards.some(([name]) => ['Twin', 'Sniper', 'Machine Gun', 'Flank Guard', 'Smasher'].includes(name)))) {
                errors.push('Native retained the previous tier under the entering grid');
            }
            const pixels = filled.map(f => f.rowPixels);
            const pixelDifferences = pixels[0]?.filter((value, i) => Math.abs(value - pixels[1]?.[i]) > 1).length;
            if (!pixels[0]?.length || pixels[0].length !== pixels[1]?.length || pixelDifferences) {
                errors.push(`Filled Smasher segments: ${pixelDifferences} differing channels in ${pixels[0]?.length} samples`);
            }
            if (errors.length) throw new Error(`DPR ${dpr}: ${errors.join('; ')}; badge ${JSON.stringify(badge)}`);
            results.push({ dpr, expected, actual, first, end, trajectory, segmentSamples: pixels[0].length });
        } finally { await context.close(); }
    }
    return results;
}
