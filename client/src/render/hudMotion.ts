const FRAME_MS = 1000 / 60;
const PANEL_HANDOFF_MS = 500;
export const HUD_VISIBLE = .01;

function approach(value: number, visible: boolean, enter: number, leave: number): number {
    const next = visible ? 1 - (1 - value) * enter : value * leave;
    return next < .00001 ? 0 : next > .99999 ? 1 : Math.fround(next);
}

/** f450/f973: mode chrome fades in place; the two center panels independently move in from above. */
export class HudMotion {
    public shade = 1;
    public chrome = 0;
    public connecting = 0;
    public lobby = 0;
    public death = 0;
    private connectionReadyAt?: number;
    private deathSince?: number;

    public advance(now: number, dtSec: number, ready: boolean, lobby: boolean, death: boolean): void {
        const dt = dtSec * 1000;
        if (ready) this.connectionReadyAt ??= now - dt;
        else this.connectionReadyAt = undefined;
        if (death) this.deathSince ??= now - dt;
        else this.deathSince = undefined;
        const shell = lobby || death, connecting = !ready && lobby;
        const form = lobby && this.connectionReadyAt !== undefined && now - this.connectionReadyAt >= PANEL_HANDOFF_MS;
        const summary = this.deathSince !== undefined && now - this.deathSince >= PANEL_HANDOFF_MS;
        if (this.shade === +shell && this.chrome === +shell && this.connecting === +connecting &&
            this.lobby === +form && this.death === +summary) return;
        const enter = Math.pow(.95, dt / FRAME_MS), leave = Math.pow(.9, dt / FRAME_MS);
        this.shade = approach(this.shade, shell, enter, leave);
        this.chrome = approach(this.chrome, shell, enter, leave);
        this.connecting = approach(this.connecting, connecting, enter, leave);
        this.lobby = approach(this.lobby, form, enter, leave);
        this.death = approach(this.death, summary, enter, leave);
    }
}

/** Round the moving center in backing space before placing text, hit targets and the DOM input. */
export function panelOffset(height: number, u: number, dpr: number, progress: number): number {
    const f32 = Math.fround;
    const center = Math.floor(height / 2), lift = f32(200 * u * dpr);
    return (Math.trunc(f32(f32(progress * f32(center + lift)) - lift)) - center) / dpr;
}
