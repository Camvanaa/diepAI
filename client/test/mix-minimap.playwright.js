// Four-team, shared-socket Canvas pixel comparison. Use dev-proxy with serve-teams.mjs.
async (page) => {
    const url = new URL(page.url());
    if (!['127.0.0.1', 'localhost'].includes(url.hostname) || url.pathname !== '/mix/') throw new Error('Open the loopback /mix/ page first');
    const results = [];
    for (const dpr of [1, 2]) {
        const context = await page.context().browser().newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: dpr });
        try {
            const p = await context.newPage();
            await p.addInitScript(() => {
                if (!['/mix/wasm.html', '/mix/native.html'].includes(location.pathname)) return;
                localStorage.setItem('gamemode', '4teams');
                localStorage.removeItem('no_retina');
                const proto = CanvasRenderingContext2D.prototype;
                const draw = proto.drawImage, pathFill = proto.fill;
                const size = Math.trunc(175 * Math.max(innerWidth / 1920, innerHeight / 1080) * devicePixelRatio);
                const fills = new WeakMap();
                let atlas;
                proto.fill = function (...args) {
                    if (this.canvas.width === size && this.canvas.height === size) fills.set(this.canvas, (fills.get(this.canvas) ?? 0) + 1);
                    return pathFill.apply(this, args);
                };
                proto.drawImage = function (image, ...args) {
                    if (this.canvas.width === innerWidth * devicePixelRatio && image.width === size && image.height === size) atlas = image;
                    return draw.call(this, image, ...args);
                };
                window.sampleMarkerAtlas = (withPixels) => atlas && {
                    size, pixels: withPixels ? atlas.getContext('2d').getImageData(0, 0, size, size).data : undefined,
                    fills: fills.get(atlas) ?? 0,
                };
            });
            await p.goto(url.href);
            const ready = await p.waitForFunction(() => {
                const net = document.querySelector('#native-layer').contentWindow.__DIEP_NATIVE__?.net;
                if (!net?.state.accepted) return false;
                return { mode: net.currentGamemode };
            });
            const { mode } = await ready.jsonValue();
            if (mode !== '4teams') throw new Error(`Start the four-team backend (connected to ${mode})`);
            await p.waitForFunction(() => !!document.querySelector('#native-layer').contentWindow.__DIEP_NATIVE__?.net.state.arena);
            const read = () => p.evaluate(() => ['wasm', 'native'].map(name => document.querySelector(`#${name}-layer`).contentWindow.sampleMarkerAtlas?.() ?? null));
            const settle = () => p.evaluate(() => new Promise(resolve => {
                let remaining = 15;
                function tick() { if (--remaining === 0) resolve(); else requestAnimationFrame(tick); }
                requestAnimationFrame(tick);
            }));
            await settle();
            const lobby = (await read()).map(Boolean);
            await p.evaluate(() => document.querySelector('#wasm-layer').contentWindow.Game.spawn('MapCompare'));
            await p.waitForFunction(() => document.querySelector('#native-layer').contentWindow.__DIEP_NATIVE__?.net.state.isAlive());
            await settle();
            const sample = await p.evaluate(() => {
                const [ref, native] = ['wasm', 'native'].map(name => document.querySelector(`#${name}-layer`).contentWindow.sampleMarkerAtlas?.(true));
                if (!ref || !native || ref.size !== native.size) throw new Error('Missing or differently sized marker atlas');
                let differs = 0, error = 0;
                const opaque = new Set();
                for (let i = 0; i < ref.pixels.length; i += 4) {
                    let delta = 0;
                    for (let c = 0; c < 4; c++) delta = Math.max(delta, Math.abs(ref.pixels[i + c] - native.pixels[i + c]));
                    if (delta) differs++;
                    error += delta;
                    if (native.pixels[i + 3] === 255) opaque.add((native.pixels[i] << 16) | (native.pixels[i + 1] << 8) | native.pixels[i + 2]);
                }
                return { size: ref.size, differs, error, opaqueColors: opaque.size, fills: native.fills };
            });
            await settle();
            const [, steady] = await read();
            const { fills, ...pixels } = sample;
            const result = { dpr, lobby, ...pixels, nativeSteadyPaths: steady.fills - fills };
            if (!url.searchParams.has('trace') && (lobby.some(Boolean) || result.differs !== 0 || result.opaqueColors !== 4 || result.nativeSteadyPaths !== 0)) {
                throw new Error(`Four-team marker mismatch: ${JSON.stringify(result)}`);
            }
            results.push(result);
        } finally {
            await context.close();
        }
    }
    return results;
}
