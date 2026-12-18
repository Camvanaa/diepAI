// diepcustom server with the built-in Overlord bot. Run from the diepcustom directory (it serves ./client).
//   BOT_POLICY  policy file (default: bot/models/current.dpol next to this bundle); the other .dpol files in
//               its directory can be picked in game with bot_model (tools/deploy-game.sh add)
//   BOT_TEMP    0 = argmax actions, 1 = sample like training (default 0)
//   BOT_AGGRESSION  aggression index 0..1 for policies trained with it (default 0.8); in game: bot_aggr
//   BOT_ARENA   Sandbox arena size, 0 = automatic: AI tanks count as players (default 0)
//   BOT_RECORD  directory for recordings of the bots' games against players (default: off; see recorder.ts)
//   BOT_RECORD_MAX_GB  size cap for the recordings, oldest deleted first (default 5)
//   BOT_DUEL_ROOMS  1v1 rooms against the AI, each its own game (/duel1, /duel2, ...; default 3, 0 = none)
//   BOT_DUEL_ARENA  their arena size (default 6100, a 6-player Sandbox)
//   PORT        listen port (diepcustom default 8080)
// Import the upstream entry first so its modules initialise in their original order.
import "../../diepcustom/src/index";

import * as path from "path";
import * as fs from "fs";
import GameServer from "../../diepcustom/src/Game";
import TankBody from "../../diepcustom/src/Entity/Tank/TankBody";
import type Client from "../../diepcustom/src/Client";
import { commandCallbacks, commandDefinitions } from "../../diepcustom/src/Const/Commands";
import { AccessLevel } from "../../diepcustom/src/config";
import * as util from "../../diepcustom/src/util";
import { MAX_ARENA, MIN_ARENA, sandboxShapes } from "../../env/src/duel";
import { patchHashGrid } from "../../env/src/engine";
import { statLimits, STAT_POINTS_LV45, TANK_ID } from "../../env/src/roster";
import { FLEET, FLEET_OL } from "../../env/src/fleet";
import { applySetup, BotManager, findRoster, installDeathHook, installInputGuard, installLeaveHook, installSpawnHook, isAlive, MAX_BOTS, ModelLibrary, parseBuild, PolicyStore } from "./bot";
import { Recorder } from "./recorder";
import { allowedInDuel, DUEL_ARENA, duelArenaClass, DuelRoom } from "./rooms";
import { FOLLOW_TEXT, FOLLOWS, Follow, FOV_DEFAULT } from "./spectator";

patchHashGrid();

const POLICY = process.env.BOT_POLICY || path.join(__dirname, "..", "models", "current.dpol");
const SANDBOX_OVERLORD_DISABLED = "Sandbox has no AI Overlord; use a 1v1 room";
const TEMP = Math.max(0, parseFloat(process.env.BOT_TEMP ?? "0") || 0);
const AGGRESSION = aggressionArg(process.env.BOT_AGGRESSION ?? "0.8") ?? 0.8;
const FINISH = process.env.BOT_FINISH !== "0";
const ARENA = arenaArg(process.env.BOT_ARENA ?? "0") ?? 0;
const RECORD = process.env.BOT_RECORD || "";
const RECORD_MAX = Math.max(0.1, parseFloat(process.env.BOT_RECORD_MAX_GB ?? "5") || 5) * 1e9;
const DUEL_ROOMS = Math.max(0, Math.min(8, parseInt(process.env.BOT_DUEL_ROOMS ?? "3", 10) || 0));
const DUEL_SIZE = arenaArg(process.env.BOT_DUEL_ARENA ?? String(DUEL_ARENA)) || DUEL_ARENA;
const store = new PolicyStore(POLICY);
// Opt-in per host: the fleet publisher owns this separate slot, outside the classic model library.
const specFile = process.env.BOT_SPEC_POLICY ?? path.resolve(path.dirname(POLICY), "../spec-models/latest.dpol");
let specStore: PolicyStore | undefined;
if (specFile && fs.existsSync(specFile)) {
    try { specStore = new PolicyStore(specFile, true); }
    catch (err) { util.warn(`[bot] Spec 1v1 unavailable: ${(err as Error).message}`); }
}
const library = new ModelLibrary(path.dirname(POLICY), path.basename(POLICY));
util.log(`[bot] policy ${store.label}, Sandbox AI Overlord disabled, ${TEMP === 0 ? "argmax" : `temperature ${TEMP}`}, aggression ${AGGRESSION}, finish rule ${FINISH ? "on" : "off"}, ` +
    `arena ${ARENA || "auto"}, recording ${RECORD ? `to ${RECORD} (max ${RECORD_MAX / 1e9} GB)` : "off"}, ${library.list().length} models for bot_model, ` +
    `${DUEL_ROOMS} 1v1 rooms (arena ${DUEL_SIZE})`);

const managers = new Map<GameServer, BotManager>();

/** "0.8" -> 0.8 within 0..1, otherwise null. */
function aggressionArg(text: string): number | null {
    const a = parseFloat(text);
    return Number.isFinite(a) && a >= 0 && a <= 1 ? a : null;
}

/** "5000" -> 5000 (rounded to 100, within the trained range), "0"/"auto" -> 0, otherwise null. */
function arenaArg(text: string): number | null {
    if (text === "auto" || text === "0") return 0;
    const n = Math.round(parseInt(text, 10) / 100) * 100;
    return n >= MIN_ARENA && n <= MAX_ARENA ? n : null;
}

/**
 * Sandbox sizes itself by connected clients only, so one player against the bot got the 1-player
 * map (2500). Count AI tanks as players too (1 player + 1 bot = 3500, as in a 1v1 between two
 * people) unless a size was set, and keep the Sandbox shape density.
 */
function sizeSandbox(game: GameServer, m: BotManager) {
    const arena = game.arena as any;
    if (typeof arena.setSandboxArenaSize !== "function") return;
    const size = () => m.arenaSize || Math.floor(25 * Math.sqrt(Math.max(m.players + m.aiPlayers, 1))) * 100;
    arena.setSandboxArenaSize = () => {
        const s = size();
        arena.updateBounds(s, s);
    };
    Object.defineProperty(arena.shapes, "wantedShapes", { get: () => sandboxShapes(size()), configurable: true });
    arena.setSandboxArenaSize();
}

/** The 1v1 rooms, created once after the upstream games (their buttons come after FFA and Sandbox). */
let roomsMade = false;
function makeRooms() {
    if (roomsMade || !GameServer.games.some((g) => g.gamemode === "sandbox")) return;
    roomsMade = true;
    for (let i = 1; i <= DUEL_ROOMS; ++i) new GameServer(duelArenaClass(`duel${i}`), `1v1 #${i}`);
    if (specStore) new GameServer(duelArenaClass("spec"), "Spec 1v1");
}

function attach() {
    makeRooms();
    for (const game of GameServer.games) {
        if (managers.has(game)) continue;
        const sandbox = game.gamemode === "sandbox";
        const spec = game.gamemode === "spec" ? specStore : undefined;
        const duel = !!spec || /^duel\d+$/.test(game.gamemode);
        const m = new BotManager(game, spec ?? store, duel ? 1 : 0, TEMP);
        m.aggression = AGGRESSION;
        m.finish = FINISH;
        if (RECORD) m.recorder = new Recorder(RECORD, RECORD_MAX, m);
        managers.set(game, m);
        if (sandbox || duel) {
            m.arenaSize = duel ? DUEL_SIZE : ARENA;
            sizeSandbox(game, m);
        }
        if (duel) m.room = new DuelRoom(m, game.name);
        // Spectators stay off the scoreboard (and so off the leader arrow).
        const arena = game.arena as any;
        const alivePlayers = arena.getAlivePlayers.bind(arena);
        arena.getAlivePlayers = () => alivePlayers().filter((t: TankBody) => !m.isSpectator(t));
        util.log(`[bot] attached to ${game.gamemode}`);
    }
}

installSpawnHook((game) => managers.get(game));
installLeaveHook((game) => managers.get(game));
// Before the bot_ commands below are defined: it wraps only the built-in ones.
installInputGuard((game) => managers.get(game));
attach();
setInterval(attach, 1000).unref();

installDeathHook((game) => managers.get(game));

function normName(s: string) {
    return s.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function tankByName(query: string): { id: number; name: string } | null {
    const q = normName(query);
    if (!q) return null;
    for (const [name, id] of Object.entries(TANK_ID)) if (normName(name) === q && id >= 0) return { id, name };
    return null;
}

type Callback = (client: Client, ...args: string[]) => string | void;
/**
 * Who may use a command in a 1v1 room: "any", "player" (the one playing against the AI), or "sandbox"
 * (never: spawning bots, opponents, arena size).
 */
type Scope = "any" | "player" | "sandbox";

function command(id: string, usage: string, description: string, isCheat: boolean, cb: Callback, scope: Scope = "any") {
    (commandDefinitions as any)[id] = { id, usage, description, permissionLevel: AccessLevel.BetaAccess, isCheat };
    (commandCallbacks as any)[id] = (client: Client, ...args: string[]) => {
        const game = client.camera?.game;
        const manager = game && managers.get(game);
        if (!manager) return "No bot in this game";
        const denied = roomDenies(manager, client, scope);
        if (denied) return denied;
        return cb.call(null, client, ...args);
    };
}

function roomDenies(m: BotManager, client: Client, scope: Scope) {
    if (!m.room || scope === "any") return "";
    if (scope === "sandbox") return "单挑房间里不能用这个命令";
    return m.room.challenger === client ? "" : "只有正在单挑的玩家能用这个命令";
}

function managerOf(client: Client) {
    return managers.get((client.camera as any).game) as BotManager;
}

command("bot_spawn", "[?count]", "Spawns AI Overlords (lv45, 02377707)", true, (client, countArg) => {
    const m = managerOf(client);
    if (m.game.gamemode === "sandbox") return SANDBOX_OVERLORD_DISABLED;
    const n = Math.max(1, Math.min(MAX_BOTS, parseInt(countArg ?? "1", 10) || 1));
    let spawned = 0;
    for (let i = 0; i < n && m.spawnBot(); ++i) spawned++;
    m.auto = Math.max(m.auto, m.bots.length);
    return spawned ? `Spawning ${spawned} AI Overlord(s); ${m.bots.length} in game` : `Bot limit reached (${MAX_BOTS})`;
}, "sandbox");

command("bot_remove", "", "Removes all AI bots and scripted opponents, and stops auto-spawning", true, (client) => {
    const m = managerOf(client);
    m.auto = 0;
    m.removeBots();
    m.removeScripted();
    return m.game.gamemode === "sandbox" ? "All scripted opponents removed" : "All bots removed (bot_auto 1 brings one back)";
}, "sandbox");

command("full_hp", "", "Restores your tank to full health (Sandbox only)", true, (client) => {
    const m = managerOf(client);
    if (m.game.gamemode !== "sandbox") return "This command is only available in Sandbox";
    const tank = client.camera?.cameraData.values.player as TankBody | null;
    if (!tank || !isAlive(tank)) return "You need a living tank to use this command";
    tank.healthData.health = tank.healthData.values.maxHealth;
    return "Health fully restored";
}, "sandbox");

command("bot_auto", "[count]", "Keeps this many AI Overlords alive (0 = off)", true, (client, countArg) => {
    const m = managerOf(client);
    if (m.game.gamemode === "sandbox") return SANDBOX_OVERLORD_DISABLED;
    const n = Math.max(0, Math.min(MAX_BOTS, parseInt(countArg ?? "1", 10) || 0));
    m.auto = n;
    while (m.bots.length > n) m.bots.pop()?.remove();
    return `Auto bots: ${n}`;
}, "sandbox");

command("bot_temp", "[temperature]", "0 = best action every time, 1 = sample like in training", true, (client, tArg) => {
    const m = managerOf(client);
    const t = parseFloat(tArg ?? "0");
    if (!Number.isFinite(t) || t < 0 || t > 2) return "Usage: bot_temp 0..2";
    m.temperature = t;
    return t === 0 ? "Bot actions: argmax" : `Bot actions: sampled, temperature ${t}`;
}, "player");

command("bot_aggr", "[0..1]", "Aggression of the AI: 0 = careful, 1 = goes for the kill first (policies trained with it)", true, (client, aArg) => {
    const m = managerOf(client);
    const a = aggressionArg(aArg ?? "");
    if (a === null) return `Usage: bot_aggr 0..1 (now ${m.aggression})`;
    m.aggression = a;
    m.game.broadcastMessage(`AI aggression ${a}`, 0x8ac6ff, 5000, "bot-aggr");
}, "player");

command("bot_finish", "[on|off]", "AI chases an enemy that fled off its screen below half health with right click (on by default)", true, (client, arg) => {
    const m = managerOf(client);
    if (arg !== "on" && arg !== "off") return `Usage: bot_finish on|off (now ${m.finish ? "on" : "off"})`;
    m.finish = arg === "on";
    m.game.broadcastMessage(`AI finish rule ${arg}`, 0x8ac6ff, 5000, "bot-finish");
}, "player");

command("bot_vs", "[tank] [?lo|hi]", "Spawns a scripted training opponent, e.g. bot_vs pentashot hi", true, (client, tankArg, level) => {
    const m = managerOf(client);
    if (!tankArg) return "Usage: bot_vs [tank] [?lo|hi]";
    const spec = findRoster(tankArg, level);
    if (!spec) return `No scripted opponent for '${tankArg}'`;
    if (m.game.gamemode === "sandbox" && spec.tankId === TANK_ID.Overlord) return SANDBOX_OVERLORD_DISABLED;
    const skill = level === "lo" ? Math.random() * 0.5 : 0.5 + Math.random() * 0.5;
    return m.spawnScripted(spec, skill) ? `Spawned ${spec.name}` : "Scripted opponent limit reached";
}, "sandbox");

// This reader is separate from Spec's store. Each caller pins the returned Policy object,
// so a player command or a respawn in one room cannot change another room's live model.
let latestFleet: PolicyStore | undefined;
function readLatestFleet() {
    latestFleet ??= new PolicyStore(specFile, true);
    latestFleet.refresh();
    return latestFleet.policy;
}
command("bot_me", "[tank] [?build] [model MODEL]", "Set your own lv45 tank; e.g. bot_me overlord 02377707 model 690. bot_me models lists pilots; bot_me manual gives controls back", true, (client, tankArg, ...args) => {
    const m = managerOf(client);
    const sub = (tankArg ?? "").toLowerCase();
    if (sub === "models") return `可用驾驶模型：default${specStore ? ", latest" : ""}, ${library.list().map(e=>e.name).join(", ")}。自己：${m.pilotModel(client) ?? "手动"}`;
    if (sub === "manual") { m.stopPilot(client); return "已切回手动驾驶，坦克和配点保留"; }
    if ((tankArg ?? "").toLowerCase() === "off") {
        m.stopPilot(client);
        m.setups.delete(client);
        return "bot_me off: you respawn as a normal tank";
    }
    const buildArg = args[0]?.toLowerCase() === "model" ? undefined : args.shift();
    if (args.length && (args.length !== 2 || args[0].toLowerCase() !== "model" || !args[1])) return "用法：bot_me 坦克 配点 model 模型；bot_me models 查看可用模型";
    const tank = tankByName(tankArg ?? "");
    if (!tank) return `Unknown tank '${tankArg ?? ""}'`;
    if (m.room && !allowedInDuel(tank.id)) return "单挑房间只能用普通升级路线里的坦克";
    const camera = client.camera;
    const player = camera?.cameraData.values.player;
    if (args.length) {
        if (!m.room || m.room.challenger !== client || m.watching(client) || !camera || !TankBody.isTank(player) || !isAlive(player) || player.cameraEntity !== camera || player.inputs !== client.inputs || client.inputs.isPossessing)
            return "请先在 1v1 房间上场并出生，再让 AI 接管自己的坦克";
        const cls = FLEET.findIndex(e=>e.id===tank.id);
        if (cls < 0) return "模型只能驾驶普通 45 级终阶坦克";
        const build = buildArg ? (/^\d{8}$/.test(buildArg) ? buildArg.split("") : /^(?:\d{1,2}\/){7}\d{1,2}$/.test(buildArg) ? buildArg.split("/") : []).reverse().map(Number) : FLEET[cls].build.slice();
        const limits = statLimits(tank.id);
        if (build.length!==8 || build.some((v,i)=>v>limits[i]) || build.reduce((s,v)=>s+v,0)>STAT_POINTS_LV45) return "配点必须符合该车属性上限和 45 级点数；10 点属性用 / 分隔";
        const key=args[1].toLowerCase(); let policy;
        try {
            if (key === "default") { store.refresh(); policy=store.policy; }
            else if (key === "latest" && specStore) policy = readLatestFleet();
            else { const e=library.find(key); if (!e) return `找不到驾驶模型 '${args[1]}'；输入 bot_me models 查看`; policy=library.load(e,store.policy); }
        } catch { return "驾驶模型加载失败，原设置保留"; }
        if (cls !== FLEET_OL && !policy.spec.fleet?.catalog) return "这个版本仅支持 Overlord；其他车型可选 model latest";
        const setup = {tank:tank.id,build};
        m.setups.set(client, setup);
        if (player.currentTank !== tank.id || camera.cameraData.values.level!==45 || build.some((v,i)=>v!==camera.cameraData.values.statLevels.values[i])) applySetup(camera,player,setup);
        m.startPilot(client,policy,cls);
        return `AI 已接管你的 ${tank.name}：${policy.name}。bot_me manual 切回手动`;
    }
    const build = buildArg ? parseBuild(buildArg, tank.id) : null;
    if (buildArg && !build) return "Build must be 8 digits in key order (1 = regen ... 8 = movement)";
    const setup = { tank: tank.id, build };
    m.stopPilot(client);
    m.setups.set(client, setup);
    const what = `lv45 ${tank.name}${build ? ` ${buildArg}` : ""}`;
    if (!camera || !TankBody.isTank(player) || !isAlive(player) || m.isSpectator(player)) return `You will spawn as a ${what}`;
    applySetup(camera, player, setup);
    return `You are now a ${what}, also after respawns (bot_me off stops)`;
});

command("bot_arena", "[size|auto]", `Sandbox arena size ${MIN_ARENA}-${MAX_ARENA}; auto counts AI tanks as players`, true, (client, sizeArg) => {
    const m = managerOf(client);
    if (m.game.gamemode !== "sandbox") return "Only in Sandbox";
    const size = arenaArg((sizeArg ?? "").toLowerCase());
    if (size === null) return `Usage: bot_arena ${MIN_ARENA}..${MAX_ARENA} or bot_arena auto`;
    m.arenaSize = size;
    const text = size ? `Arena ${size} x ${size}` : "Arena size: auto (AI tanks count as players)";
    m.game.broadcastMessage(text, 0x8ac6ff, 5000, "bot-arena");
}, "sandbox");

/** Where a new spectator starts: at the bot, else at a player, else the middle. */
function watchStart(m: BotManager) {
    const t = m.bots.find((b) => isAlive(b.tank))?.tank ?? null;
    return t ? { x: t.positionData.values.x, y: t.positionData.values.y } : { x: 0, y: 0 };
}

function spectatorHelp(client: Client) {
    client.notify("观战：滚轮或 +/- 缩放，左键切换跟随（对战 / AI / 玩家 / 自由），WASD 移动，右键瞬移", 0x8ac6ff, 12000, "duel-help");
    client.notify("你不会被任何人看到或碰到，AI 也看不到你。bot_play 回到游戏", 0x8ac6ff, 12000, "duel-help-2");
}

command("bot_watch", "", "Invisible spectator: nothing sees or touches you, the AI included; wheel zooms, left click changes what the camera follows; bot_play plays again", false, (client) => {
    const m = managerOf(client);
    if (m.room) return m.room.watch(client);
    if (m.watching(client)) return "已经在观战了（bot_play 回到游戏）";
    if (client.inputs.isPossessing) return "先按 H 交还你控制的坦克";
    if (!m.spectators.watch(client, watchStart(m))) return "先按 Enter 进入游戏";
    spectatorHelp(client);
});

command("bot_play", "", "Stops spectating (in a 1v1 room: queues for the seat)", false, (client) => {
    const m = managerOf(client);
    if (m.room) return m.room.play(client);
    if (!m.watching(client)) return "你不在观战";
    m.spectators.release(client);
    return "按 Enter 重新出生";
});

command("bot_zoom", "[steps|reset]", "Spectators: zoom out (+1) or in (-1), as the mouse wheel does", false, (client, arg) => {
    const m = managerOf(client);
    // The mouse wheel sends this for everyone (bot/client/spectator.js); players just get nothing.
    if (!m.watching(client) || !m.spectators.zoom(client, arg ?? "1")) return;
    const bot = m.bots.find((b) => isAlive(b.tank))?.tank;
    const ref = bot ? bot.cameraEntity.cameraData.values.FOV : 0.4;
    const ratio = ref / m.spectators.fov(client);
    client.notify(`视野：AI 的 ${ratio.toFixed(1)} 倍（bot_zoom reset 恢复 ${(ref / FOV_DEFAULT).toFixed(1)} 倍）`, 0x8ac6ff, 1500, "bot-zoom");
});

command("bot_follow", "[duel|bot|player|free]", "Spectators: what the camera follows (left click cycles)", false, (client, arg) => {
    const m = managerOf(client);
    if (!m.watching(client)) return "只有观战时能用";
    const f = (arg ?? "").toLowerCase() as Follow;
    if (!FOLLOWS.includes(f)) return "Usage: bot_follow duel|bot|player|free";
    m.spectators.setFollow(client, f);
    return FOLLOW_TEXT[f];
});

command("bot_model", "[?name|latest|default]", "Switch the opponent model; latest selects the newest synced fleet snapshot (refreshes on respawn in a duel). No argument lists models and scores.", true, (client, nameArg) => {
    const m = managerOf(client);
    if (m.store.randomFleet) return `Spec 1v1：${m.policy.name}；每次 AI 出生时读取最新综合模型并随机选择 45 级车型。`;
    if (nameArg && m.room && m.room.challenger !== client) return "只有正在单挑的玩家能换 AI 版本";
    const score = (name: string) => {
        const s = m.modelScore.get(name);
        return s ? ` ${s.kills}:${s.deaths}` : "";
    };
    if (!nameArg) {
        const names = library.list().map((e) => `${e.name}${score(e.name)}`);
        if (specStore) names.push("latest");
        const mode = m.followsLatest ? " (latest)" : m.model ? "" : " (default)";
        const lines = [`AI model now: ${m.policy.name}${mode}. Scores are AI : players since the server started`];
        for (let i = 0; i < names.length; i += 8) lines.push(names.slice(i, i + 8).join(", "));
        lines.push("bot_model 830 switches to 830M, bot_model default goes back");
        lines.forEach((text, i) => client.notify(text, 0x00ffa0, 15000, `bot-model-${i}`));
        return;
    }
    let text: string;
    if (nameArg.toLowerCase() === "default") {
        m.selectModel(null);
        text = `AI model: ${m.policy.name} (default)`;
    } else if (nameArg.toLowerCase() === "latest") {
        if (!specStore) return "本服暂无已同步的最新综合模型";
        try {
            m.selectModel(readLatestFleet(), m.room ? readLatestFleet : undefined);
        } catch { return "最新综合模型加载失败，保留当前版本"; }
        text = `AI model: ${m.policy.name} (latest)`;
    } else {
        const entry = library.find(nameArg);
        if (!entry) return `No model '${nameArg}' (bot_model lists them)`;
        try {
            m.selectModel(library.load(entry, m.store.policy));
        } catch (err) {
            util.warn(`[bot] model ${entry.file}: ${(err as Error).message}`);
            return `Model ${entry.name} could not be loaded`;
        }
        text = `AI model: ${m.policy.name} (${(m.policy.header.samples / 1e6).toFixed(0)}M samples)`;
    }
    util.log(`[bot] ${text}`);
    m.game.broadcastMessage(text, 0x8ac6ff, 5000, "bot-model");
});

command("bot_info", "", "Shows the bot policy, mode and score", false, (client) => {
    const s = managerOf(client).summary();
    util.log(`[bot] ${s}`);
    return s;
});
