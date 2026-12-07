// Compares the TypeScript policy with PyTorch outputs: node bot/out/paritytest.js POLICY.dpol TEST.bin
import { Policy, readContainer } from "./policy";

const [policyPath, testPath] = process.argv.slice(2);
if (!policyPath || !testPath) {
    console.error("usage: paritytest.js POLICY.dpol TEST.bin");
    process.exit(2);
}
const policy = new Policy(policyPath);
const { header, data } = readContainer(testPath);
const n: number = header.n;
const dim: number = header.obs_dim;
const widths: number[] = header.widths;
const names = ["move", "btn", "anchor", "offset", "value"];
let cursor = n * dim;
const expected = widths.map((w) => {
    const a = data.subarray(cursor, cursor + n * w);
    cursor += n * w;
    return a;
});

const maxErr = new Float64Array(names.length);
const argmaxMismatch = new Int32Array(names.length);
const t0 = process.hrtime.bigint();
for (let i = 0; i < n; ++i) {
    policy.evaluate(data, i * dim);
    const got = [...policy.logits, Float32Array.of(policy.value)];
    for (let h = 0; h < names.length; ++h) {
        const w = widths[h];
        let ga = 0;
        let ea = 0;
        for (let k = 0; k < w; ++k) {
            const e = expected[h][i * w + k];
            maxErr[h] = Math.max(maxErr[h], Math.abs(got[h][k] - e));
            if (got[h][k] > got[h][ga]) ga = k;
            if (e > expected[h][i * w + ea]) ea = k;
        }
        if (w > 1 && ga !== ea) argmaxMismatch[h]++;
    }
}
const ms = Number(process.hrtime.bigint() - t0) / 1e6;
console.log(JSON.stringify({
    n,
    samples: policy.header.samples,
    maxAbsErr: Object.fromEntries(names.map((k, h) => [k, +maxErr[h].toExponential(2)])),
    argmaxMismatch: Object.fromEntries(names.slice(0, 4).map((k, h) => [k, argmaxMismatch[h]])),
    msPerDecision: +(ms / n).toFixed(3),
}));
const ok = Math.max(...maxErr) < 1e-3;
console.log(ok ? "PARITY OK" : "PARITY FAILED");
process.exit(ok ? 0 : 1);
