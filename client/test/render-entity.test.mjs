import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const { outputFiles: [bundle] } = await build({
    stdin: {
        contents: `
            export { ColorPalette } from './src/render/colors';
            export { WorldRenderer } from './src/render/world';
            export { WorldState } from './src/protocol/state';
            export { InputController } from './src/input/controller';
        `,
        resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    },
    bundle: true, write: false, platform: 'node', format: 'esm',
});
const { ColorPalette, WorldRenderer, WorldState, InputController } = await import(`data:text/javascript;base64,${Buffer.from(bundle.text + '\n//# sourceURL=render-entity-fixture.mjs').toString('base64')}`);
const readFixture = (name) => JSON.parse(readFileSync(new URL(`fixtures/${name}.json`, import.meta.url), 'utf8'));
const entityKey = (id) => id ? 0x10000 + id : 0;
const DT = 1000 / 60;

function circleScene(fixture) {
    const { renderer, shape, state } = entityScene(fixture);
    const discFills = [];
    let arc = false;
    const ctx = {
        setTransform() {}, fillRect() {},
        beginPath() { arc = false; }, arc() { arc = true; },
        fill() { if (arc) discFills.push(this.fillStyle.slice(1)); },
    };
    const capture = (now) => {
        discFills.length = 0;
        renderer.render(ctx, state, 1920, 1080, 1, now, DT / 1000);
        return discFills;
    };
    return { shape, state, capture };
}

function entityScene(fixture) {
    const palette = new ColorPalette();
    palette.loadMap(Object.fromEntries(Object.entries(fixture.palette).map(([id, hex]) => [id, parseInt(hex, 16)])));
    const state = new WorldState();
    const renderer = new WorldRenderer(palette, { beginFrame() {} });
    renderer.config.showGrid = renderer.config.showMinimap = renderer.config.showNames = renderer.config.showHealthBars = false;
    // Render the same scene properties. Raw standalone WASM packets in the fixture are for replay
    // in the pinned binary, not the custom server's patched protocol decoder.
    const shape = (now, id, color, x, y, zIndex, parent, styleFlags, extra) => {
        const e = state.acquireEntity(entityKey(id), 1 | (1 << 3) | (1 << 10) | (1 << 11), 1, now);
        Object.assign(e, { color, x, y, zIndex, parentKey: entityKey(parent),
            styleFlags, sides: 1, size: 50, width: 80, borderWidth: 7.5, opacity: 1 }, extra);
        e.initInterp(now);
        return e;
    };
    return { renderer, shape, state };
}

test('Predator unlock glides to the moving player without a respawn zoom', () => {
    for (const fps of [30, 60, 120]) {
        const { shape, renderer, state } = entityScene(readFixture('wasm-flash'));
        const tank = shape(100, 3, 2, 0, 0, 1, 0, 1);
        const camera = state.acquireEntity(entityKey(2), 1 << 9, 1, 100);
        Object.assign(camera, { playerKey: tank.key, tank: 28, cameraFlags: 0, fov: 0.5 });
        let now = 100;
        const step = () => renderer.prepareFrame(state, 1920, 1080, now += 1000 / fps, 1 / fps);
        step();
        Object.assign(camera, { cameraFlags: 1, cameraX: 1200, cameraY: -900 });
        for (let i = 0; i < fps; i++) step();
        assert.ok(renderer.camX > 1190 && renderer.camY < -890);
        tank.x = 200;
        tank.y = 100;
        tank.initInterp(now);
        camera.cameraFlags = 0;
        let distance = Math.hypot(renderer.camX - 200, renderer.camY - 100);
        for (let i = 0; i < fps; i++) {
            step();
            const next = Math.hypot(renderer.camX - 200, renderer.camY - 100);
            assert.ok(next < distance && next > 0);
            if (i === 0) assert.ok(next > distance * 0.75);
            assert.equal(renderer.camFov, 0.5);
            distance = next;
        }
        assert.ok(distance < 3);
        const other = shape(now, 4, 2, -500, 0, 1, 0, 1);
        camera.playerKey = other.key;
        step();
        assert.equal(renderer.camX, -500);
    }
});

test('only newly captured Star triangles shrink and they keep their full opacity', () => {
    const { shape, renderer, state } = entityScene(readFixture('wasm-flash'));
    const original = 55 * Math.SQRT1_2, size = original * 0.55;
    const claim = shape(100, 3, 2, 100, 100, 1, 0, 1 | (1 << 10), { size, sides: 3 });
    const other = shape(100, 4, 2, 200, 100, 1, 0, 1, { size, sides: 3 });
    let previous = Infinity;
    for (let age = 0; age <= 320; age += 40) {
        renderer.prepareFrame(state, 1920, 1080, 100 + age, 0.04);
        assert.ok(claim.renderSize < previous);
        if (!age) assert.equal(claim.renderSize, original);
        assert.equal(claim.renderOpacity, 1);
        assert.equal(claim.size, size);
        assert.equal(other.renderSize, size);
        previous = claim.renderSize;
    }
    assert.equal(previous, size);
    renderer.prepareFrame(state, 1920, 1080, 550, 0.04);
    assert.equal(claim.renderSize, size);
});

test('cloaked Landmine composites its filled body and both guards once at the viewer opacity', t => {
    const { shape, renderer, state } = entityScene(readFixture('wasm-flash'));
    const tank = shape(100, 3, 4, 0, 0, 1, 0, 1 | (1 << 8), { opacity: 0.175 });
    for (const id of [4, 5]) shape(100, id, 0, 0, 0, 0, 3, 1, { sides: 6, angle: id });
    const fills = [], blits = [];
    const layer = {
        setTransform() {}, clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, closePath() {}, arc() {}, stroke() {},
        fill() { fills.push([this.fillStyle, this.globalAlpha]); },
    };
    const previous = globalThis.document;
    t.after(() => { if (previous) globalThis.document = previous; else delete globalThis.document; });
    globalThis.document = { createElement: () => layer.canvas = { getContext: () => layer } };
    const ctx = {
        setTransform() {}, fillRect() {},
        drawImage(canvas) { assert.equal(canvas, layer.canvas); blits.push(this.globalAlpha); },
    };
    renderer.render(ctx, state, 1920, 1080, 1, 200, DT / 1000);
    assert.deepEqual(fills, [['#555555', 1], ['#555555', 1], ['#b43a3f', 1], ['#f14e54', 1]]);
    assert.deepEqual(blits, [Math.fround(tank.opacity)]);
    tank.updateOpacity(.2625, 200);
    for (const now of [250, 300]) renderer.render(ctx, state, 1920, 1080, 1, now, DT / 1000);
    assert.ok(blits[0] < blits[1] && blits[1] < blits[2]);
    assert.equal(blits[2], Math.fround(.2625));
});

test('the slow dims the flagged body in both player and enemy views, preserving damage flashes and the shared team color', () => {
    const { shape, state, capture } = circleScene(readFixture('wasm-flash'));
    const tank = shape(100, 3, 2, 0, 0, 1, 0, 1);
    shape(100, 4, 2, 60, 0, 0, 3, 1); // Child with the same color.
    shape(100, 5, 2, 200, 0, 2, 0, 1); // Another tank on the same team.
    const camera = state.acquireEntity(entityKey(2), 1 << 9, 1, 100);
    camera.playerKey = tank.key;
    camera.cameraFlags = 0;
    const normal = ['0085a8', '00b2e1'];
    const dimmed = ['00718f', '0097bf'];
    // Sample fully opaque entities after the 40ms spawn fade.
    assert.deepEqual(capture(150), [...normal, ...normal, ...normal]);
    tank.styleFlags |= 1 << 9;
    assert.deepEqual(capture(170), [...normal, ...dimmed, ...normal]);
    camera.playerKey = entityKey(5); // View the slowed Stalker from another tank.
    tank.color = 15;
    assert.deepEqual(capture(180), [...normal, '993135', 'cd4247', ...normal]);
    tank.color = 2;
    tank.lastDamageMs = 190;
    assert.deepEqual(capture(190), ['ffffff', 'ffffff', 'ffffff', 'ffffff', ...normal]);
    assert.deepEqual(capture(330), [...normal, ...dimmed, ...normal]);
    tank.styleFlags &= ~(1 << 9);
    assert.deepEqual(capture(350), [...normal, ...normal, ...normal]);
});

test('entity outline/fill colors match the timed WASM draw trace', () => {
    const fixture = readFixture('wasm-flash');
    const { shape, capture } = circleScene(fixture);
    let now = 100 + DT;
    const tank = shape(now, 3, 2, 100, 0, 1, 0, 5);
    shape(now, 4, 4, 180, 0, 0, 3, 1);
    const green = shape(now, 5, 6, 100, 180, 10, 0, 1);
    shape(now, 6, 7, 180, 0, 0, 5, 5);
    for (let frame = 1; frame <= 15; frame++) {
        if (frame === 8) tank.lastDamageMs = green.lastDamageMs = now;
        now += DT;
        if (!fixture.fills[frame]) continue;
        const discFills = capture(now);
        assert.deepEqual(discFills, fixture.fills[frame], `frame ${frame} @ ${now}ms`);
    }
});

test('child traversal matches WASM before and after z, flag, deletion and parent changes', () => {
    const fixture = readFixture('wasm-order');
    const { shape, state, capture } = circleScene(fixture);
    const now = 100 + DT;
    const body = shape(now, 3, 2, 100, 0, 1, 0, 1);
    const unrelated = shape(now, 11, 10, 23, 0, 0, 0, 1);
    const firstAbove = shape(now, 12, 4, 5, 0, 10, 3, 65);
    shape(now, 5, 5, 8, 0, 42, 3, 9);
    const secondAbove = shape(now, 10, 6, 11, 0, 1, 3, 65);
    shape(now, 7, 7, 14, 0, 3, 3, 1);
    const below = shape(now, 14, 8, 17, 0, 2, 3, 1);
    shape(now, 13, 9, 20, 0, 1, 3, 73);
    const lastAbove = shape(now, 9, 11, 26, 0, 2, 3, 65);
    const check = (frame) => assert.deepEqual(
        capture(now + frame * DT).filter((_, i) => i % 2 === 1), fixture.fills[frame], `frame ${frame}`);

    check(7);
    state.deleteEntity(unrelated.key);
    secondAbove.zIndex = 40;
    below.zIndex = 80;
    lastAbove.styleFlags = 1;
    check(8);
    state.deleteEntity(secondAbove.key);
    shape(now + 11 * DT, 6, 3, 29, 0, 0, 3, 65);
    check(14);
    firstAbove.parentKey = lastAbove.parentKey = 0;
    lastAbove.styleFlags = 65;
    check(19);
    lastAbove.parentKey = firstAbove.parentKey = body.key;
    check(25);
});

test('f200 circles keep axis-aligned discs and positive thin outlines still paint', () => {
    // Normal, zero and 1/64 borders sampled in WASM-SHAPE-DETAILS.md.
    const { renderer, shape, state } = entityScene({ palette: { 2: '00b2e1' } });
    const size = 41.125, angle = .375, width = 23.5, thin = 1 / 64;
    const circle = shape(100, 3, 2, -947, -463, 1, 0, 1, { size, width, angle });
    shape(100, 4, 2, -636, -463, 2, 0, 1, { size, width, angle, borderWidth: 0 });
    shape(100, 6, 2, -14, -463, 3, 0, 1, { size, width, angle, borderWidth: thin });
    shape(100, 11, 2, -636, -84, 4, 0, 1, { size, width, angle, borderWidth: thin, sides: 2 });
    const discs = [], strokes = [];
    let matrix, arc;
    const ctx = {
        setTransform(...m) { matrix = m; }, fillRect() {}, rect() {},
        beginPath() { arc = undefined; }, arc(_x, _y, r) { arc = r; },
        fill() { if (arc !== undefined) discs.push([arc, matrix[0], matrix[1], matrix[2], matrix[3]]); },
        stroke() { strokes.push(this.lineWidth); },
    };
    renderer.render(ctx, state, 1920, 1080, 1, 200, DT / 1000);
    assert.equal(circle.worldAngle, angle, 'only the draw is axis-aligned, not the simulated pose');
    assert.deepEqual(discs, [size + 3.75, size - 3.75, size, size + thin / 2, size - thin / 2]
        .map((r) => [r, renderer.scale, 0, 0, renderer.scale]));
    assert.deepEqual(strokes, [thin]);
});

test('transparent parts follow the WASM composition order and world-space bounds', (t) => {
    const fixture = readFixture('wasm-opacity');
    const { renderer, shape, state } = entityScene(fixture);
    const start = 100 + DT;
    const player = shape(start, 3, 2, -100, 0, 0, 0, 1, { size: 20 });
    const camera = state.acquireEntity(entityKey(2), 1 << 9, 1, start);
    camera.playerKey = player.key;
    camera.cameraFlags = 0;
    shape(start, 4, 4, 80, 40, 1, 0, 1, { opacity: .5 });
    shape(start, 5, 5, 75, 0, 1, 4, 1, { sides: 2, size: 250, width: 32 });
    shape(start, 6, 6, 15, 8, 2, 4, 1, { opacity: .25 });
    shape(start, 7, 7, 12, 0, 3, 4, 65, { opacity: .8, size: 18 });
    shape(start, 8, 8, -55, 0, 4, 4, 65, { opacity: 0, size: 30 });
    shape(start, 9, 9, 0, 25, 1, 6, 1, { opacity: .8, size: 18 });
    shape(start, 10, 10, 80, 180, 2, 0, 1, { opacity: 0 });
    shape(start, 11, 11, 20, 0, 1, 10, 1, { sides: 2, size: 55, width: 20 });
    shape(start, 12, 7, 12, 0, 3, 10, 65, { opacity: .8, size: 18 });
    shape(start, 13, 10, 80, 320, 3, 0, 1, { opacity: .99 });
    shape(start, 14, 11, 30, 10, 1, 13, 1, { sides: 2, size: 90, width: 25, angle: .5, physFlags: 1 });
    shape(start, 15, 7, 145, 0, 3, 13, 65, { opacity: .8, size: 18 });

    const draws = [];
    const round = (x) => Math.round(x * 1e4) / 1e4;
    const noop = () => {};
    function context(surface) {
        let scale = 1, x = 0, y = 0;
        return {
            globalAlpha: 1,
            setTransform(a, b, _c, _d, e, f) { scale = Math.hypot(a, b); x = e; y = f; },
            clearRect: noop, fillRect: noop, beginPath: noop, closePath: noop, arc: noop, rect: noop, moveTo: noop, lineTo: noop,
            fill() { if (this.globalAlpha > 0) draws.push(['fill', surface, this.fillStyle.slice(1), round(this.globalAlpha)]); },
            stroke() { if (this.globalAlpha > 0) draws.push(['stroke', surface, this.strokeStyle.slice(1), round(this.globalAlpha)]); },
            drawImage(canvas, ...args) {
                const [w, h, left, top] = args.length === 8 ? args.slice(2, 6) : [canvas.width, canvas.height, ...args];
                if (this.globalAlpha > 0) draws.push(['blit', surface, w, h, round(x + left * scale), round(y + top * scale), round(scale), round(this.globalAlpha)]);
            },
        };
    }
    const previous = globalThis.document;
    t.after(() => { if (previous) globalThis.document = previous; else delete globalThis.document; });
    let surfaces = 0;
    globalThis.document = {
        createElement(tag) {
            assert.equal(tag, 'canvas');
            surfaces++;
            const ctx = context('layer');
            return ctx.canvas = { width: 300, height: 150, getContext: () => ctx };
        },
    };
    const ctx = context('world');
    for (const frame of [8, 9]) {
        draws.length = 0;
        renderer.render(ctx, state, 1920, 1080, 1, start + frame * DT, DT / 1000);
        assert.deepEqual(draws, fixture.draws, `frame ${frame}`);
        assert.equal(surfaces, 2, 'one surface per active level, reused across siblings and frames');
    }
});

test('a lost tank clears local auto-fire and auto-spin before the next input send', () => {
    const state = new WorldState();
    const cam = state.acquireEntity(65537, 1 << 9, 1, 100);
    cam.playerKey = state.acquireEntity(65538, 1 << 10, 1, 100).key;
    const input = new InputController({}, { state }, () => {}, {}, false);
    input.autoFire = input.autoSpin = true;
    assert.equal(input.step(1 / 60, 0).flags & 1, 1);
    state.deleteEntity(cam.playerKey);
    assert.equal(input.computeFlags() & 1, 0);
    assert.equal(input.step(1 / 60, 0).autoSpin, false);
    cam.playerKey = state.acquireEntity(65539, 1 << 10, 2, 200).key;
    assert.equal(input.step(1 / 60, 0).flags & 1, 0);
});

test('N toggles targeting once per press, persists through chat and blur, and resets on death or reconnect', t => {
    const events = {};
    const surface = { addEventListener(name, handler) { events[name] = handler; } };
    for (const [key, value] of Object.entries({ window: surface, document: surface, HTMLButtonElement: class {}, HTMLAnchorElement: class {} })) {
        const old = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { configurable: true, value });
        t.after(() => { if (old) Object.defineProperty(globalThis, key, old); else delete globalThis[key]; });
    }
    const state = new WorldState(), sent = [], disabled = 1 << 13;
    const cam = state.acquireEntity(65537, 1 << 9, 1, 100);
    cam.playerKey = state.acquireEntity(65538, 1 << 10, 1, 100).key;
    state.accepted = true;
    let chat = false;
    const input = new InputController(surface, { state, isOpen: () => true, sendInput: flags => sent.push(flags) },
        () => {}, { isTyping: () => false, isChatOpen: () => chat }, false);
    input.bindEvents();
    const press = () => {
        events.keydown({ code: 'KeyN', repeat: false });
        events.keydown({ code: 'KeyN', repeat: true });
        events.keyup({ code: 'KeyN' });
    };
    assert.equal(input.computeFlags(), 0);
    press();
    assert.deepEqual(sent, [disabled]);
    input.autoFire = true;
    assert.equal(input.computeFlags(), disabled | 1);
    chat = true;
    press();
    assert.equal(input.computeFlags(), disabled);
    chat = false;
    events.blur();
    assert.equal(input.computeFlags(), disabled | 1);
    events.focus();
    press();
    assert.equal(sent.at(-1), 1);
    press();
    input.resetHeld(true);
    assert.equal(input.computeFlags(), 0);
    press();
    state.deleteEntity(cam.playerKey);
    assert.equal(input.computeFlags(), 0);
    assert.equal(input.autoTargetDisabled, false);
});

test('physical input resets retain C/E and server replies advance spin without any rendered frames', (t) => {
    let now = 1000;
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'performance');
    Object.defineProperty(globalThis, 'performance', { configurable: true, value: { now: () => now } });
    t.after(() => { if (previous) Object.defineProperty(globalThis, 'performance', previous); else delete globalThis.performance; });
    const state = new WorldState();
    const cam = state.acquireEntity(65537, 1 << 9, 1, now);
    const player = state.acquireEntity(65538, 1 << 10, 1, now);
    cam.playerKey = player.key;
    player.worldX = 100;
    player.worldY = 200;
    state.accepted = true;
    const packets = [];
    const input = new InputController({}, { state, isOpen: () => true, sendInput: (...args) => packets.push(args) },
        (x, y, out) => { out.x = x; out.y = y; }, {}, false);
    input.autoFire = input.autoSpin = true;
    input.autoSpinAngle = .25;
    input.keys.add('KeyD');
    input.mouseDownRight = true;
    assert.equal(input.step(1 / 60, 0).flags, 145);
    input.resetHeld();
    assert.equal(input.computeFlags(), 1, 'release movement and mouse buttons, not the E switch');
    input.keys.add('KeyF');
    assert.equal(input.computeFlags(), 1 | (1 << 12), 'F has its own trigger alongside auto-fire');
    input.keys.delete('KeyF');
    assert.equal(input.computeFlags(), 1, 'E cannot hold the rocket trigger');
    assert.equal(input.autoSpin, true, 'C is a switch, not a held key');
    now = 1750;
    input.onServerUpdate(now);
    assert.equal(input.autoSpinAngle, 1, '0.25 radians + 0.75 seconds at one radian/second');
    const [flags, x, y] = packets.at(-1);
    assert.equal(flags, 1);
    assert(Math.abs(x - 262.0906917604419) < .0001 && Math.abs(y - 452.44129544236895) < .0001, 'server gets the current automatic aim');
    input.resetHeld(true);
    assert.equal(input.computeFlags(), 0, 'a new connection resets the switches');
    assert.equal(input.autoSpin, false);
});

test('a standard gamepad changes local aim on the sampled frame and releases it on disconnect', (t) => {
    const { renderer, shape, state } = entityScene({ palette: {} });
    const cam = state.acquireEntity(65537, 1 << 9, 1, 100);
    const player = shape(100, 3, 2, 100, 50, 1, 0, 1);
    cam.playerKey = player.key;
    cam.cameraFlags = 0;
    cam.movementSpeed = 3;
    const packet = [];
    const input = new InputController({}, { state, isOpen: () => true, sendInput: (...args) => packet.push(args) },
        (x, y, out) => renderer.screenToWorld(x, y, out), {}, false);
    state.accepted = true;
    const axes = [.6, 0, 0, -1];
    const buttons = Array.from({ length: 17 }, () => ({ pressed: false, value: 0 }));
    buttons[7].value = .6;
    let connected = true;
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
        getGamepads: () => [null, connected ? { index: 1, id: 'Standard Controller', mapping: 'standard', axes, buttons } : null],
    } });
    t.after(() => { if (previous) Object.defineProperty(globalThis, 'navigator', previous); else delete globalThis.navigator; });
    const draw = now => {
        renderer.prepareFrame(state, 1280, 720, now, 1 / 60, input.step(1 / 60, 0));
        input.tickSend(now);
    };
    draw(140);
    assert.equal(player.worldAngle, -Math.PI / 2);
    assert.equal(packet[0][0] & (1 << 4), 1 << 4, 'server still receives compatible movement flags');
    assert.equal(packet[0][0] & 1, 1, 'analog trigger works even before the browser marks it pressed');
    assert(Math.abs(packet[0][1] - player.worldX) < .01 && packet[0][2] < player.worldY);
    axes[3] = .01;
    draw(157);
    assert.equal(player.worldAngle, -Math.PI / 2, 'the dead zone does not reset the last stick direction');
    buttons[7].value = .39;
    assert.equal(input.step(1 / 60, 0).flags & 1, 1, 'trigger hysteresis avoids chatter');
    connected = false;
    input.mouseScreenX = 1200;
    input.mouseScreenY = 360;
    draw(174);
    assert(Math.abs(player.worldAngle) < .03);
    assert.equal(packet.at(-1)[0], 0, 'unplug releases movement and firing');
    connected = true;
    draw(191);
    assert.equal(input.computeFlags(), 0, 'reconnect must not use a still-held stick/trigger');
    axes[0] = buttons[7].value = 0;
    draw(208);
    axes[0] = -.7;
    draw(225);
    assert.equal(packet.at(-1)[0], 1 << 2, 'a fresh gesture after neutral is accepted');
});

test('rotated squares match the reference basis without dropping tiny positive polygons', () => {
    // f200 Canvas capture at 1920×1080, stabilized FOV .35, angle .375 rad.
    const { renderer, shape, state } = entityScene({ palette: {} });
    const player = shape(100, 100, 2, 0, 0, 0, 0, 0);
    const cam = state.acquireEntity(65537, 1 << 9, 1, 100);
    cam.cameraFlags = 0;
    cam.playerKey = player.key;
    cam.fov = .35;
    shape(100, 20, 3, -14, 295, 20, 0, 1, { sides: 4, size: 41.125, angle: .375 });
    shape(100, 24, 7, -947, 674, 24, 0, 1, { sides: 4, size: 1 / 128, angle: .375 });
    let transform, points;
    const strokes = [];
    const ctx = {
        setTransform(...t) { transform = t; }, fillRect() {}, fill() {}, closePath() {},
        beginPath() { points = []; },
        moveTo(x, y) {
            const [a, b, c, d, e, f] = transform;
            points.push([a * x + c * y + e, b * x + d * y + f]);
        },
        lineTo(x, y) { this.moveTo(x, y); },
        stroke() { strokes.push({ points, transform }); },
    };
    renderer.render(ctx, state, 1920, 1080, 1, 250, DT / 1000);
    assert.equal(strokes.length, 2);
    assert.deepEqual(strokes[0].transform.slice(0, 4), [.32567766308784485, .1281953901052475, -.1281953901052475, .32567766308784485]);
    const expected = [[963.2214355, 661.9155273], [936.4344482, 651.37146], [946.9785156, 624.5844727], [973.7655029, 635.12854]];
    assert(strokes[0].points.every(([x, y], i) => Math.abs(x - expected[i][0]) < 1e-4 && Math.abs(y - expected[i][1]) < 1e-4));
});
