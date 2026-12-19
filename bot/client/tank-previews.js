
// Appended to config.js when packaging the live client. Only the menu models
// use these addons; the game server still supplies all parts of live tanks.
(() => {
    const addGuard = (entity, sizeRatio) => {
        const guard = entity.createChild(false);
        guard.defaults();
        guard.physicsData.sides = 6;
        guard.physicsData.size = entity.physicsData.size * sizeRatio;
        guard.styleData.color = 0;
        return guard;
    };

    // Preview geometry from Camvanaa/diepcustom @ 8c554ab.
    Object.assign(CUSTOM_ADDONS, {
        star: entity => {
            if (!(entity instanceof $Entity)) return;
            [1.37, 1.32, 1.22].forEach((size, i) => {
                const guard = addGuard(entity, size * Math.SQRT1_2);
                guard.physicsData.sides = 5;
                guard.positionData.angle = i * Math.PI * 2 / 15;
            });
        },
        megasmasher: entity => {
            if (!(entity instanceof $Entity)) return;
            addGuard(entity, 1.1).physicsData.width = entity.physicsData.width * 0.3;
        },
        cell: entity => {
            if (!(entity instanceof $Entity)) return;
            for (const step of [0, 1, 2, 3, 4, 6]) {
                const guard = addGuard(entity, 0.8);
                guard.positionData.angle = step * Math.PI / 12;
                guard.positionData.isAngleAbsolute = true;
            }
        },
        autotwinsmasher: entity => {
            if (!(entity instanceof $Entity)) return;
            addGuard(entity, 0.8).physicsData.width = entity.physicsData.width * 0.3;

            for (const offset of [-12, 12]) {
                const barrel = entity.createChild(true);
                barrel.defaults();
                barrel.physicsData.size = 45;
                barrel.physicsData.sides = 2;
                barrel.physicsData.width = 25;
                barrel.positionData.y = offset;
                barrel.positionData.x = 22.5;
                barrel.styleData.color = 1;
                barrel.styleData.showsAboveParent = true;
            }

            const base = entity.createChild(false);
            base.defaults();
            base.physicsData.size = 25;
            base.styleData.color = 1;
            base.styleData.showsAboveParent = true;
        },
    });
})();
