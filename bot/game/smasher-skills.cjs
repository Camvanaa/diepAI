// Embedded by pack-server.mjs in both server bundles. Timers use simulation ticks.
module.exports = function installSmasherSkills({ Entity, TankBody, tps }) {
    const ACCELERATION = 1, HEALTH_REGEN = 7;
    // Preserve the existing health flags. Bits 2-3 select a gauge, 4-11 encode
    // its fill, and 12-19 carry the nearest Landmine warning independently.
    const ENERGY = 4, SHIELD = 8, GAUGE_MASK = 0xffc, WARNING_MASK = 0xff000;
    function gauge(tank, type, fill) {
        const health = tank.healthData;
        const amount = Math.round(Math.max(0, Math.min(1, fill)) * 255);
        health.flags = (health.values.flags & ~GAUGE_MASK) | type | (amount << 4);
    }

    class SpikeEnergy {
        charge = 1;
        active = false;
        emptyAt = null;
        mustRelease = false;

        stats(tank) {
            const points = tank.cameraEntity.cameraData.values.statLevels.values;
            this.duration = Math.round((1.25 + points[ACCELERATION] * 0.25) * tps);
            this.cooldown = Math.max(0, 20 - 2 * points[HEALTH_REGEN]) * tps;
            // The engine has just recomputed both values from the current build.
            if (this.active) {
                tank.cameraEntity.cameraData.movementSpeed *= 1.3;
                tank.damagePerTick *= 2;
            }
            for (const guard of tank.children) {
                if (guard.radiansPerTick != null) guard.radiansPerTick = 0.17 * (this.active ? 1.3 : 1);
            }
            gauge(tank, ENERGY, this.charge);
        }

        tick(tank, tick) {
            const held = !tank.inputs.deleted && tank.inputs.attemptingRepel();
            // Don't repeatedly consume the first tick of a new charge while held.
            if (!held) this.mustRelease = false;
            const active = held && !this.mustRelease && this.charge > 0;
            if (active) {
                this.emptyAt = null;
                this.charge -= 1 / this.duration;
                if (this.charge < 1e-9) {
                    this.charge = 0;
                    this.emptyAt = tick;
                    this.mustRelease = true;
                }
            } else if (this.emptyAt === null || tick - this.emptyAt > this.cooldown) {
                this.emptyAt = null;
                this.charge += 1 / (3 * tps);
                if (this.charge >= 1 - 1e-9) this.charge = 1;
            }
            if (active !== this.active) {
                this.active = active;
                tank.calculateStatData();
            } else gauge(tank, ENERGY, this.charge);
        }
    }

    class MegaShield {
        shield = 0;
        constructor(tick) { this.next = tick + 15 * tps; }

        stats(tank) {
            const points = tank.cameraEntity.cameraData.values.statLevels.values[HEALTH_REGEN];
            this.capacity = tank.healthData.values.maxHealth;
            this.gain = this.capacity * (8 + 3 * points) / 100;
            this.shield = Math.min(this.shield, this.capacity);
            gauge(tank, SHIELD, this.shield / this.capacity);
        }

        tick(tank, tick) {
            if (tick < this.next) return;
            this.next = tick + 15 * tps;
            this.shield = Math.min(this.capacity, this.shield + this.gain);
            gauge(tank, SHIELD, this.shield / this.capacity);
        }

        absorb(tank, damage) {
            const blocked = Math.min(this.shield, damage);
            this.shield -= blocked;
            gauge(tank, SHIELD, this.shield / this.capacity);
            return damage - blocked;
        }
    }

    function setClass(tank) {
        const old = tank.smasherSkill;
        if (tank.definition.name === "Spike") {
            tank.smasherSkill = old instanceof SpikeEnergy ? old : new SpikeEnergy();
        } else if (tank.definition.name === "Mega Smasher") {
            tank.smasherSkill = old instanceof MegaShield ? old : new MegaShield(tank.game.tick);
        } else if (old) {
            tank.smasherSkill = null;
            gauge(tank, 0, 0);
        }
    }

    // Client inputs are available before collisions. Apply bonuses here so the
    // very first contact and the visual rotation use the same acceleration tick.
    function beforeCollisions(manager, tick) {
        for (const id of manager.cameras) {
            const tank = manager.inner[id].cameraData.values.player;
            if (tank?.smasherSkill && tank.cameraEntity.id === id && Entity.exists(tank) && tank.healthData.values.health > 0 && !tank.deletionAnimation) {
                tank.smasherSkill.tick(tank, tick);
            }
        }
    }

    // Resolve once after movement and cloak changes, before any camera sends
    // packets. Spectators see the warning on the threatened tank, not a mine location.
    function warnings(manager) {
        const mines = [];
        const present = tank => TankBody.isTank(tank) && tank.isPhysical && !tank.deletionAnimation &&
            tank.healthData.values.health > 0 && !tank.inputs.deleted;
        for (const id of manager.cameras) {
            const tank = manager.inner[id].cameraData.values.player;
            if (tank?.cloak?.warningRadius && present(tank)) mines.push(tank);
        }
        for (const id of manager.cameras) {
            const tank = manager.inner[id].cameraData.values.player;
            if (!tank?.healthData) continue;
            const health = tank.healthData;
            if (!mines.length && !(health.values.flags & WARNING_MASK)) continue;
            let strength = 0;
            if (present(tank)) {
                const pos = tank.positionData.values;
                for (const mine of mines) {
                    if (mine.relationsData.values.team === tank.relationsData.values.team) continue;
                    const other = mine.positionData.values;
                    const distance = Math.hypot(pos.x - other.x, pos.y - other.y);
                    strength = Math.max(strength, 1 - distance / mine.cloak.warningRadius);
                }
            }
            health.flags = (health.values.flags & ~WARNING_MASK) | (Math.ceil(strength * 255) << 12);
        }
    }

    return { setClass, beforeCollisions, warnings };
};
