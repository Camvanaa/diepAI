import type { TankDef } from "../../protocol/constants";
import type { ColorPalette } from "../../render/colors";
import type { TankSpriteCache } from "../../render/geometry";

/** A small canvas that shows one tank preview, drawn with the same sprites as the reference HUD. */
export class TankCanvas {
    public readonly el = document.createElement("canvas");
    private readonly ctx = this.el.getContext("2d")!;
    private key = "";

    public constructor(private readonly sprites: TankSpriteCache) {
        this.el.setAttribute("aria-hidden", "true");
    }

    /** `zoom` is the preview scale per CSS pixel; `cy` is the vertical anchor in [0, 1]. */
    public draw(tank: TankDef | null, palette: ColorPalette, size: number, dpr: number, zoom: number,
        angle: number, cy = .5, centerCrop = true, w = size): void {
        const key = `${tank?.id ?? -1}|${palette.version}|${size}|${w}|${dpr}|${zoom}|${angle}|${cy}`;
        if (key === this.key) return;
        this.key = key;
        const bw = Math.max(1, Math.round(w * dpr)), bh = Math.max(1, Math.round(size * dpr));
        if (this.el.width !== bw) this.el.width = bw;
        if (this.el.height !== bh) this.el.height = bh;
        const ctx = this.ctx;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, bw, bh);
        if (!tank) return;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        this.sprites.draw(ctx, tank, palette, w / 2, size * cy, zoom * dpr, dpr, angle, centerCrop);
    }
}
