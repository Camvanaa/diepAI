import type TankBody from "../diepcustom/src/Entity/Tank/TankBody";
import { AIState } from "../diepcustom/src/Entity/AI";
import type ObjectEntity from "../diepcustom/src/Entity/Object";
import type { Entity } from "../diepcustom/src/Native/Entity";

// An additional bit in the existing style varint. Older clients still get
// the distance-dependent opacity, even if they don't draw the outline.
export const LANDMINE_OUTLINE = 1 << 8;
export const STALKER_SLOWED = 1 << 9;
const DETECTION_RADIUS = 600;
const LANDMINE_FADE_SECONDS = 2;
const CLOAK_FADE_SECONDS = 1.5;
const CLOAK_SECONDS = 20;
const COOLDOWN_SECONDS = 30;
const STALKER_SHOTS = 3;
const STALKER_DAMAGE = 1.5;
const STALKER_SLOW_PERCENT = 25;
const STALKER_SLOW_SECONDS = 8;
const MANAGER_DRONES = 6;
export const SPECIAL_ACTION = 1 << 12;

/** Cameras and bot observations can still see the fade and a nearby Landmine outline. */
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

/** Automatic weapons lose the lock at activation, even while the tank is fading. */
export function hiddenFromAutoAim(target: ObjectEntity, _viewer: ObjectEntity): boolean {
    return !!(target as TankBody).cloak?.active;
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
    get warningRadius(): number {
        return this.active && this.tank.definition.name === "Landmine" ? DETECTION_RADIUS : 0;
    }
    get slowed(): boolean {
        return this.tank.definition.name === "Stalker" && this.tank.game.tick < this.slowedUntil;
    }
    get speed(): number {
        if (this.active) return this.tank.definition.name === "Landmine" ? 1.2 : 0.7;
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
        tank.calculateStatData();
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
        const duration = CLOAK_SECONDS * this.tps;
        const input = tank.inputs as typeof tank.inputs & { actionPress?: number };
        const pressed = held && (!this.held || !!((input.actionPress ?? 0) & (manager ? SPECIAL_ACTION : 128)));
        this.held = held;
        if (this.active && (tick - this.started >= duration || (pressed && !manager))) {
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
            // Weapons tick before the next AI scan. Clear queued fire and steering
            // now so a later weapon in this same tick cannot follow a stale lock.
            for (const ai of tank.game.entities.AIs) {
                if (ai.target !== tank || ai.state === AIState.possessed) continue;
                ai.target = null;
                ai.state = AIState.idle;
                ai.inputs.flags = 0;
                ai.inputs.movement.set({ x: 0, y: 0 });
            }
            this.shots = 0;
            this.damage = 0;
            this.damageLimit = tank.healthData.values.maxHealth / 5;
            tank.calculateStatData();
        }
        const elapsed = tick - this.started;
        // At 25 Hz the last tick within 1.5 seconds is tick 37.
        const fadeTicks = Math.floor((landmine ? LANDMINE_FADE_SECONDS : CLOAK_FADE_SECONDS) * this.tps);
        tank.styleData.opacity = Math.max(0, 1 - elapsed / fadeTicks);
        if (landmine && tank.styleData.values.opacity === 0) tank.styleData.flags |= LANDMINE_OUTLINE;
    }
}
