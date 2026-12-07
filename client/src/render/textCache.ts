interface CachedText {
    canvas: HTMLCanvasElement;
    ctx: CanvasRenderingContext2D;
    width: number;
    height: number;
    baselineY: number;
    lastUsed: number;
}

/**
 * Zero-churn LRU offscreen bitmap cache for static outlined Canvas 2D text
 * (player names, leaderboard names, stat labels, upgrade titles), plus a direct
 * zero-allocation path for rapidly changing numbers (FPS, live score, raw HP).
 */
export class TextCache {
    private cache = new Map<string, CachedText>();
    private canvasPool: CachedText[] = [];
    private worldScratch?: CachedText;
    private worldScratchKey = "";
    private hudScratch?: CachedText;
    private hudScratchKey = "";
    private maxEntries: number;
    private frame = 0;
    public misses = 0;

    public constructor(maxEntries = 384) {
        this.maxEntries = maxEntries;
    }

    public beginFrame(): void {
        this.frame++;
        if (this.cache.size > this.maxEntries) {
            this.evict();
        }
    }

    public clear(): void {
        for (const item of this.cache.values()) {
            if (this.canvasPool.length < 128) this.canvasPool.push(item);
        }
        this.cache.clear();
        this.worldScratchKey = "";
        this.hudScratchKey = "";
    }

    /**
     * Direct outlined text without caching — use for values that change every frame
     * (FPS/perf HUD, ticking score, live HP values) so we never churn offscreen canvases.
     */
    public drawOutlinedDirect(
        ctx: CanvasRenderingContext2D,
        text: string,
        x: number,
        y: number,
        fontSize: number,
        fillStyle = "#ffffff",
        strokeStyle = "#333333",
        strokeRatio = 0.22,
        align: "center" | "left" | "right" = "center",
        fontFamily = "Ubuntu, sans-serif"
    ): void {
        if (!text) return;
        ctx.font = `700 ${fontSize}px ${fontFamily}`;
        ctx.textAlign = align;
        ctx.textBaseline = "middle";
        ctx.lineJoin = "round";
        ctx.lineCap = "round";
        ctx.lineWidth = Math.max(1.5, fontSize * strokeRatio);
        ctx.strokeStyle = strokeStyle;
        ctx.fillStyle = fillStyle;
        ctx.strokeText(text, x, y);
        ctx.fillText(text, x, y);
    }

    /**
     * Cached outlined text blit for static/semi-static labels.
     * Quantizes fontSize to 2px buckets so smooth FOV transitions don't thrash the cache.
     */
    public drawOutlined(
        ctx: CanvasRenderingContext2D,
        text: string,
        x: number,
        y: number,
        fontSize: number,
        fillStyle = "#ffffff",
        strokeStyle = "#333333",
        strokeRatio = 0.22,
        align: "center" | "left" | "right" = "center",
        fontFamily = "Ubuntu, sans-serif",
        subpixel = false
    ): number {
        if (!text) return 0;
        const bucketSz = Math.max(10, Math.round(fontSize / 2) * 2);
        const key = `${bucketSz}|${fillStyle}|${strokeStyle}|${strokeRatio}|${fontFamily}|${text}`;
        let item = this.cache.get(key);
        if (!item) {
            item = this.rasterize(text, bucketSz, fillStyle, strokeStyle, strokeRatio, fontFamily);
            this.cache.set(key, item);
            this.misses++;
        }
        item.lastUsed = this.frame;

        const scale = fontSize / bucketSz;
        const drawW = item.width * scale;
        const drawH = item.height * scale;
        let drawX = x;
        if (align === "center") drawX = x - drawW * 0.5;
        else if (align === "right") drawX = x - drawW;
        const drawY = y - item.baselineY * scale;

        if (!subpixel && Math.abs(scale - 1) < 0.01) {
            ctx.drawImage(item.canvas, Math.round(drawX), Math.round(drawY));
        } else {
            ctx.drawImage(item.canvas, drawX, drawY, drawW, drawH);
        }
        return drawW;
    }

    /** f24 bitmap; tween intermediates share one scratch surface instead of entering the LRU. */
    public getWorldText(text: string, size: number, rasterScale: number, fill: string, stroke: string,
        transient: boolean): Readonly<Pick<CachedText, "canvas" | "width" | "height">> {
        const key = `world|${size}|${rasterScale}|${fill}|${stroke}|${text}`;
        let item = this.cache.get(key);
        if (!item && transient && key === this.worldScratchKey) item = this.worldScratch;
        if (!item) {
            item = (transient && this.worldScratch) || this.takeCanvas();
            const { ctx: c, canvas } = item;
            // WASM measures first at nominal size, then rasters at the viewport's text scale.
            c.font = `${size}px Ubuntu`;
            const pad = Math.trunc(size * 0.4);
            const width = Math.max(1, Math.trunc((c.measureText(text).width + 2 * pad) * rasterScale));
            const height = Math.max(1, Math.trunc(Math.fround(size * 1.4 * rasterScale)));
            if (canvas.width === width && canvas.height === height) {
                c.clearRect(0, 0, width, height);
            } else {
                if (canvas.width !== width) canvas.width = width;
                if (canvas.height !== height) canvas.height = height;
            }
            const fontSize = size * rasterScale;
            c.font = `${fontSize}px Ubuntu`;
            c.textAlign = "start";
            c.textBaseline = "middle";
            c.lineJoin = "round";
            c.lineWidth = fontSize * 0.2;
            c.strokeStyle = stroke;
            c.fillStyle = fill;
            item.baselineY = Math.trunc(canvas.height / 2);
            const x = Math.trunc(pad * rasterScale);
            c.strokeText(text, x, item.baselineY);
            c.fillText(text, x, item.baselineY);
            item.width = canvas.width;
            item.height = canvas.height;
            if (transient) {
                this.worldScratch = item;
                this.worldScratchKey = key;
            } else {
                this.cache.set(key, item);
                this.misses++;
            }
        }
        item.lastUsed = this.frame;
        return item;
    }

    /** Reference HUD text bitmap. Rasterize at backing resolution and blit at integer pixels. */
    public drawHudText(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, size: number, dpr: number,
        align: "center" | "right" | "left" = "center", snap = true): void {
        if (!text) return;
        const item = this.getHudText(text, Math.fround(size * dpr));
        const dx = x * dpr - (align === "right" ? item.width : align === "left" ? 0 : item.width / 2);
        const dy = y * dpr - item.height / 2;
        const left = snap ? (align === "right" ? Math.floor(dx) : Math.round(dx)) : dx;
        ctx.drawImage(item.canvas, left / dpr, (snap ? Math.round(dy) : dy) / dpr, item.width / dpr, item.height / dpr);
    }

    /** Font size is in backing pixels. Consume transient bitmaps before asking for another one. */
    public getHudText(text: string, fontSize: number, transient = false): Readonly<Pick<CachedText, "canvas" | "width" | "height">> {
        const key = `hud|${fontSize}|${text}`;
        let item = this.cache.get(key);
        if (!item && transient && this.hudScratchKey === key) item = this.hudScratch;
        if (!item) {
            item = (transient && this.hudScratch) || this.takeCanvas();
            const { ctx: c, canvas } = item;
            const font = `${fontSize}px Ubuntu`;
            const pad = Math.floor(fontSize * 0.4);
            const baseline = Math.floor(fontSize * 0.7);
            c.font = font;
            const w = Math.max(1, Math.floor(c.measureText(text).width + 2 * pad));
            const h = Math.max(1, Math.floor(fontSize * 1.4));
            if (canvas.width === w && canvas.height === h) c.clearRect(0, 0, w, h);
            else {
                if (canvas.width !== w) canvas.width = w;
                if (canvas.height !== h) canvas.height = h;
            }
            c.font = font;
            c.textAlign = "start";
            c.textBaseline = "middle";
            c.lineJoin = "round";
            c.lineWidth = fontSize * 0.2;
            c.strokeStyle = "#000000";
            c.fillStyle = "#ffffff";
            c.strokeText(text, pad, baseline);
            c.fillText(text, pad, baseline);
            item.width = canvas.width;
            item.height = canvas.height;
            item.baselineY = baseline;
            if (transient) {
                this.hudScratch = item;
                this.hudScratchKey = key;
            } else {
                this.cache.set(key, item);
                this.misses++;
            }
        }
        item.lastUsed = this.frame;
        return item;
    }

    /** The changing score uses identical backing-pixel placement without churning the bitmap cache. */
    public drawHudCounter(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, size: number, dpr: number): void {
        const fontSize = Math.fround(size * dpr);
        const { e, f } = ctx.getTransform();
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, e, f);
        ctx.font = `${fontSize}px Ubuntu`;
        const pad = Math.floor(fontSize * 0.4);
        const w = Math.floor(ctx.measureText(text).width + 2 * pad);
        const h = Math.floor(fontSize * 1.4);
        const px = Math.round(x * dpr - w / 2) + pad;
        const py = Math.round(y * dpr - h / 2) + Math.floor(fontSize * 0.7);
        ctx.textBaseline = "middle";
        ctx.textAlign = "start";
        ctx.lineJoin = "round";
        ctx.lineWidth = fontSize * 0.2;
        ctx.strokeStyle = "#000000";
        ctx.fillStyle = "#ffffff";
        ctx.strokeText(text, px, py);
        ctx.fillText(text, px, py);
        ctx.restore();
    }

    private takeCanvas(): CachedText {
        const item = this.canvasPool.pop();
        if (item) return item;
        const canvas = document.createElement("canvas");
        return { canvas, ctx: canvas.getContext("2d")!, width: 1, height: 1, baselineY: 0.5, lastUsed: this.frame };
    }

    private rasterize(
        text: string,
        fontSize: number,
        fillStyle: string,
        strokeStyle: string,
        strokeRatio: number,
        fontFamily: string
    ): CachedText {
        const item = this.takeCanvas();
        const { canvas, ctx: c } = item;
        const font = `700 ${fontSize}px ${fontFamily}`;
        c.font = font;
        const metrics = c.measureText(text);
        const lineWidth = Math.max(1.5, fontSize * strokeRatio);
        const pad = Math.ceil(lineWidth + 3);
        const w = Math.max(1, Math.ceil(metrics.width + pad * 2));
        const h = Math.max(1, Math.ceil(fontSize * 1.45 + pad * 2));
        if (canvas.width !== w || canvas.height !== h) {
            canvas.width = w;
            canvas.height = h;
        } else {
            c.clearRect(0, 0, w, h);
        }

        c.font = font;
        c.textAlign = "left";
        c.textBaseline = "middle";
        c.lineJoin = "round";
        c.lineCap = "round";
        c.lineWidth = lineWidth;
        c.strokeStyle = strokeStyle;
        c.fillStyle = fillStyle;
        const cy = h * 0.5;
        c.strokeText(text, pad, cy);
        c.fillText(text, pad, cy);

        item.width = w;
        item.height = h;
        item.baselineY = cy;
        item.lastUsed = this.frame;
        return item;
    }

    private evict(): void {
        const cutoff = this.frame - 180;
        for (const [k, v] of this.cache) {
            if (v.lastUsed < cutoff) {
                this.cache.delete(k);
                if (this.canvasPool.length < 128) this.canvasPool.push(v);
            }
        }
        if (this.cache.size > this.maxEntries) {
            const over = this.cache.size - Math.floor(this.maxEntries * 0.75);
            let removed = 0;
            for (const [k, v] of this.cache) {
                this.cache.delete(k);
                if (this.canvasPool.length < 128) this.canvasPool.push(v);
                if (++removed >= over) break;
            }
        }
    }
}
