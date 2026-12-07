// Real keyboard + trusted iframe blur, then tab visibility loss with the owner's RAF parked.
// C/E are persistent switches; physical buttons release, including while RAF cannot send them.
async (page) => {
    const base = new URL(page.url());
    if (!['127.0.0.1', 'localhost'].includes(base.hostname)) throw new Error('Use the loopback proxy');
    const results = [], errors = [];
    const inputBits = payload => {
        if (typeof payload === 'string' || payload[0] !== 1) return;
        let bits = 0, shift = 0, at = 1;
        do { bits |= (payload[at] & 127) << shift; shift += 7; } while (payload[at++] & 128);
        return bits;
    };
    for (const mix of [false, true]) {
        const context = await page.context().browser().newContext({ viewport: { width: 1280, height: 720 } });
        const path = mix ? '/mix/' : '/';
        let phase = 'connect', p, timeout;
        try {
            p = await context.newPage();
            p.setDefaultTimeout(5000);
            const sockets = [], sent = [];
            let backlog, releasePackets, bufferedUpdate;
            await p.routeWebSocket('**/sandbox', socket => {
                const server = socket.connectToServer();
                server.onMessage(data => {
                    if (!backlog) { socket.send(data); return; }
                    backlog.push(data);
                    if (typeof data !== 'string' && data[0] === 0) bufferedUpdate?.();
                });
                releasePackets = () => {
                    const saved = backlog;
                    backlog = undefined;
                    saved.forEach(data => socket.send(data));
                };
            });
            p.on('websocket', ws => {
                sockets.push(ws);
                ws.on('framesent', ({ payload }) => {
                    const bits = inputBits(payload);
                    if (bits !== undefined) sent.push({ bits, bytes: Array.from(payload).join(',') });
                });
            });
            await context.addInitScript(() => localStorage.setItem('gamemode', 'sandbox'));
            if (mix) await p.goto(new URL('/mix/', base).href);
            else {
                // Native's real root in a test-only wrapper gives blur the same trusted browser
                // boundary as /mix/, rather than assigning an internal "focused" variable.
                const fixture = new URL('/focus-fixture.html', base).href;
                await p.route(fixture, route => route.fulfill({ contentType: 'text/html', body: `<!doctype html>
                    <style>body{margin:0}iframe{position:fixed;inset:0;width:100%;height:100%;border:0}button{position:fixed;right:0;top:0}</style>
                    <iframe id="native-layer" src="/?mode=sandbox&perf=0"></iframe><button id="away">Focus away</button>` }));
                await p.goto(fixture);
            }
            await p.waitForFunction(() => document.querySelector('#native-layer').contentWindow.__DIEP_NATIVE__?.net.state.camera);
            await p.evaluate(() => {
                window.focusGame = document.querySelector('#native-layer').contentWindow.__DIEP_NATIVE__;
                window.focusOwner = (document.querySelector('#wasm-layer') || document.querySelector('#native-layer')).contentWindow;
                window.focusProbe = { serial: 0, blurs: 0, latest: null, events: [] };
                focusOwner.addEventListener('blur', e => { if (e.isTrusted) focusProbe.blurs++; });
                for (const name of ['focus', 'blur', 'keydown', 'keyup']) focusOwner.addEventListener(name, e => {
                    focusProbe.events.push([name, e.code, e.isTrusted]);
                    if (focusProbe.events.length > 20) focusProbe.events.shift();
                });
                const prepare = focusGame.renderer.prepareFrame;
                focusGame.renderer.prepareFrame = function (...args) {
                    const result = prepare.apply(this, args), input = args[5];
                    focusProbe.latest = { serial: ++focusProbe.serial, flags: input.flags, autoSpin: input.autoSpin,
                        autoFire: focusGame.input.autoFire, holdU: focusGame.input.holdUpgradePreview, holdM: focusGame.input.holdMaxStat };
                    return result;
                };
                focusOwner.Game.spawn('FocusFixture');
            });
            await p.waitForFunction(() => focusGame.net.state.isAlive() && focusGame.renderer.predictor.active);
            const toggle = async (key, field) => {
                const before = await p.evaluate(field => focusGame.input[field], field);
                await p.keyboard.down(key);
                await p.waitForFunction(([field, before]) => focusGame.input[field] !== before, [field, before], { polling: 20 });
                await p.keyboard.up(key);
            };
            phase = 'enable C/E';
            await p.mouse.click(640, 360);
            await toggle('c', 'autoSpin');
            await toggle('e', 'autoFire');
            await p.waitForFunction(() => focusProbe.latest?.autoSpin && focusProbe.latest.autoFire && focusProbe.latest.flags === 1);
            await p.keyboard.down('d');
            await p.keyboard.down('Shift');
            await p.keyboard.down('u');
            await p.keyboard.down('m');
            await p.mouse.down();
            await p.waitForFunction(() => focusProbe.latest.flags === 145);
            phase = 'trusted blur';
            const before = await p.evaluate(() => focusProbe.serial);
            await p.locator(mix ? '#controls button[data-view=mix]' : '#away').focus();
            await p.waitForFunction(before => focusProbe.blurs && focusProbe.serial > before + 1, before);
            const blurred = await p.evaluate(() => focusProbe.latest);
            if (!blurred.autoSpin || !blurred.autoFire || blurred.flags !== 1 || blurred.holdU || blurred.holdM) {
                throw new Error(`trusted blur disabled C/E or retained physical input: ${JSON.stringify(blurred)}`);
            }
            await p.mouse.up();
            for (const key of ['d', 'Shift', 'u', 'm']) await p.keyboard.up(key);
            await p.mouse.click(640, 360);
            await p.waitForFunction(() => focusProbe.latest.flags === 1 && focusProbe.latest.autoSpin);
            await p.evaluate(() => {
                window.parkedFocusFrames = [];
                window.realFocusRAF = focusOwner.requestAnimationFrame;
                focusOwner.requestAnimationFrame = cb => { parkedFocusFrames.push(cb); return 0; };
            });
            await p.waitForFunction(() => parkedFocusFrames.length, undefined, { polling: 20 });
            phase = 'hidden input without RAF';
            sent.length = 0;
            const tick = await p.evaluate(() => {
                Object.defineProperty(focusOwner.document, 'hidden', { value: true, configurable: true });
                focusOwner.document.dispatchEvent(new Event('visibilitychange'));
                return focusGame.net.state.tick;
            });
            await p.waitForFunction(tick => focusGame.net.state.tick >= tick + 4, tick, { polling: 20 });
            const hidden = await p.evaluate(() => ({ autoFire: focusGame.input.autoFire, autoSpin: focusGame.input.autoSpin }));
            // The pinned client can also report its adblock bit (11); it is not a held game control.
            if (!hidden.autoFire || !hidden.autoSpin || sent.length < 3 || sent.some(x => (x.bits & ~(1 << 11)) !== 1) || new Set(sent.map(x => x.bytes)).size < 2) {
                throw new Error(`C/E stopped without RAF: ${JSON.stringify({ hidden, sent })}`);
            }
            await p.evaluate(() => {
                delete focusOwner.document.hidden;
                focusOwner.document.dispatchEvent(new Event('visibilitychange'));
                focusOwner.requestAnimationFrame = realFocusRAF;
                // The loader also parks ping callbacks; never discard the pending game loop.
                parkedFocusFrames.splice(0).forEach(cb => focusOwner.requestAnimationFrame(cb));
            });
            phase = 'toggle off after visibility restore';
            await toggle('c', 'autoSpin');
            await toggle('e', 'autoFire');
            await p.waitForFunction(() => !focusProbe.latest.autoSpin && !focusProbe.latest.autoFire && focusProbe.latest.flags === 0);
            phase = 'enable before death';
            await toggle('c', 'autoSpin');
            await toggle('e', 'autoFire');
            await p.waitForFunction(() => focusProbe.latest.autoSpin && focusProbe.latest.autoFire);
            // Hold the real server's death packets until after RAF is parked. This catches
            // switches carrying into a new life without fabricating a camera or deletion.
            backlog = [];
            phase = 'buffer real death packets';
            const deathPackets = new Promise((resolve, reject) => {
                let updates = 2;
                timeout = setTimeout(() => reject(new Error('No buffered server updates')), 4000);
                bufferedUpdate = () => { if (--updates === 0) { clearTimeout(timeout); resolve(); } };
            });
            await p.keyboard.down('o');
            await deathPackets;
            bufferedUpdate = undefined;
            await p.evaluate(() => {
                parkedFocusFrames = [];
                focusOwner.requestAnimationFrame = cb => { parkedFocusFrames.push(cb); return 0; };
            });
            await p.waitForFunction(() => parkedFocusFrames.length, undefined, { polling: 20 });
            phase = 'dead tank without RAF';
            await p.evaluate(() => {
                Object.defineProperty(focusOwner.document, 'hidden', { value: true, configurable: true });
                focusOwner.document.dispatchEvent(new Event('visibilitychange'));
            });
            releasePackets();
            await p.waitForFunction(() => focusGame.net.state.isShowingDeathScreen(), undefined, { timeout: 4000, polling: 20 });
            const deadTick = await p.evaluate(() => focusGame.net.state.tick);
            await p.waitForFunction(tick => focusGame.net.state.tick >= tick + 2, deadTick, { timeout: 4000, polling: 20 });
            const afterDeath = await p.evaluate(() => ({ autoFire: focusGame.input.autoFire, autoSpin: focusGame.input.autoSpin }));
            if (afterDeath.autoFire || afterDeath.autoSpin) throw new Error(`Dead tank retained C/E without RAF: ${JSON.stringify(afterDeath)}`);
            if ((sent.at(-1)?.bits & ~(1 << 11)) !== 0) throw new Error(`Dead tank did not release the last automatic input: ${JSON.stringify(sent.at(-1))}`);
            await p.keyboard.up('o');
            if (sockets.length !== 1) throw new Error(`Expected one game socket, got ${sockets.length}`);
            results.push({ path, trustedBlur: true, physicalInputReleased: true, automaticInputWithoutRAF: true,
                switchesStillToggleOff: true, deadTankClearsSwitchesWithoutRAF: true });
        } catch (error) {
            const detail = await p?.evaluate(() => ({ latest: window.focusProbe?.latest, events: window.focusProbe?.events,
                active: document.activeElement?.id, ownerActive: window.focusOwner?.document.activeElement?.id,
                engine: document.querySelector('#wasm-layer') && focusOwner.eval(`({ running: Module.isRunning, exception: Module.exception,
                    mainFunc: Module.mainFunc, gate: Module.HEAPU32[50448 >>> 2], C: Module.HEAPU8[50304], E: Module.HEAPU8[104465],
                    hidden: document.hidden, paused: Game.socket.inputPaused, keepAutomatic: Game.socket.keepAutomatic })`),
                parked: window.parkedFocusFrames?.length,
                alive: window.focusGame?.net.state.isAlive(), death: window.focusGame?.net.state.isShowingDeathScreen() })).catch(() => undefined);
            errors.push(`${path} ${phase}: ${error.message}; ${JSON.stringify(detail)}`);
        }
        finally { clearTimeout(timeout); await context.close(); }
    }
    if (errors.length) throw new Error(errors.join('; '));
    return results;
}
