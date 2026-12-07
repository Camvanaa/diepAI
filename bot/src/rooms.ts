// 1v1 rooms against the AI (PLAN 11.31): game instances of their own (one button each in the gamemode menu)
// with a fixed 6-player Sandbox arena and one bot. The first player to spawn takes the seat; everyone
// after them spectates (spectator.ts) and queues in arrival order. When the seat is free (the player left,
// gave it up with bot_watch, or idled while others wait) the next in the queue gets it. The player always
// plays at level 45, only tanks of the normal upgrade tree, and not invulnerable.
// Rounds: the bot spawns only once the seated player's spawn protection is over (TankBody: first move or
// shot, or 374 ticks). When that tank dies, or the seat changes hands or empties, the bot and its drones are
// gone by the end of the same tick, without a death. When the bot dies and that player lives, the player
// gets full health after the tick's collisions and the bot comes back after the usual respawn delay.
import type Client from "../../diepcustom/src/Client";
import type GameServer from "../../diepcustom/src/Game";
import TankBody from "../../diepcustom/src/Entity/Tank/TankBody";
import SandboxArena from "../../diepcustom/src/Gamemodes/Sandbox";
import { ArenaFlags, StyleFlags, Tank } from "../../diepcustom/src/Const/Enums";
import TankDefinitions from "../../diepcustom/src/Const/TankDefinitions";
import { BotManager, isAlive } from "./bot";
import { recall, retire } from "./spectator";

/** A 6-player Sandbox: floor(25 * sqrt(6)) * 100. */
export const DUEL_ARENA = 6100;
/** The player loses the seat after this long without any input while someone is waiting (90 s). */
const IDLE_TICKS = 90 * 25;

/** Tanks reachable from Basic through upgrades: no dev tanks, Arena Closer, Dominators or Mothership. */
const TREE: Set<number> = (() => {
    const byId = new Map<number, number[]>();
    for (const t of TankDefinitions) if (t) byId.set(t.id, t.upgrades as number[]);
    const out = new Set<number>();
    const todo: number[] = [Tank.Basic];
    while (todo.length) {
        const id = todo.pop() as number;
        if (out.has(id)) continue;
        out.add(id);
        todo.push(...(byId.get(id) ?? []));
    }
    return out;
})();

export function allowedInDuel(tank: number) {
    return TREE.has(tank);
}

/** Upstream spawn protection: flashing and no damage taken until the first move or shot, or 374 ticks. */
export function spawnProtected(t: TankBody) {
    return !!(t.styleData.values.flags & StyleFlags.isFlashing) || t.damageReduction === 0;
}

/** Arena class for room `id` (GameServer takes the gamemode, i.e. the WebSocket path, from GAMEMODE_ID). */
export function duelArenaClass(id: string): typeof SandboxArena {
    return class DuelArena extends SandboxArena {
        static override GAMEMODE_ID: string = id;

        public constructor(game: GameServer) {
            super(game);
            this.arenaData.values.flags &= ~ArenaFlags.canUseCheats;
        }
    };
}

export class DuelRoom {
    public challenger: Client | null = null;
    /** Spectators waiting for the seat, in arrival order. */
    public queue: Client[] = [];
    /** Promoted from the queue, spawning through the arena's spawn queue (inside the tick) next tick. */
    private reserved: { client: Client; tick: number } | null = null;
    /** The seated player's tank: removed when the player leaves (upstream lets it linger and decay). */
    private body: TankBody | null = null;
    private lastInput = { flags: -1, x: 0, y: 0, tick: 0 };
    private shownName = "";
    /** The player tank the bot's current round is against (set when the bot spawns). */
    private against: TankBody | null = null;
    /** Bot tanks whose death has been dealt with. */
    private settled = new WeakSet<TankBody>();

    public constructor(private m: BotManager, public label: string) {}

    private get game() {
        return this.m.game;
    }

    private center() {
        const bot = this.m.bots.find((b) => isAlive(b.tank))?.tank;
        return bot ? { x: bot.positionData.values.x, y: bot.positionData.values.y } : { x: 0, y: 0 };
    }

    /** Client.createAndSpawnPlayer just made `tank` for `client` (server.ts hook). */
    public onSpawn(client: Client, tank: TankBody) {
        this.clean();
        if (this.challenger === client) {
            this.seat(client, tank, false);
            return;
        }
        if (!this.challenger && (!this.reserved || this.reserved.client === client)) {
            this.reserved = null;
            this.seat(client, tank, true);
            return;
        }
        this.m.spectators.watch(client, this.center(), tank);
        if (!this.queue.includes(client)) this.queue.push(client);
        const who = this.challengerName();
        client.notify(`${this.label}有人在和 AI 单挑（${who}），你在观战，排队第 ${this.queue.indexOf(client) + 1} 位`, 0xffd166, 10000, "duel-room");
        this.helpSpectator(client);
    }

    private seat(client: Client, tank: TankBody, first: boolean) {
        this.challenger = client;
        this.body = tank;
        this.lastInput.tick = this.game.tick;
        // bot_me setups are applied by the BotManager when it sees the tank; otherwise level 45 (as the AI).
        if (!this.m.setups.get(client)) client.camera?.setLevel(45);
        client.notify("你移动或开火后（最多 15 秒）AI 才会出现", 0x8ac6ff, 8000, "duel-round");
        if (first) {
            this.queue = this.queue.filter((c) => c !== client);
            client.notify(`你在${this.label}和 AI 单挑，其他人进来只能观战。bot_me 坦克 加点 可直接换坦克`, 0xffd166, 10000, "duel-room");
            this.game.broadcastMessage(`${tank.nameData.values.name || "无名玩家"} 开始和 AI 单挑`, 0x8ac6ff, 5000, "duel-seat");
        }
    }

    public helpSpectator(client: Client) {
        client.notify("观战：滚轮或 +/- 缩放，左键切换跟随（对战 / AI / 玩家 / 自由），WASD 移动，右键瞬移", 0x8ac6ff, 12000, "duel-help");
        client.notify("你不会被任何人看到或碰到，AI 也看不到你。bot_play 排队上场，bot_watch 只看不排队", 0x8ac6ff, 12000, "duel-help-2");
    }

    public challengerName() {
        const t = this.challenger?.camera?.cameraData.values.player;
        return (TankBody.isTank(t) && !this.m.spectators.has(t) && t.nameData.values.name) || "无名玩家";
    }

    /** Drops clients that left. */
    private clean() {
        if (this.challenger && !this.game.clients.has(this.challenger)) {
            this.challenger = null;
            // Without a death (no kill, no score): the next player must not meet it or its bullets and traps,
            // nor the bot keep fighting it.
            if (this.body) retire(this.game, this.body);
            this.body = null;
            this.game.broadcastMessage("单挑的玩家离开了", 0x8ac6ff, 4000, "duel-seat");
        }
        this.queue = this.queue.filter((c) => this.game.clients.has(c) && this.m.spectators.watching(c));
        // A promoted client that left, or did not spawn within 2 s, gives the seat up.
        if (this.reserved && (!this.game.clients.has(this.reserved.client) || this.game.tick - this.reserved.tick > 50)) {
            this.game.clientsAwaitingSpawn.delete(this.reserved.client);
            this.reserved = null;
        }
    }

    /** Taken or about to be. */
    public get busy() {
        return !!(this.challenger || this.reserved);
    }

    /** bot_play: a spectator queues for the seat (or takes it if free). */
    public play(client: Client) {
        this.clean();
        if (this.challenger === client) return "你已经在单挑了";
        if (!this.m.spectators.watching(client)) return "先按 Enter 进入房间";
        if (!this.queue.includes(client)) this.queue.push(client);
        if (!this.busy) return void this.promote();
        return `已排队，第 ${this.queue.indexOf(client) + 1} 位`;
    }

    /** bot_watch: the player gives up the seat; a spectator stops queueing. */
    public watch(client: Client) {
        this.clean();
        if (this.challenger === client) {
            this.m.stopPilot(client);
            this.challenger = null;
            this.sync();
            this.m.spectators.watch(client, this.center());
            this.helpSpectator(client);
            this.game.broadcastMessage("单挑的玩家下场观战了", 0x8ac6ff, 4000, "duel-seat");
            return "你下场观战了（不排队，bot_play 重新排队）";
        }
        if (this.m.spectators.watching(client)) {
            this.queue = this.queue.filter((c) => c !== client);
            return "你只观战，不排队了（bot_play 重新排队）";
        }
        if (this.m.spectators.watch(client, this.center())) {
            this.helpSpectator(client);
            return "观战中（不排队，bot_play 排队）";
        }
        return "先按 Enter 进入房间";
    }

    private promote() {
        const next = this.queue.shift();
        if (!next) return;
        const name = this.m.spectators.release(next) ?? "";
        // Spawning needs the collision grid, which is only open inside the tick: the arena spawns it from its
        // queue, createAndSpawnPlayer then calls onSpawn (server.ts hook), which seats it.
        this.reserved = { client: next, tick: this.game.tick };
        this.game.clientsAwaitingSpawn.set(next, name);
        this.queue.forEach((c, i) => c.notify(`排队第 ${i + 1} 位`, 0x8ac6ff, 4000, "duel-room"));
    }

    /** Before every game tick (BotManager). */
    public tick() {
        this.clean();
        const c = this.challenger;
        if (c) {
            const inp = c.inputs;
            if (!this.m.pilotModel(c) && (inp.flags !== this.lastInput.flags || inp.mouse.x !== this.lastInput.x || inp.mouse.y !== this.lastInput.y)) {
                this.lastInput = { flags: inp.flags, x: inp.mouse.x, y: inp.mouse.y, tick: this.game.tick };
            }
            const t = c.camera?.cameraData.values.player;
            if (TankBody.isTank(t) && t.hash !== 0 && !t.deletionAnimation && !this.m.spectators.has(t)) {
                if (!allowedInDuel(t.currentTank as number)) {
                    t.setTank(Tank.Basic);
                    c.notify("单挑房间只能用普通升级路线里的坦克", 0xff6b6b, 5000, "duel-tank");
                }
                if (t.isInvulnerable) t.setInvulnerability(false);
                if (c.camera && c.camera.cameraData.values.level !== 45) c.camera.setLevel(45);
            }
            if (this.queue.length && this.game.tick - this.lastInput.tick > IDLE_TICKS) {
                this.m.stopPilot(c);
                this.challenger = null;
                this.m.spectators.watch(c, this.center());
                c.notify("你太久没有操作，座位让给了下一位，你现在在观战（bot_play 重新排队）", 0xff6b6b, 10000, "duel-room");
            }
        }
        this.sync();
        if (!this.busy && this.queue.length) this.promote();
        this.showName();
    }

    private showName() {
        const name = `${this.label}${this.busy ? " busy" : ""}`;
        if (name !== this.shownName) this.game.name = this.shownName = name;
    }

    /**
     * After a client left: its seat, tank and shots, the bot and the room's name are settled at once, and an
     * empty room's recording ends (the game does not tick without clients). The queue moves on next tick.
     */
    private settleLeave() {
        this.clean();
        this.sync();
        this.showName();
        if (!this.game.clients.size) this.m.recorder?.close();
    }

    /** A client disconnected between ticks (BotManager.onLeave). */
    public onLeave(_client: Client) {
        this.settleLeave();
    }

    /** The seated player's living tank (not a spectator body), if any. */
    private fighter(): TankBody | null {
        const c = this.challenger;
        const t = c?.camera?.cameraData.values.player;
        return c && this.game.clients.has(c) && TankBody.isTank(t) && isAlive(t) && !this.m.spectators.has(t) ? t : null;
    }

    /** The bot is about to spawn (bot.ts): only against a seated player out of spawn protection, whose round it starts. */
    public botMaySpawn() {
        const t = this.fighter();
        if (!t || spawnProtected(t)) return false;
        this.against = t;
        return true;
    }

    /**
     * Ends the round once its player tank is no longer the seated player's living tank (died, left, gave the
     * seat up, lost it): the bot goes without a death. Runs between ticks, never inside the collision pass.
     */
    private sync() {
        const t = this.fighter();
        if (t && t === this.against) return;
        const reason = !this.challenger ? "seat_free" : !t ? "player_dead" : "new_player";
        if (this.against) recall(this.game, this.against);
        this.against = null;
        for (const b of this.m.bots) if (b.tank) b.vanish(this.game, reason);
    }

    /** After every game tick (BotManager), when all of its collisions and deaths are done. */
    public afterTick() {
        const t = this.fighter();
        for (const b of this.m.bots) {
            const dead = b.tank;
            if (!dead || isAlive(dead) || this.settled.has(dead)) continue;
            this.settled.add(dead);
            // Its drones would go on fighting for the rest of the death animation.
            recall(this.game, dead);
            if (t && t === this.against && this.challenger) {
                t.healthData.health = t.healthData.values.maxHealth;
                this.challenger.notify("AI 被击败，你的血量已回满，AI 3 秒后重新出现", 0x8ac6ff, 5000, "duel-round");
            }
        }
        // Clients that disconnected during the tick: the game may not tick again.
        this.settleLeave();
    }

    public summary() {
        const q = this.queue.length ? `, ${this.queue.length} waiting` : "";
        return `${this.label}: ${this.challenger ? `playing: ${this.challengerName()}` : "free"}${q}, ${this.m.spectators.count} watching`;
    }
}
