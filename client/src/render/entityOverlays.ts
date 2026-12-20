import { ArenaFlags, ColorId, ComponentBit, HealthFlags, NameFlags } from "../protocol/constants";
import { ClientEntity, WorldState } from "../protocol/state";
import { ColorPalette } from "./colors";
import { EntityBounds, EntityDrawTarget } from "./entitySurfaces";
import { TextCache } from "./textCache";

interface OverlayConfig {
    showNames: boolean;
    showHealthBars: boolean;
    rawHealthValues: boolean;
}

const f32 = Math.fround;
const POISON_HEALTH = "#ffe869";
const ENERGY_COLOR = "#ff4747", SHIELD_COLOR = "#83dfff";
const GAUGE = HealthFlags.spikeEnergy | HealthFlags.megaShield;

const enum TextFlags {
    Transient = 1 << 0,
    SnapAnchor = 1 << 1,
}

function oneDecimal(value: number): string {
    // printf rounds halfway to even. At one decimal place only .25 and .75
    // are exact binary halfway cases; toFixed already rounds .75 up to .8.
    if (Math.abs(value % 1) === .25) value -= Math.sign(value) * .05;
    return value.toFixed(1);
}

function formatScore(score: number): string {
    if (score >= 1_000_000) return `${oneDecimal(score / 1_000_000)}m`;
    if (score >= 1_000) return `${oneDecimal(score / 1_000)}k`;
    const whole = Math.floor(score);
    return score - whole === .5 && whole % 2 === 0 ? String(whole) : score.toFixed(0);
}

function segment(ctx: CanvasRenderingContext2D, color: string | CanvasGradient, width: number, x0: number, x1: number, y: number): void {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.beginPath();
    ctx.moveTo(x0, y);
    ctx.lineTo(x1, y);
    ctx.stroke();
}

function remainingPoison(entity: ClientEntity): number {
    for (const child of entity.childrenBelow) {
        if (child.color === ColorId.PoisonGlow && child.pushFactor < 0 && Number.isFinite(child.pushFactor)) return -child.pushFactor;
    }
    return 0;
}

/** f804 and f807 are separate world passes, not children of an entity's composited body. */
export class EntityOverlays {
    private readonly names: ClientEntity[] = [];
    private readonly health: ClientEntity[] = [];
    private readonly warnings: ClientEntity[] = [];
    private readonly bounds = new EntityBounds();

    public constructor(private readonly palette: ColorPalette, private readonly text: TextCache, private readonly config: OverlayConfig) {}

    public beginFrame(): void {
        this.names.length = this.health.length = this.warnings.length = 0;
    }

    /** Gather during the existing entity traversal, including child and renderFirst parts. */
    public include(e: ClientEntity): void {
        if (this.config.showNames && (e.mask & ComponentBit.Name) && !(e.nameFlags & NameFlags.hiddenName) && e.sides !== 2 && e.sides > 0) this.names.push(e);
        if (this.config.showHealthBars && (e.mask & ComponentBit.Health) && !(e.healthFlags & HealthFlags.hiddenHealthbar)) this.health.push(e);
        if ((e.healthFlags & HealthFlags.landmineWarning) && e.health > 0) this.warnings.push(e);
    }

    public draw(target: EntityDrawTarget, width: number, height: number, state: WorldState, now: number, dtMs: number): void {
        if (this.names.length === 0 && this.health.length === 0 && this.warnings.length === 0) return;
        const { ctx, originX, originY } = target;
        const scale = f32(target.scale);
        const self = state.camera?.playerKey ?? 0;
        const hideScores = ((state.arena?.arenaFlags ?? 0) & ArenaFlags.hiddenScores) !== 0;
        const minX = -originX / scale, maxX = (width - originX) / scale;
        const minY = -originY / scale, maxY = (height - originY) / scale;
        const base = Math.max(f32(width / 1920), f32(height / 1080));
        const rasterScale = f32(Math.ceil(f32(base * 10)) / 10);
        ctx.setTransform(1, 0, 0, 1, 0, 0);

        for (const e of this.names) {
            if (e.key === self) continue;
            const b = this.bounds.measure(e);
            const inside = b.right >= minX && b.left <= maxX && b.bottom >= minY && b.top <= maxY;
            e.nameplateAlpha = f32(inside ? (e.nameplateAlpha * 4 + 1) / 5 : e.nameplateAlpha * .9);
            const alpha = f32(e.nameplateAlpha * e.overlayOpacity);
            if (alpha < .01) continue;

            const radius = e.sides === 1 ? e.renderSize : f32(e.renderSize * Math.SQRT2);
            const fontScale = f32(e.renderSize / 50);
            if (!(fontScale > 0)) continue;
            const fill = (e.nameFlags & NameFlags.highlightedName) ? "#ffff90" : "#ffffff";
            let y = f32(e.worldY - 1.5 * radius);
            ctx.globalAlpha = alpha;
            const score = !hideScores && (e.mask & ComponentBit.Score) ? e.evalScore(now) : 0;
            const resizing = e.renderSize !== e.size;
            if (score > 0) {
                const flags = resizing || score !== e.score ? TextFlags.Transient : 0;
                y = f32(y - this.drawText(target, scale, formatScore(score), e.worldX, y, 25 * fontScale, rasterScale, fill, "#555555", flags));
            }
            if (e.name) {
                this.drawText(target, scale, e.name, e.worldX, y, 40 * fontScale, rasterScale, fill, "#555555", resizing ? TextFlags.Transient : 0);
            }
        }

        // A warning belongs to the threatened player, even with names or HP turned off.
        for (const e of this.warnings) {
            const strength = ((e.healthFlags & HealthFlags.landmineWarning) >>> 12) / 255;
            const alpha = strength * (e.key === self ? 1 : e.overlayOpacity);
            if (alpha <= 0) continue;
            const labels = e.key !== self && this.config.showNames && !(e.nameFlags & NameFlags.hiddenName);
            const score = labels && !hideScores && e.evalScore(now) > 0;
            const gap = labels && e.name ? (score ? 1.26 : .56) : score ? .35 : 0;
            const r = Math.max(12 * base, Math.min(22 * base, e.renderSize * scale * .36));
            const x = this.project(e.worldX, scale, originX);
            const y = this.project(e.worldY - (1.5 + gap) * e.renderSize, scale, originY) - r - 4 * base;
            this.drawLandmine(ctx, x, y, r, alpha);
        }

        ctx.lineCap = "round";
        for (const e of this.health) {
            const hp = e.renderHealth;
            const cap = e.evalMaxHealth(now);
            const poison = hp > 0 && e.health > 0 ? remainingPoison(e) : 0;
            // f807 compares floats. A full authoritative pair cannot start a new damage bar
            // if the two tracks briefly disagree; an existing bar still animates on healing.
            const damaged = poison > 0 || (hp > 0 && f32(hp) < f32(cap) && (e.health < e.maxHealth || e.healthBarAlpha > 0));
            const gauge = e.healthFlags & GAUGE;
            const showBar = damaged || (e.health > 0 && !!(e.healthFlags & (HealthFlags.alwaysShowHealthbar | GAUGE)));
            if (!showBar && e.healthBarAlpha === 0) continue;
            e.healthBarAlpha = f32(showBar ? Math.min(1, e.healthBarAlpha + dtMs / 50) : Math.max(0, e.healthBarAlpha - dtMs / 300));
            const alpha = f32(e.healthBarAlpha * (e.key === self ? 1 : e.overlayOpacity));
            if (alpha < .01) continue;

            const half = e.sides > 0 ? e.renderSize : 50;
            // Leave room below Spike's rotating tips and align both gauges identically.
            const dy = gauge ? half * 1.3 + 35 : e.sides === 2 ? e.renderWidth + 25 : e.sides > 0 ? half + 35 : 75;
            const left = e.worldX - half;
            const y = f32(e.worldY + dy);
            const sy = this.project(y, scale, originY);
            const x0 = this.project(left, scale, originX);
            ctx.globalAlpha = alpha;
            if (gauge && e.health > 0) {
                const fill = ((e.healthFlags & HealthFlags.gaugeFill) >>> 4) / 255;
                const barY = sy - 18 * scale;
                const color = gauge === HealthFlags.spikeEnergy ? ENERGY_COLOR : SHIELD_COLOR;
                segment(ctx, this.palette.healthBarBg, 12 * scale, x0, this.project(e.worldX + half, scale, originX), barY);
                if (fill > 0) segment(ctx, color, 7 * scale, x0, this.project(left + half * 2 * fill, scale, originX), barY);
            }
            segment(ctx, this.palette.healthBarBg, 16 * scale, x0, this.project(e.worldX + half, scale, originX), sy);
            if (hp > 0 && cap > 0) {
                const ratio = Math.min(1, f32(hp / cap));
                const end = this.project(left + half * 2 * ratio, scale, originX);
                let fill: string | CanvasGradient = this.palette.healthBarFg;
                if (poison > 0) {
                    // Use the same server snapshot for HP and the estimate so poison ticks
                    // do not move the green boundary ahead of the interpolated HP edge.
                    const safe = Math.max(0, e.health - poison);
                    if (safe === 0) fill = POISON_HEALTH;
                    else if (end > x0) {
                        const split = this.project(left + half * 2 * Math.min(1, f32(safe / cap)), scale, originX);
                        if (split > x0 && split < end) {
                            const stop = (split - x0) / (end - x0);
                            const bar = ctx.createLinearGradient(x0, sy, end, sy);
                            bar.addColorStop(0, fill);
                            bar.addColorStop(stop, fill);
                            bar.addColorStop(stop, POISON_HEALTH);
                            bar.addColorStop(1, POISON_HEALTH);
                            fill = bar;
                        } else if (split <= x0) fill = POISON_HEALTH;
                    }
                }
                segment(ctx, fill, 10 * scale, x0, end, sy);
            }
            if (this.config.rawHealthValues) {
                const flags = TextFlags.SnapAnchor | (hp !== e.health ? TextFlags.Transient : 0);
                this.drawText(target, scale, oneDecimal(hp), e.worldX, y, 15, 1, "#ffffff", "#000000", flags);
            }
        }
        ctx.globalAlpha = 1;
    }

    private drawLandmine(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, alpha: number): void {
        // Overlap two hexagonal guards around a small red tank body.
        ctx.globalAlpha = alpha;
        ctx.fillStyle = this.palette.get(ColorId.Border).fill;
        ctx.beginPath();
        for (let i = 0; i < 12; i++) {
            const a = ((i % 6) * 2 + (i >= 6 ? 1 : 0)) * Math.PI / 6;
            const px = x + r * Math.cos(a), py = y + r * Math.sin(a);
            if (i % 6 === 0) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
            if (i % 6 === 5) ctx.closePath();
        }
        ctx.fill();
        ctx.fillStyle = this.palette.get(ColorId.EnemyTank).fill;
        ctx.beginPath();
        ctx.arc(x, y, r * .63, 0, Math.PI * 2);
        ctx.fill();
    }

    private project(pos: number, scale: number, origin: number): number {
        return f32(f32(f32(pos) * scale) + f32(origin));
    }

    private drawText(target: EntityDrawTarget, scale: number, text: string, x: number, y: number,
        size: number, rasterScale: number, fill: string, stroke: string, flags: TextFlags | 0): number {
        const { canvas, width, height } = this.text.getWorldText(text, size, rasterScale, fill, stroke, (flags & TextFlags.Transient) !== 0);
        const w = Math.trunc(width / rasterScale), h = Math.trunc(height / rasterScale);
        let left = f32(x - Math.trunc(w / 2)), top = f32(y - Math.trunc(h / 2));
        if (flags & TextFlags.SnapAnchor) {
            left = Math.round(left);
            top = Math.round(top);
        }
        target.ctx.drawImage(canvas, this.project(left, scale, target.originX), this.project(top, scale, target.originY), f32(w * scale), f32(h * scale));
        return h;
    }
}
