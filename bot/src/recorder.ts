// Records the bot's games against players for later study (tools/records.py).
//   BOT_RECORD=<dir>        turns recording on
//   BOT_RECORD_MAX_GB=<n>   total size cap, oldest sessions deleted first (default 5)
// A session lasts while players keep the game running; it ends after 2 minutes without a bot decision.
//   <dir>/<UTC date>/<UTC time>-<gamemode>.jsonl.gz  header line, one row per bot decision, events
//   <dir>/<UTC date>/<UTC time>-<gamemode>.obs.gz    the bot's observation for each row (float16, OBS_DIM values)
//   <dir>/<UTC date>/<UTC time>-<gamemode>.players.gz  for learning from players (env/src/imitate.ts), every
//       FRAMESKIP ticks per player Overlord: its observation as the bot would see it from its tank (float16,
//       OBS_DIM values), then the distance from its mouse to where each of the N_POINTER (anchor, offset)
//       actions would put it (bytes, in POINTER_UNIT); a player entry's "obs" column is its record number
// Every flush appends complete gzip members, so a crash loses at most the last few seconds.
// Stored: positions, health, inputs, builds and in-game names of tanks; no network addresses.
import * as fs from "fs";
import * as path from "path";
import * as zlib from "zlib";
import type Client from "../../diepcustom/src/Client";
import type GameServer from "../../diepcustom/src/Game";
import TankBody from "../../diepcustom/src/Entity/Tank/TankBody";
import type LivingEntity from "../../diepcustom/src/Entity/Live";
import Drone from "../../diepcustom/src/Entity/Tank/Projectile/Drone";
import { getTankById } from "../../diepcustom/src/Const/TankDefinitions";
import { tps } from "../../diepcustom/src/config";
import * as util from "../../diepcustom/src/util";
import { InputFlags } from "../../diepcustom/src/Const/Enums";
import { OBS_DIM, SelfState, View, viewExtents } from "../../env/src/obs";
import { FRAMESKIP } from "../../env/src/action";
import { N_POINTER, PlayerView, POINTER_UNIT } from "../../env/src/imitate";
import { AGENT_BUILD, AGENT_TANK, tankId } from "../../env/src/roster";
import type { Decision, Policy } from "./policy";

export const STEP_COLS = [
    "tick", "bot", "life", "x", "y", "vx", "vy", "hp", "max_hp",
    "move", "btn", "anchor", "offset", "mouse_x", "mouse_y", "value",
    "p_none", "p_left", "p_right", "p_self", "p_enemy", "p_drones",
    "vis_drones", "vis_drone_x", "vis_drone_y", "drones", "drone_dist",
    "sees_enemy", "belief", "belief_x", "belief_y", "belief_age", "belief_bullets", "forced",
];
/**
 * One entry per living player tank, in the last column of every row, as of before the tick like the row.
 * move_x / move_y: the pressed movement keys (version 1 had the engine's movement vector there, which is
 * always 0 between ticks). level onwards since version 2: obs = record number in .players.gz (-1 = none
 * this row); a_* = the player's inputs after the tick (its answer to that observation, env/src/imitate.ts)
 * as the nearest policy action (move, button, anchor, offset) and the mouse's distance from it (a_err),
 * so they run about a tick ahead of flags / mouse_*; near_bot / near_dist = the nearest living bot at the
 * observation, which need not be the bot of the row (each bot decides on its own ticks).
 */
export const HUMAN_COLS = [
    "pid", "x", "y", "vx", "vy", "hp", "max_hp", "tank",
    "mouse_x", "mouse_y", "flags", "move_x", "move_y", "on_screen", "drones", "drone_dist",
    "level", "obs", "a_move", "a_btn", "a_anchor", "a_offset", "a_err", "near_bot", "near_dist", "pilot",
];

const FLUSH_MS = 10_000;
const SESSION_GAP_MS = 120_000;
const VERSION = 3;
const PLAYER_RECORD = OBS_DIM * 2 + N_POINTER;
const PRUNE_MS = 600_000;
/** Where a player entry's action label starts (5 values: move, btn, anchor, offset, err). */
const A_COL = HUMAN_COLS.indexOf("a_move");

/** A player record taken before a tick, labelled after it; `entries` are the rows' player entries that point at it. */
interface PendingPlayer {
    skipLabel?: boolean;
    tank: TankBody;
    pv: PlayerView;
    obs: number;
    data: Buffer;
    entries: unknown[][];
    nearBot: number;
    nearDist: number;
}

const OVERLORD = tankId(AGENT_TANK);

const r0 = Math.round;
const r1 = (v: number) => Math.round(v * 10) / 10;
const r2 = (v: number) => Math.round(v * 100) / 100;
const r3 = (v: number) => Math.round(v * 1000) / 1000;

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);

/** IEEE half precision bits of v (round half up). */
function toHalf(v: number): number {
    f32[0] = v;
    const x = u32[0];
    const sign = (x >>> 16) & 0x8000;
    const e = (x >>> 23) & 0xff;
    const m = x & 0x7fffff;
    if (e === 0xff) return sign | 0x7c00 | (m ? 0x200 : 0);
    const he = e - 112;
    if (he >= 0x1f) return sign | 0x7c00;
    if (he <= 0) {
        if (he < -10) return sign;
        const shift = 14 - he;
        return sign | (((m | 0x800000) + (1 << (shift - 1))) >> shift);
    }
    const h = sign | (he << 10) | (m >> 13);
    return m & 0x1000 ? h + 1 : h;
}

function halfBuffer(obs: Float32Array, length: number): Buffer {
    const out = new Uint16Array(length);
    for (let i = 0; i < length; ++i) out[i] = toHalf(obs[i]);
    return Buffer.from(out.buffer);
}

function softmax3(l: Float32Array): number[] {
    // In an OL recording, both buttons repel just like right. Combine their probability masses.
    const m = Math.max(l[0], l[1], l[2], l[3] ?? -Infinity);
    const e = [Math.exp(l[0] - m), Math.exp(l[1] - m), Math.exp(l[2] - m)];
    if (l.length === 4) e[2] += Math.exp(l[3] - m);
    const s = e[0] + e[1] + e[2];
    return e.map((v) => v / s);
}

function alive(t: TankBody | null | undefined): t is TankBody {
    return !!t && t.hash !== 0 && !t.deletionAnimation && t.healthData.values.health > 0;
}

function tankName(id: number) {
    return getTankById(id)?.name ?? String(id);
}

/** Stat levels in in-game key order (1 = regen ... 8 = movement), like the bot_me builds. */
function keyOrderBuild(levels: ArrayLike<number>) {
    return Array.from(levels).slice(0, 8).reverse().join("");
}

/** On `viewer`'s 16:9 screen, the test the observation uses (obs.ts encode). */
function onScreen(viewer: TankBody, t: TankBody) {
    const cam = viewer.cameraEntity.cameraData.values;
    const [vw, vh] = viewExtents(cam.FOV);
    const s = t.physicsData.values.size;
    const p = t.positionData.values;
    return !(p.x - s >= cam.cameraX + vw || p.x + s <= cam.cameraX - vw || p.y - s >= cam.cameraY + vh || p.y + s <= cam.cameraY - vh);
}

/** Session files (no other files, no symlinks) under dir. */
const SESSION_FILE = /\.(jsonl|obs|players)\.gz$/;

function walk(dir: string, out: { file: string; size: number }[]) {
    let names: string[] = [];
    try {
        names = fs.readdirSync(dir);
    } catch {
        return;
    }
    for (const name of names) {
        const p = path.join(dir, name);
        const st = fs.lstatSync(p);
        if (st.isDirectory()) walk(p, out);
        else if (st.isFile() && SESSION_FILE.test(name)) out.push({ file: p, size: st.size });
    }
}

const recorders = new Set<Recorder>();
let exitHooked = false;

function hookExit() {
    if (exitHooked) return;
    exitHooked = true;
    const timer = setInterval(() => recorders.forEach((r) => r.idle()), 5000);
    timer.unref();
    for (const sig of ["SIGTERM", "SIGINT"] as const) {
        process.once(sig, () => {
            recorders.forEach((r) => r.flush(true));
            process.exit(0);
        });
    }
}

/** What the recorder needs from the game's BotManager. */
export interface RecorderHost {
    pilotModel?(client: Client): string | null;
    game: GameServer;
    temperature: number;
    aggression: number;
    /** The policy the bots play with now (bot_model can switch it). */
    policy: Policy;
    /** Bot number of a tank, -1 if it is not a bot. */
    botSerial(t: TankBody): number;
    hasBots(): boolean;
    /** Living bot tanks with their numbers. */
    botTanks(): { serial: number; tank: TankBody }[];
    /** Spectators (spectator.ts) are not players: not recorded, and alone they start no session. */
    isSpectator(t: TankBody): boolean;
    watching(client: Client): boolean;
}

export class Recorder {
    private base = "";
    private lines: string[] = [];
    private obs: Buffer[] = [];
    private players: Buffer[] = [];
    private playerRecords = 0;
    /** Player Overlords: what they see and do, read like the bot's own decisions. */
    private views = new WeakMap<TankBody, { pv: PlayerView; tick: number; rec: PendingPlayer | null }>();
    private playerObs = new Float32Array(OBS_DIM);
    /**
     * This tick's rows (with the bot's observation) and player records: they are written after the tick,
     * when the players' inputs for it are known (afterTick, env/src/imitate.ts PlayerView).
     */
    private pendingRows: { row: unknown[]; obs: Buffer }[] = [];
    private pendingPlayers: PendingPlayer[] = [];
    private pendingTick = -1;
    private sessionBytes = 0;
    private lastPrune = Date.now();
    private lastFlush = 0;
    private lastActive = 0;
    private rows = 0;
    private policy: Policy | null = null;
    private arena = "";
    private aggression = -1;
    private pids = new WeakMap<Client, number>();
    private nextPid = 0;
    /** Tank class and build per player, to log changes (bot_me, upgrades). */
    private setups = new Map<number, string>();
    /** Set after an error: recording stops, the game goes on. */
    private broken = false;

    public constructor(public dir: string, private maxBytes: number, private host: RecorderHost) {
        recorders.add(this);
        hookExit();
        try {
            fs.accessSync(dir, fs.constants.W_OK);
        } catch (err) {
            this.broken = true;
            util.warn(`[bot] not recording, ${dir} is not writable: ${(err as Error).message}`);
        }
    }

    private get game() {
        return this.host.game;
    }

    /** Runs a recording step; any error (no directory, disk full) turns recording off instead of reaching the game. */
    private safely(what: string, fn: () => void) {
        if (this.broken) return;
        try {
            fn();
        } catch (err) {
            this.broken = true;
            this.lines.length = 0;
            this.obs.length = 0;
            this.players.length = 0;
            this.pendingRows.length = 0;
            this.pendingPlayers.length = 0;
            // Not writing any more: the session no longer needs protecting from pruning.
            this.base = "";
            util.warn(`[bot] recording stopped (${what}): ${(err as Error).message}`);
        }
    }

    /** Starts a session if none is running (or the last one paused too long). */
    private active(policy: Policy) {
        const now = Date.now();
        if (!this.base || now - this.lastActive > SESSION_GAP_MS) this.open(policy);
        this.lastActive = now;
    }

    private pid(client: Client) {
        let id = this.pids.get(client);
        if (id === undefined) {
            id = this.nextPid++;
            this.pids.set(client, id);
        }
        return id;
    }

    /** Living player tanks with their clients. */
    private humans(): [Client, TankBody][] {
        const out: [Client, TankBody][] = [];
        for (const client of this.game.clients) {
            const t = client.camera?.cameraData.values.player;
            if (TankBody.isTank(t) && alive(t) && !this.host.isSpectator(t)) out.push([client, t]);
        }
        return out;
    }

    private humanInfo(client: Client, t: TankBody) {
        const cam = t.cameraEntity.cameraData.values;
        const pid = this.pid(client);
        const build = keyOrderBuild(cam.statLevels.values);
        this.setups.set(pid, `${t.currentTank}:${cam.level}:${build}`);
        return {
            pid, name: t.nameData.values.name, tank: tankName(t.currentTank as number), level: cam.level,
            build, pilot: this.host.pilotModel?.(client) ?? null, x: r0(t.positionData.values.x), y: r0(t.positionData.values.y),
        };
    }

    private checkSetup(client: Client, t: TankBody) {
        const cam = t.cameraEntity.cameraData.values;
        const key = `${t.currentTank}:${cam.level}:${keyOrderBuild(cam.statLevels.values)}`;
        if (this.setups.get(this.pid(client)) !== key) this.event({ ev: "human_change", ...this.humanInfo(client, t) });
    }

    private open(policy: Policy) {
        this.flush(true);
        if (this.broken) return;
        this.prune();
        const now = new Date();
        const iso = now.toISOString();
        const day = path.join(this.dir, iso.slice(0, 10));
        // Not recursive: the directory itself must exist (recursive mkdir can spin on odd file systems).
        if (!fs.existsSync(day)) fs.mkdirSync(day);
        let base = path.join(day, `${iso.slice(11, 19).replace(/:/g, "")}-${this.game.gamemode}`);
        for (let k = 2; fs.existsSync(`${base}.jsonl.gz`); ++k) base = `${base.replace(/_\d+$/, "")}_${k}`;
        this.base = base;
        this.lastActive = Date.now();
        this.rows = 0;
        this.sessionBytes = 0;
        this.playerRecords = 0;
        this.pids = new WeakMap();
        this.nextPid = 0;
        this.setups.clear();
        this.policy = policy;
        const a = this.game.arena.arenaData.values;
        this.arena = `${a.rightX - a.leftX}x${a.bottomY - a.topY}`;
        const spec = this.game.gamemode === "spec";
        this.lines.push(JSON.stringify({
            type: "header", version: spec ? 4 : VERSION, created: iso, gamemode: this.game.gamemode, tps, frameskip: FRAMESKIP, obs_dim: spec ? policy.spec.obs_dim : OBS_DIM,
            cols: spec ? [...STEP_COLS, "tank_id", "fleet_btn"] : STEP_COLS, human_cols: HUMAN_COLS, input_flags: { leftclick: 1, rightclick: 128 },
            player_records: { tank: AGENT_TANK, obs_dim: OBS_DIM, pointers: N_POINTER, pointer_unit: POINTER_UNIT, bytes: PLAYER_RECORD },
            bot_tank: spec ? "per_spawn" : AGENT_TANK, bot_build: spec ? "per_spawn" : keyOrderBuild(AGENT_BUILD), policy: policy.header.source, policy_samples: policy.header.samples,
            model: policy.name, temperature: this.host.temperature, aggression: this.host.aggression, arena: this.arena,
        }));
        this.aggression = this.host.aggression;
        for (const [client, t] of this.humans()) this.event({ ev: "human_present", ...this.humanInfo(client, t) });
        util.log(`[bot] recording to ${base}`);
    }

    /**
     * Deletes whole sessions, oldest first, until the recordings are back under 90% of the cap; sessions that
     * a recorder is still writing are kept. Session files are named by UTC date and time, so name order is age order.
     */
    private prune() {
        this.lastPrune = Date.now();
        const files: { file: string; size: number }[] = [];
        walk(this.dir, files);
        let total = files.reduce((s, f) => s + f.size, 0);
        if (total <= this.maxBytes) return;
        const active = new Set([...recorders].map((r) => r.base).filter((b) => b));
        const sessions = new Map<string, { file: string; size: number }[]>();
        for (const f of files) {
            const base = f.file.replace(SESSION_FILE, "");
            if (active.has(base)) continue;
            const list = sessions.get(base) ?? [];
            list.push(f);
            sessions.set(base, list);
        }
        for (const base of [...sessions.keys()].sort()) {
            if (total <= 0.9 * this.maxBytes) break;
            for (const f of sessions.get(base) as { file: string; size: number }[]) {
                try {
                    fs.unlinkSync(f.file);
                    total -= f.size;
                } catch {}
            }
        }
        util.log(`[bot] recordings pruned to ${(total / 1e9).toFixed(2)} GB`);
    }

    /** Events count only while players and bots are in the game (without players it does not tick anyway). */
    /** Someone in the game plays (spectators alone do not count). */
    private hasPlayers() {
        for (const client of this.game.clients) if (!this.host.watching(client)) return true;
        return false;
    }

    private event(e: Record<string, unknown>) {
        if (!this.hasPlayers() || !this.host.hasBots()) return false;
        this.active(this.host.policy);
        this.lines.push(JSON.stringify({ ...e, t: this.game.tick, ms: Date.now() }));
        return true;
    }

    /** Logs a switch of the bots' policy (bot_model, a new default file) before anything that depends on it. */
    private syncPolicy(policy: Policy) {
        if (policy === this.policy) return;
        // Only once it is written (no bots in the game: the next call logs it).
        if (this.event({ ev: "policy", policy: policy.header.source, policy_samples: policy.header.samples, model: policy.name })) this.policy = policy;
    }

    /** `forced`: the finish-off rule replaced the policy's buttons and mouse (bot.ts); p_* stay the policy's. */
    public step(bot: number, life: number, tank: TankBody, d: Decision, view: View, st: SelfState, obs: Float32Array, policy: Policy, forced = false) {
        this.safely("step", () => this.record(bot, life, tank, d, view, st, obs, policy, forced));
    }

    private record(bot: number, life: number, tank: TankBody, d: Decision, view: View, st: SelfState, obs: Float32Array, policy: Policy, forced: boolean) {
        // Left over if the host did not call afterTick (labels then come from the inputs as they are now).
        if (this.pendingTick !== this.game.tick) this.settle();
        this.pendingTick = this.game.tick;
        // No living player (all dead, on the menu, or only spectators): the bot alone is not worth keeping.
        const humans = this.humans();
        if (!humans.length) return;
        this.active(policy);
        this.syncPolicy(policy);
        const a = this.game.arena.arenaData.values;
        const arena = `${a.rightX - a.leftX}x${a.bottomY - a.topY}`;
        if (arena !== this.arena) {
            this.arena = arena;
            this.event({ ev: "arena", arena });
        }
        if (this.host.aggression !== this.aggression) {
            this.aggression = this.host.aggression;
            this.event({ ev: "aggression", aggression: this.aggression });
        }

        // Every drone of the bot and of each player, on screen or not (ground truth, unlike the observation).
        const owners = new Map<TankBody, { n: number; sum: number; to: TankBody | null }>();
        const p = tank.positionData.values;
        let nearest: TankBody | null = null;
        let best = Infinity;
        for (const [, t] of humans) {
            const dd = Math.hypot(t.positionData.values.x - p.x, t.positionData.values.y - p.y);
            if (dd < best) {
                best = dd;
                nearest = t;
            }
            owners.set(t, { n: 0, sum: 0, to: tank });
        }
        owners.set(tank, { n: 0, sum: 0, to: nearest });
        const ents = this.game.entities;
        for (let id = 0; id <= ents.lastId; ++id) {
            const e = ents.inner[id];
            if (!(e instanceof Drone) || e.hash === 0 || e.deletionAnimation) continue;
            const o = owners.get(e.relationsData.values.owner as TankBody);
            if (!o) continue;
            o.n++;
            if (o.to) o.sum += Math.hypot(e.positionData.values.x - o.to.positionData.values.x, e.positionData.values.y - o.to.positionData.values.y);
        }
        const own = owners.get(tank) as { n: number; sum: number };
        const hp = tank.healthData.values;
        const bp = softmax3(policy.logits[1]);
        const ap = softmax3(policy.logits[2]);
        const believed = !view.enemy && st.seenTick >= 0;
        const row: unknown[] = [
            this.game.tick, bot, life, r0(p.x), r0(p.y), r2(tank.velocity.x), r2(tank.velocity.y), r1(hp.health), r1(hp.maxHealth),
            d.move, d.btn === 3 ? 2 : d.btn, d.anchor, d.offset, r0(st.mouseX), r0(st.mouseY), r3(d.value),
            r3(bp[0]), r3(bp[1]), r3(bp[2]), r3(ap[0]), r3(ap[1]), r3(ap[2]),
            view.droneCount, r0(view.droneX), r0(view.droneY), own.n, own.n && nearest ? r0(own.sum / own.n) : -1,
            view.enemy ? 1 : 0, believed ? 1 : 0, believed ? r0(st.seenX) : 0, believed ? r0(st.seenY) : 0,
            believed ? this.game.tick - st.seenTick : -1, believed && st.fromBullets ? 1 : 0, forced ? 1 : 0,
        ];
        const hs: unknown[] = [];
        for (const [client, t] of humans) {
            this.checkSetup(client, t);
            const o = owners.get(t) as { n: number; sum: number };
            const th = t.healthData.values;
            const inp = t.inputs;
            const f = inp.flags;
            const pilot = this.host.pilotModel?.(client) ?? null;
            const pl = pilot ? null : this.playerStep(t);
            const entry = [
                this.pid(client), r0(t.positionData.values.x), r0(t.positionData.values.y), r2(t.velocity.x), r2(t.velocity.y),
                r1(th.health), r1(th.maxHealth), t.currentTank, r0(inp.mouse.x), r0(inp.mouse.y), f,
                (f & InputFlags.right ? 1 : 0) - (f & InputFlags.left ? 1 : 0), (f & InputFlags.down ? 1 : 0) - (f & InputFlags.up ? 1 : 0),
                onScreen(tank, t) ? 1 : 0, o.n, o.n ? r0(o.sum / o.n) : -1,
                t.cameraEntity.cameraData.values.level, pl ? pl.obs : -1, -1, -1, -1, -1, -1,
                pl ? pl.nearBot : -1, pl ? pl.nearDist : -1, pilot,
            ];
            pl?.entries.push(entry);
            hs.push(entry);
        }
        const spec = this.game.gamemode === "spec";
        if (spec) row.push(tank.currentTank, d.btn);
        row.push(hs);
        this.pendingRows.push({ row, obs: halfBuffer(obs, spec ? policy.spec.obs_dim : OBS_DIM) });
        this.rows++;
    }

    /** Called by the host after every game tick: labels this tick's player records and queues the rows. */
    public afterTick() {
        this.safely("after tick", () => {
            if (!this.pendingRows.length && !this.pendingPlayers.length) return;
            this.settle();
            if (Date.now() - this.lastFlush > FLUSH_MS) this.flush();
            // A session that keeps going is cut into parts, so that pruning can always free space.
            if (this.sessionBytes > this.maxBytes / 10) {
                this.flush();
                util.log(`[bot] recording ${this.base} split: ${this.rows} rows`);
                this.base = "";
            }
        });
    }

    /** Labels pending player records from the inputs now and moves pending rows and records to the write buffers. */
    private settle() {
        for (const p of this.pendingPlayers) {
            if (!p.skipLabel) {
                const label = p.pv.label(p.tank, undefined, new Uint8Array(p.data.buffer, p.data.byteOffset + 2 * OBS_DIM, N_POINTER));
                for (const e of p.entries) e.splice(A_COL, 5, label.move, label.btn, label.anchor, label.offset, r1(label.err));
            }
            this.players.push(p.data);
        }
        this.pendingPlayers.length = 0;
        for (const r of this.pendingRows) {
            this.lines.push(JSON.stringify(r.row));
            this.obs.push(r.obs);
        }
        this.pendingRows.length = 0;
    }

    /**
     * A player Overlord's observation and action (env/src/imitate.ts), every FRAMESKIP ticks like the bot's
     * decisions; rows of other bots at the same tick share the record. null for other tanks and in between.
     */
    private playerStep(t: TankBody): PendingPlayer | null {
        if (t.currentTank !== OVERLORD) return null;
        const tick = this.game.tick;
        const v = this.views.get(t);
        if (v && v.tick === tick) return v.rec;
        if (v && tick - v.tick < FRAMESKIP) return null;
        const pv = v ? v.pv : new PlayerView(t.positionData.values.x, t.positionData.values.y);
        pv.observe(this.game, t, this.playerObs, 0, this.host.aggression);
        const data = Buffer.alloc(PLAYER_RECORD);
        for (let i = 0; i < OBS_DIM; ++i) data.writeUInt16LE(toHalf(this.playerObs[i]), 2 * i);
        let nearBot = -1, nearDist = -1;
        for (const b of this.host.botTanks()) {
            const dd = Math.hypot(b.tank.positionData.values.x - t.positionData.values.x, b.tank.positionData.values.y - t.positionData.values.y);
            if (nearBot < 0 || dd < nearDist) {
                nearBot = b.serial;
                nearDist = r0(dd);
            }
        }
        const rec: PendingPlayer = { tank: t, pv, obs: this.playerRecords++, data, entries: [], nearBot, nearDist };
        this.views.set(t, { pv, tick, rec });
        this.pendingPlayers.push(rec);
        return rec;
    }

    public botSpawn(bot: number, life: number, tank: TankBody) {
        this.safely("bot spawn", () => {
            const extra = this.game.gamemode === "spec" ? { tank: tankName(tank.currentTank), level: tank.cameraEntity.cameraData.values.level,
                build: Array.from(tank.cameraEntity.cameraData.values.statLevels.values).slice(0,8).reverse().join("/"), model: this.host.policy.name } : {};
            if (this.game.gamemode === "spec") this.syncPolicy(this.host.policy);
            this.event({ ev: "bot_spawn", bot, life, ...extra, x: r0(tank.positionData.values.x), y: r0(tank.positionData.values.y) });
        });
    }

    /** A 1v1 room took the bot's living tank out without a death (rooms.ts): the life ends here, nobody scored. */
    public botGone(bot: number, life: number, tank: TankBody, reason: string) {
        this.safely("bot gone", () => {
            const e = { ev: "bot_gone", bot, life, reason, x: r0(tank.positionData.values.x), y: r0(tank.positionData.values.y) };
            // Also when only spectators are left (the player just left): the life still ends in the open session.
            if (!this.event(e) && this.base) this.lines.push(JSON.stringify({ ...e, t: this.game.tick, ms: Date.now() }));
        });
    }

    public humanSpawn(client: Client, t: TankBody) {
        this.safely("player spawn", () => this.event({ ev: "human_spawn", ...this.humanInfo(client, t) }));
    }

    public pilotChanged(client: Client, model: string | null) {
        this.safely("player control", () => {
            const t=client.camera?.cameraData.values.player;
            if (TankBody.isTank(t)) {
                this.views.delete(t);
                for (const p of this.pendingPlayers) if (p.tank === t) {
                    // A console command landed between observation and labelling. Preserve file stride,
                    // but don't let that transition be consumed as a human action.
                    p.skipLabel=true;
                    for (const e of p.entries) e[HUMAN_COLS.indexOf("obs")]=-1;
                }
            }
            this.event({ev:"player_control",pid:this.pid(client),model});
        });
    }

    private who(e: LivingEntity | null | undefined): Record<string, unknown> {
        if (!e) return { kind: "none" };
        if (TankBody.isTank(e)) {
            const client = e.cameraEntity.getClient();
            const at = { x: r0(e.positionData.values.x), y: r0(e.positionData.values.y), hp: r1(e.healthData.values.health) };
            if (client) {
                const pilot = this.host.pilotModel?.(client);
                return { kind: pilot ? "pilot" : "human", ...(pilot ? {model:pilot} : {}), pid: this.pid(client), tank: tankName(e.currentTank as number), ...at };
            }
            const bot = this.host.botSerial(e);
            if (bot >= 0) return { kind: "bot", bot, tank: tankName(e.currentTank), ...at };
            return { kind: "tank", tank: tankName(e.currentTank as number), name: e.nameData.values.name, ...at };
        }
        return { kind: "other" };
    }

    public death(victim: TankBody, killer: LivingEntity) {
        if (this.host.isSpectator(victim)) return;
        this.safely("death", () => {
            // A switch can come between two bot decisions: the kill belongs to the model playing now (as in BotManager's score).
            this.syncPolicy(this.host.policy);
            this.event({ ev: "death", victim: this.who(victim), killer: this.who(killer) });
        });
    }

    /**
     * Appends what is buffered as one gzip member per file: the observation files first, so that rows
     * never point at records that failed to be written. Rows still waiting for their tick to end are
     * kept, unless `settle` (on exit; their players' labels then come from the inputs as they are).
     */
    public flush(settle = false) {
        this.lastFlush = Date.now();
        if (settle) this.safely("settle", () => this.settle());
        if (!this.base || (!this.lines.length && !this.obs.length && !this.players.length)) return;
        this.safely("write", () => {
            const write = (file: string, data: Buffer) => {
                fs.appendFileSync(file, data);
                this.sessionBytes += data.length;
            };
            if (this.players.length) write(`${this.base}.players.gz`, zlib.gzipSync(Buffer.concat(this.players)));
            if (this.obs.length) write(`${this.base}.obs.gz`, zlib.gzipSync(Buffer.concat(this.obs)));
            if (this.lines.length) write(`${this.base}.jsonl.gz`, zlib.gzipSync(this.lines.join("\n") + "\n"));
        });
        this.lines.length = 0;
        this.obs.length = 0;
        this.players.length = 0;
    }

    /** Ends the session now, everything buffered written (a 1v1 room emptied: its game stops ticking). */
    public close() {
        if (!this.base) return;
        this.flush(true);
        if (this.base) util.log(`[bot] recording ${this.base} done: ${this.rows} rows`);
        this.base = "";
    }

    /** Timer: flushes while the game is not ticking (no players) and ends the session after a long pause. */
    public idle() {
        if (!this.base || this.broken) return;
        const now = Date.now();
        // Other recorders' sessions can outgrow the cap: check it every 10 minutes too.
        if (now - this.lastPrune > PRUNE_MS) this.safely("prune", () => this.prune());
        // The game stopped ticking (no players) before the tick of these rows ended.
        if (now - this.lastFlush > FLUSH_MS) this.flush(true);
        if (now - this.lastActive > SESSION_GAP_MS) {
            this.flush(true);
            util.log(`[bot] recording ${this.base} done: ${this.rows} rows`);
            this.base = "";
        }
    }
}
