const convBuf = new ArrayBuffer(4);
const convU8 = new Uint8Array(convBuf);
const convI32 = new Int32Array(convBuf);
const convU32 = new Uint32Array(convBuf);
const convF32 = new Float32Array(convBuf);

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

function endianSwap(num: number): number {
    return (
        ((num & 0xff) << 24) |
        ((num & 0xff00) << 8) |
        ((num >> 8) & 0xff00) |
        ((num >> 24) & 0xff)
    );
}

/**
 * Zero-allocation binary reader mirroring diepcustom/src/Coder/Reader.ts & Writer.ts.
 */
export class PacketReader {
    public at = 0;
    public length = 0;
    private buf: Uint8Array = new Uint8Array(0);
    private view: DataView = new DataView(this.buf.buffer);

    public reset(data: Uint8Array): this {
        this.buf = data;
        this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
        this.at = 0;
        this.length = data.byteLength;
        return this;
    }

    public u8(): number {
        return this.buf[this.at++];
    }

    public u32(): number {
        const v = this.view.getUint32(this.at, true);
        this.at += 4;
        return v;
    }

    public float(): number {
        const v = this.view.getFloat32(this.at, true);
        this.at += 4;
        return v;
    }

    public vu(): number {
        const buf = this.buf;
        let at = this.at;
        let b = buf[at++];
        if ((b & 0x80) === 0) {
            this.at = at;
            return b;
        }
        let out = b & 0x7f;
        let shift = 7;
        while (true) {
            b = buf[at++];
            out |= (b & 0x7f) << shift;
            if ((b & 0x80) === 0) break;
            shift += 7;
        }
        this.at = at;
        return out >>> 0;
    }

    public vi(): number {
        const out = this.vu();
        return (0 - (out & 1)) ^ (out >>> 1);
    }

    public vf(): number {
        convI32[0] = endianSwap(this.vi());
        return convF32[0];
    }

    public float64Precision(): number {
        return this.vi() / 64;
    }

    /**
     * Reads a packed entity key (`hash * 0x10000 + id`), or 0 if null entity.
     */
    public entid(): number {
        const hash = this.vu();
        if (hash === 0) return 0;
        const id = this.vu();
        return hash * 0x10000 + id;
    }

    public stringNT(): string {
        const buf = this.buf;
        const start = this.at;
        let end = start;
        const len = this.length;
        while (end < len && buf[end] !== 0) end++;
        this.at = end < len ? end + 1 : len;
        if (end === start) return "";
        // Fast ASCII path avoids TextDecoder overhead for typical names/empty strings
        let ascii = true;
        for (let i = start; i < end; i++) {
            if (buf[i] >= 0x80) {
                ascii = false;
                break;
            }
        }
        if (ascii) {
            let s = "";
            for (let i = start; i < end; i++) s += String.fromCharCode(buf[i]);
            return s;
        }
        return textDecoder.decode(buf.subarray(start, end));
    }
}

/**
 * Reusable binary writer mirroring diepcustom/src/Coder/Writer.ts.
 */
export class PacketWriter {
    private buf;
    private view: DataView;
    private at = 0;

    public constructor(initialCapacity = 512) {
        this.buf = new Uint8Array(initialCapacity);
        this.view = new DataView(this.buf.buffer);
    }

    private ensure(extra: number): void {
        const need = this.at + extra;
        if (need <= this.buf.length) return;
        let nextLen = this.buf.length * 2;
        while (nextLen < need) nextLen *= 2;
        const next = new Uint8Array(nextLen);
        next.set(this.buf.subarray(0, this.at), 0);
        this.buf = next;
        this.view = new DataView(next.buffer);
    }

    public reset(): this {
        this.at = 0;
        return this;
    }

    public u8(val: number): this {
        this.ensure(1);
        this.buf[this.at++] = val & 0xff;
        return this;
    }

    public u32(val: number): this {
        this.ensure(4);
        this.view.setUint32(this.at, val >>> 0, true);
        this.at += 4;
        return this;
    }

    public float(val: number): this {
        this.ensure(4);
        this.view.setFloat32(this.at, val, true);
        this.at += 4;
        return this;
    }

    public vu(val: number): this {
        this.ensure(5);
        val |= 0;
        do {
            let part = val & 0x7f;
            val >>>= 7;
            if (val !== 0) part |= 0x80;
            this.buf[this.at++] = part;
        } while (val !== 0);
        return this;
    }

    public vi(val: number): this {
        val |= 0;
        return this.vu((0 - (val < 0 ? 1 : 0)) ^ (val << 1));
    }

    public vf(val: number): this {
        convF32[0] = val;
        return this.vi(endianSwap(convI32[0]));
    }

    public stringNT(str: string): this {
        const encoded = textEncoder.encode(str);
        this.ensure(encoded.byteLength + 1);
        this.buf.set(encoded, this.at);
        this.at += encoded.byteLength;
        this.buf[this.at++] = 0;
        return this;
    }

    /** Returns a copy suitable for WebSocket.send without aliasing future writes. */
    public toUint8Array(): Uint8Array {
        return this.buf.slice(0, this.at);
    }

    /** Zero-copy subarray view (valid until next reset()). */
    public viewBytes() {
        return this.buf.subarray(0, this.at);
    }
}

export { convU8, convU32 };
