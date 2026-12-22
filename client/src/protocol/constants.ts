export const BUILD_HASH = "6f59094d60f98fafc14371671d3ff31ef4d75d9e";
export const SERVER_TPS = 25;
export const SERVER_MSPT = 40;
export const STAT_COUNT = 8;

export function computeMagicNum(build: string = BUILD_HASH): number {
    let seed = 1;
    let res = 0;
    let timer = 0;
    for (let i = 0; i < 40; i++) {
        const ch = parseInt(build[i], 16);
        res ^= ((ch << ((seed & 1) << 2)) << (timer << 3));
        timer = (timer + 1) & 3;
        seed ^= +!timer;
    }
    return res >>> 0;
}

export const MAGIC_NUM = computeMagicNum(BUILD_HASH);
export const STAT_XOR = MAGIC_NUM % STAT_COUNT;

export const enum ServerBound {
    Init = 0x0,
    Input = 0x1,
    Spawn = 0x2,
    StatUpgrade = 0x3,
    TankUpgrade = 0x4,
    Ping = 0x5,
    Command = 0x6,
    ExtensionFound = 0x7,
    ToRespawn = 0x8,
    TakeTank = 0x9,
}

export const enum ClientBound {
    Update = 0x0,
    OutdatedClient = 0x1,
    Compressed = 0x2,
    Notification = 0x3,
    ServerInfo = 0x4,
    Ping = 0x5,
    PartyCode = 0x6,
    Accept = 0x7,
    Achievement = 0x8,
    InvalidParty = 0x9,
    PlayerCount = 0xa,
    ProofOfWork = 0xb,
}

export const enum InputFlags {
    leftclick = 1 << 0,
    up = 1 << 1,
    left = 1 << 2,
    down = 1 << 3,
    right = 1 << 4,
    godmode = 1 << 5,
    suicide = 1 << 6,
    rightclick = 1 << 7,
    levelup = 1 << 8,
    gamepad = 1 << 9,
    switchtank = 1 << 10,
    adblock = 1 << 11,
    specialAction = 1 << 12,
    disableAutoTarget = 1 << 13,
}

export const enum ComponentBit {
    Relations = 1 << 0,
    Barrel = 1 << 2,
    Physics = 1 << 3,
    Health = 1 << 4,
    Arena = 1 << 7,
    Name = 1 << 8,
    Camera = 1 << 9,
    Position = 1 << 10,
    Style = 1 << 11,
    Score = 1 << 13,
    Team = 1 << 14,
}

export const enum ArenaFlags {
    noJoining = 1 << 0,
    showsLeaderArrow = 1 << 1,
    hiddenScores = 1 << 2,
    gameReadyStart = 1 << 3,
    canUseCheats = 1 << 4,
}

export const enum TeamFlags {
    hasMothership = 1 << 0,
}

export const enum CameraFlags {
    usesCameraCoords = 1 << 0,
    showingDeathStats = 1 << 1,
    gameWaitingStart = 1 << 2,
}

export const enum StyleFlags {
    isVisible = 1 << 0,
    hasBeenDamaged = 1 << 1,
    isFlashing = 1 << 2,
    renderFirst = 1 << 3,
    isStar = 1 << 4,
    isCachable = 1 << 5,
    showsAboveParent = 1 << 6,
    hasNoDmgIndicator = 1 << 7,
    landmineOutline = 1 << 8,
    stalkerSlowed = 1 << 9,
    starClaim = 1 << 10,
    cell = 1 << 11, // Bits 12–27 hold the dividing cell's ID + 1 on the split tick.
}

export const enum PositionFlags {
    absoluteRotation = 1 << 0,
    canMoveThroughWalls = 1 << 1,
}

export const enum PhysicsFlags {
    isTrapezoid = 1 << 0,
    showsOnMap = 1 << 1,
    doChildrenCollision = 1 << 2,
    noOwnTeamCollision = 1 << 3,
    isSolidWall = 1 << 4,
    onlySameOwnerCollision = 1 << 5,
    isBase = 1 << 6,
    _unknown1 = 1 << 7,
    canEscapeArena = 1 << 8,
}

export const enum BarrelFlags {
    hasShot = 1 << 0,
}

export const enum HealthFlags {
    hiddenHealthbar = 1 << 0,
    alwaysShowHealthbar = 1 << 1,
    // Shared with bot/game/smasher-skills.cjs. Each intensity is one byte.
    spikeEnergy = 1 << 2,
    megaShield = 1 << 3,
    gaugeFill = 0xff << 4,
    landmineWarning = 0xff << 12,
}

export const enum NameFlags {
    hiddenName = 1 << 0,
    highlightedName = 1 << 1,
}

export const enum ColorId {
    Border = 0,
    Barrel = 1,
    Tank = 2,
    TeamBlue = 3,
    TeamRed = 4,
    TeamPurple = 5,
    TeamGreen = 6,
    Shiny = 7,
    EnemySquare = 8,
    EnemyTriangle = 9,
    EnemyPentagon = 10,
    EnemyCrasher = 11,
    Neutral = 12,
    ScoreboardBar = 13,
    Box = 14,
    EnemyTank = 15,
    NecromancerSquare = 16,
    Fallen = 17,
    Black = 18,
    PoisonGlow = 20,
    Ember = 21,
    BlasterCore = 22,
    BlasterSeam = 23,
}

export const DEFAULT_COLORS: Record<number, number> = {
    0: 0x555555,
    1: 0x999999,
    2: 0x00b2e1,
    3: 0x00b2e1,
    4: 0xf14e54,
    5: 0xbf7ff5,
    6: 0x00e16e,
    7: 0x8aff69,
    8: 0xffe869,
    9: 0xfc7677,
    10: 0x768dfc,
    11: 0xf177dd,
    12: 0xffe869,
    13: 0x43ff91,
    14: 0xbbbbbb,
    15: 0xf14e54,
    16: 0xfcc376,
    17: 0xc0c0c0,
    18: 0x000000,
    19: 0xa5f2f3, // Frost (live tank pack)
    [ColorId.PoisonGlow]: 0x95ff2e,
    [ColorId.Ember]: 0xff852e,
    [ColorId.BlasterCore]: 0xd32b34,
    [ColorId.BlasterSeam]: 0x253942,
};

export interface BulletDef {
    type: string;
    sizeRatio: number;
}

export interface BarrelDef {
    angle: number;
    offset: number;
    distance?: number;
    size: number;
    width: number;
    delay: number;
    reload: number;
    recoil: number;
    isTrapezoid: boolean;
    trapezoidDirection: number;
    addon: string | null;
    color?: number;
    bullet?: BulletDef;
}

export interface StatDef {
    name: string;
    max: number;
}

export interface TankDef {
    id: number;
    name: string;
    upgradeMessage: string;
    levelRequirement: number;
    upgrades: number[];
    sandboxOnly?: boolean;
    sandboxUpgrades?: number[];
    flags?: {
        invisibility?: boolean;
        zoomAbility?: boolean;
        devOnly?: boolean;
        displayAsStar?: boolean;
        displayAsTrapezoid?: boolean;
    };
    preAddon: string | null;
    postAddon: string | null;
    autoTurret?: { size: number; speed: number; rangeFactor: number };
    sides: number;
    widthRatio?: number;
    borderWidth?: number;
    baseSizeOverride?: number;
    barrels: BarrelDef[];
    stats: StatDef[];
}

export interface ServerEntry {
    gamemode: string;
    name: string;
}

export interface CommandDef {
    id: string;
    usage?: string;
    description?: string;
    permissionLevel?: number;
    isCheat?: boolean;
}

export interface AchievementDef {
    name: string;
    desc: string;
    hash: string;
    conds?: readonly { type?: string; threshold?: number }[];
}
