import GameServer from "../../diepcustom/src/Game";
import TankBody from "../../diepcustom/src/Entity/Tank/TankBody";
import ObjectEntity from "../../diepcustom/src/Entity/Object";
import Drone from "../../diepcustom/src/Entity/Tank/Projectile/Drone";
import { CameraEntity } from "../../diepcustom/src/Native/Camera";
import { Inputs } from "../../diepcustom/src/Entity/AI";
import { StyleFlags } from "../../diepcustom/src/Const/Enums";
import { DuelArena } from "./arena";
import { AGENT_BUILD, AGENT_TANK, makeBuild, ROSTER, Tactic, tankId } from "./roster";
import { emptyView, encode, newSelfState, OBS_DIM, SelfState, View, viewExtents } from "./obs";
import { applyPointer, FRAMESKIP, moveX, moveY } from "./action";
import { Controller, makeController } from "./scripted";
import { checkFleetCatalog, encodeFleet, FLEET, X_DIM } from "./fleet";
import { BeliefNet, BeliefState, useBelief } from "./beliefnet";

export { FRAMESKIP };
export const DEFAULT_MAX_TICKS = 3000;
const SETTLE_TICKS = 3;
const PARTIAL_HP_CHANCE = 0.3;

export const MIN_ARENA = 2500;
export const MAX_ARENA = 8000;
export const MAX_SHAPES = 100;
const FAR_SPAWN_CHANCE = 0.2;
/** Episodes that start with the agent pinned against a wall or in a corner. */
const CORNER_START_CHANCE = 0.2;
/**
 * Potential-based shaping (Ng et al. 1999), scaled like the damage shaping: -DRONE_POTENTIAL per
 * 1000 units of mean distance from the agent's drones to the enemy (capped at 4000). Off-screen chases
 * get credit while the drones fly out, not only once they hit; optimal play is unchanged.
 */
const DRONE_POTENTIAL = 0.02;
const DRONE_POTENTIAL_CAP = 4000;
/**
 * Aggression index a (observation input, 0..1, random per episode unless fixed): damage dealt counts
 * 1 + a (the enemy healing it back too), damage taken 1 - a / 2, and a win 1 + WIN_BONUS * a while a
 * loss stays -1. Killing quickly comes first, staying alive still matters.
 */
const WIN_BONUS = 0.5;

/** Sandbox sizes for one and two players (2500, 3500), otherwise anything up to MAX_ARENA. */
function randomArenaSize(min = 0) {
    if (min > 0) return 100 * Math.round(min / 100 + Math.random() * (MAX_ARENA - min) / 100);
    const r = Math.random();
    if (r < 0.25) return 2500;
    if (r < 0.4) return 3500;
    return 100 * Math.round(MIN_ARENA / 100 + Math.random() * (MAX_ARENA - MIN_ARENA) / 100);
}

/** Sandbox shape density (12.5 shapes per 2500 x 2500), capped at MAX_SHAPES. */
export function sandboxShapes(size: number) {
    return Math.min(MAX_SHAPES, Math.floor(12.5 * (size / 2500) ** 2));
}

export const enum Done {
    No = 0,
    Terminal = 1,
    Truncated = 2,
}

export interface EpisodeInfo {
    opp: number;
    /** +1 win, -1 loss, 0 draw or timeout */
    outcome: number;
    ticks: number;
    dealt: number;
    taken: number;
    hp0: number;
    hp1: number;
    /** Fleet mode: catalog classes of the learner and of the opponent (-1 = not a fleet tank). */
    cls0?: number;
    cls1?: number;
}

class Side {
    public tank: TankBody | null = null;
    public ctrl: Controller | null = null;
    public external = false;
    public st: SelfState = newSelfState();
    public move = 0;
    public view: View | null = null;
    public hpPrev = 0;
    public maxHp = 1;
    public dealt = 0;
    public taken = 0;
    /** Fleet catalog class (env/src/fleet.ts), -1 = the usual Overlord / roster tank. */
    public cls = -1;
}

function isDead(t: TankBody | null) {
    return !t || t.hash === 0 || t.deletionAnimation !== null || t.healthData.values.health <= 0;
}

const OL_ID = tankId("Overlord");

export class Duel {
    public game: GameServer;
    public arena: DuelArena;
    public sides: [Side, Side] = [new Side(), new Side()];
    public opp = 0;
    public maxTicks = DEFAULT_MAX_TICKS;
    public shapingWeight = 1;
    public cornerChance = CORNER_START_CHANCE;
    /** Chance of each tank to start an episode with 35-100% health (worker DUEL_PARTIAL_HP, ppo.py --partial-hp-chance). */
    public partialHpChance = PARTIAL_HP_CHANCE;
    /** Arena side length for every episode (tools), 0 = random. */
    public fixedArena = 0;
    /** Aggression index of both sides for every episode (tools), < 0 = random. */
    public fixedAggression = -1;
    /**
     * Fleet mode (env/src/fleet.ts): the learner and a self-play opponent play the catalog classes given
     * to reset(), observations are OBS_DIM + X_DIM long and button 3 holds left and right together.
     * Off, everything is as before (Overlord learner, OBS_DIM observations).
     */
    public fleet = false;
    /**
     * Learned enemy position (env/src/beliefnet.ts, worker BELIEF=file.dbel): on the sides set in beliefSides it
     * replaces the hand-made belief of an Overlord (it was trained on Overlord observations); otherwise, and
     * when unset, observations are as before.
     */
    public belief: BeliefNet | null = null;
    public beliefSides: [boolean, boolean] = [false, false];
    /**
     * Experiment only (worker BELIEF_ORACLE, a learned-position side): there the learned estimate is moved towards
     * the enemy's true position and velocity before it is used, truth + beliefOracleScale * (estimate - truth), so 0
     * is exact and 0.5 halves every error. The network's own memory keeps its unchanged estimate. -1 = off.
     */
    public beliefOracle = -1;
    public beliefOracleScale = 0;
    /** Experiment only: if set, gate on an actual last sighting, not projectile-derived memory age. */
    public beliefOracleMinUnseenTicks = 0;
    public beliefOraclePositionOnly = false;
    /** Experiment only (worker BELIEF_SIDE1, A/B of two learned positions): side 1 uses this one instead. */
    public belief1: BeliefNet | null = null;
    private beliefMem: [BeliefState, BeliefState] | null = null;
    private startTick = 0;
    private potential = 0;

    public constructor() {
        this.game = new GameServer(DuelArena as any, "duel");
        clearInterval((this.game as any)._tickInterval);
        this.arena = this.game.arena as DuelArena;
    }

    private tickGame() {
        (this.game as any).tickLoop();
    }

    /** Deletes every entity except the arena, so the GameServer (and its 16 MB grid) is reused. */
    private clear() {
        const ents = this.game.entities;
        for (let pass = 0; pass < 2; ++pass) {
            for (let id = 0; id <= ents.lastId; ++id) {
                const e = ents.inner[id];
                if (!e || e.hash === 0 || e === this.arena) continue;
                if (pass === 0 && e instanceof ObjectEntity && e.isChild) continue;
                e.delete();
            }
        }
        ents.AIs.length = 0;
        this.arena.shapeManager.forget();
        for (const s of this.sides) {
            s.tank = null;
            s.ctrl = null;
            s.view = null;
        }
    }

    private spawn(id: number, build: number[]): TankBody {
        const camera = new CameraEntity(this.game);
        const tank = new TankBody(this.game, camera, new Inputs());
        camera.cameraData.player = tank;
        tank.setTank(id);
        camera.setLevel(45);
        const limits = camera.cameraData.values.statLimits.values;
        for (let i = 0; i < 8; ++i) camera.setStat(i, Math.min(build[i], limits[i]));
        return tank;
    }

    private place(a: TankBody, b: TankBody, size: number, pinned: boolean, tactic?: Tactic) {
        if (tactic === "hidden") return this.placeHidden(a, b, size, 1.08, 0.12);
        if (tactic === "far") return this.placeHidden(a, b, size, 1.3, 0.5);
        if (tactic === "push" || tactic === "feint") return this.placeLane(a, b, size);
        if (pinned || Math.random() < this.cornerChance) return this.placeCornered(a, b, size, !pinned);
        const half = size / 2 - 150;
        // Usually close; on big maps sometimes out of sight, as after a respawn on a real server.
        const far = size >= 4000 && Math.random() < FAR_SPAWN_CHANCE;
        const lo = far ? 2600 : 800;
        const hi = far ? 0.9 * size : 2600;
        let x0 = 0, y0 = 0, x1 = 0, y1 = 0;
        for (let tries = 0; tries < 100; ++tries) {
            x0 = (Math.random() * 2 - 1) * half;
            y0 = (Math.random() * 2 - 1) * half;
            x1 = (Math.random() * 2 - 1) * half;
            y1 = (Math.random() * 2 - 1) * half;
            const d = Math.hypot(x1 - x0, y1 - y0);
            if (d >= lo && d <= hi) break;
        }
        a.positionData.values.x = x0;
        a.positionData.values.y = y0;
        b.positionData.values.x = x1;
        b.positionData.values.y = y1;
        return Math.hypot(x1 - x0, y1 - y0);
    }

    /** The opponent starts off the agent's 16:9 screen, `lo` to `lo + span` times the distance to its edge. */
    private placeHidden(a: TankBody, b: TankBody, size: number, lo: number, span: number) {
        const half = size / 2 - 150;
        const [vw, vh] = viewExtents(a.cameraEntity.cameraData.values.FOV);
        let x0 = 0, y0 = 0, x1 = 0, y1 = 0;
        for (let tries = 0; tries < 100; ++tries) {
            x0 = (Math.random() * 2 - 1) * half;
            y0 = (Math.random() * 2 - 1) * half;
            const ang = Math.random() * 2 * Math.PI;
            const toEdge = Math.min(vw / Math.max(Math.abs(Math.cos(ang)), 1e-6), vh / Math.max(Math.abs(Math.sin(ang)), 1e-6));
            const d = toEdge * (lo + span * Math.random());
            x1 = x0 + Math.cos(ang) * d;
            y1 = y0 + Math.sin(ang) * d;
            if (Math.abs(x1) <= half && Math.abs(y1) <= half) break;
        }
        a.positionData.values.x = x0;
        a.positionData.values.y = y0;
        b.positionData.values.x = Math.max(-half, Math.min(half, x1));
        b.positionData.values.y = Math.max(-half, Math.min(half, y1));
        return Math.hypot(x1 - x0, y1 - y0);
    }

    /**
     * Drone-lane Overlords: the agent in the open (at least 1200 from every wall), the opponent at a random
     * bearing 0.8-0.92 of the way to the edge of the smaller of the two screens, so each sees the other,
     * with room to back off the agent's screen.
     */
    private placeLane(a: TankBody, b: TankBody, size: number) {
        const [vw0, vh0] = viewExtents(a.cameraEntity.cameraData.values.FOV);
        const [vw1, vh1] = viewExtents(b.cameraEntity.cameraData.values.FOV);
        const vw = Math.min(vw0, vw1);
        const vh = Math.min(vh0, vh1);
        const open = size / 2 - 1200;
        const lim = size / 2 - 300;
        let x0 = 0, y0 = 0, x1 = 0, y1 = 0;
        for (let tries = 0; tries < 100; ++tries) {
            x0 = (Math.random() * 2 - 1) * open;
            y0 = (Math.random() * 2 - 1) * open;
            const ang = Math.random() * 2 * Math.PI;
            const toEdge = Math.min(vw / Math.max(Math.abs(Math.cos(ang)), 1e-6), vh / Math.max(Math.abs(Math.sin(ang)), 1e-6));
            const d = toEdge * (0.8 + 0.12 * Math.random());
            x1 = x0 + Math.cos(ang) * d;
            y1 = y0 + Math.sin(ang) * d;
            const bx = x1 + Math.cos(ang) * 1000;
            const by = y1 + Math.sin(ang) * 1000;
            if (Math.abs(bx) <= lim && Math.abs(by) <= lim) break;
        }
        a.positionData.values.x = x0;
        a.positionData.values.y = y0;
        b.positionData.values.x = Math.max(-lim, Math.min(lim, x1));
        b.positionData.values.y = Math.max(-lim, Math.min(lim, y1));
        return Math.hypot(x1 - x0, y1 - y0);
    }

    /**
     * The agent starts against a wall or in a corner, the opponent between it and the open arena:
     * 500-1300 away in the corner scenarios, up to 2600 (mostly off the agent's screen, as players
     * pinned it on the public server) in the random corner starts (`far`).
     */
    private placeCornered(a: TankBody, b: TankBody, size: number, far: boolean) {
        const half = size / 2;
        const inset = () => half - 120 - Math.random() * 330;
        const sx = Math.random() < 0.5 ? -1 : 1;
        const sy = Math.random() < 0.5 ? -1 : 1;
        let x0 = sx * inset();
        let y0 = sy * inset();
        if (Math.random() < 0.5) {
            const along = (Math.random() * 2 - 1) * (half - 400);
            if (Math.random() < 0.5) y0 = along;
            else x0 = along;
        }
        const ang = Math.atan2(-y0, -x0) + (Math.random() - 0.5) * 1.2;
        const d = 500 + Math.random() * (far ? 2100 : 800);
        const lim = half - 150;
        a.positionData.values.x = x0;
        a.positionData.values.y = y0;
        b.positionData.values.x = Math.max(-lim, Math.min(lim, x0 + Math.cos(ang) * d));
        b.positionData.values.y = Math.max(-lim, Math.min(lim, y0 + Math.sin(ang) * d));
        return d;
    }

    /** Spawns every drone/minion a tank's barrels can hold and scatters them in a resting ring. */
    private fillDrones(tank: TankBody) {
        const p = tank.positionData.values;
        for (const barrel of tank.barrels) {
            const def = barrel.definition;
            if ((def.bullet.type !== "drone" && def.bullet.type !== "minion") || typeof def.droneCount !== "number") continue;
            while (barrel.droneCount < def.droneCount) barrel.shoot();
            barrel.shootCycle.pos = 0;
        }
        // Freed ids are reused, so new drones can have any id: move everything this tank owns.
        const ents = this.game.entities;
        for (let id = 0; id <= ents.lastId; ++id) {
            const e = ents.inner[id];
            if (!(e instanceof ObjectEntity) || e === tank || e.isChild || e.relationsData.values.owner !== tank) continue;
            const a = Math.random() * 2 * Math.PI;
            const r = 120 + Math.random() * 230;
            e.positionData.values.x = p.x + Math.cos(a) * r;
            e.positionData.values.y = p.y + Math.sin(a) * r;
        }
        tank.setVelocity(0, 0);
    }

    /** A contested mid-fight start (only in both paired lane drills). In the human-room loss at
     * tick 10414 the nearest learner drone was 719 away while the next hostile was already 232 away.
     * Start earlier than contact: scouts are visible and there is room/time to retreat or recall.
     * Push and feint use exactly the same draw. No health/stat/speed bonus and no hidden input to a policy. */
    private deployedLaneDrones(learner: TankBody, opponent: TankBody) {
        if (Math.random() < .20) return; // retain ordinary full-escort starts
        const p = learner.positionData.values, q = opponent.positionData.values;
        const lane = Math.atan2(q.y - p.y, q.x - p.x), side = Math.random() < .5 ? -1 : 1;
        const scout = lane + side * (.65 + Math.random() * .8);
        const escorts = lane - side * (.75 + Math.random() * 1.4);
        const advance = 410 + Math.random() * 500, deployed = 690 + Math.random() * 450;
        const holdBack = Math.floor(Math.random() * 3), guard = Math.random() < .35 ? 2 : 0;
        let own = 0, hostile = 0;
        for (let id=0; id<=this.game.entities.lastId; ++id) {
            const e=this.game.entities.inner[id];
            if (!(e instanceof Drone) || !e.hash || e.deletionAnimation) continue;
            const owner = e.relationsData.values.owner;
            if (owner !== learner && owner !== opponent) continue;
            if (owner === learner ? own++ < guard : hostile++ < holdBack) continue;
            const a = owner === learner ? escorts : scout, d = owner === learner ? deployed : advance;
            const angle = a + (Math.random() - .5) * .42, radius = d + (Math.random() - .5) * 160;
            e.positionData.values.x = p.x + Math.cos(angle) * radius;
            e.positionData.values.y = p.y + Math.sin(angle) * radius;
            // Already in flight, with legal initial speed (take a few ticks to change course).
            const heading = owner === learner ? angle : angle + Math.PI;
            e.positionData.angle = heading; e.setVelocity(heading, 7 + Math.random() * 6);
        }
        // Real off-screen exchanges often happen partway through a fight. Equal fractions on
        // both sides; geometry and fractions do not identify which branch the opponent will take.
        if (Math.random()<.65) {
            const hp=.42+Math.random()*.30;
            for (const tank of [learner,opponent]) tank.healthData.health=tank.healthData.values.maxHealth*hp;
        }
    }

    /** Observation length per side. */
    public get obsDim() {
        return this.fleet ? OBS_DIM + X_DIM : OBS_DIM;
    }

    /** `cls0` / `cls1` (fleet mode only): catalog classes of the learner and of an external opponent. */
    public reset(opp: number, cls0 = -1, cls1 = -1) {
        this.clear();
        this.opp = opp;
        const spec = ROSTER[opp] ?? ROSTER[0];
        const [f0, f1] = this.sides;
        if (this.fleet) checkFleetCatalog();
        f0.cls = this.fleet ? Math.max(0, Math.min(FLEET.length - 1, cls0)) : -1;
        f1.cls = this.fleet && spec.ctrl === "external" ? Math.max(0, Math.min(FLEET.length - 1, cls1)) : -1;

        const size = this.fixedArena || randomArenaSize(spec.minArena);
        this.arena.updateBounds(size, size);
        const sandbox = sandboxShapes(size);
        this.arena.shapeManager.count = Math.random() < 0.4 ? sandbox : Math.floor(Math.random() * (Math.min(2 * sandbox, MAX_SHAPES) + 1));

        const [s0, s1] = this.sides;
        const t0 = (s0.tank = s0.cls >= 0 ? this.spawn(FLEET[s0.cls].id, FLEET[s0.cls].build) : this.spawn(tankId(AGENT_TANK), AGENT_BUILD));
        // Drone lanes play the bot's own Overlord build, a mirror of the Overlord learner.
        const lane = spec.tactic === "push" || spec.tactic === "feint";
        const build = lane ? AGENT_BUILD.slice() : s1.cls < 0 ? makeBuild(spec) : [];
        const t1 = (s1.tank = s1.cls >= 0 ? this.spawn(FLEET[s1.cls].id, FLEET[s1.cls].build) : this.spawn(spec.tankId, build));
        this.place(t0, t1, size, !!spec.corner, spec.tactic);

        s0.external = true;
        s0.ctrl = null;
        s1.external = spec.ctrl === "external";
        const skill = spec.skill[0] + Math.random() * (spec.skill[1] - spec.skill[0]);
        s1.ctrl = s1.external ? null : makeController(spec.ctrl, skill, !!spec.corner, spec.tactic, !!spec.heldOut);
        // A hidden sniper has already spotted the agent with its longer view.
        if (spec.tactic === "hidden" || spec.tactic === "far") s1.ctrl?.spot?.(t0, this.game.tick);

        if (Math.random() < 0.85) {
            for (const t of [t0, t1]) {
                if (t.styleData.values.flags & StyleFlags.isFlashing) t.styleData.flags ^= StyleFlags.isFlashing;
                t.damageReduction = 1.0;
            }
        }

        if (this.belief) {
            this.beliefMem ??= [this.belief.newState(), (this.belief1 ?? this.belief).newState()];
            for (const m of this.beliefMem) m.reset();
        }
        for (const s of this.sides) {
            const p = (s.tank as TankBody).positionData.values;
            s.st = newSelfState(p.x, p.y);
            s.st.aggression = this.fixedAggression >= 0 ? this.fixedAggression : Math.random();
            s.move = 0;
            (s.tank as TankBody).inputs.mouse.set({ x: p.x, y: p.y });
        }

        // Half the episodes start mid-life with every drone already out (cheaper than simulating the
        // ~90 tick refill), the rest start fresh like a new spawn. Drone lanes always start mid-fight.
        if (lane || Math.random() < 0.5) {
            this.fillDrones(t0);
            this.fillDrones(t1);
        }
        // In a real game the next fight often starts before health has regenerated.
        for (const t of [t0, t1]) {
            if (Math.random() < this.partialHpChance) t.healthData.health = t.healthData.values.maxHealth * (0.35 + 0.65 * Math.random());
        }
        for (let i = 0; i < SETTLE_TICKS; ++i) this.tickGame();
        if (lane) this.deployedLaneDrones(t0, t1);

        for (const s of this.sides) {
            const t = s.tank as TankBody;
            s.maxHp = t.healthData.values.maxHealth;
            s.hpPrev = t.healthData.values.health;
            s.dealt = 0;
            s.taken = 0;
        }
        this.startTick = this.game.tick;
        this.potential = this.dronePotential();
    }

    /** -DRONE_POTENTIAL x mean distance (in 1000s, capped) from the agent's drones to the enemy. */
    private dronePotential() {
        const t0 = this.sides[0].tank as TankBody;
        const ep = (this.sides[1].tank as TankBody).positionData.values;
        const ents = this.game.entities;
        let n = 0;
        let sum = 0;
        for (let id = 0; id <= ents.lastId; ++id) {
            const e = ents.inner[id];
            if (!(e instanceof Drone) || e.hash === 0 || e.deletionAnimation || e.relationsData.values.owner !== t0) continue;
            const p = e.positionData.values;
            sum += Math.min(DRONE_POTENTIAL_CAP, Math.hypot(p.x - ep.x, p.y - ep.y));
            n++;
        }
        return (-DRONE_POTENTIAL * (n ? sum / n : DRONE_POTENTIAL_CAP)) / 1000;
    }

    /** Writes the observation of `side` and remembers what it saw for the next action's anchors. */
    public observe(side: number, out: Float32Array, off: number) {
        const s = this.sides[side];
        s.view = encode(this.game, s.tank as TankBody, s.st, out, off);
        if (this.fleet) {
            if (s.cls >= 0) encodeFleet(s.tank as TankBody, s.cls, s.st, s.view, out, off + OBS_DIM);
            else out.fill(0, off + OBS_DIM, off + OBS_DIM + X_DIM);
        }
        const t = s.tank as TankBody;
        if (this.belief && this.beliefMem && this.beliefSides[side] && t.currentTank === OL_ID) {
            const m = this.beliefMem[side];
            (side === 1 && this.belief1 ? this.belief1 : this.belief).step(m, out, off);
            const e = this.sides[1 - side].tank;
            const minUnseen = this.beliefOracleMinUnseenTicks;
            if (side === this.beliefOracle && e && (!minUnseen ||
                (!s.view.enemy && s.st.sightTick >= 0 && this.game.tick - s.st.sightTick > minUnseen))) {
                const f = this.beliefOracleScale, p = e.positionData.values;
                m.x1000 = p.x / 1000 + f * (m.x1000 - p.x / 1000);
                m.y1000 = p.y / 1000 + f * (m.y1000 - p.y / 1000);
                if (!this.beliefOraclePositionOnly) {
                    m.vx = e.velocity.x + f * (m.vx - e.velocity.x);
                    m.vy = e.velocity.y + f * (m.vy - e.velocity.y);
                }
            }
            useBelief(this.game, s.st, s.view, out, off, m, { x: t.positionData.values.x, y: t.positionData.values.y, fov: t.cameraEntity.cameraData.values.FOV });
        }
    }

    private applyAction(s: Side, a: Int32Array, o: number) {
        const tank = s.tank as TankBody;
        if (!s.view) s.view = emptyView();
        s.move = a[o];
        // Fleet: only drones that follow the mouse are steered by right click on the enemy (repelMouse);
        // a Predator zooms towards it, the Overlord plays exactly as before (button 3 repels like 2).
        const btn = a[o + 1];
        const repel = s.cls >= 0 ? FLEET[s.cls].controlDrones && (btn === 2 || btn === 3) : undefined;
        const [mx, my] = applyPointer(tank, s.view, btn, a[o + 2], a[o + 3], repel);
        s.st.lastMove = a[o];
        s.st.lastBtn = a[o + 1];
        s.st.mouseX = mx;
        s.st.mouseY = my;
    }

    /**
     * Advances FRAMESKIP ticks. `a` holds 4 ints per side (move, button, anchor, offset) at a[ao..] and a[bo..].
     * Returns the done code; rewards are written to rew[0] (learner, with its aggression) and rew[1] = -rew[0]
     * (the opponent is never trained).
     */
    public step(a: Int32Array, ao: number, bo: number, rew: Float32Array): Done {
        const [s0, s1] = this.sides;
        const t0 = s0.tank as TankBody;
        const t1 = s1.tank as TankBody;
        this.applyAction(s0, a, ao);
        if (s1.external) this.applyAction(s1, a, bo);

        let dead0 = false;
        let dead1 = false;
        for (let k = 0; k < FRAMESKIP; ++k) {
            t0.inputs.movement.set({ x: moveX(s0.move), y: moveY(s0.move) });
            if (s1.external) t1.inputs.movement.set({ x: moveX(s1.move), y: moveY(s1.move) });
            else s1.ctrl?.tick(t1, t0, this.game);
            this.tickGame();
            dead0 = isDead(t0);
            dead1 = isDead(t1);
            if (dead0 || dead1) break;
        }

        const hp0 = dead0 ? 0 : t0.healthData.values.health;
        const hp1 = dead1 ? 0 : t1.healthData.values.health;
        const loss0 = s0.hpPrev - hp0;
        const loss1 = s1.hpPrev - hp1;
        s0.hpPrev = hp0;
        s1.hpPrev = hp1;
        if (loss0 > 0) s0.taken += loss0;
        if (loss1 > 0) s0.dealt += loss1;

        const aggr = s0.st.aggression;
        let r = this.shapingWeight * ((1 + aggr) * (loss1 / s1.maxHp) - (1 - aggr / 2) * (loss0 / s0.maxHp));
        let done = Done.No;
        if (!dead0 && !dead1) {
            const phi = this.dronePotential();
            r += this.shapingWeight * (phi - this.potential);
            this.potential = phi;
        }
        if (dead0 || dead1) {
            done = Done.Terminal;
            if (dead1 && !dead0) r += 1 + WIN_BONUS * aggr;
            else if (dead0 && !dead1) r -= 1;
        } else if (this.game.tick - this.startTick >= this.maxTicks) {
            done = Done.Truncated;
        }
        rew[0] = r;
        rew[1] = -r;
        return done;
    }

    public info(): EpisodeInfo {
        const [s0, s1] = this.sides;
        const dead0 = isDead(s0.tank);
        const dead1 = isDead(s1.tank);
        return {
            opp: this.opp,
            outcome: dead1 && !dead0 ? 1 : dead0 && !dead1 ? -1 : 0,
            ticks: this.game.tick - this.startTick,
            dealt: s0.dealt,
            taken: s0.taken,
            hp0: dead0 ? 0 : (s0.tank as TankBody).healthData.values.health / s0.maxHp,
            hp1: dead1 ? 0 : (s1.tank as TankBody).healthData.values.health / s1.maxHp,
            cls0: s0.cls,
            cls1: s1.cls,
        };
    }

    public get opponentExternal() {
        return this.sides[1].external;
    }
}

export { OBS_DIM };
