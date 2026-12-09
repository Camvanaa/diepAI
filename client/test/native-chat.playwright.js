// Run against a loopback Native proxy. Use ?legacy=1 for a backend built without room chat.
async (page) => {
    const base = new URL(page.url());
    if (!['127.0.0.1', 'localhost'].includes(base.hostname)) throw new Error('Use the loopback proxy');
    const browser = page.context().browser();
    const desktop = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
    const errors = [];
    const check = (ok, message) => { if (!ok) throw new Error(message); };
    const wait = (p, fn, arg, timeout = 5000) => p.waitForFunction(fn, arg, { polling: 30, timeout });
    const chatButton = p => p.locator('#room-chat-toggle');
    const chatInput = p => p.locator('#room-chat-input');
    const lines = p => p.locator('#room-chat-log .room-chat-line');
    const chatFrames = new Map(), sendFrames = new Map();

    async function join(context, mode, name, legacy = false) {
        const p = await context.newPage();
        p.setDefaultTimeout(5000);
        chatFrames.set(p, []);
        sendFrames.set(p, []);
        p.on('pageerror', e => errors.push(e.message));
        p.on('websocket', ws => {
            ws.on('framereceived', ({ payload }) => { if (payload[0] === 0xf0) chatFrames.get(p).push(payload); });
            ws.on('framesent', ({ payload }) => sendFrames.get(p).push(payload));
        });
        if (legacy) await p.routeWebSocket('**/sandbox', route => {
            const server = route.connectToServer();
            const trailer = Buffer.from('diepai.chat.v1\0');
            route.onMessage(frame => server.send(typeof frame !== 'string' && frame[0] === 0
                && frame.subarray(-trailer.length).equals(trailer) ? frame.subarray(0, -trailer.length) : frame));
            server.onMessage(payload => {
                if (payload[0] === 0xf0) chatFrames.get(p).push(payload);
                route.send(payload);
            });
        });
        await p.goto(new URL(`/?mode=${mode}&perf=0`, base).href);
        await wait(p, () => window.__DIEP_NATIVE__?.net.state.arena);
        check(!await chatButton(p).isVisible(), 'Chat must be hidden in the lobby');
        if (name) {
            await p.getByRole('textbox', { name: 'Nickname' }).fill(name);
            await p.bringToFront();
            await p.keyboard.press('Enter');
            // FFA has a 10-second countdown at the start of a fresh server.
            await wait(p, () => __DIEP_NATIVE__.net.state.isAlive(), undefined, mode === 'ffa' ? 18000 : 5000);
        }
        return p;
    }

    try {
        const alice = await join(desktop, 'sandbox', '上海玩家');
        if (base.searchParams.has('legacy')) {
            await alice.keyboard.press('Enter');
            check(!await chatButton(alice).isVisible() && !await chatInput(alice).isVisible(), 'Old backend exposed a broken Chat entry');
            check(!sendFrames.get(alice).some(frame => frame[0] === 0xf0) && !errors.length, 'Legacy gaming sent chat packets or failed');
            return { legacyBackend: true };
        }
        const bob = await join(desktop, 'sandbox', 'Bob');
        const other = await join(desktop, 'ffa', 'Other room');
        const lobby = await join(desktop, 'sandbox');
        const old = await join(desktop, 'sandbox', 'Old client', true);
        await chatButton(alice).waitFor({ state: 'visible' });
        check(!await chatButton(old).isVisible(), 'Client without opt-in received a capability');

        await alice.bringToFront();
        await alice.keyboard.press('c');
        await alice.keyboard.press('e');
        await alice.keyboard.down('w');
        await wait(alice, () => __DIEP_NATIVE__.input.computeFlags() === 3);
        await alice.keyboard.press('Enter');
        check(await chatInput(alice).evaluate(input => input === document.activeElement), 'Enter did not focus the chat input');
        await alice.keyboard.up('w');
        const firstChatFrame = sendFrames.get(alice).length;
        await alice.keyboard.type('wasd cehok873');
        check(await chatInput(alice).inputValue() === 'wasd cehok873', 'Game shortcuts stole text');
        await wait(alice, () => __DIEP_NATIVE__.input.computeFlags() === 0);
        const tick = await alice.evaluate(() => __DIEP_NATIVE__.net.state.tick);
        await wait(alice, tick => __DIEP_NATIVE__.net.state.tick >= tick + 2, tick);
        const gameFrames = sendFrames.get(alice).slice(firstChatFrame).filter(frame => frame[0] === 1);
        check(gameFrames.length && gameFrames.every(frame => frame[1] === 0), 'Typing sent game controls to the server');

        const text = '你好 👋 <demo>'; // This must stay literal, not become a node.
        await chatInput(alice).fill(text);
        await chatInput(alice).evaluate(input => {
            input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
            input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
            input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
        });
        check(await chatInput(alice).isVisible() && !sendFrames.get(alice).some(frame => frame[0] === 0xf0), 'IME confirmation sent a message');
        await alice.keyboard.press('Enter');
        await chatInput(alice).waitFor({ state: 'hidden' });
        await bob.locator('#room-chat-recent').getByText(text, { exact: true }).waitFor();
        check(await lines(alice).count() === 1 && await lines(bob).count() === 1, 'Expected one server-echoed line per participant');
        check(await lines(bob).textContent() === `上海玩家: ${text}` && !await lines(bob).locator('demo').count(), 'Unicode or plain-text rendering failed');
        check([other, lobby].every(p => chatFrames.get(p).every(frame => frame[1] === 0)) && !chatFrames.get(old).length,
            'Message leaked out of the active Native clients in the room');
        await wait(alice, () => __DIEP_NATIVE__.input.computeFlags() === 1 && __DIEP_NATIVE__.input.autoSpin);
        await alice.keyboard.press('e');
        await alice.keyboard.press('c');

        await alice.keyboard.press('Enter');
        await chatInput(alice).fill('draft');
        await alice.keyboard.press('Escape');
        await alice.keyboard.press('Enter');
        check(await chatInput(alice).inputValue() === 'draft', 'Escape sent or discarded the draft');
        await alice.keyboard.press('Home');
        check(!await chatInput(alice).isVisible() && await alice.locator('#nativeConsole').isVisible(), 'Console and chat competed for focus');
        await alice.keyboard.press('Escape');

        await alice.keyboard.down('o');
        await wait(alice, () => __DIEP_NATIVE__.net.state.isShowingDeathScreen());
        await alice.keyboard.up('o');
        check(!await chatButton(alice).isVisible(), 'Death screen exposed the composer');
        await alice.keyboard.press('Enter');
        await wait(alice, () => !__DIEP_NATIVE__.net.state.isShowingDeathScreen());
        await alice.getByRole('button', { name: 'FFA', exact: true }).click();
        await wait(alice, () => __DIEP_NATIVE__.net.currentGamemode === 'ffa' && __DIEP_NATIVE__.net.state.accepted);
        check(!await lines(alice).count() && !await chatInput(alice).inputValue(), 'Room change carried over history or draft');

        const phone = await join(mobile, 'sandbox', 'Touch');
        await chatButton(phone).tap();
        check(await chatInput(phone).evaluate(input => input === document.activeElement && parseFloat(getComputedStyle(input).fontSize) >= 16),
            'Touch did not focus the mobile-sized input');
        await phone.setViewportSize({ width: 844, height: 230 }); // short landscape viewport with keyboard
        await wait(phone, () => {
            const stage = document.querySelector('#game-stage').getBoundingClientRect();
            const input = document.querySelector('#room-chat-input').getBoundingClientRect();
            return input.width > 100 && input.height >= 44 && input.top >= stage.top && input.bottom <= stage.bottom;
        });
        await chatInput(phone).fill('Touch send');
        await phone.getByRole('button', { name: 'Send', exact: true }).tap();
        await bob.locator('#room-chat-recent').getByText('Touch send', { exact: true }).waitFor();
        check(!errors.length, errors.join('; '));
        return { sameRoom: true, otherRoom: false, legacyClient: true, ime: true, controlsPaused: true, roomReset: true, touch: true };
    } finally { await mobile.close(); await desktop.close(); }
}
