// Practice arena. The four jungle sectors are rotations of the same hand-built
// sector. Both diagonals and a continuous route around the perimeter stay open.
module.exports = function fourArena({ ArenaEntity, TeamEntity, TeamBase, MazeWall, Square, Triangle, Pentagon, ObjectEntity, TankBody, Drone }) {
    const unit = 400, half = 20 * unit, baseSize = 1725;
    const wavePeriod = 45 * 25, waveLifetime = 25 * 25;
    const rewards = new Map([[Square, 500], [Triangle, 1500], [Pentagon, 2500]]);
    const colors = { indigo: 24, orange: 25 };
    const duration = 90 * 25;
    // Ten shared three-minute steps. Respawns use the room's age, not the camp's.
    const scaledHealth = (age, start, cap) => start + (cap - start) * Math.min(10, Math.floor(age / (180 * 25))) / 10;
    const canPlay = t => TankBody.isTank(t) && t.hash && t.cameraEntity.cameraData.values.player === t &&
        !t.deletionAnimation && t.healthData.values.health > 0;
    // Left jungle, in 400-unit cells. Coordinates are rectangle bounds.
    const walls = [
        [-15, -11, -14, -6], [-14, -11, -12.5, -10],
        [-12, -8.5, -10.5, -7.5], [-11.5, -7.5, -10.5, -5.5],
        [-9, -5.5, -6.5, -4.5], [-7.5, -4.5, -6.5, -3.5],
        [-15, -3.5, -11.5, -2.5], [-12.5, -2.5, -11.5, -1],
        [-9, -1.5, -8, 1.5], [-5.5, -1.5, -4, -.5], [-5, -.5, -4, 1.5],
        [-15, .5, -14, 4.5], [-14, 3.5, -12.5, 4.5],
        [-11.5, 2, -10.5, 5.5], [-10.5, 4.5, -8, 5.5],
        [-15, 7, -12.5, 8], [-13.5, 8, -12.5, 10.5]
    ];
    const camps = [[-12.5, -5.8], [-8.8, -3], [-6.5, 0], [-11.5, .5], [-9, 3], [-13.2, 5.75], [-14.5, 10.25]];
    function rotate(x, y, turn) {
        for (let i = 0; i < turn; i++) [x, y] = [-y, x];
        return [x * unit, y * unit];
    }
    return class FourArena extends ArenaEntity {
        static GAMEMODE_ID = "4v4";
        constructor(game) {
            super(game);
            this.state = 0; // OPEN, no countdown
            this.bossManager = null;
            this.updateBounds(2 * half, 2 * half);
            this.sides = [new TeamEntity(game, 3), new TeamEntity(game, 4)];
            this.seats = new Map();
            this.startTick = null;
            this.wave = [];
            this.buffCamps = [];
            this.procs = new WeakMap();
            this.affected = new Set();
            this.walls = [];
            this.camps = [];
            for (const [i, team] of this.sides.entries()) {
                const x = (i ? 17 : -17) * unit;
                new TeamBase(game, team, x, -x, baseSize, baseSize, true, 0, 0);
            }
            for (let turn = 0; turn < 4; turn++) {
                for (const [x, y, u, v] of walls) {
                    const wall = MazeWall.newFromBounds(this, ...rotate(x, y, turn), ...rotate(u, v, turn));
                    wall.styleData.values.color = 26;
                    this.walls.push(wall);
                }
                for (const [i, [cx, cy]] of camps.entries()) {
                    if (i === 3) {
                        const [x, y] = rotate(cx, cy, turn);
                        this.buffCamps.push({ x, y, kind: turn % 2 ? "orange" : "indigo", next: 0, shape: null });
                        continue;
                    }
                    const main = i === 2 ? Pentagon : Triangle;
                    for (const [dx, dy, type] of [[0, 0, main], [-.46, .35, Square], [.46, .35, Square],
                        [-.46, -.35, Square], [.46, -.35, Square]]) {
                        const [x, y] = rotate(cx + dx, cy + dy, turn);
                        this.camps.push({ x, y, type, shape: null, next: 0 });
                    }
                }
            }
            this.shapes = {
                tick: () => this.refill(),
                killAll: () => { for (const slot of this.camps) if (slot.shape?.hash) slot.shape.delete(); }
            };
        }
        refill() {
            const now = this.game.tick;
            const age = this.startTick === null ? 0 : Math.max(0, now - this.startTick);
            this.lanes(age);
            this.buffMonsters(now, age);
            for (const t of this.affected) this.updateBuffs(t, now);
            for (const slot of this.camps) {
                if (slot.shape?.hash && slot.shape.healthData.values.health > 0) continue;
                if (slot.shape) {
                    slot.shape = null;
                    slot.next = now + (slot.type === Square ? 70 : 12) * 25;
                }
                if (now < slot.next) continue;
                const shape = slot.shape = new slot.type(this.game, false, false);
                shape.doIdleRotate = false;
                shape.physicsData.values.absorbtionFactor = 0;
                shape.relationsData.values.owner = shape.relationsData.values.team = this;
                shape.positionData.values.x = slot.x;
                shape.positionData.values.y = slot.y;
            }
        }
        buffMonsters(now, age) {
            const max = scaledHealth(age, 800, 9000);
            for (const slot of this.buffCamps) {
                if (slot.shape && (!slot.shape.hash || slot.shape.healthData.values.health <= 0)) {
                    slot.shape = null;
                    slot.next = now + 120 * 25;
                }
                if (!slot.shape && now >= slot.next) {
                    const p = slot.shape = new Pentagon(this.game, true, false);
                    p.setGlobalEntity();
                    p.doIdleRotate = false;
                    p.physicsData.values.absorbtionFactor = 0;
                    p.relationsData.values.team = p.relationsData.values.owner = this;
                    p.buffKind = slot.kind;
                    p.styleData.values.color = colors[slot.kind];
                    p.scoreReward = 3000;
                    p.healthData.values.health = p.healthData.values.maxHealth = max;
                    p.positionData.values.x = slot.x;
                    p.positionData.values.y = slot.y;
                }
                const p = slot.shape;
                if (!p || p.deletionAnimation || p.healthData.values.health <= 0) continue;
                const hp = p.healthData;
                if (hp.values.maxHealth !== max) {
                    const missing = hp.values.maxHealth - hp.values.health;
                    hp.maxHealth = max;
                    hp.health = Math.max(1, max - missing);
                }
            }
        }
        award(killer, victim) {
            if (!canPlay(killer) || killer === victim || killer.relationsData.values.team === victim.relationsData.values.team) return;
            const now = this.game.tick;
            for (const kind of Object.keys(colors)) {
                const until = victim.buffKind === kind ? now + duration : victim.campEffects?.[kind];
                if (!(until > now)) continue;
                const effects = killer.campEffects ??= {};
                effects[kind] = Math.max(effects[kind] || 0, until);
                this.affected.add(killer);
                if (victim.campEffects) delete victim.campEffects[kind];
                killer.calculateStatData();
            }
        }
        stats(tank) {
            const effects = tank.campEffects, camera = tank.cameraEntity.cameraData;
            if (effects?.indigo > this.game.tick) {
                camera.movementSpeed *= 1.1;
                tank.reloadTime /= 1.2;
            }
            if (effects?.slow > this.game.tick) camera.movementSpeed *= .9;
        }
        orangeHit(source, target) {
            if (!canPlay(target) || !target.damageReduction || target.isInvulnerable) return;
            let owner = source;
            for (let n = 0; n < 8 && owner && !TankBody.isTank(owner); n++) owner = owner.relationsData?.values.owner;
            const now = this.game.tick;
            if (!(owner?.campEffects?.orange > now) || owner.relationsData.values.team === target.relationsData.values.team) return;
            const contact = source === owner || source instanceof Drone;
            let hits = this.procs.get(source);
            if (!hits) this.procs.set(source, hits = new WeakMap());
            if (hits.get(target) > now) return;
            hits.set(target, contact ? now + 25 : Infinity);
            target.receiveDamage(source, 15);
            if (!canPlay(target)) return;
            const effects = target.campEffects ??= {};
            effects.slow = now + 75;
            this.affected.add(target);
            target.calculateStatData();
        }
        updateBuffs(t, now) {
            const effects = t.campEffects;
            const alive = canPlay(t);
            let dirty = false;
            for (const key of ["slow", "orange", "indigo"]) {
                if (effects[key] && (effects[key] <= now || !alive)) {
                    delete effects[key];
                    dirty = true;
                }
            }
            if (dirty && alive) t.calculateStatData();
            for (const [kind, color] of Object.entries(colors)) {
                // Child objects replicate to every viewer and never collide.
                const particles = effects[kind + "Particles"] ??= [];
                if (!effects[kind]) {
                    for (const p of particles) if (p.hash) p.destroy(false);
                    particles.length = 0;
                    continue;
                }
                for (let i = 0; i < 4; i++) {
                    let p = particles[i];
                    if (!p?.hash) {
                        p = particles[i] = new ObjectEntity(this.game);
                        p.setParent(t);
                        p.physicsData.values.sides = 3;
                        p.styleData.values.flags = 1 | 8 | 128;
                        p.styleData.values.color = color;
                        p.styleData.values.borderWidth = 2;
                    }
                    const age = now + i * 5 + color * 3;
                    const phase = age % 20 / 20;
                    const angle = i * Math.PI / 2 + Math.floor(age / 20) * 2.4 + color * .8 - t.positionData.values.angle;
                    const radius = t.physicsData.values.size;
                    const distance = radius * (.85 + 1.15 * phase);
                    p.physicsData.size = radius * [.22, .12, .18, .09][i];
                    p.positionData.x = Math.cos(angle) * distance;
                    p.positionData.y = Math.sin(angle) * distance;
                    p.positionData.angle = angle + phase * Math.PI;
                    p.styleData.opacity = Math.min(1, 5 * phase, (1 - phase) * 2, (effects[kind] - now) / 5);
                }
            }
            if (!effects.indigo && !effects.orange && !effects.slow) {
                this.affected.delete(t);
                delete t.campEffects;
            }
        }
        clearWave() {
            // Expiry is not a kill and must not award score or create a necro drone.
            for (const brick of this.wave) if (brick.hash) brick.delete();
            this.wave.length = 0;
        }
        lanes(age) {
            if (age < wavePeriod) return;
            if (age % wavePeriod === waveLifetime) this.clearWave();
            if (age % wavePeriod !== 0) return;
            this.clearWave();
            const max = scaledHealth(age, 400, 4500);
            const types = age < 240 * 25 ? [Square, Square, Square] :
                age < 600 * 25 ? [Square, Triangle, Square] : [Square, Pentagon, Triangle];
            for (const center of [-17 * unit, 0, 17 * unit]) {
                for (const [i, team] of this.sides.entries()) {
                    const enemy = this.sides[1 - i];
                    const side = i === 0 ? 1 : -1;
                    for (const [n, Type] of types.entries()) {
                        const brick = new Type(this.game, false, false);
                        const offset = (n - 1) * 190 * side;
                        brick.positionData.values.x = center + offset - 210 * side;
                        brick.positionData.values.y = center + offset + 210 * side;
                        brick.doIdleRotate = false;
                        brick.physicsData.values.size *= 1.3;
                        brick.healthData.values.health = brick.healthData.values.maxHealth = max;
                        brick.physicsData.values.absorbtionFactor = 0;
                        brick.physicsData.values.flags |= 8; // noOwnTeamCollision
                        brick.styleData.values.color = team.teamData.values.teamColor;
                        brick.relationsData.values.team = team;
                        brick.scoreReward = rewards.get(Type);
                        const damage = brick.receiveDamage.bind(brick);
                        brick.receiveDamage = (source, ...args) => {
                            if (source?.relationsData?.values.team === enemy) damage(source, ...args);
                        };
                        this.wave.push(brick);
                    }
                }
            }
        }
        isValidSpawnLocation(x, y) {
            return this.walls.every(w => Math.abs(x - w.positionData.values.x) > w.physicsData.values.size / 2 + 100 ||
                Math.abs(y - w.positionData.values.y) > w.physicsData.values.width / 2 + 100);
        }
        reserve(client) {
            if (this.seats.has(client)) return true;
            const counts = [0, 0];
            for (const i of this.seats.values()) counts[i]++;
            const side = counts[0] <= counts[1] ? 0 : 1;
            if (counts[side] >= 4) return false;
            this.seats.set(client, side);
            if (this.startTick === null) this.startTick = this.game.tick;
            return true;
        }
        leave(client) {
            if (this.seats.delete(client) && !this.seats.size) {
                this.clearWave();
                this.startTick = null;
                for (const slot of [...this.buffCamps, ...this.camps]) {
                    if (slot.shape?.hash) slot.shape.delete();
                    slot.shape = null;
                    slot.next = 0;
                }
            }
        }
        spawnPlayer(tank, client) {
            client.lastBoardRow = { name: tank.nameData.values.name || "Unnamed", tank: tank.currentTank,
                xp: 0, level: 1, equipment: [] };
            const team = this.sides[this.seats.get(client)];
            TeamEntity.setTeam(team, tank);
            const base = team.base.positionData.values;
            const offsets = [[-400, -400], [400, 400], [400, -400], [-400, 400]];
            const players = this.getTeamPlayers(team).filter(p => p !== tank);
            const [dx, dy] = offsets.find(([x, y]) => players.every(p =>
                Math.hypot(p.positionData.values.x - base.x - x, p.positionData.values.y - base.y - y) > 220)) || [0, 0];
            tank.positionData.x = base.x + dx;
            tank.positionData.y = base.y + dy;
        }
    };
};
