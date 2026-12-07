import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const { outputFiles: [bundle] } = await build({
    stdin: {
        contents: `export { WorldRenderer } from './src/render/world'; export { ColorPalette } from './src/render/colors';
                   export { WorldState } from './src/protocol/state';`,
        resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    },
    bundle: true, write: false, platform: 'node', format: 'esm',
});
const { WorldRenderer, WorldState, ColorPalette } = await import(`data:text/javascript;base64,${Buffer.from(bundle.text + '\n//# sourceURL=render-minimap-fixture.mjs').toString('base64')}`);

test('f973 team markers use an opaque, anisotropically projected atlas and reuse unchanged draws', (t) => {
    // Captured f973 at 1920×1080, arena [-1000,-1100]–[2000,700], 175px map.
    // Original packet and import dump are described in WASM-WORLD-NOTES.md.
    const palette = new ColorPalette();
    palette.loadMap({3: 0x00b2e1, 4: 0xf14e54, 5: 0xbf7ff5});
    const world = new WorldRenderer(palette, { drawHudText() {} });
    const state = new WorldState();
    const shape = (id, props) => {
        const e = state.acquireEntity(65536 + id, (1 << 3) | (1 << 10) | (1 << 11), 1, 100);
        Object.assign(e, { sides: 2, styleFlags: 1, physFlags: 2, ...props });
        e.initInterp(100);
        return e;
    };
    const arena = state.acquireEntity(65537, 1 << 7, 1, 100);
    Object.assign(arena, { leftX: -1000, rightX: 2000, topY: -1100, bottomY: 700 });
    const camera = state.acquireEntity(65538, 1 << 9, 1, 100);
    const player = shape(3, { physFlags: 0, x: 93, y: -123, sides: 1, size: 50 });
    camera.playerKey = player.key;
    const base = shape(4, { styleFlags: 9, physFlags: 2 | 64, x: -700, y: -850, size: 400, width: 600, opacity: .1, color: 3 });
    shape(5, { x: 1480, y: 400, size: 200, width: 110, angle: .5, opacity: .25, color: 4 });
    shape(6, { x: 1700, y: 560, sides: 1, size: 80, opacity: .4, color: 5 });

    let atlas;
    const fills = [], blits = [], borders = [];
    const target = (isAtlas) => {
        const noop = () => {};
        let m = [1, 0, 0, 1, 0, 0], path = '';
        const xy = (x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
        return {
            globalAlpha: 1, save: noop, restore: noop, clearRect: noop, clip: noop,
            setTransform(...v) { m = v; }, translate: noop, rotate: noop, stroke: noop,
            beginPath() { path = ''; }, closePath: noop, moveTo: noop, lineTo: noop,
            rect(x, y, w, h) { path = ['rect', ...xy(x, y), m[0] * w, m[1] * w, m[2] * h, m[3] * h]; },
            arc(x, y, r) { path = ['arc', ...xy(x, y), m[0] * r, m[3] * r]; },
            fill() { if (isAtlas) fills.push([this.fillStyle, this.globalAlpha, ...path]); },
            fillRect: noop,
            strokeRect(...v) { if (!isAtlas) borders.push(v); },
            drawImage(canvas, ...v) { if (!isAtlas) blits.push([canvas.width, canvas.height, ...v]); },
        };
    };
    const previous = globalThis.document;
    t.after(() => { if (previous) globalThis.document = previous; else delete globalThis.document; });
    globalThis.document = { createElement() {
        assert(!atlas, 'one marker atlas');
        const ctx = target(true);
        atlas = ctx.canvas = { width: 300, height: 150, getContext: () => ctx };
        return atlas;
    } };
    const hud = target(false);
    const draw = (now) => {
        world.prepareFrame(state, 1920, 1080, now, 1 / 60);
        world.layoutMinimap(state, 1920, 1080, 1);
        world.drawMinimap(hud, state, 1);
    };
    const round = (row) => row.map(v => typeof v === 'number' ? (Math.round(v * 10000) / 10000 || 0) : v);
    draw(200);
    assert.deepEqual(fills.map(round), [
        ['#00b2e1', 1, 'rect', 5.8333, -4.8611, 23.3333, 0, 0, 58.3333],
        ['#f14e54', 1, 'rect', 141.0856, 136.4796, 10.2385, 9.3222, -3.0763, 9.3853],
        ['#bf7ff5', 1, 'arc', 157.5, 161.3889, 4.6667, 7.7778],
    ]);
    assert.deepEqual(blits, [[175, 175, 1725, 885, 175, 175]]);
    draw(220);
    assert.equal(fills.length, 3, 'steady map does not rebuild its three paths');
    base.updateX(-610, 222);
    draw(240);
    assert.equal(fills.length, 6, 'moving marker invalidates the atlas');
    palette.setColor(3, 0x010203);
    draw(400);
    assert.equal(fills[6][0], '#010203');
    camera.playerKey = 0;
    draw(420);
    assert.equal(borders.length, 4, 'the initial lobby hides the atlas even with team markers');
    camera.cameraFlags |= 1 << 1;
    camera.deathTick = 2;
    draw(430);
    assert.equal(borders.length, 5, 'death screen retains team markers');
    for (const id of [4, 5, 6]) state.deleteEntity(65536 + id);
    draw(440);
    assert.equal(borders.length, 6, 'the death screen still draws a map without team markers');
    assert.equal(blits.length, 5, 'removed markers must not leak from the previous atlas');
});
