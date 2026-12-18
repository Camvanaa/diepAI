// Fleet mode: one policy plays every terminal tank class. The catalog is derived from the engine's
// upgrade tree; observations get an extra block after the usual OBS_DIM (the Overlord-only layout
// is unchanged), so that the policy knows which tank it is and what its controls do.
import TankDefinitions from "../../diepcustom/src/Const/TankDefinitions.json";
import type TankBody from "../../diepcustom/src/Entity/Tank/TankBody";
import { CameraFlags } from "../../diepcustom/src/Const/Enums";
import { AGENT_BUILD, AGENT_TANK, parseKeyBuild, primaryKeyBuild, STAT_COUNT, STAT_POINTS_LV45 } from "./roster";
import { ownShots, SelfState, View, viewExtents } from "./obs";
import { BTN_BOTH } from "./action";

interface BarrelDef {
    bullet: { type: string };
    droneCount?: number;
    canControlDrones?: boolean;
}

interface TankDef {
    id: number;
    name: string;
    levelRequirement: number;
    upgrades: number[];
    flags: { invisibility?: boolean; zoomAbility?: boolean; devOnly?: boolean };
    barrels: BarrelDef[];
    stats: { name: string; max: number }[];
    postAddon: string | null;
}

export interface FleetEntry {
    name: string;
    id: number;
    /** Stat levels in engine order (roster.ts); the Overlord keeps the bot's 02377707. */
    build: number[];
    /** The same build in the usual key order notation. */
    keyBuild: string;
    /** Has drone / minion / necro / swarm barrels. */
    drones: boolean;
    /** Has drones that follow the mouse (left = attack, right = repel); their right click steers via repelMouse. */
    controlDrones: boolean;
    bullets: boolean;
    traps: boolean;
    zoom: boolean;
    invis: boolean;
    auto: boolean;
    /** No barrels or turrets. Landmine can still use the secondary action to cloak. */
    bodyOnly: boolean;
    necro: boolean;
    swarm: boolean;
    /** Drones it can hold at its build (0 = none or unlimited swarms). */
    maxDrones: number;
}

const DRONE_TYPES = new Set(["drone", "minion", "necrodrone", "swarm"]);
const defs = (TankDefinitions as unknown as (TankDef | null)[]).filter((d): d is TankDef => !!d);
const byId = new Map(defs.map((d) => [d.id, d]));

/** Clamps a build to the tank's limits and the level 45 point budget, deterministically. */
export function fitBuild(build: number[], limits: number[]): number[] {
    const b = build.map((v, i) => Math.max(0, Math.min(v, limits[i])));
    const budget = Math.min(STAT_POINTS_LV45, limits.reduce((x, y) => x + y, 0));
    let total = b.reduce((x, y) => x + y, 0);
    for (let i = 0; total < budget; i = (i + 1) % STAT_COUNT) {
        if (b[i] < limits[i]) {
            b[i]++;
            total++;
        }
    }
    for (let i = STAT_COUNT - 1; total > budget; i = (i + STAT_COUNT - 1) % STAT_COUNT) {
        if (b[i] > 0) {
            b[i]--;
            total--;
        }
    }
    return b;
}

function entryOf(def: TankDef): FleetEntry {
    const limits = def.stats.map((s) => s.max);
    const keyBuild = def.name === "Fighter" ? "0/0/0/5/7/7/7/7" : primaryKeyBuild(def.name);
    const build = def.name === AGENT_TANK ? AGENT_BUILD.slice() : fitBuild(parseKeyBuild(keyBuild), limits);
    const types = def.barrels.map((b) => b.bullet.type);
    const reload = build[1];
    let maxDrones = 0;
    for (const b of def.barrels) {
        if (b.bullet.type === "necrodrone") maxDrones += 11 + reload;
        else if (DRONE_TYPES.has(b.bullet.type) && b.bullet.type !== "swarm" && typeof b.droneCount === "number") maxDrones += b.droneCount;
    }
    const auto = !!def.postAddon && def.postAddon.startsWith("auto");
    return {
        name: def.name,
        id: def.id,
        build,
        keyBuild: build.slice().reverse().join("/"),
        drones: types.some((t) => DRONE_TYPES.has(t)),
        controlDrones: def.barrels.some((b) => DRONE_TYPES.has(b.bullet.type) && b.canControlDrones === true),
        bullets: types.some((t) => !DRONE_TYPES.has(t) && t !== "trap"),
        traps: types.includes("trap"),
        zoom: !!def.flags.zoomAbility,
        invis: !!def.flags.invisibility,
        auto,
        bodyOnly: def.barrels.length === 0 && !auto,
        necro: types.includes("necrodrone"),
        swarm: types.includes("swarm"),
        maxDrones,
    };
}

/**
 * Every class a player can reach from the basic Tank through the upgrade tree that cannot upgrade
 * further and needs level 45 (31 with this engine), Overlord first, then by tank id.
 */
function deriveCatalog(): FleetEntry[] {
    const seen = new Set<number>();
    const stack = [0];
    const terminal: TankDef[] = [];
    while (stack.length) {
        const id = stack.pop() as number;
        if (seen.has(id)) continue;
        seen.add(id);
        const def = byId.get(id);
        if (!def) continue;
        if (!def.upgrades.length && def.levelRequirement === 45 && !def.flags.devOnly) terminal.push(def);
        for (const u of def.upgrades) stack.push(u);
    }
    terminal.sort((a, b) => (a.name === AGENT_TANK ? -1 : b.name === AGENT_TANK ? 1 : a.id - b.id));
    return terminal.map(entryOf);
}

export const FLEET: FleetEntry[] = deriveCatalog();
export const FLEET_OL = FLEET.findIndex((e) => e.name === AGENT_TANK);

/** Extra observation block (after OBS_DIM), written by encodeFleet. */
export const X_CLASSES = 32;
const X_CAPS = 32;
const X_MAXDRONES = 42;
const X_STATS = 43;
const X_OPACITY = 51;
const X_ZOOMED = 52;
const X_CAM = 53;
const X_VIEW = 55;
const X_BOTH = 57;
const X_SHOTS = 58;
const X_SHOT_POS = 59;
const X_SHOT_NEAR = 61;
const X_SPEED = 62;
const X_RELOAD = 63;
export const X_DIM = 64;
const SHOT_CAP = 20;

/** Fleet mode only (the Overlord-only env never needs the catalog): it must fit the observation block. */
export function checkFleetCatalog() {
    if (!FLEET.length || FLEET.length > X_CLASSES || FLEET_OL !== 0) throw new Error(`fleet catalog does not fit the observation (${FLEET.length} classes)`);
}

/** Writes the fleet block for `tank` (catalog entry `cls`) right after encode() wrote its usual observation. */
export function encodeFleet(tank: TankBody, cls: number, st: SelfState, view: View, out: Float32Array, off: number) {
    out.fill(0, off, off + X_DIM);
    const e = FLEET[cls];
    out[off + cls] = 1;
    const caps = [e.drones, e.controlDrones, e.bullets, e.traps, e.zoom, e.invis, e.auto, e.bodyOnly, e.necro, e.swarm];
    for (let i = 0; i < caps.length; ++i) out[off + X_CAPS + i] = caps[i] ? 1 : 0;
    out[off + X_MAXDRONES] = e.maxDrones / 24;
    const cam = tank.cameraEntity.cameraData.values;
    const levels = cam.statLevels.values;
    for (let i = 0; i < STAT_COUNT; ++i) out[off + X_STATS + i] = levels[i] / 10;
    out[off + X_OPACITY] = tank.styleData.values.opacity;
    const sx = tank.positionData.values.x;
    const sy = tank.positionData.values.y;
    out[off + X_ZOOMED] = cam.flags & CameraFlags.usesCameraCoords ? 1 : 0;
    out[off + X_CAM] = (cam.cameraX - sx) / 1000;
    out[off + X_CAM + 1] = (cam.cameraY - sy) / 1000;
    const [vw, vh] = viewExtents(cam.FOV);
    out[off + X_VIEW] = vw / 1000;
    out[off + X_VIEW + 1] = vh / 1000;
    out[off + X_BOTH] = st.lastBtn === BTN_BOTH ? 1 : 0;
    // Own bullets / traps / rockets on screen (the token list only has own drones).
    const n = ownShots.length;
    if (n) {
        let mx = 0, my = 0, near = Infinity;
        const enemy = view.enemy;
        for (const c of ownShots) {
            const p = c.e.positionData.values;
            mx += p.x;
            my += p.y;
            if (enemy) near = Math.min(near, Math.hypot(p.x - enemy.positionData.values.x, p.y - enemy.positionData.values.y));
        }
        out[off + X_SHOTS] = Math.min(n, SHOT_CAP) / SHOT_CAP;
        out[off + X_SHOT_POS] = (mx / n - sx) / 1000;
        out[off + X_SHOT_POS + 1] = (my / n - sy) / 1000;
        if (enemy) out[off + X_SHOT_NEAR] = Math.min(near, 4000) / 1000;
    }
    out[off + X_SPEED] = cam.movementSpeed / 4;
    out[off + X_RELOAD] = tank.reloadTime / 15;
}

/** Catalog as sent in the worker handshake (and stored in fleet checkpoints). */
export function fleetHello() {
    checkFleetCatalog();
    return {
        version: 1,
        x_dim: X_DIM,
        x_classes: X_CLASSES,
        catalog: FLEET.map((e) => ({
            name: e.name, id: e.id, build: e.keyBuild, drones: e.drones, control_drones: e.controlDrones, bullets: e.bullets,
            traps: e.traps, zoom: e.zoom, invis: e.invis, auto: e.auto, body_only: e.bodyOnly,
        })),
    };
}
