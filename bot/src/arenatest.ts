// Headless check of the in-server bot inside a real Sandbox game (no websockets): the bot fights
// respawning scripted opponents and the kill/death counts come from the same hooks the server uses.
//   node bot/out/arenatest.js POLICY.dpol [opponent tank] [lo|hi] [game minutes] [temperature]
import GameServer from "../../diepcustom/src/Game";
import SandboxArena from "../../diepcustom/src/Gamemodes/Sandbox";
import { installSeededRandom, patchHashGrid, routeConsoleToStderr } from "../../env/src/engine";
import { BotManager, findRoster, installDeathHook, PolicyStore } from "./bot";

routeConsoleToStderr();
patchHashGrid();
installSeededRandom(parseInt(process.env.SEED || "3", 10));

const [policyPath, oppArg = "pentashot", level = "hi", minutesArg = "5", tempArg = "0"] = process.argv.slice(2);
const store = new PolicyStore(policyPath);
const spec = findRoster(oppArg, level);
if (!spec) throw new Error(`no roster opponent ${oppArg}`);

const game = new GameServer(SandboxArena as any, "sandbox");
clearInterval((game as any)._tickInterval);
const manager = new BotManager(game, store, 1, parseFloat(tempArg));
installDeathHook((g) => (g === game ? manager : undefined));
manager.spawnBot(); // auto-spawn waits for a connected client, and this test has none

const ticks = Math.round(parseFloat(minutesArg) * 60 * 25);
let nextSpawn = 30;
let spawned = 0;
const t0 = process.hrtime.bigint();
for (let i = 0; i < ticks; ++i) {
    if (manager.scripted.every((s) => !s.alive)) {
        if (nextSpawn < 0) nextSpawn = game.tick + 75;
        if (game.tick >= nextSpawn) {
            manager.removeScripted();
            const skill = level === "lo" ? Math.random() * 0.5 : 0.5 + Math.random() * 0.5;
            if (manager.spawnScripted(spec, skill)) spawned++;
            nextSpawn = -1;
        }
    }
    (game as any).tickLoop();
}
const sec = Number(process.hrtime.bigint() - t0) / 1e9;
const bot = manager.bots[0];
process.stdout.write(JSON.stringify({
    opponent: spec.name,
    policy: store.label,
    temperature: manager.temperature,
    gameMinutes: +(ticks / 1500).toFixed(1),
    opponentsSpawned: spawned,
    botKills: bot?.kills ?? 0,
    botDeaths: bot?.deaths ?? 0,
    ticksPerSec: Math.round(ticks / sec),
}) + "\n");
