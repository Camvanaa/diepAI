import { DiepNetClient } from "../net/client";
import { InputFlags, STAT_COUNT } from "../protocol/constants";
import { DeviceControls } from "./deviceControls";

export interface ScreenToWorldFn {
    (screenX: number, screenY: number, out: { x: number; y: number }): void;
}

export interface HudHitHandler {
    onPointerDown(x: number, y: number, button: number): boolean;
    onPointerMove(x: number, y: number): void;
    onToggleConsole(): void;
    isConsoleOpen(): boolean;
    isTyping(): boolean;
    onEnterPressed(): void;
    onToggleUpgradeTree(): void;
    isChatOpen?(): boolean;
    isShopOpen?(): boolean;
    onToggleShop?(): void;
    isAdminOpen?(): boolean;
    onToggleAdmin?(): void;
    onToggleBoard?(): void;
    onOpenChat?(): boolean;
    onCloseChat?(): void;
    hasMenuTarget?(x: number, y: number): boolean;
    selectMenuTarget?(x: number, y: number): void;
}

/**
 * Handles keyboard, mouse, wheel (spectator bot_zoom), auto-fire (E), auto-spin (C),
 * stat pre-upgrade queue (U/M + 1-8), and sends Input packets cleanly.
 */
export class InputController {
    public keys = new Set<string>();
    public mouseScreenX = 0;
    public mouseScreenY = 0;
    public mouseDownLeft = false;
    public mouseDownRight = false;

    public autoFire = false;
    public autoSpin = false;
    public autoTargetDisabled = false;
    public autoSpinAngle = 0;

    public holdUpgradePreview = false; // U key held
    public holdMaxStat = false; // M key held
    /** Pre-upgrade queue of statIds (0..7) spent automatically when statsAvailable > 0. */
    public statQueue: number[] = [];

    private zoomPending = 0;
    private zoomTimer: number | null = null;
    private lastSentFlags = -1;
    private lastSentAt = 0;
    private worldCursor = { x: 0, y: 0 };
    private readonly devices = new DeviceControls();
    private viewLeft = 0;
    private viewTop = 0;
    private blurred = false;
    private autoSpinOffset?: number;
    private frameCtx = {
        flags: 0,
        mouseScreenX: 0,
        mouseScreenY: 0,
        autoSpin: false,
        autoSpinAngle: 0,
        pingMs: 0,
        aimAngle: undefined as number | undefined,
    };

    private canvas: HTMLCanvasElement;
    private net: DiepNetClient;
    private screenToWorld: ScreenToWorldFn;
    private hud: HudHitHandler;

    public constructor(
        canvas: HTMLCanvasElement,
        net: DiepNetClient,
        screenToWorld: ScreenToWorldFn,
        hud: HudHitHandler,
        bindEvents = true
    ) {
        this.canvas = canvas;
        this.net = net;
        this.screenToWorld = screenToWorld;
        this.hud = hud;
        this.mouseScreenX = (typeof window !== "undefined" ? window.innerWidth * 0.5 : 640) + 120;
        this.mouseScreenY = typeof window !== "undefined" ? window.innerHeight * 0.5 : 360;
        if (bindEvents) {
            this.devices.mount(canvas.parentElement ?? document.body, canvas, {
                takeover: () => this.clearKeys(),
                changed: () => this.sendImmediate(performance.now()),
                hover: (x, y) => {
                    this.mouseScreenX = x;
                    this.mouseScreenY = y;
                    this.hud.onPointerMove(x, y);
                },
                select: (x, y) => this.hud.selectMenuTarget?.(x, y),
                enter: () => this.hud.onEnterPressed(),
                hitTest: (x, y) => !!this.hud.hasMenuTarget?.(x, y),
                facing: () => this.net.state.getPlayer()?.worldAngle ?? 0,
            });
            this.bindEvents();
        }
    }

    public setViewport(left: number, top: number, width: number, height: number): void {
        this.viewLeft = left;
        this.viewTop = top;
        this.devices.setSize(width, height);
    }

    private clearKeys(): void {
        this.keys.clear();
        this.mouseDownLeft = this.mouseDownRight = false;
        this.holdUpgradePreview = this.holdMaxStat = false;
    }

    /** Losing focus releases physical input. A new connection also resets C/E/N. */
    public resetHeld(clearToggles = false): void {
        this.clearKeys();
        this.devices.reset();
        this.updateDevices();
        if (clearToggles) {
            this.autoFire = this.autoSpin = this.autoTargetDisabled = false;
            this.autoSpinAngle = 0;
            this.autoSpinOffset = undefined;
        }
        this.sendImmediate(performance.now());
    }

    private get overlayOpen(): boolean {
        return !!this.hud.isConsoleOpen?.() || !!this.hud.isChatOpen?.() || !!this.hud.isShopOpen?.() || !!this.hud.isAdminOpen?.();
    }

    private updateDevices(): void {
        const state = this.net.state;
        this.devices.setScene(state.getPlayer()?.key ?? 0,
            state.isShowingDeathScreen() ? "Continue" : state.accepted && state.camera && !state.isAlive() && !state.isWaitingStart() ? "Play" : "",
            this.blurred || (typeof document !== "undefined" && document.hidden) || this.overlayOpen);
    }

    private bindEvents(): void {
        const canvas = this.canvas;

        // Track mouse on window so cursor never drops near window edges or DOM badges
        window.addEventListener("pointermove", (e) => {
            if (e.pointerType === "touch" || this.hud.isChatOpen?.() || this.hud.isShopOpen?.() || this.hud.isAdminOpen?.()) return;
            this.devices.takeDesktop();
            this.mouseScreenX = e.clientX - this.viewLeft;
            this.mouseScreenY = e.clientY - this.viewTop;
            // Self-heal if mouseup was swallowed by an OS gesture or context menu
            if (this.mouseDownLeft && (e.buttons & 1) === 0) this.mouseDownLeft = false;
            if (this.mouseDownRight && (e.buttons & 2) === 0) this.mouseDownRight = false;
            this.hud.onPointerMove(this.mouseScreenX, this.mouseScreenY);
        });

        canvas.addEventListener("mousedown", (e) => {
            if (this.hud.isChatOpen?.()) {
                e.preventDefault();
                return;
            }
            this.devices.takeDesktop();
            this.mouseScreenX = e.clientX - this.viewLeft;
            this.mouseScreenY = e.clientY - this.viewTop;

            if (this.hud.onPointerDown(this.mouseScreenX, this.mouseScreenY, e.button)) {
                return;
            }
            if (e.button === 0) this.mouseDownLeft = true;
            if (e.button === 2) this.mouseDownRight = true;
            this.sendImmediate(performance.now());
        });

        window.addEventListener("mouseup", (e) => {
            const changed =
                (e.button === 0 && this.mouseDownLeft) ||
                (e.button === 2 && this.mouseDownRight);
            if (e.button === 0) this.mouseDownLeft = false;
            if (e.button === 2) this.mouseDownRight = false;
            if (changed) this.sendImmediate(performance.now());
        });

        canvas.addEventListener("contextmenu", (e) => {
            e.preventDefault();
        });

        canvas.addEventListener("dragstart", (e) => e.preventDefault());

        window.addEventListener("blur", () => {
            this.blurred = true;
            this.updateDevices();
            this.resetHeld();
        });
        window.addEventListener("focus", () => { this.blurred = false; this.updateDevices(); });
        window.addEventListener("pagehide", () => this.resetHeld());
        document.addEventListener("visibilitychange", () => {
            this.updateDevices();
            if (document.hidden) this.resetHeld();
        });

        window.addEventListener(
            "wheel",
            (e) => {
                if (this.overlayOpen) return;
                if (e.deltaY !== 0) {
                    this.queueZoom(e.deltaY > 0 ? 1 : -1);
                }
            },
            { passive: true }
        );

        window.addEventListener("keydown", (e) => {
            if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
            if (e.code === "F2" && this.net.currentGamemode === "sandbox" && this.hud.onToggleAdmin &&
                !this.hud.isConsoleOpen() && !this.hud.isChatOpen?.() && !this.hud.isShopOpen?.()) {
                e.preventDefault();
                if (!e.repeat) this.hud.onToggleAdmin();
                return;
            }
            if (this.hud.isAdminOpen?.()) return;
            // Home key toggles console regardless of focus
            if (e.code === "Home") {
                if (e.repeat) return;
                e.preventDefault();
                this.hud.onToggleConsole();
                this.updateDevices();
                return;
            }

            if (this.hud.isChatOpen?.()) {
                if (e.key === "Escape" || e.code === "Escape") {
                    e.preventDefault();
                    this.hud.onCloseChat?.();
                }
                return;
            }
            // Tab must also work while the shop's close button owns focus.
            if (e.code === "Tab" && !e.ctrlKey && !e.altKey && !e.metaKey && this.net.state.isAlive()
                && !this.hud.isConsoleOpen() && !this.hud.isTyping() && this.hud.onToggleShop) {
                e.preventDefault();
                if (!e.repeat) this.hud.onToggleShop();
                return;
            }
            if (this.overlayOpen || this.hud.isTyping() || e.target instanceof HTMLButtonElement || e.target instanceof HTMLAnchorElement) {
                return;
            }
            this.devices.takeDesktop();

            if ((e.code === "Enter" || e.code === "NumpadEnter" || e.key === "Enter") && !e.repeat) {
                if (!this.net.state.isAlive()) {
                    e.preventDefault();
                    this.hud.onEnterPressed();
                    return;
                }
                if (this.hud.onOpenChat?.()) {
                    e.preventDefault();
                    return;
                }
            }

            // Keys held before a chat/focus reset must be pressed anew, not resumed by OS repeat.
            if (e.repeat && !this.keys.has(e.code)) return;
            if (
                e.code === "Space" ||
                e.code === "ArrowUp" ||
                e.code === "ArrowDown" ||
                e.code === "ArrowLeft" ||
                e.code === "ArrowRight"
            ) {
                e.preventDefault();
            }

            if (!e.repeat) {
                if (e.code === "KeyE") {
                    this.autoFire = !this.autoFire;
                } else if (e.code === "KeyN" && this.net.state.isAlive()) {
                    this.autoTargetDisabled = !this.autoTargetDisabled;
                    this.sendImmediate(performance.now());
                } else if (e.code === "KeyC") {
                    this.autoSpin = !this.autoSpin;
                    if (this.autoSpin) {
                        const p = this.net.state.getPlayer();
                        if (p) this.autoSpinAngle = p.worldAngle;
                        this.autoSpinOffset = this.autoSpinAngle - performance.now() / 1000;
                    } else {
                        this.autoSpinOffset = undefined;
                    }
                } else if (e.code === "KeyH") {
                    this.net.sendTakeTank();
                } else if (e.code === "KeyU") {
                    this.holdUpgradePreview = true;
                } else if (e.code === "KeyM") {
                    this.holdMaxStat = true;
                } else if (e.code === "KeyT" && this.net.state.isAlive() && !e.ctrlKey && !e.metaKey && !e.altKey) {
                    this.hud.onToggleBoard?.();
                } else if (e.code === "KeyY") {
                    this.hud.onToggleUpgradeTree();
                } else if (e.key === "-" || e.key === "_") {
                    this.queueZoom(1);
                } else if (e.key === "=" || e.key === "+") {
                    this.queueZoom(-1);
                } else if (e.code >= "Digit1" && e.code <= "Digit8") {
                    const digit = e.code.charCodeAt(5) - 48; // 1..8
                    const statId = STAT_COUNT - digit; // 1 -> 7 (Regen), 8 -> 0 (Movement)
                    this.handleStatKey(statId);
                } else if (e.code === "Digit0" && this.holdUpgradePreview) {
                    this.statQueue.length = 0;
                }
            }

            this.keys.add(e.code);
            if (e.code === "KeyF" && !e.repeat) this.sendImmediate(performance.now());
        });

        window.addEventListener("keyup", (e) => {
            this.keys.delete(e.code);
            if (e.code === "KeyF") this.sendImmediate(performance.now());
            if (e.code === "KeyU") this.holdUpgradePreview = false;
            if (e.code === "KeyM") this.holdMaxStat = false;
        });
    }

    public handleStatKey(statId: number): void {
        const cam = this.net.state.camera;
        if (!cam) return;
        const limit = cam.statLimits[statId] || 0;
        if (limit <= 0) return;

        // A plain numeric key with no available points is not a pre-upgrade request.
        // Only the explicit U/M modifiers may queue points for a future level.
        if (cam.statsAvailable <= 0 && !this.holdUpgradePreview && !this.holdMaxStat) return;

        const current = cam.statLevels[statId] || 0;
        let queuedForThis = 0;
        for (let i = 0; i < this.statQueue.length; i++) {
            if (this.statQueue[i] === statId) queuedForThis++;
        }

        if (this.holdMaxStat) {
            const remaining = limit - current - queuedForThis;
            for (let i = 0; i < remaining; i++) this.statQueue.push(statId);
            this.flushStatQueue();
            return;
        }

        if (cam.statsAvailable > 0 && !this.holdUpgradePreview) {
            if (current < limit) {
                this.net.sendStatUpgrade(statId);
            }
        } else {
            // Queue pre-upgrade
            if (current + queuedForThis < limit && this.statQueue.length < 33) {
                this.statQueue.push(statId);
            }
        }
    }

    public flushStatQueue(): void {
        const cam = this.net.state.camera;
        if (!cam || cam.statsAvailable <= 0 || this.statQueue.length === 0) return;

        let available = cam.statsAvailable;
        while (available > 0 && this.statQueue.length > 0) {
            const statId = this.statQueue[0];
            const limit = cam.statLimits[statId] || 0;
            const current = cam.statLevels[statId] || 0;
            this.statQueue.shift();
            if (current < limit) {
                this.net.sendStatUpgrade(statId);
                available--;
                // Only send one per tick cycle to let server reflect updated statLevels accurately
                break;
            }
        }
    }

    public clearStatQueue(): void {
        this.statQueue.length = 0;
    }

    private queueZoom(steps: number): void {
        this.zoomPending += steps;
        if (this.zoomTimer === null) {
            this.zoomTimer = window.setTimeout(() => {
                this.zoomTimer = null;
                const clamped = Math.max(-10, Math.min(10, this.zoomPending));
                this.zoomPending = 0;
                if (clamped !== 0 && this.net.isOpen() && !this.overlayOpen) {
                    this.net.sendCommand("bot_zoom", [String(clamped)]);
                }
            }, 80);
        }
    }

    public computeFlags(): number {
        // f982 clears these local toggles as soon as there is no controlled tank.
        if ((this.autoFire || this.autoSpin || this.autoTargetDisabled) && !this.net.state.isAlive()) {
            this.autoFire = this.autoSpin = this.autoTargetDisabled = false;
            this.autoSpinAngle = 0;
            this.autoSpinOffset = undefined;
        }
        // Opening chat or switching tabs must never re-enable automatic attacks.
        let flags = this.autoTargetDisabled ? InputFlags.disableAutoTarget : 0;
        if (this.overlayOpen || this.devices.navigating) return flags;
        if (this.blurred || (typeof document !== "undefined" && document.hidden)) {
            return flags | (this.autoFire ? InputFlags.leftclick : 0);
        }
        const k = this.keys;
        if (k.has("KeyW") || k.has("ArrowUp")) flags |= InputFlags.up;
        if (k.has("KeyS") || k.has("ArrowDown")) flags |= InputFlags.down;
        if (k.has("KeyA") || k.has("ArrowLeft")) flags |= InputFlags.left;
        if (k.has("KeyD") || k.has("ArrowRight")) flags |= InputFlags.right;

        if (this.mouseDownLeft || k.has("Space") || this.autoFire) {
            flags |= InputFlags.leftclick;
        }
        if (this.mouseDownRight || k.has("ShiftLeft") || k.has("ShiftRight")) {
            flags |= InputFlags.rightclick;
        }

        if (k.has("KeyK")) flags |= InputFlags.levelup;
        if (k.has("KeyF")) flags |= InputFlags.specialAction;
        if (k.has("Backslash")) flags |= InputFlags.switchtank;
        if (k.has("Semicolon")) flags |= InputFlags.godmode;
        if (k.has("KeyO")) flags |= InputFlags.suicide;

        return flags | this.devices.flags;
    }

    /** Advance local input state before renderer.prepareFrame() so aim & prediction stay in lockstep. */
    public step(dtSec: number, pingMs: number) {
        this.updateDevices();
        this.devices.sample(dtSec);
        const flags = this.computeFlags();
        this.advanceAutoSpin(performance.now());
        const ctx = this.frameCtx;
        ctx.flags = flags;
        ctx.mouseScreenX = this.mouseScreenX;
        ctx.mouseScreenY = this.mouseScreenY;
        ctx.autoSpin = this.autoSpin && !this.devices.navigating && !this.hud.isChatOpen?.();
        ctx.autoSpinAngle = this.autoSpinAngle;
        ctx.pingMs = pingMs;
        ctx.aimAngle = this.devices.aimAngle;
        return ctx;
    }

    /**
     * Phase-locked response to server 0x00 Update:
     * diepcustom's Client.ts keeps ONLY the FIRST Input packet per 40ms tick for WASD + mouse
     * (discarding subsequent WASD/mouse in the same tick). Replying right after each Update
     * delivers the freshest possible mouse + WASD ~10-15ms before the next server tick!
     */
    public onServerUpdate(now: number): void {
        if (!this.net.isOpen() || !this.net.state.accepted) return;
        this.updateDevices();
        this.flushStatQueue();
        this.sendNow(now, this.computeFlags());
    }

    private sendImmediate(now: number): void {
        if (!this.net.isOpen() || !this.net.state.accepted) return;
        const flags = this.computeFlags();
        if (flags !== this.lastSentFlags) {
            this.sendNow(now, flags);
        }
    }

    public tickSend(now: number): void {
        if (!this.net.isOpen() || !this.net.state.accepted) return;

        this.flushStatQueue();

        const flags = this.frameCtx.flags;
        const flagsChanged = flags !== this.lastSentFlags;

        // Send immediately on flag transitions, or fallback heartbeat if no server update arrived for 45ms
        if (!flagsChanged && now - this.lastSentAt < 45) return;
        this.sendNow(now, flags);
    }

    private sendNow(now: number, flags: number): void {
        this.advanceAutoSpin(now);
        this.screenToWorld(this.mouseScreenX, this.mouseScreenY, this.worldCursor);

        let mx = this.worldCursor.x;
        let my = this.worldCursor.y;

        const aim = this.autoSpin && !this.devices.navigating && !this.hud.isChatOpen?.() ? this.autoSpinAngle : this.devices.aimAngle;
        if (aim !== undefined) {
            const player = this.net.state.getPlayer();
            if (player) {
                mx = player.worldX + Math.cos(aim) * 300;
                my = player.worldY + Math.sin(aim) * 300;
            }
        }

        this.net.sendInput(flags, mx, my);
        this.lastSentFlags = flags;
        this.lastSentAt = now;
    }

    private advanceAutoSpin(now: number): void {
        // f465/f466 use an offset plus the clock, not frame deltas. Server Update replies
        // must keep rotating too when a background tab has no animation frames.
        if (!this.autoSpin) { this.autoSpinOffset = undefined; return; }
        this.autoSpinOffset ??= this.autoSpinAngle - now / 1000;
        this.autoSpinAngle = this.autoSpinOffset + now / 1000;
    }
}
