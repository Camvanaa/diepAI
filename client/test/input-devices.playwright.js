// Run from a loopback /mix/ page backed by the local sandbox, using Chromium.
async (page) => {
    const base = new URL(page.url());
    if (!['127.0.0.1', 'localhost'].includes(base.hostname) || base.pathname !== '/mix/') throw new Error('Open loopback /mix/ first');
    const results = [];
    const assert = (ok, message, data) => { if (!ok) throw new Error(`${message}: ${JSON.stringify(data)}`); };
    const inputBits = ({ payload }) => typeof payload !== 'string' && payload[0] === 1
        ? (payload[1] & 31) | (payload[1] & 128 ? (payload[2] & 1) << 7 : 0) : -1;
    for (const mix of [false, true]) {
        for (const mobile of [true, false]) {
            const c = await page.context().browser().newContext({ viewport: mobile ? { width: 390, height: 844 }
                : { width: 960, height: 540 }, isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1 });
            try {
                const p = await c.newPage(), sockets = [], requests = [], errors = [];
                p.setDefaultTimeout(8000);
                p.on('request', r => requests.push(r.url()));
                p.on('pageerror', e => errors.push(e.message));
                p.on('dialog', d => d.dismiss());
                p.on('websocket', s => sockets.push(s));
                await p.addInitScript(mobile => {
                    if (!['/', '/mix/', '/mix/wasm.html'].includes(location.pathname)) return;
                    localStorage.setItem('gamemode', mobile ? 'ffa' : 'sandbox');
                    if (window === top) {
                        window.testPad = { index: 2, id: 'USB test pad', mapping: 'standard', axes: [0, 0, 0, 0],
                            buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })) };
                        window.testEpoch = 0;
                    }
                    Object.defineProperty(navigator, 'getGamepads', { value: () => [null, null, top.testPad] });
                }, mobile);
                await p.goto(new URL(mix ? '/mix/' : '/', base).href, { waitUntil: 'domcontentloaded' });
                await p.waitForFunction(() => (document.querySelector('#native-layer')?.contentWindow || window).__DIEP_NATIVE__?.net.state.camera);
                await p.evaluate(() => {
                    window.view = document.querySelector('#native-layer')?.contentWindow || window;
                    window.owner = document.querySelector('#wasm-layer')?.contentWindow || window;
                    window.game = view.__DIEP_NATIVE__;
                    window.probe = { first: {}, mostRecent: null };
                    const prepare = game.renderer.prepareFrame;
                    game.renderer.prepareFrame = function (...args) {
                        const result = prepare.apply(this, args);
                        const ctx = args[5];
                        const ent = game.net.state.getPlayer();
                        const sample = { flags: ctx?.flags ?? 0, angle: ent?.worldAngle, vx: this.predictor.vx, x: ent?.x, y: ent?.y };
                        probe.mostRecent = sample;
                        probe.first[testEpoch] ??= sample;
                        return result;
                    };
                });
                const entry = p.locator(mix ? '.touch-enter' : '#lobbyOverlay .mobile-play');
                const name = mix ? p.frameLocator('#wasm-layer').locator('#textInput') : p.getByRole('textbox', { name: 'Nickname' });
                await name.waitFor();
                const pad = data => p.evaluate(data => {
                    const gp = window.savedPad ??= window.testPad;
                    if (data.connected !== undefined) window.testPad = data.connected ? gp : null;
                    if (data.axes) gp.axes = data.axes;
                    if (data.buttons) gp.buttons.forEach((b, i) => {
                        b.value = data.buttons[i] || 0;
                        b.pressed = b.value === 1;
                    });
                    return ++window.testEpoch;
                }, data);
                const first = async id => {
                    await p.waitForFunction(id => probe.first[id], id);
                    return p.evaluate(id => probe.first[id], id);
                };
                let tap, pads;
                if (mobile) {
                    if (mix) {
                        const room = await p.evaluate(() => {
                            const { servers } = game.net, u = Math.max(owner.innerWidth / 1920, owner.innerHeight / 1080);
                            const col = servers.findIndex(s => s.gamemode === 'sandbox');
                            return { x: owner.innerWidth / 2 + (col - (servers.length - 1) / 2) * 95 * u, y: 55 * u };
                        });
                        await p.touchscreen.tap(room.x, room.y);
                    } else await p.getByRole('button', { name: 'Sandbox' }).tap();
                    await p.waitForFunction(() => game.net.currentGamemode === 'sandbox' && game.net.state.accepted);
                    await name.tap();
                    await name.fill('Touch tester');
                    assert(await name.evaluate(el => parseFloat(getComputedStyle(el).fontSize) >= 16), 'nickname zoom guard');
                    await entry.tap();
                    const cdp = await c.newCDPSession(p);
                    tap = (type, touchPoints) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
                    pads = () => p.locator('.touch-pad').evaluateAll(els => els.map((el, id) => {
                        const b = el.getBoundingClientRect();
                        return { id: id + 1, x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) };
                    }));
                } else {
                    // The first press opens the lobby (or exposes the pad, if a prior blur armed a neutral gate).
                    await first(await pad({ buttons: {} }));
                    await pad({ buttons: { 9: 1 } });
                }
                await p.waitForFunction(() => game.net.state.isAlive() && game.renderer.predictor.active);
                await p.evaluate(() => {
                    // Freeze the authoritative motion. Both input paths must still predict the next frame.
                    const socket = mixOrNativeSocket();
                    window.resumeSends = socket.send.bind(socket);
                    socket.send = () => {};
                    function mixOrNativeSocket() { return owner !== window ? owner.Game.socket : game.net.socket; }
                });
                if (mobile) {
                    await p.locator('.touch-sticks').waitFor();
                    for (const view of mix ? ['mix', 'native', 'wasm'] : ['native']) {
                        if (mix) await p.locator(`#controls button[data-view=${view}]`).tap();
                        const points = await pads();
                        const end = { x: points[1].x, y: points[1].y - 38 };
                        const epoch = await p.evaluate(({ x, y }) => {
                            const id = testEpoch + 1;
                            const watch = e => {
                                if (e.pointerType === 'touch' && Math.abs(e.clientX - x) <= 1 && Math.abs(e.clientY - y) <= 1) {
                                    owner.removeEventListener('pointermove', watch);
                                    testEpoch = id;
                                }
                            };
                            owner.addEventListener('pointermove', watch);
                            return id;
                        }, end);
                        await tap('touchStart', points);
                        await tap('touchMove', [{ ...points[0], x: points[0].x + 38 }, { ...points[1], ...end }]);
                        const frame = await first(epoch);
                        assert((frame.flags & 31) === 17 && frame.vx > 0 && Math.abs(frame.angle + Math.PI / 2) < .13,
                            `${view}: the first frame combines two touch pointers`, frame);
                        await tap('touchCancel', []);
                        await p.waitForFunction(() => (probe.mostRecent.flags & 159) === 0 && !document.querySelector('[data-held]'));
                    }
                    await p.setViewportSize({ width: 844, height: 390 });
                    await p.waitForFunction(() => view.innerWidth > view.innerHeight && game.renderer.viewW === 844);
                    const points = await pads();
                    await tap('touchStart', points);
                    await tap('touchMove', [{ ...points[0], x: points[0].x - 40 }, { ...points[1], y: points[1].y + 37 }]);
                    await p.waitForFunction(() => game.renderer.predictor.vx < 0 && (probe.mostRecent.flags & 31) === 5);
                    await tap('touchEnd', []);
                    await p.waitForFunction(() => (probe.mostRecent.flags & 159) === 0);
                } else {
                    await first(await pad({ buttons: {} }));
                    if (mix) await p.locator('#controls button[data-view=native]').click();
                    await first(await pad({ axes: [0, 0, 0, 0], buttons: {} }));
                    const frame = await first(await pad({ axes: [-.72, -.03, 0, 1], buttons: { 7: .60, 6: .65 } }));
                    assert((frame.flags & 159) === 133 && frame.vx < 0 && Math.abs(frame.angle - Math.PI / 2) < .13,
                        'first live pad sample has movement, aim and both analog triggers', frame);
                    const gone = await first(await pad({ connected: false }));
                    assert((gone.flags & 159) === 0, 'unplug releases every bit', gone);
                    const hot = await first(await pad({ connected: true }));
                    assert((hot.flags & 159) === 0, 'hot-plug must wait for neutral', hot);
                    await first(await pad({ axes: [0, 0, 0, 0], buttons: {} }));
                }
                await p.evaluate(() => {
                    const socket = owner === window ? game.net.socket : owner.Game.socket;
                    socket.send = resumeSends;
                    if (owner !== window) owner.input.execute('game_set_level 45');
                    else game.net.sendCommand('game_set_level', ['45']);
                });
                await p.waitForFunction(() => game.net.state.camera?.level === 45);
                const target = (kind) => p.evaluate(kind => {
                    const { viewW: w, viewH: h } = game.renderer;
                    const u = Math.max(w / 1920, h / 1080);
                    return kind === 'stat' ? { x: 105 * u, y: h - 40 * u } : { x: 100 * u, y: 122 * u };
                }, kind);
                const choose = async kind => {
                    const pos = await target(kind);
                    if (mobile) {
                        await p.waitForFunction(pos => game.hud.hasMenuTarget(pos.x, pos.y), pos);
                        return p.touchscreen.tap(pos.x, pos.y);
                    }
                    // Move the actual virtual cursor with axes, then select with A. No direct menu invocation.
                    await first(await pad({ buttons: { 3: 1 }, axes: [0, 0, 0, 0] }));
                    await p.waitForFunction(pos => game.hud.hasMenuTarget(pos.x, pos.y), pos);
                    await first(await pad({ buttons: {}, axes: [0, 0, 0, 0] }));
                    await p.evaluate(async pos => {
                        const el = document.querySelector('.pad-cursor');
                        for (let i = 0; i < 220; i++) {
                            const b = el.getBoundingClientRect();
                            const dx = pos.x - (b.width ? b.x + b.width / 2 : innerWidth / 2);
                            const dy = pos.y - (b.height ? b.y + b.height / 2 : innerHeight / 2);
                            const len = Math.hypot(dx, dy);
                            if (len < 3.5) { testPad.axes = [0, 0, 0, 0]; return; }
                            const speed = Math.max(.19, Math.min(1, len * .04));
                            testPad.axes = [dx / len * speed, dy / len * speed, 0, 0];
                            await new Promise(requestAnimationFrame);
                        }
                        throw new Error('Gamepad cursor did not reach menu item');
                    }, pos);
                    await first(await pad({ axes: [0, 0, 0, 0], buttons: { 0: 1 } }));
                    await first(await pad({ buttons: {} }));
                    await first(await pad({ buttons: { 1: 1 } }));
                    await first(await pad({ buttons: {} }));
                };
                await choose('stat');
                try { await p.waitForFunction(() => game.net.state.camera.statLevels[0] === 1); }
                catch (error) {
                    const info = await p.evaluate(() => ({ stats: game.net.state.camera.statLevels, available: game.net.state.camera.statsAvailable,
                        scene: probe.mostRecent, cursor: document.querySelector('.pad-cursor')?.style.transform }));
                    throw new Error(`stat selection: ${mix ? 'mix' : 'native'} ${mobile ? 'touch' : 'pad'} ${JSON.stringify(info)}`, { cause: error });
                }
                await choose('tank');
                try { await p.waitForFunction(() => game.net.state.camera.tank !== 0); }
                catch (error) { throw new Error(`tank selection: ${mix ? 'mix' : 'native'} ${mobile ? 'touch' : 'pad'}`, { cause: error }); }
                await p.keyboard.down('o');
                try { await p.waitForFunction(() => game.net.state.isShowingDeathScreen()); }
                finally { await p.keyboard.up('o'); }
                if (!mobile) {
                    await p.waitForFunction(() => game.hud.continueReady);
                    await first(await pad({ buttons: {} }));
                    await pad({ buttons: { 9: 1 } });
                    await p.waitForFunction(() => !game.net.state.isShowingDeathScreen());
                    if (mix) await name.waitFor();
                    else await p.getByRole('button', { name: 'Spawn' }).waitFor();
                    await first(await pad({ buttons: {} }));
                    await pad({ buttons: { 9: 1 } });
                } else {
                    if (mix) await p.getByRole('button', { name: 'Continue' }).tap();
                    else {
                        const pos = await p.evaluate(() => {
                            const { viewW: w, viewH: h } = game.renderer;
                            return { x: w / 2, y: h / 2 + 99 * Math.max(w / 1920, h / 1080) };
                        });
                        await p.waitForFunction(pos => game.hud.hasMenuTarget(pos.x, pos.y), pos);
                        await p.touchscreen.tap(pos.x, pos.y);
                    }
                    await p.waitForFunction(() => !game.net.state.isShowingDeathScreen());
                    await entry.tap();
                }
                await p.waitForFunction(() => game.net.state.isAlive());
                assert(sockets.length === (mobile ? 2 : 1) && sockets.filter(s => !s.isClosed()).length === 1 &&
                    (!mix || await p.evaluate(() => game.net.socket === null)), 'one authority socket (also after switching rooms)', sockets.map(s => s.url()));
                if (!mobile) {
                    await first(await pad({ axes: [0, 0, 0, 0], buttons: {} }));
                    const ws = sockets[0];
                    const sent = (bits) => ws.waitForEvent('framesent', { predicate: ev => inputBits(ev) === bits, timeout: 5000 });
                    await Promise.all([sent(17), pad({ axes: [.8, 0, 0, -1], buttons: { 7: .65 } })]);
                    await p.evaluate(() => {
                        const request = owner.requestAnimationFrame;
                        window.parked = { request, frame: null };
                        owner.requestAnimationFrame = callback => { parked.frame = callback; return 0; };
                    });
                    await p.waitForFunction(() => parked.frame, undefined, { polling: 20 });
                    await Promise.all([sent(0), p.evaluate(() => {
                        Object.defineProperty(owner.document, 'hidden', { value: true, configurable: true });
                        owner.document.dispatchEvent(new Event('visibilitychange'));
                    })]);
                    const resume = await p.evaluate(() => {
                        delete owner.document.hidden;
                        owner.document.dispatchEvent(new Event('visibilitychange'));
                        owner.requestAnimationFrame = parked.request;
                        owner.requestAnimationFrame(parked.frame);
                        return ++testEpoch;
                    });
                    assert((await first(resume)).flags === 0, 'held pad must not resume firing after tab visibility loss');
                }
                assert(mix || !requests.some(url => /\.wasm\b/.test(url)), 'standalone did not fetch a WASM binary', requests);
                assert(errors.length === 0, 'browser exceptions', errors);
                results.push({ path: mix ? '/mix/' : '/', device: mobile ? 'two touch pointers' : 'standard pad in slot 2' });
            } finally {
                await c.close();
            }
        }
    }
    return results;
}
