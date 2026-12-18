import type GameServer from "../../diepcustom/src/Game";
import TankBody from "../../diepcustom/src/Entity/Tank/TankBody";
import ObjectEntity from "../../diepcustom/src/Entity/Object";
import Drone from "../../diepcustom/src/Entity/Tank/Projectile/Drone";
import Minion from "../../diepcustom/src/Entity/Tank/Projectile/Minion";
import Trap from "../../diepcustom/src/Entity/Tank/Projectile/Trap";
import Bullet from "../../diepcustom/src/Entity/Tank/Projectile/Bullet";
import AbstractShape from "../../diepcustom/src/Entity/Shape/AbstractShape";
import Crasher from "../../diepcustom/src/Entity/Shape/Crasher";
import { StyleFlags } from "../../diepcustom/src/Const/Enums";
import { NAMED_SLOTS, tankSlot, TANK_SLOTS } from "./roster";
import { FRAMESKIP, N_MOVE, N_BTN } from "./action";
import { opacityFor } from "../../shared/landmine";

export const S_DIM = 96;
export const T_MAX = 64;
export const F_DIM = 24;
export const N_TYPES = 8;
export const OBS_DIM = S_DIM + T_MAX * F_DIM;

export const enum Tok {
    OwnDrone = 0,
    EnemyTank = 1,
    EnemyDrone = 2,
    EnemyMinion = 3,
    EnemyBullet = 4,
    EnemyTrap = 5,
    Shape = 6,
    Crasher = 7,
}

const CAP_OWN = 10;
const CAP_TANK = 2;
const CAP_PROJ = 36;
const CAP_SHAPE = 16;
const ENEMY_SLOT = 48;
/** Bullet estimate flags, in tank one-hot slots that no tank uses (roster.ts NAMED_SLOTS). */
const BULLET_SLOT = ENEMY_SLOT + NAMED_SLOTS;
/** Belief from the enemy's drones (flag), and the aggression index; also unused tank slots. */
const DRONE_SLOT = BULLET_SLOT + 3;
export const AGGRESSION_SLOT = BULLET_SLOT + 4;
/**
 * While the enemy is off screen: its health when last seen and how long ago that was (1 = 60 s), as a
 * player remembers that the enemy that just fled was nearly dead (also unused tank slots, PLAN 11.27).
 */
export const LAST_HP_SLOT = BULLET_SLOT + 5;

/** What the agent perceives this step; reused by the action decoder for mouse anchors. */
export interface View {
    cx: number;
    cy: number;
    enemy: TankBody | null;
    /** Where the enemy anchor points: the visible enemy, else where it was last seen. */
    hasTarget: boolean;
    targetX: number;
    targetY: number;
    droneCount: number;
    droneX: number;
    droneY: number;
}

export function emptyView(): View {
    return { cx: 0, cy: 0, enemy: null, hasTarget: false, targetX: 0, targetY: 0, droneCount: 0, droneX: 0, droneY: 0 };
}

export interface Cand {
    e: ObjectEntity;
    d2: number;
}

const own: Cand[] = [];
const tanks: Cand[] = [];
const proj: Cand[] = [];
const shots: Cand[] = [];
const foeDrones: Cand[] = [];
const shapes: Cand[] = [];
/** The last encode()'s own projectiles other than drones on screen (bullets, traps, rockets; env/src/fleet.ts reads them). */
export const ownShots: Cand[] = [];
const projType: Map<ObjectEntity, Tok> = new Map();

function byDistance(a: Cand, b: Cand) {
    return a.d2 - b.d2;
}

function classifyProjectile(e: ObjectEntity): Tok {
    if (e instanceof Minion) return Tok.EnemyMinion;
    if (e instanceof Drone) return Tok.EnemyDrone;
    if (e instanceof Trap) return Tok.EnemyTrap;
    return Tok.EnemyBullet;
}

/**
 * Half extents of what a player actually sees: a 16:9 screen shows 1920/fov x 1080/fov units (the
 * same box Client.ts clamps the mouse to). ClientCamera.updateView sends a 4/3 larger area so that
 * edge entities are ready, but none of the extra area is on screen, so the bot must not use it.
 */
export function viewExtents(fov: number): [number, number] {
    return [1920 / fov / 2, 1080 / fov / 2];
}

/** Mouse clamp half extents, as in Client.ts input handling. */
export function mouseExtents(fov: number): [number, number] {
    return [1920 / fov / 2, 1080 / fov / 2];
}

export interface SelfState {
    lastMove: number;
    lastBtn: number;
    mouseX: number;
    mouseY: number;
    /** How aggressively to play, 0..1 (an observation input; duel.ts rewards it). */
    aggression: number;
    /** Entity, tick, position and velocity of the last sighting of the enemy tank (sightTick < 0 = never seen). */
    seen: TankBody | null;
    sightTick: number;
    sightX: number;
    sightY: number;
    sightVX: number;
    sightVY: number;
    /** Its health fraction at the last sighting. */
    sightHp: number;
    /**
     * Where the enemy is believed to be while off screen (world position, velocity, tick of the newest
     * information it rests on; seenTick < 0 = no idea), from one of:
     * - its last sighting, carried on with the velocity it had for up to DR_TICKS (dead reckoning);
     * - the bullets reaching the screen (fromBullets, from bulletN bullets, bulletTri = their lines cross);
     * - its drones on screen (fromDrones): it steers them from further out, DRONE_BEHIND behind them.
     * Never on the screen itself: an enemy that is not seen is not there.
     */
    seenX: number;
    seenY: number;
    seenVX: number;
    seenVY: number;
    seenTick: number;
    fromBullets: boolean;
    bulletN: number;
    bulletTri: boolean;
    fromDrones: boolean;
}

/** An enemy that left the screen is remembered this long (60 s), as a player would. */
export const MEMORY_TICKS = 1500;
/** A sighting this recent (1 s) beats a bullet estimate. */
const SIGHT_PRIORITY_TICKS = 25;
/** Slower projectiles (traps, spent bullets) say little about where they came from. */
const BULLET_MIN_SPEED = 5;
/** A direction-only bullet estimate is put this far beyond where the bullet lines leave the screen. */
const SOURCE_MARGIN = 400;
/**
 * Dead reckoning: a lost enemy is assumed to keep its last seen velocity this long (2 s). In
 * bot-vs-bot duels this halved the error 1-4 s after losing sight (bot/src/offscreen.ts).
 */
const DR_TICKS = 50;
/** Enemy drones on screen replace a sighting older than this (8 s; before, dead reckoning is better), or stand in when there is none. */
const DRONE_AFTER_TICKS = 200;
const DRONE_MIN = 2;
/** An enemy is assumed this far behind its drones, as seen from the agent (offscreen.ts: 800-1500 fit best). */
const DRONE_BEHIND = 1200;
/** A belief that falls on the screen is pushed out to this far beyond the screen edge (about a tank's size). */
const OFFSCREEN_MARGIN = 100;

export function newSelfState(x = 0, y = 0): SelfState {
    return {
        lastMove: 0, lastBtn: 0, mouseX: x, mouseY: y, aggression: 0, seen: null, sightTick: -1, sightX: 0, sightY: 0, sightVX: 0, sightVY: 0, sightHp: 0,
        seenX: 0, seenY: 0, seenVX: 0, seenVY: 0, seenTick: -1, fromBullets: false, bulletN: 0, bulletTri: false, fromDrones: false,
    };
}

interface Source {
    x: number;
    y: number;
    n: number;
    tri: boolean;
}

/**
 * Where on-screen enemy bullets were fired from, read the way players read them: every bullet lies on
 * a line back to its shooter. Lines that cross (spread barrels, or shots at a moving target) fix the
 * point by least squares; parallel ones only give the direction, so the guess is SOURCE_MARGIN beyond
 * where they leave the screen [cx - vw, cx + vw] x [cy - vh, cy + vh].
 */
function bulletSource(bullets: Cand[], cx: number, cy: number, vw: number, vh: number, sx: number, sy: number): Source | null {
    let n = 0, a11 = 0, a12 = 0, a22 = 0, b1 = 0, b2 = 0, ex = 0, ey = 0;
    let dxs = 0, dys = 0, back = 0;
    for (const c of bullets) {
        const v = c.e.velocity;
        const speed = Math.hypot(v.x, v.y);
        if (speed < BULLET_MIN_SPEED) continue;
        const dx = v.x / speed;
        const dy = v.y / speed;
        const x = c.e.positionData.values.x;
        const y = c.e.positionData.values.y;
        const tx = dx > 0 ? (x - (cx - vw)) / dx : dx < 0 ? (x - (cx + vw)) / dx : Infinity;
        const ty = dy > 0 ? (y - (cy - vh)) / dy : dy < 0 ? (y - (cy + vh)) / dy : Infinity;
        const t = Math.max(0, Math.min(tx, ty));
        ex += x - dx * t;
        ey += y - dy * t;
        const m11 = 1 - dx * dx;
        const m12 = -dx * dy;
        const m22 = 1 - dy * dy;
        a11 += m11;
        a12 += m12;
        a22 += m22;
        b1 += m11 * x + m12 * y;
        b2 += m12 * x + m22 * y;
        dxs += dx;
        dys += dy;
        back += dx * x + dy * y;
        n++;
    }
    if (!n) return null;
    ex /= n;
    ey /= n;
    const ol = Math.hypot(ex - sx, ey - sy) || 1;
    const fx = ex + ((ex - sx) / ol) * SOURCE_MARGIN;
    const fy = ey + ((ey - sy) / ol) * SOURCE_MARGIN;
    // Smallest eigenvalue of sum(I - d d^T): about n * (1 - cos(angle between the lines)) / 2.
    const tr = a11 + a22;
    const minEig = tr / 2 - Math.sqrt(Math.max(0, (tr * tr) / 4 - (a11 * a22 - a12 * a12)));
    if (minEig > 0.02 * n) {
        const lam = 0.05 * n;
        const A11 = a11 + lam;
        const A22 = a22 + lam;
        const det = A11 * A22 - a12 * a12;
        const x = (A22 * (b1 + lam * fx) - a12 * (b2 + lam * fy)) / det;
        const y = (A11 * (b2 + lam * fy) - a12 * (b1 + lam * fx)) / det;
        // behind the bullets on average (where they came from) and within bullet range
        if (dxs * x + dys * y - back < 0 && Math.hypot(x - sx, y - sy) < 6000) return { x, y, n, tri: true };
    }
    return { x: fx, y: fy, n, tri: false };
}

function forget(st: SelfState) {
    st.seenTick = -1;
    st.fromBullets = false;
    st.fromDrones = false;
}

/** What remember() needs about the agent's screen and the arena. */
interface Frame {
    sx: number;
    sy: number;
    cx: number;
    cy: number;
    vw: number;
    vh: number;
    left: number;
    right: number;
    top: number;
    bottom: number;
}

function setBelief(st: SelfState, f: Frame, x: number, y: number) {
    st.seenX = Math.max(f.left + 50, Math.min(f.right - 50, x));
    st.seenY = Math.max(f.top + 50, Math.min(f.bottom - 50, y));
}

/** Moves the belief out along the line from the agent until it is OFFSCREEN_MARGIN beyond the screen. */
function keepOffScreen(st: SelfState, f: Frame) {
    const x0 = f.cx - f.vw, x1 = f.cx + f.vw, y0 = f.cy - f.vh, y1 = f.cy + f.vh;
    if (st.seenX <= x0 - OFFSCREEN_MARGIN || st.seenX >= x1 + OFFSCREEN_MARGIN || st.seenY <= y0 - OFFSCREEN_MARGIN || st.seenY >= y1 + OFFSCREEN_MARGIN) return;
    let dx = st.seenX - f.sx;
    let dy = st.seenY - f.sy;
    let len = Math.hypot(dx, dy);
    if (len < 1) {
        dx = st.sightVX || 1;
        dy = st.sightVY;
        len = Math.hypot(dx, dy);
    }
    const ux = dx / len, uy = dy / len;
    const tx = ux > 0 ? (x1 + OFFSCREEN_MARGIN - f.sx) / ux : ux < 0 ? (x0 - OFFSCREEN_MARGIN - f.sx) / ux : Infinity;
    const ty = uy > 0 ? (y1 + OFFSCREEN_MARGIN - f.sy) / uy : uy < 0 ? (y0 - OFFSCREEN_MARGIN - f.sy) / uy : Infinity;
    const t = Math.min(tx, ty);
    setBelief(st, f, f.sx + ux * t, f.sy + uy * t);
}

/**
 * Updates the belief about the enemy; it is only dropped when it expires or the enemy died on screen.
 * `bullets` = where on-screen enemy bullets come from, `drones` = enemy drones on screen.
 */
function remember(game: GameServer, st: SelfState, enemy: TankBody | null, bullets: Source | null, drones: Cand[], f: Frame) {
    const tick = game.tick;
    if (enemy) {
        st.seen = enemy;
        st.sightTick = tick;
        st.seenX = st.sightX = enemy.positionData.values.x;
        st.seenY = st.sightY = enemy.positionData.values.y;
        st.seenVX = st.sightVX = enemy.velocity.x;
        st.seenVY = st.sightVY = enemy.velocity.y;
        const hp = enemy.healthData.values;
        st.sightHp = hp.maxHealth > 0 ? hp.health / hp.maxHealth : 0;
        st.seenTick = tick;
        st.fromBullets = false;
        st.fromDrones = false;
        return;
    }
    const s = st.seen;
    if (st.sightTick >= 0 && tick - st.sightTick <= 2 * FRAMESKIP && (!s || s.hash === 0 || s.deletionAnimation !== null)) {
        st.seen = null;
        st.sightTick = -1;
        forget(st);
        return;
    }
    const fromSight = st.seenTick >= 0 && !st.fromBullets && !st.fromDrones;
    const sightAge = st.sightTick >= 0 ? tick - st.sightTick : Infinity;
    if (bullets && (st.seenTick < 0 || !fromSight || sightAge > SIGHT_PRIORITY_TICKS)) {
        setBelief(st, f, bullets.x, bullets.y);
        st.seenVX = 0;
        st.seenVY = 0;
        st.seenTick = tick;
        st.fromBullets = true;
        st.fromDrones = false;
        st.bulletN = bullets.n;
        st.bulletTri = bullets.tri;
    } else if (drones.length >= DRONE_MIN && (st.seenTick < 0 || st.fromDrones || tick - st.seenTick > DRONE_AFTER_TICKS)) {
        let x = 0, y = 0;
        for (const c of drones) {
            x += c.e.positionData.values.x;
            y += c.e.positionData.values.y;
        }
        x /= drones.length;
        y /= drones.length;
        const len = Math.hypot(x - f.sx, y - f.sy) || 1;
        setBelief(st, f, x + ((x - f.sx) / len) * DRONE_BEHIND, y + ((y - f.sy) / len) * DRONE_BEHIND);
        st.seenVX = 0;
        st.seenVY = 0;
        st.seenTick = tick;
        st.fromBullets = false;
        st.fromDrones = true;
    } else if (fromSight) {
        const k = Math.min(sightAge, DR_TICKS);
        setBelief(st, f, st.sightX + st.sightVX * k, st.sightY + st.sightVY * k);
    }
    if (st.seenTick < 0) return;
    if (tick - st.seenTick > MEMORY_TICKS) forget(st);
    else keepOffScreen(st, f);
}

/**
 * Writes one observation for `self` into out[off .. off + OBS_DIM) and returns the perceived view.
 * Only entities at least partly on this tank's 16:9 screen are used (see viewExtents).
 */
export function encode(game: GameServer, self: TankBody, st: SelfState, out: Float32Array, off: number): View {
    out.fill(0, off, off + OBS_DIM);
    const cam = self.cameraEntity.cameraData.values;
    const fov = cam.FOV;
    const [vw, vh] = viewExtents(fov);
    const [mw, mh] = mouseExtents(fov);
    const cx = cam.cameraX;
    const cy = cam.cameraY;
    const sx = self.positionData.values.x;
    const sy = self.positionData.values.y;
    const svx = self.velocity.x;
    const svy = self.velocity.y;

    own.length = tanks.length = proj.length = shots.length = foeDrones.length = shapes.length = ownShots.length = 0;
    projType.clear();

    const inner = game.entities.inner;
    const lastId = game.entities.lastId;
    for (let id = 0; id <= lastId; ++id) {
        const e = inner[id];
        if (!e || e.hash === 0 || !(e instanceof ObjectEntity)) continue;
        if (e === self || e.isChild || e.deletionAnimation || !e.isPhysical) continue;
        if (opacityFor(e, self) === 0) continue;
        const ph = e.physicsData.values;
        const halfW = ph.sides === 2 ? ph.size / 2 : ph.size;
        const halfH = ph.sides === 2 ? ph.width / 2 : ph.size;
        const ex = e.positionData.values.x;
        const ey = e.positionData.values.y;
        if (ex - halfW >= cx + vw || ex + halfW <= cx - vw || ey - halfH >= cy + vh || ey + halfH <= cy - vh) continue;
        const d2 = (ex - sx) ** 2 + (ey - sy) ** 2;
        if (e instanceof TankBody) tanks.push({ e, d2 });
        else if (e instanceof AbstractShape) shapes.push({ e, d2 });
        else if (e instanceof Bullet) {
            if (e.relationsData.values.owner === self) {
                if (e instanceof Drone) own.push({ e, d2 });
                else ownShots.push({ e, d2 });
            } else {
                const type = classifyProjectile(e);
                proj.push({ e, d2 });
                projType.set(e, type);
                if (type === Tok.EnemyBullet) shots.push({ e, d2 });
                else if (type === Tok.EnemyDrone) foeDrones.push({ e, d2 });
            }
        }
    }
    own.sort(byDistance);
    tanks.sort(byDistance);
    proj.sort(byDistance);
    shapes.sort(byDistance);

    let t = 0;
    const base = off + S_DIM;
    const token = (c: Cand, type: Tok) => {
        if (t >= T_MAX) return;
        const e = c.e;
        const o = base + t * F_DIM;
        const dx = e.positionData.values.x - sx;
        const dy = e.positionData.values.y - sy;
        const dist = Math.sqrt(c.d2) || 1e-6;
        const vx = e.velocity.x;
        const vy = e.velocity.y;
        out[o + type] = 1;
        out[o + 8] = dx / 1000;
        out[o + 9] = dy / 1000;
        out[o + 10] = dist / 1000;
        out[o + 11] = vx / 40;
        out[o + 12] = vy / 40;
        out[o + 13] = (vx - svx) / 40;
        out[o + 14] = (vy - svy) / 40;
        out[o + 15] = e.physicsData.values.size / 100;
        const hd = (e as any).healthData;
        if (hd) {
            const mh = hd.values.maxHealth;
            out[o + 16] = mh > 0 ? hd.values.health / mh : 0;
            out[o + 17] = Math.log1p(Math.max(0, mh)) / 7;
        }
        out[o + 18] = opacityFor(e, self);
        const ang = e.positionData.values.angle;
        out[o + 19] = Math.cos(ang);
        out[o + 20] = Math.sin(ang);
        if (type === Tok.EnemyTank) {
            out[o + 21] = e.styleData.values.flags & StyleFlags.isFlashing ? 1 : 0;
            out[o + 22] = tankSlot((e as TankBody).currentTank as number) / TANK_SLOTS;
        }
        out[o + 23] = -((dx * (vx - svx) + dy * (vy - svy)) / dist) / 40;
        t++;
    };

    let droneCount = 0;
    let dxs = 0;
    let dys = 0;
    for (let i = 0; i < own.length; ++i) {
        droneCount++;
        dxs += own[i].e.positionData.values.x;
        dys += own[i].e.positionData.values.y;
        if (i < CAP_OWN) token(own[i], Tok.OwnDrone);
    }
    for (let i = 0; i < tanks.length && i < CAP_TANK; ++i) token(tanks[i], Tok.EnemyTank);
    for (let i = 0; i < proj.length && i < CAP_PROJ; ++i) token(proj[i], projType.get(proj[i].e) as Tok);
    for (let i = 0; i < shapes.length && i < CAP_SHAPE; ++i) token(shapes[i], shapes[i].e instanceof Crasher ? Tok.Crasher : Tok.Shape);

    const enemy = tanks.length ? (tanks[0].e as TankBody) : null;
    const droneX = droneCount ? dxs / droneCount : sx;
    const droneY = droneCount ? dys / droneCount : sy;

    // Self features
    const arena = game.arena.arenaData.values;
    const half = (arena.rightX - arena.leftX) / 2;
    const hp = self.healthData.values;
    const s = off;
    out[s + 0] = hp.maxHealth > 0 ? hp.health / hp.maxHealth : 0;
    out[s + 1] = Math.log1p(hp.maxHealth) / 7;
    out[s + 2] = svx / 40;
    out[s + 3] = svy / 40;
    out[s + 4] = sx / half;
    out[s + 5] = sy / half;
    out[s + 6] = Math.min(4, (sx - arena.leftX) / 1000);
    out[s + 7] = Math.min(4, (arena.rightX - sx) / 1000);
    out[s + 8] = Math.min(4, (sy - arena.topY) / 1000);
    out[s + 9] = Math.min(4, (arena.bottomY - sy) / 1000);
    out[s + 10] = half / 2000;
    out[s + 11] = droneCount / 8;
    out[s + 12] = Math.min(1, (game.tick - (self as any).lastDamageTick) / 750);
    out[s + 13] = self.styleData.values.flags & StyleFlags.isFlashing ? 1 : 0;
    out[s + 14 + Math.max(0, Math.min(N_MOVE - 1, st.lastMove))] = 1;
    out[s + 14 + N_MOVE + Math.max(0, Math.min(N_BTN - 1, st.lastBtn))] = 1;
    out[s + 26] = (st.mouseX - sx) / mw;
    out[s + 27] = (st.mouseY - sy) / mh;
    if (enemy) {
        const ep = enemy.positionData.values;
        const edx = ep.x - sx;
        const edy = ep.y - sy;
        const ehp = enemy.healthData.values;
        out[s + 28] = 1;
        out[s + 29] = edx / 1000;
        out[s + 30] = edy / 1000;
        out[s + 31] = Math.sqrt(edx * edx + edy * edy) / 1000;
        out[s + 32] = ehp.maxHealth > 0 ? ehp.health / ehp.maxHealth : 0;
        out[s + 33] = enemy.velocity.x / 40;
        out[s + 34] = enemy.velocity.y / 40;
        out[s + 41] = enemy.physicsData.values.size / 100;
        out[s + ENEMY_SLOT + tankSlot(enemy.currentTank as number)] = 1;
        if (droneCount) {
            let md = 0;
            for (let i = 0; i < own.length; ++i) {
                const p = own[i].e.positionData.values;
                md += Math.sqrt((p.x - ep.x) ** 2 + (p.y - ep.y) ** 2);
            }
            out[s + 38] = md / droneCount / 1000;
        }
    }
    if (droneCount) {
        out[s + 35] = (droneX - sx) / 1000;
        out[s + 36] = (droneY - sy) / 1000;
        let spread = 0;
        for (let i = 0; i < own.length; ++i) {
            const p = own[i].e.positionData.values;
            spread += Math.sqrt((p.x - droneX) ** 2 + (p.y - droneY) ** 2);
        }
        out[s + 37] = spread / droneCount / 1000;
    }
    out[s + 39] = Math.min(proj.length, CAP_PROJ) / CAP_PROJ;
    out[s + 40] = Math.min(shapes.length, CAP_SHAPE) / CAP_SHAPE;

    // Enemy off screen: where it is believed to be, from its last sighting, its bullets or its drones.
    // Slots 42..47 and 85..91 were never written before, so older checkpoints only need their
    // (untrained) input weights for them zeroed (tools/zero_inputs.py).
    const frame: Frame = { sx, sy, cx, cy, vw, vh, left: arena.leftX, right: arena.rightX, top: arena.topY, bottom: arena.bottomY };
    remember(game, st, enemy, enemy ? null : bulletSource(shots, cx, cy, vw, vh, sx, sy), foeDrones, frame);
    const remembered = !enemy && st.seenTick >= 0;
    if (remembered) {
        out[s + 42] = 1;
        out[s + 43] = (st.seenX - sx) / 1000;
        out[s + 44] = (st.seenY - sy) / 1000;
        out[s + 45] = (game.tick - st.seenTick) / MEMORY_TICKS;
        out[s + 46] = st.seenVX / 40;
        out[s + 47] = st.seenVY / 40;
        if (st.fromBullets) {
            out[s + BULLET_SLOT] = 1;
            out[s + BULLET_SLOT + 1] = Math.min(1, st.bulletN / 8);
            out[s + BULLET_SLOT + 2] = st.bulletTri ? 1 : 0;
        }
        if (st.fromDrones) out[s + DRONE_SLOT] = 1;
        if (st.sightTick >= 0) {
            out[s + LAST_HP_SLOT] = st.sightHp;
            out[s + LAST_HP_SLOT + 1] = Math.min(1, (game.tick - st.sightTick) / MEMORY_TICKS);
        }
    }
    out[s + AGGRESSION_SLOT] = st.aggression;
    const hasTarget = !!enemy || remembered;
    const targetX = enemy ? enemy.positionData.values.x : st.seenX;
    const targetY = enemy ? enemy.positionData.values.y : st.seenY;

    return { cx, cy, enemy, hasTarget, targetX, targetY, droneCount, droneX, droneY };
}
