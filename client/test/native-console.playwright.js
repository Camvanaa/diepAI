// Exercise the native scrollbar and real command replies. In headless Chromium,
// launch with ignoreDefaultArgs: ['--hide-scrollbars'] to exercise thumb dragging.
async (page) => {
    const url = new URL('/?mode=sandbox', page.url());
    if (!['127.0.0.1', 'localhost'].includes(url.hostname)) throw new Error('Use the loopback proxy');
    const context = await page.context().browser().newContext({ viewport: { width: 1024, height: 640 } });
    const p = await context.newPage();
    try {
        await p.goto(url.href);
        const nickname = p.getByRole('textbox', { name: 'Nickname' });
        await nickname.fill('ConsoleFixture');
        await nickname.press('Enter');
        await p.waitForFunction(() => __DIEP_NATIVE__?.net.state.isAlive());

        await p.keyboard.press('Home');
        const cmd = p.locator('#nativeConsole input');
        const log = p.locator('#nativeConsole > div').first();
        await cmd.waitFor({ state: 'visible' });
        await p.evaluate(() => {
            for (let i = 0; i < 300; i++) __DIEP_NATIVE__.console.log(`history line ${i}`);
        });
        const geometry = await log.evaluate(el => {
            const b = el.getBoundingClientRect();
            return { x: b.left, y: b.top, width: b.width, height: b.height, gutter: el.offsetWidth - el.clientWidth,
                top: el.scrollTop, max: el.scrollHeight - el.clientHeight };
        });
        if (geometry.max - geometry.top > 2 || geometry.max < 300) throw new Error('Console did not initially follow the log tail');
        await p.mouse.move(geometry.x + 30, geometry.y + 40);
        await p.mouse.wheel(0, -Math.round(geometry.max / 2));
        await p.waitForFunction(max => Math.abs(document.querySelector('#nativeConsole > div').scrollTop - max / 2) < 4, geometry.max);
        let before = await log.evaluate(el => el.scrollTop);
        if (geometry.gutter > 0) {
            // The midpoint is inside the thumb regardless of minimum thumb size or arrow buttons.
            const x = geometry.x + geometry.width - geometry.gutter / 2;
            const y = geometry.y + geometry.height / 2;
            await p.mouse.move(x, y);
            await p.mouse.down();
            await p.mouse.move(x, y - 35, { steps: 6 });
            await p.mouse.up();
            const dragged = await log.evaluate(el => el.scrollTop);
            if (dragged >= before - 100) throw new Error(`The scrollbar thumb did not move the log: ${before} -> ${dragged}`);
            before = dragged;
        }
        const beforeLine = await log.evaluate(el => el.scrollTop - el.firstElementChild.getBoundingClientRect().height);
        await p.evaluate(() => __DIEP_NATIVE__.console.log('incoming while reading history'));
        const after = await log.evaluate(el => el.scrollTop);
        if (Math.abs(after - beforeLine) > 2) throw new Error(`New output moved the viewport from ${before} to ${after} instead of holding the visible lines`);

        const call = async text => { await cmd.fill(text); await cmd.press('Enter'); };
        await call('bot_info');
        await call('bot_model');
        await p.waitForFunction(() => {
            const text = document.querySelector('#nativeConsole').textContent;
            return text.includes('vs players: AI') && text.includes('AI model now:');
        }, undefined, { timeout: 4000 });
        const duplicates = await p.evaluate(() => __DIEP_NATIVE__.net.state.notifications.filter(n => /^(cmd-callback|bot-model-)/.test(n.id)).map(n => n.id));
        if (duplicates.length) throw new Error(`Command replies also popped up in the game: ${duplicates}`);
        if (await log.evaluate(el => getComputedStyle(el).colorScheme) !== 'dark') throw new Error('Console scroller does not use a dark native color scheme');

        // Follow again once the operator scrolls back to the end.
        await log.evaluate(el => { el.scrollTop = el.scrollHeight; });
        await p.evaluate(() => __DIEP_NATIVE__.console.log('incoming at the tail'));
        if (await log.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop) > 2) throw new Error('Console did not resume following the tail');
        return { draggedNativeThumb: geometry.gutter > 0, heldScroll: true, privateReply: true, modelList: true };
    } finally { await context.close(); }
}
