import { InputFlags } from "../protocol/constants";

interface Point { x: number; y: number }
interface Pad {
    base: HTMLDivElement;
    knob: HTMLSpanElement;
    id?: number;
    x: number;
    y: number;
    radius: number;
}

interface ControlSurface {
    takeover(): void;
    changed(): void;
    hover(x: number, y: number): void;
    select(x: number, y: number): void;
    enter(): void;
    hitTest(x: number, y: number): boolean;
    facing(): number;
    touchEntry?: boolean;
}

export type EntryAction = "" | "Play" | "Continue";
const directions = [InputFlags.right, InputFlags.right | InputFlags.down, InputFlags.down,
    InputFlags.down | InputFlags.left, InputFlags.left, InputFlags.left | InputFlags.up,
    InputFlags.up, InputFlags.up | InputFlags.right];

// This server accepts digital movement bits, not the reference client's analog movement payload.
// Use equal angular sectors rather than two independent axis thresholds.
function digitalMove(x: number, y: number, previous: number): number {
    return Math.hypot(x, y) < (previous ? .22 : .30) ? 0
        : directions[Math.round(Math.atan2(y, x) / (Math.PI / 4)) & 7];
}

function trigger(button: GamepadButton | undefined, held: boolean): boolean {
    return !!button && (button.pressed || button.value >= (held ? .35 : .50));
}

const dead = (x: number, y: number) => Math.hypot(x, y) < .18;
const axis = (value: number | undefined) => Number.isFinite(value) ? Math.max(-1, Math.min(1, value!)) : 0;
const padButtons = [0, 1, 3, 6, 7, 9, 12, 13, 14, 15]; // A, B, Y, LT, RT, Start, D-pad
function show(node: HTMLElement, visible: boolean): void {
    if (node.hidden === visible) node.hidden = !visible;
}

/** Shared by the standalone client and the interactive comparison iframe. No protocol or rendering dependency. */
export class DeviceControls {
    public flags = 0;
    public aimAngle: number | undefined;
    public navigating = false;
    public get usingDevice(): boolean { return this.source !== "desktop"; }

    private source: "desktop" | "touch" | "pad" = "desktop";
    private playerKey = 0;
    private entry: EntryAction = "";
    private blocked = false;
    private armed = true;
    private padIndex?: number;
    private padId?: string;
    private buttons = 0;
    private movement = 0;
    private alt = false;
    private fire = false;

    private ui?: ControlSurface;
    private canvas?: HTMLCanvasElement;
    private coarse?: MediaQueryList;
    private touched = false;
    private stickLayer?: HTMLDivElement;
    private sticks?: [Pad, Pad];
    private readonly taps = new Map<number, Point>();
    private enterButton?: HTMLButtonElement;
    private hint?: HTMLDivElement;
    private cursor?: HTMLDivElement;
    private cursorX = -1;
    private cursorY = -1;
    private viewW = 0;
    private viewH = 0;

    public mount(host: HTMLElement, canvas: HTMLCanvasElement, ui: ControlSurface): void {
        this.ui = ui;
        this.canvas = canvas;
        this.coarse = canvas.ownerDocument.defaultView!.matchMedia("(pointer: coarse)");
        this.coarse.addEventListener("change", () => this.refreshUI());
        const doc = host.ownerDocument;
        const layer = this.stickLayer = doc.createElement("div");
        layer.className = "touch-sticks";
        layer.setAttribute("aria-hidden", "true");
        this.sticks = ["Move", "Aim + Fire"].map((label, i): Pad => {
            const base = doc.createElement("div");
            base.className = `touch-pad ${i ? "touch-aim" : "touch-move"}`;
            const knob = doc.createElement("span");
            knob.className = "touch-knob";
            const name = doc.createElement("span");
            name.className = "touch-label";
            name.textContent = label;
            base.append(knob, name);
            layer.append(base);
            return { base, knob, x: 0, y: 0, radius: 1 };
        }) as [Pad, Pad];
        this.cursor = doc.createElement("div");
        this.cursor.className = "pad-cursor";
        this.cursor.setAttribute("aria-hidden", "true");
        this.hint = doc.createElement("div");
        this.hint.className = "pad-hint";
        host.append(layer, this.cursor, this.hint);
        if (ui.touchEntry) {
            const enter = this.enterButton = doc.createElement("button");
            enter.type = "button";
            enter.className = "touch-enter";
            enter.addEventListener("pointerdown", e => e.preventDefault()); // keep keyboard focus in the reference frame
            enter.addEventListener("click", () => { if (!this.blocked && this.entry) ui.enter(); });
            host.append(enter);
        }

        canvas.style.touchAction = "none";
        canvas.addEventListener("pointerdown", this.touchDown);
        canvas.addEventListener("pointermove", this.touchMove);
        canvas.addEventListener("pointerup", this.touchEnd);
        canvas.addEventListener("pointercancel", this.touchEnd);
        canvas.addEventListener("lostpointercapture", this.touchEnd);
        this.refreshUI();
    }

    public setSize(width: number, height: number): void {
        if (width === this.viewW && height === this.viewH) return;
        this.viewW = width;
        this.viewH = height;
        if (this.taps.size || this.sticks?.some(pad => pad.id !== undefined)) {
            this.reset(); // A rotated/resized canvas no longer shares the old drag origin.
            this.ui?.changed();
        } else if (this.cursorX >= 0) {
            this.cursorX = this.cursorY = -1;
            this.refreshUI();
        }
    }

    public setScene(playerKey: number, entry: EntryAction, blocked: boolean): void {
        if (playerKey === this.playerKey && entry === this.entry && blocked === this.blocked) return;
        const reset = blocked || this.blocked || playerKey !== this.playerKey && (this.playerKey !== 0 || this.navigating);
        this.playerKey = playerKey;
        this.entry = entry;
        this.blocked = blocked;
        if (reset) this.reset();
        this.refreshUI();
    }

    public takeDesktop(): void {
        if (!this.usingDevice) return;
        this.touched = false;
        this.reset();
        this.ui?.changed();
    }

    public reset(): void {
        this.source = "desktop";
        this.armed = false;
        this.navigating = this.alt = this.fire = false;
        this.flags = this.buttons = this.movement = 0;
        this.aimAngle = undefined;
        this.cursorX = this.cursorY = -1;
        for (const id of this.taps.keys()) this.release(id);
        this.taps.clear();
        if (this.sticks) for (const pad of this.sticks) this.clearPad(pad);
        this.refreshUI();
    }

    public sample(dtSec: number, nav = typeof navigator === "undefined" ? undefined : navigator): void {
        if (this.blocked || (!this.playerKey && !this.entry)) return;
        let candidate: Gamepad | undefined, first: Gamepad | undefined;
        // An iframe/policy or an older browser can deny access. Treat that like disconnect.
        try {
            for (const pad of nav?.getGamepads?.() ?? []) {
                if (pad?.mapping !== "standard" || pad.connected === false) continue;
                first ??= pad;
                if (pad.index === this.padIndex && pad.id === this.padId) { candidate = pad; break; }
            }
        } catch {}
        const pad = candidate ?? first;
        if (!candidate && this.padIndex !== undefined) {
            if (this.source === "pad") this.reset();
            this.armed = false;
        }
        this.padIndex = pad?.index;
        this.padId = pad?.id;
        if (!pad) return;

        const x = axis(pad.axes[0]), y = axis(pad.axes[1]), ax = axis(pad.axes[2]), ay = axis(pad.axes[3]);
        const alt = trigger(pad.buttons[6], this.alt), fire = trigger(pad.buttons[7], this.fire);
        let buttons = 0;
        for (const i of padButtons) if (pad.buttons[i]?.pressed) buttons |= 1 << i;
        const neutral = (buttons === 0 && !fire && !alt && dead(x, y) && dead(ax, ay));
        if (!this.armed) {
            if (neutral) {
                this.armed = true;
                this.buttons = 0;
                this.alt = this.fire = false;
            }
            return;
        }
        if (this.source !== "pad") {
            if (neutral || this.sticks?.some(stick => stick.id !== undefined)) return;
            this.ui?.takeover();
            this.source = "pad";
            this.aimAngle = undefined;
            this.flags = this.movement = this.buttons = 0;
        }

        const pressed = buttons & ~this.buttons;
        this.buttons = buttons;
        this.fire = fire;
        this.alt = alt;
        if (this.playerKey && (pressed & (1 << 3) || this.navigating && pressed & (1 << 1))) {
            this.navigating = !this.navigating;
            this.flags = this.movement = 0;
            this.aimAngle = undefined;
            // Don't shoot or walk on the frame you close the menu with other controls held.
            if (!this.navigating) this.armed = false;
        } else if (!this.playerKey) {
            this.navigating = true;
        }

        if (this.navigating) {
            this.flags = 0;
            this.moveCursor(x, y, buttons, dtSec);
            if (this.entry && (pressed & (1 << 9) || (pressed & 1 && this.cursorX < 0))) this.ui?.enter();
            else if (pressed & 1 && this.cursorX >= 0) this.ui?.select(this.cursorX, this.cursorY);
        } else if (this.armed) {
            this.movement = digitalMove(x, y, this.movement);
            if (!dead(ax, ay)) this.aimAngle = Math.atan2(ay, ax);
            this.flags = this.movement | (fire || buttons & 1 ? InputFlags.leftclick : 0)
                | (alt || buttons & 2 ? InputFlags.rightclick : 0);
        }
        this.refreshUI();
    }

    private moveCursor(x: number, y: number, buttons: number, dt: number): void {
        const dx = Number(!!(buttons & (1 << 15))) - Number(!!(buttons & (1 << 14)));
        const dy = Number(!!(buttons & (1 << 13))) - Number(!!(buttons & (1 << 12)));
        const active = dx || dy || !dead(x, y);
        if (!active || this.viewW < 1 || this.viewH < 1) return;
        const speed = 420 * Math.min(dt, .05);
        const w = this.viewW, h = this.viewH;
        this.cursorX = Math.min(w - 1, Math.max(0, (this.cursorX < 0 ? w / 2 : this.cursorX) + (dx || x) * speed));
        this.cursorY = Math.min(h - 1, Math.max(0, (this.cursorY < 0 ? h / 2 : this.cursorY) + (dy || y) * speed));
        if (this.cursor) this.cursor.style.transform = `translate(${this.cursorX}px,${this.cursorY}px)`;
        this.ui?.hover(this.cursorX, this.cursorY);
    }

    private refreshUI(): void {
        if (!this.stickLayer || !this.hint || !this.cursor) return;
        const touch = this.source !== "pad" && (this.touched || !!this.coarse?.matches) && !this.blocked;
        show(this.stickLayer, touch && !!this.playerKey);
        show(this.cursor, this.source === "pad" && this.navigating && this.cursorX >= 0);
        show(this.hint, this.source === "pad");
        const label = this.navigating ? (this.playerKey ? "Stick / D-pad · A Select · Y / B Back"
            : "Stick / D-pad · A Select · Start Play / Continue") : "L Move · R Aim · RT Fire · LT Alt · Y Menus";
        if (this.hint.textContent !== label) this.hint.textContent = label;
        if (this.enterButton) {
            show(this.enterButton, touch && !!this.entry);
            if (this.enterButton.textContent !== this.entry) this.enterButton.textContent = this.entry;
        }
    }

    private readonly touchDown = (e: PointerEvent): void => {
        if (e.pointerType !== "touch" || this.blocked || !this.canvas || !this.sticks) return;
        e.preventDefault(); // No duplicate mouse event on up; multiple touches work even for non-primary pointers.
        if (this.source !== "touch") {
            this.reset();
            this.ui?.takeover();
            this.source = "touch";
        }
        this.touched = true;
        this.refreshUI();
        const { left, top } = this.canvas.getBoundingClientRect();
        const x = e.clientX - left, y = e.clientY - top;
        this.canvas.setPointerCapture(e.pointerId);
        if (this.playerKey && !this.ui?.hitTest(x, y)) {
            for (const pad of this.sticks) {
                const w = pad.base.offsetWidth, h = pad.base.offsetHeight;
                const dx = x - pad.base.offsetLeft - w / 2, dy = y - pad.base.offsetTop - h / 2;
                if (Math.hypot(dx, dy) > Math.min(w, h) / 2) continue;
                if (pad.id !== undefined) { this.release(e.pointerId); return; }
                pad.id = e.pointerId;
                pad.x = e.clientX;
                pad.y = e.clientY;
                pad.radius = w * .31;
                pad.base.dataset.held = "true";
                if (pad === this.sticks[1]) this.aimAngle ??= this.ui?.facing();
                this.updatePad(pad, e);
                return;
            }
        }
        this.taps.set(e.pointerId, { x: e.clientX, y: e.clientY });
        this.ui?.changed();
    };

    private readonly touchMove = (e: PointerEvent): void => {
        const pad = this.sticks?.find(p => p.id === e.pointerId);
        if (pad) this.updatePad(pad, e);
        else {
            const start = this.taps.get(e.pointerId);
            if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 12) this.taps.delete(e.pointerId);
        }
    };

    private readonly touchEnd = (e: PointerEvent): void => {
        const pad = this.sticks?.find(p => p.id === e.pointerId);
        if (pad) {
            const move = pad === this.sticks![0];
            this.clearPad(pad);
            if (move) this.movement = 0;
            this.updateTouchFlags();
        } else {
            const tap = this.taps.get(e.pointerId);
            this.taps.delete(e.pointerId);
            if (tap && e.type === "pointerup" && this.canvas && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) <= 12) {
                const { left, top } = this.canvas.getBoundingClientRect();
                this.ui?.select(e.clientX - left, e.clientY - top);
            }
        }
    };

    private updatePad(pad: Pad, e: PointerEvent): void {
        const x = (e.clientX - pad.x) / pad.radius, y = (e.clientY - pad.y) / pad.radius;
        const grip = pad.radius / Math.max(1, Math.hypot(x, y));
        pad.knob.style.transform = `translate(${x * grip}px,${y * grip}px)`;
        if (pad === this.sticks![0]) this.movement = digitalMove(x, y, this.movement);
        else if (!dead(x, y)) this.aimAngle = Math.atan2(y, x);
        this.updateTouchFlags();
    }

    private updateTouchFlags(): void {
        this.flags = this.movement | (this.sticks![1].id !== undefined ? InputFlags.leftclick : 0);
        this.ui?.changed();
    }

    private clearPad(pad: Pad): void {
        const id = pad.id;
        if (id === undefined) return;
        pad.id = undefined;
        delete pad.base.dataset.held;
        pad.knob.style.transform = "";
        this.release(id);
    }

    private release(id: number): void {
        if (this.canvas?.hasPointerCapture(id)) this.canvas.releasePointerCapture(id);
    }
}
