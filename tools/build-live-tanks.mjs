// Pack this release onto the production bundle (which has v5 inference wiring
// absent from the workspace bot sources). Refuse to patch any other baseline.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import makeLiveTankTable from "../bot/game/tank-pack.cjs";
import installTankMechanics from "../bot/game/tank-mechanics.cjs";

const BASE = "07c294441e1815d6b9cfbe39b9c63d1f2af35e125bc98e896588e1af63277381";
const LIVE_PACK = "5a86713aab4175a5817c987408f0ce8b6a8fbfaa9ccb3edcf601291d3f45fcf8";
const POISON_PACK = "75afa50b1e5000fe7283c96128b24e3c6f7427520f17feaa4fe7c4ab85822bb2";
const SANDBOX_PACK = "f81df591ea5b736724815ebd55753f3f836ec8011c7a17321fac756a7edec032";
const V5_PACK = "58c7c5db701587a9f1abb825c8031ef53ae27bcddcb759e6f49eda1019cf503c";
const R4_PACK = "39b7d28b7d9cd0c0c2903c754e89916dfda99ae9d07c2e9d240699d4767fa8d3";
const [input, output, variant] = process.argv.slice(2);
if (!input || !output || (variant !== undefined && !["--poison-only", "--chat", "--chat-only"].includes(variant))) {
    throw new Error("usage: node tools/build-live-tanks.mjs BASE_SERVER_JS OUTPUT_SERVER_JS [--poison-only|--chat|--chat-only]");
}

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const buffer = readFileSync(input);
const baseline = sha(buffer);
const known = variant === "--chat-only" ? [V5_PACK, R4_PACK]
    : variant === "--poison-only" ? [LIVE_PACK, POISON_PACK, SANDBOX_PACK] : [BASE];
if (!known.includes(baseline)) throw new Error(`Expected one of these server baselines: ${known.join(", ")}`);
let source = buffer.toString("utf8");

function replace(needle, replacement, count = 1) {
    if (source.split(needle).length - 1 !== count) throw new Error(`Unexpected integration site: ${needle}`);
    source = source.replaceAll(needle, () => replacement);
}

const mechanics = `var liveTankMechanics = (${installTankMechanics.toString()})({
  Addon, AddonById, AI, AutoTurret, AutoTurretMiniDefinition, Barrel, Bullet, ClientCamera,
  ColorsHexCode, Drone, Entity, Inputs, LivingEntity, ObjectEntity, TankBody, Trap
});`;

function patchDamageIndicator() {
    // Keep HP loss, regen timing, kills and credit on the engine's original path.
    replace("  receiveDamage(source, amount) {", "  receiveDamage(source, amount, showIndicator = true) {", 2);
    replace("    super.receiveDamage(source, amount);", "    super.receiveDamage(source, amount, showIndicator);");
    replace("    if (this.lastDamageAnimationTick !== this.game.tick && !(this.styleData.values.flags & 128 /* hasNoDmgIndicator */)) {",
        "    if (showIndicator && this.lastDamageAnimationTick !== this.game.tick && !(this.styleData.values.flags & 128 /* hasNoDmgIndicator */)) {");
}

function writeBundle() {
    writeFileSync(output, source, { flag: "wx" });
    console.log(`${sha(source)}  ${output}`);
}

async function appendRoomChat() {
    // Use the existing engine classes. Leave the bundle, including AI wiring and
    // the live tank catalog, byte-for-byte unchanged before this extension.
    const { outputFiles: [chat] } = await build({
        stdin: { resolveDir: fileURLToPath(new URL("..", import.meta.url)), contents: `
            import { installRoomChat } from "./bot/src/room-chat";
            installRoomChat(Client, TankBody);
        ` },
        bundle: true, write: false, platform: "node", format: "iife", target: "node22",
    });
    source += `\n${chat.text}`;
}

if (variant === "--chat-only") {
    await appendRoomChat();
    writeBundle();
    process.exit(0);
}

if (variant === "--poison-only") {
    // The installed packs already wire in the same mechanics. Leave the rest of the
    // matched baseline alone, including any room and catalog restrictions in force.
    const start = source.indexOf("var liveTankMechanics = (function installTankMechanics(");
    const end = source.indexOf("\n});\n", start);
    if (start < 0 || end < 0) throw new Error("Missing live tank mechanics");
    replace(source.slice(start, end + "\n});".length), mechanics);
    if (baseline === LIVE_PACK) patchDamageIndicator();
    writeBundle();
    process.exit(0);
}

// Keep one catalog for /api/tanks and the wire tank count, but assign tanks
// from the room-specific tables. In particular, DuelArena inherits SandboxArena.
replace("var TankDefinitions = TankDefinitions_default;",
    `var { catalog: TankDefinitions, standard: StandardTankDefinitions, sandbox: SandboxTankDefinitions } = (${makeLiveTankTable.toString()})(TankDefinitions_default);
function tankDefinitionsForMode(gamemode) {
  return gamemode === "sandbox" ? SandboxTankDefinitions : StandardTankDefinitions;
}`);
replace("var getTankById = function(id) {\n  return (id < 0 ? DevTankDefinitions_default[~id] : TankDefinitions[id]) || null;",
    `var getTankById = function(id, gamemode) {
  const table = gamemode === undefined ? TankDefinitions : tankDefinitionsForMode(gamemode);
  return (id < 0 ? DevTankDefinitions_default[~id] : table[id]) || null;`);
replace("  setTank(id) {\n    for", `  setTank(id) {
    const tank = getTankById(id, this.game.gamemode);
    if (!tank && TankDefinitions[id]?.sandboxOnly) return;
    for`);
replace("    const tank = getTankById(id);\n    const camera = this.cameraEntity;", "    const camera = this.cameraEntity;");
replace("        const definition = getTankById(player.currentTank);\n        const tankId2 = r.vi() ^ TANK_XOR;\n        const tankDefinition = getTankById(tankId2);",
    `        const definition = player.definition;
        const tankId2 = r.vi() ^ TANK_XOR;
        const tankDefinition = getTankById(tankId2, this.game.gamemode);`);
replace("              tank = (tank + TankDefinitions_default2.length - 1) % TankDefinitions_default2.length;\n              while (!TankDefinitions_default2[tank] || TankDefinitions_default2[tank]?.flags.devOnly && this.accessLevel < 3 /* FullAccess */) {\n                tank = (tank + TankDefinitions_default2.length - 1) % TankDefinitions_default2.length;",
    `              const table = tankDefinitionsForMode(this.game.gamemode);
              tank = (tank + table.length - 1) % table.length;
              while (!table[tank] || table[tank].flags.devOnly && this.accessLevel < 3 /* FullAccess */) {
                tank = (tank + table.length - 1) % table.length;`);
replace("var getTankByName = function(tankName2) {\n  return TankDefinitions.find(",
    "var getTankByName = function(tankName2, gamemode) {\n  return tankDefinitionsForMode(gamemode).find(");
replace("    const tankDef = getTankByName(tankNameArg);", "    const tankDef = getTankByName(tankNameArg, client.game.gamemode);");
replace("  for (const t of TankDefinitions_default2) if (t) byId2.set(t.id, t.upgrades);",
    "  for (const t of StandardTankDefinitions) if (t) byId2.set(t.id, t.upgrades);");

const encodedTank = "var TANK_XOR = magicNum % TankCount;";
replace(encodedTank, `${encodedTank}\n${mechanics}`);
patchDamageIndicator();

const shoot = '    switch (this.definition.bullet.type) {\n      case "skimmer":';
replace(shoot, `    switch (this.definition.bullet.type) {
      case "rocketdrone":
      case "contaminator":
        projectile = new liveTankMechanics.ArmedDrone(this, this.tank, tankDefinition, angle);
        break;
      case "split":
        projectile = new liveTankMechanics.SplittingCell(this, this.tank, tankDefinition, angle);
        break;
      case "rpg":
        projectile = new liveTankMechanics.TrapRocket(this, this.tank, tankDefinition, angle);
        break;
      case "poison":
      case "frozen":
        projectile = new liveTankMechanics.StatusRound(this, this.tank, tankDefinition, angle);
        break;
      case "skimmer":`);
replace('this.barrelEntity.definition.bullet.type === "minion";', `this.barrelEntity.definition.bullet.type === "minion" ||
      this.barrelEntity.definition.bullet.type === "rocketdrone" || this.barrelEntity.definition.bullet.type === "contaminator";`);
replace("        LivingEntity.handleCollision(entityA, entityB);",
    `        if (entityA.tankPackHit || entityB.tankPackHit) liveTankMechanics.statusCollision(entityA, entityB);
        else LivingEntity.handleCollision(entityA, entityB);`);

const colorExpr = "entity.styleData.values.color === 2 /* Tank */ && !(entity.relationsData && entity.relationsData.values.team === (camera.cameraData.values.player && camera.cameraData.values.player.relationsData && camera.cameraData.values.player.relationsData.values.team)) ? 15 /* EnemyTank */ : entity.styleData.values.color";
replace(colorExpr, "liveTankMechanics.packetColor(camera, entity)", 2);

// Resolve human commands from the live table. bot_vs, AI class selection and
// policy layout still use the original roster/Fleet; new tanks have no autopilot.
replace("  for (const [name, id] of Object.entries(TANK_ID)) if (normName(name) === q && id >= 0) return { id, name };",
    "  for (const entry of TankDefinitions) if (entry && !entry.flags.devOnly && normName(entry.name) === q) return entry;");
replace("  const tank = tankByName(tankArg ?? \"\");\n  if (!tank) return `Unknown tank '${tankArg ?? \"\"}'`;",
    "  const tank = tankByName(tankArg ?? \"\");\n  if (!tank) return `Unknown tank '${tankArg ?? \"\"}'`;\n" +
    '  if (tank.sandboxOnly && m.game.gamemode !== "sandbox") return "This tank is only available in Sandbox";');
replace("function parseBuild(digits, tank) {\n  if (!/^\\d{8}$/.test(digits)) return null;\n  const limits = statLimits(tank);",
    "function parseBuild(digits, tank) {\n  if (!/^\\d{8}$/.test(digits)) return null;\n  const limits = getTankById(tank).stats.map((s) => s.max);");
replace("    const limits = statLimits(tank.id);", `    const limits = tank.stats.map((s) => s.max);
    if (!buildArg) for (let i = 0; i < build2.length; ++i) build2[i] = Math.min(build2[i], limits[i]);`);

if (variant === "--chat") await appendRoomChat();
writeBundle();
