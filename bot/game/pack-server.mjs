import makeLiveTankTable from "./tank-pack.cjs";
import sandboxTanks from "./SandboxTankDefinitions.json" with { type: "json" };
import installTankMechanics from "./tank-mechanics.cjs";
import installSmasherSkills from "./smasher-skills.cjs";
import sandboxAdmin from "./sandbox-admin.cjs";
import fourArena from "./four-arena.cjs";

export const mechanics = `var liveTankMechanics = (${installTankMechanics.toString()})({
  Addon, AddonById, AI, AutoTurret, AutoTurretMiniDefinition, Barrel, Bullet, ClientCamera,
  ColorsHexCode, Drone, Entity, Flame, Inputs, LivingEntity, ObjectEntity, TankBody, Trap
});`;

export function patchDamageIndicator(replace) {
    // Keep HP loss, regen timing, kills and credit on the engine's original path.
    replace("  receiveDamage(source, amount) {", "  receiveDamage(source, amount, showIndicator = true) {", 2);
    replace("    super.receiveDamage(source, amount);", "    super.receiveDamage(source, amount, showIndicator);");
    replace("    if (this.lastDamageAnimationTick !== this.game.tick && !(this.styleData.values.flags & 128 /* hasNoDmgIndicator */)) {",
        "    if (showIndicator && this.lastDamageAnimationTick !== this.game.tick && !(this.styleData.values.flags & 128 /* hasNoDmgIndicator */)) {");
}

// Use the engine's spatial query, team checks, cloak visibility and firing arcs.
// Only automatic weapons should change targets when a player enters their range.
function patchWeaponTargeting(replace) {
    // Configure the ring without modifying the mini turret shared with other addons.
    replace("      const base = new AutoTurret(rotator, AutoTurretMiniDefinition);",
        `      const tuning = this.owner.definition?.autoTurret;
      const base = new AutoTurret(rotator, tuning ? {
        ...AutoTurretMiniDefinition,
        size: tuning.size,
        bullet: { ...AutoTurretMiniDefinition.bullet, speed: tuning.speed }
      } : AutoTurretMiniDefinition);
      base.ai.squareView = !!tuning?.squareView;`);
    // Use the same scaled radius for the drone's scan and its owner-distance filter.
    replace("    this.ai.viewRange = 900;\n    this.ai.targetFilter =",
        "    this.ai.viewRange = 900 * (barrel.definition.droneRangeFactor ?? 1);\n    this.ai.targetFilter =");
    // Only Auto 3 and Auto 5 opt into the camera-width square. Other automatic
    // weapons keep the previous circular range, including the 10% bonus.
    replace("    this.viewRange = 1700;", `    this.isTurret = owner instanceof AutoTurret;
    this.isWeapon = this.isTurret || owner instanceof Drone;
    this.viewRange = 1700;`);
    replace("  findTarget(tick) {", `  set viewRange(base) {
    this.effectiveRange = this.isWeapon ? base * 11 / 10 : base;
  }
  get viewRange() {
    return this.squareView ? liveTankMechanics.halfViewWidth(this.owner) : this.effectiveRange;
  }
  findTarget(tick) {
    const weapon = this.isWeapon;
    if (weapon && liveTankMechanics.suspendTargeting(this)) return null;
    if (weapon && this.target && !liveTankMechanics.canTrack(this, this.target)) this.target = null;`);
    // Weapons act before the AI scan. Cancel any pending automatic shot or turn
    // before the weapon can use last tick's aim, leaving manual commands intact.
    for (const start of ["this.ai.aimSpeed = this.turret.bulletAccel;", "const usingAI = !this.canControlDrones || this.tank.inputs.deleted"]) {
        replace(start, `if (this.ai.target) liveTankMechanics.suspendTargeting(this.ai);
    ${start}`);
    }
    replace("    if (Entity.exists(this.target)) {",
        "    if (Entity.exists(this.target) && (!weapon || liveTankMechanics.isPlayer(this.target))) {");
    replace("    let closestDistSq = this.viewRange ** 2;", `    let closestDistSq = this.squareView ? Infinity : this.viewRange ** 2;
    let foundPlayer = false;`);
    replace("        if (!this.targetFilter(entity.positionData.values)) continue;",
        `        if (weapon && !liveTankMechanics.isLiveTarget(entity)) continue;
        if (!this.targetFilter(entity.positionData.values)) continue;`);
    replace("        if (distSq < closestDistSq) {", `        if (weapon && !liveTankMechanics.inWeaponRange(this, dX, dY)) continue;
        const player = weapon && liveTankMechanics.isPlayer(entity);
        if (foundPlayer && !player) continue;
        if (distSq < closestDistSq || (player && !foundPlayer)) {
          foundPlayer = player;`);
    replace("      this.aimAtTarget();", `      if (this.owner instanceof Drone) liveTankMechanics.aimDrone(this, target);
      else if (this.isTurret) liveTankMechanics.aimTurret(this, target);
      else this.aimAtTarget();`);
}

function patchSmasherSkills(replace) {
    replace("    this.definition = tank;", "    this.definition = tank;\n    smasherSkills.setClass(this);");
    const stats = "    for (const barrel of this.barrels) barrel.calculateStatData();";
    replace(stats, `    this.smasherSkill?.stats(this);
    if (this.campEffects) this.game.arena.stats(this);
${stats}`);
    const collisions = "    this.collisionManager.forEachCollisionPair(this.handleCollision);";
    replace(collisions, `    smasherSkills.beforeCollisions(this, tick);\n${collisions}`);
    const cameras = "    for (let i = 0; i < this.cameras.length; ++i) {";
    replace(cameras, `    smasherSkills.warnings(this);\n${cameras}`);

    // The engine caps both sides of an impact at the first lethal hit. Include
    // shield HP in that cap, then absorb damage once on the common damage path.
    for (const [entity, damage] of [["entity1", "dF2"], ["entity2", "dF1"]]) {
        replace(`${entity}.healthData.values.health / ${damage}`,
            `liveTankMechanics.effectiveHealth(${entity}) / ${damage}`);
    }
    replace("    this.healthData.health -= amount;", `    if (amount > 0 && this.smasherSkill?.shield > 0) amount = this.smasherSkill.absorb(this, amount);
    this.healthData.health -= amount;`);
}

// Share the release pack with the model-free server. Keep the training table unchanged.
export function packServer(source, { bots = true, legacy = false } = {}) {
    function replace(needle, replacement, count = 1) {
        if (source.split(needle).length - 1 !== count) throw new Error(`Unexpected integration site: ${needle}`);
        source = source.replaceAll(needle, () => replacement);
    }
    // Keep one catalog for /api/tanks and the wire tank count, but assign tanks
    // from the room-specific tables. In particular, DuelArena inherits SandboxArena.
    // Embed the definitions so the standalone server needs no external JSON files.
    const definitions = JSON.stringify(sandboxTanks, null, 4);
    const tables = `(${makeLiveTankTable.toString()})(TankDefinitions_default, ${definitions})`;
    replace("var TankDefinitions = TankDefinitions_default;",
        `var { catalog: TankDefinitions, standard: StandardTankDefinitions, sandbox: SandboxTankDefinitions } = ${tables};
function tankDefinitionsForMode(gamemode) {
  return gamemode === "sandbox" || gamemode === "4v4" ? SandboxTankDefinitions : StandardTankDefinitions;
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
    // The engine otherwise treats a numeric override as the condition for a square body.
    const defaultSize = "tank.sides === 4 ? Math.SQRT2 * 32.5 : tank.sides === 16 ? Math.SQRT2 * 25 : 50";
    replace(`this.baseSize = tank.baseSizeOverride ?? ${defaultSize};`,
        `this.baseSize = tank.baseSizeOverride ?? (${defaultSize});`);
    // esbuild disambiguates the same local names differently in each entry point.
    const id = source.match(/const (tankId\d*) = r\.vi\(\) \^ TANK_XOR;/)?.[1];
    if (!id) throw new Error("Missing upgrade input");
    replace(`        const definition = getTankById(player.currentTank);\n        const ${id} = r.vi() ^ TANK_XOR;\n        const tankDefinition = getTankById(${id});`,
        `        const definition = player.definition;\n        const ${id} = r.vi() ^ TANK_XOR;\n        const tankDefinition = getTankById(${id}, this.game.gamemode);`);
    replace("              tank = (tank + TankDefinitions_default2.length - 1) % TankDefinitions_default2.length;\n              while (!TankDefinitions_default2[tank] || TankDefinitions_default2[tank]?.flags.devOnly && this.accessLevel < 3 /* FullAccess */) {\n                tank = (tank + TankDefinitions_default2.length - 1) % TankDefinitions_default2.length;",
        `              const table = tankDefinitionsForMode(this.game.gamemode);
              tank = (tank + table.length - 1) % table.length;
              while (!table[tank] || table[tank].flags.devOnly && this.accessLevel < 3 /* FullAccess */) {
                tank = (tank + table.length - 1) % table.length;`);
    const lookup = source.match(/var getTankByName = function\((tankName\d*)\)/)?.[1];
    if (!lookup) throw new Error("Missing tank lookup");
    replace(`var getTankByName = function(${lookup}) {\n  return TankDefinitions.find(`,
        `var getTankByName = function(${lookup}, gamemode) {\n  return tankDefinitionsForMode(gamemode).find(`);
    replace("    const tankDef = getTankByName(tankNameArg);", "    const tankDef = getTankByName(tankNameArg, client.game.gamemode);");
    if (bots) replace("  for (const t of TankDefinitions_default2) if (t) byId2.set(t.id, t.upgrades);",
        "  for (const t of StandardTankDefinitions) if (t) byId2.set(t.id, t.upgrades);");

    const encodedTank = "var TANK_XOR = magicNum % TankCount;";
    const skills = `var smasherSkills = (${installSmasherSkills.toString()})({ Entity, TankBody, tps });`;
    replace(encodedTank, `${encodedTank}\n${mechanics}\n${skills}`);
    patchDamageIndicator(replace);
    patchWeaponTargeting(replace);
    patchSmasherSkills(replace);

    // Count all claimed squares together so odd Reload levels grant exactly three slots.
    replace(`      const MAX_DRONES_PER_BARREL = 11 + this.cameraEntity.cameraData.values.statLevels.values[1 /* Reload */];
      const barrelsToShoot = this.barrels.filter((e) => e.definition.bullet.type === "necrodrone" && e.droneCount < MAX_DRONES_PER_BARREL);
      if (barrelsToShoot.length) {`,
        `      const { base, perReload } = this.definition.squareDroneLimit;
      const reload = this.cameraEntity.cameraData.values.statLevels.values[1 /* Reload */];
      const barrelsToShoot = this.barrels.filter(b => b.definition.bullet.type === "necrodrone");
      const claimed = barrelsToShoot.reduce((count, b) => count + b.droneCount, 0);
      if (barrelsToShoot.length && claimed < base + perReload * reload) {`);

    // Harasser fires once per two complete Battleship cycles. Round the base
    // interval first so fractional reloads at levels 3 and 4 don't fire a tick early.
    for (const [gun, count] of [["this.barrelEntity", 2], ["this", 1]]) {
        const base = `${gun}.tank.reloadTime`;
        const factor = `${gun}.definition.reload`;
        replace(`${base} * ${factor}`,
            `(${gun}.definition.wholeReloadCycles ? Math.ceil(${base}) : ${base}) * ${factor}`, count);
    }

    // By default the engine uses absorption for outgoing push as well.
    replace("* bulletDefinition.damage * bulletDefinition.absorbtionFactor;",
        "* bulletDefinition.damage * (bulletDefinition.pushScale ?? bulletDefinition.absorbtionFactor);");

    // Skimmer's secondary barrels have fixed widths, independent of the parent radius.
    // Apply its projectile overrides locally so other launcher types keep their own stats.
    replace("    const s1 = new Barrel(this, SkimmerBarrelDefinition);",
        `    const childBullet = barrel.definition.bullet.childBullet;
    const subBarrel = childBullet ? {
      ...SkimmerBarrelDefinition,
      bullet: { ...SkimmerBarrelDefinition.bullet, ...childBullet }
    } : SkimmerBarrelDefinition;
    const s1 = new Barrel(this, subBarrel);`);
    replace("    const s2Definition = { ...SkimmerBarrelDefinition };",
        "    const s2Definition = { ...subBarrel };");

    const shoot = '    switch (this.definition.bullet.type) {\n      case "skimmer":';
    replace(shoot, `    switch (this.definition.bullet.type) {
      case "glider":
        projectile = new liveTankMechanics.GliderMissile(this, this.tank, tankDefinition, angle);
        break;
      case "rocketdrone":
        projectile = new liveTankMechanics.ArmedDrone(this, this.tank, tankDefinition, angle);
        break;
      case "contaminator":
        projectile = new liveTankMechanics.PlagueCarrier(this, this.tank, tankDefinition, angle);
        break;
      case "poisondrone":
        projectile = new liveTankMechanics.PoisonDrone(this, this.tank, angle);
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
    // The developer tank keeps its original Flame class.
    replace("projectile = new Flame(this, this.tank, tankDefinition, angle);",
        `projectile = this.definition.bullet.burnDamage
          ? new liveTankMechanics.BurningFlame(this, this.tank, tankDefinition, angle)
          : new Flame(this, this.tank, tankDefinition, angle);`);
    replace('this.barrelEntity.definition.bullet.type === "minion";', `this.barrelEntity.definition.bullet.type === "minion" ||
      this.barrelEntity.definition.bullet.type === "contaminator";`);
    // Plaguebringer and Cell reserve right click for deployment and division.
    // Ignore it for both the manual/AI decision and the steering direction.
    replace("this.tank.inputs.deleted || !this.tank.inputs.attemptingShot() && !this.tank.inputs.attemptingRepel();",
        "this.tank.inputs.deleted || !this.tank.inputs.attemptingShot() && (this.canRepel === false || !this.tank.inputs.attemptingRepel());");
    replace("if (this.canControlDrones && inputs.attemptingRepel()) {",
        "if (this.canRepel !== false && this.canControlDrones && inputs.attemptingRepel()) {");
    // Rocket drones are manual, regular drones still auto-replenish. Key E only sets left click.
    replace("this.attemptingShot = this.tank.inputs.attemptingShot();",
        "this.attemptingShot = this.definition.fireInput ? !!(this.tank.inputs.flags & this.definition.fireInput) : this.tank.inputs.attemptingShot();");
    // Firing a dedicated weapon ends spawn protection just like a primary shot.
    replace("this.inputs.attemptingShot() || this.inputs.movement.magnitude > 0",
        "this.inputs.attemptingShot() || this.barrels.some(b => b.definition.fireInput && b.attemptingShot) || this.inputs.movement.magnitude > 0");
    replace("this.definition.flags.zoomAbility && this.inputs.flags & 128 /* rightclick */",
        "this.definition.flags.zoomAbility && liveTankMechanics.zoomActive(this)");
    // Retain a brief F tap like a mouse click. N sends a persistent switch, so
    // use the last packet's setting even when several arrive during one tick.
    replace("this.inputs.cachedFlags |= flags & 3553;", `this.inputs.cachedFlags |= flags & (3553 | 4096);
          this.inputs.cachedTargeting = flags & liveTankMechanics.DISABLE_AUTO_TARGET;`);
    replace("const flags = this.inputs.flags = r.vu() | this.inputs.cachedFlags;", `let buttons = r.vu() | this.inputs.cachedFlags;
        if (this.inputs.cachedTargeting != null) {
          buttons = (buttons & ~liveTankMechanics.DISABLE_AUTO_TARGET) | this.inputs.cachedTargeting;
          this.inputs.cachedTargeting = null;
        }
        const flags = this.inputs.flags = buttons;`);
    if (legacy) {
        // The pinned engine predates the common Trap constructor change.
        const spawn = "this.baseSpeed = barrel.bulletAccel / 2 + 30 - Math.random() * barrel.definition.bullet.scatterRate;";
        replace(spawn, "this.physicsData.values.size *= 1.3;\n    " + spawn);
    }
    // Fragments start at the same point. Only siblings from one explosion pass
    // through each other, so ordinary traps still interact with the burst.
    replace("      ObjectEntity.handleCollision(entityA, entityB);",
        `      if (entityA.trapBurst && entityA.trapBurst === entityB.trapBurst) return;
      ObjectEntity.handleCollision(entityA, entityB);`);
    replace("        LivingEntity.handleCollision(entityA, entityB);",
        `        if (entityA.tankPackHit || entityB.tankPackHit || (entityA.game.gamemode === "4v4" &&
            (TankBody.isTank(entityA) || TankBody.isTank(entityB)))) liveTankMechanics.statusCollision(entityA, entityB);
        else LivingEntity.handleCollision(entityA, entityB);`);

    const colorExpr = "entity.styleData.values.color === 2 /* Tank */ && !(entity.relationsData && entity.relationsData.values.team === (camera.cameraData.values.player && camera.cameraData.values.player.relationsData && camera.cameraData.values.player.relationsData.values.team)) ? 15 /* EnemyTank */ : entity.styleData.values.color";
    replace(colorExpr, "liveTankMechanics.packetColor(camera, entity)", 2);
    // The spatial index predates this tick's divisions. Send both offspring in
    // the same packet as their visible parent's removal, avoiding a blank frame.
    const removed = "if (!entitiesInRange.includes(entity.rootParent)) {";
    replace(removed, `${removed}
          if (entity.splitChildren) {
            for (const child of entity.splitChildren) {
              if (child.hash && !entitiesInRange.includes(child)) entitiesInRange.push(child);
            }
          }`);
    // Use the engine's queued command channel. No change to the Init trailer or training bundle.
    // A read-only HUD refresh may share a tick with a user command. Do not
    // let the refresh consume the engine's single command slot for that tick.
    replace("        } else if (header === 3 /* StatUpgrade */) {", `        } else if (header === 6 && this.incomingCache[header].length === 1 &&
          sandboxPanel.isRefresh(this.incomingCache[header][0])) {
          this.incomingCache[header].push(data);
        } else if (header === 3 /* StatUpgrade */) {`);
    replace("var Client = class {", `var sandboxPanel = (${sandboxAdmin.toString()})({
  TankBody, CameraEntity, Inputs, AI, TeamEntity, BossManager, tanks: SandboxTankDefinitions
});
var Client = class {`);
    replace("  acceptClient() {", `  acceptClient() {
    if (sandboxPanel.banned(this)) return this.terminate();
    if (this.game.gamemode === "4v4") this.accessLevel = 0;`);
    replace("  createAndSpawnPlayer(name) {", `  createAndSpawnPlayer(name) {
    if (this.game.gamemode === "4v4" && !this.game.arena.reserve(this)) {
      this.notify("4v4 is full. Try again when a player leaves.");
      return;
    }`);
    replace("    this.game.clients.delete(this);", `    if (this.game.gamemode === "4v4") this.game.arena.leave(this);
    this.game.clients.delete(this);`);
    const sandboxStart = '  const sandbox = new GameServer(SandboxArena, "Sandbox");';
    replace("    this.cameraEntity.spectatee = killer;", `    if (this.game.gamemode === "4v4") client.lastBoardRow = sandboxPanel.describe(this);
    this.cameraEntity.spectatee = killer;`);
    replace("      this.cameraEntity.addScore(entity.scoreReward);", `      this.cameraEntity.addScore(entity.scoreReward);
      if (this.game.gamemode === "4v4") this.game.arena.award(this, entity);`);
    source += `\nfunction createFourArena() {
      return (${fourArena.toString()})({ ArenaEntity, TeamEntity, TeamBase, MazeWall, Square, Triangle, Pentagon, ObjectEntity, TankBody, Drone });
    }\n`;
    // Unit tests bundle just the engine and instantiate the arena directly.
    if (bots || source.includes(sandboxStart)) replace(sandboxStart, sandboxStart + '\n  new GameServer(createFourArena(), "4v4");');
    replace("        executeCommand(this, cmd, args);", `        if (cmd === "match_board") sandboxPanel.board(this);
        else if (cmd === "sandbox_panel") sandboxPanel.command(this, args);
        else if (!sandboxPanel.blocked(this, cmd)) executeCommand(this, cmd, args);
        else this.notify("Sandbox admin access required");`);
    replace("    this.game.arena.spawnPlayer(tank, this);", `    this.game.arena.spawnPlayer(tank, this);
    sandboxPanel.join(this.game, tank);`);
    replace("        const flags = this.inputs.flags = buttons;", `        if ((buttons & (32 | 64 | 256 | 1024)) && sandboxPanel.blocked(this, "game_keys"))
          buttons &= ~(32 | 64 | 256 | 1024);
        const flags = this.inputs.flags = buttons;`);
    if (!bots) return source;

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
    return source;
}
