import type GameServer from "../../diepcustom/src/Game";
import type TankBody from "../../diepcustom/src/Entity/Tank/TankBody";
import ObjectEntity from "../../diepcustom/src/Entity/Object";
import Bullet from "../../diepcustom/src/Entity/Tank/Projectile/Bullet";
import Drone from "../../diepcustom/src/Entity/Tank/Projectile/Drone";
import { InputFlags } from "../../diepcustom/src/Const/Enums";
import { moveX, moveY, pointerFrame, quantizeMove, repelMouse } from "./action";
import { viewExtents } from "./obs";
import type { Ctrl, Tactic } from "./roster";
import { opacityFor } from "../../shared/landmine";

export interface Controller {
    /** Called before every game tick; must set movement each tick (the engine clears it). */
    tick(self: TankBody, enemy: TankBody | null, game: GameServer): void;
    /** Tells the controller where the enemy is, as if it had just seen it (scenario starts). */
    spot?(enemy: TankBody, tick: number): void;
}

/** Test hooks: force the herding / retreating / edge-sniping shares (0..1) instead of the skill-based chances. */
export const scriptedOverrides: { herd?: number; retreat?: number; edge?: number } = {};

/** Share of gunner/drone opponents that herd their target into walls and corners like human players. */
function herdChance(skill: number) {
    return scriptedOverrides.herd ?? 0.15 + 0.5 * skill;
}

/** Share of ranged and drone opponents that run off the enemy's screen to heal when hurt, as players do. */
function retreatChance(skill: number) {
    return scriptedOverrides.retreat ?? 0.1 + 0.3 * skill;
}

/** Share of snipers that fight from just outside the enemy's screen (they see further than it does). */
function edgeChance(skill: number) {
    return scriptedOverrides.edge ?? 0.2 + 0.4 * skill;
}

/** How long a scripted tank keeps looking for an enemy it lost sight of (60 s). */
const SEARCH_TICKS = 1500;

function lerp(a: number, b: number, t: number) {
    return a + (b - a) * t;
}

function gauss() {
    const u = 1 - Math.random();
    const v = Math.random();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/** On this tank's screen, which is centred on its camera (a zooming Predator looks 1500 ahead). */
function canSee(self: TankBody, other: TankBody | null): other is TankBody {
    if (!other || other.hash === 0 || other.deletionAnimation || opacityFor(other, self) === 0) return false;
    const cam = self.cameraEntity.cameraData.values;
    const [vw, vh] = viewExtents(cam.FOV);
    const dx = Math.abs(other.positionData.values.x - cam.cameraX);
    const dy = Math.abs(other.positionData.values.y - cam.cameraY);
    return dx < vw && dy < vh;
}

/** How far a Predator's right-click zoom moves its view towards the mouse (TankBody.ts). */
const ZOOM_SHIFT = 1500;

/** Time-to-intercept aim point for a projectile of the given speed; falls back to the current position. */
function lead(sx: number, sy: number, tx: number, ty: number, tvx: number, tvy: number, speed: number): [number, number] {
    const dx = tx - sx;
    const dy = ty - sy;
    const a = tvx * tvx + tvy * tvy - speed * speed;
    const b = 2 * (dx * tvx + dy * tvy);
    const c = dx * dx + dy * dy;
    let t = -1;
    if (Math.abs(a) < 1e-6) t = b !== 0 ? -c / b : -1;
    else {
        const disc = b * b - 4 * a * c;
        if (disc >= 0) {
            const r = Math.sqrt(disc);
            const t1 = (-b - r) / (2 * a);
            const t2 = (-b + r) / (2 * a);
            t = Math.min(t1, t2) > 0 ? Math.min(t1, t2) : Math.max(t1, t2);
        }
    }
    if (!(t > 0) || t > 120) return [tx, ty];
    return [tx + tvx * t, ty + tvy * t];
}

/** Hostile projectiles near `self`: count, centroid and nearest. */
function threats(game: GameServer, self: TankBody, radius: number) {
    const sx = self.positionData.values.x;
    const sy = self.positionData.values.y;
    const r2 = radius * radius;
    let n = 0;
    let cx = 0;
    let cy = 0;
    let best: ObjectEntity | null = null;
    let bestD = Infinity;
    const inner = game.entities.inner;
    for (let id = 0; id <= game.entities.lastId; ++id) {
        const e = inner[id];
        if (!e || e.hash === 0 || !(e instanceof Bullet) || e.deletionAnimation) continue;
        if (e.relationsData.values.team === self.relationsData.values.team) continue;
        const ex = e.positionData.values.x;
        const ey = e.positionData.values.y;
        const d2 = (ex - sx) ** 2 + (ey - sy) ** 2;
        if (d2 > r2) continue;
        n++;
        cx += ex;
        cy += ey;
        if (d2 < bestD) {
            bestD = d2;
            best = e;
        }
    }
    return { n, cx: n ? cx / n : sx, cy: n ? cy / n : sy, nearest: best };
}

function wallPush(game: GameServer, self: TankBody, margin: number): [number, number] {
    const a = game.arena.arenaData.values;
    const x = self.positionData.values.x;
    const y = self.positionData.values.y;
    let px = 0;
    let py = 0;
    if (x - a.leftX < margin) px += 1 - (x - a.leftX) / margin;
    if (a.rightX - x < margin) px -= 1 - (a.rightX - x) / margin;
    if (y - a.topY < margin) py += 1 - (y - a.topY) / margin;
    if (a.bottomY - y < margin) py -= 1 - (a.bottomY - y) / margin;
    return [px, py];
}

abstract class Base implements Controller {
    protected skill: number;
    protected react: number;
    protected noise: number;
    protected nextThink = 0;
    protected move = 0;
    protected mx = 0;
    protected my = 0;
    protected flags = 0;
    protected strafe = Math.random() < 0.5 ? 1 : -1;
    protected strafeUntil = 0;
    /** Last sighting of the enemy, and the half extents of its screen (known once it was seen). */
    protected seenX = 0;
    protected seenY = 0;
    protected seenAt = -1;
    protected foeVW = 0;
    protected foeVH = 0;
    /** Retreats to heal below retreatAt of max health until back at resumeAt (0 = never). */
    protected retreatAt = 0;
    protected resumeAt = 0.9;
    protected retreating = false;

    public constructor(skill: number) {
        this.skill = skill;
        this.react = Math.max(1, Math.round(lerp(8, 1, skill) + Math.random()));
        this.noise = lerp(0.3, 0.03, skill);
    }

    public tick(self: TankBody, enemy: TankBody | null, game: GameServer) {
        if (game.tick >= this.nextThink) {
            this.nextThink = game.tick + this.react;
            this.mx = self.positionData.values.x;
            this.my = self.positionData.values.y;
            const seen = canSee(self, enemy) ? enemy : null;
            if (seen) this.spot(seen, game.tick);
            this.think(self, seen, game);
        }
        self.inputs.movement.set({ x: moveX(this.move), y: moveY(this.move) });
        self.inputs.mouse.set({ x: this.mx, y: this.my });
        self.inputs.flags = this.flags;
    }

    public spot(enemy: TankBody, tick: number) {
        this.seenX = enemy.positionData.values.x;
        this.seenY = enemy.positionData.values.y;
        this.seenAt = tick;
        [this.foeVW, this.foeVH] = viewExtents(enemy.cameraEntity.cameraData.values.FOV);
    }

    protected abstract think(self: TankBody, enemy: TankBody | null, game: GameServer): void;

    protected aimAt(self: TankBody, x: number, y: number) {
        const sx = self.positionData.values.x;
        const sy = self.positionData.values.y;
        const ang = Math.atan2(y - sy, x - sx) + gauss() * this.noise;
        const dist = Math.hypot(x - sx, y - sy);
        this.mx = sx + Math.cos(ang) * dist;
        this.my = sy + Math.sin(ang) * dist;
    }

    protected roam(self: TankBody, game: GameServer) {
        const [wx, wy] = wallPush(game, self, 600);
        const sx = self.positionData.values.x;
        const sy = self.positionData.values.y;
        this.move = quantizeMove(-sx / 1000 + wx * 2 + gauss() * 0.3, -sy / 1000 + wy * 2 + gauss() * 0.3);
        this.flags = 0;
    }

    /** Combines distance keeping, strafing, dodging and wall avoidance into one WASD direction. */
    protected kite(self: TankBody, enemy: TankBody, game: GameServer, pref: number, dodgeRadius: number) {
        const sx = self.positionData.values.x;
        const sy = self.positionData.values.y;
        const ex = enemy.positionData.values.x;
        const ey = enemy.positionData.values.y;
        const dist = Math.hypot(ex - sx, ey - sy) || 1;
        const ux = (ex - sx) / dist;
        const uy = (ey - sy) / dist;
        const radial = Math.max(-1, Math.min(1, (dist - pref) / 300));
        if (game.tick >= this.strafeUntil) {
            this.strafeUntil = game.tick + 20 + Math.floor(Math.random() * 70);
            if (Math.random() < 0.6) this.strafe = -this.strafe;
        }
        const tw = this.skill > 0.2 ? lerp(0.3, 1, this.skill) : 0;
        let mxv = ux * radial + -uy * this.strafe * tw;
        let myv = uy * radial + ux * this.strafe * tw;
        if (this.skill > 0.15) {
            const th = threats(game, self, dodgeRadius);
            if (th.n > 0) {
                const ddx = sx - th.cx;
                const ddy = sy - th.cy;
                const dd = Math.hypot(ddx, ddy) || 1;
                const w = lerp(0.3, 2, this.skill) * Math.min(1, th.n / 3);
                mxv += (ddx / dd) * w;
                myv += (ddy / dd) * w;
            }
        }
        const [wx, wy] = wallPush(game, self, 350);
        this.move = quantizeMove(mxv + wx * 2.5, myv + wy * 2.5);
    }

    /**
     * Human-style pressure: hold `pref` away from the target on its open side (towards the arena
     * centre) and close in once it is against a wall, so it ends up pinned in a wall or corner.
     * Drones are shot down instead of dodged.
     */
    protected herd(self: TankBody, enemy: TankBody, game: GameServer, pref: number) {
        const a = game.arena.arenaData.values;
        const sx = self.positionData.values.x;
        const sy = self.positionData.values.y;
        const ex = enemy.positionData.values.x;
        const ey = enemy.positionData.values.y;
        let ox = (a.leftX + a.rightX) / 2 - ex;
        let oy = (a.topY + a.bottomY) / 2 - ey;
        if (Math.hypot(ox, oy) < 200) {
            ox = sx - ex;
            oy = sy - ey;
        }
        const cur = Math.atan2(sy - ey, sx - ex);
        let delta = Math.atan2(oy, ox) - cur;
        delta = Math.atan2(Math.sin(delta), Math.cos(delta));
        const wall = Math.min(ex - a.leftX, a.rightX - ex, ey - a.topY, a.bottomY - ey);
        const radius = pref * (wall < 450 ? 0.7 : 1);
        // Circle round at the holding distance rather than cutting through the target's drones.
        const ang = cur + Math.max(-0.5, Math.min(0.5, delta));
        const tx = ex + Math.cos(ang) * radius;
        const ty = ey + Math.sin(ang) * radius;
        const gap = Math.hypot(tx - sx, ty - sy);
        let mxv = gap > 60 ? (tx - sx) / Math.max(gap, 200) : 0;
        let myv = gap > 60 ? (ty - sy) / Math.max(gap, 200) : 0;
        if (game.tick >= this.strafeUntil) {
            this.strafeUntil = game.tick + 20 + Math.floor(Math.random() * 60);
            if (Math.random() < 0.5) this.strafe = -this.strafe;
        }
        const d = Math.hypot(ex - sx, ey - sy) || 1;
        mxv += (-(ey - sy) / d) * this.strafe * 0.25;
        myv += ((ex - sx) / d) * this.strafe * 0.25;
        const [wx, wy] = wallPush(game, self, 250);
        this.move = quantizeMove(mxv + wx * 2.5, myv + wy * 2.5);
    }

    protected lowHealth(self: TankBody) {
        const hp = self.healthData.values;
        return hp.health < 0.35 * hp.maxHealth;
    }

    /** Lost sight of the enemy: go to where it was last seen, as players do, else roam. */
    protected search(self: TankBody, game: GameServer) {
        if (this.seenAt >= 0 && game.tick - this.seenAt < SEARCH_TICKS) {
            const dx = this.seenX - self.positionData.values.x;
            const dy = this.seenY - self.positionData.values.y;
            const d = Math.hypot(dx, dy);
            if (d > 300) {
                const [wx, wy] = wallPush(game, self, 400);
                this.move = quantizeMove(dx / d + wx * 2, dy / d + wy * 2);
                this.flags = 0;
                return;
            }
        }
        this.roam(self, game);
    }

    protected enableRetreat() {
        this.retreatAt = lerp(0.3, 0.5, Math.random());
        this.resumeAt = lerp(0.8, 0.95, Math.random());
    }

    /**
     * Players run away to heal and come back once healthy: below retreatAt of max health, flee from
     * the enemy (or where it was last seen) until well off its screen, then wait there, dodging and
     * shooting at whatever follows, until health is back at resumeAt. True while retreating.
     */
    protected retreat(self: TankBody, enemy: TankBody | null, game: GameServer): boolean {
        if (this.retreatAt <= 0) return false;
        const hp = self.healthData.values;
        const frac = hp.health / hp.maxHealth;
        if (frac < this.retreatAt) this.retreating = true;
        else if (frac >= this.resumeAt) this.retreating = false;
        if (!this.retreating) return false;
        if (!enemy && this.seenAt < 0) {
            this.roam(self, game);
            return true;
        }
        const sx = self.positionData.values.x;
        const sy = self.positionData.values.y;
        const dx = sx - (enemy ? enemy.positionData.values.x : this.seenX);
        const dy = sy - (enemy ? enemy.positionData.values.y : this.seenY);
        const d = Math.hypot(dx, dy) || 1;
        const [vw, vh] = this.foeVW > 0 ? [this.foeVW, this.foeVH] : viewExtents(self.cameraEntity.cameraData.values.FOV);
        // The screen is wider than tall, so going off it vertically is quicker.
        const hidden = Math.abs(dx) > 1.25 * vw || Math.abs(dy) > 1.25 * vh;
        let mvx = hidden ? 0 : dx / d;
        let mvy = hidden ? 0 : dy / d;
        const th = threats(game, self, 500);
        if (th.n > 0) {
            const ddx = sx - th.cx;
            const ddy = sy - th.cy;
            const dd = Math.hypot(ddx, ddy) || 1;
            mvx += (ddx / dd) * 0.8;
            mvy += (ddy / dd) * 0.8;
        }
        const [wx, wy] = wallPush(game, self, 450);
        this.move = quantizeMove(mvx + wx * 2.5, mvy + wy * 2.5);
        if (th.nearest) {
            this.aimAt(self, th.nearest.positionData.values.x, th.nearest.positionData.values.y);
            this.flags = InputFlags.leftclick;
        } else if (enemy) {
            this.aimAt(self, enemy.positionData.values.x, enemy.positionData.values.y);
            this.flags = InputFlags.leftclick;
        } else {
            this.flags = 0;
        }
        return true;
    }
}

class Idle extends Base {
    protected think() {
        this.move = 0;
        this.flags = 0;
    }
}

class Wander extends Base {
    private heading = Math.random() * 2 * Math.PI;
    private until = 0;

    protected think(self: TankBody, _enemy: TankBody | null, game: GameServer) {
        if (game.tick >= this.until) {
            this.until = game.tick + 40 + Math.floor(Math.random() * 80);
            this.heading = Math.random() * 2 * Math.PI;
        }
        const [wx, wy] = wallPush(game, self, 400);
        this.move = Math.random() < 0.15 ? 0 : quantizeMove(Math.cos(this.heading) + wx * 3, Math.sin(this.heading) + wy * 3);
        this.flags = 0;
    }
}

class Flee extends Base {
    protected think(self: TankBody, enemy: TankBody | null, game: GameServer) {
        if (!enemy) return this.roam(self, game);
        const dx = self.positionData.values.x - enemy.positionData.values.x;
        const dy = self.positionData.values.y - enemy.positionData.values.y;
        const d = Math.hypot(dx, dy) || 1;
        const [wx, wy] = wallPush(game, self, 450);
        const jitter = gauss() * 0.5;
        this.move = quantizeMove(dx / d - (dy / d) * jitter + wx * 2.5, dy / d + (dx / d) * jitter + wy * 2.5);
        this.flags = this.skill > 0.5 ? InputFlags.leftclick : 0;
        this.aimAt(self, enemy.positionData.values.x, enemy.positionData.values.y);
    }
}

class Gunner extends Base {
    private pref: number;
    private range: number;
    private defend: number;
    /** Herding distance, or 0 for the usual kiting. */
    private herdPref = 0;
    /** Edge sniping: hold this factor times the distance to the enemy's screen edge (0 = off). */
    private edge = 0;
    /** Edge sniper with the zoom ability (Predator): set on the first think. */
    private zoom: boolean | null = null;
    /** Far sniping (tactic "far"): further out, and round to above or below the enemy. */
    private far = false;

    public constructor(skill: number, kind: "gunner" | "brawler" | "sniper" | "trapper", herd: boolean, tactic?: Tactic) {
        super(skill);
        if (kind === "sniper") {
            this.pref = lerp(900, 1500, Math.random());
            this.range = 2600;
        } else if (kind === "brawler") {
            // 0 bullet speed builds push a wall of bullets into the target
            this.pref = lerp(120, 380, Math.random());
            this.range = 1500;
        } else if (kind === "trapper") {
            this.pref = lerp(350, 800, Math.random());
            this.range = 1300;
        } else {
            this.pref = lerp(450, 1100, Math.random());
            this.range = 1700;
        }
        this.defend = lerp(0, 0.8, skill);
        if ((kind === "gunner" || kind === "brawler") && (herd || Math.random() < herdChance(skill))) {
            this.herdPref = kind === "brawler" ? this.pref : lerp(280, 650, Math.random());
        }
        if (kind === "sniper" && (tactic === "edge" || tactic === "hidden" || tactic === "far" || (tactic === undefined && Math.random() < edgeChance(skill)))) {
            this.edge = lerp(1.05, 1.25, Math.random());
            this.range = 4000;
        }
        if (kind === "sniper" && tactic === "far") {
            this.far = true;
            this.range = 4500;
        }
        if (tactic === "retreat" || Math.random() < retreatChance(skill)) this.enableRetreat();
    }

    protected think(self: TankBody, enemy: TankBody | null, game: GameServer) {
        if (this.zoom === null) {
            this.zoom = this.edge > 0 && !!self.definition.flags.zoomAbility;
            // With the zoom a Predator watches from well beyond the enemy's screen.
            if (this.zoom) this.edge = this.far ? lerp(1.6, 2.1, Math.random()) : lerp(1.3, 1.6, Math.random());
        }
        if (this.retreat(self, enemy, game)) return;
        if (!enemy) {
            this.search(self, game);
            if (this.zoom && this.seenAt >= 0) {
                // Look again where it was last seen: zoom towards it (release first to re-aim the view).
                this.mx = this.seenX;
                this.my = this.seenY;
                this.flags = self.inputs.flags & InputFlags.rightclick ? 0 : InputFlags.rightclick;
            }
            return;
        }
        const sx = self.positionData.values.x;
        const sy = self.positionData.values.y;
        const ep = enemy.positionData.values;
        const dist = Math.hypot(ep.x - sx, ep.y - sy);
        const speed = (self.barrels[0]?.bulletAccel ?? 30) * 1.15;
        const herding = this.herdPref > 0 && !this.lowHealth(self);
        let [ax, ay] = this.skill > 0.3 ? lead(sx, sy, ep.x, ep.y, enemy.velocity.x, enemy.velocity.y, speed) : [ep.x, ep.y];
        // Herders mostly spray at the tank: the stream clears the drones in between anyway.
        if (this.defend > 0 && Math.random() < this.defend * (herding ? 0.4 : 1)) {
            // A far sniper sees incoming drones from far off on its big (zoomed) screen.
            const th = threats(game, self, this.far ? 800 : 420);
            if (th.nearest) {
                ax = th.nearest.positionData.values.x;
                ay = th.nearest.positionData.values.y;
            }
        }
        this.aimAt(self, ax, ay);
        this.flags = dist < this.range ? InputFlags.leftclick : 0;
        if (this.zoom) {
            const [ow, oh] = viewExtents(self.cameraEntity.cameraData.values.FOV);
            if (Math.abs(ep.x - sx) > 0.8 * ow || Math.abs(ep.y - sy) > 0.8 * oh) this.flags |= InputFlags.rightclick;
        }
        if (this.far && Math.abs(ep.y - sy) < Math.abs(ep.x - sx)) {
            // Circle towards above or below the enemy (kite's sideways step), where its screen ends soonest.
            this.strafe = (ep.x - sx) * (ep.y - sy) > 0 ? -1 : 1;
            this.strafeUntil = game.tick + 25;
        }
        if (herding) this.herd(self, enemy, game, this.herdPref);
        else this.kite(self, enemy, game, this.edge > 0 ? this.edgeDistance(self, enemy, dist) : this.pref,
                       this.far ? lerp(700, 1200, this.skill) : lerp(250, 450, this.skill));
    }

    /**
     * Just outside the enemy's screen along the current bearing (the screen is a 16:9 box, so this is
     * much closer above or below it), but no further than this tank can see it.
     */
    private edgeDistance(self: TankBody, enemy: TankBody, dist: number) {
        const ux = Math.abs(self.positionData.values.x - enemy.positionData.values.x) / (dist || 1);
        const uy = Math.abs(self.positionData.values.y - enemy.positionData.values.y) / (dist || 1);
        const toEdge = (w: number, h: number) => Math.min(w / Math.max(ux, 1e-6), h / Math.max(uy, 1e-6));
        const [ow, oh] = viewExtents(self.cameraEntity.cameraData.values.FOV);
        return Math.min(this.edge * toEdge(this.foeVW, this.foeVH), 0.95 * (toEdge(ow, oh) + (this.zoom ? ZOOM_SHIFT : 0)));
    }
}

class Droner extends Base {
    private pref = lerp(650, 1150, Math.random());
    private herdPref: number;

    public constructor(skill: number, herd: boolean, tactic?: Tactic) {
        super(skill);
        this.herdPref = herd || Math.random() < 0.6 * herdChance(skill) ? lerp(450, 800, Math.random()) : 0;
        if (tactic === "retreat" || Math.random() < retreatChance(skill)) this.enableRetreat();
    }

    protected think(self: TankBody, enemy: TankBody | null, game: GameServer) {
        if (this.retreat(self, enemy, game)) return;
        if (!enemy) return this.search(self, game);
        const sx = self.positionData.values.x;
        const sy = self.positionData.values.y;
        const ep = enemy.positionData.values;
        const speed = self.barrels[0]?.bulletAccel ?? 30;
        const [ax, ay] = this.skill > 0.4 ? lead(sx, sy, ep.x, ep.y, enemy.velocity.x, enemy.velocity.y, speed) : [ep.x, ep.y];
        this.aimAt(self, ax, ay);
        this.flags = InputFlags.leftclick;
        if (this.skill > 0.5) {
            const th = threats(game, self, 300);
            if (th.n >= 3 && Math.random() < this.skill * 0.5) {
                // pull drones back to defend the body
                this.mx = sx;
                this.my = sy;
            }
        }
        if (this.herdPref > 0 && !this.lowHealth(self)) this.herd(self, enemy, game, this.herdPref);
        else this.kite(self, enemy, game, this.pref, lerp(250, 400, this.skill));
    }
}

class Rammer extends Base {
    /** Forward push from firing all barrels (Booster-like > 0, Destroyer/Annihilator < 0). */
    private thrust: number | null = null;

    protected think(self: TankBody, enemy: TankBody | null, game: GameServer) {
        if (!enemy) return this.search(self, game);
        const sx = self.positionData.values.x;
        const sy = self.positionData.values.y;
        const ep = enemy.positionData.values;
        const speed = self.cameraEntity.cameraData.values.movementSpeed * 10 + 10;
        const [ax, ay] = this.skill > 0.3 ? lead(sx, sy, ep.x, ep.y, enemy.velocity.x, enemy.velocity.y, speed) : [ep.x, ep.y];
        this.aimAt(self, ax, ay);
        this.flags = InputFlags.leftclick;
        if (this.thrust === null) {
            let t = 0;
            for (const b of self.barrels) t -= (b.definition.recoil ?? 0) * Math.cos(b.definition.angle);
            this.thrust = t;
        }
        const dx = this.mx - sx;
        const dy = this.my - sy;
        if (this.thrust < -0.5) {
            // Front cannon only: face away from the target so the recoil launches the tank into it.
            this.mx = sx - dx;
            this.my = sy - dy;
        }
        const jitter = gauss() * lerp(0.8, 0.1, this.skill);
        const [wx, wy] = wallPush(game, self, 250);
        this.move = quantizeMove(dx - dy * jitter + wx * 500, dy + dx * jitter + wy * 500);
    }
}

/** Distance from a screen centre to the edge of its [-w, w] x [-h, h] box at angle `a`. */
function toEdge(a: number, w: number, h: number) {
    return Math.min(w / Math.max(Math.abs(Math.cos(a)), 1e-6), h / Math.max(Math.abs(Math.sin(a)), 1e-6));
}

/**
 * Drone-lane timings (ticks) and angles: `open` = how long both hold off screen with the drones on the
 * lane, then a feint goes `swing` from straight back for `swingTicks` and comes in at `flank` from the
 * old lane; `attack` = left click within this.
 */
const LANE = {
    train: { open: 50, swing: Math.PI / 3, swingTicks: 40, flank: Math.PI / 2, attack: 1000 },
    heldOut: { open: 100, swing: Math.PI / 9, swingTicks: 60, flank: (3 * Math.PI) / 4, attack: 600 },
};
/** Longest the opening takes to get off the enemy's screen (3 s), and a feint to reach the flank (8 s). */
const OUT_TICKS = 75;
const FLANK_TICKS = 200;

type LanePhase = "out" | "lane" | "push" | "swing" | "flank" | "strike";

/**
 * Drone-lane Overlord (roster tactics push / feint). Like a player it only knows what its own 16:9 screen
 * shows (the enemy's last sighting, its own drones on screen) and its mouse stays on that screen.
 * Opening, the same for both: from where each sees the other it backs straight off the enemy's screen
 * (judged from that sighting) and holds there for `open`, right click steering its drones at the enemy
 * from behind them (repelMouse, as players chase). Then a push comes straight back down that lane and
 * attacks with left click within `attack`; a feint keeps the drones on the lane with right click while
 * the body swings out, moves round to the flank just off the enemy's screen and comes in from there.
 */
class Lane extends Base {
    private p: typeof LANE.train;
    private feint: boolean;
    private side = Math.random() < 0.5 ? 1 : -1;
    private pref = lerp(450, 750, Math.random());
    private phase: LanePhase = "out";
    private phaseAt = -1;
    /** Bearing from the enemy (last seen) to this tank when the feint left the lane, and the way it went. */
    private lane = 0;
    private swing = 0;

    public constructor(skill: number, feint: boolean, heldOut: boolean) {
        super(skill);
        this.feint = feint;
        this.p = heldOut ? LANE.heldOut : LANE.train;
        this.swing = this.p.swing;
    }

    public tick(self: TankBody, enemy: TankBody | null, game: GameServer) {
        super.tick(self, enemy, game);
        // A real pointer: clamped to this tank's screen, as Client.ts does for players.
        const f = pointerFrame(self);
        const p = self.positionData.values, obstacles: Drone[] = [];
        const visible = canSee(self, enemy) ? enemy : null;
        let closeOwn = 0, closest = Infinity;
        for (let i = 0; i <= game.entities.lastId; ++i) {
            const e = game.entities.inner[i];
            if (!(e instanceof Drone) || !e.hash || e.deletionAnimation || e.styleData.values.opacity <= 0) continue;
            const q = e.positionData.values;
            if (q.x < f.x0 || q.x > f.x1 || q.y < f.y0 || q.y > f.y1) continue;
            if (e.relationsData.values.owner === self) {
                if (visible) {
                    const d=Math.hypot(q.x-visible.positionData.values.x, q.y-visible.positionData.values.y);
                    closest=Math.min(closest,d); if (d<1000) ++closeOwn;
                }
            } else if (Math.hypot(q.x-p.x, q.y-p.y) < 1150) obstacles.push(e);
        }
        // Neither a straight push nor a false lane calls for sitting still in an incoming volley.
        // Pick the safest legal WASD direction from short extrapolations of what is actually on screen.
        if (obstacles.length) {
            const a = game.arena.arenaData.values; let best = -Infinity, bestMove = this.move;
            for (let k = 0; k < 9; ++k) {
                const ux=moveX(k), uy=moveY(k); let margin = Infinity;
                for (const t of [7, 16, 27]) {
                    const x=p.x+self.velocity.x*3+ux*(t-3)*15, y=p.y+self.velocity.y*3+uy*(t-3)*15;
                    for (const e of obstacles) {
                        const q=e.positionData.values;
                        margin = Math.min(margin, Math.hypot(x-q.x-e.velocity.x*t, y-q.y-e.velocity.y*t));
                    }
                    margin = Math.min(margin, 280 + Math.min(x-a.leftX, a.rightX-x, y-a.topY, a.bottomY-y));
                }
                const score=margin+65*(ux*moveX(this.move)+uy*moveY(this.move));
                if (score>best) {best=score;bestMove=k;}
            }
            self.inputs.movement.set({x:moveX(bestMove), y:moveY(bestMove)});
        }
        // Right lays out the off-screen lane. Once the target and a forward flight are on screen,
        // left regroups the flight on the moving target instead of continuing to spread past it.
        if (visible && closeOwn >= 2) {
            const q=visible.positionData.values;
            const look=Math.max(1,Math.min(18,closest/36));
            self.inputs.mouse.set({x:q.x+visible.velocity.x*look,y:q.y+visible.velocity.y*look});
            self.inputs.flags=InputFlags.leftclick;
        }
        const m = self.inputs.mouse;
        self.inputs.mouse.set({ x: Math.max(f.x0, Math.min(f.x1, m.x)), y: Math.max(f.y0, Math.min(f.y1, m.y)) });
    }

    protected think(self: TankBody, enemy: TankBody | null, game: GameServer) {
        if (this.phaseAt < 0) this.phaseAt = game.tick;
        if (this.seenAt < 0) return this.roam(self, game);
        const sx = self.positionData.values.x;
        const sy = self.positionData.values.y;
        const tx = enemy ? enemy.positionData.values.x : this.seenX;
        const ty = enemy ? enemy.positionData.values.y : this.seenY;
        if (this.phase === "out") {
            const off = Math.abs(sx - tx) > 1.05 * this.foeVW + 150 || Math.abs(sy - ty) > 1.05 * this.foeVH + 150;
            if (!off && game.tick - this.phaseAt < OUT_TICKS) {
                this.steer(self, game, sx - tx, sy - ty);
                this.laneDrones(self, game, tx, ty);
                return;
            }
            this.setPhase("lane", game);
        }
        if (this.phase === "lane") {
            if (game.tick - this.phaseAt < this.p.open) {
                this.move = 0;
                this.laneDrones(self, game, tx, ty);
                return;
            }
            this.setPhase(this.feint ? "swing" : "push", game);
        }
        if (this.phase === "swing" && game.tick === this.phaseAt) {
            this.lane = Math.atan2(sy - ty, sx - tx);
            // Swing out where there is room (players know where the walls are), square to the lane if need be.
            const a = game.arena.arenaData.values;
            const room = (side: number, swing: number) => {
                const x = sx + Math.cos(this.lane + side * swing) * 1500;
                const y = sy + Math.sin(this.lane + side * swing) * 1500;
                return Math.min(x - a.leftX, a.rightX - x, y - a.topY, a.bottomY - y);
            };
            if (room(this.side, this.swing) < 800 && room(-this.side, this.swing) > room(this.side, this.swing)) this.side = -this.side;
            if (room(this.side, this.swing) < 800) {
                this.swing = Math.PI / 2;
                if (room(-this.side, this.swing) > room(this.side, this.swing)) this.side = -this.side;
            }
        }
        if (this.phase === "swing") {
            const a = this.lane + this.side * this.swing;
            this.steer(self, game, Math.cos(a), Math.sin(a));
            this.laneDrones(self, game, tx, ty);
            if (game.tick - this.phaseAt >= this.p.swingTicks) this.setPhase("flank", game);
            return;
        }
        if (this.phase === "flank") {
            const a = this.lane + this.side * this.p.flank;
            const d = 1.1 * toEdge(a, this.foeVW, this.foeVH) + 150;
            const fx = tx + Math.cos(a) * d;
            const fy = ty + Math.sin(a) * d;
            this.steer(self, game, fx - sx, fy - sy);
            this.laneDrones(self, game, tx, ty);
            if (Math.hypot(fx - sx, fy - sy) < 200 || game.tick - this.phaseAt >= FLANK_TICKS) this.setPhase("strike", game);
            return;
        }
        // push / strike: straight at the enemy or where it was last seen.
        const dist = Math.hypot(tx - sx, ty - sy);
        if (enemy && dist < Math.max(this.p.attack, 1750)) {
            const speed = self.barrels[0]?.bulletAccel ?? 30;
            const [ax, ay] = this.skill > 0.4 ? lead(sx, sy, tx, ty, enemy.velocity.x, enemy.velocity.y, speed) : [tx, ty];
            this.aimAt(self, ax, ay);
            this.flags = InputFlags.leftclick;
            this.kite(self, enemy, game, this.pref + 650, lerp(250, 400, this.skill));
        } else if (enemy || (dist > 300 && game.tick - this.seenAt < SEARCH_TICKS)) {
            this.laneDrones(self, game, tx, ty);
            this.steer(self, game, tx - sx, ty - sy);
        } else {
            this.roam(self, game);
        }
    }

    private setPhase(phase: LanePhase, game: GameServer) {
        this.phase = phase;
        this.phaseAt = game.tick;
    }

    private steer(self: TankBody, game: GameServer, dx: number, dy: number) {
        const d = Math.hypot(dx, dy) || 1;
        const [wx, wy] = wallPush(game, self, 400);
        this.move = quantizeMove(dx / d + wx * 2, dy / d + wy * 2);
    }

    /**
     * Right click: the mouse behind the drones on screen as seen from (tx, ty); with none on screen,
     * behind this tank, so that drones further out keep flying away from it, down the lane.
     */
    private laneDrones(self: TankBody, game: GameServer, tx: number, ty: number) {
        const f = pointerFrame(self);
        const cam = self.cameraEntity.cameraData.values;
        const [vw, vh] = viewExtents(cam.FOV);
        let n = 0, x = 0, y = 0;
        const ents = game.entities;
        for (let id = 0; id <= ents.lastId; ++id) {
            const e = ents.inner[id];
            if (!(e instanceof Drone) || e.hash === 0 || e.deletionAnimation || e.relationsData.values.owner !== self) continue;
            const p = e.positionData.values;
            if (Math.abs(p.x - cam.cameraX) >= vw || Math.abs(p.y - cam.cameraY) >= vh) continue;
            n++;
            x += p.x;
            y += p.y;
        }
        if (n) {
            [this.mx, this.my] = repelMouse(x / n, y / n, tx, ty, f.x0, f.y0, f.x1, f.y1);
        } else {
            const d = Math.hypot(f.x - tx, f.y - ty) || 1;
            this.mx = f.x + ((f.x - tx) / d) * 1500;
            this.my = f.y + ((f.y - ty) / d) * 1500;
        }
        this.flags = InputFlags.rightclick;
    }
}

/**
 * `herd` forces the herding behaviour where the controller supports it (corner scenarios), `tactic`
 * the retreating / edge-sniping one (off-screen scenarios); otherwise both are left to chance.
 * push / feint tactics play the drone-lane Overlord (Lane), `heldOut` with its held-out parameters.
 */
export function makeController(ctrl: Ctrl, skill: number, herd = false, tactic?: Tactic, heldOut = false): Controller | null {
    if (ctrl === "drone" && (tactic === "push" || tactic === "feint")) return new Lane(skill, tactic === "feint", heldOut);
    switch (ctrl) {
        case "idle":
            return new Idle(skill);
        case "wander":
            return new Wander(skill);
        case "flee":
            return new Flee(skill);
        case "gunner":
        case "brawler":
        case "sniper":
        case "trapper":
            return new Gunner(skill, ctrl, herd, tactic);
        case "drone":
            return new Droner(skill, herd, tactic);
        case "rammer":
        case "smasher":
            return new Rammer(skill);
        case "external":
            return null;
    }
}
