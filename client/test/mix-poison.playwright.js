// Open loopback /mix/ backed by serve-poison.mjs. Capture real rendered pixels and sampled world state.
async (page) => {
    const url = new URL(page.url());
    if (!['127.0.0.1', 'localhost'].includes(url.hostname) || url.pathname !== '/mix/') throw new Error('Open loopback /mix/ first');
    const context = await page.context().browser().newContext({ viewport: { width: 960, height: 540 }, reducedMotion: 'reduce' });
    const p = await context.newPage();
    const errors = [];
    p.on('pageerror', e => errors.push(e.message));
    p.on('dialog', d => d.dismiss());
    const check = (ok, msg, data) => { if (!ok) throw new Error(`${msg}: ${JSON.stringify(data)}`); };
    try {
        await p.addInitScript(() => {
            if (location.pathname === '/mix/wasm.html') localStorage.setItem('gamemode', 'sandbox');
            if (['/mix/wasm.html', '/mix/native.html'].includes(location.pathname)) {
                const request = window.requestAnimationFrame.bind(window);
                window.requestAnimationFrame = cb => setTimeout(() => request(cb), 80);
            }
        });
        await p.goto(url.href);
        const name = p.frameLocator('#wasm-layer').locator('#textInput');
        await name.fill('PoisonFixture');
        await name.press('Enter');
        await p.evaluate(() => {
            window.legacy = document.querySelector('#wasm-layer').contentWindow;
            window.native = document.querySelector('#native-layer').contentWindow;
            window.live = native.__DIEP_NATIVE__.net.state;
            window.halos = () => live.entityList.filter(e => e.color === 20 && e.parentKey === live.getPlayer()?.key);
            window.greenPixels = win => {
                const canvas = win.document.getElementById('canvas');
                // Only count fluorescent green in the tank crop, not HUD, minimap or poison bullets.
                const pixels = canvas.getContext('2d').getImageData(canvas.width / 2 - 38, canvas.height / 2 - 38, 76, 76).data;
                let count = 0;
                for (let i = 0; i < pixels.length; i += 4) {
                    const [r, g, b] = [pixels[i], pixels[i + 1], pixels[i + 2]];
                    if (r >= 110 && g >= 209 && g - r > 39 && b < 120) count++;
                }
                return count;
            };
            window.barRuns = () => {
                const tank = live.getPlayer(), canvas = native.document.getElementById('canvas');
                const renderer = native.__DIEP_NATIVE__.renderer, pos = {};
                renderer.worldToScreen(tank.worldX, tank.worldY + tank.renderSize + 35, pos);
                const scale = canvas.width / canvas.clientWidth;
                const pixels = canvas.getContext('2d').getImageData(Math.round(pos.x * scale) - 76, Math.round(pos.y * scale), 152, 1).data;
                const runs = [];
                for (let i = 0; i < pixels.length; i += 4) {
                    const [r, g, b] = [pixels[i], pixels[i + 1], pixels[i + 2]];
                    const type = r === 133 && g === 227 && b === 125 ? 'green'
                        : r === 255 && g === 232 && b === 105 ? 'yellow' : r === 85 && g === 85 && b === 85 ? 'dark' : null;
                    if (!type) continue;
                    if (runs.at(-1)?.[0] === type) runs.at(-1)[1]++;
                    else runs.push([type, 1]);
                }
                return runs;
            };
        });
        await p.waitForFunction(() => live.isAlive() && live.getPlayer().name === 'PoisonFixture');
        const command = phase => p.evaluate(phase => legacy.input.execute(`fixture_poison ${phase}`), phase);
        await command('chip');
        await p.waitForFunction(() => live.getPlayer().renderHealth < live.getPlayer().maxHealth - 6.9);
        await p.waitForFunction(() => barRuns().map(([c]) => c).join() === 'green,dark');
        const health = await p.evaluate(() => live.getPlayer().health);
        await command('apply');
        await p.waitForFunction(hp => halos().length === 1 && live.getPlayer().health < hp, health);
        const first = await p.evaluate(() => ({ key: halos()[0].key, hp: live.getPlayer().health, flash: live.getPlayer().styleFlags & 2 }));
        await p.waitForFunction(() => greenPixels(legacy) > 20 && greenPixels(native) > 20);
        const pixels = await p.evaluate(() => [greenPixels(legacy), greenPixels(native)]);
        const forecast = await p.evaluate(() => ({ rendered: barRuns(), final: live.getPlayer().health + halos()[0].pushFactor }));
        check(forecast.rendered.map(([c]) => c).join() === 'green,yellow,dark', 'poison forecast bar has three segments in order', forecast.rendered);
        check(Math.abs(forecast.final - (health - 44 * .288)) < .001, 'forecast excludes the applied tick and sums only future damage', forecast);
        await command('stack');
        await p.waitForFunction(hp => live.getPlayer().health <= hp - 2 && barRuns().some(([c, w]) => c === 'yellow' && w > 16), first.hp);
        const stack = await p.evaluate(() => ({ keys: halos().map(e => e.key), flash: live.getPlayer().styleFlags & 2,
            final: live.getPlayer().health + halos()[0].pushFactor }));
        check(stack.keys.length === 1 && stack.keys[0] === first.key && stack.flash === first.flash, 'stacked ticks share one ring and do not flash', stack);
        check(Math.abs(stack.final - (forecast.final - 79 * .288)) < .001, 'two stacks forecast the sum of their future damage', stack);
        await command('direct');
        await p.waitForFunction(flag => (live.getPlayer().styleFlags & 2) !== flag && halos().length === 1, first.flash);
        // The first effect expires while the later stack remains live.
        const sustained = await p.evaluate(async () => {
            const before = live.tick;
            while (live.tick < before + 48) await new Promise(requestAnimationFrame);
            return halos().map(e => e.key);
        });
        check(sustained.length === 1 && sustained[0] === first.key, 'first expiry does not remove the surviving stack', sustained);
        await p.waitForFunction(() => halos().length === 0);
        await p.waitForFunction(() => greenPixels(legacy) === 0 && greenPixels(native) === 0);
        await p.waitForFunction(() => !barRuns().some(([c]) => c === 'yellow'), undefined, { timeout: 1200 });
        const hp = await p.evaluate(() => live.getPlayer().health);
        check(Math.abs(hp - (stack.final - 1)) < .001, 'actual HP after poison and the direct hit matches the forecast', hp);
        // A lethal forecast cannot show more yellow than remaining HP or a negative green segment.
        await command('lethal');
        await p.waitForFunction(() => halos().length === 1 && barRuns().some(([c]) => c === 'yellow') && !barRuns().some(([c]) => c === 'green'), undefined, { timeout: 1800 });
        await p.waitForFunction(() => live.isShowingDeathScreen() && !live.entityList.some(e => e.color === 20));
        await p.waitForFunction(() => native.__DIEP_NATIVE__.hud.continueReady);
        await p.keyboard.press('Enter');
        await p.waitForFunction(() => !live.isShowingDeathScreen());
        await name.fill('PoisonFixture');
        await name.press('Enter');
        await p.waitForFunction(() => live.isAlive());
        check(await p.evaluate(() => halos().length === 0), 'new tank starts without poison');
        check(!errors.length, 'no browser exceptions', errors);
        return { greenPixels: { reference: pixels[0], native: pixels[1] }, forecastSegments: forecast.rendered, stacked: true,
            directFlash: true, expiry: true, lethal: true, respawn: true };
    } finally {
        await context.close();
    }
}
