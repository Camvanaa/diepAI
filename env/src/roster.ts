import TankDefinitions from "../../diepcustom/src/Const/TankDefinitions.json";

/** Stat index order used by the engine: Move, Reload, Damage, Penetration/Health, Speed, Body, MaxHP, Regen. */
export const STAT_COUNT = 8;
export const STAT_POINTS_LV45 = 33;

/** The bot's build: 02377707 in in-game key order (1 = regen … 8 = movement), stored in engine order. */
export const AGENT_BUILD = [7, 0, 7, 7, 7, 3, 2, 0];
export const AGENT_TANK = "Overlord";

export type Ctrl = "idle" | "wander" | "flee" | "gunner" | "brawler" | "sniper" | "drone" | "rammer" | "smasher" | "trapper" | "external";
/**
 * retreat = runs off the agent's screen to heal when hurt, edge = sniper fighting from just outside it,
 * hidden = edge sniper that starts off the agent's screen and has full movement speed, so the agent
 * cannot simply run it down and has to find it by its bullets, far = hidden Predator sniping from as far
 * as its zoom lets it see (players beat the bot that way), working round to above or below the agent.
 * push / feint = the paired drone-lane Overlords (addAmbushScenarios): the same opening (off the agent's
 * screen, drones sent down a lane with right click), then the body comes straight back down that lane or
 * changes lane off screen while the drones stay on the old one.
 */
export type Tactic = "retreat" | "edge" | "hidden" | "far" | "push" | "feint";
/** gun = ranged bullet/drone/trap stats, brawl = bullet wall with 0 bullet speed, ram = health/body/movement. */
export type Style = "gun" | "brawl" | "ram";

export interface OpponentSpec {
    name: string;
    tank: string;
    tankId: number;
    ctrl: Ctrl;
    skill: [number, number];
    group: string;
    /** Scenario entry: the agent always starts pinned in a corner and the opponent always herds. */
    corner?: boolean;
    /** Scenario entry: the opponent always uses this tactic. */
    tactic?: Tactic;
    /** Smallest arena side for this entry (0 = the usual random size). */
    minArena?: number;
    /** push / feint: the held-out parameter set (evaluation only, never trained on). */
    heldOut?: boolean;
}

const defs = TankDefinitions as unknown as ({ id: number; name: string; stats: { name: string; max: number }[] } | null)[];

export const TANK_ID: Record<string, number> = {};
for (const def of defs) if (def) TANK_ID[def.name] = def.id;

export function tankId(name: string): number {
    const id = TANK_ID[name];
    if (id === undefined) throw new Error(`unknown tank ${name}`);
    return id;
}

export function statLimits(id: number): number[] {
    const def = defs.find((d) => d && d.id === id);
    if (!def) throw new Error(`unknown tank id ${id}`);
    return def.stats.map((s) => s.max);
}

/**
 * Community builds in the usual notation (in-game key order: regen / max health / body damage /
 * bullet speed / penetration / damage / reload / movement; Smasher-type tanks list regen / health /
 * body / movement). Collected 2026-11 from the diep.io wiki "Builds" page (diepio.fandom.com/wiki/Builds),
 * the archived official wiki (diepio-archive.fandom.com/wiki/Builds) and r/Diepio threads.
 */
const COMMUNITY: Record<string, Partial<Record<Style, string[]>>> = {
    "Penta Shot": {
        gun: ["0/0/0/7/7/7/7/5", "2/3/0/7/7/7/7/0", "1/2/1/7/7/7/7/1", "0/0/0/5/7/7/7/7", "2/3/2/5/7/7/7/0", "2/2/0/7/7/7/7/1"],
        brawl: ["0/6/6/0/7/7/7/0", "1/1/0/3/7/7/7/7"],
    },
    "Spread Shot": { gun: ["0/0/0/6/7/7/7/6", "2/0/0/7/7/7/7/3", "0/0/0/5/7/7/7/7"], brawl: ["0/2/3/0/7/7/7/7", "1/4/0/2/7/7/7/5"] },
    "Triplet": { gun: ["0/0/0/7/7/7/7/5", "0/0/0/6/7/7/7/6", "2/3/0/7/7/7/7/0", "4/1/2/5/7/7/7/0", "3/2/0/6/7/7/7/1"], brawl: ["3/2/0/0/7/7/7/7"] },
    "Octo Tank": {
        gun: ["0/0/0/7/7/7/7/5", "2/0/0/7/7/7/7/3", "0/0/0/6/7/7/7/6", "2/3/0/7/7/7/7/0"],
        brawl: ["0/2/3/0/7/7/7/7", "2/3/0/0/7/7/7/7", "0/5/0/1/7/7/6/7"],
    },
    "Triple Twin": { gun: ["2/3/0/7/7/7/7/0", "0/5/0/7/7/7/7/0", "1/0/0/7/7/7/7/4", "0/0/0/6/7/6/7/7"], brawl: ["1/3/1/0/7/7/7/7", "2/0/0/3/7/7/7/7"] },
    "Sprayer": { gun: ["3/2/0/7/7/7/7/0", "2/1/0/7/7/7/7/2", "0/0/0/6/7/7/7/6", "2/3/0/5/7/7/6/3", "0/3/0/6/7/7/7/3"] },
    "Gunner": { gun: ["3/3/0/7/7/6/7/0", "0/0/0/7/7/7/7/5", "2/3/0/7/7/7/7/0"] },
    "Auto Gunner": { gun: ["3/2/0/7/7/7/7/0", "0/0/0/7/7/7/6/6", "4/3/0/5/7/7/7/0", "0/0/0/7/7/7/7/5"] },
    "Annihilator": { gun: ["0/0/0/7/7/7/7/5", "0/2/3/7/7/7/0/7", "0/0/0/7/7/7/6/6", "4/4/0/7/7/7/4/0"], ram: ["5/7/7/0/0/0/7/7"] },
    "Destroyer": { gun: ["4/3/0/7/7/7/0/5", "0/0/0/7/7/7/7/5", "2/3/0/7/7/7/7/0"], ram: ["7/7/7/0/0/0/5/7"] },
    "Hybrid": { gun: ["4/1/2/7/7/7/5/0", "0/4/0/7/7/7/4/4", "0/3/2/7/7/7/0/7", "0/0/0/7/7/7/7/5", "1/2/0/7/7/7/7/2"] },
    "Triple Shot": { gun: ["0/0/0/7/7/7/7/5", "2/3/0/7/7/7/7/0"], brawl: ["1/2/0/2/7/7/7/7"] },
    "Rocketeer": { gun: ["0/2/3/7/7/7/7/0", "0/0/0/5/7/7/7/7", "0/5/0/0/7/7/7/7", "4/4/0/0/7/7/7/4"] },
    "Skimmer": { gun: ["0/3/2/6/7/7/7/1", "0/0/0/5/7/7/7/7", "0/2/0/5/7/7/7/5"] },
    "Ranger": { gun: ["1/1/0/7/6/6/6/6", "0/0/0/7/7/7/7/5", "3/1/3/7/7/7/5/0", "2/1/2/7/7/7/0/7", "3/2/0/7/7/7/2/5"] },
    "Stalker": { gun: ["1/0/2/7/7/7/7/2", "3/2/0/7/7/7/7/0", "0/0/0/7/7/7/7/5"] },
    "Predator": { gun: ["0/2/0/7/7/7/7/3", "0/1/0/6/7/7/7/5", "2/1/2/7/7/7/7/0", "4/4/0/7/7/7/0/4"] },
    "Streamliner": { gun: ["0/0/0/7/6/7/7/6", "0/0/2/7/7/7/7/3", "1/0/0/7/7/7/7/4", "0/0/0/6/7/7/6/7", "2/2/0/7/7/7/6/2"] },
    "Overlord": { gun: ["0/0/0/7/7/7/5/7", "0/2/3/7/7/7/0/7", "2/3/0/7/7/7/0/7", "3/2/0/7/7/7/0/7", "0/5/0/7/7/7/0/7", "0/0/0/7/7/7/7/5"] },
    "Necromancer": { gun: ["0/0/0/7/7/7/6/6", "0/0/0/7/7/7/5/7", "0/2/0/7/7/7/6/4", "2/0/2/7/7/7/7/1"] },
    "Manager": { gun: ["3/2/0/7/7/7/0/7", "1/6/0/7/7/7/0/5", "3/0/2/7/7/7/0/7", "0/0/0/7/7/7/5/7"] },
    "Factory": { gun: ["0/0/0/7/7/7/7/5", "0/0/0/6/7/7/7/6", "0/1/2/7/7/7/7/2", "0/4/0/7/7/7/5/3", "0/0/0/7/7/7/5/7"] },
    "Battleship": { gun: ["0/0/0/7/7/7/7/5", "0/0/0/5/7/7/7/7", "2/3/0/7/7/7/0/7", "0/0/0/7/7/7/6/6"] },
    "Overtrapper": { gun: ["3/1/3/5/7/7/7/0", "1/2/2/7/7/7/0/7", "2/3/0/5/7/7/7/2", "1/2/0/7/7/7/7/2"] },
    "Overseer": { gun: ["0/0/0/7/7/7/5/7", "0/2/3/7/7/7/0/7", "2/3/0/7/7/7/0/7"] },
    "Booster": { ram: ["5/7/7/0/0/0/7/7", "7/7/7/0/0/0/5/7", "7/7/7/0/0/0/6/6", "7/7/7/0/2/0/3/7"], brawl: ["0/5/0/0/7/7/7/7", "0/3/0/2/7/7/7/7"] },
    "Fighter": { ram: ["7/7/7/0/0/0/7/5"], gun: ["0/0/0/5/7/7/7/7", "2/2/0/5/7/7/7/3"], brawl: ["0/2/3/0/7/7/7/7", "0/1/2/2/7/7/7/7", "0/3/4/0/7/7/7/5"] },
    "Tri-Angle": { ram: ["5/7/7/0/0/0/7/7", "0/7/7/0/3/2/7/7"], gun: ["3/2/0/7/7/7/7/0"], brawl: ["0/7/5/0/7/7/7/0"] },
    "Smasher": { ram: ["3/10/10/10", "6/7/10/10", "10/10/10/3"] },
    "Spike": { ram: ["3/10/10/10", "5/9/9/10", "6/10/10/7"] },
    "Auto Smasher": { ram: ["3/10/10/0/0/0/0/10", "5/9/10/9"] },
    "Landmine": { ram: ["3/10/10/10", "5/10/10/8", "5/8/10/10", "10/10/10/3", "7/8/8/10"] },
    "Mega Trapper": { gun: ["0/5/5/7/7/7/0/2", "4/1/0/7/7/7/7/0", "0/2/3/7/7/7/0/7"] },
    "Tri-Trapper": { gun: ["3/4/5/0/7/7/7/0", "7/5/0/0/7/7/7/0", "6/6/0/0/7/7/7/0", "0/0/0/6/7/7/7/6", "4/4/0/4/7/7/7/0"] },
    "Gunner Trapper": { gun: ["0/2/3/7/7/7/7/0", "0/0/0/7/7/7/7/5", "2/5/0/5/7/7/7/0", "2/3/0/6/7/7/6/2"] },
    "Auto Trapper": { gun: ["0/3/0/5/7/7/7/4", "2/5/0/5/7/7/7/0", "3/3/0/6/7/7/7/0", "1/1/0/3/7/7/7/7"] },
};

/** Used for tanks/styles without a community entry. */
const FALLBACK: Record<Style, string[]> = {
    gun: ["0/0/0/7/7/7/7/5", "2/3/0/7/7/7/7/0", "0/0/0/5/7/7/7/7", "0/2/3/7/7/7/0/7"],
    brawl: ["0/2/3/0/7/7/7/7", "2/3/0/0/7/7/7/7"],
    ram: ["5/7/7/0/0/0/7/7", "7/7/7/0/0/0/5/7"],
};

/** "0/2/3/7/7/7/0/7" (or Smasher-style "3/10/10/10") in key order -> engine order. */
export function parseKeyBuild(text: string): number[] {
    let keys = text.split("/").map((s) => parseInt(s, 10) || 0);
    if (keys.length === 4) keys = [keys[0], keys[1], keys[2], 0, 0, 0, 0, keys[3]];
    if (keys.length !== STAT_COUNT) throw new Error(`bad build ${text}`);
    return keys.reverse();
}

export function styleOf(ctrl: Ctrl): Style {
    if (ctrl === "rammer" || ctrl === "smasher") return "ram";
    if (ctrl === "brawler") return "brawl";
    return "gun";
}

/** Community builds available for a tank and play style (key-order strings). */
export function communityBuilds(tank: string, style: Style): string[] {
    return COMMUNITY[tank]?.[style] ?? [];
}

/** The first community build listed for a tank (its first listed style), else the gun fallback (key order). */
export function primaryKeyBuild(tank: string): string {
    const styles = COMMUNITY[tank];
    const first = styles ? Object.values(styles).find((b) => b && b.length) : undefined;
    return first ? first[0] : FALLBACK.gun[0];
}

function randInt(n: number) {
    return Math.floor(Math.random() * n);
}

/**
 * Picks a community build for the opponent's tank and style (fallback templates otherwise),
 * sometimes moves a point or two, then fits it to the tank's stat limits and 33 points.
 */
export function makeBuild(spec: OpponentSpec): number[] {
    if (spec.ctrl === "external") return AGENT_BUILD.slice();
    const limits = statLimits(spec.tankId);
    const style = styleOf(spec.ctrl);
    const smasherType = limits[1] === 0 && limits[2] === 0;
    let options = communityBuilds(spec.tank, style);
    if (!options.length) options = Object.values(COMMUNITY[spec.tank] ?? {})[0] ?? [];
    if (!options.length) options = smasherType ? ["3/10/10/10"] : FALLBACK[style];
    const build = parseKeyBuild(options[randInt(options.length)]);
    if (Math.random() < 0.25) {
        for (let k = 1 + randInt(2); k > 0; --k) {
            const from = randInt(STAT_COUNT);
            const to = randInt(STAT_COUNT);
            if (build[from] > 0 && build[to] < limits[to]) {
                build[from]--;
                build[to]++;
            }
        }
    }
    for (let i = 0; i < STAT_COUNT; ++i) build[i] = Math.max(0, Math.min(build[i], limits[i]));
    if (spec.tactic === "hidden" || spec.tactic === "far") {
        // Full movement speed (engine index 0), paid for with regen, health, body, then penetration and reload.
        for (const from of [7, 6, 5, 3, 1]) {
            while (build[0] < limits[0] && build[from] > 0) {
                build[from]--;
                build[0]++;
            }
        }
    }
    const budget = Math.min(STAT_POINTS_LV45, limits.reduce((a, b) => a + b, 0));
    let total = build.reduce((a, b) => a + b, 0);
    for (let guard = 0; total < budget && guard < 1000; ++guard) {
        const i = randInt(STAT_COUNT);
        if (build[i] < limits[i]) {
            build[i]++;
            total++;
        }
    }
    for (let guard = 0; total > budget && guard < 1000; ++guard) {
        const i = randInt(STAT_COUNT);
        if (build[i] > 0) {
            build[i]--;
            total--;
        }
    }
    return build;
}

const GROUPS: [string, Ctrl, string[]][] = [
    ["gunner", "gunner", ["Penta Shot", "Spread Shot", "Triplet", "Octo Tank", "Triple Twin", "Sprayer", "Gunner", "Auto Gunner", "Annihilator", "Destroyer", "Hybrid", "Triple Shot", "Rocketeer", "Skimmer"]],
    ["sniper", "sniper", ["Ranger", "Stalker", "Predator", "Streamliner"]],
    ["drone", "drone", ["Overlord", "Necromancer", "Manager", "Factory", "Battleship", "Overtrapper", "Overseer"]],
    ["rammer", "rammer", ["Booster", "Fighter", "Tri-Angle"]],
    ["smasher", "smasher", ["Smasher", "Spike", "Auto Smasher", "Landmine"]],
    ["trapper", "trapper", ["Mega Trapper", "Tri-Trapper", "Gunner Trapper", "Auto Trapper"]],
];

/** Second play styles that the community builds support (appended so older roster ids stay valid). */
const EXTRA_STYLES: [string, Ctrl, string[]][] = [
    ["brawler", "brawler", ["Penta Shot", "Spread Shot", "Triplet", "Octo Tank", "Triple Twin", "Triple Shot", "Fighter", "Booster", "Tri-Angle"]],
    ["rammer", "rammer", ["Annihilator", "Destroyer"]],
    ["gunner", "gunner", ["Fighter", "Tri-Angle"]],
];

function spec(name: string, tank: string, ctrl: Ctrl, skill: [number, number], group: string): OpponentSpec {
    return { name, tank, tankId: tankId(tank), ctrl, skill, group };
}

/**
 * Opponent table shared with the Python learner (sent in the worker handshake). Index = opponent id.
 * Only append: checkpoints keep per-index opponent statistics, and the enemy tank slots below follow
 * the order in which tanks first appear here.
 */
export const ROSTER: OpponentSpec[] = [
    spec("idle:Tank", "Tank", "idle", [0, 0], "dummy"),
    spec("idle:Overlord", "Overlord", "idle", [0, 0], "dummy"),
    spec("wander:Penta Shot", "Penta Shot", "wander", [0, 0], "dummy"),
    spec("wander:Overlord", "Overlord", "wander", [0, 0], "dummy"),
    spec("flee:Booster", "Booster", "flee", [0, 1], "dummy"),
    spec("flee:Overlord", "Overlord", "flee", [0, 1], "dummy"),
];
for (const [group, ctrl, tanks] of GROUPS) {
    for (const tank of tanks) {
        ROSTER.push(spec(`${ctrl}-lo:${tank}`, tank, ctrl, [0, 0.5], group));
        ROSTER.push(spec(`${ctrl}-hi:${tank}`, tank, ctrl, [0.5, 1], group));
    }
}
ROSTER.push(spec("self:Overlord", AGENT_TANK, "external", [0, 0], "self"));
for (const [group, ctrl, tanks] of EXTRA_STYLES) {
    for (const tank of tanks) {
        ROSTER.push(spec(`${ctrl}-lo:${tank}`, tank, ctrl, [0, 0.5], group));
        ROSTER.push(spec(`${ctrl}-hi:${tank}`, tank, ctrl, [0.5, 1], group));
    }
}

/**
 * Pinned-in-a-corner scenarios as their own entries, so the win-rate-based opponent sampler keeps
 * replaying them until the agent learns to get out (random corner starts alone were too rare).
 */
const CORNER_SCENARIOS: [Ctrl, string[]][] = [
    ["gunner", ["Penta Shot", "Spread Shot", "Triplet", "Octo Tank", "Triple Shot"]],
    ["brawler", ["Penta Shot", "Spread Shot", "Octo Tank"]],
    ["drone", ["Overlord"]],
];
for (const [ctrl, tanks] of CORNER_SCENARIOS) {
    for (const tank of tanks) ROSTER.push({ ...spec(`corner-${ctrl}:${tank}`, tank, ctrl, [0.5, 1], "corner"), corner: true });
}

/**
 * Off-screen scenarios, so the agent learns to chase with right click: opponents that run off its
 * screen to heal and snipers that fight from just outside it. Big arenas, where there is room to hide.
 */
const CHASE_SCENARIOS: [Tactic, Ctrl, string[]][] = [
    ["retreat", "gunner", ["Penta Shot", "Triplet", "Spread Shot", "Octo Tank", "Fighter", "Tri-Angle"]],
    ["retreat", "drone", ["Overlord"]],
    ["edge", "sniper", ["Ranger", "Stalker", "Predator", "Streamliner"]],
];
for (const [tactic, ctrl, tanks] of CHASE_SCENARIOS) {
    for (const tank of tanks) ROSTER.push({ ...spec(`${tactic}-${ctrl}:${tank}`, tank, ctrl, [0.3, 1], "chase"), tactic, minArena: 4000 });
}

/**
 * Snipers that start off the agent's screen and keep it that way at full speed: only their bullets
 * show where they are (you read the direction they come from and send the drones there). Ranger and
 * Stalker see 1.29x and 1.13x as far as the Overlord; the Predator only 1.06x, but its right-click
 * zoom moves its view 1500 ahead, so it snipes from 1.3-1.6x the distance to the agent's screen edge.
 */
for (const tank of ["Ranger", "Stalker", "Predator"]) {
    ROSTER.push({ ...spec(`hidden-sniper:${tank}`, tank, "sniper", [0.3, 1], "chase"), tactic: "hidden", minArena: 5000 });
}

/**
 * The zoom moves a Predator's view 1500 towards its mouse, so it sees the agent from up to 2.2x the
 * agent's vertical and 1.7x its horizontal view distance, and its bullets fly about 4600: players
 * snipe the bot from there. This one holds 1.6-2.1x (capped by what it can see) and works round to
 * above or below the agent, where the 16:9 screen is shortest.
 */
ROSTER.push({ ...spec("far-sniper:Predator", "Predator", "sniper", [0.5, 1], "chase"), tactic: "far", minArena: 5000 });

/** One-hot slot for the enemy tank class in the observation (48 slots, last one = other). */
export const TANK_SLOTS = 48;
/**
 * Tank classes with their own slot: the 37 in the roster. Slots 37..46 were never used, so obs.ts
 * keeps other features there; tank classes added later fall into "other".
 */
export const NAMED_SLOTS = 37;
const slotOf = new Map<number, number>();
for (const s of ROSTER) if (!slotOf.has(s.tankId) && slotOf.size < NAMED_SLOTS) slotOf.set(s.tankId, slotOf.size);
export function tankSlot(id: number): number {
    return slotOf.get(id) ?? TANK_SLOTS - 1;
}

/** Roster groups of the drone-lane Overlords: trained on (ambush) and held out for evaluation (ambush-x). */
export const AMBUSH_GROUP = "ambush";
export const AMBUSH_HELDOUT_GROUP = "ambush-x";

/**
 * Opt-in (worker DUEL_AMBUSH=1, train/ppo.py --fleet-ambush-drill): appends the paired drone-lane
 * Overlords, so without it the roster, the handshake and every seeded episode stay exactly as before.
 * A push and a feint with the same seed play the same opening (scripted.ts Lane). The held-out pair
 * uses other timings and angles and is never sampled in training.
 */
export function addAmbushScenarios() {
    if (ROSTER.some((s) => s.group === AMBUSH_GROUP)) return;
    for (const heldOut of [false, true]) {
        for (const tactic of ["push", "feint"] as Tactic[]) {
            const name = `ambush-${tactic}${heldOut ? "-x" : ""}:Overlord`;
            ROSTER.push({ ...spec(name, "Overlord", "drone", [0.5, 1], heldOut ? AMBUSH_HELDOUT_GROUP : AMBUSH_GROUP), tactic, minArena: 6000, heldOut });
        }
    }
}
