// Learned enemy-position module (train/belief.py BeliefNet) in plain TypeScript. It reads only the
// observation the policy gets (its own state, enemy tank/bullets/drones/minions/traps on the 16:9 screen)
// and its own recurrent memory; useBelief() puts its estimate where the hand-made belief was (obs slots
// 42..47, SelfState.seenX/Y and the enemy anchor), so a policy needs no other change.
import * as fs from "fs";
import type GameServer from "../../diepcustom/src/Game";
import { FRAMESKIP } from "./action";
import { MEMORY_TICKS, OBS_DIM, S_DIM, T_MAX, F_DIM, type SelfState, type View, viewExtents } from "./obs";

interface Header {
    arch: string;
    tensors: Record<string, { offset: number; shape: number[] }>;
    self_cols: number[];
    tok_cols: number[];
    n_tok: number;
    k: number;
    d_h: number;
    bases?: number[] | null;
    net_arch?: number;
}

class Linear {
    public constructor(public w: Float32Array, public b: Float32Array, public nIn: number, public nOut: number) {}
    public forward(x: Float32Array, xo: number, y: Float32Array, yo: number, relu: boolean) {
        this.forwardN(x, xo, 0, y, yo, 0, 1, relu);
    }
    /**
     * n rows at once (x rows xs apart, y rows ys apart). Eight (then four) outputs per pass share each input load, and each
     * block of weight rows is read once for all n rows (V8 has no SIMD: loads are what the time goes to).
     */
    public forwardN(x: Float32Array, xo: number, xs: number, y: Float32Array, yo: number, ys: number, n: number, relu: boolean) {
        const { w, b, nIn, nOut } = this;
        let o = 0;
        for (; o + 7 < nOut; o += 8) {
            const r0 = o * nIn;
            for (let t = 0; t < n; ++t) {
                const xb = xo + t * xs;
                let s0 = b[o], s1 = b[o + 1], s2 = b[o + 2], s3 = b[o + 3], s4 = b[o + 4], s5 = b[o + 5], s6 = b[o + 6], s7 = b[o + 7];
                for (let i = 0, r = r0; i < nIn; ++i, ++r) {
                    const v = x[xb + i];
                    s0 += w[r] * v;
                    s1 += w[r + nIn] * v;
                    s2 += w[r + 2 * nIn] * v;
                    s3 += w[r + 3 * nIn] * v;
                    s4 += w[r + 4 * nIn] * v;
                    s5 += w[r + 5 * nIn] * v;
                    s6 += w[r + 6 * nIn] * v;
                    s7 += w[r + 7 * nIn] * v;
                }
                const yb = yo + t * ys + o;
                y[yb] = relu && s0 < 0 ? 0 : s0;
                y[yb + 1] = relu && s1 < 0 ? 0 : s1;
                y[yb + 2] = relu && s2 < 0 ? 0 : s2;
                y[yb + 3] = relu && s3 < 0 ? 0 : s3;
                y[yb + 4] = relu && s4 < 0 ? 0 : s4;
                y[yb + 5] = relu && s5 < 0 ? 0 : s5;
                y[yb + 6] = relu && s6 < 0 ? 0 : s6;
                y[yb + 7] = relu && s7 < 0 ? 0 : s7;
            }
        }
        for (; o + 3 < nOut; o += 4) {
            const r0 = o * nIn, r1 = r0 + nIn, r2 = r1 + nIn, r3 = r2 + nIn;
            for (let t = 0; t < n; ++t) {
                const xb = xo + t * xs;
                let s0 = b[o], s1 = b[o + 1], s2 = b[o + 2], s3 = b[o + 3];
                for (let i = 0; i < nIn; ++i) {
                    const v = x[xb + i];
                    s0 += w[r0 + i] * v;
                    s1 += w[r1 + i] * v;
                    s2 += w[r2 + i] * v;
                    s3 += w[r3 + i] * v;
                }
                const yb = yo + t * ys + o;
                y[yb] = relu && s0 < 0 ? 0 : s0;
                y[yb + 1] = relu && s1 < 0 ? 0 : s1;
                y[yb + 2] = relu && s2 < 0 ? 0 : s2;
                y[yb + 3] = relu && s3 < 0 ? 0 : s3;
            }
        }
        for (; o < nOut; ++o) {
            const row = o * nIn;
            for (let t = 0; t < n; ++t) {
                const xb = xo + t * xs;
                let s = b[o];
                for (let i = 0; i < nIn; ++i) s += w[row + i] * x[xb + i];
                y[yo + t * ys + o] = relu && s < 0 ? 0 : s;
            }
        }
    }
}

const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));

/** nn.TransformerEncoderLayer (post-norm, ReLU, batch_first) over the n real tokens; padded ones never attend or get attended. */
class EncoderLayer {
    public constructor(private d: number, private heads: number, private inP: Linear, private outP: Linear,
        private l1: Linear, private l2: Linear, private n1: [Float32Array, Float32Array], private n2: [Float32Array, Float32Array]) {}

    private norm(x: Float32Array, o: number, [w, b]: [Float32Array, Float32Array]) {
        const d = this.d;
        let mean = 0;
        for (let i = 0; i < d; ++i) mean += x[o + i];
        mean /= d;
        let v = 0;
        for (let i = 0; i < d; ++i) v += (x[o + i] - mean) ** 2;
        const inv = 1 / Math.sqrt(v / d + 1e-5);
        for (let i = 0; i < d; ++i) x[o + i] = (x[o + i] - mean) * inv * w[i] + b[i];
    }

    /** x: [n][d] in place; scratch must hold n * (3d + d + 2d) + n floats. */
    public forward(x: Float32Array, n: number, scratch: Float32Array) {
        const d = this.d, hd = d / this.heads, scale = 1 / Math.sqrt(hd);
        const qkv = scratch.subarray(0, n * 3 * d), att = scratch.subarray(n * 3 * d, n * 4 * d);
        const ff = scratch.subarray(n * 4 * d, n * 6 * d), sc = scratch.subarray(n * 6 * d, n * 6 * d + n);
        this.inP.forwardN(x, 0, d, qkv, 0, 3 * d, n, false);
        for (let h = 0; h < this.heads; ++h) {
            for (let i = 0; i < n; ++i) {
                let mx = -Infinity;
                for (let j = 0; j < n; ++j) {
                    let s = 0;
                    for (let k = 0; k < hd; ++k) s += qkv[i * 3 * d + h * hd + k] * qkv[j * 3 * d + d + h * hd + k];
                    sc[j] = s * scale;
                    if (sc[j] > mx) mx = sc[j];
                }
                let sum = 0;
                for (let j = 0; j < n; ++j) sum += sc[j] = Math.exp(sc[j] - mx);
                for (let k = 0; k < hd; ++k) {
                    let a = 0;
                    for (let j = 0; j < n; ++j) a += sc[j] * qkv[j * 3 * d + 2 * d + h * hd + k];
                    att[i * d + h * hd + k] = a / sum;
                }
            }
        }
        // the rest is per token: all tokens per weight matrix
        this.outP.forwardN(att, 0, d, ff, 0, 2 * d, n, false);
        for (let i = 0; i < n; ++i) {
            for (let k = 0; k < d; ++k) x[i * d + k] += ff[i * 2 * d + k];
            this.norm(x, i * d, this.n1);
        }
        this.l1.forwardN(x, 0, d, ff, 0, 2 * d, n, true);
        this.l2.forwardN(ff, 0, 2 * d, att, 0, d, n, false);
        for (let i = 0; i < n; ++i) {
            for (let k = 0; k < d; ++k) x[i * d + k] += att[i * d + k];
            this.norm(x, i * d, this.n2);
        }
    }
}
/** Never-seen marker for the steps-since-sighting input, as in train/belief.py. */
const NEVER = 1e3;

/** Weights shared by every user; per-side memory lives in BeliefState. */
export class BeliefNet {
    public header: Header;
    private tokA: Linear;
    private tokB: Linear;
    private selfA: Linear;
    private ih: Linear;
    private hh: Linear;
    private outA: Linear;
    private pos: Linear;
    private mouse: Linear;
    private btn: Linear;
    private vel: Linear;
    /** v2 (train/belief.py BeliefNet2): token self-attention, heading-line offsets, own estimate fed back. */
    public readonly v2: boolean;
    /** v4: raw memory of the last sighting as inputs, components from the bot / previous estimate / last sighting. */
    public readonly v4: boolean;
    private layers: EncoderLayer[] = [];
    public readonly nSelf: number;
    public readonly nTokF: number;

    public constructor(path: string) {
        const buf = fs.readFileSync(path);
        if (buf.toString("latin1", 0, 4) !== "DPOL") throw new Error(`${path}: not a DPOL file`);
        const len = buf.readUInt32LE(4);
        this.header = JSON.parse(buf.toString("utf8", 8, 8 + len));
        if (this.header.arch !== "beliefnet") throw new Error(`${path}: not a beliefnet`);
        const data = new Float32Array(buf.buffer.slice(buf.byteOffset + 8 + len, buf.byteOffset + buf.length));
        const t = (k: string) => {
            const e = this.header.tensors[k];
            if (!e) throw new Error(`${path}: missing ${k}`);
            return data.subarray(e.offset, e.offset + e.shape.reduce((a, b) => a * b, 1));
        };
        const lin = (p: string) => {
            const s = this.header.tensors[p + ".weight"].shape;
            return new Linear(t(p + ".weight"), t(p + ".bias"), s[1], s[0]);
        };
        this.v2 = "attn.layers.0.self_attn.in_proj_weight" in this.header.tensors;
        if (this.v2) {
            for (let i = 0; `attn.layers.${i}.linear1.weight` in this.header.tensors; ++i) {
                const p = `attn.layers.${i}.`;
                const sIn = this.header.tensors[p + "self_attn.in_proj_weight"].shape;
                this.layers.push(new EncoderLayer(sIn[1], 4, new Linear(t(p + "self_attn.in_proj_weight"), t(p + "self_attn.in_proj_bias"), sIn[1], sIn[0]),
                    lin(p + "self_attn.out_proj"), lin(p + "linear1"), lin(p + "linear2"), [t(p + "norm1.weight"), t(p + "norm1.bias")], [t(p + "norm2.weight"), t(p + "norm2.bias")]));
            }
        }
        this.tokA = lin("tok.0");
        this.tokB = lin("tok.2");
        this.selfA = lin("self_enc.0");
        const sih = this.header.tensors["gru.weight_ih"].shape, shh = this.header.tensors["gru.weight_hh"].shape;
        this.ih = new Linear(t("gru.weight_ih"), t("gru.bias_ih"), sih[1], sih[0]);
        this.hh = new Linear(t("gru.weight_hh"), t("gru.bias_hh"), shh[1], shh[0]);
        this.outA = lin("out.0");
        this.pos = lin("pos");
        this.mouse = lin("mouse");
        this.btn = lin("btn");
        this.vel = lin("vel");
        this.v4 = this.header.net_arch === 4;
        this.nSelf = this.header.self_cols.length + 4 + (this.v2 ? 3 : 0) + (this.v4 ? 6 : 0);
        this.nTokF = this.header.tok_cols.length;
    }

    /** One decision: updates `m` from the observation at obs[off..off + OBS_DIM). */
    public step(m: BeliefState, obs: Float32Array, off: number) {
        const H = this.header;
        const visible = obs[off + 28] > 0.5;
        m.since = visible ? 0 : Math.min(NEVER, m.since + 1);
        const s = m.self;
        for (let i = 0; i < H.self_cols.length; ++i) s[i] = obs[off + H.self_cols[i]];
        const half = obs[off + 10] * 2;
        let j = H.self_cols.length;
        s[j++] = obs[off + 4] * half;
        s[j++] = obs[off + 5] * half;
        s[j++] = half;
        s[j++] = Math.log1p(m.since) / 5;
        const ox = obs[off + 4] * half, oy = obs[off + 5] * half;
        if (this.v2) {
            if (m.steps === 0) {
                m.prevX = ox;
                m.prevY = oy;
            }
            const known = m.since < NEVER ? 1 : 0;
            const px = Math.max(-half, Math.min(half, m.prevX)), py = Math.max(-half, Math.min(half, m.prevY));
            m.relX = (px - ox) * known;
            m.relY = (py - oy) * known;
            s[j++] = m.relX / 3;
            s[j++] = m.relY / 3;
            s[j++] = known;
        }
        if (this.v4) {
            // train/belief.py memory(): where it was last seen and how fast it went, nothing inferred
            if (visible) {
                m.lastX = ox + obs[off + 29];
                m.lastY = oy + obs[off + 30];
                m.lastVX = obs[off + 33] * 2;
                m.lastVY = obs[off + 34] * 2;
            }
            const ok = m.since < NEVER ? 1 : 0;
            m.lastRelX = (m.lastX - ox) * ok;
            m.lastRelY = (m.lastY - oy) * ok;
            s[j++] = m.lastRelX / 3;
            s[j++] = m.lastRelY / 3;
            s[j++] = m.lastVX * ok;
            s[j++] = m.lastVY * ok;
            s[j++] = ok ? Math.min((m.since * 2) / 25, 60) / 10 : 6;
            s[j++] = ok;
        }
        const d = this.tokB.nOut;
        const x = m.x;
        x.fill(0);
        this.selfA.forward(s, 0, x, 0, true);
        // enemy tokens in observation order, as compact() keeps them
        let n = 0;
        const mx = x.subarray(d, 2 * d), sum = x.subarray(2 * d, 3 * d), sum8 = x.subarray(3 * d, 4 * d);
        mx.fill(-Infinity);
        const nf = H.tok_cols.length;
        for (let k = 0; k < T_MAX && n < H.n_tok; ++k) {
            const o = off + S_DIM + k * F_DIM;
            if (obs[o + 1] + obs[o + 2] + obs[o + 3] + obs[o + 4] + obs[o + 5] < 0.5) continue;
            if (this.v2) {
                // gathered here, encoded below all at once
                const ti = n * (nf + 1);
                for (let i = 0; i < nf; ++i) m.tokAll[ti + i] = obs[o + H.tok_cols[i]];
                // heading line offset: dx sin - dy cos (compacted columns 5, 6, 14, 15)
                m.tokAll[ti + nf] = m.tokAll[ti + 5] * m.tokAll[ti + 15] - m.tokAll[ti + 6] * m.tokAll[ti + 14];
            } else {
                H.tok_cols.forEach((c, i) => (m.tokIn[i] = obs[o + c]));
                this.tokA.forward(m.tokIn, 0, m.tok1, 0, true);
                this.tokB.forward(m.tok1, 0, m.tok2, 0, true);
                for (let i = 0; i < d; ++i) {
                    const v = m.tok2[i];
                    if (v > mx[i]) mx[i] = v;
                    sum[i] += v;
                }
            }
            n++;
        }
        if (this.v2 && n) {
            this.tokA.forwardN(m.tokAll, 0, nf + 1, m.tokHid, 0, d, n, true);
            this.tokB.forwardN(m.tokHid, 0, d, m.toks, 0, d, n, false);
            for (const layer of this.layers) layer.forward(m.toks, n, m.scratch);
            for (let t = 0; t < n; ++t) {
                for (let i = 0; i < d; ++i) {
                    const v = Math.max(0, m.toks[t * d + i]);
                    if (v > mx[i]) mx[i] = v;
                    sum[i] += v;
                }
            }
        }
        for (let i = 0; i < d; ++i) {
            if (!n) mx[i] = 0;
            sum8[i] = sum[i] / 8;
            sum[i] /= Math.max(1, n);
        }
        // GRUCell (PyTorch gate order r, z, n)
        const dh = H.d_h;
        this.ih.forward(x, 0, m.gi, 0, false);
        this.hh.forward(m.h, 0, m.gh, 0, false);
        for (let i = 0; i < dh; ++i) {
            const r = sigmoid(m.gi[i] + m.gh[i]);
            const z = sigmoid(m.gi[dh + i] + m.gh[dh + i]);
            const nn = Math.tanh(m.gi[2 * dh + i] + r * m.gh[2 * dh + i]);
            m.hNew[i] = (1 - z) * nn + z * m.h[i];
        }
        m.h.set(m.hNew);
        m.cat.set(m.h, 0);
        m.cat.set(x, dh);
        this.outA.forward(m.cat, 0, m.z, 0, true);
        this.pos.forward(m.z, 0, m.p, 0, false);
        let best = 0;
        for (let k = 1; k < H.k; ++k) if (m.p[k * 5] > m.p[best * 5]) best = k;
        // v2: every component starts from the previous estimate; v3 header "bases" picks own (0) or previous (1) per component
        const kind = this.v2 ? (H.bases ? H.bases[best] : 1) : 0;
        const bx = ox + (kind === 1 ? m.relX : kind === 2 ? m.lastRelX : 0), by = oy + (kind === 1 ? m.relY : kind === 2 ? m.lastRelY : 0);
        m.x1000 = bx + m.p[best * 5 + 1] * 3;
        m.y1000 = by + m.p[best * 5 + 2] * 3;
        m.prevX = m.x1000;
        m.prevY = m.y1000;
        this.mouse.forward(m.z, 0, m.q, 0, false);
        m.mouseX = (ox + m.q[0] * 3) * 1000;
        m.mouseY = (oy + m.q[1] * 3) * 1000;
        this.vel.forward(m.z, 0, m.q, 0, false);
        m.vx = m.q[0] * 20;
        m.vy = m.q[1] * 20;
        this.btn.forward(m.z, 0, m.btn, 0, false);
        m.steps++;
    }

    public newState() {
        return new BeliefState(this);
    }
}

export class BeliefState {
    public h: Float32Array;
    public hNew: Float32Array;
    public self: Float32Array;
    public x: Float32Array;
    public tokIn: Float32Array;
    public tok1: Float32Array;
    public tok2: Float32Array;
    public gi: Float32Array;
    public gh: Float32Array;
    public cat: Float32Array;
    public z: Float32Array;
    public p: Float32Array;
    public q = new Float32Array(2);
    public btn = new Float32Array(3);
    public since = NEVER;
    public steps = 0;
    /** v2: own previous estimate (1000s) and its offset from the agent as fed back this step. */
    public prevX = 0;
    public prevY = 0;
    public relX = 0;
    public relY = 0;
    /** v4: last sighting (1000s, absolute), its velocity (/20 per tick) and its offset from the agent now. */
    public lastX = 0;
    public lastY = 0;
    public lastVX = 0;
    public lastVY = 0;
    public lastRelX = 0;
    public lastRelY = 0;
    public toks: Float32Array;
    /** v2: this step's token inputs and first-layer outputs, one row per token. */
    public tokAll: Float32Array;
    public tokHid: Float32Array;
    public scratch: Float32Array;
    /** Latest estimate: enemy position (in 1000s), its velocity (per tick) and mouse (world units). */
    public x1000 = 0;
    public y1000 = 0;
    public vx = 0;
    public vy = 0;
    public mouseX = 0;
    public mouseY = 0;

    public constructor(net: BeliefNet) {
        const dh = net.header.d_h, d = 64;
        this.h = new Float32Array(dh);
        this.hNew = new Float32Array(dh);
        this.self = new Float32Array(net.nSelf);
        this.x = new Float32Array(4 * d);
        this.tokIn = new Float32Array(net.nTokF + 1);
        const nt = net.header.n_tok;
        this.toks = new Float32Array(nt * d);
        this.tokAll = new Float32Array(nt * (net.nTokF + 1));
        this.tokHid = new Float32Array(nt * d);
        this.scratch = new Float32Array(nt * 6 * d + nt);
        this.tok1 = new Float32Array(d);
        this.tok2 = new Float32Array(d);
        this.gi = new Float32Array(3 * dh);
        this.gh = new Float32Array(3 * dh);
        this.cat = new Float32Array(dh + 4 * d);
        this.z = new Float32Array(128);
        this.p = new Float32Array(net.header.k * 5);
    }

    public reset() {
        this.h.fill(0);
        this.since = NEVER;
        this.steps = 0;
    }
}

/**
 * After encode(): replaces the hand-made belief with the learned estimate while the enemy is off screen
 * (also before any sighting once its projectiles are on screen). Keeps "an enemy that is not seen is not
 * there": an estimate on the screen is moved just beyond its edge along the line from the agent.
 */
export function useBelief(game: GameServer, st: SelfState, view: View, obs: Float32Array, off: number, m: BeliefState, self: { x: number; y: number; fov: number }) {
    if (view.enemy) return;
    let projectiles = false;
    for (let k = 0; k < T_MAX; ++k) {
        const o = off + S_DIM + k * F_DIM;
        if (obs[o + 2] + obs[o + 3] + obs[o + 4] + obs[o + 5] > 0.5) projectiles = true;
    }
    if (m.since >= NEVER && !projectiles) return;
    const a = game.arena.arenaData.values;
    let x = Math.max(a.leftX + 50, Math.min(a.rightX - 50, m.x1000 * 1000));
    let y = Math.max(a.topY + 50, Math.min(a.bottomY - 50, m.y1000 * 1000));
    const [vw, vh] = viewExtents(self.fov);
    const M = 100;
    if (Math.abs(x - view.cx) < vw + M && Math.abs(y - view.cy) < vh + M) {
        let dx = x - self.x, dy = y - self.y;
        const len = Math.hypot(dx, dy) || 1;
        dx /= len;
        dy /= len;
        const tx = dx > 0 ? (view.cx + vw + M - self.x) / dx : dx < 0 ? (view.cx - vw - M - self.x) / dx : Infinity;
        const ty = dy > 0 ? (view.cy + vh + M - self.y) / dy : dy < 0 ? (view.cy - vh - M - self.y) / dy : Infinity;
        const t = Math.min(tx, ty);
        x = Math.max(a.leftX + 50, Math.min(a.rightX - 50, self.x + dx * t));
        y = Math.max(a.topY + 50, Math.min(a.bottomY - 50, self.y + dy * t));
    }
    st.seenX = x;
    st.seenY = y;
    st.seenVX = m.vx;
    st.seenVY = m.vy;
    st.fromBullets = false;
    st.fromDrones = false;
    const age = m.since >= NEVER ? 0 : m.since * FRAMESKIP;
    st.seenTick = game.tick - age;
    const s = off;
    obs[s + 42] = 1;
    obs[s + 43] = (x - self.x) / 1000;
    obs[s + 44] = (y - self.y) / 1000;
    obs[s + 45] = age / MEMORY_TICKS;
    obs[s + 46] = m.vx / 40;
    obs[s + 47] = m.vy / 40;
    for (let i = 85; i <= 88; ++i) obs[s + i] = 0;
    view.hasTarget = true;
    view.targetX = x;
    view.targetY = y;
}

export { OBS_DIM };
