/** Uncapped 1920×1080 UI coordinates in CSS units (f973 does the math in backing space). */
export function hudUnit(canvas: HTMLCanvasElement, dpr: number): number {
    return Math.fround(Math.max(canvas.width / 1920, canvas.height / 1080)) / dpr;
}

/** The f973 beveled faces rasterize once at backing resolution, separately from rotating tank previews. */
export class HudTiles {
    private unit = 0;
    private readonly tiles = new Map<string, HTMLCanvasElement>();

    public draw(ctx: CanvasRenderingContext2D, x: number, y: number, unit: number, dpr: number,
        width: number, height: number, weight: number, fill: string, border: string, pressed: boolean): void {
        const u = unit * dpr;
        if (u !== this.unit) {
            this.unit = u;
            this.tiles.clear();
        }
        const key = `${width}|${height}|${weight}|${fill}|${border}|${+pressed}`;
        let tile = this.tiles.get(key);
        const w = Math.fround(width * u), h = Math.fround(height * u);
        const line = Math.fround(weight * u);
        const pad = Math.ceil(line / 2) + 1;
        if (!tile) {
            tile = document.createElement("canvas");
            tile.width = Math.max(1, Math.ceil(w) + 2 * pad);
            tile.height = Math.max(1, Math.ceil(h) + 2 * pad);
            const c = tile.getContext("2d")!;
            c.lineJoin = "round";
            c.lineWidth = line;
            c.strokeStyle = border;
            c.strokeRect(pad, pad, w, h);
            c.fillStyle = fill;
            c.fillRect(pad, pad, w, h);
            if (pressed) {
                c.fillStyle = "rgba(0,0,0,0.2)";
                c.fillRect(pad, pad, w, h);
            }
            const split = Math.fround(h * (7 / 12));
            c.fillStyle = "rgba(0,0,0,0.2)";
            c.fillRect(pad, pad + (pressed ? 0 : split), w, pressed ? split : h - split);
            this.tiles.set(key, tile);
        }
        ctx.drawImage(tile, (Math.round(x * dpr - w / 2) - pad) / dpr,
            (Math.round(y * dpr - h / 2) - pad) / dpr, tile.width / dpr, tile.height / dpr);
    }
}
