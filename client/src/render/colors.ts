import { DEFAULT_COLORS } from "../protocol/constants";

function rgbToCss(r: number, g: number, b: number): string {
    return (
        "#" +
        ((1 << 24) | ((r & 0xff) << 16) | ((g & 0xff) << 8) | (b & 0xff))
            .toString(16)
            .slice(1)
    );
}

const f32 = Math.fround;
const SLOW_BRIGHTNESS = 0.85;

function mixChannel(value: number, keep: number, add: number): number {
    return Math.trunc(f32(f32(value * keep) + add));
}

function invincChannel(value: number): number {
    return mixChannel(value, f32(0.7), 76.5);
}

export interface ColorEntry {
    hex: number;
    r: number;
    g: number;
    b: number;
    sr: number;
    sg: number;
    sb: number;
    fill: string;
    stroke: string;
    /** Exact WASM Func 200 spawn-invincibility fill: trunc(c * 0.7 + 76.5). */
    invincFill: string;
    dimmed?: ColorEntry;
}

/**
 * Pre-computes exact diep.io WASM CSS color strings for unlimited color IDs
 * (supports Shanghai's 20+ colors including FROST = 19) with zero per-frame allocations.
 */
export class ColorPalette {
    private entries = new Map<number, ColorEntry>();
    private strokeDarken = 0.25; // Official WASM ren_stroke_soft_color_intensity = 0.25
    public version = 1;

    // UI/ren theme colors (exact WASM defaults)
    public background = "#cdcdcd";
    public border = "#000000";
    public borderAlpha = 0.1;
    public gridBaseAlpha = 0.1;
    public healthBarBg = "#555555";
    public healthBarFg = "#85e37d";
    public xpBarColor = "#ffde43";
    public scoreBarColor = "#43ff91";
    public solidStrokeColor = "#555555";

    // Exact WASM 8-stat bar RGB colors (index = Stat enum 0..7, verified from trace-basic-lv45)
    public statColors: string[] = [
        "#43fff9", // 0: Movement Speed (key 8) rgb(67,255,249)
        "#85ff43", // 1: Reload (key 7)         rgb(133,255,67)
        "#ff4343", // 2: Bullet Damage (key 6)  rgb(255,67,67)
        "#ffde43", // 3: Bullet Pen (key 5)     rgb(255,222,67)
        "#437fff", // 4: Bullet Speed (key 4)   rgb(67,127,255)
        "#8543ff", // 5: Body Damage (key 3)    rgb(133,67,255)
        "#f943ff", // 6: Max Health (key 2)     rgb(249,67,255)
        "#fcad76", // 7: Health Regen (key 1)   rgb(252,173,118)
    ];

    // f973 mode and upgrade face colors, before the lower-half shading.
    public upgradeCardColors: string[] = [
        "#8efffb", // cyan
        "#b4ff8e", // green
        "#ff8e8e", // salmon/red
        "#ffeb8e", // yellow
        "#8eb2ff", // periwinkle/blue
        "#b48eff", // purple
    ];

    public constructor() {
        for (const [k, v] of Object.entries(DEFAULT_COLORS)) {
            this.setColor(Number(k), v);
        }
    }

    public setStrokeDarken(ratio: number): void {
        this.strokeDarken = Math.max(0, Math.min(1, ratio));
        this.version++;
        for (const [id, entry] of this.entries) {
            this.entries.set(id, this.buildEntry(entry.hex));
        }
    }

    public setColor(id: number, hex: number): void {
        const clean = hex >>> 0;
        this.entries.set(id, this.buildEntry(clean));
        this.version++;
    }

    public loadMap(colors: Record<string, number>): void {
        for (const [key, val] of Object.entries(colors)) {
            const id = Number(key);
            if (Number.isFinite(id) && typeof val === "number") {
                this.setColor(id, val);
            }
        }
    }

    public get(id: number, dimmed = false): ColorEntry {
        let entry = this.entries.get(id);
        if (!entry) {
            entry = this.buildEntry(0x888888);
            this.entries.set(id, entry);
        }
        if (!dimmed) return entry;
        // Keep the normal team color intact. Palette changes replace the cached pair.
        return entry.dimmed ??= this.buildEntry(
            (Math.round(entry.r * SLOW_BRIGHTNESS) << 16) |
            (Math.round(entry.g * SLOW_BRIGHTNESS) << 8) |
            Math.round(entry.b * SLOW_BRIGHTNESS)
        );
    }

    public hexString(hex: number): string {
        return rgbToCss((hex >>> 16) & 0xff, (hex >>> 8) & 0xff, hex & 0xff);
    }

    /** f200: both colors mix toward white, then red; the invincibility tint follows on fill only. */
    public getDamageFlashFill(entry: ColorEntry, f: number, flash: boolean): string {
        const keep = f32(1 - f);
        const addRed = f32(f * 255);
        const addGB = f >= 0.75 ? addRed : 0;
        const r = mixChannel(entry.r, keep, addRed);
        const g = mixChannel(entry.g, keep, addGB);
        const b = mixChannel(entry.b, keep, addGB);
        return flash ? rgbToCss(invincChannel(r), invincChannel(g), invincChannel(b)) : rgbToCss(r, g, b);
    }

    public getDamageFlashStroke(entry: ColorEntry, f: number, softStroke: boolean): string {
        const keep = f32(1 - f);
        const addRed = f32(f * 255);
        const addGB = f >= 0.75 ? addRed : 0;
        const solid = softStroke ? 0 : parseInt(this.solidStrokeColor.slice(1), 16);
        return rgbToCss(
            mixChannel(softStroke ? entry.sr : solid >>> 16, keep, addRed),
            mixChannel(softStroke ? entry.sg : (solid >>> 8) & 255, keep, addGB),
            mixChannel(softStroke ? entry.sb : solid & 255, keep, addGB)
        );
    }

    private buildEntry(hex: number): ColorEntry {
        const r = (hex >>> 16) & 0xff;
        const g = (hex >>> 8) & 0xff;
        const b = hex & 0xff;
        const keep = 1 - this.strokeDarken;
        // Official WASM truncates (Math.floor) soft-stroke channels: 255*0.75=191, 153*0.75=114
        const sr = Math.floor(r * keep);
        const sg = Math.floor(g * keep);
        const sb = Math.floor(b * keep);
        const fill = rgbToCss(r, g, b);
        const stroke = rgbToCss(sr, sg, sb);
        const invincFill = rgbToCss(invincChannel(r), invincChannel(g), invincChannel(b));
        return {
            hex,
            r,
            g,
            b,
            sr,
            sg,
            sb,
            fill,
            stroke,
            invincFill,
        };
    }
}
