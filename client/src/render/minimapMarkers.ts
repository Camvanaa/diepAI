import { PhysicsFlags, StyleFlags } from "../protocol/constants";
import { ClientEntity } from "../protocol/state";
import { ColorPalette } from "./colors";
import { drawEntityShape } from "./geometry";

const f32 = Math.fround;
const STRIDE = 9;

/** f973's transparent map atlas. Only the background and player arrow need a live draw. */
export class MinimapMarkers {
    private ctx?: CanvasRenderingContext2D;
    private readonly previous: number[] = [];
    private left = 0;
    private top = 0;
    private right = 0;
    private bottom = 0;
    private size = 0;
    private paletteVersion = 0;

    public getAtlas(arena: ClientEntity, entities: readonly ClientEntity[], backingSize: number, palette: ColorPalette): HTMLCanvasElement | undefined {
        if (!entities.length) return;
        if (!this.ctx) {
            this.ctx = document.createElement("canvas").getContext("2d") ?? undefined;
            if (!this.ctx) return;
        }
        const ctx = this.ctx, { canvas } = ctx;
        if (this.isCurrent(arena, entities, backingSize, palette.version)) return canvas;

        const side = Math.max(1, Math.trunc(backingSize));
        if (canvas.width === side && canvas.height === side) {
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.clearRect(0, 0, side, side);
        } else {
            canvas.width = canvas.height = side;
        }
        this.size = backingSize;
        this.paletteVersion = palette.version;
        this.left = arena.leftX;
        this.top = arena.topY;
        this.right = arena.rightX;
        this.bottom = arena.bottomY;
        const sx = f32(backingSize * f32(1 / Math.max(1, f32(arena.rightX - arena.leftX))));
        const sy = f32(backingSize * f32(1 / Math.max(1, f32(arena.bottomY - arena.topY))));
        const ox = f32(-arena.leftX * sx), oy = f32(-arena.topY * sy);

        const p = this.previous;
        p.length = entities.length * STRIDE;
        ctx.globalAlpha = 1;
        for (let i = 0; i < entities.length; i++) {
            const e = entities[i], at = i * STRIDE;
            const flags = e.styleFlags & (StyleFlags.isVisible | StyleFlags.isStar);
            const trapezoid = e.physFlags & PhysicsFlags.isTrapezoid;
            p[at] = e.color; p[at + 1] = e.sides; p[at + 2] = flags; p[at + 3] = trapezoid;
            p[at + 4] = e.worldX; p[at + 5] = e.worldY; p[at + 6] = e.worldAngle;
            p[at + 7] = e.renderSize; p[at + 8] = e.renderWidth;
            if (!(flags & StyleFlags.isVisible) || e.sides <= 0 || e.renderSize <= 0) continue;
            const cos = e.sides === 1 ? 1 : f32(Math.cos(e.worldAngle));
            const sin = e.sides === 1 ? 0 : f32(Math.sin(e.worldAngle));
            const a = f32(cos * sx), b = f32(sin * sy), c = f32(-sin * sx), d = f32(cos * sy);
            const x = f32(f32(e.worldX * sx) + ox), y = f32(f32(e.worldY * sy) + oy);
            const fill = e.color === 26 && e.sides === 2 ? "#34393e" : palette.get(e.color).fill;
            // The atlas draws the full geometry, in map space, with no entity alpha or outline.
            if (e.sides === 2 && !trapezoid) {
                // f973/f200 pass a unit rect with a float32 matrix, including the half-extents.
                const w = e.renderSize, h = e.renderWidth;
                const dx = f32(f32(-w * .5 * a) + f32(-h * .5 * c));
                const dy = f32(f32(-w * .5 * b) + f32(-h * .5 * d));
                ctx.setTransform(f32(a * w), f32(b * w), f32(c * h), f32(d * h), f32(x + dx), f32(y + dy));
                ctx.fillStyle = fill;
                ctx.beginPath();
                ctx.rect(0, 0, 1, 1);
                ctx.fill();
            } else {
                ctx.setTransform(a, b, c, d, x, y);
                const camp = e.sides === 5 && (e.color === 24 || e.color === 25);
                const radius = camp ? Math.max(e.renderSize * 1.65, 3 / sx) : e.renderSize;
                drawEntityShape(ctx, e.sides, radius, e.renderWidth, !!trapezoid, !!(flags & StyleFlags.isStar), fill, fill, 0);
            }
        }
        return canvas;
    }

    private isCurrent(arena: ClientEntity, entities: readonly ClientEntity[], backingSize: number, version: number): boolean {
        const p = this.previous;
        if (this.size !== backingSize || this.paletteVersion !== version || this.left !== arena.leftX ||
            this.top !== arena.topY || this.right !== arena.rightX || this.bottom !== arena.bottomY ||
            p.length !== entities.length * STRIDE) return false;
        for (let i = 0; i < entities.length; i++) {
            const e = entities[i], at = i * STRIDE;
            if (p[at] !== e.color || p[at + 1] !== e.sides || p[at + 2] !== (e.styleFlags & (StyleFlags.isVisible | StyleFlags.isStar)) ||
                p[at + 3] !== (e.physFlags & PhysicsFlags.isTrapezoid) || p[at + 4] !== e.worldX || p[at + 5] !== e.worldY ||
                p[at + 6] !== e.worldAngle || p[at + 7] !== e.renderSize || p[at + 8] !== e.renderWidth) return false;
        }
        return true;
    }
}
