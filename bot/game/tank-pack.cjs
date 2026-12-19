// Player-facing definitions from Camvanaa/diepcustom at 8c554ab4. Do not mutate
// the base definitions: the training roster and the deployed weights' Fleet
// catalog must still be built from the original table.
module.exports = function makeLiveTankTable(base) {
    if (base.length !== 56 || base[33]?.name !== "Overtrapper" || base[50]?.name !== "Auto Smasher") {
        throw new Error("Unexpected base tank table");
    }
    const { PI } = Math;
    const barrel = (fields = {}, bullet = {}) => ({
        angle: 0, offset: 0, size: 95, width: 42, delay: 0, reload: 1, recoil: 1,
        isTrapezoid: false, trapezoidDirection: 0, addon: null, ...fields,
        bullet: { type: "bullet", sizeRatio: 1, health: 1, damage: 1, speed: 1, scatterRate: 1,
            lifeLength: 1, absorbtionFactor: 1, ...bullet },
    });
    const live = base.slice();
    const add = (id, name, barrels, fields = {}, limits = {}) => {
        live[id] = {
            ...base[0], id, name, levelRequirement: 45, upgrades: [], maxHealth: 72, ...fields, barrels, sandboxOnly: true,
            stats: base[0].stats.map((s, i) => Array.isArray(limits[i])
                ? { name: limits[i][0], max: limits[i][1] } : { ...s, max: limits[i] ?? s.max }),
        };
    };

    add(56, "Mega Smasher", [], { fieldFactor: 0.9, absorbtionFactor: 0.1, speed: 1.1, maxHealth: 180, postAddon: "megasmasher" },
        { 0: 10, 1: 0, 2: 0, 3: 0, 4: 0, 5: 10, 6: 10, 7: 10 });
    add(57, "Auto Tri-Angle", [
        barrel({ recoil: 0.2 }),
        ...[3.665191429188092, 2.6179938779914944].map(angle => barrel({ angle, size: 80, delay: 0.5, recoil: 2.5 }, { damage: 0.2, lifeLength: 0.5 })),
    ], { fieldFactor: 0.9, postAddon: "autoturret" });
    add(58, "Bomber", [
        barrel({ size: 100, recoil: 0.2 }),
        ...[3.965191429188092, 2.3179938779914946].map(angle => barrel({ angle, size: 90, delay: 0.5, recoil: 2.5 }, { damage: 0.2, lifeLength: 0.5 })),
        barrel({ angle: PI, size: 65, reload: 1.5, recoil: 1.1, addon: "trapLauncher" }, { type: "trap", sizeRatio: 0.8, health: 2, speed: 2, lifeLength: 4 }),
    ], { fieldFactor: 0.9 });
    add(59, "Falcon", [
        barrel({ size: 120, reload: 2, recoil: 0.1, fireInput: 1 << 7 }, { health: 1.1, speed: 1.4 }),
        ...[3.665191429188092, 2.6179938779914944].map(angle => barrel({ angle, size: 80, delay: 0.5, recoil: 2 }, { damage: 0.2, lifeLength: 0.5 })),
        barrel({ angle: PI, size: 85, delay: 0.25 }, { damage: 0.2, lifeLength: 0.5 }),
    ], { fieldFactor: 0.8, postAddon: "pronounced",
        upgradeMessage: "Right click fires the sniper. Left click or E fires the rear guns." });
    add(60, "Machine Gun II", [barrel({ size: 115, reload: 0.38, isTrapezoid: true }, { damage: 0.7, scatterRate: 3 })],
        { levelRequirement: 30, upgrades: [61, 69] });
    const flame = {
        type: "flame", health: 50, damage: 0.25, rangeFactor: 1.5, endDamageRatio: 0.25,
        // Keep fractional ticks so half-second pulses alternate between 13 and 12 ticks.
        burnDamage: 0.2, burnInterval: 0.5 * 25, burnDuration: 0.5 * 25, burnPerReload: 0.75 * 25,
    };
    add(61, "Flame Thrower", [
        barrel({ size: 110, width: 40, reload: 0.8, recoil: 0.25 }, flame),
        barrel({ size: 75, width: 24, reload: 0.25, recoil: 0.25, isTrapezoid: true, trapezoidDirection: PI }, flame),
    ], { upgradeMessage: "Flames deal less damage at range. Burn lasts 0.5s + 0.75s per Reload point and refreshes on hit." },
    { 2: ["Flame Damage", 7], 3: ["Flame Penetration", 0], 4: ["Flame Speed", 7] });
    add(62, "Barricade", [0, 0.3, 0.6].map((delay, i) =>
        barrel({ size: 100 - i * 20, width: 40, delay, reload: 1.5, recoil: 0.2, addon: "trapLauncher" },
            { type: "trap", sizeRatio: 0.8, health: 1.25, speed: 3.5, lifeLength: 3 })), { fieldFactor: 0.85 });
    const rocketDrone = { type: "rocketdrone", health: 4.5, damage: 0.72, speed: 0.15, absorbtionFactor: 0.1 };
    add(63, "Tyrant", [
        ...[-PI / 2, PI / 2].flatMap((angle, i) => [
            barrel({ angle, size: 70, reload: 20, isTrapezoid: true, droneCount: 1, canControlDrones: false, fireInput: 1 << 12 }, rocketDrone),
            barrel({ angle, size: 60, width: 31, reload: i ? 4 : 7, isTrapezoid: true, trapezoidDirection: PI, droneCount: 0, canControlDrones: false, fireInput: 1 << 12 },
                { ...rocketDrone, health: i ? 4 : 4.5, damage: 0.7, speed: 0.3 }),
        ]),
        ...[PI, 0].map(angle => barrel({ angle, size: 70, reload: 0.75, isTrapezoid: true, droneCount: 12, canControlDrones: true },
            { type: "drone", sizeRatio: 0.6, health: 1.25, damage: 0.2, speed: 0.8, lifeLength: -1 })),
    ], { upgradeMessage: "Press F to launch rocket drones. Left click controls normal drones.", fieldFactor: 0.9 },
    { 2: ["Drone Damage", 7], 3: ["Drone Health", 7], 4: ["Drone Speed", 7] });
    add(64, "Cell", [barrel({ size: 0, width: 96.6, reload: 30, droneCount: 1, canControlDrones: false },
        { type: "split", splitParams: { maxSplitCount: 2, splitBulletCount: 2, splitAngle: 0.52359877, sizeRatio: 0.75 }, speed: 0.5, lifeLength: -1 })],
    { upgradeMessage: "Left click to launch a splitting cell", fieldFactor: 0.9, maxHealth: 120, postAddon: "cell" },
    { 0: 10, 1: ["Division Rate", 10], 2: 0, 3: 0, 4: 0, 5: 10, 6: 10, 7: 10 });
    add(65, "Pounder", [barrel({ width: 57, reload: 2, recoil: 8 }, { health: 1.25, damage: 1.25, speed: 0.7, absorbtionFactor: 0.1 })],
        { upgrades: [10] });
    add(66, "Auto Twin Flank", [0, PI].flatMap(angle => [-26, 26].map(offset =>
        barrel({ angle, offset, delay: offset > 0 ? 0.5 : 0 }, { damage: 0.5 }))),
    { fieldFactor: 0.9, postAddon: "autoturret" }, { 3: ["Bullet Health", 7] });
    add(67, "Fast Gunner", [-11, 11, 0].map((offset, i) =>
        barrel({ offset, size: i === 2 ? 115 : 105, width: 18, delay: [0.66, 0.33, 0][i], reload: 1.2, recoil: 0.5 },
            { health: 0.45, damage: 0.45, speed: 1.66 })), { fieldFactor: 0.9, postAddon: "pronounced" });
    add(68, "Fortress", [
        ...[-PI / 4, PI / 4, -3 * PI / 4, 3 * PI / 4].map(angle => barrel({ angle, size: 60, width: 30, delay: 0.5, reload: 1.5, addon: "trapLauncher" },
            { type: "trap", damage: 0.7, lifeLength: 2 })),
        ...[PI, -PI / 2, PI / 2, 0].map(angle => barrel({ angle }, { damage: 0.7 })),
    ]);
    const ornament = (size, fields = {}) => barrel({ size, reload: 2, recoil: 0.1, droneCount: 0, canControlDrones: false, ...fields }, { type: "drone", speed: 1.4 });
    add(69, "Shotgun", [
        ...[0.45, 0.5, 0.55, 0.6, 0.65, 0.7, 0.8, 0.85].map((sizeRatio, i) =>
            barrel({ size: [135, 110, 85, 60][i >> 1], width: 30, delay: [0, 0.005, 0.01, 0.015, 0.02, 0.025, 0.03, 0.035][i], reload: 3, recoil: 0.25, isTrapezoid: true },
                { sizeRatio, health: 0.65, damage: 0.75, speed: i === 2 ? 1.5 : 1.6, lifeLength: 0.35, absorbtionFactor: 0.1 })),
        ornament(138, { width: 40 }),
    ], {}, { 1: 0 });
    add(70, "Blaster", [barrel({ size: 98, width: 71.39999999999999, reload: 5, recoil: 15 },
        { type: "rpg", splitParams: { maxSplitCount: 1, splitBulletCount: 10, splitAngle: 0.628, sizeRatio: 0.5 }, health: 2, damage: 2, speed: 0.7, absorbtionFactor: 0.1 })],
    { postAddon: "pronounced" });
    add(71, "Viper", [ornament(120), ornament(100, { color: 7 }),
        barrel({ size: 140, width: 32, reload: 2.5 }, { type: "poison", health: 1.2, damage: 0.35, speed: 1.5, scatterRate: 0.3, poisonDamage: 0.05, poisonDuration: 25 }),
    ], { fieldFactor: 0.8 }, { 2: ["Poison concentration", 7] });
    add(72, "Plaguebringer", [3.14159265359, 1.0471975512, -1.0471975512].map((angle, i) =>
        barrel({ angle, size: 55, reload: 9, isTrapezoid: true, droneCount: i ? 2 : 3, canControlDrones: true },
            { type: "contaminator", sizeRatio: 0.8, health: 4, damage: 0.7, speed: 0.58, lifeLength: -1 })),
    { fieldFactor: 0.9, sides: 3 }, { 2: ["Poison concentration", 7], 3: ["Drone Penetration", 7], 4: ["Drone Speed", 7] });
    const ice = { type: "frozen", health: 1.1, damage: 0.25, speed: 1.4, scatterRate: 0.3, slowRatio: 0.2, slowDuration: 30 };
    add(73, "Glacier", [barrel({ size: 130, width: 30, reload: 2 }, ice), barrel({ size: 120, delay: 0.15, reload: 2 }, ice),
        ornament(100, { width: 24, color: 19 }),
    ], { fieldFactor: 0.8 });
    // Star's ring capacity scales with Health Regen. It has no barrels to reload.
    add(74, "Star", [], {
        baseSizeOverride: 50 * 0.85, speed: 1, absorbtionFactor: 0.8,
        fieldFactor: 0.9, preAddon: "star", flags: { ...base[0].flags, canClaimTriangles: true },
        upgradeMessage: "Claim 1 triangle plus 1 per Health Regen point. Left click widens the orbit, right click tightens it.",
    }, { 0: 10, 1: 0, 2: 0, 3: 0, 4: 0, 5: 10, 6: 10, 7: 10 });

    // Store the Sandbox edges separately. The shared catalog defaults to the
    // original upgrade tree, without changing the count used by the protocol.
    const link = (id, additions, before = null) => {
        const upgrades = base[id].upgrades.slice();
        const at = before === null ? upgrades.length : upgrades.indexOf(before);
        if (at < 0) throw new Error(`Unexpected upgrade tree at tank ${id}`);
        upgrades.splice(at, 0, ...additions);
        live[id] = { ...base[id], sandboxUpgrades: upgrades };
    };
    link(4, [68]);
    link(6, [71, 73]);
    link(7, [60], 29);
    link(9, [57, 58, 59]);
    link(10, [70], 54);
    link(11, [63, 72]);
    link(13, [66]);
    link(19, [62]);
    link(20, [67]);
    link(31, [62]);
    link(36, [56, 64, 74]);

    for (const id of [21, 22, 28]) {
        const speed = id === 28 ? 1.65 : 1.6;
        live[id] = { ...base[id], barrels: base[id].barrels.map(b => ({ ...b, bullet: { ...b.bullet, speed } })) };
    }
    live[28].postAddon = "predator";
    live[28].upgradeMessage = "Right click toggles the scope. Press F to switch between burst and stacked fire.";
    const overlordSpeed = live[12].barrels.find(b => b.bullet.type === "drone").bullet.speed;
    live[25] = { ...base[25], barrels: base[25].barrels.map(b => b.bullet.type === "drone"
        ? { ...b, bullet: { ...b.bullet, speed: overlordSpeed } } : b) };
    live[26] = { ...base[26], barrels: base[26].barrels.map(b => ({ ...b, droneCount: 6 })) };
    live[33] = { ...base[33], maxHealth: 72, barrels: base[33].barrels.map(b => b.bullet.type === "drone"
        ? { ...b, droneCount: 4, canControlDrones: b.angle < PI,
            bullet: { ...b.bullet, speed: overlordSpeed, damage: 0.72, health: 2 } } : b) };
    live[50] = { ...base[50], maxHealth: 120, postAddon: "autotwinsmasher",
        stats: base[50].stats.map((s, i) => i === 1 || i === 4 ? { ...s, max: 0 } : s) };
    // Landmine, Auto Smasher, Spike and Cell take 80% of normal knockback.
    for (const id of [38, 50, 51, 64]) {
        live[id] = { ...live[id], speed: id === 51 ? 1.2 : 1.15, absorbtionFactor: 0.8 };
    }
    return {
        catalog: live,
        standard: live.slice(0, base.length),
        sandbox: live.map(tank => tank?.sandboxUpgrades ? { ...tank, upgrades: tank.sandboxUpgrades } : tank),
    };
};
