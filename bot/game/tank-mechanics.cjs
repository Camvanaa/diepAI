// Game-only adaptations of the new Camvanaa tank mechanics to the deployed
// engine. The pack is not loaded into any training or evaluation worker.
module.exports = function installTankMechanics({ Addon, AddonById, AI, AutoTurret, AutoTurretMiniDefinition,
    Barrel, Bullet, ClientCamera, ColorsHexCode, Drone, Entity, Flame, Inputs, LivingEntity, ObjectEntity, TankBody, Trap }) {
    const BORDER = 0, TANK = 2, ENEMY = 15, POISON = 7, FROST = 19, POISON_GLOW = 20;
    const VISIBLE = 1, DRAW_FIRST = 8, STAR = 16, NO_DAMAGE_FLASH = 128, TRAPEZOID = 1;
    const LEFT_CLICK = 1, DAMAGE = 2, PENETRATION = 3;
    const DISABLE_AUTO_TARGET = 1 << 13; // Native InputFlags.disableAutoTarget (N)
    const HIDDEN_HEALTHBAR = 1, ALWAYS_SHOW_HEALTHBAR = 2; // HealthFlags in the Native client.
    const SMASHER_ROTATION = 0.1; // Radians per tick, matching SmasherAddon in Addons.ts.
    const STAR_CLAIM = 1 << 10; // StyleFlags.starClaim in the Native client.
    const CELL = 1 << 11; // The next 16 style bits briefly identify the cell that divided.
    const NO_OWN_TEAM_COLLISION = 8, CAN_ESCAPE_ARENA = 256;
    const TAU = 2 * Math.PI;
    const EMBER = 21, BLASTER_CORE = 22, BLASTER_SEAM = 23;
    const EMBER_SCALES = [1, 0.6, 0.8, 0.45];
    ColorsHexCode[FROST] = 0xa5f2f3;
    ColorsHexCode[POISON_GLOW] = 0x95ff2e;
    ColorsHexCode[EMBER] = 0xff852e;
    ColorsHexCode[BLASTER_CORE] = 0xd32b34;
    ColorsHexCode[BLASTER_SEAM] = 0x253942;
    ColorsHexCode[24] = 0x5746dc; // 4v4 indigo camp
    ColorsHexCode[25] = 0xff8c28; // 4v4 orange camp
    ColorsHexCode[26] = 0x67777a; // 4v4 maze stone

    class MegaSmasherArmor extends Addon {
        constructor(owner) {
            super(owner);
            this.createGuard(6, 1.5, 0, SMASHER_ROTATION);
        }
    }
    class CellArmor extends Addon {
        constructor(owner) {
            super(owner);
            for (const step of [0, 1, 2, 3, 4, 6]) this.createGuard(6, 1.15, step * Math.PI / 12, 0.1);
        }
    }
    class TwinAutoTurret extends AutoTurret {
        constructor(owner) {
            const barrel = ({ offset, delay, damage }) => ({
                ...AutoTurretMiniDefinition,
                size: 45,
                width: 21,
                offset,
                delay,
                reload: 0.5,
                bullet: {
                    ...AutoTurretMiniDefinition.bullet,
                    health: 0.65,
                    damage,
                    speed: 2.5,
                },
            });
            super(owner, barrel({ offset: -12, delay: 0, damage: 0.5 }));
            // Both barrels inherit the same mount angle, target and trigger.
            this.second = new Barrel(this, barrel({ offset: 12, delay: 0.25, damage: 0.4 }));
            this.second.physicsData.values.flags = this.turret.physicsData.values.flags;
        }
        tick(now) {
            super.tick(now);
            this.second.calculateStatData();
        }
    }
    class TwinSmasherTurret extends Addon {
        constructor(owner) {
            super(owner);
            this.createGuard(6, 1.15, 0, SMASHER_ROTATION);
            new TwinAutoTurret(owner);
        }
    }
    // The standard launcher creates one muzzle behind the active barrel.
    // Keep its dimensions but give Glider a straight, narrow tip.
    class GliderLauncher extends AddonById.launcher {
        constructor(owner) {
            super(owner);
            const muzzle = owner.children.at(-1);
            muzzle.physicsData.values.flags &= ~TRAPEZOID;
        }
    }
    class StarBase extends Addon {
        constructor(owner) {
            super(owner);
            const step = SMASHER_ROTATION / 2;
            for (let i = 0; i < 3; i++) {
                this.createGuard(5, 1.37, i * Math.PI * 2 / 15, step * (3 - i));
            }
        }
    }
    // The leading barrel's reload progress is rescaled by the engine on every stat change.
    // Keep the selected mode separate from the volley already in flight.
    const SPECIAL = 1 << 12, RIGHT = 1 << 7;
    class PredatorControls extends Addon {
        constructor(owner) {
            super(owner);
            const [lead, ...followers] = owner.barrels;
            this.burst = owner.barrels.map(b => b.definition);
            this.stack = this.burst.map((barrel, i) => ({
                ...barrel,
                delay: 0,
                reload: barrel.stackReload ?? barrel.reload,
                // Bullet adds distance in world units, after scaling the barrel length.
                get distance() {
                    return lead.physicsData.values.size - owner.barrels[i].physicsData.values.size;
                },
                bullet: {
                    ...barrel.bullet,
                    speed: 1.4,
                    scatterRate: 0,
                },
            }));
            this.selected = this.burst;
            this.next = owner.barrels.length;
            this.previous = 0;
            this.scoped = false;
            lead.predator = this;
            lead.shootCycle.tick = () => this.tick();
            // One trigger schedules all three barrels, including the two delayed shots.
            for (const b of followers) b.shootCycle.tick = () => {};
        }
        tick() {
            const { inputs, barrels, cameraEntity } = this.owner;
            if (inputs.deleted) return;
            const pressed = inputs.flags & (~this.previous | (inputs.actionPress ?? 0));
            this.previous = inputs.flags;
            if (pressed & RIGHT) this.scoped = !this.scoped;
            if (pressed & SPECIAL) {
                this.selected = this.selected === this.burst ? this.stack : this.burst;
                const mode = this.selected === this.stack ? "Stacked shot (1.4x)" : "Three-shot burst (1.6x, +15% reload speed)";
                cameraEntity.getClient()?.notify(mode, 0x000000, 1800, "predator-mode");
            }
            const lead = barrels[0], cycle = lead.shootCycle;
            // Rescaling a full cycle on a Reload upgrade can round just below 100%.
            if (cycle.pos + 1e-9 >= cycle.reloadTime) {
                cycle.pos = cycle.reloadTime;
                if (!lead.attemptingShot) return;
                cycle.pos = this.next = 0;
                for (let i = 0; i < barrels.length; i++) {
                    const b = barrels[i];
                    if (b.definition === this.selected[i]) continue;
                    b.definition = this.selected[i];
                    b.calculateStatData();
                }
            }
            while (this.next < barrels.length && cycle.pos >= barrels[this.next].definition.delay * cycle.reloadTime) {
                barrels[this.next++].shoot();
            }
            cycle.pos++;
        }
    }
    // Scripted players still supply continuous zoom commands.
    function zoomActive(tank) {
        const controls = tank.barrels[0]?.predator;
        return controls && tank.cameraEntity.getClient() ? controls.scoped : !!(tank.inputs.flags & RIGHT);
    }
    Object.assign(AddonById, { predator: PredatorControls, star: StarBase, gliderLauncher: GliderLauncher,
        megasmasher: MegaSmasherArmor, cell: CellArmor, autotwinsmasher: TwinSmasherTurret });

    // Install effects on the hit entity only. Use simulation ticks rather than a
    // timer per projectile; invisible spectators and spawn protection are respected.
    const effects = new WeakMap();
    function syncPoisonGlow(target, state) {
        const body = target.styleData.values, geometry = target.physicsData.values;
        if (!state.poison.size || target.healthData.values.health <= 0 || target.deletionAnimation ||
            !target.damageReduction || !(body.flags & VISIBLE) || body.opacity <= .01 || geometry.sides <= 0) {
            if (state.glow?.hash) state.glow.destroy(false);
            state.glow = null;
            return;
        }
        // A normal child is culled and deleted with the victim, and the pinned renderer already draws
        // it in the right place. Non-physical: it cannot collide, affect AI, or reveal a map marker.
        if (!state.glow?.hash) {
            const glow = state.glow = new ObjectEntity(target.game);
            glow.isPhysical = false;
            glow.setParent(target);
            glow.styleData.values.color = POISON_GLOW;
            glow.styleData.values.borderWidth = 2;
            glow.styleData.values.zIndex = 0;
        }
        const glow = state.glow;
        const spread = Math.min(11, Math.max(4, geometry.size * .14)) + body.borderWidth * .5;
        glow.styleData.flags = VISIBLE | DRAW_FIRST | NO_DAMAGE_FLASH | (body.flags & STAR);
        glow.styleData.opacity = Math.min(1, body.opacity) * .82;
        glow.physicsData.flags = geometry.flags & TRAPEZOID;
        glow.physicsData.sides = geometry.sides;
        glow.physicsData.size = geometry.size + (geometry.sides === 1 ? spread : geometry.sides === 2 ? 2 * spread : Math.SQRT1_2 * spread);
        if (geometry.sides === 2) glow.physicsData.width = geometry.width + 2 * spread;
        let remaining = 0;
        for (const effect of state.poison.values()) {
            // Damage applies only for start < tick < until. This tick's damage is already
            // accounted for by the time the snapshot is sent.
            const ticksLeft = effect.until - Math.max(target.game.tick, effect.start) - 1;
            if (ticksLeft > 0) remaining += ticksLeft * effect.damage;
        }
        // Reserved negative value on this non-physical child only. Old rings have a
        // non-negative push factor and the pinned renderer ignores this field for drawing.
        glow.physicsData.pushFactor = -Math.max(0, remaining * target.damageReduction - (target.smasherSkill?.shield ?? 0));
    }

    class BurningFlame extends Flame {
        constructor(barrel, tank, definition, angle) {
            super(barrel, tank, definition, angle);
            const settings = barrel.definition.bullet;
            const durationPoints = tank.cameraEntity.cameraData.values.statLevels.values[PENETRATION];
            this.hits = new WeakSet();
            this.peakDamage = this.damagePerTick;
            this.burnDamage = this.peakDamage / settings.damage * settings.burnDamage;
            this.burnDuration = settings.burnDuration + durationPoints * settings.burnPerPoint;
            this.muzzleX = this.positionData.values.x;
            this.muzzleY = this.positionData.values.y;

            // Impulse on tick 1, movement from tick 2, collisions before movement.
            // With 10% drag, n free steps cover speed * (1 - 0.9^n) / 0.1.
            // Sustain a little thrust after launch to extend that distance while
            // preserving muzzle speed, lifetime and the original fade.
            const steps = this.lifeLength - 2;
            const coast = (1 - 0.9 ** steps) / 0.1;
            this.range = this.baseSpeed * coast * settings.rangeFactor;
            this.sustain = (this.range - this.baseSpeed * coast) / (steps - coast);
            this.falloff = 1 - settings.endDamageRatio;
        }
        tick(now) {
            super.tick(now);
            if (now === this.spawnTick + 1) this.baseAccel = this.sustain;
            const { x, y } = this.positionData.values;
            const distance = Math.hypot(x - this.muzzleX, y - this.muzzleY);
            this.damagePerTick = this.peakDamage * (1 - this.falloff * Math.min(1, distance / this.range));
        }
        tankPackHit(target) {
            if (this.hits.has(target) || !alive(target) || !target.damageReduction) return;
            this.hits.add(target);
            const state = effectsFor(target), now = this.game.tick;
            const until = now + this.burnDuration;
            if (state.burn) {
                state.burn.until = until;
                return;
            }
            const interval = this.barrelEntity.definition.bullet.burnInterval;
            const teamColor = this.relationsData.values.team?.teamData?.values.teamColor;
            state.burn = {
                source: this, damage: this.burnDamage, until, start: now, interval, next: now + interval,
                size: this.physicsData.values.size * 0.8, color: teamColor ?? EMBER, embers: [],
            };
        }
    }

    // Reuse four non-physical children. They inherit the victim's visibility and
    // are rendered as ordinary squares by both clients.
    function updateBurn(target, state, now) {
        const burn = state.burn;
        if (now >= burn.next && burn.next <= burn.until) {
            burn.next += burn.interval;
            if (alive(target) && target.damageReduction) {
                target.receiveDamage(burn.source, burn.damage * target.damageReduction, false);
            }
        }
        const finished = now >= burn.until || !alive(target);
        const body = target.styleData.values;
        if (finished || !target.damageReduction || !(body.flags & VISIBLE) || body.opacity <= 0 || target.cloak?.active) {
            for (const ember of burn.embers) if (ember.hash) ember.destroy(false);
            burn.embers.length = 0;
            if (finished) state.burn = null;
            return;
        }
        const radius = target.physicsData.values.size;
        for (let i = 0; i < 4; i++) {
            let ember = burn.embers[i];
            if (!ember?.hash) {
                ember = burn.embers[i] = new ObjectEntity(target.game);
                ember.setParent(target);
                ember.physicsData.values.sides = 4;
                ember.styleData.values.flags = VISIBLE | DRAW_FIRST | NO_DAMAGE_FLASH;
                ember.styleData.values.color = burn.color;
                ember.styleData.values.borderWidth = 2;
            }
            // Stagger launches and rotate the emission angle between waves.
            const age = now - burn.start - i * 3;
            const t = Math.max(0, age % 20) / 19;
            const angle = i * Math.PI / 2 + Math.floor(age / 20) * 2.4 - target.positionData.values.angle;
            const distance = radius * 0.75 + (radius * 0.55 + 3 * burn.size) * t;
            ember.physicsData.size = burn.size * EMBER_SCALES[i];
            ember.positionData.x = Math.cos(angle) * distance;
            ember.positionData.y = Math.sin(angle) * distance;
            ember.positionData.angle = angle + t * Math.PI;
            ember.styleData.opacity = Math.min(1, 5 * t, 1.8 * (1 - t), (burn.until - now) / 5);
        }
    }

    function effectsFor(target) {
        let state = effects.get(target);
        if (state) return state;
        const tank = TankBody.isTank(target), physics = target.applyPhysics, tick = target.tick;
        state = { poison: new Map(), frost: new Map(), slow: 1, glow: null, burn: null };
        effects.set(target, state);
        target.applyPhysics = function () {
            const now = this.game.tick;
            for (const [source, effect] of state.poison) {
                if (now >= effect.until) state.poison.delete(source);
                else if (effect.start < now && this.healthData.values.health > 0 && this.damageReduction) {
                    this.receiveDamage(source, effect.damage * this.damageReduction, false);
                }
            }
            if (state.burn) updateBurn(this, state, now);
            syncPoisonGlow(this, state);
            let slow = 0;
            for (const [source, effect] of state.frost) {
                if (now >= effect.until) state.frost.delete(source);
                else slow += effect.ratio;
            }
            state.slow = 1 - Math.min(slow, 0.9);
            if ((!state.burn && !state.poison.size && !state.frost.size) || this.healthData.values.health <= 0) {
                effects.delete(this);
                this.applyPhysics = physics;
                if (tank) this.tick = tick;
                return physics.call(this);
            }
            // Projectiles/shapes travel a shorter distance this tick without
            // permanently rewriting their velocity or acceleration stats.
            if (!tank && state.slow < 1) {
                this.velocity.magnitude *= state.slow;
                try { return physics.call(this); }
                finally { this.velocity.magnitude /= state.slow; }
            }
            return physics.call(this);
        };
        if (tank) target.tick = function (now) {
            if (state.slow === 1) return tick.call(this, now);
            const camera = this.cameraEntity.cameraData.values;
            const speed = camera.movementSpeed;
            camera.movementSpeed *= state.slow;
            try { return tick.call(this, now); }
            finally { camera.movementSpeed = speed; }
        };
        return state;
    }

    function attachStatus(projectile, b, stats) {
        const poison = b.type === "poison" || b.type === "poisondrone";
        projectile.styleData.values.color = poison ? POISON : FROST;
        const hit = new WeakSet();
        projectile.tankPackHit = (target) => {
            if (hit.has(target) || target.healthData.values.health <= 0 || !target.damageReduction) return;
            hit.add(target);
            const now = projectile.game.tick;
            if (poison) {
                // Convert the original 60 Hz poison to this server's 25 Hz tick rate.
                const damage = b.poisonDamage * (1 + stats[DAMAGE] * 0.42857) * (60 / 25);
                const until = now + Math.ceil(b.poisonDuration * (1 + stats[PENETRATION] * 0.75));
                const state = effectsFor(target);
                state.poison.set(projectile, { start: now, until, damage });
                syncPoisonGlow(target, state);
            } else effectsFor(target).frost.set(projectile, { until: now + b.slowDuration, ratio: b.slowRatio });
        };
    }

    class StatusRound extends Bullet {
        constructor(barrel, tank, definition, angle) {
            super(barrel, tank, definition, angle);
            attachStatus(this, barrel.definition.bullet, tank.cameraEntity.cameraData.statLevels.values);
        }
    }

    // A hit absorbed by a shield still applies its on-hit effects.
    const effectiveHealth = entity => entity.healthData.values.health + (entity.smasherSkill?.shield ?? 0);
    function statusCollision(a, b) {
        const hpA = effectiveHealth(a), hpB = effectiveHealth(b);
        LivingEntity.handleCollision(a, b);
        if (effectiveHealth(b) < hpB) a.tankPackHit?.(b);
        if (effectiveHealth(a) < hpA) b.tankPackHit?.(a);
        if (a.game.gamemode === "4v4") {
            if (effectiveHealth(b) < hpB) a.game.arena.orangeHit(a, b);
            if (effectiveHealth(a) < hpA) b.game.arena.orangeHit(b, a);
        }
    }

    // Each side of a Plaguebringer carrier has its own non-refilling magazine.
    const launcherScale = 0.9;
    const poisonLauncher = {
        offset: 0,
        size: 85 * launcherScale,
        width: 50.4 * launcherScale,
        delay: 0,
        reload: 1,
        recoil: 0,
        isTrapezoid: true,
        trapezoidDirection: 0,
        addon: null,
        droneCount: 4,
        canControlDrones: true,
        bullet: {
            type: "poisondrone",
            health: 2,
            damage: 0.01,
            speed: 0.8,
            scatterRate: 1,
            lifeLength: -1,
            sizeRatio: 1 / launcherScale, // Keep drone size independent of the narrower muzzle.
            absorbtionFactor: 1,
            pushFactor: 1,
            poisonDamage: 0.0015,
            poisonDuration: 30,
        },
    };

    // Tyrant rocket drone's rear thruster
    const thruster = {
        angle: Math.PI,
        offset: 0,
        size: 70,
        width: 50,
        delay: 0,
        reload: 0.15,
        recoil: 3.5,
        isTrapezoid: true,
        trapezoidDirection: 0,
        addon: null,
        bullet: {
            type: "drone",
            health: 0.3,
            damage: 0.6,
            speed: 1,
            scatterRate: 5,
            lifeLength: 0.2,
            sizeRatio: 0.6,
            absorbtionFactor: 0.1,
        },
    };

    const alive = (tank) => Entity.exists(tank) && !tank.deletionAnimation && tank.healthData.values.health > 0;
    // A player can be human or bot controlled. Arena tanks such as Dominators
    // have their own AI and stay in the ordinary target pool.
    const isPlayer = entity => TankBody.isTank(entity) && !entity.ai &&
        entity.cameraEntity.cameraData.values.player === entity;
    const isLiveTarget = entity => entity.healthData && alive(entity) && entity.styleData.values.opacity > 0;
    function suspendTargeting(ai) {
        // Rotating mounts share their root's inputs. A drone can launch other drones.
        let tank = ai.owner.rootParent;
        while (tank instanceof Drone) tank = tank.tank;
        if (!(tank.inputs?.flags & DISABLE_AUTO_TARGET)) return false;
        if (ai.target) {
            ai.target = null;
            ai.state = 0; // AIState.idle
            ai.inputs.flags = 0;
            ai.inputs.movement.set({ x: 0, y: 0 });
        }
        return true;
    }

    // Match the horizontal half-extent used for mouse coordinates in Client.ts.
    function halfViewWidth(owner) {
        return 960 / owner.cameraEntity.cameraData.values.FOV;
    }

    function inWeaponRange(ai, dx, dy) {
        return ai.squareView ? Math.max(Math.abs(dx), Math.abs(dy)) < ai.viewRange
            : dx * dx + dy * dy < ai.viewRange ** 2;
    }

    function canTrack(ai, entity) {
        if (!isLiveTarget(entity) || !entity.isPhysical || !entity.physicsData.values.sides ||
            entity.relationsData.values.team === ai.owner.relationsData.values.team) return false;
        const from = ai.owner.rootParent.positionData.values, to = entity.positionData.values;
        return inWeaponRange(ai, to.x - from.x, to.y - from.y) && ai.targetFilter(to);
    }

    function aimTurret(ai, target) {
        const mount = ai.owner, gun = mount.turret, speed = gun.bulletAccel;
        if (!ai.doAimPrediction || !(speed > 0)) return ai.aimAtTarget();
        const muzzle = mount.getWorldPosition(), carrier = mount.rootParent.velocity;
        const goal = target.positionData.values, v = target.velocity;
        // The mount moves once before firing. The shell then gains its launch
        // impulse on the following tick and sheds 10% of the excess each step.
        const dx = goal.x - muzzle.x - carrier.x, dy = goal.y - muzzle.y - carrier.y;
        const length = gun.physicsData.values.size;
        const boost = 30 - gun.definition.bullet.scatterRate / 2;
        const limit = gun.definition.bullet.lifeLength * 75;
        let flight = Math.max(0, (Math.hypot(dx, dy) - length) / speed);
        for (let i = 0; i < 4; i++) {
            const time = flight + 2;
            const distance = Math.hypot(dx + v.x * time, dy + v.y * time) - length;
            const drag = 0.9 ** flight;
            const error = distance - speed * flight - boost * 10 * (1 - drag);
            flight = Math.max(0, Math.min(limit, flight + error / (speed + boost * drag)));
        }
        const aim = { x: goal.x + v.x * (flight + 2), y: goal.y + v.y * (flight + 2) };
        ai.inputs.mouse.set(ai.targetFilter(aim) ? aim : goal);
    }

    function aimDrone(ai, target) {
        const drone = ai.owner, pos = drone.positionData.values, goal = target.positionData.values;
        // Minions aim a gun while strafing. Contact drones
        // steer the hull itself, which retains 90% of its velocity each tick.
        const gun = !drone.usePosAngle && drone.minionBarrel;
        const speed = gun ? gun.bulletAccel : ai.aimSpeed;
        if (!(speed > 0)) return ai.aimAtTarget();
        const dx = goal.x - pos.x, dy = goal.y - pos.y;
        let ticks = 1 + Math.hypot(dx, dy) / speed;
        let x, y;
        // Refine the arrival time and cap extrapolation at 0.8 s. The next
        // physics step happens before the drone can steer toward this point.
        for (let i = 0; i < 3; i++) {
            ticks = Math.min(ticks, 20);
            const drift = gun ? 1 : (1 - 0.9 ** ticks) * 10;
            x = dx + target.velocity.x * ticks - drone.velocity.x * drift;
            y = dy + target.velocity.y * ticks - drone.velocity.y * drift;
            ticks = drift + Math.hypot(x, y) / speed;
        }
        ai.inputs.mouse.set({ x: pos.x + drone.velocity.x + x, y: pos.y + drone.velocity.y + y });
        ai.inputs.movement.magnitude = 1;
        ai.inputs.movement.angle = Math.atan2(y, x);
    }

    function onlyTanks(drone, range) {
        drone.ai.viewRange = range;
        drone.ai.targetFilter = pos => !!drone.game.entities.collisionManager.getFirstMatch(pos.x, pos.y, 1, 1,
            entity => entity.positionData.values === pos && TankBody.isTank(entity));
    }

    class ArmedDrone extends Drone {
        constructor(barrel, tank, definition, angle) {
            super(barrel, tank, definition, angle);
            this.rocket = true;
            this.cameraEntity = tank.cameraEntity;
            this.inputs = new Inputs();
            this.reloadTime = tank.reloadTime;
            onlyTanks(this, 1250 * tank.scaleFactor);
            this.scaleFactor = this.physicsData.values.size / 50;
            this.weapon = new Barrel(this, thruster);
            this.weapon.styleData.values.color = this.styleData.values.color;
        }
        tickMixin(tick) {
            this.reloadTime = this.tank.reloadTime;
            this.weapon.calculateStatData();
            this.inputs.flags = tick - this.spawnTick >= this.reloadTime ? LEFT_CLICK : 0;
            super.tickMixin(tick);
        }
    }

    class PoisonLauncher extends Barrel {
        launched = 0;
        tick(tick) {
            const carrier = this.tank;
            if (!carrier.deployed || carrier.inputs.deleted || this.launched >= this.definition.droneCount) return;
            this.calculateStatData();
            super.tick(tick);
        }
    }

    // Track the edge per projectile. A new projectile inherits the held button, while
    // actionPress preserves a release and re-press within one server tick.
    function rightPressed(projectile) {
        const inputs = projectile.tank.inputs;
        const held = inputs.attemptingRepel();
        const pressed = held && (!projectile.rightHeld || (inputs.actionPress & RIGHT));
        projectile.rightHeld = held;
        return !inputs.deleted && pressed;
    }

    class PlagueCarrier extends Drone {
        constructor(barrel, tank, definition, angle) {
            super(barrel, tank, definition, angle);
            this.canRepel = false;
            this.deployed = false;
            this.rightHeld = tank.inputs.attemptingRepel();
            this.cameraEntity = tank.cameraEntity;
            this.inputs = tank.inputs;
            this.reloadTime = tank.reloadTime;
            this.physicsData.values.sides = 4;
            this.physicsData.values.size *= 1.2;
            this.scaleFactor = this.physicsData.values.size / 50;
            this.launchers = Array.from({ length: 4 }, (_, i) =>
                new PoisonLauncher(this, { ...poisonLauncher, angle: i * Math.PI / 2 }));
        }
        checkDeployment() {
            if (this.deployed || this.deletionAnimation || this.game.tick === this.spawnTick || !rightPressed(this)) return;
            this.deployed = true;
            this.ai.target = null;
            this.ai.tick = () => {};
        }
        applyPhysics() {
            this.checkDeployment();
            // Clear momentum before movement, including knockback applied by this tick's collisions.
            if (this.deployed) this.velocity.set({ x: 0, y: 0 });
            super.applyPhysics();
        }
        tick(tick) {
            if (!Entity.exists(this.barrelEntity) || !alive(this.tank)) this.destroy();
            this.checkDeployment();
            if (!this.deployed && !this.deletionAnimation) return super.tick(tick);
            this.inputs = this.tank.inputs;
            this.reloadTime = this.tank.reloadTime;
            // Advance child barrels and death animation without steering or launch thrust.
            ObjectEntity.prototype.tick.call(this, tick);
        }
        checkExhausted() {
            if (alive(this) && this.launchers.every(gun => gun.launched === gun.definition.droneCount && !gun.droneCount)) {
                this.destroy();
            }
        }
    }

    class PoisonDrone extends Drone {
        constructor(launcher, carrier, angle) {
            super(launcher, carrier, carrier.tankDefinition, angle);
            // Drone sets a fixed push of 4 independently of its projectile definition.
            this.physicsData.values.pushFactor = launcher.definition.bullet.pushFactor;
            this.canRepel = false;
            this.launcher = launcher;
            ++launcher.launched;
            // Spawn at the carrier, but keep player controls, kill credit and lifetime
            // tied to the original tank even if the carrier is destroyed first.
            this.tank = this.relationsData.values.owner = carrier.tank;
            this.barrelEntity = carrier.barrelEntity;
            attachStatus(this, launcher.definition.bullet, this.tank.cameraEntity.cameraData.statLevels.values);
        }
        destroy(animate = true) {
            if (!this.hash) return;
            if (!this.deletionAnimation) {
                --this.launcher.droneCount;
                this.launcher.tank.checkExhausted();
            }
            // Only the sub-barrel owns a slot for this drone.
            Bullet.prototype.destroy.call(this, animate);
        }
    }

    // Five movement steps and one client interpolation tick span the 240 ms
    // division. Displace sideways independently of steering and knockback.
    const CELL_SPREAD_TICKS = 5;
    function spreadProgress(age) {
        const t = Math.min(1, age / CELL_SPREAD_TICKS);
        return t * t * (3 - 2 * t);
    }

    class SplittingCell extends Drone {
        constructor(barrel, tank, definition, angle, generation = 0, family = { live: 0 }) {
            super(barrel, tank, definition, angle);
            this.canRepel = false;
            this.rightHeld = tank.inputs.attemptingRepel();
            this.healthData.values.flags = ALWAYS_SHOW_HEALTHBAR;
            this.styleData.values.flags |= CELL;
            this.generation = generation;
            this.family = family;
            ++family.live;
            if (generation) --barrel.droneCount; // One barrel slot for the entire family.
            this.cameraEntity = tank.cameraEntity;
            this.inputs = this.ai.inputs;
            this.reloadTime = tank.reloadTime;
            this.physicsData.values.sides = 1;
            const ratio = barrel.definition.bullet.splitParams.sizeRatio ** generation;
            this.physicsData.values.size *= ratio;
            this.healthData.values.maxHealth = tank.healthData.values.maxHealth * 0.3 * ratio;
            this.healthData.values.health = this.healthData.values.maxHealth * (generation === 0 ? 0.3 : 1);
            this.damagePerTick = (20 + 6 * this.cameraEntity.cameraData.statLevels.values[5]) * 0.3 * ratio;
            this.baseAccel = this.cameraEntity.cameraData.values.movementSpeed * 10 * 0.9 ** generation;
            this.ai.aimSpeed = this.ai.movementSpeed = this.baseAccel;
            onlyTanks(this, 1250 * tank.scaleFactor);
            new CellArmor(this);
        }
        maintainVelocity(angle, speed) {
            // Track only propulsion so that a mouse turn never cancels a hit.
            if (this.spread) {
                this.spread.driveX += Math.cos(angle) * speed * 0.1;
                this.spread.driveY += Math.sin(angle) * speed * 0.1;
            }
            super.maintainVelocity(angle, speed);
        }
        applyPhysics() {
            if (this.spread && this.game.tick > this.spawnTick) {
                const spread = this.spread;
                let centerX = this.positionData.values.x, centerY = this.positionData.values.y;
                // A second division inherits the uncompleted part of the first
                // so the two pairs don't collapse into the same positions.
                for (let move = spread; move; move = move.previous) {
                    const age = this.game.tick - move.start;
                    const previous = spreadProgress(age - 1);
                    centerX -= move.x * previous;
                    centerY -= move.y * previous;
                    const step = spreadProgress(age) - previous;
                    this.positionData.x += move.x * step;
                    this.positionData.y += move.y * step;
                }
                // Move the pair's center from the first step. Read fresh input
                // before physics instead of waiting for the drone launch ramp.
                const inputs = this.tank.inputs;
                if (!inputs.deleted && inputs.attemptingShot()) {
                    const dx = inputs.mouse.x - centerX, dy = inputs.mouse.y - centerY;
                    const scale = Math.min(1, this.baseAccel / Math.max(1, Math.hypot(dx, dy)));
                    this.velocity.x += dx * scale - spread.driveX;
                    this.velocity.y += dy * scale - spread.driveY;
                    spread.driveX = dx * scale;
                    spread.driveY = dy * scale;
                }
                // Match ObjectEntity.applyPhysics drag. The last step hands
                // normal velocity back to the drone without stopping again.
                spread.driveX *= 0.9;
                spread.driveY *= 0.9;
                if (this.game.tick - this.spawnTick >= CELL_SPREAD_TICKS) {
                    this.spread = null;
                    this.physicsData.flags &= ~NO_OWN_TEAM_COLLISION;
                }
            }
            super.applyPhysics();
        }
        tick(tick) {
            if (!this.hash) return;
            // Entity ID reuse can give just one sibling a tick on creation.
            // Update its guards without applying an extra steering impulse.
            if (this.generation && tick === this.spawnTick) return ObjectEntity.prototype.tick.call(this, tick);
            if (this.generation && tick === this.spawnTick + 1) this.styleData.flags &= ~(0xffff << 12);
            if (tick > this.spawnTick && rightPressed(this) && alive(this) && this.canSplit()) {
                this.destroy();
                return;
            }
            super.tick(tick);
        }
        canSplit() {
            const barrel = this.barrelEntity;
            return Entity.exists(barrel) && alive(this.tank) &&
                this.generation < barrel.definition.bullet.splitParams.maxSplitCount;
        }
        destroy(animate = true) {
            if (!this.hash) return;
            const barrel = this.barrelEntity, p = barrel.definition.bullet.splitParams;
            if (animate && !this.deletionAnimation && this.canSplit()) {
                const { x, y, angle } = this.positionData.values;
                const inputs = this.tank.inputs;
                const dx = inputs.mouse.x - x, dy = inputs.mouse.y - y;
                const manual = inputs.attemptingShot() || inputs.attemptingRepel();
                const facing = manual && dx * dx + dy * dy > 1 ? Math.atan2(dy, dx) : angle;
                this.splitChildren = [];
                for (let i = 0; i < p.splitBulletCount; ++i) {
                    const child = new SplittingCell(barrel, this.tank, this.tankDefinition, facing, this.generation + 1, this.family);
                    child.styleData.values.flags |= (this.id + 1) << 12;
                    this.splitChildren.push(child);
                    child.positionData.values.x = x;
                    child.positionData.values.y = y;
                    child.baseSpeed = 0;
                    // Suppress random sibling knockback while their bodies overlap.
                    child.physicsData.values.flags |= NO_OWN_TEAM_COLLISION;
                    const side = 2 * i - (p.splitBulletCount - 1);
                    const offset = side * child.physicsData.values.size * p.spreadRadii[this.generation] * p.ejectionScale;
                    child.spread = {
                        start: this.game.tick, previous: this.spread,
                        driveX: 0, driveY: 0,
                        x: -Math.sin(facing) * offset, y: Math.cos(facing) * offset,
                    };
                }
                animate = false;
            }
            if (!animate && --this.family.live === 0) --barrel.droneCount;
            // Skip Drone's per-entity slot accounting for the split family.
            Bullet.prototype.destroy.call(this, animate);
        }
    }

    // The fixed rear guns push their own missile, leaving the firing tank's
    // recoil and aim independent of the missile after launch.
    class GliderMissile extends Bullet {
        constructor(barrel, tank, definition, angle) {
            super(barrel, tank, definition, angle);
            this.cameraEntity = tank.cameraEntity;
            this.reloadTime = tank.reloadTime;
            this.inputs = new Inputs();
            this.scaleFactor = this.physicsData.values.size / 50;
            this.guns = barrel.definition.bullet.barrels.map(config => {
                const gun = new Barrel(this, config);
                gun.styleData.values.color = this.styleData.values.color;
                return gun;
            });
        }
        tick(tick) {
            const age = tick - this.spawnTick;
            this.inputs.flags = age > 0 && age < this.lifeLength ? LEFT_CLICK : 0;
            this.reloadTime = this.tank.reloadTime;
            for (const gun of this.guns) gun.calculateStatData();
            super.tick(tick);
        }
    }

    const ABOVE_PARENT = 1 << 6;
    // Both clients draw these as children of the round, team-colored projectile.
    // Only the parent participates in collisions.
    function addBlasterShell(rocket) {
        const radius = rocket.physicsData.values.size;
        function strip(angle, distance, length, width, above) {
            const part = new ObjectEntity(rocket.game);
            part.setParent(rocket);
            const pose = part.positionData.values;
            pose.angle = angle;
            pose.x = Math.cos(angle) * distance * radius;
            pose.y = Math.sin(angle) * distance * radius;
            part.physicsData.values.sides = 2;
            part.physicsData.values.size = length * radius;
            part.physicsData.values.width = width;
            part.styleData.values.flags = VISIBLE | NO_DAMAGE_FLASH | (above ? ABOVE_PARENT : 0);
            part.styleData.values.color = above ? BLASTER_SEAM : BORDER;
            part.styleData.values.borderWidth = above ? 0 : radius * 0.09;
            part.styleData.values.opacity = above ? 0.7 : 1;
        }
        for (let i = 0; i < 3; i++) {
            const angle = i * TAU / 3;
            strip(angle, 0.94, 0.72, radius * 0.86, false); // Fins behind the shell
            strip(angle, 0.50, 1, rocket.styleData.values.borderWidth, true);
        }
        const dot = new ObjectEntity(rocket.game);
        dot.setParent(rocket);
        dot.physicsData.values.sides = 1;
        dot.physicsData.values.size = radius * 0.24;
        dot.styleData.values.flags = VISIBLE | ABOVE_PARENT | NO_DAMAGE_FLASH;
        dot.styleData.values.color = BLASTER_CORE;
        dot.styleData.values.borderWidth = radius * 0.09;
    }

    class TrapRocket extends Bullet {
        constructor(barrel, tank, definition, angle) {
            super(barrel, tank, definition, angle);
            // Normalise the finite geometric glide from the muzzle. Bullet
            // Speed shortens the flight without moving the final resting point.
            const reach = halfViewWidth(tank) * barrel.definition.bullet.viewReach;
            const distance = Math.max(0, reach - barrel.physicsData.values.size);
            this.travelLeft = distance;
            this.drag = 0.9 ** (this.baseAccel / 20);
            this.coastTicks = Math.ceil(3.5 / (1 - this.drag));
            this.baseSpeed = distance * (1 - this.drag) / (1 - this.drag ** this.coastTicks);
            this.baseAccel = 0;
            this.lifeLength = barrel.definition.bullet.lifeLength * 88;
            this.rightHeld = tank.inputs.attemptingRepel();
            addBlasterShell(this);
        }
        applyPhysics() {
            // Bullet applies its impulse at the end of tick 1.
            const age = this.game.tick - this.spawnTick;
            if (age > this.coastTicks + 1 || this.travelLeft <= 0) {
                this.velocity.x = this.velocity.y = 0;
            } else {
                const step = Math.min(this.travelLeft, this.velocity.magnitude);
                if (step === this.travelLeft) this.velocity.magnitude = step;
                this.travelLeft -= step;
            }
            // Even a stationary shell still takes damage and can explode on contact.
            super.applyPhysics();
            if (age > 1 && age <= this.coastTicks + 1) {
                this.velocity.x *= this.drag / 0.9;
                this.velocity.y *= this.drag / 0.9;
            }
        }
        tick(tick) {
            if (tick > this.spawnTick && !this.deletionAnimation && rightPressed(this)) {
                return this.destroy();
            }
            super.tick(tick);
        }
        destroy(animate = true) {
            const barrel = this.barrelEntity;
            if (animate && this.hash && !this.deletionAnimation && Entity.exists(barrel) && alive(this.tank)) {
                const original = barrel.definition;
                const bullet = original.bullet;
                const { sizeRatio, rings, rangeFactor } = bullet.splitParams;
                const { x, y, angle } = this.positionData.values;
                const burst = {};
                barrel.definition = {
                    ...original,
                    bullet: {
                        ...bullet,
                        type: "trap",
                        sizeRatio: 1, // Keep the fragments at their original barrel-relative size.
                        damage: bullet.damage * sizeRatio,
                        health: bullet.health * sizeRatio,
                        lifeLength: bullet.lifeLength * 0.5,
                    },
                };
                try {
                    // Two inner hexagons and two staggered hexagons on the rim.
                    for (const { count, offset, radius } of rings) {
                        const scale = rangeFactor * radius;
                        for (let i = 0; i < count; ++i) {
                            const aim = angle + offset + i * TAU / count;
                            const trap = new Trap(barrel, this.tank, this.tankDefinition, aim);
                            trap.trapBurst = burst;
                            trap.positionData.values.x = x;
                            trap.positionData.values.y = y;
                            trap.physicsData.values.size *= 0.2;
                            // Scale both the burst and the next tick's launch impulse.
                            trap.addVelocity(aim, 100 * scale);
                            trap.baseSpeed *= scale;
                        }
                    }
                } finally { barrel.definition = original; }
                animate = false;
            }
            super.destroy(animate);
        }
    }

    // Star: a triangle killed by the body or by one of its triangles joins an evenly
    // spaced ring around the body, up to 1 + Health Regen. Triangles gain half of what each Body
    // Damage and Max Health point gives the body; the ring turns with the movement speed.
    const BODY_DAMAGE = 5, MAX_HEALTH = 6, HEALTH_REGEN = 7;
    const RING_PADDING = 55 * Math.SQRT1_2;
    const rings = new WeakMap();
    const ringOf = (tank) => {
        let ring = rings.get(tank);
        if (!ring) rings.set(tank, ring = { members: [], phase: 0, radius: -1, omega: 0, tick: -1, reorder: false });
        return ring;
    };
    const claimsTriangles = (tank) => alive(tank) && !!tank.definition?.flags?.canClaimTriangles;
    const triangleLimit = (tank) => 1 + tank.cameraEntity.cameraData.values.statLevels.values[HEALTH_REGEN];

    // Once per tick per owner, before its first triangle moves.
    function updateRing(tank, now) {
        const ring = ringOf(tank);
        if (ring.tick === now) return ring;
        ring.tick = now;
        const members = ring.members, limit = triangleLimit(tank);
        for (let i = members.length; i-- > 0;) {
            if (members[i].hash) continue;
            members.splice(i, 1); // Deleted without destroy()
            ring.reorder = true;
        }
        while (members.length > limit) members[members.length - 1].destroy();
        const { x, y } = tank.positionData.values;
        if (ring.reorder && members.length) {
            // Respace in angular order and keep the ring's turn, so the triangles take the
            // shortest way to their new slots.
            const angleOf = (m) => Math.atan2(m.positionData.values.y - y, m.positionData.values.x - x);
            members.sort((a, b) => angleOf(a) - angleOf(b));
            let sx = 0, sy = 0;
            members.forEach((m, i) => {
                const a = angleOf(m) - TAU * i / members.length;
                sx += Math.cos(a);
                sy += Math.sin(a);
            });
            ring.phase = Math.atan2(sy, sx);
        }
        ring.reorder = false;
        // Keep the original reach at each level independently of Star's smaller hull.
        const inputs = tank.inputs, active = !inputs.deleted, size = 50 * tank.scaleFactor;
        const radius = active && inputs.attemptingRepel() ? size + RING_PADDING + 10
            : active && inputs.attemptingShot() ? (size * 4.8 + RING_PADDING) * 1.1 : size * 2.2 + RING_PADDING;
        ring.radius = ring.radius < 0 ? radius : ring.radius + (radius - ring.radius) * 0.3;
        ring.omega = 0.06 * tank.cameraEntity.cameraData.values.movementSpeed;
        ring.phase = (ring.phase + ring.omega) % TAU;
        return ring;
    }

    class OrbitTriangle extends LivingEntity {
        constructor(tank, shape) {
            super(tank.game);
            this.tank = tank;
            const position = this.positionData.values, physics = this.physicsData.values;
            position.x = shape.positionData.values.x;
            position.y = shape.positionData.values.y;
            position.angle = shape.positionData.values.angle;
            physics.sides = 3;
            physics.size = RING_PADDING * 0.55;
            // Only the drawing shrinks. Use the final hitbox from the first tick.
            this.styleData.values.flags |= STAR_CLAIM;
            this.claimUntil = tank.game.tick + 10;
            physics.flags |= NO_OWN_TEAM_COLLISION | CAN_ESCAPE_ARENA;
            physics.pushFactor = shape.physicsData.values.pushFactor;
            physics.absorbtionFactor = 0.5;
            this.relationsData.values.owner = tank;
            this.relationsData.values.team = tank.relationsData.values.team;
            this.styleData.values.color = tank.rootParent.styleData.values.color;
            this.healthData.values.flags = HIDDEN_HEALTHBAR;
            // Contact damage multipliers of a tank body (Smasher branch).
            this.minDamageMultiplier = 1;
            this.maxDamageMultiplier = 6;
            this.scoreReward = 25;
            this.updateStats();
            this.healthData.values.health = this.healthData.values.maxHealth;
            tank.rootParent.styleData.zIndex = tank.game.entities.zIndex++;
            const ring = ringOf(tank);
            ring.members.push(this);
            ring.reorder = true;
        }
        updateStats() {
            const stats = this.tank.cameraEntity.cameraData.values.statLevels.values;
            this.damagePerTick = 5 + 0.5 * stats[BODY_DAMAGE];
            const maxHealth = 30 + 10 * stats[MAX_HEALTH], health = this.healthData.values;
            if (health.maxHealth === maxHealth) return;
            if (health.maxHealth > 0) this.healthData.health = health.health * maxHealth / health.maxHealth;
            this.healthData.maxHealth = maxHealth;
        }
        onKill(entity, weapon) {
            this.tank.onKill?.(entity, weapon);
        }
        destroy(animate = true) {
            const ring = rings.get(this.tank), at = ring ? ring.members.indexOf(this) : -1;
            if (at >= 0) {
                ring.members.splice(at, 1);
                ring.reorder = true;
            }
            super.destroy(animate);
        }
        tick(tick) {
            super.tick(tick);
            if (!this.hash || this.deletionAnimation) return;
            const tank = this.tank;
            if (!claimsTriangles(tank)) return this.destroy();
            // A triangle entering another player's view later should already be small.
            if ((this.styleData.values.flags & STAR_CLAIM) && tick >= this.claimUntil) {
                this.styleData.flags &= ~STAR_CLAIM;
            }
            const ring = updateRing(tank, tick), index = ring.members.indexOf(this);
            if (index < 0) return this.destroy();
            if (this.relationsData.values.team !== tank.relationsData.values.team) this.relationsData.team = tank.relationsData.values.team;
            this.updateStats();
            const angle = ring.phase + TAU * index / ring.members.length;
            // Aim at the slot's next position; the owner moves once more first if it ticks later.
            const lead = tank.id < this.id ? 1 : 2, center = tank.positionData.values, drift = tank.velocity;
            const here = this.positionData.values;
            let dx = center.x + drift.x * lead + Math.cos(angle) * ring.radius - here.x;
            let dy = center.y + drift.y * lead + Math.sin(angle) * ring.radius - here.y;
            const distance = Math.hypot(dx, dy), cap = drift.magnitude * lead + ring.omega * ring.radius + 18;
            if (distance > cap) {
                dx *= cap / distance;
                dy *= cap / distance;
            }
            this.velocity.set({ x: dx, y: dy });
            this.positionData.angle = angle + Math.PI / 2;
        }
    }

    function claimTriangle(tank, shape) {
        if (!claimsTriangles(tank) || !Entity.exists(shape) || shape.deletionAnimation) return;
        if (ringOf(tank).members.length >= triangleLimit(tank)) return;
        // Like the Necromancer: the shape disappears next tick instead of fading out.
        shape.destroy(true);
        if (shape.deletionAnimation) {
            shape.deletionAnimation.frame = 0;
            shape.styleData.opacity = 1;
            shape.healthData.flags = HIDDEN_HEALTHBAR;
        }
        new OrbitTriangle(tank, shape);
    }
    const onKill = TankBody.prototype.onKill;
    TankBody.prototype.onKill = function (entity, weapon) {
        onKill.call(this, entity, weapon);
        if (entity.arenaMobID === "triangle" && this.definition.flags.canClaimTriangles) claimTriangle(this, entity);
    };

    // Serialization only: never change StyleData, team membership or physics.
    function packetColor(camera, entity) {
        const color = entity.styleData.values.color;
        if (color !== TANK) return color;
        const viewer = camera.cameraData.values.player;
        const team = entity.relationsData?.values.team;
        if (entity.relationsData && team === viewer?.relationsData?.values.team) return TANK;
        if (viewer?.currentTank === -12 && viewer.isPhysical === false && team instanceof ClientCamera) {
            const mode = camera.game.gamemode;
            if (mode === "spec" || /^duel\d+$/.test(mode)) return TANK;
        }
        return ENEMY;
    }

    return { ArmedDrone, PlagueCarrier, PoisonDrone, SplittingCell, StatusRound, GliderMissile, TrapRocket, BurningFlame, statusCollision, packetColor, zoomActive,
        isPlayer, isLiveTarget, halfViewWidth, inWeaponRange, canTrack, aimTurret, aimDrone,
        DISABLE_AUTO_TARGET, suspendTargeting, effectiveHealth };
};
