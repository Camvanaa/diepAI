// Exercise the real FFA score-to-achievement path. Do not inject or rewrite server packets.
async (page) => {
    const base = new URL(page.url());
    if (!['127.0.0.1', 'localhost'].includes(base.hostname)) throw new Error('Use the loopback proxy');
    const context = await page.context().browser().newContext({ viewport: { width: 1280, height: 720 } });
    try {
        const p = await context.newPage(), packets = [], errors = [];
        p.on('pageerror', error => errors.push(error.message));
        p.on('websocket', ws => {
            if (new URL(ws.url()).pathname !== '/ffa') return;
            ws.on('framereceived', ({ payload }) => {
                if (typeof payload !== 'string' && payload[0] === 8) packets.push(payload);
            });
        });
        await p.goto(new URL('/?mode=ffa&perf=0', base).href);
        await p.waitForFunction(() => window.__DIEP_NATIVE__?.net.state.camera, undefined, { timeout: 8000 });
        const [threshold, next] = await p.evaluate(() => {
            const defs = [...__DIEP_NATIVE__.net.achievements.values()];
            return ['Reach 1k points', 'Reach 10k points'].map(desc => defs.find(a => a.desc === desc));
        });
        if (!threshold || !next) throw new Error('Missing real FFA achievement definitions');
        const key = `ach-${threshold.hash}`;
        const readNotices = () => p.evaluate(() => __DIEP_NATIVE__.net.state.notifications.filter(n => n.id.startsWith('ach-')));
        await p.evaluate(() => Game.spawn('AchievementProbe'));
        try {
            // A fresh FFA arena runs the stock 10-second start countdown.
            await p.waitForFunction(() => __DIEP_NATIVE__.net.state.isAlive(), undefined, { timeout: 16000 });
        } catch (error) {
            const state = await p.evaluate(() => {
                const { net } = __DIEP_NATIVE__;
                return { mode: net.state.serverGamemode, tick: net.state.tick, player: net.state.camera?.playerKey, flags: net.state.arena?.arenaFlags };
            });
            throw new Error(`FFA spawn: ${JSON.stringify({ state, errors })}`, { cause: error });
        }
        const setScore = async score => {
            await p.evaluate(score => input.execute(`game_set_score ${score}`), score);
            try {
                await p.waitForFunction(score => __DIEP_NATIVE__.net.state.camera?.cameraScore === score, score, { timeout: 3000, polling: 20 });
            } catch (error) {
                const state = await p.evaluate(() => ({ score: __DIEP_NATIVE__.net.state.camera?.cameraScore, alive: __DIEP_NATIVE__.net.state.isAlive() }));
                throw new Error(`Setting FFA score to ${score}: ${JSON.stringify({ state, packets: packets.length, errors })}`, { cause: error });
            }
            // Wait for the following update, not just a specific field, before the next command.
            const tick = await p.evaluate(() => __DIEP_NATIVE__.net.state.tick);
            await p.waitForFunction(tick => __DIEP_NATIVE__.net.state.tick > tick, tick, { timeout: 3000, polling: 20 });
        };
        await setScore(1100);
        const [first] = (await readNotices()).filter(n => n.id === key);
        if (!first) throw new Error('The first FFA score threshold did not notify');
        for (const score of [1200, 1300, 1400]) await setScore(score);
        const wireCount = packets.filter(bytes => bytes.includes(Buffer.from(`${threshold.hash}\0`))).length;
        const notices = (await readNotices()).filter(n => n.id === key);
        if (wireCount !== 4 || errors.length) throw new Error(`FFA fixture: ${JSON.stringify({ wireCount, errors })}`);
        if (notices.length !== 1 || notices[0].createdAt !== first.createdAt || notices[0].expiresAt !== first.expiresAt) {
            throw new Error(`The same FFA achievement restarted the toast: ${JSON.stringify({ wireCount, copies: notices.length })}`);
        }
        await setScore(11000);
        if (!(await readNotices()).some(n => n.id === `ach-${next.hash}`)) throw new Error('A distinct FFA unlock was lost');
        await p.reload();
        await p.waitForFunction(() => window.__DIEP_NATIVE__?.net.state.camera, undefined, { timeout: 8000 });
        await p.evaluate(() => Game.spawn('AchievementProbe'));
        await p.waitForFunction(() => __DIEP_NATIVE__.net.state.isAlive(), undefined, { timeout: 5000 });
        await setScore(1500);
        if ((await readNotices()).some(n => n.id === key)) throw new Error('A completed FFA achievement replayed after reload');
        return { wireCount, uniqueToasts: notices.length, distinctUnlock: true, reloadSilent: true };
    } finally { await context.close(); }
}
