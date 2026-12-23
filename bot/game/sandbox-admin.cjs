// Installed in the live bundle by pack-server. No permissions flow into the
// engine's developer access level, other games, a reconnect or a new arena.
module.exports = function sandboxAdmin({ TankBody, CameraEntity, Inputs, AI, TeamEntity, BossManager, tanks }) {
    const secret = process.env.SANDBOX_ADMIN_PASSWORD;
    const rooms = new WeakMap(), failures = new Map();
    const botLimit = 16;
    const address = c => c.ws?.getUserData?.()?.ipAddress || "";
    const current = game => game.gamemode === "sandbox" && rooms.get(game.arena);
    const active = t => t && t.hash && !t.deletionAnimation && TankBody.isTank(t);
    const body = c => c.camera?.cameraData.values.player;
    const number = (v, min, max) => typeof v === "string" && /^\d{1,5}$/.test(v) && +v >= min && +v <= max;
    const protectedCommands = /^(admin_|game_announce$|bot_(arena|spawn|remove|auto|temp|aggr|finish|vs|model)$)/;
    function reply(c, data) {
        if (c.ws && !c.terminated) c.send(Buffer.concat([Buffer.from([0xf1]), Buffer.from(JSON.stringify(data))]));
    }

    function create(game) {
        const arena = game.arena;
        const room = {
            roles: new WeakMap(), ids: new WeakMap(), nextId: 1, banned: new Map(),
            mode: 0, teams: [], teamByCamera: new WeakMap(), size: 0, cheats: true,
            bots: new Set(), shapes: -1, boss: new BossManager(arena)
        };
        rooms.set(arena, room);
        const resize = arena.setSandboxArenaSize.bind(arena);
        arena.setSandboxArenaSize = count => room.size ? arena.updateBounds(room.size, room.size) : resize(count);
        const manager = arena.shapes;
        const normal = Object.getOwnPropertyDescriptor(manager, "wantedShapes")?.get ??
            Object.getOwnPropertyDescriptor(Object.getPrototypeOf(manager), "wantedShapes").get;
        Object.defineProperty(manager, "wantedShapes", {
            configurable: true,
            get: () => room.shapes < 0 ? normal.call(manager) : room.shapes
        });
        return room;
    }

    function players(game, room) {
        return [...game.clients].filter(c => c.ws && !c.terminated && c.camera).map(c => {
            if (!room.ids.has(c)) room.ids.set(c, String(room.nextId++));
            return [room.ids.get(c), c];
        });
    }

    function prune(room) {
        for (const t of room.bots) {
            if (!t.hash) {
                if (t.cameraEntity.hash) t.cameraEntity.delete();
                room.bots.delete(t);
            }
        }
        for (const [key, b] of room.banned) if (b.until <= Date.now()) room.banned.delete(key);
    }

    function status(c, message = "") {
        const room = current(c.game);
        const role = room?.roles?.get(c);
        if (!role) return reply(c, { role: "guest", message });
        prune(room);
        const roster = players(c.game, room).map(([id, p]) => {
            const t = body(p);
            return {
                id, self: p === c, name: t?.nameData?.values.name || "Unnamed",
                role: room.roles.get(p) || "guest", alive: !!active(t),
                canBan: !!address(p) && address(p) !== address(c),
                level: p.camera.cameraData.values.level, tank: active(t) ? t.definition.name : "",
                team: room.teams.indexOf(p.camera.relationsData.values.team) + 1
            };
        });
        const arena = c.game.arena;
        reply(c, {
            role, message, roster, mode: room.mode, size: room.size, width: arena.width,
            shapes: room.shapes, cheats: room.cheats, bots: room.bots.size, botLimit,
            bosses: !!arena.bossManager, boss: !!room.boss.boss?.hash,
            bans: [...room.banned.values()].map(({ id, name, until }) => ({ id, name, until }))
        });
    }

    // Preserve the original FFA camera team when leaving team play. Existing
    // projectiles, drones and barrels follow the same owner as newly fired ones.
    function assign(room, tank, team) {
        const camera = tank.cameraEntity;
        const group = team || camera;
        camera.relationsData.team = group;
        tank.relationsData.team = group;
        tank.styleData.color = team ? team.teamData.values.teamColor : 2;
        room.teamByCamera.set(camera, group);
    }
    function join(game, tank) {
        const room = current(game);
        if (!room) return;
        if (!room.mode) return assign(room, tank, null);
        const old = room.teamByCamera.get(tank.cameraEntity);
        if (room.teams.includes(old)) return assign(room, tank, old);
        const counts = room.teams.map(() => 0);
        for (const t of new Set([...game.arena.getAlivePlayers(), ...room.bots])) {
            const i = room.teams.indexOf(t.relationsData.values.team);
            if (i >= 0) ++counts[i];
        }
        assign(room, tank, room.teams[counts.indexOf(Math.min(...counts))]);
    }
    function changeMode(game, room, mode) {
        if (room.mode === mode) return;
        const old = room.teams;
        room.mode = mode;
        room.teams = Array.from({ length: mode }, (_, i) => new TeamEntity(game, 3 + i));
        room.teamByCamera = new WeakMap();
        let i = 0;
        for (const t of game.entities.inner) {
            if (!active(t) || t.cameraEntity.cameraData.values.player !== t) continue;
            assign(room, t, mode ? room.teams[i++ % mode] : null);
        }
        for (const entity of game.entities.inner) {
            if (!entity?.hash || !entity.relationsData || TankBody.isTank(entity)) continue;
            let owner = entity.relationsData.values.owner;
            for (let n = 0; owner && n < 8; n++) {
                if (TankBody.isTank(owner)) {
                    entity.relationsData.team = owner.relationsData.values.team;
                    break;
                }
                owner = owner.relationsData?.values.owner;
            }
        }
        for (const team of old) team.delete();
    }

    function addBot(game, room, id, level) {
        const camera = new CameraEntity(game);
        camera.relationsData.values.team = camera;
        const inputs = new Inputs();
        const tank = new TankBody(game, camera, inputs);
        camera.cameraData.player = tank;
        camera.setLevel(level);
        tank.setTank(id);
        tank.nameData.name = "Bot " + room.nextId++;
        const ai = new AI(tank);
        ai.inputs = inputs;
        ai.aimSpeed = tank.barrels[0]?.bulletAccel || 12;
        ai.doAimPrediction = true;
        const pos = game.arena.findSpawnLocation();
        tank.positionData.x = pos.x;
        tank.positionData.y = pos.y;
        join(game, tank);
        room.bots.add(tank);
    }

    function act(c, room, action, a, b, d) {
        const game = c.game, arena = game.arena;
        const owner = room.roles.get(c) === "owner";
        prune(room);
        switch (action) {
            case "logout":
                room.roles.delete(c);
                return "Admin access locked";
            case "size":
                if (a !== "0" && !number(a, 1500, 30000)) return "Choose 1500 to 30000 or Auto";
                room.size = +a;
                arena.setSandboxArenaSize(game.clients.size);
                return "Arena size updated";
            case "mode":
                if (!["0", "2", "4"].includes(a)) return "Invalid mode";
                changeMode(game, room, +a);
                return "Mode updated";
            case "shapes": {
                if (a !== "-1" && !number(a, 0, 500)) return "Choose 0 to 500 or Auto";
                room.shapes = +a;
                const shapes = arena.shapes.shapes;
                while (shapes.length > arena.shapes.wantedShapes) {
                    const shape = shapes.pop();
                    if (shape?.hash) shape.delete();
                }
                return "Shape count updated";
            }
            case "cheats":
                room.cheats = a === "1";
                return room.cheats ? "Guest cheats enabled" : "Guest cheats disabled";
            case "bosses":
                arena.bossManager = a === "1" ? room.boss : null;
                return arena.bossManager ? "Automatic bosses enabled" : "Automatic bosses disabled";
            case "boss":
                if (room.boss.boss?.hash) return "A boss is already alive";
                room.boss.spawnBoss();
                return "Boss spawned";
            case "clearBoss":
                if (room.boss.boss?.hash) room.boss.boss.destroy(false);
                return "Boss removed";
            case "bots":
                if (!number(a, 0, tanks.length - 1) || !tanks[+a] || tanks[+a].flags.devOnly ||
                    !number(b, 1, 45) || !number(d, 1, botLimit) || room.bots.size + +d > botLimit) return "Invalid tank, level or bot count";
                for (let i = 0; i < +d; i++) addBot(game, room, +a, +b);
                return "Bots spawned";
            case "clearBots":
                for (const t of room.bots) if (t.hash) t.destroy(false);
                prune(room);
                return "Bots removed";
            case "unban":
                for (const [key, entry] of room.banned) if (entry.id === a) room.banned.delete(key);
                return "Ban lifted";
        }
        const p = players(game, room).find(([id]) => id === a)?.[1];
        if (!p || p === c) return "Select another connected player";
        const role = room.roles.get(p);
        if (role === "owner" || p.accessLevel === 3 || (role && !owner)) return "Protected administrator";
        switch (action) {
            case "grant":
            case "revoke":
                if (!owner) return "Only password holders can change admins";
                if (action === "grant") room.roles.set(p, "admin");
                else room.roles.delete(p);
                status(p, action === "grant" ? "Admin access granted" : "Admin access revoked");
                return "Permissions updated";
            case "ban": {
                const key = address(p);
                if (!key || key === address(c) || [...game.clients].some(q => room.roles.has(q) && address(q) === key))
                    return "Shared address. Use Kick instead";
                room.banned.set(key, { id: a, name: body(p)?.nameData?.values.name || "Unnamed", until: Date.now() + 600000 });
                p.terminate();
                return "Banned from this room for 10 minutes";
            }
            case "kick":
                p.terminate();
                return "Player disconnected";
            default: return "Unknown action";
        }
    }

    function command(c, args) {
        const game = c.game;
        if (!secret || game.gamemode !== "sandbox" || !c.ws || !c.camera || c.terminated || !game.clients.has(c)) return;
        const [action, value] = args;
        if (action === "status") return status(c);
        const now = Date.now();
        if (action === "login") {
            const key = address(c);
            const prior = failures.get(key);
            if (prior?.until > now && prior.count >= 5) return status(c, "Too many attempts. Try again in 30s");
            if (value !== secret) {
                if (failures.size >= 1024) for (const [ip, f] of failures) if (f.until <= now) failures.delete(ip);
                const count = prior?.until > now ? prior.count + 1 : 1;
                if (failures.size < 1024 || prior) failures.set(key, { count, until: now + 30000 });
                return status(c, "Incorrect password");
            }
            failures.delete(key);
            const room = current(game) || create(game);
            room.roles.set(c, "owner");
            return status(c, "Admin access unlocked");
        }
        const room = current(game);
        if (!room?.roles?.has(c)) return status(c, "Admin access required");
        const message = act(c, room, ...args);
        status(c, message);
    }
    function banned(c) {
        return current(c.game)?.banned?.get(address(c))?.until > Date.now();
    }
    function blocked(c, cmd) {
        if (!secret || c.game.gamemode !== "sandbox" || c.accessLevel === 3) return false;
        const room = current(c.game);
        return !room?.roles?.has(c) && (protectedCommands.test(cmd) ||
            (room?.cheats === false && /^(game_|full_hp$|bot_me$)/.test(cmd)));
    }
    // Native requests this read-only snapshot while T is open. Keep the
    // original scoreboard packet intact for the reference client.
    function describe(tank, team = 0, self = false) {
        return {
            name: tank.nameData.values.name || "Unnamed", tank: tank.currentTank, self, team,
            xp: Math.round(tank.scoreData.values.score), level: tank.cameraEntity.cameraData.values.level,
            equipment: tank.equipment?.slice(0, 7) ?? []
        };
    }
    function board(c) {
        const { game } = c, arena = game.arena;
        if (!c.ws || !c.camera || c.terminated || !game.clients.has(c) || (arena.arenaData.values.flags & 4)) return;
        const rows = [];
        if (game.gamemode === "4v4") {
            for (const [p, side] of arena.seats) {
                const t = body(p);
                if (active(t)) rows.push(describe(t, side + 1, p === c));
                else rows.push({ ...p.lastBoardRow, team: side + 1, self: p === c, down: true });
            }
        } else {
            const tanks = new Set(arena.getAlivePlayers());
            for (const t of current(game)?.bots || []) tanks.add(t);
            for (const t of tanks) if (active(t) && t.isPhysical) rows.push(describe(t, 0, t === body(c)));
        }
        rows.sort((a, b) => b.xp - a.xp);
        c.send(Buffer.concat([Buffer.from([0xf2]), Buffer.from(JSON.stringify(rows.slice(0, 10)))]));
    }
    const refresh = [Buffer.from("\x06match_board\0\0"), Buffer.from("\x06sandbox_panel\0\x01status\0")];
    const isRefresh = packet => refresh.some(bytes => bytes.length === packet.length && bytes.equals(packet));
    return { command, join, banned, blocked, board, describe, isRefresh };
};
