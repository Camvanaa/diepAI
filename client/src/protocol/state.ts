import {
    ArenaFlags,
    CameraFlags,
    ColorId,
    ComponentBit,
    HealthFlags,
    StyleFlags,
} from "./constants";

export interface NotificationItem {
    text: string;
    color: number;
    id: string;
    createdAt: number;
    expiresAt: number; // Infinity when duration <= 0
}

export const NOTIFICATION_FADE_MS = 300;
const MAX_NOTIFICATIONS = 64;
const SHIELD_GAIN_MS = 250;
const INTERP_MS = 100.0; // Official diep.io WASM interpolation window (Func 403 / Func 55 / Func 200)
const PI = Math.PI;
const PI2 = Math.PI * 2;

function clamp01(v: number): number {
    return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function smoothstep(t: number): number {
    return t * t * (3.0 - 2.0 * t);
}

function gaugeFill(flags: number): number {
    return ((flags & HealthFlags.gaugeFill) >>> 4) / 255;
}

function sampleFloat(prev: number, value: number, start: number, now: number): number {
    if (start < 0 || prev === value || now >= start + INTERP_MS) return value;
    const t = clamp01((now - start) / INTERP_MS);
    return Math.fround(prev + Math.fround(value - prev) * smoothstep(t));
}

function shortestAngleDiff(from: number, to: number): number {
    let diff = (to - from) % PI2;
    if (diff >= PI) diff -= PI2;
    else if (diff < -PI) diff += PI2;
    return diff;
}

export interface SampledPose {
    x: number;
    y: number;
    angle: number;
    size: number;
    width: number;
    opacity: number;
    health: number;
    borderWidth: number;
}

export interface CellDivision {
    ownerKey: number;
    x: number;
    y: number;
    size: number;
    drawStamp: number;
    firstKey: number;
}

/**
 * Pooled flat entity record replicating diep.io WASM's exact per-field 100ms
 * continuous interpolation (Func 403 / Func 55 / Func 200):
 * - X / Y: linear over 100.0 ms from evaluated current value to new server target
 * - Angle / Size / Width / Opacity / Health / BorderWidth: cubic smoothstep over 100.0 ms
 * Zero heap allocations per packet and per frame.
 */
export class ClientEntity {
    public key = 0;
    public id = 0;
    public hash = 0;
    public mask = 0;

    // Relations
    public parentKey = 0;
    public ownerKey = 0;
    public teamKey = 0;

    // Authoritative latest-tick state (also the interpolation targets)
    public x = 0;
    public y = 0;
    public angle = 0;
    public posFlags = 0;

    public physFlags = 0;
    public sides = 0;
    public size = 0;
    public width = 0;
    public absorbtionFactor = 1;
    public pushFactor = 8;

    public styleFlags = StyleFlags.isVisible;
    public color = ColorId.Border;
    public borderWidth = 7.5;
    public opacity = 1;
    public zIndex = 0;

    public barrelFlags = 0;
    public reloadTime = 15;
    public trapezoidDirection = 0;

    public healthFlags = 0;
    public health = 1;
    public maxHealth = 1;

    public nameFlags = 0;
    public name = "";
    public score = 0;

    public teamColor = ColorId.Border;
    public mothershipX = 0;
    public mothershipY = 0;
    public teamFlags = 0;

    // Arena (only populated on arena entity)
    public arenaFlags = ArenaFlags.showsLeaderArrow;
    public leftX = -11150;
    public topY = -11150;
    public rightX = 11150;
    public bottomY = 11150;
    public scoreboardAmount = 0;
    public scoreboardNames: string[] = Array(10).fill("");
    public scoreboardScores: Float64Array = new Float64Array(10);
    public scoreboardColors: Uint32Array = new Uint32Array(10);
    public scoreboardSuffixes: string[] = Array(10).fill("");
    public scoreboardTanks: Int32Array = new Int32Array(10);
    public leaderX = 0;
    public leaderY = 0;
    public playersNeeded = 1;
    public ticksUntilStart = 250;

    // Camera (only populated on camera entity)
    public unusedClientId = 0;
    public cameraFlags = CameraFlags.usesCameraCoords;
    public playerKey = 0;
    public fov = 0.35;
    public level = 1;
    public tank = 53;
    public levelbarProgress = 0;
    public levelbarMax = 0;
    public statsAvailable = 0;
    public statNames: string[] = Array(8).fill("");
    public statLevels: Int32Array = new Int32Array(8);
    public statLimits: Int32Array = new Int32Array(8);
    public cameraX = 0;
    public cameraY = 0;
    public cameraScore = 0;
    public respawnLevel = 0;
    public killedBy = "";
    public spawnTick = 0;
    public deathTick = -1;
    public tankOverride = "";
    public movementSpeed = 0;

    // Flat per-field WASM InterpFloat state (prev value + last update timestamp in ms, -1 = uninitialized)
    private positionInterpMs = INTERP_MS;
    public ixPrev = 0;
    public ixMs = -1;
    public iyPrev = 0;
    public iyMs = -1;
    public iaPrev = 0;
    public iaMs = -1;
    public isPrev = 0;
    public isMs = -1;
    public iwPrev = 0;
    public iwMs = -1;
    public ioPrev = 1;
    public ioMs = -1;
    public ihPrev = 1;
    public ihMs = -1;
    private maxHealthPrev = 1;
    private maxHealthMs = -1;
    private shieldGain = 0;
    private shieldGainMs = -1;
    private scorePrev = 0;
    private scoreMs = -1;
    public ibPrev = 7.5;
    public ibMs = -1;

    // Client-only exact WASM animation timestamps & resolved frame state
    public createdAtMs = 0;
    public lastDamageMs = -1e9; // Func 433: 120ms damage flash (first 30ms white, next 90ms red)
    public flashStartMs = 0;    // Func 200: 100ms alternating 30%-white spawn invincibility
    public lastShotMs = -1e9;   // Func 1026: half-sine recoil over trunc(clamp(reloadTime, 1, 7)) ticks
    public healthBarAlpha = 0;  // Func 807: +dt/50ms fade-in, -dt/300ms fade-out
    public nameplateAlpha = 0;  // Func 804: per-frame viewport fade, independent of spawn pop-in.
    public createdTick = 0;
    public lastUpdatedTick = 0;
    public readonly childrenBelow: ClientEntity[] = [];
    public readonly childrenAbove: ClientEntity[] = [];
    public worldX = 0;
    public worldY = 0;
    public worldAngle = 0;
    public overlayOpacity = 1; // Sampled style alpha without the body-only spawn fade.
    public renderOpacity = 1; // Sampled alpha including spawn fade, before compositing.
    public renderSize = 0;
    public renderWidth = 0;
    public renderHealth = 1;
    public renderBorderWidth = 7.5;
    public transformStamp = -1;
    public division: CellDivision | null = null;

    public reset(key: number, mask: number, tick: number, now: number): void {
        this.key = key;
        this.id = key & 0xffff;
        this.hash = (key - this.id) / 0x10000;
        this.mask = mask;

        this.parentKey = 0;
        this.ownerKey = 0;
        this.teamKey = 0;

        this.x = 0;
        this.y = 0;
        this.angle = 0;
        this.posFlags = 0;

        this.physFlags = 0;
        this.sides = 0;
        this.size = 0;
        this.width = 0;
        this.absorbtionFactor = 1;
        this.pushFactor = 8;

        this.styleFlags = StyleFlags.isVisible;
        this.color = ColorId.Border;
        this.borderWidth = 7.5;
        this.opacity = 1;
        this.zIndex = 0;

        this.barrelFlags = 0;
        this.reloadTime = 15;
        this.trapezoidDirection = 0;

        this.healthFlags = 0;
        this.health = 1;
        this.maxHealth = 1;

        this.nameFlags = 0;
        this.name = "";
        this.score = 0;

        this.teamColor = ColorId.Border;
        this.mothershipX = 0;
        this.mothershipY = 0;
        this.teamFlags = 0;

        if (mask & ComponentBit.Arena) {
            this.arenaFlags = ArenaFlags.showsLeaderArrow;
            this.leftX = -11150;
            this.topY = -11150;
            this.rightX = 11150;
            this.bottomY = 11150;
            this.scoreboardAmount = 0;
            this.scoreboardNames.fill("");
            this.scoreboardScores.fill(0);
            this.scoreboardColors.fill(ColorId.ScoreboardBar);
            this.scoreboardSuffixes.fill("");
            this.scoreboardTanks.fill(0);
            this.leaderX = 0;
            this.leaderY = 0;
            this.playersNeeded = 1;
            this.ticksUntilStart = 250;
        }

        if (mask & ComponentBit.Camera) {
            this.unusedClientId = 0;
            this.cameraFlags = CameraFlags.usesCameraCoords;
            this.playerKey = 0;
            this.fov = 0.35;
            this.level = 1;
            this.tank = 53;
            this.levelbarProgress = 0;
            this.levelbarMax = 0;
            this.statsAvailable = 0;
            this.statNames.fill("");
            this.statLevels.fill(0);
            this.statLimits.fill(0);
            this.cameraX = 0;
            this.cameraY = 0;
            this.cameraScore = 0;
            this.respawnLevel = 0;
            this.killedBy = "";
            this.spawnTick = 0;
            this.deathTick = -1;
            this.tankOverride = "";
            this.movementSpeed = 0;
        }

        this.ixPrev = 0;
        this.positionInterpMs = INTERP_MS;
        this.ixMs = -1;
        this.iyPrev = 0;
        this.iyMs = -1;
        this.iaPrev = 0;
        this.iaMs = -1;
        this.isPrev = 0;
        this.isMs = -1;
        this.iwPrev = 0;
        this.iwMs = -1;
        this.ioPrev = 1;
        this.ioMs = -1;
        this.ihPrev = 1;
        this.ihMs = -1;
        this.maxHealthPrev = 1;
        this.maxHealthMs = -1;
        this.shieldGain = 0;
        this.shieldGainMs = -1;
        this.scorePrev = 0;
        this.scoreMs = -1;
        this.ibPrev = 7.5;
        this.ibMs = -1;

        this.createdAtMs = now;
        this.lastDamageMs = -1e9;
        this.flashStartMs = 0;
        this.lastShotMs = -1e9;
        this.healthBarAlpha = 0;
        this.nameplateAlpha = 0;
        this.createdTick = tick;
        this.lastUpdatedTick = tick;
        this.childrenBelow.length = 0;
        this.childrenAbove.length = 0;
        this.transformStamp = -1;
        this.division = null;
    }

    /** Initialize all InterpFloat slots cleanly on entity creation (Func 403 creation branch). */
    public initInterp(now: number): void {
        // The server already eases Cell divisions. Use one tick of position
        // buffering so steering and collisions follow the visible bodies.
        this.positionInterpMs = this.styleFlags & StyleFlags.cell ? 40 : INTERP_MS;
        this.ixPrev = this.x;
        this.ixMs = now;
        this.iyPrev = this.y;
        this.iyMs = now;
        this.iaPrev = this.angle;
        this.iaMs = now;
        this.isPrev = this.size;
        this.isMs = now;
        this.iwPrev = this.width;
        this.iwMs = now;
        this.ioPrev = this.opacity;
        this.ioMs = now;
        this.ihPrev = this.health;
        this.ihMs = now;
        this.maxHealthPrev = this.maxHealth;
        this.maxHealthMs = now;
        this.scorePrev = this.score;
        this.scoreMs = now;
        this.ibPrev = this.borderWidth;
        this.ibMs = now;
        this.createdAtMs = now;
        if ((this.styleFlags & StyleFlags.isFlashing) !== 0) {
            this.flashStartMs = now;
        }
    }

    // --- Exact WASM Func 403 per-field update setters ---
    public updateX(val: number, now: number): void {
        if (this.ixMs >= 0) {
            const t = clamp01((now - this.ixMs) / this.positionInterpMs);
            this.ixPrev = this.ixPrev + (this.x - this.ixPrev) * t;
        } else {
            this.ixPrev = val;
        }
        this.x = val;
        this.ixMs = now;
    }

    public updateY(val: number, now: number): void {
        if (this.iyMs >= 0) {
            const t = clamp01((now - this.iyMs) / this.positionInterpMs);
            this.iyPrev = this.iyPrev + (this.y - this.iyPrev) * t;
        } else {
            this.iyPrev = val;
        }
        this.y = val;
        this.iyMs = now;
    }

    public updateAngle(val: number, now: number): void {
        if (this.iaMs >= 0) {
            const t = clamp01((now - this.iaMs) / INTERP_MS);
            this.iaPrev = this.iaPrev + shortestAngleDiff(this.iaPrev, this.angle) * smoothstep(t);
        } else {
            this.iaPrev = val;
        }
        this.angle = val;
        this.iaMs = now;
    }

    public updateSize(val: number, now: number): void {
        if (this.isMs >= 0) {
            const t = clamp01((now - this.isMs) / INTERP_MS);
            this.isPrev = this.isPrev + (this.size - this.isPrev) * smoothstep(t);
        } else {
            this.isPrev = val;
        }
        this.size = val;
        this.isMs = now;
    }

    public updateWidth(val: number, now: number): void {
        if (this.iwMs >= 0) {
            const t = clamp01((now - this.iwMs) / INTERP_MS);
            this.iwPrev = this.iwPrev + (this.width - this.iwPrev) * smoothstep(t);
        } else {
            this.iwPrev = val;
        }
        this.width = val;
        this.iwMs = now;
    }

    public updateOpacity(val: number, now: number): void {
        if (this.ioMs >= 0) {
            const t = clamp01((now - this.ioMs) / INTERP_MS);
            this.ioPrev = this.ioPrev + (this.opacity - this.ioPrev) * smoothstep(t);
        } else {
            this.ioPrev = val;
        }
        this.opacity = val;
        this.ioMs = now;
    }

    public updateHealthFlags(flags: number, now: number): void {
        // Only animate increases on an existing shield. Other bits (e.g. a
        // Landmine warning) can change without restarting the animation.
        if (!(flags & this.healthFlags & HealthFlags.megaShield)) {
            this.shieldGainMs = -1;
        } else if (gaugeFill(flags) > gaugeFill(this.healthFlags)) {
            this.shieldGain = gaugeFill(flags) - this.evalGaugeFill(now);
            this.shieldGainMs = now;
        }
        this.healthFlags = flags;
    }

    public evalGaugeFill(now: number): number {
        const fill = gaugeFill(this.healthFlags);
        if (this.shieldGainMs < 0 || now >= this.shieldGainMs + SHIELD_GAIN_MS) return fill;
        const t = clamp01((now - this.shieldGainMs) / SHIELD_GAIN_MS);
        // Subtract just the unshown gain so hits reduce the visible bar immediately.
        return Math.max(0, fill - this.shieldGain * (1 - smoothstep(t)));
    }

    public updateHealth(val: number, now: number): void {
        // A redundant wire value must not restart only one half of a full-health tween.
        if (val === this.health) return;
        this.ihPrev = this.ihMs < 0 ? val : sampleFloat(this.ihPrev, this.health, this.ihMs, now);
        this.health = val;
        this.ihMs = now;
    }

    public updateMaxHealth(val: number, now: number): void {
        if (val === this.maxHealth) return;
        this.maxHealthPrev = this.maxHealthMs < 0 ? val : this.evalMaxHealth(now);
        this.maxHealth = val;
        this.maxHealthMs = now;
    }

    public evalMaxHealth(now: number): number {
        return sampleFloat(this.maxHealthPrev, this.maxHealth, this.maxHealthMs, now);
    }

    public updateScore(val: number, now: number): void {
        this.scorePrev = this.scoreMs < 0 ? val : this.evalScore(now);
        this.score = val;
        this.scoreMs = now;
    }

    public evalScore(now: number): number {
        return sampleFloat(this.scorePrev, this.score, this.scoreMs, now);
    }

    public updateBorderWidth(val: number, now: number): void {
        if (this.ibMs >= 0) {
            const t = clamp01((now - this.ibMs) / INTERP_MS);
            this.ibPrev = this.ibPrev + (this.borderWidth - this.ibPrev) * smoothstep(t);
        } else {
            this.ibPrev = val;
        }
        this.borderWidth = val;
        this.ibMs = now;
    }

    /** Exact WASM Func 55 linear X evaluation at `now`. */
    public evalX(now: number): number {
        if (this.ixMs < 0) return this.x;
        const t = clamp01((now - this.ixMs) / this.positionInterpMs);
        return this.ixPrev + (this.x - this.ixPrev) * t;
    }

    /** Exact WASM Func 55 linear Y evaluation at `now`. */
    public evalY(now: number): number {
        if (this.iyMs < 0) return this.y;
        const t = clamp01((now - this.iyMs) / this.positionInterpMs);
        return this.iyPrev + (this.y - this.iyPrev) * t;
    }

    /** Exact WASM Func 55 / Func 200 continuous evaluation at timestamp `now` (zero allocations). */
    public sampleAtTime(now: number, out: SampledPose): void {
        if (this.ixMs >= 0) {
            const t = clamp01((now - this.ixMs) / this.positionInterpMs);
            out.x = this.ixPrev + (this.x - this.ixPrev) * t;
        } else {
            out.x = this.x;
        }

        if (this.iyMs >= 0) {
            const t = clamp01((now - this.iyMs) / this.positionInterpMs);
            out.y = this.iyPrev + (this.y - this.iyPrev) * t;
        } else {
            out.y = this.y;
        }

        if (this.iaMs >= 0) {
            const t = clamp01((now - this.iaMs) / INTERP_MS);
            out.angle = this.iaPrev + shortestAngleDiff(this.iaPrev, this.angle) * smoothstep(t);
        } else {
            out.angle = this.angle;
        }

        if (this.isMs >= 0) {
            const t = clamp01((now - this.isMs) / INTERP_MS);
            out.size = this.isPrev + (this.size - this.isPrev) * smoothstep(t);
        } else {
            out.size = this.size;
        }

        if (this.iwMs >= 0) {
            const t = clamp01((now - this.iwMs) / INTERP_MS);
            out.width = this.iwPrev + (this.width - this.iwPrev) * smoothstep(t);
        } else {
            out.width = this.width;
        }

        if (this.ioMs >= 0) {
            const t = clamp01((now - this.ioMs) / INTERP_MS);
            out.opacity = this.ioPrev + (this.opacity - this.ioPrev) * smoothstep(t);
        } else {
            out.opacity = this.opacity;
        }

        out.health = sampleFloat(this.ihPrev, this.health, this.ihMs, now);

        if (this.ibMs >= 0) {
            const t = clamp01((now - this.ibMs) / INTERP_MS);
            out.borderWidth = this.ibPrev + (this.borderWidth - this.ibPrev) * smoothstep(t);
        } else {
            out.borderWidth = this.borderWidth;
        }
    }
}

export class WorldState {
    public readonly cellOrigins = new Map<number, CellDivision>();
    public entities = new Map<number, ClientEntity>();
    public entityList: ClientEntity[] = [];
    private pool: ClientEntity[] = [];

    public arena: ClientEntity | null = null;
    public camera: ClientEntity | null = null;
    public teams: ClientEntity[] = [];

    public tick = 0;
    public lastUpdateTime = 0;
    public prevUpdateTime = 0;
    public tickIntervalMs = 40;
    public arrivalJitterMs = 4;

    public serverGamemode = "";
    public serverHost = "";
    public globalPlayerCount = 0;
    public permissionLevel = -1;
    public accepted = false;
    public outdatedHash = "";

    public notifications: NotificationItem[] = [];

    // Performance telemetry
    public lastDecodeUs = 0;
    public lastPacketBytes = 0;
    public packetsReceived = 0;

    public clear(): void {
        for (let i = 0; i < this.entityList.length; i++) {
            this.pool.push(this.entityList[i]);
        }
        this.entities.clear();
        this.cellOrigins.clear();
        this.entityList.length = 0;
        this.arena = null;
        this.camera = null;
        this.teams.length = 0;
        this.tick = 0;
        this.lastUpdateTime = 0;
        this.prevUpdateTime = 0;
        this.arrivalJitterMs = 4;
        this.accepted = false;
        this.outdatedHash = "";
    }

    public acquireEntity(key: number, mask: number, tick: number, now: number): ClientEntity {
        const existing = this.entities.get(key);
        if (existing) {
            existing.reset(key, mask, tick, now);
            this.registerSpecial(existing);
            return existing;
        }
        const ent = this.pool.length > 0 ? this.pool.pop()! : new ClientEntity();
        ent.reset(key, mask, tick, now);
        this.entities.set(key, ent);
        this.entityList.push(ent);
        this.registerSpecial(ent);
        return ent;
    }

    private registerSpecial(ent: ClientEntity): void {
        if (ent.mask & ComponentBit.Arena) this.arena = ent;
        if (ent.mask & ComponentBit.Camera) this.camera = ent;
        if (ent.mask & ComponentBit.Team) {
            if (!this.teams.includes(ent)) this.teams.push(ent);
        }
    }

    public deleteEntity(key: number): void {
        const ent = this.entities.get(key);
        if (!ent) return;
        if (ent.styleFlags & StyleFlags.cell) {
            // Snapshot the last displayed pose before the pool can reuse it.
            const drawn = ent.transformStamp >= 0;
            this.cellOrigins.set(ent.id, {
                ownerKey: ent.ownerKey,
                x: drawn ? ent.worldX : ent.evalX(this.lastUpdateTime),
                y: drawn ? ent.worldY : ent.evalY(this.lastUpdateTime),
                size: drawn ? ent.renderSize : ent.size,
                drawStamp: -1, firstKey: 0,
            });
        }
        this.entities.delete(key);
        const idx = this.entityList.indexOf(ent);
        if (idx !== -1) {
            const last = this.entityList.pop()!;
            if (idx < this.entityList.length) this.entityList[idx] = last;
        }
        if (this.arena === ent) this.arena = null;
        if (this.camera === ent) this.camera = null;
        if (ent.mask & ComponentBit.Team) {
            const tidx = this.teams.indexOf(ent);
            if (tidx !== -1) this.teams.splice(tidx, 1);
        }
        this.pool.push(ent);
    }

    public pushNotification(text: string, color: number, durationMs: number, id: string, now: number): void {
        const expiresAt = durationMs > 0 ? now + durationMs : Infinity;
        if (id) {
            // Reusing an ID fades out the previous item in place while appending the new one.
            for (const item of this.notifications) {
                if (item.id === id) item.expiresAt = Math.min(item.expiresAt, now + NOTIFICATION_FADE_MS);
            }
        }
        this.notifications.push({ text, color, id, createdAt: now, expiresAt });
        if (this.notifications.length > MAX_NOTIFICATIONS) this.notifications.shift();
    }

    public pruneNotifications(now: number): void {
        const items = this.notifications;
        let n = 0;
        for (let i = 0; i < items.length; i++) {
            if (now < items[i].expiresAt) items[n++] = items[i];
        }
        items.length = n;
    }

    public getPlayer(): ClientEntity | null {
        const cam = this.camera;
        if (!cam || cam.playerKey === 0) return null;
        return this.entities.get(cam.playerKey) ?? null;
    }

    public isAlive(): boolean {
        return this.getPlayer() !== null;
    }

    public isShowingDeathScreen(): boolean {
        const cam = this.camera;
        if (!cam) return false;
        return (
            !this.isAlive() &&
            (cam.cameraFlags & CameraFlags.showingDeathStats) !== 0 &&
            cam.deathTick >= cam.spawnTick &&
            cam.deathTick >= 0
        );
    }

    public isWaitingStart(): boolean {
        const cam = this.camera;
        return cam !== null && (cam.cameraFlags & CameraFlags.gameWaitingStart) !== 0;
    }
}
