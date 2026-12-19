import type TankBody from "../diepcustom/src/Entity/Tank/TankBody";
import type ObjectEntity from "../diepcustom/src/Entity/Object";
import type { Entity } from "../diepcustom/src/Native/Entity";

// An additional bit in the existing style varint. Older clients still get
// the distance-dependent opacity, even if they don't draw the outline.
export const LANDMINE_OUTLINE = 1 << 8;
export const STALKER_SLOWED = 1 << 9;
const DETECTION_RADIUS = 600;
const LANDMINE_FADE_SECONDS = 2;
const CLOAK_FADE_SECONDS = 1.5;
const COOLDOWN_SECONDS = 30;
const STALKER_SHOTS = 3;
const STALKER_DAMAGE = 1.5;
const STALKER_SLOW_PERCENT = 25;
const STALKER_SLOW_SECONDS = 8;
const MANAGER_DRONES = 4;
export const SPECIAL_ACTION = 1 << 12;

/** The same visibility test for a camera, a bot observation and automatic targeting. */
export function opacityFor(target: ObjectEntity, viewer: Entity | null): number {
    const style = target.styleData.values;
    // Interpolate to the driver's minimum opacity without flashing at either end.
    if (viewer && style.opacity < 1) {
        const tank = viewer as TankBody;
        if (target === viewer && tank.cloak?.active) {
            if (tank.definition.name !== "Landmine") return 0.25 + 0.75 * style.opacity;
            if (style.opacity === 0) return 0.25;
        }
        if (target.relationsData.values.owner === viewer && tank.definition?.name === "Manager") {
            return 0.25 + 0.75 * style.opacity;
        }
    }
    if (!(style.flags & LANDMINE_OUTLINE)) return style.opacity;
    if (!viewer?.positionData || !viewer.hash || !("isPhysical" in viewer && viewer.isPhysical) ||
        (viewer.healthData && viewer.healthData.values.health <= 0) ||
        viewer.relationsData?.values.team === target.relationsData.values.team) return 0;
    const a = target.positionData.values, b = viewer.positionData.values;
    return 0.35 * Math.max(0, 1 - Math.hypot(a.x - b.x, a.y - b.y) / DETECTION_RADIUS);
}

/** Keep the original auto-targeting rules for everything except fully cloaked tanks. */
export function hiddenFromAutoAim(target: ObjectEntity, viewer: ObjectEntity): boolean {
    return target.styleData.values.opacity === 0 && !!(target as TankBody).cloak?.active && opacityFor(target, viewer) === 0;
}

/** One cooldown per body, including when changing classes in Sandbox. */
export class ActiveCloak {
    private started = -1;
    private readyAt = 0;
    private slowedUntil = 0;
    private damage = 0;
    private damageLimit = 0;
    private shots = 0;
    private held = false;

    constructor(private readonly tank: TankBody, private readonly tps: number) {}

    get enabled(): boolean {
        const name = this.tank.definition.name;
        return name === "Landmine" || name === "Stalker" || name === "Manager";
    }
    get active(): boolean { return this.started >= 0; }
    get slowed(): boolean {
        return this.tank.definition.name === "Stalker" && this.tank.game.tick < this.slowedUntil;
    }
    get speed(): number {
        if (this.active && this.tank.definition.name === "Landmine") return 1.2;
        if (this.slowed) return 1 - STALKER_SLOW_PERCENT / 100;
        return 1;
    }

    damageTaken(amount: number): void {
        if (this.tank.definition.name !== "Landmine" || amount <= 0) return;
        this.damage += amount;
        if (this.damage > this.damageLimit) this.end();
    }

    /** Called once per bullet emitted, never on input or during reload. */
    fireBullet(): number {
        if (!this.active || this.tank.definition.name !== "Stalker") return 1;
        if (++this.shots === STALKER_SHOTS) this.end();
        return STALKER_DAMAGE;
    }

    /** Count successful launches only, including replacements after reaching the cap. */
    spawnDrone(): void {
        if (!this.active || this.tank.definition.name !== "Manager") return;
        if (++this.shots === MANAGER_DRONES) this.end();
    }

    /** Class changes, destruction and disconnects cancel the cloak without a gameplay reveal. */
    end(revealed = true): void {
        if (!this.active) return;
        const tank = this.tank;
        this.started = -1;
        this.readyAt = tank.game.tick + COOLDOWN_SECONDS * this.tps;
        tank.styleData.flags &= ~LANDMINE_OUTLINE;
        tank.styleData.opacity = 1;
        const slow = revealed && tank.definition.name === "Stalker";
        if (slow) this.slowedUntil = tank.game.tick + STALKER_SLOW_SECONDS * this.tps;
        if (slow || tank.definition.name === "Landmine") tank.calculateStatData();
        if (revealed && !tank.inputs.deleted && tank.healthData.values.health > 0) {
            const penalty = slow ? ` -${STALKER_SLOW_PERCENT}% speed for ${STALKER_SLOW_SECONDS}s.` : "";
            tank.cameraEntity.getClient()?.notify(`Cloak ended.${penalty} Ready in ${COOLDOWN_SECONDS}s.`, 0x000000, 2000, "cloak");
        }
    }

    update(held: boolean): void {
        const tank = this.tank;
        const tick = tank.game.tick;
        const landmine = tank.definition.name === "Landmine";
        const manager = tank.definition.name === "Manager";
        if (this.slowedUntil && tick >= this.slowedUntil) {
            this.slowedUntil = 0;
            if (!landmine) tank.calculateStatData();
        }
        const duration = (landmine ? 20 : 30) * this.tps;
        const pressed = held && !this.held;
        this.held = held;
        if (this.active && !manager && (pressed || tick - this.started >= duration)) {
            this.end();
            return;
        }
        if (!this.active) {
            if (tick < this.readyAt) {
                if (pressed) {
                    const seconds = Math.ceil((this.readyAt - tick) / this.tps);
                    tank.cameraEntity.getClient()?.notify(`Cloak ready in ${seconds}s.`, 0x000000, 1200, "cloak");
                }
                return;
            }
            if (this.readyAt) {
                this.readyAt = 0;
                if (!pressed) tank.cameraEntity.getClient()?.notify("Cloak ready.", 0x000000, 1500, "cloak");
            }
            if (!pressed) return;
            this.started = tick;
            this.shots = 0;
            this.damage = 0;
            this.damageLimit = tank.healthData.values.maxHealth / 5;
            if (landmine) tank.calculateStatData();
        }
        const elapsed = tick - this.started;
        // At 25 Hz the last tick within 1.5 seconds is tick 37.
        const fadeTicks = Math.floor((landmine ? LANDMINE_FADE_SECONDS : CLOAK_FADE_SECONDS) * this.tps);
        tank.styleData.opacity = Math.max(0, 1 - elapsed / fadeTicks);
        if (landmine && tank.styleData.values.opacity === 0) tank.styleData.flags |= LANDMINE_OUTLINE;
    }
}
