import type TankBody from "../diepcustom/src/Entity/Tank/TankBody";
import type ObjectEntity from "../diepcustom/src/Entity/Object";
import type { Entity } from "../diepcustom/src/Native/Entity";

// An additional bit in the existing style varint. Older clients still get
// the distance-dependent opacity, even if they don't draw the outline.
export const LANDMINE_OUTLINE = 1 << 8;
const DETECTION_RADIUS = 600;
const SPEED_MULTIPLIER = 1.2;

/** The same visibility test for a camera, a bot observation and automatic targeting. */
export function opacityFor(target: ObjectEntity, viewer: Entity | null): number {
    const style = target.styleData.values;
    if (!(style.flags & LANDMINE_OUTLINE)) return style.opacity;
    if (target === viewer) return 0.25;
    if (!viewer?.positionData || !viewer.hash || !("isPhysical" in viewer && viewer.isPhysical) ||
        (viewer.healthData && viewer.healthData.values.health <= 0) ||
        viewer.relationsData?.values.team === target.relationsData.values.team) return 0;
    const a = target.positionData.values, b = viewer.positionData.values;
    return 0.35 * Math.max(0, 1 - Math.hypot(a.x - b.x, a.y - b.y) / DETECTION_RADIUS);
}

/** One instance per Landmine body. All durations use the server's simulation clock. */
export class LandmineCloak {
    private started = -1;
    private readyAt = 0;
    private damage = 0;
    private damageLimit = 0;
    private held = false;

    constructor(private readonly tps: number) {}

    get active(): boolean { return this.started >= 0; }
    get speed(): number { return this.active ? SPEED_MULTIPLIER : 1; }

    damageTaken(tank: TankBody, amount: number): void {
        if (!this.active || amount <= 0) return;
        this.damage += amount;
        if (this.damage > this.damageLimit) this.end(tank);
    }

    end(tank: TankBody, notify = true): void {
        if (!this.active) return;
        this.started = -1;
        this.readyAt = tank.game.tick + 30 * this.tps;
        tank.styleData.flags &= ~LANDMINE_OUTLINE;
        tank.styleData.opacity = 1;
        tank.calculateStatData();
        if (notify && !tank.inputs.deleted && tank.healthData.values.health > 0) {
            tank.cameraEntity.getClient()?.notify("Cloak ended. Ready in 30s.", 0x000000, 2000);
        }
    }

    update(tank: TankBody, held: boolean): void {
        const tick = tank.game.tick;
        const pressed = held && !this.held;
        this.held = held;
        if (this.active && (!held || tick - this.started >= 20 * this.tps)) {
            this.end(tank);
            return;
        }
        if (!this.active) {
            if (tick < this.readyAt) {
                if (pressed) {
                    const seconds = Math.ceil((this.readyAt - tick) / this.tps);
                    tank.cameraEntity.getClient()?.notify(`Cloak ready in ${seconds}s.`, 0x000000, 1200, "landmine");
                }
                return;
            }
            if (this.readyAt) {
                this.readyAt = 0;
                if (!held) tank.cameraEntity.getClient()?.notify("Cloak ready.", 0x000000, 1500);
            }
            if (!held) return;
            this.started = tick;
            this.damage = 0;
            this.damageLimit = tank.healthData.values.maxHealth / 10;
            tank.calculateStatData();
        }
        const elapsed = tick - this.started;
        tank.styleData.opacity = Math.max(0, 1 - elapsed / (2 * this.tps));
        if (tank.styleData.values.opacity === 0) tank.styleData.flags |= LANDMINE_OUTLINE;
    }
}
