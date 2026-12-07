import { readFileSync } from 'node:fs';

// Reuse the pinned overlay capture's arena, camera and one full-health tank.
const [server, accept, [, ...entities]] = JSON.parse(readFileSync(new URL('wasm-overlays.json', import.meta.url), 'utf8')).packets[1];
const packets = { 1: [server, accept, ['00010003', ...entities.slice(0, 9)]] };
const hpUpdate = (frame, max, hp) => {
    const encodeFloat = value => { const b = Buffer.alloc(4); b.writeFloatLE(value); return b.toString('hex'); };
    const fields = max === null ? '32' + encodeFloat(hp) : '15' + encodeFloat(max) + '1e' + encodeFloat(hp);
    packets[frame] = [['00', frame.toString(16).padStart(2, '0'), '000101030001', fields, '01']];
};
for (let i = 0; i < 7; i++) {
    const frame = 6 + i * 3, full = 102 + i * 20;
    hpUpdate(frame, full, full);
    hpUpdate(frame + 1, null, full); // one interpolation track receives a redundant value mid-tween
}
hpUpdate(30, null, 120);
hpUpdate(42, null, 222);

export const healthUpgrades = { packets, frames: Array.from({ length: 68 }, (_, i) => i + 1) };
export function expectedBar(frame) {
    // Ignore the precise first/last animation frame. Require no new bar on any full-to-full tween,
    // and a live, smoothly fading one after real damage. Timestamps match the replay's mock clock.
    return frame < 30 || frame >= 66 ? false : frame >= 34 && frame <= 49 ? true : undefined;
}
