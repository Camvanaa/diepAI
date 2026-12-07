// Verify the actual standalone entry points and their default telemetry.
async (page) => {
    const base = new URL(page.url());
    if (!['127.0.0.1', 'localhost'].includes(base.hostname)) throw new Error('Use the loopback proxy');
    const context = await page.context().browser().newContext({ viewport: { width: 1280, height: 720 } });
    try {
        const retired = await context.newPage();
        for (const path of ['/native', '/native/', '/native/app.js', '/wasm', '/wasm/']) {
            const status = (await retired.goto(new URL(path, base).href))?.status();
            if (status !== 404) throw new Error(`${path}: retired route returned ${status}`);
        }
        await retired.close();
        await context.addInitScript(() => {
            if (!['/', '/static/'].includes(location.pathname)) return;
            window.labels = new Set();
            const fillText = CanvasRenderingContext2D.prototype.fillText;
            CanvasRenderingContext2D.prototype.fillText = function (text, ...args) {
                if (/^(Changelog|Game mode|Updated recently|diepAI$)|\bFPS\b/.test(text)) labels.add(text);
                return fillText.call(this, text, ...args);
            };
            localStorage.setItem('gamemode', 'sandbox');
        });
        const result = [];
        for (const [path, perf] of [['/', true], ['/?perf=0', false], ['/?perf=0&fps=1', false]]) {
            const p = await context.newPage();
            try {
                const requests = [], sockets = [], errors = [];
                p.on('request', req => requests.push(req.url()));
                p.on('websocket', ws => sockets.push(new URL(ws.url()).pathname));
                p.on('pageerror', err => errors.push(err.message));
                await p.goto(new URL(path, base).href);
                await p.waitForFunction(() => __DIEP_NATIVE__?.net.state.accepted && labels.has('Game mode') && labels.has('diepAI'));
                if (await p.title() !== 'diepAI' || await p.locator('#source-link').getAttribute('href') !== 'https://github.com/Camvanaa/diepAI') {
                    throw new Error(`${path}: missing public brand or source link`);
                }
                const expectedFps = perf || path.includes('fps=1');
                if (expectedFps) await p.waitForFunction(() => [...labels].some(s => s.includes(' FPS')));
                const hud = await p.evaluate(() => ({
                    changelog: labels.has('Changelog') || labels.has('Updated recently'),
                    perf: [...labels].some(s => s.includes('render ') && s.includes('decode ')),
                    fps: [...labels].some(s => s.includes(' FPS')),
                }));
                if (hud.changelog || hud.perf !== perf || hud.fps !== expectedFps) throw new Error(`${path}: unexpected lobby HUD ${JSON.stringify(hud)}`);
                if (!requests.includes(new URL('/app.js', base).href) || requests.some(u => new URL(u).origin !== base.origin || /\.wasm(\?|$)/i.test(u)) ||
                    sockets.join() !== '/sandbox' || errors.length) throw new Error(`${path}: standalone isolation failed`);
                result.push({ path, ...hud });
            } finally { await p.close(); }
        }
        const legacy = await context.newPage();
        const sockets = [];
        legacy.on('websocket', ws => sockets.push(new URL(ws.url()).pathname));
        // Match a static server with no charset in the response header. The HTML must declare its own.
        await legacy.route(url => url.origin === base.origin && url.pathname === '/static/', async route => {
            const response = await route.fetch();
            await route.fulfill({ response, headers: { ...response.headers(), 'content-type': 'text/html' } });
        });
        await legacy.goto(new URL('/static?keep=1', base).href);
        await legacy.waitForFunction(() => window.Game?.socket?.readyState === 1 && document.querySelector('#textInput')?.getBoundingClientRect().width > 0);
        const title = await legacy.title(), encoding = await legacy.evaluate(() => document.characterSet);
        if (title !== 'diepAI · WASM reference' || encoding !== 'UTF-8') throw new Error(`Legacy title encoding: ${title} (${encoding})`);
        if (!await legacy.locator('#source-link').isVisible() || await legacy.evaluate(() => !!window.__DIEP_NATIVE__) ||
            new URL(legacy.url()).pathname !== '/static/' || new URL(legacy.url()).search !== '?keep=1' || sockets.join() !== '/sandbox') {
            throw new Error('Legacy entry is not independently playable');
        }
        return { native: result, legacy: true };
    } finally { await context.close(); }
}
