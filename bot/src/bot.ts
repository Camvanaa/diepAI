// In-server Overlord bot: drives a lv45 Overlord with the trained policy, using the same observation
// and action code as training (env/src/obs.ts, env/src/action.ts).
import * as fs from "fs";
import * as path from "path";
import Client from "../../diepcustom/src/Client";
import type GameServer from "../../diepcustom/src/Game";
import TankBody from "../../diepcustom/src/Entity/Tank/TankBody";
import LivingEntity from "../../diepcustom/src/Entity/Live";
import ClientCamera, { CameraEntity } from "../../diepcustom/src/Native/Camera";
import { Inputs } from "../../diepcustom/src/Entity/AI";
import * as util from "../../diepcustom/src/util";
import { InputFlags, ServerBound } from "../../diepcustom/src/Const/Enums";
import { commandCallbacks } from "../../diepcustom/src/Const/Commands";
import { encode, newSelfState, OBS_DIM, SelfState, View, viewExtents } from "../../env/src/obs";
import { applyPointer, BTN_BOTH, finishOff, FRAMESKIP, moveX, moveY } from "../../env/src/action";
import { encodeFleet, FLEET, FLEET_OL, fleetHello, X_DIM } from "../../env/src/fleet";
import { AGENT_BUILD, AGENT_TANK, makeBuild, OpponentSpec, ROSTER, statLimits, tankId } from "../../env/src/roster";
import { Controller, makeController } from "../../env/src/scripted";
import { modelName, Policy } from "./policy";
import type { Recorder } from "./recorder";
import type { DuelRoom } from "./rooms";
import { retire, Spectators } from "./spectator";
import { opacityFor } from "../../shared/landmine";

export const MAX_BOTS = 4;
export const MAX_SCRIPTED = 4;
const RESPAWN_TICKS = 75;

/** Shown to every player once, on their first spawn. */
const GREETING = [
    "AI 对战服：按 Home 键打开控制台（Mac 上是 Fn + ←）",
    "输入 bot_me 坦克 加点 直接变成 45 级，例如 bot_me pentashot 00377770；bot_info 看比分",
    "上方 1v1 按钮：单人和 AI 单挑的房间；bot_watch 隐身观战",
];

/** A player's `bot_me` choice, applied again after every respawn. */
export interface PlayerSetup {
    tank: number;
    build: number[] | null;
}

/** Turns the player into a lv45 `setup.tank`; with a build, those stats are set and the rest stays unspent. */
export function applySetup(camera: ClientCamera, player: TankBody, setup: PlayerSetup) {
    player.setTank(setup.tank);
    camera.setLevel(45);
    if (setup.build) {
        for (let i = 0; i < 8; ++i) camera.setStat(i, setup.build[i]);
        const used = setup.build.reduce((a, b) => a + b, 0);
        camera.cameraData.statsAvailable = Math.max(0, ClientCamera.calculateStatCount(45) - used);
    }
}

export function isAlive(t: TankBody | null): t is TankBody {
    return !!t && t.hash !== 0 && !t.deletionAnimation && t.healthData.values.health > 0;
}

/** Spawns a tank the way training does: fresh camera, level 45, fixed build, no client. */
export function spawnTank(game: GameServer, id: number, build: number[], name: string): TankBody {
    const camera = new CameraEntity(game);
    const tank = new TankBody(game, camera, new Inputs());
    camera.cameraData.player = tank;
    tank.setTank(id);
    camera.setLevel(45);
    const limits = camera.cameraData.values.statLimits.values;
    for (let i = 0; i < 8; ++i) camera.setStat(i, Math.min(build[i], limits[i]));
    tank.nameData.values.name = name;
    return tank;
}

/** Tanks currently in the game (alive, not deleted); spectators (not physical, spectator.ts) are not there. */
export function liveTanks(game: GameServer): TankBody[] {
    const out: TankBody[] = [];
    const inner = game.entities.inner;
    for (let id = 0; id <= game.entities.lastId; ++id) {
        const e = inner[id];
        if (e instanceof TankBody && isAlive(e) && e.isPhysical) out.push(e);
    }
    return out;
}

/** Random point in the arena 1000-2600 units from the nearest other tank (the training spawn range) if possible. */
function pickSpawn(game: GameServer, others: TankBody[]): { x: number; y: number } {
    const a = game.arena.arenaData.values;
    const margin = 200;
    let best = { x: 0, y: 0 };
    let bestScore = -Infinity;
    for (let i = 0; i < 40; ++i) {
        const x = a.leftX + margin + Math.random() * (a.rightX - a.leftX - 2 * margin);
        const y = a.topY + margin + Math.random() * (a.bottomY - a.topY - 2 * margin);
        let nearest = Infinity;
        for (const t of others) nearest = Math.min(nearest, Math.hypot(t.positionData.values.x - x, t.positionData.values.y - y));
        const score = nearest >= 1000 && nearest <= 2600 ? 1e9 : Math.min(nearest, 5000);
        if (score > bestScore) {
            bestScore = score;
            best = { x, y };
            if (score >= 1e9) break;
        }
    }
    return best;
}

/** Hot-reloading holder for the policy file shared by all bots. */
export class PolicyStore {
    public policy: Policy;
    private mtime = 0;
    private lastCheck = 0;

    public constructor(public path: string, public readonly randomFleet = false) {
        this.policy = this.read(path);
        this.mtime = fs.statSync(path).mtimeMs;
    }

    private read(file: string) {
        const p = new Policy(file);
        if (this.randomFleet) {
            const catalog = p.spec.fleet?.catalog, expected = fleetHello().catalog;
            if (!Array.isArray(catalog) || catalog.length !== expected.length || !expected.every((e,i) =>
                Object.entries(e).every(([k,v]) => catalog[i]?.[k] === v))) throw new Error(`${file}: training fleet catalog/classes/builds do not match this server`);
            if (!Number.isSafeInteger(p.header.samples) || p.header.samples < 1) throw new Error(`${file}: missing snapshot counter`);
            p.name = `Fleet ${(p.header.samples / 1e6).toFixed(3)}M`;
            return p;
        }
        if (p.spec.obs_dim !== OBS_DIM) throw new Error(`${file}: observation size ${p.spec.obs_dim}, the server's is ${OBS_DIM}`);
        return p;
    }

    public get label() {
        const h = this.policy.header;
        return `${h.source} (${(h.samples / 1e6).toFixed(1)}M samples)`;
    }

    /** Reloads the file if it changed; checked at most once every 10 s. */
    public refresh(now = Date.now()) {
        if (!this.randomFleet && now - this.lastCheck < 10_000) return;
        this.lastCheck = now;
        try {
            const m = fs.statSync(this.path).mtimeMs;
            if (m === this.mtime) return;
            const next = this.read(this.path);
            this.policy = next;
            this.mtime = m;
            util.log(`[bot] reloaded policy ${this.label}`);
        } catch (err) {
            util.warn(`[bot] policy reload failed: ${(err as Error).message}`);
        }
    }
}

export interface ModelEntry {
    name: string;
    file: string;
}

/**
 * The other .dpol files next to the default policy (tools/deploy-game.sh add), which the bots can be
 * switched to in game with bot_model. Names come from the file names (snap_00830.0M.dpol -> 830M).
 */
export class ModelLibrary {
    private cache = new Map<string, { mtime: number; policy: Policy }>();

    public constructor(public dir: string, private defaultFile: string) {}

    /** Sorted by name, numbers in order (380M, 690M, 830M, teach980M). */
    public list(): ModelEntry[] {
        let files: string[];
        try {
            files = fs.readdirSync(this.dir);
        } catch {
            return [];
        }
        return files
            .filter((f) => f.endsWith(".dpol") && f !== this.defaultFile && !f.startsWith("."))
            .map((f) => ({ name: modelName(f.slice(0, -".dpol".length)), file: path.join(this.dir, f) }))
            .sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }));
    }

    /** "830", "830m", "830M" or the file name; only names in the list, so no path comes from the player. */
    public find(query: string): ModelEntry | null {
        const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9.]/g, "");
        const q = norm(query).replace(/\.dpol$/, "");
        if (!q) return null;
        return this.list().find((e) => {
            const n = norm(e.name);
            return n === q || n === `${q}m` || norm(path.basename(e.file, ".dpol")) === q;
        }) ?? null;
    }

    /** A classic policy matching the default, or the validated native fleet layout for OL. */
    public load(entry: ModelEntry, like: Policy): Policy {
        const mtime = fs.statSync(entry.file).mtimeMs;
        const hit = this.cache.get(entry.file);
        if (hit && hit.mtime === mtime) return hit.policy;
        const policy = new Policy(entry.file);
        const shape = (p: Policy) => JSON.stringify([p.spec.obs_dim, p.spec.s_dim, p.spec.t_max, p.spec.f_dim, p.spec.n_types, p.spec.heads]);
        const f = policy.spec.fleet;
        if (f ? (policy.spec.x_dim !== X_DIM || f.ol_index !== FLEET_OL || f.ol_build !== FLEET[FLEET_OL]?.keyBuild) :
            (policy.spec.obs_dim !== OBS_DIM || shape(policy) !== shape(like))) {
            throw new Error(`observation/action layout ${shape(policy)} differs from the server's ${shape(like)}`);
        }
        policy.name = entry.name;
        this.cache.set(entry.file, { mtime, policy });
        return policy;
    }
}

/** Same 16:9 observations, inference and pointer mapping for either seat of a duel. */
function driveDecision(m: BotManager, tank: TankBody, policy: Policy, cls: number, st: SelfState, obs: Float32Array, temp: number) {
    st.aggression = m.aggression;
    const view = encode(m.game, tank, st, obs, 0);
    if (policy.spec.fleet) encodeFleet(tank, cls, st, view, obs, OBS_DIM);
    const d = policy.act(obs, 0, temp);
    const forced = cls === FLEET_OL && m.finish && finishOff(st, view, m.game.tick);
    if (forced) { d.btn = 2; d.anchor = 1; d.offset = 0; }
    const repel = policy.spec.fleet ? FLEET[cls].controlDrones && (d.btn === 2 || d.btn === BTN_BOTH) : undefined;
    const [x, y] = applyPointer(tank, view, d.btn, d.anchor, d.offset, repel);
    st.lastMove = d.move; st.lastBtn = d.btn; st.mouseX = x; st.mouseY = y;
    return { d, view, forced };
}

interface PlayerPilot {
    policy: Policy; cls: number; body: TankBody | null; state: SelfState;
    obs: Float32Array; nextDecision: number;
}

export class OverlordBot {
    public tank: TankBody | null = null;
    public kills = 0;
    public deaths = 0;
    public removed = false;
    /** Lives so far (recordings tell them apart). */
    public life = 0;
    private st: SelfState = newSelfState();
    private view: View | null = null;
    private move = 0;
    private nextDecision = 0;
    private respawnAt = 0;
    private obs = new Float32Array(OBS_DIM + X_DIM);
    private cls = FLEET_OL;

    public constructor(private manager: BotManager, public name: string, public serial: number) {}

    private spawn(game: GameServer) {
        const others = liveTanks(game);
        const specRoom = this.manager.store.randomFleet;
        this.manager.refreshSpawnPolicy();
        if (specRoom) {
            this.cls = Math.floor(Math.random() * FLEET.length);
            this.name = `AI ${FLEET[this.cls].name}`;
        }
        const entry = FLEET[this.cls];
        const tank = (this.tank = spawnTank(game, entry.id, entry.build, this.name));
        const p = pickSpawn(game, others);
        tank.positionData.values.x = p.x;
        tank.positionData.values.y = p.y;
        if (specRoom) {
            tank.cameraEntity.cameraData.cameraX = p.x;
            tank.cameraEntity.cameraData.cameraY = p.y;
            const build = entry.build.some(v => v > 9) ? entry.keyBuild : entry.keyBuild.replace(/\//g, "");
            game.broadcastMessage(`Spec AI: ${entry.name} · Lv45 · ${build} · ${this.manager.policy.name}`, 0x8ac6ff, 6000, "spec-spawn");
        }
        this.st = newSelfState(p.x, p.y);
        tank.inputs.mouse.set(p);
        this.view = null;
        this.move = 0;
        this.nextDecision = game.tick;
        this.life++;
        this.manager.recorder?.botSpawn(this.serial, this.life, tank);
    }

    /** Runs before every game tick (same order as training: decide on the last tick's state, then tick). */
    public beforeTick(game: GameServer, policy: Policy, temperature: number) {
        if (this.removed) return;
        if (!isAlive(this.tank)) {
            if (this.tank) {
                this.tank = null;
                this.respawnAt = game.tick + RESPAWN_TICKS;
            }
            if (game.tick < this.respawnAt) return;
            // 1v1 rooms: only against a seated player whose spawn protection is over (rooms.ts).
            if (this.manager.room && !this.manager.room.botMaySpawn()) return;
            this.spawn(game);
            if (this.manager.store.randomFleet || this.manager.followsLatest) policy = this.manager.policy;
        }
        const tank = this.tank as TankBody;
        if (game.tick >= this.nextDecision) {
            this.nextDecision = game.tick + FRAMESKIP;
            const { d, view, forced } = driveDecision(this.manager,tank,policy,this.cls,this.st,this.obs,temperature);
            this.view = view;
            this.move = d.move;
            this.manager.recorder?.step(this.serial, this.life, tank, d, this.view, this.st, this.obs, policy, forced);
        }
        tank.inputs.movement.set({ x: moveX(this.move), y: moveY(this.move) });
    }

    /**
     * 1v1 rooms (rooms.ts): the tank leaves now without a death (no kill, no score) with everything it fired.
     * A tank that already died (its death is recorded) goes the same way, corpse included, with no second one.
     * The bot stays, so its serial and life count go on, and its next life spawns as soon as the room allows.
     * Not called from inside the engine's collision pass.
     */
    public vanish(game: GameServer, reason: string) {
        const t = this.tank;
        this.tank = null;
        this.respawnAt = 0;
        if (!t || t.hash === 0) return;
        if (isAlive(t)) this.manager.recorder?.botGone(this.serial, this.life, t, reason);
        const cam = t.cameraEntity;
        retire(game, t);
        if (cam && cam.hash !== 0) cam.delete();
    }

    public remove() {
        this.removed = true;
        const t = this.tank;
        this.tank = null;
        if (t && t.hash !== 0) {
            const cam = t.cameraEntity;
            t.destroy(false);
            if (cam && cam.hash !== 0) cam.delete();
        }
    }
}

/** A scripted roster opponent (as in training) that fights the nearest bot or player. */
export class ScriptedTank {
    public tank: TankBody;
    private ctrl: Controller;

    public constructor(game: GameServer, public spec: OpponentSpec, skill: number, near: TankBody | null) {
        this.tank = spawnTank(game, spec.tankId, makeBuild(spec), spec.name.split(":")[1] ?? spec.tank);
        this.ctrl = makeController(spec.ctrl === "external" ? "drone" : spec.ctrl, skill, !!spec.corner, spec.tactic) as Controller;
        const p = pickSpawn(game, near ? [near] : liveTanks(game));
        this.tank.positionData.values.x = p.x;
        this.tank.positionData.values.y = p.y;
        this.tank.inputs.mouse.set(p);
    }

    public get alive() {
        return isAlive(this.tank);
    }

    public beforeTick(game: GameServer) {
        if (!this.alive) return;
        const self = this.tank;
        const [vw, vh] = viewExtents(self.cameraEntity.cameraData.values.FOV);
        let enemy: TankBody | null = null;
        let best = Infinity;
        for (const t of liveTanks(game)) {
            if (t === self || opacityFor(t, self) === 0) continue;
            const dx = t.positionData.values.x - self.positionData.values.x;
            const dy = t.positionData.values.y - self.positionData.values.y;
            if (Math.abs(dx) > vw || Math.abs(dy) > vh) continue;
            const d = dx * dx + dy * dy;
            if (d < best) {
                best = d;
                enemy = t;
            }
        }
        this.ctrl.tick(self, enemy, game);
    }

    public remove() {
        if (this.tank.hash === 0) return;
        const cam = this.tank.cameraEntity;
        this.tank.destroy(false);
        if (cam && cam.hash !== 0) cam.delete();
    }
}

/** Per-game bot state: keeps `auto` bots alive while players are present, runs scripted opponents. */
export class BotManager {
    public bots: OverlordBot[] = [];
    public scripted: ScriptedTank[] = [];
    public auto: number;
    public temperature: number;
    /** Aggression index the bots play with, 0..1 (an input of policies trained with it, see env/src/duel.ts). */
    public aggression = 0;
    /** Finish-off rule (env/src/action.ts finishOff) on top of the policy. */
    public finish = true;
    public playerKills = 0;
    public playerDeaths = 0;
    /** Model picked with bot_model; null = the default policy file (which reloads when it is replaced). */
    public model: Policy | null = null;
    private latestOnSpawn?: () => Policy;

    public get followsLatest() { return this.latestOnSpawn !== undefined; }

    public selectModel(model: Policy | null, latestOnSpawn?: () => Policy) {
        this.model = model;
        this.latestOnSpawn = latestOnSpawn;
    }

    public refreshSpawnPolicy() {
        if (this.store.randomFleet) this.store.refresh();
        else if (this.latestOnSpawn) this.model = this.latestOnSpawn();
    }
    /** Per model name since the server started: kills = players the bots killed, deaths = bots killed by players. */
    public modelScore = new Map<string, { kills: number; deaths: number }>();
    public setups = new WeakMap<Client, PlayerSetup>();
    private pilots = new WeakMap<Client, PlayerPilot>();

    public pilotModel(c: Client) { return this.pilots.get(c)?.policy.name ?? null; }

    public stopPilot(c: Client) {
        if (!this.pilots.delete(c)) return;
        c.inputs.flags = c.inputs.cachedFlags = 0;
        c.inputs.movement.set({ x: 0, y: 0 });
        this.recorder?.pilotChanged(c, null);
    }

    /** Bind to the seated player, never to the room policy. Respawns get fresh memory. */
    public startPilot(c: Client, policy: Policy, cls: number) {
        c.inputs.flags = c.inputs.cachedFlags = 0; c.inputs.movement.set({ x: 0, y: 0 });
        this.pilots.set(c,{policy,cls,body:null,state:newSelfState(),obs:new Float32Array(OBS_DIM+X_DIM),nextDecision:0});
        this.recorder?.pilotChanged(c,policy.name);
    }

    private drivePlayer(c: Client) {
        const p=this.pilots.get(c); if (!p) return;
        if (this.room?.challenger !== c || this.watching(c) || c.inputs.isPossessing) { this.stopPilot(c); return; }
        const t=c.camera?.cameraData.values.player;
        if (!TankBody.isTank(t) || !isAlive(t)) return;
        if (t.cameraEntity.getClient() !== c || t.inputs !== c.inputs || t.currentTank !== FLEET[p.cls].id) { this.stopPilot(c); return; }
        if (p.body !== t) { p.body=t; p.state=newSelfState(t.positionData.values.x,t.positionData.values.y); p.nextDecision=this.game.tick; }
        if (this.game.tick >= p.nextDecision) {
            p.nextDecision=this.game.tick+FRAMESKIP;
            driveDecision(this,t,p.policy,p.cls,p.state,p.obs,this.temperature);
            const x=Math.round(moveX(p.state.lastMove)), y=Math.round(moveY(p.state.lastMove));
            c.inputs.flags |= (x>0?InputFlags.right:x<0?InputFlags.left:0) | (y>0?InputFlags.down:y<0?InputFlags.up:0);
        }
        c.inputs.movement.set({x:moveX(p.state.lastMove),y:moveY(p.state.lastMove)});
    }
    /** Fixed Sandbox arena size, 0 = automatic (see server.ts). */
    public arenaSize = 0;
    /** Records games against players when BOT_RECORD is set (see recorder.ts). */
    public recorder: Recorder | null = null;
    /** Invisible, untouchable spectators (spectator.ts). */
    public spectators: Spectators;
    /** Set in 1v1 rooms (rooms.ts). */
    public room: DuelRoom | null = null;
    /** Inside the engine's tick (between the hooks around it). */
    public inTick = false;
    private serial = 0;
    private seenTanks = new WeakSet<TankBody>();
    private greeted = new WeakSet<Client>();

    public constructor(public game: GameServer, public store: PolicyStore, auto: number, temperature: number) {
        this.auto = auto;
        this.temperature = temperature;
        this.spectators = new Spectators(game);
        const g = game as any;
        const tickLoop = g.tickLoop.bind(game);
        g.tickLoop = () => {
            try {
                this.beforeTick();
            } catch (err) {
                util.warn(`[bot] tick failed: ${(err as Error).stack}`);
            }
            this.inTick = true;
            try {
                tickLoop();
            } finally {
                this.inTick = false;
            }
            // After all of the tick's collisions: 1v1 round ends (rooms.ts).
            try {
                this.room?.afterTick();
            } catch (err) {
                util.warn(`[bot] room after tick failed: ${(err as Error).stack}`);
            }
            // Players' inputs for this tick are only known now (recorder.ts; it catches its own errors).
            this.recorder?.afterTick();
        };
    }

    public isBotTank(t: LivingEntity | null | undefined) {
        return !!t && this.bots.some((b) => b.tank === t);
    }

    public botSerial(t: TankBody) {
        return this.bots.find((b) => b.tank === t)?.serial ?? -1;
    }

    public hasBots() {
        return this.bots.length > 0;
    }

    public isSpectator(t: TankBody) {
        return this.spectators.has(t);
    }

    public watching(client: Client) {
        return this.spectators.watching(client);
    }

    /** Players in 1v1 rooms and spectators anywhere: no cheat keys, no taking over AIs, no built-in commands. */
    public restricted(client: Client) {
        return !!this.room || this.spectators.watching(client);
    }

    /** Clients that play (not spectating). */
    public get players() {
        return this.game.clients.size - this.spectators.count;
    }

    /** Client.createAndSpawnPlayer just made a tank for `client` (hooked in server.ts). */
    public onSpawn(client: Client) {
        const t = client.camera?.cameraData.values.player;
        if (this.room && TankBody.isTank(t)) this.room.onSpawn(client, t);
    }

    /**
     * A client disconnected (installLeaveHook). The game stops ticking once it has no clients, so a 1v1 room
     * settles now; inside a tick (ping timeout, bad packet) its afterTick does at the end of that tick.
     */
    public onLeave(client: Client) {
        this.stopPilot(client);
        if (this.room && !this.inTick) this.room.onLeave(client);
    }

    /** What spectators follow: the first living bot, and the room's player or the human nearest to that bot. */
    private followTargets() {
        const bot = this.bots.find((b) => isAlive(b.tank))?.tank ?? null;
        let player: TankBody | null = null;
        if (this.room) {
            const t = this.room.challenger?.camera?.cameraData.values.player;
            if (TankBody.isTank(t) && isAlive(t) && !this.spectators.has(t)) player = t;
        } else {
            let best = Infinity;
            for (const client of this.game.clients) {
                const t = client.camera?.cameraData.values.player;
                if (!TankBody.isTank(t) || !isAlive(t) || this.spectators.has(t)) continue;
                const d = bot ? Math.hypot(t.positionData.values.x - bot.positionData.values.x, t.positionData.values.y - bot.positionData.values.y) : 0;
                if (d < best) {
                    best = d;
                    player = t;
                }
            }
        }
        return { bot, player };
    }

    /** The policy the bots play with now. */
    public get policy() {
        return this.model ?? this.store.policy;
    }

    public botTanks() {
        const out: { serial: number; tank: TankBody }[] = [];
        for (const b of this.bots) if (isAlive(b.tank)) out.push({ serial: b.serial, tank: b.tank });
        return out;
    }

    /** AI bots (alive or respawning) plus living scripted opponents. */
    public get aiPlayers() {
        return this.bots.length + this.scripted.filter((s) => s.alive).length;
    }

    public spawnBot() {
        if (this.bots.length >= MAX_BOTS) return null;
        this.serial++;
        const bot = new OverlordBot(this, this.serial === 1 ? "AI Overlord" : `AI Overlord ${this.serial}`, this.serial);
        this.bots.push(bot);
        return bot;
    }

    public removeBots() {
        for (const b of this.bots) b.remove();
        this.bots.length = 0;
        this.serial = 0;
    }

    public removeScripted() {
        for (const s of this.scripted) s.remove();
        this.scripted.length = 0;
    }

    public spawnScripted(spec: OpponentSpec, skill: number) {
        this.scripted = this.scripted.filter((s) => s.alive);
        if (this.scripted.length >= MAX_SCRIPTED) return null;
        const near = this.bots.find((b) => isAlive(b.tank))?.tank ?? null;
        const s = new ScriptedTank(this.game, spec, skill, near);
        this.scripted.push(s);
        return s;
    }

    /** Called by the global TankBody.onDeath hook. */
    public onTankDeath(victim: TankBody, killer: LivingEntity) {
        this.recorder?.death(victim, killer);
        const victimBot = this.bots.find((b) => b.tank === victim);
        const killerBot = this.bots.find((b) => b.tank === killer);
        if (victimBot) victimBot.deaths++;
        if (killerBot && killer !== victim) killerBot.kills++;
        const vc = victim.cameraEntity.getClient(), kc = TankBody.isTank(killer) ? killer.cameraEntity.getClient() : null;
        const victimHuman = vc && !this.pilotModel(vc), killerHuman = kc && !this.pilotModel(kc);
        if ((victimBot && killerHuman) || (killerBot && victimHuman)) {
            const name = this.policy.name;
            const sc = this.modelScore.get(name) ?? { kills: 0, deaths: 0 };
            this.modelScore.set(name, sc);
            if (victimBot) {
                this.playerKills++;
                sc.deaths++;
            } else {
                this.playerDeaths++;
                sc.kills++;
            }
            const text = this.modelScore.size === 1 ? `AI ${this.playerDeaths} : ${this.playerKills} players (${name})`
                : `AI ${name} ${sc.kills} : ${sc.deaths} players | all models ${this.playerDeaths} : ${this.playerKills}`;
            this.game.broadcastMessage(text, 0x8ac6ff, 4000, "bot-score");
        }
    }

    /** Applies `bot_me` setups to freshly spawned player tanks and greets first-time players. */
    private updatePlayers() {
        for (const client of this.game.clients) {
            const camera = client.camera;
            const player = camera?.cameraData.values.player;
            if (!camera || !TankBody.isTank(player) || !isAlive(player) || this.seenTanks.has(player)) continue;
            this.seenTanks.add(player);
            if (this.spectators.has(player)) continue;
            const setup = this.setups.get(client);
            if (setup) applySetup(camera, player, setup);
            this.recorder?.humanSpawn(client, player);
            if (!this.greeted.has(client)) {
                this.greeted.add(client);
                GREETING.forEach((text, i) => client.notify(text, 0x8ac6ff, 20000, `bot-help-${i}`));
            }
        }
    }

    private beforeTick() {
        if (!this.store.randomFleet) this.store.refresh();
        this.room?.tick();
        this.spectators.tick(this.followTargets());
        this.updatePlayers();
        if (this.room?.challenger) this.drivePlayer(this.room.challenger);
        if (this.bots.length < this.auto && this.game.clients.size > 0) {
            while (this.bots.length < this.auto && this.spawnBot());
        }
        const policy = this.policy;
        for (const b of this.bots) b.beforeTick(this.game, policy, this.temperature);
        for (const s of this.scripted) s.beforeTick(this.game);
        if (this.scripted.length && this.game.tick % 50 === 0) this.scripted = this.scripted.filter((s) => s.alive);
    }

    public summary() {
        const lines = this.bots.map((b) => `${b.name}: ${b.kills} kills, ${b.deaths} deaths${isAlive(b.tank) ? "" : " (respawning)"}`);
        const temp = this.temperature === 0 ? "argmax" : `temperature ${this.temperature}`;
        const a = this.game.arena.arenaData.values;
        const arena = `arena ${a.rightX - a.leftX}${this.arenaSize ? "" : " (auto)"}`;
        const model = this.model ? `model ${this.model.name} (bot_model${this.followsLatest ? " latest" : ""}; default ${this.store.label})` : `policy ${this.store.label}`;
        const byModel = this.modelScore.size > 1 ? ` (${[...this.modelScore].map(([n, s]) => `${n} ${s.kills}:${s.deaths}`).join(", ")})` : "";
        const room = this.room ? [this.room.summary()] : this.spectators.count ? [`${this.spectators.count} watching`] : [];
        return [...room, `${model}, ${temp}, aggression ${this.aggression}, finish rule ${this.finish ? "on" : "off"}, auto ${this.auto}, ${arena}`,
            `vs players: AI ${this.playerDeaths} : ${this.playerKills} players${byModel}`, ...lines].join(" | ");
    }
}

/** Routes every tank death to the game's BotManager (kill/death counters). */
export function installDeathHook(lookup: (game: GameServer) => BotManager | undefined) {
    const onDeath = TankBody.prototype.onDeath;
    TankBody.prototype.onDeath = function (this: TankBody, killer: LivingEntity) {
        try {
            lookup(this.game)?.onTankDeath(this, killer);
        } catch (err) {
            util.warn(`[bot] onDeath hook: ${(err as Error).message}`);
        }
        return onDeath.call(this, killer);
    };
}

/**
 * Every player spawn goes through Client.createAndSpawnPlayer (the arena's spawn queue, also for 1v1
 * promotions): the game's BotManager then decides player or spectator (rooms.ts).
 */
export function installSpawnHook(lookup: (game: GameServer) => BotManager | undefined) {
    const createAndSpawnPlayer = Client.prototype.createAndSpawnPlayer;
    Client.prototype.createAndSpawnPlayer = function (this: Client, name: string) {
        createAndSpawnPlayer.call(this, name);
        try {
            lookup(this.game)?.onSpawn(this);
        } catch (err) {
            util.warn(`[bot] spawn hook: ${(err as Error).stack}`);
        }
    };
}

/** Routes every real disconnect (Client.terminate, once per client) to the game's BotManager right away. */
export function installLeaveHook(lookup: (game: GameServer) => BotManager | undefined) {
    const terminate = Client.prototype.terminate;
    Client.prototype.terminate = function (this: Client) {
        const was = this.terminated;
        terminate.call(this);
        if (was || !this.terminated) return;
        try {
            lookup(this.game)?.onLeave(this);
        } catch (err) {
            util.warn(`[bot] leave hook: ${(err as Error).stack}`);
        }
    };
}

/** Keys every player has (BetaAccess) that change the tank: godmode (Developer tank), suicide, level up, switch tank. */
const CHEAT_KEYS = InputFlags.godmode | InputFlags.suicide | InputFlags.levelup | InputFlags.switchtank;

/**
 * The input packet without `mask` in its flags (header, varint flags, rest), or the packet itself; null if the
 * flags are not a well-formed varint of at most 5 bytes (upstream Reader.vu would still take a partial value).
 */
function stripFlags(data: Uint8Array, mask: number): Uint8Array | null {
    let at = 1, flags = 0, shift = 0;
    while (at < data.length && data[at] & 0x80) {
        flags |= (data[at++] & 0x7f) << shift;
        shift += 7;
        if (shift > 28) return null;
    }
    if (at >= data.length) return null;
    flags |= (data[at++] & 0x7f) << shift;
    if (!(flags & mask)) return data;
    let rest = (flags & ~mask) >>> 0;
    const bytes: number[] = [data[0]];
    while (rest >= 0x80) {
        bytes.push((rest & 0x7f) | 0x80);
        rest >>>= 7;
    }
    bytes.push(rest);
    const out = new Uint8Array(bytes.length + data.length - at);
    out.set(bytes, 0);
    out.set(data.subarray(at), bytes.length);
    return out;
}

/**
 * Enforces BotManager.restricted before the input takes effect (Client.ts would otherwise change the tank in
 * the same tick): cheat keys are stripped from input packets (also from the flags cached from extra packets),
 * and taking over an AI ('H') is ignored. Built-in commands (game_set_tank, game_claim, ...) are refused.
 */
export function installInputGuard(lookup: (game: GameServer) => BotManager | undefined) {
    const proto = Client.prototype as any;
    const handleIncoming = proto.handleIncoming;
    proto.handleIncoming = function (this: Client, header: number, data: Uint8Array) {
        const m = lookup(this.game);
        if (m?.pilotModel(this) && (header === ServerBound.Input || header === ServerBound.StatUpgrade || header === ServerBound.TankUpgrade || header === ServerBound.TakeTank)) {
            this.inputs.cachedFlags = 0;
            return;
        }
        if (m && m.restricted(this)) {
            if (header === ServerBound.TakeTank) return;
            if (header === ServerBound.Input) {
                this.inputs.cachedFlags &= ~CHEAT_KEYS;
                const stripped = stripFlags(data, CHEAT_KEYS);
                if (!stripped) return;
                data = stripped;
            }
        }
        return handleIncoming.call(this, header, data);
    };
    for (const id of Object.keys(commandCallbacks)) {
        if (id.startsWith("bot_")) continue;
        const cb = (commandCallbacks as any)[id];
        (commandCallbacks as any)[id] = (client: Client, ...args: string[]) => {
            const m = lookup(client.game);
            if (m && m.restricted(client)) return "单挑房间里和观战时不能用这个命令";
            return cb(client, ...args);
        };
    }
}

/** Finds roster opponents by roster name ("gunner-hi:Penta Shot") or tank name ("pentashot"). */
export function findRoster(query: string, level?: string): OpponentSpec | null {
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9:]/g, "");
    const q = norm(query);
    const exact = ROSTER.find((s) => norm(s.name) === q && s.ctrl !== "external");
    if (exact) return exact;
    const byTank = ROSTER.filter((s) => norm(s.tank) === q && s.ctrl !== "external" && s.group !== "dummy" && !s.corner);
    if (!byTank.length) return null;
    const want = level === "lo" ? "-lo:" : "-hi:";
    return byTank.find((s) => s.name.includes(want)) ?? byTank[0];
}

/** "02377707" in in-game key order (1 = regen ... 8 = movement) -> engine stat order. */
export function parseBuild(digits: string, tank: number): number[] | null {
    if (!/^\d{8}$/.test(digits)) return null;
    const limits = statLimits(tank);
    const keys = digits.split("").map(Number);
    return keys.reverse().map((v, i) => Math.min(v, limits[i]));
}
