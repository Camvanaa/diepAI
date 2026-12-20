// Player-facing definitions from Camvanaa/diepcustom at 8c554ab4.
// Training and Fleet still use the unmodified engine table.
module.exports = function makeLiveTankTable(base, sandboxTanks = require("./SandboxTankDefinitions.json")) {
    if (base.length !== 56 || base[33]?.name !== "Overtrapper" || base[50]?.name !== "Auto Smasher") {
        throw new Error("Unexpected base tank table");
    }

    const live = base.slice();

    // The protocol uses the array index as the tank ID, including the two empty base slots.
    for (const tank of sandboxTanks) {
        if (tank.id !== live.length) {
            throw new Error(`Expected tank ID ${live.length}, got ${tank.id} for ${tank.name}`);
        }
        live.push({ ...structuredClone(tank), sandboxOnly: true });
    }

    // Changes to existing tanks apply in all modes.
    function withBulletSpeed(tank, speed) {
        return tank.barrels.map(barrel => ({
            ...barrel,
            bullet: {
                ...barrel.bullet,
                speed,
            },
        }));
    }

    // Stalker
    live[21] = {
        ...base[21],
        barrels: withBulletSpeed(base[21], 1.6),
    };

    // Ranger
    live[22] = {
        ...base[22],
        barrels: withBulletSpeed(base[22], 1.6),
    };

    // Hybrid and Overtrapper share Overlord's drone speed.
    const overlordSpeed = base[12].barrels.find(barrel => barrel.bullet.type === "drone").bullet.speed;

    // Hybrid
    live[25] = {
        ...base[25],
        barrels: base[25].barrels.map(barrel => {
            if (barrel.bullet.type !== "drone") return barrel;
            return {
                ...barrel,
                bullet: {
                    ...barrel.bullet,
                    speed: overlordSpeed,
                },
            };
        }),
    };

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
        barrels: withBulletSpeed(base[28], 1.65).map(barrel => ({
            ...barrel,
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

    // Sandbox upgrade paths. Keep the original upgrades in the shared catalog.
    function link(id, additions, before = null) {
        const tank = live[id];
        const upgrades = tank.upgrades.slice();
        const at = before === null ? upgrades.length : upgrades.indexOf(before);
        if (at < 0) throw new Error(`Unexpected upgrade tree at tank ${id}`);
        upgrades.splice(at, 0, ...additions);
        live[id] = { ...tank, sandboxUpgrades: upgrades };
    }

    link(4, [68]);          // Quad Tank → Fortress
    link(7, [60], 29);      // Machine Gun → Machine Gun II before Sprayer
    link(9, [57, 58, 59]);  // Tri-Angle → Auto Tri-Angle, Bomber, Falcon
    link(10, [70], 54);     // Destroyer → Blaster before Skimmer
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
