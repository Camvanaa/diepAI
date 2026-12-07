// Spectators nothing in the game can see or touch (PLAN 11.31). A spectator gets a TankBody with the
// Spectator dev tank that is not physical, so it is never put into the collision grid: nothing collides
// with it, other players' cameras never receive it (their views come from the grid) and the bot's
// observation skips it (env/src/obs.ts skips non-physical entities), as do bot targeting and spawn
// placement. It is also fully transparent and left off the scoreboard (server.ts).
// The camera follows the duel (between the bot and the player), the bot, the player, or moves freely
// (WASD, right click teleports); left click cycles these. The field of view is set with bot_zoom
// (the mouse wheel sends it, bot/client/spectator.js).
import type Client from "../../diepcustom/src/Client";
import type GameServer from "../../diepcustom/src/Game";
import TankBody from "../../diepcustom/src/Entity/Tank/TankBody";
import ObjectEntity from "../../diepcustom/src/Entity/Object";
import { DevTank } from "../../diepcustom/src/Const/DevTankDefinitions";
import { CameraFlags, InputFlags } from "../../diepcustom/src/Const/Enums";
import { EntityStateFlags } from "../../diepcustom/src/Native/Entity";

export type Follow = "duel" | "bot" | "player" | "free";
export const FOLLOWS: Follow[] = ["duel", "bot", "player", "free"];
export const FOLLOW_TEXT: Record<Follow, string> = {
    duel: "跟随对战（AI 和玩家中间）", bot: "跟随 AI", player: "跟随玩家", free: "自由视角（WASD 移动，右键瞬移）",
};
/** Field of view: the screen is 1920 / FOV units wide (a lv45 Overlord has about 0.4). */
export const FOV_MIN = 0.1;
export const FOV_MAX = 1.0;
export const FOV_DEFAULT = 0.25;
const ZOOM_STEP = 1.15;
/** Free camera speed per tick at FOV 1 (scaled by 1 / FOV, so a screen takes about the same time at any zoom). */
const FREE_SPEED = 12;
/** How far beyond the arena wall the camera may go. */
const MARGIN = 1500;

interface Watcher {
    body: TankBody;
    fov: number;
    follow: Follow;
    prevFlags: number;
    /** The name the client entered (spectator bodies show none). */
    name: string;
}

export interface FollowTargets {
    bot: TankBody | null;
    player: TankBody | null;
}

/** The game's spectators; ticked by the BotManager before every game tick. */
export class Spectators {
    private by = new Map<Client, Watcher>();
    private bodies = new WeakSet<TankBody>();

    public constructor(private game: GameServer) {}

    public has(t: TankBody | null | undefined) {
        return !!t && this.bodies.has(t);
    }

    public watching(client: Client) {
        return this.by.has(client);
    }

    public get count() {
        return this.by.size;
    }

    public name(client: Client) {
        return this.by.get(client)?.name ?? "";
    }

    /**
     * Makes `client` a spectator. `fresh` is a tank createAndSpawnPlayer just made (not yet in the collision
     * grid): it is turned into the spectator body. Otherwise a living tank of the client is removed without a
     * death (no kill, no score) and a new body is made.
     */
    public watch(client: Client, at: { x: number; y: number }, fresh: TankBody | null = null) {
        const camera = client.camera;
        // A possessed AI shares the client's inputs: it has to be given back first ('H').
        if (!camera || client.inputs.isPossessing) return false;
        const old = camera.cameraData.values.player;
        let name = TankBody.isTank(old) ? old.nameData.values.name : "";
        let body = fresh;
        if (!body) {
            if (TankBody.isTank(old) && old.cameraEntity === camera) retire(this.game, old);
            this.game.clientsAwaitingSpawn.delete(client);
            // As Client.createAndSpawnPlayer, without the level reset and the arena's spawn position.
            body = camera.cameraData.player = camera.relationsData.owner = camera.relationsData.parent = new TankBody(this.game, camera, client.inputs);
            camera.entityState = EntityStateFlags.needsCreate | EntityStateFlags.needsDelete;
            camera.spectatee = null;
            client.inputs.isPossessing = false;
            client.inputs.movement.magnitude = 0;
        } else {
            name = fresh!.nameData.values.name;
        }
        body.isPhysical = false;
        body.setTank(DevTank.Spectator);
        body.setInvulnerability(true);
        body.styleData.opacity = 0;
        body.nameData.name = "";
        body.positionData.x = at.x;
        body.positionData.y = at.y;
        body.setVelocity(0, 0);
        const w: Watcher = { body, fov: this.by.get(client)?.fov ?? FOV_DEFAULT, follow: this.by.get(client)?.follow ?? "duel", prevFlags: client.inputs.flags, name };
        this.by.set(client, w);
        this.bodies.add(body);
        camera.cameraData.FOV = w.fov;
        camera.cameraData.statsAvailable = 0;
        return true;
    }

    /** Ends spectating: the body goes without a death; the client is back at the spawn menu. */
    public release(client: Client) {
        const w = this.by.get(client);
        if (!w) return null;
        this.by.delete(client);
        if (w.body.hash !== 0) w.body.destroy(false);
        const camera = client.camera;
        if (camera) camera.cameraData.flags &= ~CameraFlags.showingDeathStats;
        return w.name;
    }

    /** bot_zoom: "+n" / "-n" steps (positive = see more, like the mouse wheel down) or "reset". */
    public zoom(client: Client, arg: string) {
        const w = this.by.get(client);
        if (!w) return false;
        if (arg === "reset") w.fov = FOV_DEFAULT;
        else {
            const steps = Math.max(-10, Math.min(10, parseFloat(arg)));
            if (!Number.isFinite(steps)) return false;
            w.fov = Math.max(FOV_MIN, Math.min(FOV_MAX, w.fov / ZOOM_STEP ** steps));
        }
        if (client.camera) client.camera.cameraData.FOV = w.fov;
        return true;
    }

    public fov(client: Client) {
        return this.by.get(client)?.fov ?? FOV_DEFAULT;
    }

    public setFollow(client: Client, follow: Follow) {
        const w = this.by.get(client);
        if (!w) return false;
        w.follow = follow;
        return true;
    }

    public follow(client: Client) {
        return this.by.get(client)?.follow ?? "duel";
    }

    /** Keeps the bodies out of everything, follows the targets and applies the inputs. */
    public tick(targets: FollowTargets) {
        const a = this.game.arena.arenaData.values;
        for (const [client, w] of this.by) {
            const b = w.body;
            if (!this.game.clients.has(client) || b.hash === 0 || client.camera?.cameraData.values.player !== b) {
                this.by.delete(client);
                if (b.hash !== 0) b.destroy(false);
                continue;
            }
            // Backstops for anything that got past the input guard (bot.ts installInputGuard).
            if (b.currentTank !== DevTank.Spectator) {
                b.setTank(DevTank.Spectator);
                client.camera!.cameraData.statsAvailable = 0;
            }
            b.isPhysical = false;
            if (b.styleData.values.opacity !== 0) b.styleData.opacity = 0;
            if (!b.isInvulnerable) b.setInvulnerability(true);
            const f = client.inputs.flags;
            const pressed = f & ~w.prevFlags;
            w.prevFlags = f;
            if (pressed & InputFlags.leftclick) {
                w.follow = FOLLOWS[(FOLLOWS.indexOf(w.follow) + 1) % FOLLOWS.length];
                client.notify(FOLLOW_TEXT[w.follow], 0x8ac6ff, 3000, "bot-follow");
            }
            // Client.ts teleports spectators to the mouse on right click.
            if (pressed & InputFlags.rightclick) w.follow = "free";
            const mx = (f & InputFlags.right ? 1 : 0) - (f & InputFlags.left ? 1 : 0);
            const my = (f & InputFlags.down ? 1 : 0) - (f & InputFlags.up ? 1 : 0);
            if (mx || my) w.follow = "free";
            const p = b.positionData.values;
            let x = p.x, y = p.y;
            if (w.follow === "free") {
                const n = Math.hypot(mx, my) || 1;
                x += (mx / n) * FREE_SPEED / w.fov;
                y += (my / n) * FREE_SPEED / w.fov;
            } else {
                const bot = alive(targets.bot), player = alive(targets.player);
                const t = w.follow === "bot" ? bot ?? player : w.follow === "player" ? player ?? bot : bot && player ? null : bot ?? player;
                if (t) {
                    x = t.positionData.values.x;
                    y = t.positionData.values.y;
                } else if (bot && player) {
                    x = (bot.positionData.values.x + player.positionData.values.x) / 2;
                    y = (bot.positionData.values.y + player.positionData.values.y) / 2;
                }
            }
            x = Math.max(a.leftX - MARGIN, Math.min(a.rightX + MARGIN, x));
            y = Math.max(a.topY - MARGIN, Math.min(a.bottomY + MARGIN, y));
            if (x !== p.x) b.positionData.x = x;
            if (y !== p.y) b.positionData.y = y;
            const cam = client.camera.cameraData;
            if (cam.values.FOV !== w.fov) cam.FOV = w.fov;
        }
    }
}

/**
 * Removes a tank without a death (no kill, no score), with everything it fired that is still out (bullets,
 * traps, drones: their own entities, upstream leaves them until they expire).
 */
export function retire(game: GameServer, tank: TankBody) {
    recall(game, tank);
    if (tank.hash !== 0) tank.destroy(false);
}

/**
 * Whether `e` came from `tank`: fired by it, by one of its parts (auto turrets), or by something that came from
 * it (Factory minions' bullets, rockets' and skimmers' bullets), at any depth.
 */
export function firedFrom(e: ObjectEntity, tank: TankBody) {
    let o: ObjectEntity = e;
    for (let depth = 0; depth < 16; ++depth) {
        // The shooter (Bullet.tank, set for every projectile), else the owner; parts stand for their tank.
        const x = o as any;
        const by: unknown = x.tank instanceof ObjectEntity ? x.tank : o.relationsData.values.owner;
        if (!(by instanceof ObjectEntity)) return false;
        const next = by.rootParent;
        if (next === tank) return true;
        if (next === o) return false;
        o = next;
    }
    return false;
}

/** Removes everything `tank` fired that is still out (bullets, traps, drones, minions and theirs), not the tank itself. */
export function recall(game: GameServer, tank: TankBody) {
    const inner = game.entities.inner;
    const out: ObjectEntity[] = [];
    for (let id = 0; id <= game.entities.lastId; ++id) {
        const e = inner[id];
        // Not the camera (also owned by the tank) or anything's own parts (children go with their parent).
        if (!(e instanceof ObjectEntity) || e === tank || e.hash === 0 || e.isChild) continue;
        if (firedFrom(e, tank)) out.push(e);
    }
    for (const e of out) if (e.hash !== 0) e.destroy(false);
}

function alive(t: TankBody | null) {
    return t && t.hash !== 0 && !t.deletionAnimation ? t : null;
}
