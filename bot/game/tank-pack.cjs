// Player-facing definitions from Camvanaa/diepcustom at 8c554ab4.
// Training and Fleet still use the unmodified engine table.
module.exports = function makeLiveTankTable(base, sandboxTanks = require("./SandboxTankDefinitions.json")) {
    if (base.length !== 56 || base[33]?.name !== "Overtrapper" || base[50]?.name !== "Auto Smasher") {
        throw new Error("Unexpected base tank table");
    }

    const live = structuredClone(base);

    // The protocol uses the array index as the tank ID, including the two empty base slots.
    for (const tank of sandboxTanks) {
        if (tank.id !== live.length) {
            throw new Error(`Expected tank ID ${live.length}, got ${tank.id} for ${tank.name}`);
        }
        live.push({ ...structuredClone(tank), sandboxOnly: true });
    }

    // Changes to existing tanks apply in all modes.
    function tuneGuns(id, bullet, gun = {}) {
        for (const barrel of live[id].barrels) {
            Object.assign(barrel, gun);
            Object.assign(barrel.bullet, bullet);
        }
    }

    tuneGuns(2, { health: 0.8, damage: 0.65 }); // Triplet
    tuneGuns(4, { damage: 0.85 }); // Quad Tank
    tuneGuns(5, { damage: 0.7 }); // Octo Tank
    for (const id of [14, 18]) tuneGuns(id, { health: 0.9, damage: 0.65 }); // Penta Shot, Triple Twin
    tuneGuns(42, {}, { reload: 1.75 }); // Spread Shot
    tuneGuns(43, { speed: 1.25 }, { recoil: 0.25 }); // Streamliner
    tuneGuns(48, { health: 1.45 }); // Battleship, both autonomous and controlled swarms
    tuneGuns(49, { health: 2.6, damage: 3.9 }); // Annihilator
    tuneGuns(54, { // Skimmer
        sizeRatio: 1.15,
        health: 4,
        childBullet: { sizeRatio: 1.15, health: 0.4, damage: 0.6 },
    }, { reload: 3.5 });
    tuneGuns(55, { health: 8 }, { reload: 3.5 }); // Rocketeer

    // Keep outgoing push unchanged when reducing the knockback a bullet receives.
    for (const id of [6, 15, 21]) { // Sniper, Assassin, Stalker
        tuneGuns(id, { speed: 1.6, absorbtionFactor: 0.3, pushScale: 1 });
    }
    tuneGuns(19, { speed: 1.6 }); // Hunter
    live[22].fieldFactor = 0.6; // Ranger
    tuneGuns(22, { speed: 1.6, absorbtionFactor: 0.15, pushScale: 1 });
    for (const id of [20, 39]) { // Gunner and Auto Gunner body barrels only
        tuneGuns(id, { absorbtionFactor: 0.6, pushScale: 1 });
    }

    // Auto 5 and Auto 3 use a ring of turrets. Leave other mini turrets unchanged.
    for (const id of [40, 41]) {
        live[id].autoTurret = { size: 60.5, speed: 1.25, squareView: true };
    }

    // Tri-Angle, Booster and Fighter. The sandbox variants define their own front gun.
    for (const id of [9, 23, 24]) live[id].barrels[0].recoil = 0;
    for (const outer of live[23].barrels.slice(1, 3)) outer.recoil = 0.5;
    for (const side of live[24].barrels.slice(1, 3)) side.reload = live[24].barrels[0].reload;

    // Necromancer claims squares into one shared pool across both barrels.
    live[17].squareDroneLimit = { base: 22, perReload: 3 };
    tuneGuns(17, { speed: 0.77 });

    // Hybrid and Overtrapper share Overlord's drone speed.
    const overlordSpeed = base[12].barrels.find(barrel => barrel.bullet.type === "drone").bullet.speed;

    // Hybrid's main gun and autonomous drone launcher have separate bonuses.
    for (const barrel of live[25].barrels) {
        if (barrel.bullet.type === "bullet") barrel.bullet.speed = 0.77;
        if (barrel.bullet.type === "drone") {
            barrel.bullet.speed = overlordSpeed;
            barrel.droneRangeFactor = 1.5;
        }
    }

    // Manager
    live[26] = {
        ...base[26],
        barrels: base[26].barrels.map(barrel => ({
            ...barrel,
            droneCount: 6,
        })),
    };

    // Predator uses these barrels in burst mode. PredatorControls builds the stacked shot.
    live[28] = {
        ...base[28],
        upgradeMessage: "Right click toggles the scope. Press F to switch between burst (+15% reload speed) and stacked fire.",
        postAddon: "predator",
        barrels: base[28].barrels.map(barrel => ({
            ...barrel,
            bullet: { ...barrel.bullet, speed: 1.6 },
            stackReload: barrel.reload,
            reload: barrel.reload / 1.15,
        })),
    };

    // Overtrapper
    live[33] = {
        ...base[33],
        maxHealth: 72,
        barrels: base[33].barrels.map(barrel => {
            if (barrel.bullet.type !== "drone") return barrel;
            return {
                ...barrel,
                droneCount: 4,
                canControlDrones: barrel.angle < Math.PI,
                bullet: {
                    ...barrel.bullet,
                    health: 2,
                    damage: 0.72,
                    speed: overlordSpeed,
                },
            };
        }),
    };

    // Landmine
    live[38] = {
        ...base[38],
        absorbtionFactor: 0.8,
        speed: 1.15,
    };

    // Auto Smasher
    live[50] = {
        ...base[50],
        absorbtionFactor: 0.8,
        speed: 1.15,
        maxHealth: 120,
        postAddon: "autotwinsmasher",
        stats: base[50].stats.map((stat, index) => {
            // Disable Reload and Bullet Speed for the automatic turret.
            if (index === 1 || index === 4) return { ...stat, max: 0 };
            return stat;
        }),
    };

    // Spike
    live[51] = {
        ...base[51],
        upgradeMessage: "Hold right click for +30% speed, double guard rotation and double body damage. Lasts 1s + 0.25s per Acceleration point. Energy recharges immediately at 4% per second.",
        absorbtionFactor: 0.8,
        speed: 1.1,
        stats: base[51].stats.map((stat, index) =>
            index === 1 ? { name: "Acceleration", max: 10 } : stat),
    };

    // Apply the base HP bonus after class overrides. Sandbox definitions already
    // contain their final HP, just like their other player-facing parameters.
    for (let id = 0; id < base.length; id++) {
        if (live[id]) live[id].maxHealth += 50;
    }

    // Sandbox upgrade paths. Keep the original upgrades in the shared catalog.
    function link(id, additions, before = null) {
        const tank = live[id];
        const upgrades = tank.upgrades.slice();
        const at = before === null ? upgrades.length : upgrades.indexOf(before);
        if (at < 0) throw new Error(`Unexpected upgrade tree at tank ${id}`);
        upgrades.splice(at, 0, ...additions);
        live[id] = { ...tank, sandboxUpgrades: upgrades };
    }

    link(3, [77]);          // Triple Shot → Slit Shot
    link(4, [68]);          // Quad Tank → Fortress
    link(7, [60], 29);      // Machine Gun → Machine Gun II before Sprayer
    link(9, [57, 58, 59, 76]); // Tri-Angle → Auto Tri-Angle, Bomber, Falcon, Harasser
    link(10, [70, 75], 54); // Destroyer → Blaster and Glider before Skimmer
    link(11, [63, 72]);     // Overseer → Tyrant, Plaguebringer
    link(13, [66]);         // Twin Flank → Auto Twin Flank
    link(15, [71, 73]);     // Assassin → Viper, Glacier
    link(19, [62]);         // Hunter → Barricade
    link(20, [67]);         // Gunner → Fast Gunner
    link(31, [62]);         // Trapper → Barricade
    link(36, [56, 64, 74]); // Smasher → Mega Smasher, Cell, Star

    return {
        catalog: live,
        standard: live.slice(0, base.length),
        sandbox: live.map(tank => tank?.sandboxUpgrades ? { ...tank, upgrades: tank.sandboxUpgrades } : tank),
    };
};
