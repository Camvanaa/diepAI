// Optional fixture verifier: node client/test/replay-wasm-entities.mjs path/to/reference.wasm
// Instantiates the pinned binary offline with a synthetic clock, packets and Canvas import recorder.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { healthUpgrades } from './fixtures/full-health-upgrades.mjs';

const path = process.argv[2];
assert(path, 'Pass a local copy of the pinned reference WASM binary');
const config = readFileSync(new URL('../../diepcustom/client/config.js', import.meta.url), 'utf8');
const setting = (name, pattern) => config.match(new RegExp(`const ${name} = ${pattern}`))[1];
const build = setting('BUILD', '"([^"]+)"');
const binary = readFileSync(path);
assert.equal(`sha512-${createHash('sha512').update(binary).digest('base64')}`, setting('BUILD_INTEGRITY', '"([^"]+)"'));
const module = new WebAssembly.Module(binary);
const importsById = new Map([...config.split('const ASM_CONSTS = {')[1].split('};', 1)[0]
    .matchAll(/^\s*(\d+): "(\w+)"/gm)].map(([, id, name]) => [Number(id), name]));
const round = (n) => Math.round(n * 1e4) / 1e4;

function replay(fixture, frames, check, view = { width: 1920, height: 1080 }) {
    const pages = Number(setting('INITIAL_MEMORY', '(\\d+)')) / Number(setting('WASM_PAGE_SIZE', '(\\d+)'));
    const memory = new WebAssembly.Memory({ initial: pages, maximum: pages });
    const table = new WebAssembly.Table({ initial: 687, element: 'anyfunc' });
    const u8 = new Uint8Array(memory.buffer), i32 = new Int32Array(memory.buffer), f64 = new Float64Array(memory.buffer);
    const encoder = new TextEncoder(), decoder = new TextDecoder();
    const contexts = [], socketEvents = [];
    let now = 100, seed = 18374342, wasm, render, draws;
    const str = (ptr) => ptr ? decoder.decode(u8.subarray(ptr, u8.indexOf(0, ptr))) : '';
    const cstr = (s) => {
        const bytes = encoder.encode(s);
        const ptr = wasm.Q(bytes.length + 1);
        u8.set(bytes, ptr);
        u8[ptr + bytes.length] = 0;
        return ptr;
    };
    const initialStyle = () => ({ alpha: 1, fill: '000000', stroke: '000000', font: 10, lineWidth: 1,
        lineCap: 'butt', baseline: 'alphabetic', transform: [1, 0, 0, 1, 0, 0] });
    const createCanvas = (w, h) => contexts.push({ w, h, style: initialStyle(), stack: [], arc: false }) - 1;
    const point = ({ transform: [a, b, c, d, x, y] }, px, py) => [a * px + c * py + x, b * px + d * py + y];
    function record(code, signature, argsPtr) {
        const args = [];
        let at = argsPtr >>> 2;
        for (let type; (type = u8[signature++]);) {
            if (type < 105) {
                if (at & 1) at++;
                args.push(f64[at >>> 1]);
                at += 2;
            } else args.push(i32[at++]);
        }
        const [id, a, b] = args;
        const ctx = contexts[id];
        const name = importsById.get(code);
        switch (name) {
            case 'createCanvasCtxWithAlpha': return createCanvas(view.width, view.height);
            case 'createCanvasCtx': return createCanvas(300, 150);
            case 'getCanvasSize': i32[a >>> 2] = ctx.w; i32[b >>> 2] = ctx.h; break;
            case 'setCanvasSize':
                if (ctx.w !== a || ctx.h !== b) {
                    ctx.w = a; ctx.h = b; ctx.style = initialStyle(); ctx.stack.length = 0;
                }
                break;
            case 'isContextPatternAvailable': return 1;
            case 'contextGetPixelColor': return 0xcdcdcd;
            case 'measureContextTextWidth': return str(a).length * 7;
            case 'getFontsLoaded': return 1;
            case 'modulo': return id % a;
            case 'getWindowLocationSearch': case 'getWindowReferrer': case 'getWindowLocation': case 'getQueries': case 'getUserAgent': return cstr('');
            case 'getLocalStorage': i32[a >>> 2] = 0; return cstr('');
            case 'copyUTF8': return cstr(str(id));
            case 'createWebSocket': socketEvents.push([2, 0, 0]); break;
            case 'pollWebSocketEvent': {
                const event = socketEvents.shift();
                if (!event) return 0;
                i32[a >>> 2] = event[1]; i32[b >>> 2] = event[2];
                return event[0];
            }
            case 'm28nReply': {
                const local = cstr('local');
                wasm.O(id, local, local, local); wasm.B(local);
                break;
            }
            case 'saveContext': ctx.stack.push({ ...ctx.style }); break;
            case 'restoreContext': ctx.style = ctx.stack.pop() ?? ctx.style; break;
            case 'setContextAlpha': ctx.style.alpha = a; break;
            case 'scaleContextAlpha': ctx.style.alpha *= a; break;
            case 'setContextFillStyle': case 'setContextStrokeStyle':
                ctx.style[name === 'setContextFillStyle' ? 'fill' : 'stroke'] = args.slice(1).map((n) => n.toString(16).padStart(2, '0')).join('');
                break;
            case 'setContextFont': ctx.style.font = a; break;
            case 'setContextTextBaselineMiddle': ctx.style.baseline = 'middle'; break;
            case 'setContextLineWidth': ctx.style.lineWidth = a; break;
            case 'setContextLineCapRound': ctx.style.lineCap = 'round'; break;
            case 'setContextLineCapButt': ctx.style.lineCap = 'butt'; break;
            case 'setContextLineCapSquare': ctx.style.lineCap = 'square'; break;
            case 'setContextTransform': ctx.style.transform = args.slice(1); break;
            case 'setContextTransformBounds': ctx.style.transform = [...args.slice(1), 0, 0]; break;
            case 'setContextTransformNormalize': ctx.style.transform = [1, 0, 0, 1, 0, 0]; break;
            case 'contextBeginPath': ctx.arc = false; ctx.path = []; break;
            case 'contextArc': ctx.arc = true; ctx.path = null; break;
            case 'contextRect': case 'contextClosePath': ctx.path = null; break;
            case 'contextMoveTo': case 'contextLineTo': ctx.path?.push(...point(ctx.style, a, b)); break;
            case 'contextStrokeText':
                ctx.outline = [round(ctx.style.lineWidth), ctx.style.stroke];
                break;
            case 'contextFillText':
                ctx.glyph = [str(a), ctx.w, ctx.h, round(ctx.style.font), ...(ctx.outline ?? [0, '000000']),
                    ctx.style.fill, ctx.style.baseline, ...point(ctx.style, 0, 0).map(round)];
                break;
            case 'contextFill': case 'contextStroke': {
                const op = name === 'contextFill' ? 'fill' : 'stroke';
                const { alpha, transform: [sx, sy], lineWidth, lineCap, stroke } = ctx.style;
                if (id === 0 && op === 'stroke' && ctx.path?.length === 4) {
                    draws?.push({ id, alpha, op: 'health', args: [stroke, round(lineWidth * Math.hypot(sx, sy)),
                        lineCap, ...ctx.path.map(round), round(alpha)] });
                } else {
                    draws?.push({ id, arc: ctx.arc, alpha, op, args: [ctx.style[op], round(alpha)] });
                }
                break;
            }
            case 'contextDrawFullCanvas':
                if (id === 0 && contexts[a].glyph) {
                    const [width, , , height, x, y] = ctx.style.transform;
                    draws?.push({ id, alpha: ctx.style.alpha, op: 'text', args: [...contexts[a].glyph,
                        ...[x, y, width, height, ctx.style.alpha].map(round)] });
                }
                break;
            case 'contextDrawCanvas': {
                const [sx, sy, , , x, y] = ctx.style.transform;
                if (id === 0 && contexts[a].glyph) {
                    draws?.push({ id, alpha: ctx.style.alpha, op: 'text', args: [...contexts[a].glyph,
                        ...[x, y, sx * contexts[a].w, ctx.style.transform[3] * contexts[a].h, ctx.style.alpha].map(round)] });
                } else {
                    draws?.push({ id, source: a, alpha: ctx.style.alpha, op: 'blit',
                        args: [contexts[a].w, contexts[a].h, round(x), round(y), round(Math.hypot(sx, sy)), round(ctx.style.alpha)] });
                }
                break;
            }
        }
        return 0;
    }

    const native = { memory, table, a: record, d: record, g: () => now,
        b: () => { throw new Error('WASM aborted'); }, i: () => { throw new Error('WASM assert failed'); },
        n: (dst, src, size) => u8.copyWithin(dst, src, src + size), c: Math.round, r: (fn) => { render = fn; },
        e: () => ((seed = Math.imul(seed, 1664525) + 1013904223 | 0) >>> 0) / 4294967296 };
    for (const id of 'hjkmlopqf') native[id] = () => 0;
    wasm = new WebAssembly.Instance(module, { a: native }).exports;
    i32[Number(setting('DYNAMIC_TOP_PTR', '(\\d+)')) >>> 2] = Number(setting('DYNAMIC_BASE', '(\\d+)'));
    wasm.s(); wasm.z(0, 0);
    assert(render, 'WASM did not register a frame callback');
    for (const [name, value] of Object.entries({ ren_ui: 'false', ...view.convars })) {
        const key = cstr(name), val = cstr(value);
        wasm.v(key, val); wasm.B(key); wasm.B(val);
    }

    const lastFrame = Math.max(...frames);
    for (let frame = 0; frame <= lastFrame; frame++) {
        now += 1000 / 60;
        for (const hex of fixture.packets[frame] ?? []) {
            const packet = Buffer.from((Array.isArray(hex) ? hex.join('') : hex).replace(/\s/g, ''), 'hex');
            const ptr = wasm.Q(packet.length);
            u8.set(packet, ptr);
            socketEvents.push([1, ptr, packet.length]);
            wasm.A();
        }
        draws = frames.includes(frame) ? [] : undefined;
        wasm.S(render);
        if (draws) check(frame, draws);
    }
}

for (const name of ['flash', 'order', 'opacity', 'overlays']) {
    const fixture = JSON.parse(readFileSync(new URL(`fixtures/wasm-${name}.json`, import.meta.url), 'utf8'));
    assert.equal(fixture.reference, build);
    if (fixture.views) {
        for (const view of fixture.views) {
            const frames = Object.keys(view.frames).map(Number);
            replay(fixture, frames, (frame, draws) => {
                const actual = draws.filter(({ op }) => op === 'text' || op === 'health').map(({ op, args }) => [op, ...args]);
                if (process.argv.includes('--trace-overlays')) console.log(JSON.stringify({ width: view.width, frame, actual }));
                else assert.deepEqual(actual, view.frames[frame], `overlays, ${view.width}×${view.height}, frame ${frame}`);
            }, view);
            if (!process.argv.includes('--trace-overlays')) console.log(`PASS pinned WASM overlays: ${view.width}×${view.height}, ${frames.length} frames`);
        }
        continue;
    }
    const frames = fixture.fills ? Object.keys(fixture.fills).map(Number) : [8];
    replay(fixture, frames, (frame, draws) => {
        if (fixture.fills) {
            const colors = draws.filter(({ id, arc, op }) => id === 0 && arc && op === 'fill').map(({ args }) => args[0]);
            assert.deepEqual(name === 'order' ? colors.filter((_, i) => i % 2) : colors, fixture.fills[frame], `${name}, frame ${frame}`);
        } else {
            // Include only what reached the world canvas through a non-zero layer blit, not grid tiles or UI.
            const used = new Set([0]);
            for (let i = draws.length - 1; i >= 0; i--) {
                const { id, op, alpha, source } = draws[i];
                if (used.has(id) && op === 'blit' && alpha > 0) used.add(source);
            }
            const actual = draws.filter(({ id, alpha }) => used.has(id) && alpha > 0)
                .map(({ id, op, args }) => [op, id === 0 ? 'world' : 'layer', ...args]);
            assert.deepEqual(actual, fixture.draws, `${name}, frame ${frame}`);
        }
    });
    console.log(`PASS pinned WASM ${name}: ${frames.length} frames`);
}

for (const view of [{ width: 960, height: 540 }, { width: 1920, height: 1080 }]) {
    replay(healthUpgrades, healthUpgrades.frames, (frame, draws) => {
        // The first redundant HP update reproduces the bug in the pinned build. Native intentionally
        // differs before direct damage; the reference still anchors the observed fade-out window.
        assert.equal(draws.some(({ op }) => op === 'health'), frame >= 7 && frame <= 63, `reference HP bar, frame ${frame}`);
    }, view);
}
console.log('PASS pinned WASM HP regression captured: redundant updates flicker, then damage/healing in two view sizes');
