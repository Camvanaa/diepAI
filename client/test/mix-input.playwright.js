// Browser input routing regression. Run on the loopback /mix/ page with a sandbox server.
async (page) => {
    const url = new URL(page.url());
    if (!['127.0.0.1', 'localhost'].includes(url.hostname) || url.pathname !== '/mix/') throw new Error('Navigate to the loopback /mix/ dev page first');
    const context = await page.context().browser().newContext({ viewport: { width: 1280, height: 720 } });
    const test = await context.newPage();
    const sockets = [];
    test.on('websocket', (ws) => sockets.push(ws.url()));
    test.on('dialog', (dialog) => dialog.dismiss());
    try {
        await test.addInitScript(() => {
            if (location.pathname === '/mix/wasm.html') localStorage.setItem('gamemode', 'sandbox');
        });
        await test.goto(url.href);
        await test.waitForFunction(() => {
            const net = document.getElementById('native-layer').contentWindow.__DIEP_NATIVE__?.net;
            return net?.currentGamemode === 'sandbox' && net.state.accepted && net.state.camera;
        });
        await test.evaluate(() => document.getElementById('wasm-layer').contentWindow.Game.spawn('MixAimTest'));
        await test.waitForFunction(() => {
            const n = document.getElementById('native-layer').contentWindow.__DIEP_NATIVE__;
            return n.net.state.isAlive() && n.net.state.getPlayer()?.renderOpacity > 0.5;
        });
        await test.evaluate(() => {
            const wasm = document.getElementById('wasm-layer').contentWindow;
            const native = document.getElementById('native-layer').contentWindow;
            const { net, renderer } = native.__DIEP_NATIVE__;
            const { x, y } = net.state.getPlayer();
            const probe = window.__mixInputProbe = { sentAttempts: 0, serverStart: [x, y] };
            // The fresh context is closed on exit, including this patched socket.
            wasm.Game.socket.send = () => { probe.sentAttempts++; };

            const ctx = native.document.getElementById('canvas').getContext('2d');
            const rectangles = [];
            let rect, recording = false, pending;
            const beginPath = ctx.beginPath, drawRect = ctx.rect, fill = ctx.fill;
            ctx.beginPath = function () { rect = undefined; return beginPath.call(this); };
            ctx.rect = function (x, y, w, h) {
                if (recording) rect = { w, h };
                return drawRect.call(this, x, y, w, h);
            };
            ctx.fill = function (...args) {
                if (recording && rect) {
                    const { a, b, e, f } = this.getTransform();
                    rectangles.push({ ...rect, angle: Math.atan2(b, a), x: e / native.devicePixelRatio, y: f / native.devicePixelRatio });
                }
                return fill.apply(this, args);
            };
            const render = renderer.render;
            renderer.render = function (...args) {
                const event = pending;
                rectangles.length = 0;
                recording = event?.type === 'mousemove';
                render.apply(this, args);
                recording = false;
                if (!event) return;
                pending = undefined;
                const player = net.state.getPlayer();
                const result = { name: event.name, before: event.before, vx: renderer.predictor.vx, x: player.worldX };
                if (event.type === 'mousemove') {
                    const target = {}, center = {};
                    renderer.screenToWorld(event.x, event.y, target);
                    renderer.worldToScreen(player.worldX, player.worldY, center);
                    const barrel = net.state.entityList.find(e => e.parentKey === player.key && (e.mask & (1 << 2)) && e.sides === 2);
                    const shot = barrel && rectangles.find(r => r.w === barrel.renderSize && r.h === barrel.renderWidth &&
                        Math.hypot(r.x - center.x, r.y - center.y) < barrel.renderSize * renderer.scale);
                    if (shot) {
                        const expected = Math.atan2(target.y - player.worldY, target.x - player.worldX);
                        result.angle = shot.angle;
                        result.error = Math.acos(Math.max(-1, Math.min(1, Math.cos(shot.angle - expected))));
                    }
                }
                probe.result = result;
            };
            probe.arm = ({ name, type, code }) => {
                const listener = (e) => {
                    if (!e.isTrusted || (code && e.code !== code)) return;
                    wasm.removeEventListener(type, listener);
                    pending = { name, type, x: e.clientX, y: e.clientY, before: renderer.predictor.vx };
                };
                wasm.addEventListener(type, listener);
            };
        });
        const sample = async (name, type, action, code) => {
            await test.evaluate((event) => window.__mixInputProbe.arm(event), { name, type, code });
            await action();
            await test.waitForFunction((name) => window.__mixInputProbe.result?.name === name, name, { timeout: 5000 });
            return await test.evaluate(() => window.__mixInputProbe.result);
        };
        await test.mouse.click(640, 360);
        const right = await sample('right', 'mousemove', () => test.mouse.move(1152, 360));
        await test.locator('button[data-view="native"]').click();
        const left = await sample('left', 'mousemove', () => test.mouse.move(128, 360));
        const down = () => test.keyboard.down('d');
        const up = () => test.keyboard.up('d');
        const held = await sample('press D', 'keydown', down, 'KeyD');
        await test.waitForFunction((x) => document.getElementById('native-layer').contentWindow.__DIEP_NATIVE__.net.state.getPlayer().worldX > x + 1, held.x);
        const released = await sample('release D', 'keyup', up, 'KeyD');
        await sample('press again', 'keydown', down, 'KeyD');
        // Focus a real top-level control without its click handler restoring focus to the iframe.
        const blurred = await sample('focus leaves iframe', 'blur', () => test.locator('button[data-view="mix"]').focus());
        await up();
        await test.locator('button[data-view="mix"]').click();
        await test.keyboard.press('c');
        await test.keyboard.press('e');
        await test.waitForFunction(() => {
            const { autoFire, autoSpin } = document.getElementById('native-layer').contentWindow.__DIEP_NATIVE__.input;
            return autoFire && autoSpin;
        }, null, { timeout: 5000 });
        const state = await test.evaluate(() => {
            const native = document.getElementById('native-layer').contentWindow;
            const { net, input } = native.__DIEP_NATIVE__;
            // Even the compatible debug API must not create a second connection in passive mode.
            native.Game.reconnect();
            const { x, y } = net.state.getPlayer();
            const { serverStart, sentAttempts } = window.__mixInputProbe;
            return { nativeSocket: !!net.socket, serverMoved: x !== serverStart[0] || y !== serverStart[1],
                sentAttempts, autoFire: input.autoFire, autoSpin: input.autoSpin };
        });
        const result = { right, left, held, released, blurred, ...state };
        if (sockets.length !== 1 || result.nativeSocket) throw new Error(`Expected one connection: ${JSON.stringify(sockets)}`);
        if (![right, left].every(({ error }) => Number.isFinite(error) && error <= .025) || Math.cos(right.angle - left.angle) > -.6 ||
            !(held.vx > held.before && released.vx < released.before && blurred.vx < blurred.before) ||
            result.serverMoved || !result.sentAttempts) {
            throw new Error(`Aim or movement did not follow local input without sending packets: ${JSON.stringify(result)}`);
        }
        return { result, sockets };
    } finally {
        await context.close();
    }
}
