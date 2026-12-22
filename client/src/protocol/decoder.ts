import { PacketReader } from "./coder";
import {
    BarrelFlags,
    ClientBound,
    ComponentBit,
    StyleFlags,
} from "./constants";
import { ClientEntity, WorldState } from "./state";

export interface DecodeCallbacks {
    onAccept?: (permissionLevel: number) => void;
    onOutdated?: (expectedBuild: string) => void;
    onPing?: (now: number) => void;
    onAchievementProgress?: (hashes: string[]) => void;
    onServerInfo?: (gamemode: string, host: string) => void;
    onUpdate?: (tick: number) => void;
    onCommandReply?: (text: string, color: number) => void;
}

const sharedReader = new PacketReader();
// The engine uses cmd-callback* for return values. Some bot commands use their own IDs
// for multi-line replies and configuration acknowledgements on the same wire packet.
const COMMAND_REPLY_IDS = new Set(["bot-model", "bot-zoom", "bot-aggr", "bot-finish", "bot-arena"]);

function decodeCreation(r: PacketReader, key: number, state: WorldState, tick: number, now: number): void {
    // Read component jump table: (compId - at) ^ 1, terminated by byte 1 (delta = 0)
    let mask = 0;
    let at = -1;
    while (true) {
        const delta = r.vu() ^ 1;
        if (delta === 0) break;
        at += delta;
        mask |= 1 << at;
    }

    const ent = state.acquireEntity(key, mask, tick, now);

    const hasRelations = (mask & ComponentBit.Relations) !== 0;
    const hasBarrel = (mask & ComponentBit.Barrel) !== 0;
    const hasPhysics = (mask & ComponentBit.Physics) !== 0;
    const hasHealth = (mask & ComponentBit.Health) !== 0;
    const hasArena = (mask & ComponentBit.Arena) !== 0;
    const hasName = (mask & ComponentBit.Name) !== 0;
    const hasCamera = (mask & ComponentBit.Camera) !== 0;
    const hasPosition = (mask & ComponentBit.Position) !== 0;
    const hasStyle = (mask & ComponentBit.Style) !== 0;
    const hasScore = (mask & ComponentBit.Score) !== 0;
    const hasTeam = (mask & ComponentBit.Team) !== 0;

    // Exact field order matching diepcustom/src/Native/UpcreateCompiler.ts compileCreation
    if (hasPosition) ent.y = r.vi();
    if (hasPosition) ent.x = r.vi();
    if (hasPosition) ent.angle = r.float64Precision();
    if (hasPhysics) ent.size = r.float();
    if (hasCamera) ent.playerKey = r.entid();
    if (hasArena) ent.arenaFlags = r.vu();
    if (hasStyle) ent.color = r.vu();
    if (hasArena) for (let i = 0; i < 10; ++i) ent.scoreboardColors[i] = r.vu();
    if (hasCamera) ent.killedBy = r.stringNT();
    if (hasArena) ent.playersNeeded = r.vi();
    if (hasPhysics) ent.sides = r.vu();
    if (hasTeam) ent.teamFlags = r.vu();
    if (hasHealth) ent.healthFlags = r.vu();
    if (hasArena) for (let i = 0; i < 10; ++i) ent.scoreboardTanks[i] = r.vi();
    if (hasCamera) ent.respawnLevel = r.vi();
    if (hasCamera) ent.levelbarProgress = r.float();
    if (hasCamera) ent.spawnTick = r.vi();
    if (hasPhysics) ent.absorbtionFactor = r.float();
    if (hasArena) ent.leaderX = r.float();
    if (hasHealth) ent.maxHealth = r.float();
    if (hasStyle) ent.styleFlags = r.vu();
    if (hasBarrel) ent.trapezoidDirection = r.float();
    if (hasPosition) ent.posFlags = r.vu();
    if (hasArena) for (let i = 0; i < 10; ++i) ent.scoreboardNames[i] = r.stringNT();
    if (hasCamera) ent.cameraScore = r.float();
    if (hasTeam) ent.mothershipY = r.float();
    if (hasArena) for (let i = 0; i < 10; ++i) ent.scoreboardSuffixes[i] = r.stringNT();
    if (hasName) ent.nameFlags = r.vu();
    if (hasCamera) ent.movementSpeed = r.float();
    if (hasArena) ent.leaderY = r.float();
    if (hasArena) ent.bottomY = r.float();
    if (hasRelations) ent.teamKey = r.entid();
    if (hasCamera) ent.level = r.vi();
    if (hasTeam) ent.teamColor = r.vu();
    if (hasCamera) ent.fov = r.float();
    if (hasCamera) for (let i = 0; i < 8; ++i) ent.statLimits[i] = r.vi();
    if (hasArena) ent.leftX = r.float();
    if (hasArena) for (let i = 0; i < 10; ++i) ent.scoreboardScores[i] = r.float();
    if (hasCamera) for (let i = 0; i < 8; ++i) ent.statLevels[i] = r.vi();
    if (hasCamera) ent.tankOverride = r.stringNT();
    if (hasCamera) ent.tank = r.vi();
    if (hasStyle) ent.borderWidth = r.float64Precision();
    if (hasCamera) ent.deathTick = r.vi();
    if (hasPhysics) ent.width = r.float();
    if (hasCamera) ent.statsAvailable = r.vi();
    if (hasBarrel) ent.barrelFlags = r.vu();
    if (hasCamera) ent.levelbarMax = r.float();
    if (hasName) ent.name = r.stringNT();
    if (hasRelations) ent.ownerKey = r.entid();
    if (hasHealth) ent.health = r.float();
    if (hasCamera) ent.cameraY = r.float();
    if (hasStyle) ent.opacity = r.float();
    if (hasBarrel) ent.reloadTime = r.float();
    if (hasCamera) for (let i = 0; i < 8; ++i) ent.statNames[i] = r.stringNT();
    if (hasCamera) ent.cameraX = r.float();
    if (hasTeam) ent.mothershipX = r.float();
    if (hasCamera) ent.unusedClientId = r.vu();
    if (hasRelations) ent.parentKey = r.entid();
    if (hasStyle) ent.zIndex = r.vu();
    if (hasCamera) ent.cameraFlags = r.vu();
    if (hasArena) ent.rightX = r.float();
    if (hasPhysics) ent.pushFactor = r.float();
    if (hasPhysics) ent.physFlags = r.vu();
    if (hasArena) ent.scoreboardAmount = r.vu();
    if (hasArena) ent.ticksUntilStart = r.float();
    if (hasArena) ent.topY = r.float();
    if (hasScore) ent.score = r.float();

    ent.initInterp(now);
    if (ent.styleFlags & StyleFlags.cell) {
        const origin = state.cellOrigins.get((ent.styleFlags >>> 12) - 1);
        if (origin && origin.ownerKey === ent.ownerKey) {
            ent.division = origin;
            ent.ixPrev = origin.x;
            ent.iyPrev = origin.y;
        }
    }
}

function decodeUpdate(r: PacketReader, ent: ClientEntity, tick: number, now: number): void {
    ent.lastUpdatedTick = tick;
    let at = -1;
    while (true) {
        const delta = r.vu() ^ 1;
        if (delta === 0) break;
        at += delta;

        switch (at) {
            case 0:
                ent.updateY(r.vi(), now);
                break;
            case 1:
                ent.updateX(r.vi(), now);
                break;
            case 2:
                ent.updateAngle(r.float64Precision(), now);
                break;
            case 3:
                ent.updateSize(r.float(), now);
                break;
            case 4:
                ent.playerKey = r.entid();
                break;
            case 5:
                ent.arenaFlags = r.vu();
                break;
            case 6:
                ent.color = r.vu();
                break;
            case 7: {
                let idx = -1;
                while (true) {
                    const d = r.vu() ^ 1;
                    if (d === 0) break;
                    idx += d;
                    const v = r.vu();
                    if (idx < 10) ent.scoreboardColors[idx] = v;
                }
                break;
            }
            case 8:
                ent.killedBy = r.stringNT();
                break;
            case 9:
                ent.playersNeeded = r.vi();
                break;
            case 10:
                ent.sides = r.vu();
                break;
            case 11:
                ent.teamFlags = r.vu();
                break;
            case 12:
                ent.updateHealthFlags(r.vu(), now);
                break;
            case 13: {
                let idx = -1;
                while (true) {
                    const d = r.vu() ^ 1;
                    if (d === 0) break;
                    idx += d;
                    const v = r.vi();
                    if (idx < 10) ent.scoreboardTanks[idx] = v;
                }
                break;
            }
            case 14:
                ent.respawnLevel = r.vi();
                break;
            case 15:
                ent.levelbarProgress = r.float();
                break;
            case 16:
                ent.spawnTick = r.vi();
                break;
            case 17:
                ent.absorbtionFactor = r.float();
                break;
            case 18:
                ent.leaderX = r.float();
                break;
            case 19:
                ent.updateMaxHealth(r.float(), now);
                break;
            case 20: {
                const nextFlags = r.vu();
                if (
                    ((nextFlags ^ ent.styleFlags) & StyleFlags.hasBeenDamaged) !== 0 &&
                    (nextFlags & StyleFlags.hasNoDmgIndicator) === 0
                ) {
                    ent.lastDamageMs = now;
                }
                if (
                    (ent.styleFlags & StyleFlags.isFlashing) === 0 &&
                    (nextFlags & StyleFlags.isFlashing) !== 0
                ) {
                    ent.flashStartMs = now;
                }
                ent.styleFlags = nextFlags;
                break;
            }
            case 21:
                // !Example:exampleTest (unused)
                r.vi();
                break;
            case 22:
                ent.trapezoidDirection = r.float();
                break;
            case 23:
                ent.posFlags = r.vu();
                break;
            case 24: {
                let idx = -1;
                while (true) {
                    const d = r.vu() ^ 1;
                    if (d === 0) break;
                    idx += d;
                    const v = r.stringNT();
                    if (idx < 10) ent.scoreboardNames[idx] = v;
                }
                break;
            }
            case 25:
                ent.cameraScore = r.float();
                break;
            case 26:
                ent.mothershipY = r.float();
                break;
            case 27: {
                let idx = -1;
                while (true) {
                    const d = r.vu() ^ 1;
                    if (d === 0) break;
                    idx += d;
                    const v = r.stringNT();
                    if (idx < 10) ent.scoreboardSuffixes[idx] = v;
                }
                break;
            }
            case 28:
                ent.nameFlags = r.vu();
                break;
            case 29:
                ent.movementSpeed = r.float();
                break;
            case 30:
                ent.leaderY = r.float();
                break;
            case 31:
                ent.bottomY = r.float();
                break;
            case 32:
                ent.teamKey = r.entid();
                break;
            case 33:
                ent.level = r.vi();
                break;
            case 34:
                ent.teamColor = r.vu();
                break;
            case 35:
                ent.fov = r.float();
                break;
            case 36: {
                let idx = -1;
                while (true) {
                    const d = r.vu() ^ 1;
                    if (d === 0) break;
                    idx += d;
                    const v = r.vi();
                    if (idx < 8) ent.statLimits[idx] = v;
                }
                break;
            }
            case 37:
                ent.leftX = r.float();
                break;
            case 38: {
                // Note: UpcreateCompiler.TEMPLATE encodes scoreboardScores as vi() on updates (float() on creation)
                let idx = -1;
                while (true) {
                    const d = r.vu() ^ 1;
                    if (d === 0) break;
                    idx += d;
                    const v = r.vi();
                    if (idx < 10) ent.scoreboardScores[idx] = v;
                }
                break;
            }
            case 39: {
                let idx = -1;
                while (true) {
                    const d = r.vu() ^ 1;
                    if (d === 0) break;
                    idx += d;
                    const v = r.vi();
                    if (idx < 8) ent.statLevels[idx] = v;
                }
                break;
            }
            case 40:
                ent.tankOverride = r.stringNT();
                break;
            case 41:
                ent.tank = r.vi();
                break;
            case 42:
                ent.updateBorderWidth(r.float64Precision(), now);
                break;
            case 43:
                ent.deathTick = r.vi();
                break;
            case 44:
                ent.updateWidth(r.float(), now);
                break;
            case 45:
                ent.statsAvailable = r.vi();
                break;
            case 46: {
                const nextFlags = r.vu();
                if (((nextFlags ^ ent.barrelFlags) & BarrelFlags.hasShot) !== 0) {
                    ent.lastShotMs = now;
                }
                ent.barrelFlags = nextFlags;
                break;
            }
            case 47:
                ent.levelbarMax = r.float();
                break;
            case 48:
                ent.name = r.stringNT();
                break;
            case 49:
                ent.ownerKey = r.entid();
                break;
            case 50:
                ent.updateHealth(r.float(), now);
                break;
            case 51:
                ent.cameraY = r.float();
                break;
            case 52:
                ent.updateOpacity(r.float(), now);
                break;
            case 53:
                ent.reloadTime = r.float();
                break;
            case 54: {
                let idx = -1;
                while (true) {
                    const d = r.vu() ^ 1;
                    if (d === 0) break;
                    idx += d;
                    const v = r.stringNT();
                    if (idx < 8) ent.statNames[idx] = v;
                }
                break;
            }
            case 55:
                ent.cameraX = r.float();
                break;
            case 56:
                ent.mothershipX = r.float();
                break;
            case 57:
                ent.unusedClientId = r.vu();
                break;
            case 58:
                ent.parentKey = r.entid();
                break;
            case 59:
                ent.zIndex = r.vu();
                break;
            case 60:
                ent.cameraFlags = r.vu();
                break;
            case 61:
                ent.rightX = r.float();
                break;
            case 62:
                ent.pushFactor = r.float();
                break;
            case 63:
                ent.physFlags = r.vu();
                break;
            case 64:
                ent.scoreboardAmount = r.vu();
                break;
            case 65:
                ent.ticksUntilStart = r.float();
                break;
            case 66:
                ent.topY = r.float();
                break;
            case 67:
                ent.updateScore(r.float(), now);
                break;
            default:
                throw new Error(`Unknown update field index ${at} at byte ${r.at}`);
        }
    }
}

/**
 * Decodes a single clientbound WebSocket binary packet into WorldState.
 */
export function decodePacket(
    bytes: Uint8Array,
    state: WorldState,
    now: number,
    callbacks?: DecodeCallbacks
): number {
    if (bytes.byteLength === 0) return -1;
    const t0 = now;
    const r = sharedReader.reset(bytes);
    const header = r.u8();
    state.lastPacketBytes = bytes.byteLength;
    state.packetsReceived++;

    switch (header) {
        case ClientBound.Update: {
            const tick = r.vu();
            const prevTick = state.tick;
            if (state.lastUpdateTime > 0 && tick > prevTick) {
                const dt = now - state.lastUpdateTime;
                const expectedMs = (tick - prevTick) * 40;
                const jitter = Math.abs(dt - expectedMs);
                if (jitter < 150) {
                    state.arrivalJitterMs = state.arrivalJitterMs * 0.9 + jitter * 0.1;
                }
                const perTick = dt / (tick - prevTick);
                if (perTick >= 15 && perTick <= 120) {
                    state.tickIntervalMs = state.tickIntervalMs * 0.85 + perTick * 0.15;
                }
            }
            state.prevUpdateTime = state.lastUpdateTime || now - 40;
            state.lastUpdateTime = now;
            state.tick = tick;
            if (state.cellOrigins.size) state.cellOrigins.clear();

            const deleteCount = r.vu();
            for (let i = 0; i < deleteCount; ++i) {
                const key = r.entid();
                if (key !== 0) state.deleteEntity(key);
            }

            const upcreateCount = r.vu();
            for (let i = 0; i < upcreateCount; ++i) {
                const key = r.entid();
                const isCreate = r.u8();
                if (isCreate === 1) {
                    decodeCreation(r, key, state, tick, now);
                } else {
                    const isUpdate = r.u8();
                    if (isUpdate === 1) {
                        const ent = state.entities.get(key);
                        if (!ent) {
                            throw new Error(`Update for missing entity key=${key} (id=${key & 0xffff})`);
                        }
                        decodeUpdate(r, ent, tick, now);
                    }
                }
            }

            if (typeof performance !== "undefined") {
                state.lastDecodeUs = (performance.now() - t0) * 1000;
            }
            callbacks?.onUpdate?.(tick);
            break;
        }
        case ClientBound.OutdatedClient: {
            const expected = r.stringNT();
            state.outdatedHash = expected;
            callbacks?.onOutdated?.(expected);
            break;
        }
        case ClientBound.Notification: {
            const text = r.stringNT();
            const color = r.u32();
            const durationMs = r.float();
            const id = r.stringNT();
            if (callbacks?.onCommandReply && (id.startsWith("cmd-callback") || id.startsWith("bot-model-") || COMMAND_REPLY_IDS.has(id))) {
                callbacks.onCommandReply(text, color);
            } else state.pushNotification(text, color, durationMs, id, now);
            break;
        }
        case ClientBound.ServerInfo: {
            const gamemode = r.stringNT();
            const host = r.stringNT();
            state.serverGamemode = gamemode;
            state.serverHost = host;
            callbacks?.onServerInfo?.(gamemode, host);
            break;
        }
        case ClientBound.Ping: {
            callbacks?.onPing?.(now);
            break;
        }
        case ClientBound.Accept: {
            const level = r.vi();
            state.permissionLevel = level;
            state.accepted = true;
            callbacks?.onAccept?.(level);
            break;
        }
        case ClientBound.Achievement: {
            const count = r.vu();
            // Repeated hashes can be separate increments of a counter, even within one packet.
            const hashes: string[] = [];
            for (let i = 0; i < count && r.at < r.length; ++i) hashes.push(r.stringNT());
            callbacks?.onAchievementProgress?.(hashes);
            break;
        }
        case ClientBound.PlayerCount: {
            state.globalPlayerCount = r.vu();
            break;
        }
        case ClientBound.InvalidParty:
        case ClientBound.PartyCode:
        case ClientBound.ProofOfWork:
        case ClientBound.Compressed:
            // Unused by diepcustom server
            break;
    }

    return header;
}
