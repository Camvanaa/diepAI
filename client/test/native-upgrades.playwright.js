// Observe every rendered menu frame while choosing upgrades in a real Sandbox session.
async (page) => {
    const url = new URL('/?mode=sandbox&perf=0', page.url());
    if (!['127.0.0.1', 'localhost'].includes(url.hostname)) throw new Error('Use the loopback proxy');
    const results = [];
    for (const [dpr, reducedMotion] of [[1, 'no-preference'], [2, 'no-preference'], [1, 'reduce']]) {
        const context = await page.context().browser().newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: dpr, reducedMotion });
        try {
            await context.addInitScript(() => {
                const labels = new WeakMap();
                const proto = CanvasRenderingContext2D.prototype;
                const fill = proto.fillText, draw = proto.drawImage;
                const request = window.requestAnimationFrame.bind(window);
                window.cardFrames = [];
                let frame;
                window.requestAnimationFrame = cb => request(time => {
                    const state = window.__DIEP_NATIVE__?.net.state;
                    frame = state?.isAlive() ? { tank: state.camera.tank, available: state.camera.statsAvailable, labels: [] } : null;
                    cb(time);
                    if (frame?.painted) {
                        cardFrames.push(frame);
                        if (cardFrames.length > 200) cardFrames.shift();
                    }
                    frame = null;
                });
                proto.fillText = function (text, ...args) {
                    labels.set(this.canvas, text);
                    return fill.call(this, text, ...args);
                };
                proto.drawImage = function (source, ...args) {
                    const text = labels.get(source);
                    if (frame && this.canvas.id === 'canvas') frame.painted = true;
                    if (frame && !this.canvas.id && /^(Twin|Sniper|Overseer|Overlord)$/.test(text)) {
                        const m = this.getTransform();
                        const [x, , w = source.width] = args.length === 8 ? args.slice(4) : args;
                        frame.labels.push({ text, x: (m.a * (x + w / 2) + m.e) / devicePixelRatio });
                    }
                    if (frame && !this.canvas.id && text === 'Movement Speed') {
                        const m = this.getTransform();
                        const [x, , w = source.width] = args.length === 8 ? args.slice(4) : args;
                        frame.statX = (m.a * (x + w / 2) + m.e) / devicePixelRatio;
                    }
                    return draw.call(this, source, ...args);
                };
            });
            const p = await context.newPage();
            await p.goto(url.href);
            const input = p.getByRole('textbox', { name: 'Nickname' });
            await input.fill('UpgradeFixture');
            await input.press('Enter');
            await p.waitForFunction(() => __DIEP_NATIVE__?.net.state.isAlive());
            await p.evaluate(() => window.input.execute('game_set_level 45'));
            await p.waitForFunction(() => __DIEP_NATIVE__.net.state.camera.level === 45 && cardFrames.at(-1)?.labels.some(s => s.text === 'Sniper'));
            // Read the target and center from the real catalog, and wait for that painted card.
            const click = async (from, to) => {
                const [x, y, name] = await p.evaluate(id => {
                    const { net } = __DIEP_NATIVE__, cam = net.state.camera;
                    const items = net.getTank(cam.tank).upgrades.map(id => net.getTank(id)).filter(t => t && cam.level >= t.levelRequirement);
                    const index = items.findIndex(item => item.id === id);
                    if (index < 0) throw new Error(`not eligible: ${id}`);
                    const cols = items.length > 6 ? 3 : 2, u = Math.max(innerWidth / 1920, innerHeight / 1080);
                    return [(100 + index % cols * 115) * u, (122 + Math.floor(index / cols) * 110) * u, items[index].name];
                }, to);
                await p.waitForFunction(([x, y, from, name]) => cardFrames.at(-1)?.tank === from &&
                    cardFrames.at(-1).labels.some(s => s.text === name && Math.abs(s.x - x) <= 2) && __DIEP_NATIVE__.hud.hasMenuTarget(x, y), [x, y, from, name], { timeout: 5000 });
                await p.mouse.click(x, y);
                await p.waitForFunction(id => cardFrames.some(f => f.tank === id), to, { timeout: 4000 });
            };
            await click(0, 6);
            await click(6, 11);
            await click(11, 12);
            const frames = await p.evaluate(() => cardFrames);
            const firstStat = frames.find(f => f.available > 0 && f.statX !== undefined);
            if (reducedMotion === 'reduce' && (!firstStat || firstStat.statX < 0)) {
                throw new Error(`Reduced motion still slid the stat panel: ${JSON.stringify(firstStat)}`);
            }
            const replacements = [[6, 'Overseer', ['Twin', 'Sniper']], [11, 'Overlord', ['Overseer']]];
            for (const [tank, current, retired] of replacements) {
                const phase = frames.filter(f => f.tank === tank);
                const selected = phase.map(f => f.labels.map(s => s.text));
                if (!selected.length || selected.some(labels => !labels.includes(current) || retired.some(label => labels.includes(label)))) {
                    throw new Error(`DPR ${dpr}: mixed or blank card sets for tank ${tank}: ${JSON.stringify(selected.slice(0, 5))}`);
                }
                const xs = phase.map(f => f.labels.find(s => s.text === current).x);
                if (reducedMotion === 'reduce' ? Math.max(...xs) - Math.min(...xs) > 1 : xs.at(-1) - xs[0] < 6) {
                    throw new Error(`DPR ${dpr}: ${current} did not use the expected ${reducedMotion} entrance: ${xs.slice(0, 5)} -> ${xs.at(-1)}`);
                }
            }
            for (const f of frames.filter(f => f.tank === 0)) {
                const twin = f.labels.find(s => s.text === 'Twin'), sniper = f.labels.find(s => s.text === 'Sniper');
                if (twin && sniper && Math.abs(sniper.x - twin.x - 115 * 2 / 3) > 1) {
                    throw new Error(`Upgrade columns overlapped during entry: ${JSON.stringify(f.labels)}`);
                }
            }
            const result = await p.evaluate(() => ({
                drawnDuringExit: cardFrames.some(f => f.tank === 12 && f.labels.some(s => s.text === 'Overlord')),
                staleTarget: __DIEP_NATIVE__.hud.hasMenuTarget(100 * 2 / 3, 122 * 2 / 3),
            }));
            if (result.staleTarget || (reducedMotion === 'reduce' && result.drawnDuringExit)) throw new Error(`Retired cards still active: ${JSON.stringify(result)}`);
            results.push({ dpr, reducedMotion, sampledFrames: frames.length });
        } finally { await context.close(); }
    }
    return results;
}
