import { ColorId, TankDef } from "../protocol/constants";
import { ColorPalette } from "./colors";

const SQRT2 = Math.SQRT2;
const PI2 = Math.PI * 2;
export const TRAPEZOID_FLARE = 1.75; // Exact WASM Func 200 op 2833 (7/4)
const f32 = Math.fround;
const STAR_INNER_RATIO = f32(0.4); // f200: an f32 radius multiplier on even vertices

/**
 * Pre-computed unit polygon vertex tables (Float32Array of interleaved x, y)
 * matching WASM Func 200 ops 3425..3970:
 * The effective vertex count includes the doubled points of a star.
 */
const polygonTable = new Map<number, Float32Array>();
function getPolygonVertices(count: number): Float32Array {
    let verts = polygonTable.get(count);
    if (verts) return verts;
    verts = new Float32Array(count * 2);
    const step = f32(PI2 / count), offset = count === 4 ? f32(Math.PI * .25) : 0;
    for (let i = 0; i < count; i++) {
        const a = f32(offset + f32(i * step));
        verts[i * 2] = Math.cos(a);
        verts[i * 2 + 1] = Math.sin(a);
    }
    polygonTable.set(count, verts);
    return verts;
}

// Pre-warm common polygon counts
for (let s = 3; s <= 16; s++) {
    getPolygonVertices(s);
}

export interface CanvasStyleState {
    fill: string;
    stroke: string;
    lineWidth: number;
    alpha: number;
}

/**
 * Draws a single diep.io entity shape in its local coordinate space (already transformed & rotated).
 * Optionally tracks style state to avoid redundant WebIDL CSS color string parsing in hot loops.
 */
export function drawEntityShape(
    ctx: CanvasRenderingContext2D,
    sides: number,
    size: number,
    width: number,
    isTrapezoid: boolean,
    isStar: boolean,
    fillStyle: string,
    strokeStyle: string,
    borderWidth: number,
    styleState?: CanvasStyleState
): void {
    if (sides <= 0 || size <= 0) return;

    const hasStroke = borderWidth > 0; // f200 does not discard positive subpixel borders.
    if (styleState) {
        if (styleState.fill !== fillStyle) {
            ctx.fillStyle = fillStyle;
            styleState.fill = fillStyle;
        }
        if (hasStroke) {
            if (styleState.stroke !== strokeStyle) {
                ctx.strokeStyle = strokeStyle;
                styleState.stroke = strokeStyle;
            }
            if (styleState.lineWidth !== borderWidth) {
                ctx.lineWidth = borderWidth;
                styleState.lineWidth = borderWidth;
            }
        }
    } else {
        ctx.fillStyle = fillStyle;
        if (hasStroke) {
            ctx.strokeStyle = strokeStyle;
            ctx.lineWidth = borderWidth;
        }
    }

    if (sides === 1) {
        // f200 paints the outline and fill as two concentric discs, without a stroked path.
        if (hasStroke) {
            const halfBw = borderWidth * 0.5;
            if (styleState) {
                if (styleState.fill !== strokeStyle) {
                    ctx.fillStyle = strokeStyle;
                    styleState.fill = strokeStyle;
                }
            } else {
                ctx.fillStyle = strokeStyle;
            }
            ctx.beginPath();
            ctx.arc(0, 0, size + halfBw, 0, PI2);
            ctx.fill();

            const innerR = size - halfBw;
            if (innerR > 0) {
                if (styleState) {
                    if (styleState.fill !== fillStyle) {
                        ctx.fillStyle = fillStyle;
                        styleState.fill = fillStyle;
                    }
                } else {
                    ctx.fillStyle = fillStyle;
                }
                ctx.beginPath();
                ctx.arc(0, 0, innerR, 0, PI2);
                ctx.fill();
            }
        } else {
            ctx.beginPath();
            ctx.arc(0, 0, size, 0, PI2);
            ctx.fill();
        }
        return;
    }

    if (sides === 2) {
        const hx = size * 0.5;
        const hy = width * 0.5;
        if (!isTrapezoid) {
            ctx.beginPath();
            ctx.rect(-hx, -hy, size, width);
            ctx.fill();
            if (hasStroke) ctx.stroke();
        } else {
            const hyWide = hy * TRAPEZOID_FLARE;
            ctx.beginPath();
            ctx.moveTo(-hx, -hy);
            ctx.lineTo(hx, -hyWide);
            ctx.lineTo(hx, hyWide);
            ctx.lineTo(-hx, hy);
            ctx.closePath();
            ctx.fill();
            if (hasStroke) ctx.stroke();
        }
        return;
    }

    // Polygon or star: diep.io circumradius = size * SQRT2
    const r = f32(size * SQRT2), inner = isStar ? f32(r * STAR_INNER_RATIO) : r;
    const verts = getPolygonVertices(isStar ? sides * 2 : sides);
    ctx.beginPath();
    ctx.moveTo(f32(verts[0] * inner), f32(verts[1] * inner));
    for (let i = 2; i < verts.length; i += 2) {
        const radius = (i & 2) !== 0 ? r : inner;
        ctx.lineTo(f32(verts[i] * radius), f32(verts[i + 1] * radius));
    }
    ctx.closePath();
    ctx.fill();
    if (hasStroke) ctx.stroke();
}

interface PreviewPart {
    x: number;
    y: number;
    angle: number;
    sides: number;
    size: number;
    width: number;
    isTrapezoid: boolean;
    isStar: boolean;
    color: number;
    above: boolean;
}

function appendAddonPreviewParts(
    addon: string | null | undefined,
    bodySize: number,
    parts: PreviewPart[],
    turretLength?: number
): void {
    if (!addon) return;
    const addGuard = (sides: number, scaleRatio: number, angle = 0) => {
        parts.push({
            x: 0,
            y: 0,
            angle,
            sides,
            size: bodySize * scaleRatio * Math.SQRT1_2,
            width: 0,
            isTrapezoid: false,
            isStar: false,
            color: ColorId.Border,
            above: false,
        });
    };
    const addAutoTurret = (x: number, y: number, angle: number, above: boolean, baseSize = 25, bSize = 55, bWidth = 42 * 0.7) => {
        const bx = x + Math.cos(angle) * (bSize * 0.5);
        const by = y + Math.sin(angle) * (bSize * 0.5);
        parts.push({
            x: bx,
            y: by,
            angle,
            sides: 2,
            size: bSize,
            width: bWidth,
            isTrapezoid: false,
            isStar: false,
            color: ColorId.Barrel,
            above,
        });
        parts.push({
            x,
            y,
            angle,
            sides: 1,
            size: baseSize,
            width: 0,
            isTrapezoid: false,
            isStar: false,
            color: ColorId.Barrel,
            above,
        });
    };

    switch (addon) {
        case "star":
            for (let i = 0; i < 3; i++) addGuard(5, 1.37, i * Math.PI * 2 / 15);
            break;
        case "smasher":
            addGuard(6, 1.15, 1); // preview initialization steps the guard, independent of icon spin
            break;
        case "megasmasher":
            addGuard(6, 1.45, 0);
            break;
        case "landmine":
            addGuard(6, 1.15, 0);
            addGuard(6, 1.15, Math.PI / 6);
            break;
        case "spike":
            addGuard(3, 1.3, 0);
            addGuard(3, 1.3, Math.PI / 3);
            addGuard(3, 1.3, Math.PI / 6);
            addGuard(3, 1.3, Math.PI / 2);
            break;
        case "weirdspike":
            addGuard(3, 1.5, 0);
            addGuard(3, 1.5, Math.PI / 3);
            break;
        case "spiesk":
            addGuard(4, 1.3, 0);
            addGuard(4, 1.3, Math.PI / 6);
            addGuard(4, 1.3, (2 * Math.PI) / 6);
            break;
        case "cell":
            for (const step of [0, 1, 2, 3, 4, 6]) {
                addGuard(6, 1.15, (step * Math.PI) / 12);
            }
            break;
        case "dombase":
            addGuard(6, 1.24, 0);
            break;
        case "autoturret":
            addAutoTurret(0, 0, 0, true);
            break;
        case "autosmasher":
            addGuard(6, 1.15, 0);
            addAutoTurret(0, 0, 0, true);
            break;
        case "autotwinsmasher": {
            addGuard(6, 1.15, 0);
            for (const offset of [-12, 12]) {
                parts.push({
                    x: 22.5,
                    y: offset,
                    angle: 0,
                    sides: 2,
                    size: 45,
                    width: 21,
                    isTrapezoid: false,
                    isStar: false,
                    color: ColorId.Barrel,
                    above: true,
                });
            }
            parts.push({
                x: 0,
                y: 0,
                angle: 0,
                sides: 1,
                size: 25,
                width: 0,
                isTrapezoid: false,
                isStar: false,
                color: ColorId.Barrel,
                above: true,
            });
            break;
        }
        case "auto2":
        case "auto3":
        case "auto5":
        case "auto7": {
            const count = addon === "auto2" ? 2 : addon === "auto3" ? 3 : addon === "auto5" ? 5 : 7;
            for (let i = 0; i < count; i++) {
                const a = (i * PI2) / count;
                addAutoTurret(Math.cos(a) * bodySize * 0.8, Math.sin(a) * bodySize * 0.8, a, false, 25, turretLength);
            }
            break;
        }
        case "pronounced":
            parts.push({
                x: 40,
                y: 0,
                angle: Math.PI,
                sides: 2,
                size: 50,
                width: 42,
                isTrapezoid: true,
                isStar: false,
                color: ColorId.Barrel,
                above: false,
            });
            break;
        case "dompronounced":
            parts.push({
                x: 50,
                y: 0,
                angle: Math.PI,
                sides: 2,
                size: 22,
                width: 35,
                isTrapezoid: true,
                isStar: false,
                color: ColorId.Barrel,
                above: false,
            });
            break;
        case "gliderLauncher":
        case "launcher": {
            const sz = 65.5 * SQRT2;
            parts.push({
                x: sz * 0.5,
                y: 0,
                angle: 0,
                sides: 2,
                size: sz,
                width: 33.6,
                isTrapezoid: addon === "launcher",
                isStar: false,
                color: ColorId.Barrel,
                above: false,
            });
            break;
        }
    }
}

function previewParts(tank: TankDef, bodyColorId: number): PreviewPart[] {
    const sides = tank.sides || 1;
    const bodySize =
        tank.baseSizeOverride ??
        (sides === 4 ? SQRT2 * 32.5 : sides === 16 ? SQRT2 * 25 : 50);

    const parts: PreviewPart[] = [];
    appendAddonPreviewParts(tank.preAddon, bodySize, parts);

    for (const b of tank.barrels || []) {
        const dist = b.distance ?? 0;
        const bx = Math.cos(b.angle) * (b.size * 0.5 + dist) - Math.sin(b.angle) * b.offset;
        const by = Math.sin(b.angle) * (b.size * 0.5 + dist) + Math.cos(b.angle) * b.offset;
        const bAngle = b.angle + (b.trapezoidDirection || 0);
        const bColor = b.color ?? ColorId.Barrel;

        if (b.addon === "trapLauncher") {
            const tSize = b.width * (20 / 42);
            const tDist = (b.size + tSize) * 0.5;
            parts.push({
                x: bx + Math.cos(bAngle) * tDist,
                y: by + Math.sin(bAngle) * tDist,
                angle: bAngle,
                sides: 2,
                size: tSize,
                width: b.width,
                isTrapezoid: true,
                isStar: false,
                color: ColorId.Barrel,
                above: false,
            });
        }
        parts.push({
            x: bx, y: by, angle: bAngle, sides: 2, size: b.size, width: b.width,
            isTrapezoid: !!b.isTrapezoid, isStar: false, color: bColor, above: false,
        });
    }

    appendAddonPreviewParts(tank.postAddon, bodySize, parts, tank.autoTurret?.size);
    return [...parts.filter(p => !p.above), {
        x: 0, y: 0, angle: 0, sides, size: bodySize, width: sides === 2 ? bodySize * (tank.widthRatio ?? 1) : 0,
        isTrapezoid: !!tank.flags?.displayAsTrapezoid, isStar: !!tank.flags?.displayAsStar, color: bodyColorId, above: false,
    }, ...parts.filter(p => p.above)];
}

interface TankSprite {
    canvas: HTMLCanvasElement;
    midX: number;
    midY: number;
    scale: number;
}

function rasterPreview(tank: TankDef, palette: ColorPalette, color: number, scale: number): TankSprite {
    const parts = previewParts(tank, color);
    // f145/f230: use the union of the unrotated subtree, padded by ten world units.
    let left = 0, top = 0, right = 0, bottom = 0;
    for (const p of parts) {
        if (p.sides === 2) {
            const c = Math.cos(p.angle), s = Math.sin(p.angle), half = p.size / 2;
            const x0 = p.x - half * c, x1 = p.x + half * c, y0 = p.y - half * s, y1 = p.y + half * s;
            const back = p.width / 2, front = p.isTrapezoid ? back * TRAPEZOID_FLARE : back;
            left = Math.min(left, x0 - back * Math.abs(s), x1 - front * Math.abs(s));
            right = Math.max(right, x0 + back * Math.abs(s), x1 + front * Math.abs(s));
            top = Math.min(top, y0 - back * Math.abs(c), y1 - front * Math.abs(c));
            bottom = Math.max(bottom, y0 + back * Math.abs(c), y1 + front * Math.abs(c));
        } else {
            const r = p.size * (p.sides === 1 ? 1 : SQRT2);
            left = Math.min(left, p.x - r); right = Math.max(right, p.x + r);
            top = Math.min(top, p.y - r); bottom = Math.max(bottom, p.y + r);
        }
    }
    const pad = 10;
    const w = f32(f32(right - left) + pad * 2), h = f32(f32(bottom - top) + pad * 2);
    const rasterScale = Math.min(scale, 1024 / Math.max(w, h));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.trunc(w * rasterScale));
    canvas.height = Math.max(1, Math.trunc(h * rasterScale));
    const ctx = canvas.getContext("2d")!;
    const bw = 7.5; // the preview template uses its own stroke; the live tank's is typically 15
    ctx.lineCap = ctx.lineJoin = "round";
    for (const p of parts) {
        const x = f32((p.x - f32(left - pad)) * rasterScale), y = f32((p.y - f32(top - pad)) * rasterScale);
        const c = p.sides === 1 ? rasterScale : f32(Math.cos(p.angle) * rasterScale);
        const s = p.sides === 1 ? 0 : f32(Math.sin(p.angle) * rasterScale);
        ctx.setTransform(c, s, -s, c, x, y);
        const { fill, stroke } = palette.get(p.color);
        drawEntityShape(ctx, p.sides, p.size, p.width, p.isTrapezoid, p.isStar, fill, stroke, bw);
    }
    return { canvas, midX: f32((left + right) * .5 * rasterScale), midY: f32((top + bottom) * .5 * rasterScale), scale: rasterScale };
}

/** Cache the actual backing-pixel crop, without scaling or repainting it during rotation. */
export class TankSpriteCache {
    private sprites = new WeakMap<TankDef, Map<number, TankSprite>>();
    private lastPaletteVersion = -1;

    public draw(ctx: CanvasRenderingContext2D, tank: TankDef, palette: ColorPalette, cx: number, cy: number,
        scale: number, dpr: number, angle: number, centerCrop: boolean): void {
        if (palette.version !== this.lastPaletteVersion) {
            this.clear();
            this.lastPaletteVersion = palette.version;
        }
        let sizes = this.sprites.get(tank);
        if (!sizes) this.sprites.set(tank, sizes = new Map());
        let sprite = sizes.get(scale);
        if (!sprite) sizes.set(scale, sprite = rasterPreview(tank, palette, ColorId.Tank, scale));
        const { canvas } = sprite;
        const unit = scale / (sprite.scale * dpr);
        const x = ((centerCrop ? 0 : sprite.midX) - Math.floor(canvas.width / 2)) * unit;
        const y = ((centerCrop ? 0 : sprite.midY) - Math.floor(canvas.height / 2)) * unit;
        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(angle);
        ctx.drawImage(canvas, x, y, canvas.width * unit, canvas.height * unit);
        ctx.restore();
    }

    public clear(): void {
        this.sprites = new WeakMap();
    }
}
