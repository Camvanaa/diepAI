// node bot/out/beliefparity.js BELIEF.dbel OBS.f32 EXPECTED.f32: TypeScript BeliefNet vs PyTorch on one sequence
// (EXPECTED rows: x, y in world units, as train/belief.py run(); runs/belief-value-2026-12-04/parity_data.py writes both).
import * as fs from "fs";
import { BeliefNet } from "../../env/src/beliefnet";
import { OBS_DIM } from "../../env/src/obs";

const [bel, obsPath, expPath, outPath] = process.argv.slice(2);
const net = new BeliefNet(bel);
const read = (p: string) => { const b = fs.readFileSync(p); return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)); };
const obs = read(obsPath), exp = read(expPath);
const n = obs.length / OBS_DIM;
const m = net.newState();
let worst = 0, at = 0;
const diffs: number[] = [];
// Optional OUT.f32: the TypeScript estimates (x, y per step) for a closer look.
const mine = new Float32Array(2 * n);
for (let i = 0; i < n; ++i) {
    net.step(m, obs, i * OBS_DIM);
    mine[2 * i] = m.x1000 * 1000;
    mine[2 * i + 1] = m.y1000 * 1000;
    const d = Math.max(Math.abs(m.x1000 * 1000 - exp[2 * i]), Math.abs(m.y1000 * 1000 - exp[2 * i + 1]));
    diffs.push(d);
    if (d > worst) { worst = d; at = i; }
}
if (outPath) fs.writeFileSync(outPath, Buffer.from(mine.buffer));
diffs.sort((a, b) => a - b);
console.log(`${n} steps, worst position difference ${worst.toFixed(3)} units (step ${at}); median ${diffs[n >> 1].toFixed(3)}, ` +
    `p99 ${diffs[Math.floor(0.99 * (n - 1))].toFixed(3)}, steps over 0.5 units ${diffs.filter((d) => d > 0.5).length}`);
// Float32 sums in another order drift through the recurrence: the deployed v4c itself reaches 1.7 units on a 1047-step
// sequence (PLAN 11.39), against errors of hundreds of units.
if (!(worst < 3)) process.exit(1);
