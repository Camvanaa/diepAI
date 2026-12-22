import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { expectedBar, healthUpgrades } from './fixtures/full-health-upgrades.mjs';

const { outputFiles: [bundle] } = await build({
    stdin: {
        contents: `export { WorldState } from './src/protocol/state';
                   export { decodePacket } from './src/protocol/decoder';
                   export { PacketWriter } from './src/protocol/coder';
                   export { WorldRenderer } from './src/render/world';
                   export { TextCache } from './src/render/textCache';
                   export { ColorPalette } from './src/render/colors';`,
        resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    },
    bundle: true, write: false, platform: 'node', format: 'esm',
});
const { WorldState, WorldRenderer, TextCache, ColorPalette, PacketWriter, decodePacket } = await import(`data:text/javascript;base64,${Buffer.from(bundle.text).toString('base64')}`);
const fixture = JSON.parse(readFileSync(new URL('fixtures/wasm-overlays.json', import.meta.url), 'utf8'));
const DT = 1000 / 60;
const key = (id) => 65536 + id;
const rgb = (color) => typeof color === 'string' ? color.slice(1) : color.stops;

function traceContext(draws) {
    let matrix = [1, 0, 0, 1, 0, 0], path, outline;
    const stack = [];
    const point = (x, y) => [matrix[0] * x + matrix[2] * y + matrix[4], matrix[1] * x + matrix[3] * y + matrix[5]];
    const ctx = {
        canvas: { width: 300, height: 150 },
        globalAlpha: 1,
        save() { stack.push([matrix, this.globalAlpha]); },
        restore() { [matrix, this.globalAlpha] = stack.pop(); },
        setTransform(...values) { matrix = values; },
        clearRect() {}, fillRect() {}, fill() {},
        beginPath() { path = []; },
        closePath() { path = null; }, rect() { path = null; }, arc() { path = null; },
        moveTo(x, y) { path?.push(...point(x, y)); },
        lineTo(x, y) { path?.push(...point(x, y)); },
        stroke() {
            if (path?.length !== 4 || !draws) return;
            draws.push(['health', rgb(this.strokeStyle), this.lineWidth * Math.hypot(matrix[0], matrix[1]),
                this.lineCap, ...path, this.globalAlpha]);
        },
        measureText(text) { return { width: text.length * 7 }; },
        strokeText() { outline = [this.lineWidth, rgb(this.strokeStyle)]; },
        fillText(text, x, y) {
            this.canvas.glyph = [text, this.canvas.width, this.canvas.height, parseFloat(this.font.match(/[\d.]+px/)[0]),
                ...outline, rgb(this.fillStyle), this.textBaseline, ...point(x, y)];
            if (draws) draws.push(['direct text', text]);
        },
        createLinearGradient() {
            return { stops: [], addColorStop(at, color) { this.stops.push([at, rgb(color)]); } };
        },
        drawImage(canvas, ...args) {
            if (!canvas.glyph || !draws) return;
            const [x, y, w = canvas.width, h = canvas.height] = args.length === 8 ? args.slice(4) : args;
            draws.push(['text', ...canvas.glyph, ...point(x, y), w * matrix[0], h * matrix[3], this.globalAlpha]);
        },
    };
    ctx.canvas.getContext = () => ctx;
    return ctx;
}

function setupScene(state, now) {
    const shape = (id, props) => {
        const mask = 1 | (1 << 3) | (1 << 10) | (1 << 11) |
            ('health' in props ? 1 << 4 : 0) | ('name' in props ? 1 << 8 : 0) | ('score' in props ? 1 << 13 : 0);
        const e = state.acquireEntity(key(id), mask, 1, now);
        Object.assign(e, { sides: 1, size: 50, width: 60, color: 2, zIndex: 1 }, props);
        e.initInterp(now);
        return e;
    };
    const arena = state.acquireEntity(key(1), 1 << 7, 1, now);
    Object.assign(arena, { arenaFlags: 0, leftX: -1000, topY: -1100, rightX: 2000, bottomY: 700 });
    const camera = state.acquireEntity(key(2), 1 << 9, 1, now);
    Object.assign(camera, { playerKey: key(3), cameraFlags: 0 });
    const self = shape(3, { name: 'Self', score: 777, health: 100, maxHealth: 100, opacity: .5 });
    const half = shape(4, { x: -220, y: -18, size: 31, name: 'Half', score: 48.5, health: 40.25, maxHealth: 80, opacity: .5, zIndex: 9 });
    const tri = shape(5, { x: 220, y: -18, size: 41, sides: 3, name: '三角', nameFlags: 2, score: 9859870,
        health: Math.fround(4.35), maxHealth: 75, styleFlags: 9 });
    const rect = shape(6, { x: 110, y: 176, size: 127, sides: 2, width: 20, angle: .75,
        name: 'Barrel', score: 2300, health: Math.fround(22.4), maxHealth: 45 });
    shape(7, { x: 18, y: 4, size: 10, name: 'Part', health: Math.fround(.01), maxHealth: 100, parentKey: half.key, styleFlags: 65 });
    shape(8, { x: -180, y: 150, size: 32, name: 'Hidden', nameFlags: 1, score: 333 });
    shape(9, { x: 250, y: 130, size: 26, name: '', score: 12250 });
    const edge = shape(10, { x: 2580, y: 380, size: 27, name: 'Edge' });
    return (frame, packetTime) => {
        if (frame === 8) {
            self.updateHealth(10, packetTime);
            half.updateMaxHealth(120, packetTime);
            half.updateHealth(80, packetTime);
            half.updateScore(12550, packetTime);
            edge.updateX(2940, packetTime);
        } else if (frame === 15) {
            arena.arenaFlags = 4;
            self.updateHealth(100, packetTime);
            half.updateHealth(120, packetTime);
            tri.healthFlags = 1;
            rect.updateHealth(0, packetTime);
        } else if (frame === 23) {
            edge.updateX(2580, packetTime);
        }
    };
}

for (const { width, height, dpr, frames, convars } of fixture.views) {
    test(`world labels and health match WASM Canvas replay at DPR ${dpr}`, (t) => {
        const previous = globalThis.document;
        t.after(() => { if (previous) globalThis.document = previous; else delete globalThis.document; });
        globalThis.document = { createElement: () => traceContext().canvas };
        const state = new WorldState();
        const renderer = new WorldRenderer(new ColorPalette(), new TextCache());
        renderer.config.showGrid = false;
        renderer.config.rawHealthValues = convars?.ren_raw_health_values === 'true';
        const draws = [];
        const ctx = traceContext(draws);
        let now = 100 + DT;
        const update = setupScene(state, now);
        const lastFrame = Math.max(...Object.keys(frames).map(Number));
        for (let frame = 1; frame <= lastFrame; frame++) {
            update(frame, now);
            now += DT;
            draws.length = 0;
            renderer.render(ctx, state, width / dpr, height / dpr, dpr, now, DT / 1000);
            const expected = frames[frame];
            if (!expected) continue;
            assert.deepEqual(draws.map(([op]) => op), expected.map(([op]) => op), `frame ${frame}: pass order`);
            for (let i = 0; i < expected.length; i++) {
                assert.equal(draws[i].length, expected[i].length);
                for (let j = 0; j < expected[i].length; j++) {
                    const want = expected[i][j], got = draws[i][j];
                    const where = `frame ${frame}: ${expected[i][0]} ${expected[i][1]}, draw ${i}, field ${j}`;
                    if (typeof want === 'number') assert.ok(Math.abs(got - want) <= 0.0002, `${where}: expected ${want}, got ${got}`);
                    else assert.equal(got, want, where);
                }
            }
        }
    });
}

test('tweened world counters do not add one bitmap to the LRU per frame', (t) => {
    const previous = globalThis.document;
    t.after(() => { if (previous) globalThis.document = previous; else delete globalThis.document; });
    let surfaces = 0;
    globalThis.document = { createElement() { surfaces++; return traceContext().canvas; } };
    const state = new WorldState();
    const text = new TextCache();
    const renderer = new WorldRenderer(new ColorPalette(), text);
    renderer.config.showGrid = false;
    renderer.config.rawHealthValues = true;
    const e = state.acquireEntity(key(5), (1 << 3) | (1 << 4) | (1 << 8) | (1 << 10) | (1 << 11) | (1 << 13), 1, 100);
    Object.assign(e, { name: 'Tank', score: 50, sides: 1, size: 50, health: 90, maxHealth: 100 });
    e.initInterp(100);
    const draws = [];
    const ctx = traceContext(draws);
    renderer.render(ctx, state, 960, 540, 1, 200, DT / 1000);
    const initialMisses = text.misses, initialSurfaces = surfaces;
    const scores = new Set();
    for (let i = 1; i <= 30; i++) {
        const now = 200 + i * DT;
        e.updateHealth(90 - i, now - DT);
        e.updateScore(50 + i * 10, now - DT);
        draws.length = 0;
        renderer.render(ctx, state, 960, 540, 1, now, DT / 1000);
        scores.add(draws[0][1]);
    }
    assert.ok(scores.size >= 20, 'exercise changing displayed values, not just network targets');
    assert.equal(text.misses, initialMisses, 'tweens must not evict stable text');
    assert.equal(surfaces, initialSurfaces + 1, 'one scratch canvas for both dynamic scores and HP');
});

test('full-health Cell offspring retain their own bars while ordinary full-health units stay hidden', () => {
    const state = new WorldState();
    const renderer = new WorldRenderer(new ColorPalette(), new TextCache());
    renderer.config.showGrid = false;
    for (const [i, healthFlags] of [0, 2, 2].entries()) {
        const cell = state.acquireEntity(key(i + 1), (1 << 3) | (1 << 4) | (1 << 10) | (1 << 11), 1, 100);
        Object.assign(cell, { x: i * 120, sides: 1, size: 36, health: 46.8, maxHealth: 46.8, healthFlags });
        cell.initInterp(100);
    }
    const draws = [];
    renderer.render(traceContext(draws), state, 960, 540, 1, 160, 0.05);
    const bars = draws.filter(([kind]) => kind === 'health');
    assert.deepEqual(bars.map(bar => bar[1]), ['555555', '85e37d', '555555', '85e37d']);
    for (const i of [0, 2]) assert.deepEqual(bars[i].slice(4, 8), bars[i + 1].slice(4, 8));
});

test('Spike and Mega Smasher gauges align above HP, reflect remaining charge and clear after switching', () => {
    const state = new WorldState(), draws = [];
    const renderer = new WorldRenderer(new ColorPalette(), new TextCache());
    renderer.config.showGrid = false;
    const tank = state.acquireEntity(key(3), (1 << 3) | (1 << 4) | (1 << 10) | (1 << 11), 1, 100);
    Object.assign(tank, { sides: 1, size: 75, health: 100, maxHealth: 100 });
    tank.initInterp(100);
    const draw = (flags, now) => {
        tank.healthFlags = flags;
        draws.length = 0;
        renderer.render(traceContext(draws), state, 960, 540, 2, now, .05);
        return draws.filter(([kind]) => kind === 'health');
    };
    const energy = draw(4 | (255 << 4), 160);
    const shield = draw(8 | (85 << 4), 210);
    assert.deepEqual(energy.map(row => row[1]), ['555555', 'ff4747', '555555', '85e37d']);
    assert.deepEqual(shield.map(row => row[1]), ['555555', '83dfff', '555555', '85e37d']);
    assert.deepEqual(energy[0], shield[0]);
    assert.deepEqual(energy[0].slice(4, 8), energy[1].slice(4, 8));
    assert.ok(energy[0][5] + energy[0][2] / 2 < energy[2][5] - energy[2][2] / 2);
    assert.ok(Math.abs((shield[1][6] - shield[1][4]) / (shield[0][6] - shield[0][4]) - 1 / 3) < .001);
    assert.deepEqual(draw(4, 260).map(row => row[1]), ['555555', '555555', '85e37d']);
    assert.ok(draw(0, 310).every(row => row[1] !== 'ff4747' && row[1] !== '83dfff'));
});

test('each Mega Smasher shield gain fills over 250 ms and hits still drain the visible bar immediately', () => {
    const state = new WorldState(), draws = [], ctx = traceContext(draws);
    const renderer = new WorldRenderer(new ColorPalette(), new TextCache());
    renderer.config.showGrid = false;
    const mask = (1 << 3) | (1 << 4) | (1 << 10) | (1 << 11);
    const tank = state.acquireEntity(key(3), mask, 1, 100);
    Object.assign(tank, { sides: 1, size: 75, health: 100, maxHealth: 100, healthFlags: 8 });
    tank.initInterp(100);
    const writer = new PacketWriter();
    let tick = 1;
    const receive = (now, fill, extra = 0) => {
        const w = writer.reset().u8(0).vu(++tick).vu(0).vu(1).vu(1).vu(3).u8(0).u8(1);
        decodePacket(w.vu(13 ^ 1).vu(8 | (fill << 4) | extra).vu(1).viewBytes(), state, now);
    };
    function checkBar(now, expected) {
        draws.length = 0;
        renderer.render(ctx, state, 960, 540, 1, now, DT / 1000);
        const track = draws.find(row => row[1] === '555555');
        const bar = draws.find(row => row[1] === '83dfff');
        const amount = bar ? 255 * (bar[6] - bar[4]) / (track[6] - track[4]) : 0;
        assert.ok(Math.abs(amount - expected) < .001, `at ${now}ms expected ${expected}, got ${amount}`);
    }
    receive(200, 80);
    checkBar(200, 0);
    checkBar(262.5, 12.5);
    receive(300, 80, 100 << 12); // A Landmine warning must not restart the fill.
    checkBar(325, 40);
    checkBar(450, 80);
    receive(15200, 160);
    checkBar(15200, 80);
    checkBar(15325, 120);
    receive(15325, 140);
    checkBar(15325, 100);
    checkBar(15450, 140);
    receive(15500, 0);
    checkBar(15500, 0);
    receive(30200, 80);
    tank.updateHealthFlags(4 | (255 << 4), 30220);
    assert.equal(tank.evalGaugeFill(30220), 1, 'Spike energy stays instantaneous');
    tank.updateHealthFlags(8, 30230);
    receive(30240, 80);
    state.deleteEntity(tank.key);
    const next = state.acquireEntity(key(4), mask, tick + 1, 30260);
    next.healthFlags = 8 | (120 << 4);
    assert.equal(next.evalGaugeFill(30260), 120 / 255, 'an existing shield appears in full on first sight');
});

test('Cell offspring start together, share one pinching membrane and reach their own poses after 240 ms', () => {
    const state = new WorldState(), renderer = new WorldRenderer(new ColorPalette(), new TextCache());
    renderer.config.showGrid = renderer.config.showNames = renderer.config.showHealthBars = false;
    state.acquireEntity(key(1), 1 << 9, 1, 100);
    const division = { x: 0, y: 0, size: 80, drawStamp: -1, firstKey: 0 };
    const pair = [-1, 1].map(side => {
        const cell = state.acquireEntity(key(4 + side), (1 << 3) | (1 << 10) | (1 << 11), 1, 100);
        Object.assign(cell, { sides: 1, color: 2, styleFlags: 1 | (1 << 11), x: 0, size: 60, division });
        cell.initInterp(100);
        return cell;
    });
    const ctx = traceContext([]);
    const draw = now => {
        let curves = 0;
        ctx.bezierCurveTo = () => ++curves;
        renderer.render(ctx, state, 960, 540, 1, now, .02);
        return curves;
    };
    assert.equal(draw(100), 0);
    assert.ok(pair.every(e => e.worldX === 0 && e.renderSize === 80));
    // The server already sends eased positions. Follow each over one tick
    // without a second position easing pass or a delayed steering response.
    pair[0].updateX(-45, 180);
    pair[1].updateX(45, 180);
    assert.equal(draw(220), 4);
    assert.ok(pair.every(e => e.worldX === e.x && e.renderSize === 70));
    pair[0].updateX(-90, 300);
    pair[1].updateX(90, 300);
    assert.equal(draw(340), 0);
    assert.ok(pair.every(e => e.worldX === e.x && e.renderSize === 60 && e.division === null));
});

test('miniature Landmine warning stays above the threatened player and fades independently of names and HP', () => {
    const state = new WorldState(), renderer = new WorldRenderer(new ColorPalette(), new TextCache());
    renderer.config.showGrid = renderer.config.showNames = renderer.config.showHealthBars = false;
    const camera = state.acquireEntity(key(1), 1 << 9, 1, 100);
    const tank = state.acquireEntity(key(2), (1 << 3) | (1 << 4) | (1 << 10) | (1 << 11), 1, 100);
    Object.assign(tank, { sides: 1, size: 60, health: 100, maxHealth: 100, color: 2 });
    tank.initInterp(100);
    const ctx = traceContext([]), circles = [];
    let arc;
    ctx.arc = (x, y, radius) => { arc = { x, y, radius }; };
    ctx.fill = () => {
        if (ctx.fillStyle === '#f14e54' && arc) circles.push({ ...arc, alpha: ctx.globalAlpha });
        arc = null;
    };
    function draw(strength, now) {
        tank.healthFlags = (strength << 12) | 4 | (130 << 4);
        circles.length = 0;
        renderer.render(ctx, state, 960, 540, 1, now, .05);
        return circles[0];
    }
    camera.playerKey = tank.key;
    const near = draw(220, 160);
    assert.equal(near.x, 480);
    assert.ok(near.y + near.radius < 270);
    camera.playerKey = 0;
    const far = draw(50, 210);
    assert.ok(far.alpha > 0 && far.alpha < near.alpha);
    assert.equal(draw(0, 260), undefined);
});

test('rapid full-health upgrades never paint a health bar; real damage still appears and fades', () => {
    const state = new WorldState();
    const renderer = new WorldRenderer(new ColorPalette(), new TextCache());
    renderer.config.showGrid = false;
    const tank = state.acquireEntity(key(3), (1 << 3) | (1 << 4) | (1 << 10) | (1 << 11), 1, 100);
    Object.assign(tank, { sides: 1, size: 50, health: 100, maxHealth: 100 });
    tank.initInterp(100);

    const writer = new PacketWriter();
    let tick = 1;
    const receive = (at, max, hp) => {
        const w = writer.reset().u8(0).vu(++tick).vu(0).vu(1).vu(1).vu(3).u8(0).u8(1);
        let prev = -1;
        if (max !== null) { w.vu((19 - prev) ^ 1).float(max); prev = 19; }
        if (hp !== null) w.vu((50 - prev) ^ 1).float(hp);
        decodePacket(w.vu(1).viewBytes(), state, at);
    };
    const draws = [], ctx = traceContext(draws);
    const render = at => {
        draws.length = 0;
        renderer.render(ctx, state, 960, 540, 1, at, DT / 1000);
        return draws.filter(([kind]) => kind === 'health');
    };
    assert.equal(render(100).length, 0);
    for (let i = 0; i < 7; i++) {
        const at = 120 + i * 40, cap = 102 + 20 * i;
        receive(at, cap, cap);
        assert.equal(render(at + 12).length, 0);
        receive(at + 19, null, cap); // same wire value resent on only one of the two interpolation tracks
        assert.equal(render(at + 34).length, 0, `full health flickered on upgrade ${i + 1}`);
    }
    receive(500, null, 120);
    assert.equal(render(550).length, 2, 'real damage still paints the background and HP strokes');
    receive(630, null, 222);
    const fading = render(740);
    assert.equal(fading.length, 2);
    assert.ok(fading[0].at(-1) > 0);
    for (let i = 1; i <= 20; i++) render(740 + i * DT);
    assert.equal(render(1110).length, 0, 'healing to full fades out the existing bar');
});

test('a full-health target shows upcoming poison before the first tick without treating legacy rings as poison budgets', () => {
    const state = new WorldState();
    const renderer = new WorldRenderer(new ColorPalette(), new TextCache());
    renderer.config.showGrid = false;
    const object = (1 << 3) | (1 << 10) | (1 << 11);
    const tank = state.acquireEntity(key(3), object | (1 << 4), 1, 100);
    const ring = state.acquireEntity(key(4), object | 1, 1, 100);
    Object.assign(tank, { sides: 1, size: 50, health: 100, maxHealth: 100 });
    Object.assign(ring, { sides: 1, size: 55, parentKey: tank.key, color: 20, pushFactor: 8 });
    tank.initInterp(100);
    ring.initInterp(100);
    const draws = [], ctx = traceContext(draws);
    const fill = now => {
        draws.length = 0;
        renderer.render(ctx, state, 960, 540, 1, now, .05);
        return draws.filter(([kind]) => kind === 'health').at(-1)?.[1];
    };
    assert.equal(fill(160), undefined, 'old green ring has no forecast');
    ring.pushFactor = -25;
    assert.deepEqual(fill(210), [[0, '85e37d'], [.75, '85e37d'], [.75, 'ffe869'], [1, 'ffe869']]);
    ring.pushFactor = -105;
    assert.equal(fill(260), 'ffe869', 'a lethal forecast is capped at the HP edge');
    tank.healthFlags = 1;
    assert.equal(fill(310), undefined, 'the hidden-healthbar flag also hides the forecast');
    tank.healthFlags = 0;
    tank.updateHealth(90, 310);
    state.deleteEntity(ring.key);
    assert.equal(fill(440), '85e37d', 'no yellow survives a deleted poison child');
});

test('with the pinned replay packets, Native suppresses the reference full-health flicker at both DPRs', (t) => {
    const previous = globalThis.document;
    t.after(() => { if (previous) globalThis.document = previous; else delete globalThis.document; });
    globalThis.document = { createElement: () => traceContext().canvas };
    for (const dpr of [1, 2]) {
        const state = new WorldState();
        const renderer = new WorldRenderer(new ColorPalette(), new TextCache());
        renderer.config.showGrid = false;
        const draws = [], ctx = traceContext(draws);
        for (const frame of healthUpgrades.frames) {
            const now = 100 + (frame + 1) * DT;
            for (const packet of healthUpgrades.packets[frame] ?? []) decodePacket(Buffer.from([packet].flat().join(''), 'hex'), state, now);
            draws.length = 0;
            renderer.render(ctx, state, 960, 540, dpr, now, DT / 1000);
            const expected = expectedBar(frame);
            if (expected !== undefined) assert.equal(draws.some(([kind]) => kind === 'health'), expected, `DPR ${dpr}, HP bar, frame ${frame}`);
        }
    }
});
