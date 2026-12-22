// Run on a private loopback fixture with a configured SANDBOX_ADMIN_PASSWORD.
async (page, password) => {
    const base = new URL(page.url());
    if (!['127.0.0.1', 'localhost'].includes(base.hostname) || !password) throw new Error('Use a local test server with a password');
    const ctx = await page.context().browser().newContext({ viewport: { width: 1280, height: 720 } });
    const errors = [];
    const check = (ok, message) => { if (!ok) throw new Error(message); };
    async function join(mode, name) {
        const p = await ctx.newPage();
        p.setDefaultTimeout(5500);
        p.on('pageerror', e => errors.push(e.message));
        await p.goto(new URL('/?mode=' + mode + '&perf=0', base).href);
        await p.waitForFunction(() => window.__DIEP_NATIVE__?.net.state.arena);
        await p.getByRole('textbox', { name: 'Nickname' }).fill(name);
        await p.locator('.ah-play').click();
        await p.waitForFunction(() => window.__DIEP_NATIVE__.net.state.isAlive());
        check(!await p.locator('#match-board').isVisible() && !await p.locator('.ah-board').count(), 'Scoreboard visible by default');
        return p;
    }
    try {
        const host = await join('sandbox', 'Host');
        const btn = name => host.locator('#sandbox-panel').getByRole('button', { name, exact: true });
        const field = host.getByLabel('Admin password');
        await host.keyboard.press('F2');
        await field.fill('wrong-test');
        await btn('Unlock').click();
        await host.getByText('Incorrect password').waitFor();
        await field.fill(password);
        await field.press('Enter');
        await btn('2 Teams').click();
        await host.getByText('Mode updated').waitFor();
        await btn('FFA').click();
        await host.locator('button.sb-green').getByText('FFA').waitFor();
        await btn('Bots & bosses').click();
        await host.getByLabel('Bot tank').selectOption('48');
        await btn('Spawn').click();
        await host.getByText('1 / 16 active').waitFor();
        await btn('Clear bots').click();
        await host.getByText('0 / 16 active').waitFor();
        await btn('Lock').click();
        await field.waitFor();
        await host.keyboard.press('Escape');
        await host.keyboard.press('t');
        await host.locator('#match-board .mb-row.self').waitFor();
        await host.keyboard.press('t');
        await host.locator('#match-board').waitFor({ state: 'hidden' });
        await host.close();
        const blue = await join('4v4', 'Sky');
        const red = await join('4v4', 'Ember');
        await blue.bringToFront();
        await blue.keyboard.press('F2');
        check(!await blue.locator('#sandbox-toggle').isVisible() && !await blue.locator('#sandbox-panel').isVisible(), '4v4 exposed admin');
        await blue.keyboard.down('t');
        await blue.keyboard.down('t');
        await blue.keyboard.up('t');
        const board = blue.locator('#match-board');
        await board.getByText('Ember', { exact: true }).waitFor();
        check(await board.locator('.mb-team').count() === 2 && await board.locator('.mb-player').count() === 8, 'Missing team rows');
        check(await board.locator('.mb-equipment li').count() === 56, 'Seven slots per row');
        check(await board.locator('.mb-row.self').count() === 1, 'Local player missing');
        await blue.keyboard.press('t');
        await board.waitFor({ state: 'hidden' });
        await blue.keyboard.press('Tab');
        await blue.locator('#petal-shop').waitFor();
        await blue.keyboard.press('t');
        check(!await board.isVisible(), 'T opened through shop');
        check(!errors.length, errors.join(', '));
        return { admin: true, modes: true, bots: true, teams: 2, slots: 56, controls: true };
    } finally { await ctx.close(); }
}
