import { PhysicsFlags } from "../protocol/constants";
import { ClientEntity } from "../protocol/state";
import { CanvasStyleState, TRAPEZOID_FLARE } from "./geometry";

export interface EntityDrawTarget {
    ctx: CanvasRenderingContext2D;
    readonly style: CanvasStyleState;
    scale: number;
    originX: number;
    originY: number;
}

interface EntityLayer extends EntityDrawTarget {
    left: number;
    top: number;
    width: number;
    height: number;
}

export function invalidateStyle(style: CanvasStyleState): void {
    style.fill = style.stroke = "";
    style.lineWidth = style.alpha = -1;
}

/** f145 world-space subtree bounds, shared by composition and the nameplate fade. */
export class EntityBounds {
    public left = 0;
    public top = 0;
    public right = 0;
    public bottom = 0;

    public measure(entity: ClientEntity): this {
        this.left = this.right = entity.worldX;
        this.top = this.bottom = entity.worldY;
        this.include(entity);
        return this;
    }

    private include(entity: ClientEntity): void {
        if (entity.sides === 2) {
            const halfLength = entity.renderSize * 0.5;
            const backWidth = entity.renderWidth * 0.5;
            const frontWidth = (entity.physFlags & PhysicsFlags.isTrapezoid) !== 0 ? backWidth * TRAPEZOID_FLARE : backWidth;
            const cos = Math.cos(entity.worldAngle), sin = Math.sin(entity.worldAngle);
            const frontX = entity.worldX + halfLength * cos, backX = entity.worldX - halfLength * cos;
            const frontY = entity.worldY + halfLength * sin, backY = entity.worldY - halfLength * sin;
            const sx = Math.abs(sin), sy = Math.abs(cos);
            this.left = Math.min(this.left, backX - backWidth * sx, frontX - frontWidth * sx);
            this.top = Math.min(this.top, backY - backWidth * sy, frontY - frontWidth * sy);
            this.right = Math.max(this.right, backX + backWidth * sx, frontX + frontWidth * sx);
            this.bottom = Math.max(this.bottom, backY + backWidth * sy, frontY + frontWidth * sy);
        } else if (entity.sides > 0) {
            const radius = entity.renderSize * (entity.sides === 1 ? 1 : Math.SQRT2);
            this.left = Math.min(this.left, entity.worldX - radius);
            this.top = Math.min(this.top, entity.worldY - radius);
            this.right = Math.max(this.right, entity.worldX + radius);
            this.bottom = Math.max(this.bottom, entity.worldY + radius);
        }

        const below = entity.childrenBelow, above = entity.childrenAbove;
        for (let i = 0; i < below.length; i++) this.include(below[i]);
        for (let i = 0; i < above.length; i++) this.include(above[i]);
    }
}

const MAX_LAYER_SIDE = 1024;
const CAPACITY_STEP = 32;

/** Scratch surfaces per active nesting level; completed siblings reuse the same backing store. */
export class EntitySurfaces {
    private readonly layers: EntityLayer[] = [];
    private readonly bounds = new EntityBounds();

    public begin(entity: ClientEntity, depth: number): EntityLayer | undefined {
        const bounds = this.bounds.measure(entity);

        // f200: expand the f145 subtree bounds by the body's stroke width on each side.
        const pad = Math.max(0, entity.renderBorderWidth);
        const left = bounds.left - pad, top = bounds.top - pad;
        const w = bounds.right - left + pad, h = bounds.bottom - top + pad;
        if (!Number.isFinite(w + h)) return;

        // WASM rasters in world units. Keep the group semantics for oversized entities,
        // but lower its raster resolution rather than allocating an unbounded canvas.
        const scale = Math.min(1, MAX_LAYER_SIDE / Math.max(1, w, h));
        const width = Math.max(1, Math.trunc(w * scale));
        const height = Math.max(1, Math.trunc(h * scale));
        const capW = Math.ceil(width / CAPACITY_STEP) * CAPACITY_STEP;
        const capH = Math.ceil(height / CAPACITY_STEP) * CAPACITY_STEP;

        let layer = this.layers[depth];
        if (!layer) {
            const canvas = document.createElement("canvas");
            canvas.width = capW;
            canvas.height = capH;
            const ctx = canvas.getContext("2d");
            if (!ctx) return;
            layer = this.layers[depth] = {
                ctx, style: { fill: "", stroke: "", lineWidth: -1, alpha: -1 },
                scale, originX: 0, originY: 0, left, top, width, height,
            };
        } else {
            const { ctx } = layer;
            const { canvas } = ctx;
            if (capW > canvas.width || capH > canvas.height) {
                if (capW > canvas.width) canvas.width = capW;
                if (capH > canvas.height) canvas.height = capH;
            } else {
                ctx.setTransform(1, 0, 0, 1, 0, 0);
                // A one-pixel transparent gutter also guards filtered blits from a reused layer.
                ctx.clearRect(0, 0, width + 1, height + 1);
            }
            invalidateStyle(layer.style);
        }

        layer.ctx.lineJoin = layer.ctx.lineCap = "round";
        layer.left = left;
        layer.top = top;
        layer.width = width;
        layer.height = height;
        layer.scale = scale;
        layer.originX = -left * scale;
        layer.originY = -top * scale;
        return layer;
    }
}
