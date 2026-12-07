// Checks the 1v1 rooms and spectators (PLAN 11.31) on a real game with real Client objects (stand-in sockets):
//   node bot/out/roomtest.js POLICY.dpol WORK_DIR
// A spawns first and gets the seat (level 45); B spawns next and becomes a spectator. A does nothing: the bot
// only appears right after A's spawn protection runs out (374 ticks). After every tick of the whole test: no
// living bot unless the seated player has a living tank out of spawn protection. B follows the bot
// (sitting right on it). Over the following ticks, with A kept far from the bot: A's camera never receives B's
// body, the bot never sees an enemy (its observation, its target), B is never hit, nothing collides with it,
// it is off the scoreboard, and the recording has no spectator in it. Then the cheat keys (godmode, switch
// tank, suicide, level up), taking over an AI and built-in commands are sent as real packets through
// Client.onMessage by both (also only in the cached flags of a second packet, and with malformed flags):
// after every tick neither has a forbidden tank, the spectator has no barrels and still exists. No spectating
// while possessing an AI. Rounds, each decided by one real body collision away from everything else:
// A wins (bot dies, A is at full health right after that tick, the bot's drones are gone, it is back after
// the 75-tick respawn delay); A loses (A dies, the bot and its drones are gone after that very tick without a
// death; A respawns protected, no bot until A fires); both die in one tick (no heal, nobody resurrected, the
// bot's corpse and shots gone after that tick, no further death; A held a key before respawning, so the bot is
// back right after the spawn). Then A lays traps and leaves: A's tank and traps, the bot and its drones are
// gone on the disconnect itself, B gets the seat through the
// arena's spawn queue and plays a physical level 45 tank, the bot waiting for B to move. A negative control:
// B's physical tank is seen. C spectates and queues; B gives the seat up with bot_watch: the bot is gone at
// once, C gets the seat. B, then C (the last client) disconnect: with no tick, C's tank, the bot and its drones
// are gone, the room is free and its recording ended. Kills, deaths and scores only change with the real
// deaths (one record each); the recording has one bot serial whose lives count on, and every forced removal
// ends a life without a death. Separately, on its own game: retire/recall on a Factory take its minions and
// their bullets, not another tank's bullets.
import * as fs from "fs";
import * as path from "path";
import * as zlib from "zlib";
import GameServer from "../../diepcustom/src/Game";
import Client from "../../diepcustom/src/Client";
import TankBody from "../../diepcustom/src/Entity/Tank/TankBody";
import { DevTank } from "../../diepcustom/src/Const/DevTankDefinitions";
import ObjectEntity from "../../diepcustom/src/Entity/Object";
import Minion from "../../diepcustom/src/Entity/Tank/Projectile/Minion";
import type LivingEntity from "../../diepcustom/src/Entity/Live";
import { InputFlags, Tank } from "../../diepcustom/src/Const/Enums";
import Writer from "../../diepcustom/src/Coder/Writer";
import { encode, newSelfState, OBS_DIM } from "../../env/src/obs";
import { patchHashGrid, routeConsoleToStderr } from "../../env/src/engine";
import { BotManager, installDeathHook, installInputGuard, installLeaveHook, installSpawnHook, isAlive, liveTanks, PolicyStore, spawnTank } from "./bot";
import { Recorder } from "./recorder";
import { allowedInDuel, DUEL_ARENA, duelArenaClass, DuelRoom, spawnProtected } from "./rooms";
import { recall } from "./spectator";

routeConsoleToStderr();
patchHashGrid();

const [policyPath, work] = process.argv.slice(2);
const errors: string[] = [];
const check = (ok: boolean, what: string) => ok || (errors.length < 20 && errors.push(what));

const game = new GameServer(duelArenaClass("duel9"), "1v1 #9");
clearInterval((game as any)._tickInterval); // ticked by hand below
const m = new BotManager(game, new PolicyStore(policyPath), 1, 0);
m.aggression = 0.8;
m.room = new DuelRoom(m, "1v1 #9");
const arena = game.arena as any;
arena.setSandboxArenaSize = () => arena.updateBounds(DUEL_ARENA, DUEL_ARENA);
arena.setSandboxArenaSize();
const alivePlayers = arena.getAlivePlayers.bind(arena);
arena.getAlivePlayers = () => alivePlayers().filter((t: TankBody) => !m.isSpectator(t));
const recDir = path.join(work, "rec");
fs.mkdirSync(recDir, { recursive: true });
m.recorder = new Recorder(recDir, 1e9, m);
installSpawnHook((g) => (g === game ? m : undefined));
installDeathHook((g) => (g === game ? m : undefined));
installInputGuard((g) => (g === game ? m : undefined));
installLeaveHook((g) => (g === game ? m : undefined));

/** A connected client with a stand-in socket (what Client needs of uWebSockets). */
function connect(name: string) {
    const ws = { send() {}, close() {}, getUserData: () => ({ ipAddress: name }) };
    const c = new Client(ws as any, game);
    c.accessLevel = 2; // BetaAccess, what every player gets (config.defaultAccessLevel)
    c.acceptClient();
    return c;
}
const view = (c: Client): any[] => (c.camera as any).view;
const body = (c: Client) => c.camera?.cameraData.values.player as TankBody;
const liveBot = () => m.bots.find((b) => isAlive(b.tank))?.tank ?? null;
/** The seated player's living tank. */
const seated = () => {
    const c = m.room!.challenger;
    const t = c ? body(c) : null;
    return TankBody.isTank(t) && isAlive(t) && !m.isSpectator(t) ? t : null;
};
/** After every tick: a living bot only against a seated player out of spawn protection. */
let aiWrong = 0, ticked = 0;
const tick = () => {
    (game as any).tickLoop();
    ticked++;
    const s = seated();
    if (liveBot() && (!s || spawnProtected(s))) aiWrong++;
};
/** Every tank death that reaches the BotManager (the TankBody.onDeath hook). */
const deaths: { victim: TankBody; killer: LivingEntity }[] = [];
const onTankDeath = m.onTankDeath.bind(m);
m.onTankDeath = (victim: TankBody, killer: LivingEntity) => {
    deaths.push({ victim, killer });
    onTankDeath(victim, killer);
};
/** An input packet: these flags, the mouse on the client's tank (Client.ts keeps it on the screen anyway). */
const press = (c: Client, flags: number) => {
    const t = body(c);
    c.onMessage(new Writer().u8(1).vu(flags).vf(t ? t.positionData.values.x : 0).vf(t ? t.positionData.values.y : 0).write(true).buffer as ArrayBuffer, true);
};
/**
 * What a tank fired that is still out (bullets, traps, drones), and what that fired in turn (Factory minions'
 * bullets): everything whose shooter (`tank`, or the tank of the shooting part) is the tank or already counted.
 */
const firedBy = (t: TankBody, g: GameServer = game) => {
    const from = new Set<unknown>([t]);
    for (let grew = true; grew;) {
        grew = false;
        for (let id = 0; id <= g.entities.lastId; ++id) {
            const e = g.entities.inner[id];
            const by = (e as any)?.tank;
            if (!(e instanceof ObjectEntity) || e.hash === 0 || e.isChild || from.has(e) || !by) continue;
            if (from.has(by) || from.has(by.rootParent)) {
                from.add(e);
                grew = true;
            }
        }
    }
    return from.size - 1;
};

const A = connect("A");
game.clientsAwaitingSpawn.set(A, "Alice");
for (let i = 0; i < 30; ++i) tick();
check(m.room.challenger === A, "A should have the seat");
check(TankBody.isTank(body(A)) && body(A).isPhysical && A.camera!.cameraData.values.level === 45, "A plays a physical lv45 tank");
const a1 = body(A);
check(spawnProtected(a1) && !liveBot() && m.bots.length === 1, "A is spawn protected, no bot tank yet");

const B = connect("B");
game.clientsAwaitingSpawn.set(B, "Bob");
tick();
const sb = body(B);
check(m.spectators.watching(B) && m.isSpectator(sb), "B should be a spectator");
check(m.room.queue[0] === B, "B queues for the seat");

// A does nothing: its protection runs out by itself (TankBody: 374 ticks after the spawn), then the bot comes.
const spawnTick = A.camera!.cameraData.values.spawnTick;
let freeAt = -1, botAt = -1;
for (let i = 0; i < 420 && botAt < 0; ++i) {
    tick();
    if (freeAt < 0 && !spawnProtected(a1)) freeAt = game.tick;
    if (liveBot()) botAt = game.tick;
}
check(freeAt - spawnTick >= 373 && freeAt - spawnTick <= 375, `A's protection ran out ${freeAt - spawnTick} ticks after the spawn (374)`);
check(botAt === freeAt + 1, `the bot came ${botAt - freeAt} ticks after A's protection ended (1)`);
check(body(A) === a1 && isAlive(a1), "A still plays its first tank");
const bot1 = m.bots[0];
const serial = bot1.serial;
m.spectators.setFollow(B, "bot");

const obs = new Float32Array(OBS_DIM);
let ticks = 0, sawB = 0, botSawEnemy = 0, hpLost = 0, onScoreboard = 0, stayedOnBot = 0;
const hp0 = sb.healthData.values.health;
for (let i = 0; i < 400; ++i) {
    const bot = m.bots.find((b) => isAlive(b.tank))?.tank;
    const a = body(A);
    // Keep A out of the bot's sight (opposite corner), so any enemy the bot sees could only be B.
    if (bot && isAlive(a)) {
        a.positionData.x = bot.positionData.values.x > 0 ? -2900 : 2900;
        a.positionData.y = bot.positionData.values.y > 0 ? -2900 : 2900;
    }
    tick();
    ticks++;
    if (view(A).includes(sb)) sawB++;
    if (sb.healthData.values.health < hp0) hpLost++;
    if (bot && isAlive(bot)) {
        const v = encode(game, bot, newSelfState(bot.positionData.values.x, bot.positionData.values.y), obs, 0);
        if (v.enemy) botSawEnemy++;
        if (Math.hypot(sb.positionData.values.x - bot.positionData.values.x, sb.positionData.values.y - bot.positionData.values.y) < 50) stayedOnBot++;
    }
    if (game.arena.arenaData.values.scoreboardAmount > 1) onScoreboard++;
}
check(sawB === 0, `A's camera received the spectator in ${sawB} of ${ticks} ticks`);
check(botSawEnemy === 0, `the bot saw an enemy in ${botSawEnemy} ticks (A was far away; only B was near)`);
check(hpLost === 0, `the spectator lost health in ${hpLost} ticks`);
check(onScoreboard === 0, `the scoreboard listed more than A in ${onScoreboard} ticks`);
check(stayedOnBot > 300, `the spectator followed the bot only ${stayedOnBot} ticks`);
check(!sb.isPhysical && sb.styleData.values.opacity === 0, "the spectator body stays non-physical and transparent");

// Cheat keys, taking over an AI, built-in commands: real packets, checked after every tick (no repair yet).
const send = (c: Client, w: Writer) => c.onMessage(w.write(true).buffer as ArrayBuffer, true);
const keys = [InputFlags.godmode, InputFlags.switchtank, InputFlags.suicide, InputFlags.levelup, InputFlags.godmode | InputFlags.switchtank];
let bad = 0, checks = 0;
const a0 = body(A);
const verify = () => {
    checks++;
    const a = body(A);
    if (a !== a0 || !allowedInDuel(a.currentTank as number) || a.isInvulnerable || A.camera!.cameraData.values.level !== 45) bad++;
    if (body(B) !== sb || sb.hash === 0 || sb.currentTank !== DevTank.Spectator || sb.barrels.length || B.inputs.isPossessing) bad++;
};
/** Input packet whose flags varint is malformed; upstream Reader.vu would still decode `k` from it. */
const unterminated = (k: number) => new Writer().u8(1).u8(0x80 | k);
// A 6th byte is shifted by 35, which JavaScript takes as 3: k >> 3 there decodes as k (k a multiple of 8 below 1024).
const overlong = (k: number) => new Writer().u8(1).u8(0x80).u8(0x80).u8(0x80).u8(0x80).u8(0x80).u8(k >> 3).vf(0).vf(0);
for (const k of keys) {
    for (const order of [0, 1]) {
        for (const c of [A, B]) {
            // The first packet of a tick is handled as is; a further one only adds its flags to cachedFlags.
            send(c, new Writer().u8(1).vu(order ? 0 : k).vf(0).vf(0));
            send(c, new Writer().u8(1).vu(order ? k : 0).vf(0).vf(0));
        }
        tick();
        verify();
    }
    for (const c of [A, B]) {
        if (k & 0x7f) {
            send(c, unterminated(k & 0x7f));
            tick();
            verify();
        }
        if (k % 8 === 0 && k < 1024) {
            send(c, overlong(k));
            tick();
            verify();
        }
    }
    send(B, new Writer().u8(9));
    send(A, new Writer().u8(6).stringNT("game_set_tank").u8(1).stringNT("Arena Closer"));
    send(B, new Writer().u8(6).stringNT("game_set_tank").u8(1).stringNT("Basic"));
    send(B, new Writer().u8(6).stringNT("game_claim").u8(0));
    tick();
    verify();
}
check(bad === 0 && checks > 20, `forbidden input or commands took effect in ${bad} of ${checks} checks`);
check(m.room.challenger === A && m.spectators.watching(B), "roles unchanged by the cheat attempts");

// Backstop: a forbidden tank that got there some other way is undone before the next tick.
body(A).setTank(DevTank.Developer);
body(A).setInvulnerability(true);
tick();
check((body(A).currentTank as number) >= 0 && !body(A).isInvulnerable, "dev tank / invulnerability should be undone");

// A spectator cannot be made while the client controls an AI (it shares the client's inputs).
A.inputs.isPossessing = true;
check(!m.spectators.watch(A, { x: 0, y: 0 }) && body(A) === a0 && !m.spectators.watching(A), "no spectating while possessing an AI");
A.inputs.isPossessing = false;

// Rounds. Each is decided by one real body collision between A and the bot, moved together to the spot
// farthest from everything else (drones, bullets, traps, shapes), so nothing else takes part in that tick.
const counts = () => ({ pk: m.playerKills, pd: m.playerDeaths, bk: bot1.kills, bd: bot1.deaths, n: deaths.length });
/** Player kills, player deaths, bot kills, bot deaths, death records since `c0`. */
const since = (c0: ReturnType<typeof counts>) => {
    const c = counts();
    return [c.pk - c0.pk, c.pd - c0.pd, c.bk - c0.bk, c.bd - c0.bd, c.n - c0.n].join(",");
};
/** Damage `from` deals `to` in one body collision before the cap (LivingEntity.handleCollision). */
const dmg = (from: TankBody, to: TankBody) => {
    const f = from as any, t = to as any;
    return f.damagePerTick * Math.max(f.minDamageMultiplier, t.minDamageMultiplier) * Math.min(f.maxDamageMultiplier, t.maxDamageMultiplier) * to.damageReduction;
};
function clash(a: TankBody, bot: TankBody, hpA: number, hpBot: number, what: string) {
    let best = { x: 0, y: 0 }, clear = -1;
    for (let gx = -2; gx <= 2; ++gx) for (let gy = -2; gy <= 2; ++gy) {
        const x = gx * 1100, y = gy * 1100;
        let d = Infinity;
        for (let id = 0; id <= game.entities.lastId; ++id) {
            const e = game.entities.inner[id];
            if (!(e instanceof ObjectEntity) || e.hash === 0 || !e.isPhysical || e.isChild || e === a || e === bot) continue;
            d = Math.min(d, Math.hypot(e.positionData.values.x - x, e.positionData.values.y - y));
        }
        if (d > clear) {
            clear = d;
            best = { x, y };
        }
    }
    check(clear > 500, `${what}: no clear spot for the round (${Math.round(clear)})`);
    bot.positionData.x = best.x;
    bot.positionData.y = best.y;
    a.positionData.x = best.x + 40;
    a.positionData.y = best.y;
    a.setVelocity(0, 0);
    bot.setVelocity(0, 0);
    a.healthData.health = hpA;
    bot.healthData.health = hpBot;
}
const mustBot = (what: string) => {
    const t = liveBot();
    if (!t) {
        console.log(`FAILED:\n${[...errors, `${what}: no bot`].join("\n")}`);
        process.exit(1);
    }
    return t;
};
const respawn = (c: Client, name: string, old: TankBody) => {
    game.clientsAwaitingSpawn.set(c, name);
    for (let i = 0; i < 5 && body(c) === old; ++i) tick();
    return body(c);
};

// A wins: the bot dies; after that same tick A (alive, same tank) is at its full health and the bot's drones
// are gone; the bot is back after the respawn delay (75 ticks) with its next life.
press(A, 0);
let a = body(A);
let bt = mustBot("win");
const winDrones = firedBy(bt);
const life1 = bot1.life;
const score0 = A.camera!.cameraData.values.score;
let c0 = counts();
clash(a, bt, a.healthData.values.maxHealth * 0.4, dmg(a, bt) * 0.1, "win");
tick();
check(deaths.length === c0.n + 1 && deaths[c0.n].victim === bt && deaths[c0.n].killer === a, "win: one death, the bot's, by A");
check(since(c0) === "1,0,0,1,1", `win: kills/deaths ${since(c0)} (1,0,0,1,1)`);
check(body(A) === a && isAlive(a) && a.healthData.values.health === a.healthData.values.maxHealth,
    `win: A at full health right after the tick (${a.healthData.values.health} of ${a.healthData.values.maxHealth})`);
check(!isAlive(bt) && winDrones > 0 && firedBy(bt) === 0, `win: the bot's ${winDrones} drones should be gone (${firedBy(bt)} left)`);
check(A.camera!.cameraData.values.score > score0, "win: A scored the kill");
let wait = 0;
while (!liveBot() && wait < 200) {
    tick();
    wait++;
}
check(wait >= 73 && wait <= 78 && body(A) === a && isAlive(a), `win: the bot came back after ${wait} ticks (75), A still alive`);
check(m.bots.length === 1 && m.bots[0] === bot1 && bot1.serial === serial && bot1.life === life1 + 1, `win: same bot, next life (${bot1.serial} ${bot1.life})`);

// A loses: after that same tick the bot, its camera and its drones are gone without a death. A respawns
// protected: no bot while A waits; A fires, the protection ends, the bot comes on the next tick.
a = body(A);
bt = mustBot("loss");
const lossLife = bot1.life;
const lossCam = bt.cameraEntity;
const lossDrones = firedBy(bt);
c0 = counts();
clash(a, bt, dmg(bt, a) * 0.1, bt.healthData.values.maxHealth, "loss");
tick();
check(deaths.length === c0.n + 1 && deaths[c0.n].victim === a && deaths[c0.n].killer === bt, "loss: one death, A's, by the bot");
check(since(c0) === "0,1,1,0,1", `loss: kills/deaths ${since(c0)} (0,1,1,0,1)`);
check(!isAlive(a) && bt.hash === 0 && lossCam.hash === 0 && bot1.tank === null && !liveBot(), "loss: the bot should be gone after the tick A died");
check(lossDrones > 0 && firedBy(bt) === 0, `loss: the bot's ${lossDrones} drones should be gone (${firedBy(bt)} left)`);
check(A.camera!.cameraData.values.killedBy === bt.nameData.values.name, `loss: A's death screen names ${A.camera!.cameraData.values.killedBy}`);
for (let i = 0; i < 20; ++i) tick();
check(!liveBot() && since(c0) === "0,1,1,0,1", "loss: no bot and nothing scored while A is dead");
const a2 = respawn(A, "Alice", a);
check(m.room.challenger === A && isAlive(a2) && a2 !== a && spawnProtected(a2) && A.camera!.cameraData.values.level === 45, "loss: A respawns seated, lv45, protected");
for (let i = 0; i < 100; ++i) tick();
check(spawnProtected(a2) && !liveBot(), "loss: no bot while A stays protected");
press(A, InputFlags.leftclick);
tick();
check(!spawnProtected(a2) && !liveBot(), "loss: firing ends A's protection, the bot comes on the next tick");
tick();
press(A, 0);
check(!!liveBot() && bot1.life === lossLife + 1 && bot1.serial === serial, `loss: the bot is back with its next life (${bot1.life})`);

// Both die in one collision: no heal, nobody resurrected, the bot's drones gone. A holds a key while dead and
// respawning, so its protection ends on its first tick and the bot comes right after.
a = body(A);
bt = mustBot("mutual");
const mutualLife = bot1.life;
c0 = counts();
clash(a, bt, dmg(bt, a) * 0.01, dmg(a, bt) * 0.01, "mutual");
tick();
const mutual = deaths.slice(c0.n);
check(mutual.length === 2 && mutual.some((d) => d.victim === a && d.killer === bt) && mutual.some((d) => d.victim === bt && d.killer === a), "mutual: one death each");
check(since(c0) === "1,1,1,1,2", `mutual: kills/deaths ${since(c0)} (1,1,1,1,2)`);
check(a.healthData.values.health === 0 && body(A) === a && !isAlive(a), "mutual: A stays dead, no heal");
const mutualCam = bt.cameraEntity;
check(bt.hash === 0 && mutualCam.hash === 0 && firedBy(bt) === 0 && bot1.tank === null && !liveBot(),
    `mutual: the bot's corpse (hash ${bt.hash}), camera and shots should be gone after that same tick`);
press(A, InputFlags.up);
for (let i = 0; i < 10; ++i) tick();
check(!liveBot() && !isAlive(a), "mutual: no bot while A is dead (and holds a key)");
check(since(c0) === "1,1,1,1,2", `mutual: no further deaths or kills (${since(c0)})`);
const spawnedAt = game.tick;
const a3 = respawn(A, "Alice", a);
const a3Spawn = game.tick;
let a3Free = -1, a3Bot = -1;
for (let i = 0; i < 10 && a3Bot < 0; ++i) {
    if (a3Free < 0 && !spawnProtected(a3)) a3Free = game.tick;
    tick();
    if (a3Free < 0 && !spawnProtected(a3)) a3Free = game.tick;
    if (liveBot()) a3Bot = game.tick;
}
press(A, 0);
check(isAlive(a3) && a3 !== a && a3Spawn - spawnedAt <= 2, "mutual: A respawned");
check(a3Free >= 0 && a3Free - a3Spawn <= 1 && a3Bot === a3Free + 1, `early input: protection ended ${a3Free - a3Spawn} ticks after the spawn, the bot ${a3Bot - a3Free} after that`);
check(bot1.life === mutualLife + 1 && m.bots.length === 1, "mutual: same bot, next life");

// A lays traps, then leaves: on the next tick A's tank and everything it fired are gone, and so are the bot
// and its drones (no death, nothing scored). B gets the seat; the bot waits for B to move.
const oldA = body(A);
oldA.setTank(Tank.Trapper);
for (let i = 0; i < 60; ++i) {
    const bot = liveBot();
    // Out of the bot's reach until it leaves.
    if (bot) {
        oldA.positionData.x = bot.positionData.values.x > 0 ? -2900 : 2900;
        oldA.positionData.y = bot.positionData.values.y > 0 ? -2900 : 2900;
    }
    send(A, new Writer().u8(1).vu(InputFlags.leftclick).vf(oldA.positionData.values.x + 300).vf(oldA.positionData.values.y));
    tick();
}
const traps = firedBy(oldA);
const botTank = mustBot("leave");
const leaveLife = bot1.life;
const leaveCam = botTank.cameraEntity;
const botDrones = firedBy(botTank);
check(traps > 0, `A should have traps out before leaving (${traps})`);
check(isAlive(oldA) && botDrones > 0, `A alive and the bot's drones out before A leaves (${botDrones})`);
press(B, 0);
c0 = counts();
A.onClose(1000, new ArrayBuffer(0)); // as when the socket closes
check(oldA.hash === 0 && firedBy(oldA) === 0 && botTank.hash === 0 && leaveCam.hash === 0 && firedBy(botTank) === 0 && !liveBot(),
    "A's tank and traps, the bot and its drones should be gone on the disconnect itself");
tick();
check(oldA.hash === 0 && !liveTanks(game).includes(oldA), "A's tank should be gone on the first tick after A left");
check(firedBy(oldA) === 0, `${firedBy(oldA)} of A's ${traps} traps left after A left`);
check(botTank.hash === 0 && leaveCam.hash === 0 && firedBy(botTank) === 0 && !liveBot(), `the bot and its ${botDrones} drones should be gone on the first tick after A left`);
check(since(c0) === "0,0,0,0,0", `leaving: kills/deaths ${since(c0)} (none)`);
for (let i = 0; i < 5; ++i) tick();
const nb = body(B);
check(m.room.challenger === B, "B should get the seat when A leaves");
check(TankBody.isTank(nb) && nb !== sb && nb.isPhysical && !m.isSpectator(nb) && B.camera!.cameraData.values.level === 45, "B plays a physical lv45 tank");
check(!m.spectators.watching(B), "B is no longer a spectator");
check(spawnProtected(nb) && !liveBot(), "B is protected, no bot yet");
// Client.tick turns the keys into movement before it reads the tick's packet: moving counts a tick later than firing.
press(B, InputFlags.up);
let bFree = 0;
while (spawnProtected(nb) && bFree < 5) {
    check(!liveBot(), "B moved: no bot while B is still protected");
    tick();
    bFree++;
}
const bBot = !liveBot();
tick();
press(B, 0);
check(bFree === 2 && bBot, `B moved: protection over after ${bFree} ticks (2), no bot yet`);
check(!!liveBot() && bot1.life === leaveLife + 1, "the bot is out against B on the next tick with its next life");

// Negative control: the same check does see a physical tank next to the bot.
const bot = liveBot();
if (bot) {
    nb.positionData.x = bot.positionData.values.x + 300;
    nb.positionData.y = bot.positionData.values.y;
    tick();
    const v = encode(game, bot, newSelfState(bot.positionData.values.x, bot.positionData.values.y), obs, 0);
    check(v.enemy === nb, "negative control: the bot should see B's physical tank next to it");
    check(view(B).includes(bot), "negative control: B's camera should receive the bot next to it");
}

// C spectates and queues; B gives the seat up (bot_watch): the bot and its drones go at once, C gets the seat.
const C = connect("C");
game.clientsAwaitingSpawn.set(C, "Carol");
tick();
check(m.spectators.watching(C) && m.room.queue[0] === C, "C spectates and queues");
for (let i = 0; i < 40; ++i) {
    const bot = liveBot();
    if (bot) {
        nb.positionData.x = bot.positionData.values.x > 0 ? -2900 : 2900;
        nb.positionData.y = bot.positionData.values.y > 0 ? -2900 : 2900;
    }
    tick();
}
const watchTank = mustBot("bot_watch");
const watchLife = bot1.life;
const watchCam = watchTank.cameraEntity;
const watchDrones = firedBy(watchTank);
check(isAlive(nb) && watchDrones > 0, `B alive and the bot's drones out before bot_watch (${watchDrones})`);
c0 = counts();
const said = m.room.watch(B);
check(watchTank.hash === 0 && watchCam.hash === 0 && firedBy(watchTank) === 0 && !liveBot(), `bot_watch: the bot and its drones should be gone at once (${said})`);
check(nb.hash === 0 && m.spectators.watching(B), "bot_watch: B's tank is gone, B spectates");
for (let i = 0; i < 5; ++i) tick();
const nc = body(C);
check(m.room.challenger === C && isAlive(nc) && !m.isSpectator(nc) && spawnProtected(nc) && !liveBot(), "C has the seat, protected, no bot yet");
press(C, InputFlags.leftclick);
tick();
tick();
press(C, 0);
check(!!liveBot() && bot1.life === watchLife + 1, "C fired: the bot is out against C");
check(since(c0) === "0,0,0,0,0", `bot_watch: kills/deaths ${since(c0)} (none)`);
check(aiWrong === 0, `a living bot without a seated, unprotected player after ${aiWrong} of ${ticked} ticks`);

// Everyone leaves, the seated player last. The game does not tick without clients, so everything is settled
// on the disconnect itself: C's tank, the bot and its drones gone, the room free, the recording ended with
// the bot's life.
for (let i = 0; i < 40; ++i) {
    const bot = liveBot();
    if (bot) {
        nc.positionData.x = bot.positionData.values.x > 0 ? -2900 : 2900;
        nc.positionData.y = bot.positionData.values.y > 0 ? -2900 : 2900;
    }
    tick();
}
const lastTank = mustBot("last client");
const lastLife = bot1.life;
const lastCam = lastTank.cameraEntity;
const lastDrones = firedBy(lastTank);
check(isAlive(nc) && lastDrones > 0, `C alive and the bot's drones out before everyone leaves (${lastDrones})`);
c0 = counts();
B.onClose(1000, new ArrayBuffer(0));
check(m.room.challenger === C && liveBot() === lastTank, "a spectator leaving changes nothing");
const lastTick = game.tick;
C.onClose(1000, new ArrayBuffer(0));
check(game.clients.size === 0 && game.tick === lastTick, "no clients left, no tick since");
check(nc.hash === 0 && firedBy(nc) === 0 && lastTank.hash === 0 && lastCam.hash === 0 && firedBy(lastTank) === 0 && !liveBot() && bot1.tank === null,
    `last disconnect: C's tank, the bot and its ${lastDrones} drones should be gone without a tick`);
check(!m.room.challenger && !m.room.busy && game.name === "1v1 #9", `last disconnect: room "${game.name}" should be free`);
check(since(c0) === "0,0,0,0,0", `last disconnect: kills/deaths ${since(c0)} (none)`);
check(deaths.length === 4, `${deaths.length} death records in the test (4 real deaths)`);

// retire/recall on a Factory: its minions and the minions' bullets go, another tank's bullets stay (own game).
const g2 = new GameServer(duelArenaClass("duel8"), "1v1 #8");
clearInterval((g2 as any)._tickInterval);
const stats = [7, 7, 7, 7, 7, 7, 7, 7];
const factory = spawnTank(g2, Tank.Factory, stats, "F");
const target = spawnTank(g2, Tank.Basic, stats, "T");
const other = spawnTank(g2, Tank.Triplet, stats, "U");
const place = (t: TankBody, x: number, y: number, mx: number, my: number, fire: boolean) => {
    t.positionData.values.x = x;
    t.positionData.values.y = y;
    t.inputs.mouse.set({ x: mx, y: my });
    t.inputs.flags = fire ? InputFlags.leftclick : 0;
};
place(factory, 0, 0, 600, 0, true);
place(target, 600, 0, 0, 0, false);
place(other, -2000, 2000, -2000, -3000, true);
target.setInvulnerability(true);
const minionStuff = () => {
    let minions = 0, shots = 0;
    for (let id = 0; id <= g2.entities.lastId; ++id) {
        const e = g2.entities.inner[id] as any;
        if (!e || e.hash === 0) continue;
        const by = e.tank;
        if (e instanceof Minion && by === factory) minions++;
        else if (by instanceof Minion && (by as any).tank === factory) shots++;
    }
    return { minions, shots };
};
const otherShots = () => {
    const out: ObjectEntity[] = [];
    for (let id = 0; id <= g2.entities.lastId; ++id) {
        const e = g2.entities.inner[id] as any;
        if (e instanceof ObjectEntity && e.hash !== 0 && !e.isChild && e !== other && (e as any).tank === other) out.push(e);
    }
    return out;
};
const grow = () => {
    for (let i = 0; i < 400 && (minionStuff().shots < 3 || otherShots().length < 3); ++i) (g2 as any).tickLoop();
};
grow();
let before = minionStuff(), kept = otherShots();
recall(g2, factory);
let after = minionStuff();
check(before.minions > 0 && before.shots > 0 && kept.length > 0, `factory: ${before.minions} minions, ${before.shots} minion bullets, ${kept.length} other bullets out`);
check(after.minions === 0 && after.shots === 0 && firedBy(factory, g2) === 0 && factory.hash !== 0,
    `recall: ${after.minions} minions and ${after.shots} minion bullets left, the factory stays`);
check(kept.every((e) => e.hash !== 0) && isAlive(target) && isAlive(other), "recall: the other tank's bullets and the tanks stay");
grow();
before = minionStuff();
kept = otherShots();
// A corpse may have finished its animation by the time its human leaves. The room still owns the
// projectiles. Exercise the disconnect path itself without giving the engine another tick to clean up.
const fc = new Client({ send() {}, close() {}, getUserData: () => ({ ipAddress: "factory" }) } as any, g2);
fc.acceptClient();
const fRoom = new DuelRoom(new BotManager(g2, m.store, 0, 0), "1v1 #8");
fRoom.onSpawn(fc, factory);
const stray = g2.entities.inner.find((e: any) => e instanceof ObjectEntity && !e.isChild && (e as any).tank instanceof Minion && (e as any).tank.tank === factory);
factory.destroy(false);
check(factory.hash === 0 && !!stray?.hash, "a minion bullet outlives the factory body");
fc.onClose(1000, new ArrayBuffer(0));
fRoom.onLeave(fc);
check(stray?.hash === 0, "disconnect after corpse deletion recalls the stray minion bullet");
after = minionStuff();
check(before.minions > 0 && before.shots > 0 && kept.length > 0, `factory again: ${before.minions} minions, ${before.shots} minion bullets, ${kept.length} other bullets`);
check(after.minions === 0 && after.shots === 0 && firedBy(factory, g2) === 0 && factory.hash === 0, "retire: the factory, its minions and their bullets gone");
check(kept.every((e) => e.hash !== 0) && isAlive(target) && isAlive(other), "retire: the other tank's bullets and the tanks stay");
const factoryCounts = `${before.minions}+${before.shots}`;

// The recording: players only; one bot whose lives count on; forced removals end lives without a death; the
// room's session was ended and written by the last disconnect (a later flush adds nothing).
const sessionFile = () => {
    const day = fs.readdirSync(recDir).filter((d) => /^\d{4}-/.test(d))[0];
    const f = day && fs.readdirSync(path.join(recDir, day)).find((n) => n.endsWith(".jsonl.gz"));
    return f ? path.join(recDir, day, f) : "";
};
const closed = sessionFile();
const written = closed ? fs.statSync(closed).size : -1;
m.recorder.flush(true);
const file = sessionFile();
check(!!closed && fs.statSync(file).size === written, `the last disconnect should have written the whole session (${written} bytes before a flush)`);
const lines = zlib.gunzipSync(fs.readFileSync(file)).toString().trim().split("\n").map((l) => JSON.parse(l));
const H = Object.fromEntries((lines[0].human_cols as string[]).map((c, i) => [c, i]));
const tanks = new Set<number>();
let entries = 0;
for (const l of lines.slice(1)) if (Array.isArray(l)) for (const h of l[l.length - 1]) {
    entries++;
    tanks.add(h[H.tank]);
}
check(entries > 0 && !tanks.has(DevTank.Spectator), `recorded player tanks ${[...tanks]} (no spectator ${DevTank.Spectator})`);
check(lines[0].arena === `${DUEL_ARENA}x${DUEL_ARENA}`, `header arena ${lines[0].arena}`);
const events = lines.slice(1).filter((l) => !Array.isArray(l));
const lives = events.filter((e) => e.ev === "bot_spawn").map((e) => `${e.bot}:${e.life}`).join(" ");
const allLives = Array.from({ length: bot1.life }, (_, i) => `${serial}:${i + 1}`).join(" ");
check(lives === allLives, `recorded bot lives ${lives} (${allLives})`);
const gone = events.filter((e) => e.ev === "bot_gone").map((e) => `${e.bot}:${e.life}:${e.reason}`).join(" ");
const wantGone = `${serial}:${lossLife}:player_dead ${serial}:${leaveLife}:seat_free ${serial}:${watchLife}:seat_free ${serial}:${lastLife}:seat_free`;
check(gone === wantGone, `recorded forced removals ${gone} (${wantGone})`);
const died = events.filter((e) => e.ev === "death").map((e) => e.victim.kind).sort().join(" ");
check(died === "bot bot human human", `recorded deaths ${died} (bot bot human human)`);
const last = lines[lines.length - 1];
check(last.ev === "bot_gone" && last.life === lastLife, `the session should end with the bot's last life (${JSON.stringify(last).slice(0, 80)})`);

if (errors.length) {
    console.log(`FAILED:\n${errors.join("\n")}`);
    process.exit(1);
}
console.log(`ok: ${ticks} ticks with a spectator on the bot: never sent to the player, never seen by the bot, never hit; ` +
    `bot only after spawn protection (timeout ${freeAt - spawnTick} ticks, input), win (heal, respawn after ${wait} ticks), loss, mutual, ` +
    `leave, bot_watch and last-client handoffs; factory retire ${factoryCounts} minions+bullets; ${ticked} ticks without a bot against nobody or a protected player; ` +
    `bot lives ${bot1.life}, ${deaths.length} deaths; ${entries} recorded player entries, none a spectator`);
process.exit(0);
