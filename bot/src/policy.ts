// PoolNet forward pass in plain TypeScript (no native dependencies), matching train/model.py.
import * as fs from "fs";

export interface PolicySpec {
    s_dim: number;
    t_max: number;
    f_dim: number;
    n_types: number;
    heads: number[];
    obs_dim: number;
    x_dim?: number;
    fleet?: { version: number; ol_index: number; ol_build: string; catalog?: Record<string, unknown>[] };
}

export interface PolicyHeader {
    version: number;
    arch: string;
    spec: PolicySpec;
    samples: number;
    source: string;
    tensors: Record<string, { offset: number; shape: number[] }>;
}

/** Short model name: "snap_00690.0M" -> "690M", "snap_00932.5M" -> "932.5M"; other names stay as they are. */
export function modelName(base: string) {
    const m = /^snap_0*(\d+)\.(\d)M$/.exec(base);
    return m ? `${m[1]}${m[2] === "0" ? "" : `.${m[2]}`}M` : base;
}

/** Parses the DPOL container written by tools/export_policy.py. */
export function readContainer(path: string): { header: any; data: Float32Array } {
    const buf = fs.readFileSync(path);
    if (buf.toString("latin1", 0, 4) !== "DPOL") throw new Error(`${path}: not a DPOL file`);
    const len = buf.readUInt32LE(4);
    const header = JSON.parse(buf.toString("utf8", 8, 8 + len));
    const start = 8 + len;
    if ((buf.length - start) % 4 !== 0) throw new Error(`${path}: truncated`);
    const data = new Float32Array(buf.buffer.slice(buf.byteOffset + start, buf.byteOffset + buf.length));
    return { header, data };
}

class Linear {
    public constructor(public w: Float32Array, public b: Float32Array, public nIn: number, public nOut: number) {}

    /** y[yo..] = W x[xo..] + b, optionally followed by ReLU. */
    public forward(x: Float32Array, xo: number, y: Float32Array, yo: number, relu: boolean) {
        const { w, b, nIn, nOut } = this;
        for (let o = 0; o < nOut; ++o) {
            let s = b[o];
            const row = o * nIn;
            for (let i = 0; i < nIn; ++i) s += w[row + i] * x[xo + i];
            y[yo + o] = relu && s < 0 ? 0 : s;
        }
    }
}

export interface Decision {
    move: number;
    btn: number;
    anchor: number;
    offset: number;
    value: number;
}

function argmax(x: Float32Array, n: number) {
    let best = 0;
    for (let i = 1; i < n; ++i) if (x[i] > x[best]) best = i;
    return best;
}

function sample(x: Float32Array, n: number, temperature: number, rand: () => number) {
    if (temperature <= 0) return argmax(x, n);
    let max = -Infinity;
    for (let i = 0; i < n; ++i) if (x[i] > max) max = x[i];
    let sum = 0;
    const p = new Float64Array(n);
    for (let i = 0; i < n; ++i) sum += p[i] = Math.exp((x[i] - max) / temperature);
    let r = rand() * sum;
    for (let i = 0; i < n; ++i) {
        r -= p[i];
        if (r <= 0) return i;
    }
    return n - 1;
}

export class Policy {
    public header: PolicyHeader;
    public spec: PolicySpec;
    /** Shown in game and in recordings: the model's file name for bot_model models, else from the source checkpoint. */
    public name: string;
    private selfA: Linear;
    private selfB: Linear;
    private ctx: Linear;
    private tokA: Linear;
    private tokB: Linear;
    private trunkA: Linear;
    private trunkB: Linear;
    private move: Linear;
    private btn: Linear;
    private anchor: Linear;
    private offA: Linear;
    private offB: Linear;
    private valA: Linear;
    private valB: Linear;
    // scratch buffers
    private hs: Float32Array;
    private fleetSelf: Float32Array | null;
    private hsTmp: Float32Array;
    private c: Float32Array;
    private tokBase: Float32Array;
    private t1: Float32Array;
    private t2: Float32Array;
    private pooled: Float32Array;
    private h1: Float32Array;
    private h: Float32Array;
    private headIn: Float32Array;
    private o1: Float32Array;
    private v1: Float32Array;
    public logits: Float32Array[];
    public value = 0;

    public constructor(path: string) {
        const { header, data } = readContainer(path);
        if (header.arch !== "poolnet") throw new Error(`unsupported policy arch ${header.arch}`);
        this.header = header;
        this.spec = header.spec;
        const { s_dim, t_max, f_dim, n_types, heads, obs_dim, x_dim = 0, fleet } = this.spec;
        if (x_dim !== 0 || fleet !== undefined) {
            if (!(header.version === 1 && x_dim === 64 && fleet?.version === 1 && fleet.ol_index === 0 &&
                fleet.ol_build === "0/2/3/7/7/7/0/7" && s_dim === 96 && t_max === 64 && f_dim === 24 &&
                n_types === 8 && obs_dim === 1696 && JSON.stringify(heads) === "[9,4,3,113]")) {
                throw new Error(`${path}: unsupported fleet layout for the in-game Overlord`);
            }
        }
        this.fleetSelf = x_dim ? new Float32Array(s_dim + x_dim) : null;
        this.name = modelName(String(header.source ?? "").replace(/\.pt$/, ""));
        const lin = (name: string) => {
            const w = header.tensors[`${name}.weight`];
            const b = header.tensors[`${name}.bias`];
            if (!w || !b) throw new Error(`missing tensor ${name}`);
            const [nOut, nIn] = w.shape;
            if (w.shape.length !== 2 || b.shape.length !== 1 || b.shape[0] !== nOut ||
                ![nIn, nOut].every(n => Number.isSafeInteger(n) && n > 0) ||
                ![w.offset, b.offset].every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error(`${path}: invalid tensor ${name}`);
            if (w.offset + nOut * nIn > data.length || b.offset + nOut > data.length) throw new Error(`${path}: truncated at tensor ${name}`);
            return new Linear(data.subarray(w.offset, w.offset + nOut * nIn), data.subarray(b.offset, b.offset + nOut), nIn, nOut);
        };
        this.selfA = lin("self_enc.0");
        this.selfB = lin("self_enc.2");
        this.ctx = lin("ctx");
        this.tokA = lin("tok.0");
        this.tokB = lin("tok.2");
        this.trunkA = lin("trunk.0");
        this.trunkB = lin("trunk.2");
        this.move = lin("move");
        this.btn = lin("btn");
        this.anchor = lin("anchor");
        this.offA = lin("offset.0");
        this.offB = lin("offset.2");
        this.valA = lin("value.0");
        this.valB = lin("value.2");

        const dSelf = this.selfB.nOut;
        const dTok = this.tokB.nOut;
        const dH = this.trunkB.nOut;
        // The whole layer chain: forward() does not check sizes, a mismatch would give NaN or throw every tick.
        const shapesOk = obs_dim === s_dim + t_max * f_dim + x_dim && n_types <= f_dim && heads.length === 4 &&
            this.selfA.nIn === s_dim + x_dim && this.selfB.nIn === this.selfA.nOut && this.ctx.nIn === dSelf &&
            this.tokA.nIn === f_dim + this.ctx.nOut && this.tokB.nIn === this.tokA.nOut &&
            this.trunkA.nIn === dSelf + 2 * dTok && this.trunkB.nIn === this.trunkA.nOut &&
            [this.move, this.btn, this.anchor].every((l, i) => l.nIn === dH && l.nOut === heads[i]) &&
            this.offA.nIn === dH + heads[2] && this.offB.nIn === this.offA.nOut && this.offB.nOut === heads[3] &&
            this.valA.nIn === dH && this.valB.nIn === this.valA.nOut && this.valB.nOut === 1;
        if (!shapesOk) throw new Error(`${path}: policy tensor shapes do not match the spec`);
        for (let i = 0; i < data.length; ++i) if (!Number.isFinite(data[i])) throw new Error(`${path}: non-finite weight`);
        this.hs = new Float32Array(dSelf);
        this.hsTmp = new Float32Array(this.selfA.nOut);
        this.c = new Float32Array(this.ctx.nOut);
        this.tokBase = new Float32Array(this.tokA.nOut);
        this.t1 = new Float32Array(this.tokA.nOut);
        this.t2 = new Float32Array(dTok);
        this.pooled = new Float32Array(dSelf + 2 * dTok);
        this.h1 = new Float32Array(this.trunkA.nOut);
        this.h = new Float32Array(this.trunkB.nOut);
        this.headIn = new Float32Array(this.offA.nIn);
        this.o1 = new Float32Array(this.offA.nOut);
        this.v1 = new Float32Array(this.valA.nOut);
        this.logits = this.spec.heads.map((n) => new Float32Array(n));
    }

    /** Shared trunk; leaves the features in this.h. */
    private trunk(obs: Float32Array, off: number) {
        const { s_dim, t_max, f_dim, n_types } = this.spec;
        if (this.fleetSelf) {
            const tail = off + s_dim + t_max * f_dim;
            this.fleetSelf.set(obs.subarray(off, off + s_dim));
            this.fleetSelf.set(obs.subarray(tail, off + this.spec.obs_dim), s_dim);
            this.selfA.forward(this.fleetSelf, 0, this.hsTmp, 0, true);
        } else this.selfA.forward(obs, off, this.hsTmp, 0, true);
        this.selfB.forward(this.hsTmp, 0, this.hs, 0, true);
        this.ctx.forward(this.hs, 0, this.c, 0, false);

        // First token layer: the context half of the input is the same for every token.
        const A = this.tokA;
        const nA = A.nOut;
        for (let o = 0; o < nA; ++o) {
            let s = A.b[o];
            const row = o * A.nIn + f_dim;
            for (let j = 0; j < this.c.length; ++j) s += A.w[row + j] * this.c[j];
            this.tokBase[o] = s;
        }
        const dSelf = this.hs.length;
        const dTok = this.t2.length;
        const pooled = this.pooled;
        pooled.fill(0);
        pooled.set(this.hs, 0);
        let count = 0;
        for (let t = 0; t < t_max; ++t) {
            const to = off + s_dim + t * f_dim;
            let m = 0;
            for (let k = 0; k < n_types; ++k) m += obs[to + k];
            if (!(m > 0.5)) continue;
            count++;
            for (let o = 0; o < nA; ++o) {
                let s = this.tokBase[o];
                const row = o * A.nIn;
                for (let i = 0; i < f_dim; ++i) s += A.w[row + i] * obs[to + i];
                this.t1[o] = s < 0 ? 0 : s;
            }
            this.tokB.forward(this.t1, 0, this.t2, 0, true);
            for (let k = 0; k < dTok; ++k) {
                const v = this.t2[k];
                if (v > pooled[dSelf + k]) pooled[dSelf + k] = v; // ReLU outputs are >= 0, so 0 is a safe start
                pooled[dSelf + dTok + k] += v;
            }
        }
        if (count > 1) for (let k = 0; k < dTok; ++k) pooled[dSelf + dTok + k] /= count;
        this.trunkA.forward(pooled, 0, this.h1, 0, true);
        this.trunkB.forward(this.h1, 0, this.h, 0, true);
    }

    private offsetLogits(anchor: number) {
        const n = this.h.length;
        this.headIn.set(this.h, 0);
        this.headIn.fill(0, n);
        this.headIn[n + anchor] = 1;
        this.offA.forward(this.headIn, 0, this.o1, 0, true);
        this.offB.forward(this.o1, 0, this.logits[3], 0, false);
    }

    /** All head logits with the offset head conditioned on `anchor` (or on the argmax anchor). */
    public evaluate(obs: Float32Array, off = 0, anchor = -1) {
        this.trunk(obs, off);
        this.move.forward(this.h, 0, this.logits[0], 0, false);
        this.btn.forward(this.h, 0, this.logits[1], 0, false);
        this.anchor.forward(this.h, 0, this.logits[2], 0, false);
        this.offsetLogits(anchor >= 0 ? anchor : argmax(this.logits[2], this.logits[2].length));
        this.valA.forward(this.h, 0, this.v1, 0, true);
        const v = new Float32Array(1);
        this.valB.forward(this.v1, 0, v, 0, false);
        this.value = v[0];
    }

    /** temperature 0 = argmax per head (like act(deterministic=True)), 1 = sample like training. */
    public act(obs: Float32Array, off: number, temperature: number, rand: () => number = Math.random): Decision {
        this.trunk(obs, off);
        const L = this.logits;
        this.move.forward(this.h, 0, L[0], 0, false);
        this.btn.forward(this.h, 0, L[1], 0, false);
        this.anchor.forward(this.h, 0, L[2], 0, false);
        const move = sample(L[0], L[0].length, temperature, rand);
        const btn = sample(L[1], L[1].length, temperature, rand);
        const anchor = sample(L[2], L[2].length, temperature, rand);
        this.offsetLogits(anchor);
        const offset = sample(L[3], L[3].length, temperature, rand);
        this.valA.forward(this.h, 0, this.v1, 0, true);
        const v = new Float32Array(1);
        this.valB.forward(this.v1, 0, v, 0, false);
        this.value = v[0];
        return { move, btn, anchor, offset, value: this.value };
    }
}
