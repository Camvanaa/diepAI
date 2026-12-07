import type TankBody from "../../diepcustom/src/Entity/Tank/TankBody";
import { InputFlags } from "../../diepcustom/src/Const/Enums";
import type { SelfState, View } from "./obs";
import { mouseExtents } from "./obs";

/** Game ticks per decision; the action is held for all of them. */
export const FRAMESKIP = 2;
/** Movement: 0 = stop, 1..8 = WASD directions starting east, clockwise (screen y points down). */
export const N_MOVE = 9;
/**
 * Buttons: 0 = none (drones auto-attack), 1 = left (drones go to mouse), 2 = right (drones repel).
 * Right click with the enemy anchor steers the drones at the target point (see repelMouse).
 */
export const N_BTN = 3;
/**
 * Fleet runs (env/src/fleet.ts) add button 3 = left + right held together: a Predator zooms and fires,
 * drones repel (as with right alone), Hybrid fires while its AI drones work.
 */
export const N_BTN_FLEET = 4;
export const BTN_BOTH = 3;
/** Mouse anchor: 0 = own tank, 1 = enemy tank (nearest visible, else its last sighting), 2 = centroid of own drones. */
export const N_ANCHOR = 3;
/** Mouse offset from the anchor: 0 = none, else 16 directions x 7 radii. */
export const OFFSET_DIRS = 16;
export const OFFSET_RADII = [50, 120, 250, 450, 750, 1150, 1700];
export const N_OFFSET = 1 + OFFSET_DIRS * OFFSET_RADII.length;
export const ACTION_HEADS = [N_MOVE, N_BTN, N_ANCHOR, N_OFFSET];

const MOVE_X = new Float64Array(N_MOVE);
const MOVE_Y = new Float64Array(N_MOVE);
for (let m = 1; m < N_MOVE; ++m) {
    MOVE_X[m] = Math.cos(((m - 1) * Math.PI) / 4);
    MOVE_Y[m] = Math.sin(((m - 1) * Math.PI) / 4);
}

export function moveX(m: number) {
    return MOVE_X[m] ?? 0;
}

export function moveY(m: number) {
    return MOVE_Y[m] ?? 0;
}

/** Nearest of the 9 movement options to a desired direction (zero vector = stop). */
export function quantizeMove(dx: number, dy: number): number {
    if (dx * dx + dy * dy < 1e-6) return 0;
    const k = Math.round(Math.atan2(dy, dx) / (Math.PI / 4));
    return ((k % 8) + 8) % 8 + 1;
}

/**
 * Finish-off rule of the in-server bot (PLAN 11.27): an enemy that left the screen at most FINISH_TICKS
 * (2 s) ago below FINISH_HP of its health gets chased with right click on its anchor. Players kept
 * escaping the bot that way; forcing it in simulated duels doubled the damage dealt in those moments
 * without costing wins (bot/out/tactics.js FORCE=finishoff), unlike broader right-click rules.
 */
export const FINISH_HP = 0.5;
export const FINISH_TICKS = 50;

export function finishOff(st: SelfState, view: View, tick: number) {
    return !view.enemy && view.hasTarget && st.sightTick >= 0 && tick - st.sightTick <= FINISH_TICKS && st.sightHp < FINISH_HP;
}

/** Right-click steering keeps the mouse this far behind the drones, as far as the screen allows. */
const REPEL_MIN = 300;
const REPEL_MAX = 1500;

/**
 * Mouse position that makes drones at (dx, dy) fly towards (tx, ty) with right click, the way players
 * chase with repel: behind the drones as seen from the target, on the screen box [x0, x1] x [y0, y1].
 * The target itself may be off screen, where left click cannot send the drones.
 */
export function repelMouse(dx: number, dy: number, tx: number, ty: number, x0: number, y0: number, x1: number, y1: number): [number, number] {
    const len = Math.hypot(tx - dx, ty - dy);
    if (len < 1e-3) return [dx, dy];
    const nx = (tx - dx) / len;
    const ny = (ty - dy) / len;
    let r = Math.min(REPEL_MAX, Math.max(REPEL_MIN, len));
    if (nx > 0) r = Math.min(r, (dx - x0) / nx);
    else if (nx < 0) r = Math.min(r, (dx - x1) / nx);
    if (ny > 0) r = Math.min(r, (dy - y0) / ny);
    else if (ny < 0) r = Math.min(r, (dy - y1) / ny);
    r = Math.max(0, r);
    return [dx - nx * r, dy - ny * r];
}

/** Applies the mouse and button part of an action; movement is applied every tick by the caller. */
export function applyPointer(tank: TankBody, view: View, btn: number, anchor: number, offset: number, repel?: boolean): [number, number] {
    const [mx, my] = pointerTarget(tank, view, btn, anchor, offset, repel);
    tank.inputs.mouse.set({ x: mx, y: my });
    tank.inputs.flags = btn === 1 ? InputFlags.leftclick : btn === 2 ? InputFlags.rightclick : btn === BTN_BOTH ? InputFlags.leftclick | InputFlags.rightclick : 0;
    return [mx, my];
}

/** What the mouse position of an action depends on besides the view: the tank and its mouse box. */
export interface PointerFrame {
    x: number;
    y: number;
    x0: number;
    x1: number;
    y0: number;
    y1: number;
}

export function pointerFrame(tank: TankBody): PointerFrame {
    const pos = tank.positionData.values;
    const [mw, mh] = mouseExtents(tank.cameraEntity.cameraData.values.FOV);
    const cam = tank.cameraEntity.cameraData.values;
    return { x: pos.x, y: pos.y, x0: cam.cameraX - mw, x1: cam.cameraX + mw, y0: cam.cameraY - mh, y1: cam.cameraY + mh };
}

/** Where applyPointer puts the mouse for this action (on the screen box). */
export function pointerTarget(tank: TankBody, view: View, btn: number, anchor: number, offset: number, repel?: boolean): [number, number] {
    return pointerTargetIn(pointerFrame(tank), view, btn, anchor, offset, repel);
}

/**
 * pointerTarget for a frame taken earlier (players' actions are read after the tick, env/src/imitate.ts).
 * `repel` = steer drones with right click on the enemy anchor (repelMouse); default: button 2, as for
 * the Overlord. Fleet tanks pass whether they have drones that follow the mouse (fleet.ts controlDrones).
 */
export function pointerTargetIn(f: PointerFrame, view: View, btn: number, anchor: number, offset: number, repel?: boolean): [number, number] {
    let ax = f.x;
    let ay = f.y;
    if (anchor === 1 && view.hasTarget) {
        ax = view.targetX;
        ay = view.targetY;
    } else if (anchor === 2 && view.droneCount > 0) {
        ax = view.droneX;
        ay = view.droneY;
    }
    if (offset > 0 && offset < N_OFFSET) {
        const k = offset - 1;
        const r = OFFSET_RADII[Math.floor(k / OFFSET_DIRS)];
        const a = ((k % OFFSET_DIRS) * 2 * Math.PI) / OFFSET_DIRS;
        ax += Math.cos(a) * r;
        ay += Math.sin(a) * r;
    }
    const { x0, x1, y0, y1 } = f;
    if ((repel ?? btn === 2) && anchor === 1 && view.hasTarget) {
        const dx = view.droneCount > 0 ? view.droneX : f.x;
        const dy = view.droneCount > 0 ? view.droneY : f.y;
        [ax, ay] = repelMouse(dx, dy, ax, ay, x0, y0, x1, y1);
    }
    return [Math.max(x0, Math.min(x1, ax)), Math.max(y0, Math.min(y1, ay))];
}
