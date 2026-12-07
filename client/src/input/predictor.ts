import { CameraFlags, InputFlags } from "../protocol/constants";
import { ClientEntity, WorldState } from "../protocol/state";

const ARENA_PADDING = 200; // Exact WASM Func 55 ops 685 / 748

/**
 * 1:1 clean-room replica of diep.io WASM's `net_predict_movement` engine
 * (Func 982 ops 880..1019, Func 470, Func 980 ops 4326..4540, Func 55 ops 682..806):
 *
 * 1. Continuous closed-form exponential-friction integration every animation frame:
 *      dtTicks = dtMs / 40.0
 *      decay   = 0.9 ^ dtTicks
 *      integ   = (1 - decay) / 0.1
 *      accel   = camera.movementSpeed * dtTicks * (diagonal ? SQRT1_2 : 1)
 *      v      += dir * accel
 *      if |v| < 0.01 -> v = 0; else { pos += v * integ; v *= decay }
 * 2. Smooth reconciliation toward the 100ms server-interpolated position:
 *      blend = clamp(dtMs / 300.0, 0, 1)
 *      pos   = pos * (1 - blend) + interpPos * blend
 * 3. Arena boundary padding clamp: [arenaMin - 200, arenaMax + 200]
 */
export class PlayerPredictor {
    public enabled = true;
    public active = false;
    public x = 0;
    public y = 0;
    public vx = 0;
    public vy = 0;

    private trackedKey = 0;

    public reset(): void {
        this.active = false;
        this.trackedKey = 0;
        this.vx = 0;
        this.vy = 0;
    }

    public step(
        state: WorldState,
        player: ClientEntity | null,
        inputFlags: number,
        _pingMs: number,
        now: number,
        dtSec: number,
        analogMove?: { readonly x: number; readonly y: number }
    ): boolean {
        const cam = state.camera;
        if (
            !this.enabled ||
            !player ||
            !cam ||
            cam.movementSpeed <= 0.01 ||
            player.opacity <= 0.01 ||
            (cam.cameraFlags & CameraFlags.usesCameraCoords) !== 0
        ) {
            this.active = false;
            this.trackedKey = 0;
            return false;
        }

        const interpX = player.evalX(now);
        const interpY = player.evalY(now);

        // First frame tracking this player entity -> initialize cleanly at interpolated position
        if (!this.active || this.trackedKey !== player.key) {
            this.active = true;
            this.trackedKey = player.key;
            this.x = interpX;
            this.y = interpY;
            this.vx = 0;
            this.vy = 0;
            return true;
        }

        // Guard against teleports / respawn jumps (> 400 world units)
        const dxJump = interpX - this.x;
        const dyJump = interpY - this.y;
        if (dxJump * dxJump + dyJump * dyJump > 400 * 400) {
            this.x = interpX;
            this.y = interpY;
            this.vx = 0;
            this.vy = 0;
            return true;
        }

        const dtMs = Math.min(1000.0, Math.max(0.0, dtSec * 1000.0));
        const dtTicks = dtMs / 40.0;

        // 1. WASD acceleration (Func 982 ops 880..961)
        const up = (inputFlags & InputFlags.up) !== 0 ? 1 : 0;
        const left = (inputFlags & InputFlags.left) !== 0 ? 1 : 0;
        const down = (inputFlags & InputFlags.down) !== 0 ? 1 : 0;
        const right = (inputFlags & InputFlags.right) !== 0 ? 1 : 0;

        const accel = cam.movementSpeed * dtTicks;
        if (analogMove) {
            this.vx += analogMove.x * accel;
            this.vy += analogMove.y * accel;
        } else {
            // Official diep.io diagonal scaling: if net horizontal & vertical inputs are both active.
            const directionScale = (up ^ down) !== 0 && (left ^ right) !== 0 ? Math.SQRT1_2 : 1;
            this.vx += (right - left) * accel * directionScale;
            this.vy += (down - up) * accel * directionScale;
        }

        // 2. Closed-form exponential friction integration (Func 982 ops 968..980 + Func 470)
        const decay = Math.pow(0.9, dtTicks);
        const integ = (1.0 - decay) / 0.1;

        if (Math.abs(this.vx) < 0.01) {
            this.vx = 0;
        } else {
            this.x += this.vx * integ;
            this.vx *= decay;
        }

        if (Math.abs(this.vy) < 0.01) {
            this.vy = 0;
        } else {
            this.y += this.vy * integ;
            this.vy *= decay;
        }

        // 3. Smooth reconciliation toward 100ms server-interpolated position (Func 980 ops 4326..4540)
        const blend = Math.min(1.0, Math.max(0.0, dtMs / 300.0));
        this.x = this.x * (1.0 - blend) + interpX * blend;
        this.y = this.y * (1.0 - blend) + interpY * blend;

        // 4. Arena boundary margin clamp (Func 55 ops 682..806)
        const arena = state.arena;
        if (arena) {
            const minX = arena.leftX - ARENA_PADDING;
            const maxX = arena.rightX + ARENA_PADDING;
            const minY = arena.topY - ARENA_PADDING;
            const maxY = arena.bottomY + ARENA_PADDING;
            if (this.x < minX) {
                this.x = minX;
                if (this.vx < 0) this.vx = 0;
            } else if (this.x > maxX) {
                this.x = maxX;
                if (this.vx > 0) this.vx = 0;
            }
            if (this.y < minY) {
                this.y = minY;
                if (this.vy < 0) this.vy = 0;
            } else if (this.y > maxY) {
                this.y = maxY;
                if (this.vy > 0) this.vy = 0;
            }
        }

        return true;
    }
}
