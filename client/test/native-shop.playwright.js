// Run against the loopback Native proxy with a sandbox server.
async (page) => {
    const base = new URL(page.url());
    if (!['127.0.0.1', 'localhost'].includes(base.hostname)) throw new Error('Use the loopback proxy');
    const context = await page.context().browser().newContext({ viewport: { width: 1280, height: 720 } });
    const check = (ok, message) => { if (!ok) throw new Error(message); };
    try {
        const p = await context.newPage();
        const errors = [];
        p.on('pageerror', e => errors.push(e.message));
        p.setDefaultTimeout(5000);
        const shop = p.locator('#petal-shop[open]');
        await p.goto(new URL('/?mode=sandbox&perf=0', base).href);
        await p.waitForFunction(() => window.__DIEP_NATIVE__?.net.state.arena);
        await p.keyboard.press('Tab');
        check(!await shop.count(), 'Shop opened in lobby');
        await p.locator('.ah-play').click();
        await p.waitForFunction(() => window.__DIEP_NATIVE__.net.state.isAlive());
        await p.keyboard.press('y');
        await p.keyboard.down('w');
        await p.keyboard.down('Tab');
        await p.keyboard.down('Tab');
        await p.keyboard.up('Tab');
        await shop.waitFor();
        await p.keyboard.press('e');
        await p.keyboard.press('n');
        await p.keyboard.press('1');
        await shop.locator('.ps-item').first().click();
        check(await p.evaluate(() => {
            const { input, hud } = window.__DIEP_NATIVE__;
            return !input.keys.size && !input.mouseDownLeft && !input.autoFire && !input.autoTargetDisabled
                && !input.statQueue.length && !hud.showClassTree;
        }), 'Held keys, click, class tree or gameplay actions leaked through shop');
        await p.keyboard.up('w');
        const counts = await shop.locator('.ps-items').evaluateAll(lists => lists.map(el => el.childElementCount));
        check(counts.join() === '3,5,12,10,6,2', 'Incorrect Legacy catalogue');
        check(await shop.locator('.ps-slots li').count() === 7, 'Expected seven empty slots');
        await shop.locator('.ps-item').evaluateAll(async tiles => {
            for (const tile of tiles) {
                const label = tile.getAttribute('aria-label');
                const svg = tile.querySelector('svg');
                if (svg) {
                    if (svg.querySelector('text')?.textContent !== label) throw new Error('Missing label ' + label);
                } else {
                    const img = new Image();
                    img.src = getComputedStyle(tile).backgroundImage.slice(5, -2);
                    await img.decode();
                    if (img.naturalWidth !== 556 || img.naturalHeight !== 556) throw new Error('Missing HD ' + label);
                }
            }
        });
        for (const [width, height] of [[1280, 720], [1366, 768], [700, 370], [320, 568], [390, 844]]) {
            await p.setViewportSize({ width, height });
            check(await shop.evaluate(el => {
                const grid = el.querySelector('.ps-catalogue');
                const bounds = el.getBoundingClientRect();
                const last = el.querySelector('.ps-slots li:last-child').getBoundingClientRect();
                return grid.scrollWidth <= grid.clientWidth && grid.clientHeight > 0 &&
                    (innerHeight < 720 || innerWidth < 680 || grid.scrollHeight <= grid.clientHeight) &&
                    bounds.left >= 0 && bounds.top >= 0 && last.right <= bounds.right && last.bottom <= innerHeight;
            }), 'Shop overflow at ' + width + 'x' + height);
        }
        await p.setViewportSize({ width: 1280, height: 720 });
        await p.keyboard.press('Tab');
        check(!await shop.count(), 'Tab did not close shop');
        await p.keyboard.press('Tab');
        await p.keyboard.press('Escape');
        await shop.waitFor({ state: 'hidden' });
        await p.keyboard.press('Tab');
        await shop.getByRole('button', { name: 'Close shop' }).click();
        check(!await shop.count(), 'Close button failed');
        await p.keyboard.press('Tab');
        await p.keyboard.press('Home');
        await p.keyboard.press('Tab');
        check(!await shop.count() && await p.evaluate(() => window.__DIEP_NATIVE__.console.isOpen), 'Console conflict');
        await p.keyboard.press('Home');
        await p.keyboard.press('Enter');
        if (await p.locator('#room-chat-input').isVisible()) {
            await p.keyboard.press('Tab');
            check(!await shop.count(), 'Chat conflict');
        }
        check(!errors.length, errors.join(', '));
        return { counts, slots: 7, viewports: 5, controls: true };
    } finally { await context.close(); }
}
