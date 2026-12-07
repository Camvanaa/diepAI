// A player's game read the way the policy reads its own, for learning from players (PLAN 11.25): the
// observation from the player's tank, and its keys, buttons and mouse turned into the nearest action.
import type GameServer from "../../diepcustom/src/Game";
import type TankBody from "../../diepcustom/src/Entity/Tank/TankBody";
import { InputFlags } from "../../diepcustom/src/Const/Enums";
import { N_ANCHOR, N_OFFSET, PointerFrame, pointerFrame, pointerTargetIn, quantizeMove } from "./action";
import { encode, newSelfState, SelfState, View } from "./obs";

export interface Label {
    move: number;
    btn: number;
    anchor: number;
    offset: number;
    /** Distance from the player's mouse to where (anchor, offset) puts it. */
    err: number;
}

/** Movement action of the pressed WASD keys (Client.tick turns them into the same 8 directions). */
export function moveFromFlags(flags: number) {
    const x = (flags & InputFlags.right ? 1 : 0) - (flags & InputFlags.left ? 1 : 0);
    const y = (flags & InputFlags.down ? 1 : 0) - (flags & InputFlags.up ? 1 : 0);
    return quantizeMove(x, y);
}

/** Button action of the input flags; right click wins over left, as in Drone.tick. */
export function btnFromFlags(flags: number) {
    return flags & InputFlags.rightclick ? 2 : flags & InputFlags.leftclick ? 1 : 0;
}

/** Pointer candidates, (anchor, offset) = index / N_OFFSET, index % N_OFFSET. */
export const N_POINTER = N_ANCHOR * N_OFFSET;
/** Candidate distances are stored in these units, as bytes (so up to 255 x 8 = 2040). */
export const POINTER_UNIT = 8;

/**
 * The (anchor, offset) whose mouse position (action.ts pointerTargetIn, right-click steering included)
 * is nearest to (mx, my); ties go to the lower anchor, then the lower offset. With `dists`, also every
 * candidate's distance in POINTER_UNIT (rounded, capped at 255), indexed like N_POINTER.
 */
export function labelPointer(frame: PointerFrame, view: View, btn: number, mx: number, my: number, dists?: Uint8Array) {
    let anchor = 0, offset = 0, best = Infinity;
    for (let a = 0; a < N_ANCHOR; ++a) {
        for (let o = 0; o < N_OFFSET; ++o) {
            const [x, y] = pointerTargetIn(frame, view, btn, a, o);
            const d = (x - mx) ** 2 + (y - my) ** 2;
            if (dists) dists[a * N_OFFSET + o] = Math.min(255, Math.round(Math.sqrt(d) / POINTER_UNIT));
            if (d < best) {
                best = d;
                anchor = a;
                offset = o;
            }
        }
    }
    return { anchor, offset, err: Math.sqrt(best) };
}

/**
 * Observation and action labels of one player tank, every FRAMESKIP ticks like the bot's decisions.
 * On the server the observation is taken before a tick, like the bot's, and the label after it: the
 * player's input packets are only processed inside the tick (Client.tick), and the drones follow the
 * mouse and buttons from those, so the inputs after the tick are the player's answer to what the
 * observation shows (none of it can show in the observation yet). Movement keys from those packets only
 * move the tank from the next tick on, an engine delay that the policy's own movement does not have.
 */
export class PlayerView {
    public st: SelfState;
    public view: View | null = null;
    /** Tank position and mouse box at the observation, for the label. */
    public frame: PointerFrame | null = null;

    public constructor(x: number, y: number) {
        this.st = newSelfState(x, y);
    }

    /** Encodes what the player sees now; its "last action" inputs are the previous label. */
    public observe(game: GameServer, tank: TankBody, out: Float32Array, off: number, aggression: number): View {
        this.st.aggression = aggression;
        this.frame = pointerFrame(tank);
        return (this.view = encode(game, tank, this.st, out, off));
    }

    /**
     * The player's current inputs as an action against the view and frame of the last observe(), which
     * also become the "last action" of the next observation, as after a bot decision.
     */
    public label(tank: TankBody, move = moveFromFlags(tank.inputs.flags), dists?: Uint8Array): Label {
        const view = this.view as View;
        const inp = tank.inputs;
        const btn = btnFromFlags(inp.flags);
        const p = labelPointer(this.frame as PointerFrame, view, btn, inp.mouse.x, inp.mouse.y, dists);
        this.st.lastMove = move;
        this.st.lastBtn = btn;
        this.st.mouseX = inp.mouse.x;
        this.st.mouseY = inp.mouse.y;
        return { move, btn, ...p };
    }
}
