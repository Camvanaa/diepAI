import { InputController } from "../input/controller";
import { DiepNetClient } from "../net/client";
import { ArenaFlags, STAT_COUNT, TankDef } from "../protocol/constants";
import { NOTIFICATION_FADE_MS, WorldState } from "../protocol/state";
import { ColorPalette } from "./colors";
import { TankSpriteCache } from "./geometry";
import { HudTiles, hudUnit } from "./hudChrome";
import { HUD_VISIBLE, HudMotion, panelOffset } from "./hudMotion";
import { TextCache } from "./textCache";
import { WorldRenderer } from "./world";

interface Hitbox {
    x: number;
    y: number;
    w: number;
    h: number;
    cursor: string;
    keyCode?: number;
    onClick: () => void;
}

interface UpgradePanel {
    items: TankDef[];
    progress: number;
}

interface DeathSummary {
    tick: number;
    tank: TankDef | null;
    name: string;
    killer: string;
    score: string;
    level: string;
    time: string;
}

const UPGRADE_PAD = 48, UPGRADE_PITCH = 115, UPGRADE_CARD = 104;

export function formatNumber(n: number): string {
    return Math.floor(n).toLocaleString("en-US");
}

export function formatScoreShort(score: number): string {
    if (score >= 1_000_000) return `${(score / 1_000_000).toFixed(2)}m`;
    if (score >= 1_000) return `${(score / 1_000).toFixed(1)}k`;
    return String(Math.floor(score));
}

export function formatDuration(ticks: number): string {
    const secs = Math.max(0, Math.floor(ticks * 0.04));
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

function drawRoundedRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
    const rad = Math.min(r, w * 0.5, h * 0.5);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.lineTo(x + w - rad, y);
    ctx.arcTo(x + w, y, x + w, y + rad, rad);
    ctx.lineTo(x + w, y + h - rad);
    ctx.arcTo(x + w, y + h, x + w - rad, y + h, rad);
    ctx.lineTo(x + rad, y + h);
    ctx.arcTo(x, y + h, x, y + h - rad, rad);
    ctx.lineTo(x, y + rad);
    ctx.arcTo(x, y, x + rad, y, rad);
    ctx.closePath();
}

function prepareHudSurface(
    ctx: CanvasRenderingContext2D | null,
    width: number,
    height: number,
    dpr: number,
    top: number
): CanvasRenderingContext2D {
    ctx ??= document.createElement("canvas").getContext("2d")!;
    const { canvas } = ctx;
    if (canvas.width !== width || canvas.height !== height) {
        if (canvas.width !== width) canvas.width = width;
        if (canvas.height !== height) canvas.height = height;
    } else {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, width, height);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, -top);
    return ctx;
}

export class HudRenderer {
    public showUpgrades = true;
    public showScoreboard = true;
    public upgradesIgnored = false;
    public showClassTree = false;
    public observeMenuTargets = false;
    public topRightBottom = 0;
    public perfLeftOffset = 6;

    private hitboxes: Hitbox[] = [];
    private mouseX = 0;
    private mouseY = 0;
    private statPanelSlide = 0; // 0 = hidden off-left, 1 = fully visible
    private lastUpgradeTankId = -9999;
    private upgradesResumeLevel = 0;
    private displayScore = 0;
    private displayLevelProgress = 0;
    private scoreboardSurface: CanvasRenderingContext2D | null = null;
    private bottomSurface: CanvasRenderingContext2D | null = null;
    private upgradesSurface: CanvasRenderingContext2D | null = null;
    private readonly eligibleUpgrades: TankDef[] = [];
    private upgradePanel: UpgradePanel | null = null;
    private readonly tankSprites = new TankSpriteCache();
    private previewScale = 0;
    private readonly tiles = new HudTiles();
    private readonly motion = new HudMotion();
    private deathSummary: DeathSummary | null = null;
    private readonly motionPreference = window.matchMedia("(prefers-reduced-motion: reduce)");
    private readonly touchPreference = window.matchMedia("(pointer: coarse)");

    // Lobby HTML overlay elements
    private lobbyRoot: HTMLDivElement;
    private lobbyForm: HTMLDivElement;
    private nameInput: HTMLInputElement;
    private playBtn: HTMLButtonElement;
    private modeButtons = new Map<string, HTMLButtonElement>();
    private menuInteractive = true;
    private readonly sourceLink: HTMLElement | null;
    private modeButtonsVisible = false;
    private lobbyWidth = 0;
    private lobbyHeight = 0;
    private lobbyDpr = 0;
    private lobbyTouch = false;
    private lobbyInputX = 0;
    private lobbyInputY = 0;
    private lobbyInputW = 0;
    private lobbyInputH = 0;

    private canvas: HTMLCanvasElement;
    private net: DiepNetClient;
    private renderer: WorldRenderer;
    private palette: ColorPalette;
    private textCache: TextCache;
    private input: InputController | null = null;

    public constructor(
        canvas: HTMLCanvasElement,
        net: DiepNetClient,
        renderer: WorldRenderer,
        palette: ColorPalette,
        textCache: TextCache,
        _onToggleConsole?: () => void,
        private readonly interactive = true,
    ) {
        this.canvas = canvas;
        this.net = net;
        this.renderer = renderer;
        this.renderer.minimapPlacement = interactive ? "top-right" : "bottom-right";
        this.palette = palette;
        this.textCache = textCache;
        this.sourceLink = interactive ? document.getElementById("source-link") : null;

        // Keep native form controls for typing/IME and keyboard/touch. Canvas supplies the reference chrome.
        this.lobbyRoot = document.createElement("div");
        this.lobbyRoot.id = "lobbyOverlay";
        this.lobbyRoot.style.cssText =
            "position:absolute;inset:0;" +
            "pointer-events:none;z-index:20;font-family:Ubuntu,system-ui,sans-serif;";

        this.nameInput = document.createElement("input");
        this.nameInput.type = "text";
        this.nameInput.maxLength = 16;
        this.nameInput.setAttribute("aria-label", "Nickname");
        this.nameInput.enterKeyHint = "go";
        this.nameInput.autocomplete = "off";
        this.nameInput.autocapitalize = "none";
        this.nameInput.spellcheck = false;
        try { this.nameInput.value = window.localStorage.getItem("name") ?? ""; } catch {}
        this.nameInput.style.cssText =
            "position:absolute;pointer-events:auto;box-sizing:content-box;padding:0 5px;" +
            "font-family:Ubuntu;color:#000;background:transparent;border:0;outline:none;";

        this.playBtn = document.createElement("button");
        this.playBtn.type = "button";
        this.playBtn.setAttribute("aria-label", "Spawn");
        this.playBtn.style.cssText =
            "position:absolute;pointer-events:auto;transform:translate(-50%,-50%);border:0;background:none;cursor:pointer;";

        this.playBtn.addEventListener("click", () => {
            this.playBtn.blur();
            this.triggerSpawn();
        });
        this.nameInput.addEventListener("keydown", (e) => {
            if (e.code === "Enter" && !e.isComposing && e.keyCode !== 229 && !e.repeat) {
                e.preventDefault();
                this.triggerSpawn();
            }
        });

        this.lobbyForm = document.createElement("div");
        this.lobbyForm.style.cssText = "position:absolute;inset:0;pointer-events:none;";
        this.lobbyForm.hidden = this.lobbyForm.inert = true;
        this.lobbyForm.append(this.nameInput, this.playBtn);
        this.lobbyRoot.append(this.lobbyForm);
        (canvas.parentElement ?? document.body).appendChild(this.lobbyRoot);
    }

    public setInputController(input: InputController): void {
        this.input = input;
    }

    public isTyping(): boolean {
        return document.activeElement === this.nameInput;
    }

    public get continueReady(): boolean {
        return this.motion.death >= .2;
    }

    public setObservedNickname(name: string): void {
        if (this.nameInput.value !== name) this.nameInput.value = name;
    }

    public triggerSpawn(overrideName?: string): void {
        if (!this.interactive || !this.net.state.accepted || this.net.state.isAlive() || this.net.state.isShowingDeathScreen() || this.net.state.isWaitingStart()) return;
        const name = (overrideName !== undefined ? overrideName : this.nameInput.value).slice(0, 16);
        try {
            window.localStorage.setItem("name", name);
        } catch {}
        this.nameInput.blur();
        this.net.sendSpawn(name);
    }

    private drawLobbyShell(ctx: CanvasRenderingContext2D, state: WorldState, lobby: boolean, death: boolean, dpr: number): void {
        const { width, height } = ctx.canvas;
        const u = hudUnit(ctx.canvas, dpr), scale = u * dpr;
        const cx = width / (2 * dpr), cy = height / (2 * dpr);
        const motion = this.motion;
        const showForm = motion.lobby >= HUD_VISIBLE;
        const touch = this.interactive && this.touchPreference.matches;
        const showModes = motion.chrome >= HUD_VISIBLE && !(touch && height / dpr < 360 && this.isTyping());
        const showLogo = !death && motion.death < HUD_VISIBLE;
        if (showModes !== this.modeButtonsVisible) {
            this.modeButtonsVisible = showModes;
            for (const button of this.modeButtons.values()) button.hidden = !showModes;
        }
        if (this.lobbyForm.hidden === showForm) this.lobbyForm.hidden = !showForm;
        const formInteractive = showForm && lobby && state.accepted && this.interactive;
        if (this.lobbyForm.inert === formInteractive) this.lobbyForm.inert = !formInteractive;
        if (this.lobbyRoot.hidden === (showForm || showModes)) this.lobbyRoot.hidden = !showForm && !showModes;
        if (motion.shade < HUD_VISIBLE && !showModes && !showForm && motion.connecting < HUD_VISIBLE) return;
        // On phones the canvas hint becomes an actual 44px button. Don't resize the input on desktop.
        if ((showForm || showModes) && (width !== this.lobbyWidth || height !== this.lobbyHeight || dpr !== this.lobbyDpr || touch !== this.lobbyTouch)) {
            this.lobbyWidth = width;
            this.lobbyHeight = height;
            this.lobbyDpr = dpr;
            this.lobbyTouch = touch;
            const w = Math.max(1, Math.min(Math.max(Math.trunc(400 * scale), touch ? 238 * dpr : 0), width - 12 * dpr));
            const h = Math.max(Math.trunc(50 * scale), touch ? 44 * dpr : 1);
            this.lobbyInputW = w / dpr;
            this.lobbyInputH = Math.max(1, h) / dpr;
            this.lobbyInputX = Math.round((width - w) / 2) / dpr;
            this.lobbyInputY = Math.round(height / 2 - (touch ? h / 2 : 25 * scale)) / dpr;
            const fontSize = `${Math.max(this.touchPreference.matches ? 16 : 0, touch ? 42 * u : this.lobbyInputH * .9)}px`;
            Object.assign(this.nameInput.style, { left: `${this.lobbyInputX}px`, top: `${this.lobbyInputY}px`,
                width: `${touch ? this.lobbyInputW - 10 : this.lobbyInputW * .96}px`, height: `${this.lobbyInputH}px`, fontSize, lineHeight: fontSize });
            this.playBtn.classList.toggle("mobile-play", touch);
            this.playBtn.textContent = touch ? "Play" : "";
            Object.assign(this.playBtn.style, {
                left: `${cx}px`,
                top: `${cy + (touch ? this.lobbyInputH / 2 + 28 : 39 * u)}px`,
                width: `${Math.max(92, 180 * u)}px`,
                height: `${Math.max(touch ? 44 : 22, 31 * u)}px`,
                border: touch ? "" : "0",
                background: touch ? "" : "none",
            });
            this.layoutModeButtons(width / dpr, u);
        }

        ctx.save();
        // The reference dims the composed world, HUD and upgrade cards, not the menu foreground.
        if (motion.shade >= HUD_VISIBLE) {
            ctx.globalAlpha = .4 * motion.shade;
            ctx.fillStyle = "#000000";
            ctx.fillRect(0, 0, width / dpr, height / dpr);
        }
        if (showModes) {
            ctx.globalAlpha = motion.chrome;
            this.drawModeButtons(ctx, width / dpr, u, dpr);
        }
        if (motion.connecting >= HUD_VISIBLE && showLogo) {
            ctx.globalAlpha = motion.connecting;
            const label = this.net.status === "disconnected" ? this.net.statusDetail : "Connecting...";
            this.textCache.drawHudText(ctx, label, cx, cy, 72 * u, dpr);
        }
        if (!showForm) {
            ctx.restore();
            return;
        }
        const offset = this.reducedMotion ? 0 : panelOffset(height, u, dpr, motion.lobby);
        const transform = offset ? `translateY(${offset}px)` : "";
        if (this.lobbyForm.style.transform !== transform) this.lobbyForm.style.transform = transform;
        const opacity = `${motion.lobby}`;
        if (this.lobbyForm.style.opacity !== opacity) this.lobbyForm.style.opacity = opacity;
        ctx.globalAlpha = motion.lobby;
        if (offset) ctx.translate(0, offset);
        const x = this.lobbyInputX, y = this.lobbyInputY, w = this.lobbyInputW, h = this.lobbyInputH;
        ctx.fillStyle = "#eeeeee";
        ctx.fillRect(x, y, w, h);
        ctx.strokeStyle = "#000000";
        ctx.lineWidth = 5 * u;
        ctx.strokeRect(x, y, w, h);
        this.textCache.drawHudText(ctx, this.interactive ? "diepAI" : "This is the tale of...", cx,
            touch ? y - 17 : cy - 45 * u - 1 / dpr, touch ? Math.max(16, 24 * u) : 24 * u, dpr);
        if (!touch) this.textCache.drawHudText(ctx, "(press enter to spawn)", cx, cy + 39 * u - .5 / dpr, 14 * u, dpr);
        const level = state.camera?.respawnLevel ?? 0;
        if (level > 1) this.textCache.drawHudText(ctx, `You will spawn at Level ${level}`, cx, cy + (touch ? h / 2 + 64 : 64 * u), Math.max(touch ? 12 : 0, 14 * u), dpr);
        ctx.restore();
    }

    private get reducedMotion(): boolean { return this.interactive && this.motionPreference.matches; }

    public refreshServerButtons(): void {
        // Metadata notifications can also come from reloading commands; retain focus and controls then.
        const modes = [...this.modeButtons.keys()];
        if (this.net.servers.length === this.modeButtons.size && this.net.servers.every((s, i) =>
            modes[i] === s.gamemode && this.modeButtons.get(s.gamemode)?.getAttribute("aria-label") === (s.name || s.gamemode))) return;
        for (const btn of this.modeButtons.values()) btn.remove();
        this.modeButtons.clear();
        for (const s of this.net.servers) {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.disabled = !this.menuInteractive || !this.interactive;
            btn.hidden = !this.modeButtonsVisible;
            btn.setAttribute("aria-label", s.name || s.gamemode);
            btn.style.cssText = "position:absolute;pointer-events:auto;border:0;background:none;cursor:pointer;";
            btn.addEventListener("click", () => {
                btn.blur();
                if (this.interactive && this.net.currentGamemode !== s.gamemode) {
                    this.net.connect(s.gamemode);
                    this.updateActiveModeButton();
                }
            });
            this.lobbyRoot.appendChild(btn);
            this.modeButtons.set(s.gamemode, btn);
        }
        this.updateActiveModeButton();
        if (this.lobbyDpr > 0) this.layoutModeButtons(this.lobbyWidth / this.lobbyDpr, this.lobbyUnit);
    }

    public updateActiveModeButton(): void {
        for (const [mode, btn] of this.modeButtons) {
            btn.setAttribute("aria-pressed", String(mode === this.net.currentGamemode));
        }
    }

    private get lobbyUnit(): number {
        return Math.fround(Math.max(this.lobbyWidth / 1920, this.lobbyHeight / 1080)) / this.lobbyDpr;
    }

    private layoutModeButtons(width: number, u: number): void {
        const cellW = Math.max(this.lobbyTouch ? 90 : 0, 95 * u), pitch = Math.max(this.lobbyTouch ? 46 : 0, 34 * u);
        const cols = Math.max(1, Math.floor(width / cellW));
        let i = 0;
        for (const btn of this.modeButtons.values()) {
            const row = Math.floor(i / cols), count = Math.min(cols, this.modeButtons.size - row * cols);
            const cx = width / 2 + (i % cols - (count - 1) / 2) * cellW;
            const hitH = Math.max(this.lobbyTouch ? 44 : 0, 32 * u), hitW = cellW - 3 * u;
            Object.assign(btn.style, { left: `${cx - hitW / 2}px`, top: `${Math.max(this.lobbyTouch ? 28 : 0, 39 * u) + row * pitch}px`,
                width: `${hitW}px`, height: `${hitH}px` });
            i++;
        }
    }

    private drawModeButtons(ctx: CanvasRenderingContext2D, width: number, u: number, dpr: number): void {
        const mid = width / 2;
        this.textCache.drawHudText(ctx, "Game mode", mid, Math.max(this.lobbyTouch ? 14 : 0, 24 * u), Math.max(this.lobbyTouch ? 14 : 0, 20 * u), dpr);
        const cellW = Math.max(this.lobbyTouch ? 90 : 0, 95 * u), pitch = Math.max(this.lobbyTouch ? 46 : 0, 34 * u);
        const cols = Math.max(1, Math.floor(width / cellW));
        const colors = this.palette.upgradeCardColors;
        let i = 0;
        for (const s of this.net.servers) {
            const row = Math.floor(i / cols), count = Math.min(cols, this.modeButtons.size - row * cols);
            const cx = mid + (i % cols - (count - 1) / 2) * cellW;
            const y = Math.max(this.lobbyTouch ? 28 : 0, 39 * u) + Math.max(this.lobbyTouch ? 22 : 0, 16 * u) + row * pitch;
            this.tiles.draw(ctx, cx, y, u, dpr, cellW * 85 / (95 * u), this.lobbyTouch ? 32 / u : 24, 7.5, colors[i % colors.length], "#333333", s.gamemode === this.net.currentGamemode);
            this.textCache.drawHudText(ctx, s.name || s.gamemode, cx, y, Math.max(this.lobbyTouch ? 12 : 0, 13 * u), dpr);
            i++;
        }
    }

    public onPointerMove(x: number, y: number): void {
        this.mouseX = x;
        this.mouseY = y;
        if (!this.interactive) return;
        let cursor = "default";
        for (let i = this.hitboxes.length - 1; i >= 0; i--) {
            const h = this.hitboxes[i];
            if (x >= h.x && x <= h.x + h.w && y >= h.y && y <= h.y + h.h) {
                cursor = h.cursor;
                break;
            }
        }
        if (this.canvas.style.cursor !== cursor) this.canvas.style.cursor = cursor;
    }

    private hitAt(x: number, y: number): Hitbox | undefined {
        for (let i = this.hitboxes.length - 1; i >= 0; i--) {
            const h = this.hitboxes[i];
            if (x >= h.x && x <= h.x + h.w && y >= h.y && y <= h.y + h.h) return h;
        }
    }

    public hasMenuTarget(x: number, y: number): boolean {
        return !!this.hitAt(x, y);
    }

    /** Zero for a pointer-only action; stat rows also have a reference keyboard action. */
    public menuKeyAt(x: number, y: number): number | undefined {
        const hit = this.hitAt(x, y);
        return hit && (hit.keyCode ?? 0);
    }

    private get needsHitboxes(): boolean {
        return this.interactive || this.touchPreference.matches || this.observeMenuTargets;
    }

    public selectMenuTarget(x: number, y: number): void {
        if (!this.interactive) return;
        const { left, top } = this.canvas.getBoundingClientRect();
        const target = document.elementFromPoint(left + x, top + y);
        if (target instanceof HTMLButtonElement && target.closest("#lobbyOverlay")) target.click();
        else if (target === this.nameInput) this.nameInput.focus({ preventScroll: true });
        else if (target === this.canvas) this.onPointerDown(x, y, 0);
    }

    public onPointerDown(x: number, y: number, button: number): boolean {
        if (!this.interactive || button !== 0) return false;
        const hit = this.hitAt(x, y);
        hit?.onClick();
        return !!hit;
    }

    public onEnterPressed(): void {
        if (!this.interactive) return;
        if (this.net.state.isShowingDeathScreen()) {
            this.net.sendToRespawn();
        } else if (!this.net.state.isAlive() && !this.net.state.isWaitingStart()) {
            this.triggerSpawn();
        }
    }

    public render(
        ctx: CanvasRenderingContext2D,
        state: WorldState,
        viewW: number,
        viewH: number,
        dpr: number,
        now: number,
        dtSec: number,
        previewNow = now,
    ): void {
        this.hitboxes.length = 0;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

        const alive = state.isAlive();
        const deathScreen = state.isShowingDeathScreen();
        const waiting = state.isWaitingStart();
        const showLobby = !alive && !deathScreen && !waiting;

        const menuInteractive = showLobby || deathScreen;
        if (menuInteractive !== this.menuInteractive) {
            this.menuInteractive = menuInteractive;
            if (this.sourceLink) this.sourceLink.hidden = !menuInteractive;
            for (const button of this.modeButtons.values()) button.disabled = !menuInteractive || !this.interactive;
            if (menuInteractive) {
                if (this.interactive) this.upgradesIgnored = false;
                this.input?.clearStatQueue();
            }
        }
        const previousShade = this.motion.shade;
        this.motion.advance(now, dtSec, state.accepted && state.camera !== null, showLobby, deathScreen);

        // WASM composites the base HUD (including the minimap and notifications) at 70%.
        state.pruneNotifications(now);
        const u = hudUnit(ctx.canvas, dpr);
        if (u * dpr !== this.previewScale) {
            this.previewScale = u * dpr;
            this.tankSprites.clear();
        }
        this.updateStatPanel(state, viewH, u, dtSec);
        this.drawBaseHud(ctx, state, viewW, viewH, dpr, now, dtSec, previousShade);
        if (this.showUpgrades) this.drawTankUpgrades(ctx, state, previewNow, dpr, dtSec, alive);
        else this.upgradePanel = null;
        this.drawLobbyShell(ctx, state, showLobby, deathScreen, dpr);

        // 3. In-game HUD (only when alive)
        if (alive && state.camera) {
            if (this.showClassTree) {
                this.drawClassTreeOverlay(ctx, state, viewW, viewH, now, dpr);
            }
            if (this.interactive) this.drawModeHints(ctx, state, viewW, viewH);
        }

        // 4. Waiting countdown screen
        if (waiting && state.arena) {
            this.drawWaitingScreen(ctx, state, viewW, viewH);
        }

        // 5. Death stats screen
        if (deathScreen && state.camera && this.deathSummary?.tick !== state.camera.deathTick) {
            const cam = state.camera, tank = this.net.getTank(cam.tank);
            this.deathSummary = { tick: cam.deathTick, tank, name: cam.tankOverride || tank?.name || "Tank", killer: cam.killedBy,
                score: formatNumber(cam.cameraScore), level: String(cam.level), time: formatDuration(cam.deathTick - cam.spawnTick) };
        }
        if (this.deathSummary && this.motion.death >= HUD_VISIBLE) {
            const offset = this.reducedMotion ? 0 : panelOffset(ctx.canvas.height, hudUnit(ctx.canvas, dpr), dpr, this.motion.death);
            this.drawDeathScreen(ctx, this.deathSummary, viewW, viewH, dpr, offset, deathScreen);
        } else if (!deathScreen) {
            this.deathSummary = null;
        }

        // 6. FPS / Perf telemetry (top-left, right of console toggle button on desktop)
        if (this.renderer.config.showFps || this.renderer.config.showPerf) {
            this.drawPerfHud(ctx, state, viewW, viewH, alive);
        }
    }

    private drawNotifications(ctx: CanvasRenderingContext2D, state: WorldState, now: number, scale: number, top: number): void {
        const f32 = Math.fround;
        const cx = Math.floor(ctx.canvas.width / 2);
        const nominalFont = f32(20 * scale), gap = f32(5 * scale), pad = f32(10 * scale);
        let y = nominalFont / 2;
        const reduced = this.reducedMotion;
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0); // the group starts at backing pixel (0,0)
        for (const item of state.notifications) {
            if (top + y - nominalFont * .7 > ctx.canvas.height) break;
            const t = f32(Math.max(0, Math.min(1, (now - item.createdAt) / NOTIFICATION_FADE_MS,
                (item.expiresAt - now) / NOTIFICATION_FADE_MS)));
            if (t <= 0) continue;
            const alpha = f32(f32(t * t) * f32(3 - 2 * t));
            const size = reduced ? nominalFont : f32(nominalFont * alpha);
            const label = this.textCache.getHudText(item.text, size, size !== nominalFont);
            const width = f32(label.width + pad), relY = f32(y - Math.floor(label.height / 2));
            ctx.fillStyle = this.palette.hexString(item.color);
            ctx.globalAlpha = alpha * .5;
            ctx.fillRect(f32(cx - width / 2), f32(top + relY), width, label.height);
            ctx.globalAlpha = alpha;
            ctx.drawImage(label.canvas, cx + Math.round(-label.width / 2), f32(top + Math.round(relY)));
            y = f32(y + f32(label.height + f32((reduced ? 1 : alpha) * gap)));
        }
        ctx.restore();
    }

    private scoreboardTopY(state: WorldState): number {
        const u = this.renderer.uiScale;
        if (this.renderer.minimapPlacement !== "top-right") return 32 * u;
        const mapBottom = this.renderer.minimapBottomY(state);
        return mapBottom > 0 ? mapBottom + 24 * u : 32 * u;
    }

    private drawBaseHud(ctx: CanvasRenderingContext2D, state: WorldState, w: number, h: number, dpr: number, now: number, dtSec: number, previousShade: number): void {
        const arena = state.arena;
        const rows = this.showScoreboard && arena && (arena.arenaFlags & ArenaFlags.hiddenScores) === 0
            ? Math.min(10, arena.scoreboardAmount) : 0;
        const bars = state.isAlive() && !!state.camera;
        const stats = this.statPanelSlide > 0.01 && state.camera?.statLimits.some(limit => limit > 0);
        const notes = bars ? state.notifications.length : 0;
        const { width, height } = ctx.canvas;
        this.renderer.layoutMinimap(state, width, height, dpr);
        const map = this.renderer.minimapRect;
        const topMap = this.renderer.minimapPlacement === "top-right";
        if ((!rows && !bars && !stats && !map.size) || !width || !height) {
            this.topRightBottom = 0;
            return;
        }
        const u = this.renderer.uiScale;
        const mapBottom = topMap ? this.renderer.minimapBottomY(state) : 0;
        const titleY = this.scoreboardTopY(state);
        // Full-width bands preserve clipped long labels. Vertical bounds include the caps, icon and
        // the biggest label's bitmap (40u * 1.4, centered 91u above the bottom).
        const rowBottomCss = rows > 0 ? titleY + (33 + 25 * (rows - 1) + 16) * u : 0;
        const rowHeight = rows > 0 ? Math.ceil(rowBottomCss * dpr + 2) : 0;
        const barHeight = bars ? Math.ceil((91 + 28) * u * dpr + 2) : 0;
        const mapTopHeight = topMap && map.size > 0 ? Math.ceil((mapBottom + 4) * dpr + 2) : 0;
        // Top of the legacy bottom-right minimap title bitmap is at roughly y - (41 + 14) * map.scale.
        const mapBottomHeight = !topMap && map.size > 0 ? height - Math.floor((map.y - 55 * map.scale) * dpr - 2) : 0;
        this.topRightBottom = topMap ? Math.max(mapBottom, rowBottomCss) : rowBottomCss;
        const statUnit = hudUnit(ctx.canvas, dpr);
        const scale = statUnit * dpr;
        let noteTop = 0, noteHeight = 0;
        if (notes) {
            // During the lobby exit the stack briefly clears the departing game-mode buttons.
            noteTop = Math.fround((24 + (this.motion.chrome >= HUD_VISIBLE ? 62 * previousShade : 0)) * scale);
            const font = Math.fround(20 * scale);
            const labelHeight = Math.max(1, Math.floor(font * 1.4));
            noteHeight = Math.ceil(noteTop + font / 2 + (notes - 1) * (labelHeight + 5 * scale) + Math.ceil(labelHeight / 2) + 1);
        }
        const topHeight = Math.min(height, Math.max(rowHeight, mapTopHeight, noteHeight));
        const statHeight = stats ? Math.ceil(255 * statUnit * dpr + 2) : 0;
        const bottomHeight = Math.min(height, Math.max(barHeight, mapBottomHeight, statHeight));
        const bottomY = height - bottomHeight;

        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalAlpha = 0.7;
        if (topHeight > bottomY && bottomHeight > 0) {
            // Very short viewports can overlap; opacity must still be applied to the group once.
            const hud = this.scoreboardSurface = prepareHudSurface(this.scoreboardSurface, width, height, dpr, 0);
            if (stats) this.drawStatUpgrades(hud, state, h, statUnit, dpr);
            this.renderer.drawMinimap(hud, state, dpr, this.interactive ? undefined : "diep.io");
            if (rows) this.drawScoreboard(hud, state, w, dpr);
            if (bars) this.drawLevelAndScoreBar(hud, state, w, h, dpr, dtSec);
            if (notes) this.drawNotifications(hud, state, now, scale, noteTop);
            ctx.drawImage(hud.canvas, 0, 0);
        } else {
            if (topHeight > 0) {
                const hud = this.scoreboardSurface = prepareHudSurface(this.scoreboardSurface, width, topHeight, dpr, 0);
                if (topMap) this.renderer.drawMinimap(hud, state, dpr, this.interactive ? undefined : "diep.io");
                if (rows) this.drawScoreboard(hud, state, w, dpr);
                if (notes) this.drawNotifications(hud, state, now, scale, noteTop);
                ctx.drawImage(hud.canvas, 0, 0);
            }
            if (bottomHeight > 0) {
                const hud = this.bottomSurface = prepareHudSurface(this.bottomSurface, width, bottomHeight, dpr, bottomY);
                if (stats) this.drawStatUpgrades(hud, state, h, statUnit, dpr);
                if (!topMap) this.renderer.drawMinimap(hud, state, dpr, this.interactive ? undefined : "diep.io");
                if (bars) this.drawLevelAndScoreBar(hud, state, w, h, dpr, dtSec);
                ctx.drawImage(hud.canvas, 0, bottomY);
            }
        }
        ctx.restore();
    }

    private drawScoreboard(ctx: CanvasRenderingContext2D, state: WorldState, viewW: number, dpr: number): void {
        const arena = state.arena!;
        if ((arena.arenaFlags & ArenaFlags.hiddenScores) !== 0) return;
        const count = Math.min(10, arena.scoreboardAmount);
        if (count <= 0) return;

        const u = this.renderer.uiScale;
        const barLen = 200 * u;
        const barOuterW = 20 * u;
        const barInnerW = 15 * u;
        const halfPixel = 0.5 / dpr;
        const x1 = viewW - 30 * u + halfPixel;
        const x0 = x1 - barLen;
        const centerX = (x0 + x1) * 0.5;
        const titleY = this.scoreboardTopY(state);

        ctx.save();
        this.textCache.drawHudText(ctx, "Scoreboard", centerX - halfPixel, titleY, 24 * u, dpr);

        const maxScore = arena.scoreboardScores[0];
        let y = titleY + 33 * u + halfPixel;
        const rowPitch = 25 * u;

        ctx.lineCap = "round";

        for (let i = 0; i < count; i++) {
            const score = arena.scoreboardScores[i];
            const name = arena.scoreboardNames[i] || "";
            const suffix = arena.scoreboardSuffixes[i] || "";
            const col = this.palette.get(arena.scoreboardColors[i]);
            const ratio = maxScore > 0 ? Math.max(0, Math.min(1, score / maxScore)) : 1;

            // Exact WASM pill bar (trace-basic-lv45 calls 316..332): outer black 20px, inner colored 15px
            ctx.strokeStyle = "#000000";
            ctx.lineWidth = barOuterW;
            ctx.beginPath();
            ctx.moveTo(x0, y);
            ctx.lineTo(x1, y);
            ctx.stroke();

            ctx.strokeStyle = col.fill;
            ctx.lineWidth = barInnerW;
            ctx.beginPath();
            ctx.moveTo(x0, y);
            ctx.lineTo(x0 + barLen * ratio, y);
            ctx.stroke();

            // Exact WASM mini tank icon on right end of scoreboard bar (calls 337..338)
            const tankId = arena.scoreboardTanks[i];
            const tankDef = this.net.getTank(tankId);
            if (tankDef) {
                this.tankSprites.draw(ctx, tankDef, this.palette, x1 - halfPixel, y - halfPixel,
                    .13 * this.previewScale, dpr, Math.PI, false);
            }

            const label = `${name || "unnamed"}${suffix ? " " + suffix : ""} - ${formatScoreShort(score)}`;
            this.textCache.drawHudText(ctx, label, centerX - halfPixel, y - halfPixel, 15 * u, dpr);
            y += rowPitch;
        }

        ctx.restore();
    }

    private drawLevelAndScoreBar(
        ctx: CanvasRenderingContext2D,
        state: WorldState,
        viewW: number,
        viewH: number,
        dpr: number,
        dtSec: number
    ): void {
        const cam = state.camera!;
        const player = state.getPlayer();
        const tankDef = this.net.getTank(cam.tank);
        const tankName = cam.tankOverride || tankDef?.name || "Tank";
        const playerName = player?.name || "";

        const u = this.renderer.uiScale;
        const halfPixel = 0.5 / dpr;
        const cx = viewW * 0.5 + halfPixel;
        const dtMs = Math.min(1000, Math.max(0, dtSec * 1000));
        const smooth = 1 - Math.pow(0.9, dtMs / (1000 / 60));

        const targetProgress = cam.levelbarMax > 0 ? Math.max(0, Math.min(1, cam.levelbarProgress / cam.levelbarMax)) : 1;
        if (Math.abs(targetProgress - this.displayLevelProgress) > 0.6) {
            this.displayLevelProgress = targetProgress;
        } else {
            this.displayLevelProgress += (targetProgress - this.displayLevelProgress) * smooth;
        }
        if (Math.abs(cam.cameraScore - this.displayScore) > 50000 || cam.cameraScore < this.displayScore) {
            this.displayScore = cam.cameraScore;
        } else {
            this.displayScore += (cam.cameraScore - this.displayScore) * smooth;
        }

        ctx.save();
        ctx.lineCap = "round";

        // Reference level bar: 400-unit span, 24 / 18 stroke, aligned to the backing half-pixel.
        const lvlSpan = Math.min(400 * u, viewW * 0.38);
        const lvlY = viewH - 34.5 * u + halfPixel;
        const lvlX0 = cx - lvlSpan * 0.5;
        const lvlX1 = cx + lvlSpan * 0.5;
        const progress = Math.max(0, Math.min(1, this.displayLevelProgress));

        ctx.strokeStyle = "#000000";
        ctx.lineWidth = 24 * u;
        ctx.beginPath();
        ctx.moveTo(lvlX0, lvlY);
        ctx.lineTo(lvlX1, lvlY);
        ctx.stroke();

        ctx.strokeStyle = this.palette.xpBarColor;
        ctx.lineWidth = 18 * u;
        ctx.beginPath();
        ctx.moveTo(lvlX0, lvlY);
        ctx.lineTo(lvlX0 + lvlSpan * progress, lvlY);
        ctx.stroke();

        this.textCache.drawHudText(ctx, `Lvl ${cam.level} ${tankName}`, cx - halfPixel, lvlY - halfPixel, 16 * u, dpr);

        // Reference score bar: 300-unit span, 20 / 15 stroke.
        const scSpan = Math.min(300 * u, lvlSpan * 0.75);
        const scY = viewH - 58.5 * u + halfPixel;
        const scX0 = cx - scSpan * 0.5;
        const scX1 = cx + scSpan * 0.5;

        ctx.strokeStyle = "#000000";
        ctx.lineWidth = 20 * u;
        ctx.beginPath();
        ctx.moveTo(scX0, scY);
        ctx.lineTo(scX1, scY);
        ctx.stroke();

        ctx.strokeStyle = this.palette.scoreBarColor;
        ctx.lineWidth = 15 * u;
        ctx.beginPath();
        ctx.moveTo(scX0, scY);
        ctx.lineTo(scX1, scY);
        ctx.stroke();

        this.textCache.drawHudCounter(ctx, `Score: ${formatNumber(Math.round(this.displayScore))}`,
            cx - halfPixel, scY - halfPixel, 15 * u, dpr);

        // Player name above score bar (calls 473..474)
        if (playerName) {
            this.textCache.drawHudText(ctx, playerName, cx - halfPixel, viewH - 91 * u, 40 * u, dpr);
        }

        ctx.restore();
    }

    private updateStatPanel(state: WorldState, viewH: number, u: number, dtSec: number): void {
        const cam = state.camera;
        if (!cam || (!state.isAlive() && !state.isShowingDeathScreen())) {
            this.statPanelSlide = 0;
            return;
        }
        const panelRight = Math.max(258, 80 + 24 * Math.max(...cam.statLimits)) * u;
        const target = cam.statsAvailable > 0 || this.input?.holdUpgradePreview || this.input?.holdMaxStat ? 1 : 0;
        if (this.reducedMotion) { this.statPanelSlide = target; return; }
        const rate = Math.fround(this.input?.holdMaxStat ? .15 : .05);
        const decay = Math.pow(1 - rate, Math.min(60, Math.max(0, dtSec * 60)));
        this.statPanelSlide = Math.fround(target + (this.statPanelSlide - target) * decay);
        if (Math.abs(this.statPanelSlide - target) < .00001) this.statPanelSlide = target;
    }

    private drawStatUpgrades(ctx: CanvasRenderingContext2D, state: WorldState, viewH: number, u: number, dpr: number): void {
        const cam = state.camera!, alive = state.isAlive();
        const rowPitch = 24 * u;
        const bottomRowY = Math.floor((viewH - 40 * u) * dpr) / dpr;
        const rows = cam.statLimits.reduce((count, limit) => count + +(limit > 0), 0);
        const topRowY = bottomRowY - (rows - 1) * rowPitch;
        const f32 = Math.fround, scale = f32(u * dpr);
        const backX0 = f32(f32(f32(10 * scale) + f32(30 * scale)) + (1 - this.statPanelSlide) * f32(-400 * scale));
        const rawX0 = backX0 / dpr;
        const x0 = Math.trunc(backX0) / dpr;
        const innerR = 8 * u;
        let row = 0, badgeX = rawX0;
        ctx.save();
        const queue = this.input?.statQueue;
        // f964 packs only enabled rows bottom-up. The hotkey still names the original stat,
        // and each extra allowed point adds 24 units (Smasher: four 270-unit bars).
        for (let statId = 0; statId < STAT_COUNT; statId++) {
            const keyDigit = STAT_COUNT - statId;
            const limit = cam.statLimits[statId] || 0;
            const level = cam.statLevels[statId] || 0;
            const name = cam.statNames[statId] || "";
            if (limit <= 0) continue;
            const cy = bottomRowY - row++ * rowPitch;
            const barLen = (24 * limit + 30) * u;
            const x1 = x0 + barLen;
            const plusLeft = x1 - 30 * u;
            badgeX = Math.max(badgeX, rawX0 + barLen);

            let queued = 0;
            if (queue) for (const id of queue) if (id === statId) queued++;

            const color = this.palette.statColors[statId] || "#85ff43";
            const canClick = level < limit;

            // 1. Exact WASM dark rounded pill bar (lineWidth = 20*u)
            ctx.lineCap = "round";
            ctx.strokeStyle = "#000000";
            ctx.lineWidth = 20 * u;
            ctx.beginPath();
            ctx.moveTo(x0, cy);
            ctx.lineTo(x1, cy);
            ctx.stroke();

            // 2. Segments inside bar (left of '+' cap), cleanly clipped inside the inner rounded pill
            const segLeft = x0 - innerR;
            const segRight = plusLeft - 2 * u;
            // f441: 20-unit segments on a 24-unit pitch; the first includes the left cap.
            const segW = 20 * u;
            const segH = innerR * 2;
            const segY = cy - innerR;

            if (level > 0 || queued > 0) {
                ctx.save();
                ctx.beginPath();
                ctx.arc(x0, cy, innerR, Math.PI * 0.5, Math.PI * 1.5, false);
                ctx.lineTo(segRight, segY);
                ctx.lineTo(segRight, segY + segH);
                ctx.closePath();
                ctx.clip();

                for (let s = 0; s < Math.min(limit, level + queued); s++) {
                    const sx = s === 0 ? segLeft : x0 + s * rowPitch;
                    const width = segW + (s === 0 ? innerR : 0);
                    ctx.fillStyle = s < level ? color : "rgba(255,255,255,0.48)";
                    // f441/f133 append rectangles to a path, rather than using fillRect's
                    // fast raster path, which differs at fractional DPR segment boundaries.
                    ctx.beginPath();
                    ctx.rect(sx, segY, width, segH);
                    ctx.fill();
                }
                ctx.restore();
            }

            // 3. Exact WASM right '+' button pill cap (rectangle + right semicircle radius 8*u, calls 489..499)
            const isHover =
                this.mouseX >= x0 - 10 * u &&
                this.mouseX <= x1 + 10 * u &&
                this.mouseY >= cy - 10 * u &&
                this.mouseY <= cy + 10 * u;

            ctx.fillStyle =
                canClick && cam.statsAvailable > 0
                    ? color
                    : canClick
                        ? "#888888"
                        : "#555555";
            ctx.beginPath();
            ctx.arc(x1, cy, innerR, -Math.PI * 0.5, Math.PI * 0.5, false);
            ctx.lineTo(plusLeft, cy + innerR);
            ctx.lineTo(plusLeft, cy - innerR);
            ctx.closePath();
            ctx.fill();

            if (isHover && canClick) {
                ctx.fillStyle = "rgba(255,255,255,0.28)";
                ctx.fill();
            }

            // 4. Exact WASM black '+' cross (lineCap square, lineWidth 4*u, 8x8 px, calls 794..803)
            const crossX = x1 - 11 * u;
            const crossHalf = 4 * u;
            ctx.lineCap = "square";
            ctx.strokeStyle = "#000000";
            ctx.lineWidth = 4 * u;
            ctx.beginPath();
            ctx.moveTo(crossX, cy - crossHalf);
            ctx.lineTo(crossX, cy + crossHalf);
            ctx.moveTo(crossX - crossHalf, cy);
            ctx.lineTo(crossX + crossHalf, cy);
            ctx.stroke();

            const textY = Math.round(cy * dpr) / dpr;
            this.textCache.drawHudText(ctx, name, x0 + (12 * limit + .75) * u, textY, 13 * u, dpr);
            this.textCache.drawHudText(ctx, `[${keyDigit}]`, x1 - 43.5 * u, textY, 10 * u, dpr);

            if (this.needsHitboxes && alive && canClick) {
                this.hitboxes.push({
                    x: x0 - 10 * u,
                    y: cy - (this.lobbyTouch ? 12 : 11) * u,
                    w: barLen + 20 * u,
                    h: (this.lobbyTouch ? 24 : 22) * u,
                    cursor: "pointer",
                    keyCode: 48 + keyDigit,
                    onClick: () => this.input?.handleStatKey(statId),
                });
            }
        }

        if (cam.statsAvailable > 0) {
            ctx.translate(badgeX, topRowY - 25 * u);
            ctx.rotate(-Math.PI / 8);
            const h = Math.floor(Math.fround(24 * u * dpr) * 1.4) / dpr;
            this.textCache.drawHudText(ctx, `x${cam.statsAvailable}`, 0, h / 2, 24 * u, dpr, "left", false);
        }

        ctx.restore();
    }

    private drawTankUpgrades(ctx: CanvasRenderingContext2D, state: WorldState, now: number, dpr: number, dtSec: number, alive: boolean): void {
        const cam = state.camera;
        const u = this.previewScale / dpr;
        const currentTank = alive && cam ? this.net.getTank(cam.tank) : null;
        const tankId = currentTank?.id ?? -1;
        if (tankId !== this.lastUpgradeTankId) {
            this.lastUpgradeTankId = tankId;
            if (this.interactive) this.upgradesIgnored = false;
        }
        if (this.interactive && this.upgradesIgnored && cam && (cam.level >= this.upgradesResumeLevel ||
            (this.mouseX < 30 * u && this.mouseY < ctx.canvas.height / (2 * dpr)))) {
            this.upgradesIgnored = false;
        }
        if (this.upgradesIgnored) {
            this.upgradePanel = null;
            return;
        }
        const eligible = this.eligibleUpgrades;
        eligible.length = 0;
        if (currentTank && cam) {
            for (const id of currentTank.upgrades) {
                const def = this.net.getTank(id);
                if (def && cam.level >= (def.levelRequirement || 0)) eligible.push(def);
            }
        }
        // A confirmed choice set starts a fresh entrance, without retaining the old tier.
        // f451's .9-per-60Hz-frame easing is shared; the grid travels as one unit so its
        // columns cannot overlap while entering, unlike independently moving WASM cards.
        let panel = this.upgradePanel;
        const target = eligible.length ? 1 : 0;
        if (target) {
            if (!panel || panel.items.length !== eligible.length || !panel.items.every((def, i) => def === eligible[i])) {
                panel = this.upgradePanel = { items: eligible.slice(), progress: 0 };
            }
        }
        if (!panel) return;
        const reduced = this.reducedMotion;
        if (reduced) panel.progress = target;
        else if (panel.progress !== target) {
            const decay = Math.pow(.9, Math.min(60, Math.max(0, dtSec * 60)));
            panel.progress = Math.fround(target + (panel.progress - target) * decay);
            if (Math.abs(panel.progress - target) < .00001) panel.progress = target;
        }
        if (!target && panel.progress < .001) {
            this.upgradePanel = null;
            return;
        }

        const cols = panel.items.length > 6 ? 3 : 2;
        const width = UPGRADE_PAD + (cols - 1) * UPGRADE_PITCH + UPGRADE_CARD + 24;
        const height = 108 + Math.ceil(panel.items.length / cols) * 110;
        const w = Math.min(ctx.canvas.width, Math.max(1, Math.ceil(width * u * dpr)));
        const h = Math.min(ctx.canvas.height, Math.max(1, Math.ceil(height * u * dpr)));
        const menu = this.upgradesSurface = prepareHudSurface(this.upgradesSurface, w, h, dpr, 0);
        this.drawUpgradeCards(menu, panel, cols, u, dpr, reduced ? 0 : now / 3000, target ? cam!.level : -1);
        this.compositeUpgrades(ctx, menu);
    }

    private drawUpgradeCards(menu: CanvasRenderingContext2D, panel: UpgradePanel, cols: number, u: number, dpr: number, spin: number, level: number): void {
        const eligible = panel.items, enabled = level >= 0;
        const padX = UPGRADE_PAD * u;
        const startY = 70 * u;
        const rows = Math.ceil(eligible.length / cols);
        const gridW = ((cols - 1) * UPGRADE_PITCH + UPGRADE_CARD) * u;
        const cardSize = UPGRADE_CARD * u;
        const bottomY = startY + rows * 110 * u;
        // A new column count resets the entrance off-screen, never in the middle of a slide.
        const shift = (UPGRADE_PAD + (cols - 1) * UPGRADE_PITCH + UPGRADE_CARD + 24) * u * (panel.progress - 1);
        const tankAtDraw = this.net.state.camera?.tank;

        for (let i = 0; i < eligible.length; i++) {
            const def = eligible[i];
            const col = i % cols;
            const row = Math.floor(i / cols);
            const cx = shift + padX + col * UPGRADE_PITCH * u;
            const cy = startY + row * 110 * u;
            const isHover = enabled &&
                this.mouseX >= cx && this.mouseX <= cx + cardSize && this.mouseY >= cy && this.mouseY <= cy + cardSize;

            const bg = this.palette.upgradeCardColors[i % this.palette.upgradeCardColors.length];

            this.tiles.draw(menu, cx + cardSize * .5 - .5 / dpr, cy + cardSize * .5 - .5 / dpr, u, dpr, 95, 95, 10, bg, "#555555", isHover);
            this.tankSprites.draw(menu, def, this.palette, cx + cardSize * .5, cy + 52.5 * u,
                .4 * this.previewScale, dpr, spin, true);

            this.textCache.drawHudText(menu, def.name, cx + cardSize * .5, cy + (90 + .25) * u, 14 * u, dpr, "center", false);

            // For bridged input, wait until the pointer hit region is shared by both clients.
            if (this.needsHitboxes && enabled && (this.interactive || panel.progress >= .95)) this.hitboxes.push({
                x: cx,
                y: cy,
                w: cardSize,
                h: cardSize,
                cursor: "pointer",
                onClick: () => {
                    if (this.net.state.camera?.tank === tankAtDraw) this.net.sendTankUpgrade(def.id);
                },
            });
        }

        const igY = bottomY;
        const igW = 88 * u;
        const igH = 34 * u;
        const igX = padX + shift + (gridW - igW) * 0.5;
        const igHover = enabled &&
            this.mouseX >= igX && this.mouseX <= igX + igW && this.mouseY >= igY && this.mouseY <= igY + igH;

        if (!enabled) return;
        this.tiles.draw(menu, igX + igW * .5, igY + igH * .5, u, dpr, 80, 25, 8, "#adadad", "#555555", igHover);
        this.textCache.drawHudText(menu, "Ignore", igX + igW * .5, igY + igH * .5, 16 * u, dpr);
        this.textCache.drawHudText(menu, "Upgrades", padX + shift + gridW * .5, 39 * u + .5 / dpr, 24 * u, dpr);

        if (this.needsHitboxes && (this.interactive || panel.progress >= .95)) this.hitboxes.push({
            x: igX,
            y: igY,
            w: igW,
            h: igH,
            cursor: "pointer",
            onClick: () => {
                this.upgradesIgnored = true;
                this.upgradesResumeLevel = (Math.floor(level / 15) + 1) * 15;
            },
        });
    }

    private compositeUpgrades(ctx: CanvasRenderingContext2D, menu: CanvasRenderingContext2D): void {
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalAlpha = .9;
        ctx.drawImage(menu.canvas, 0, 0);
        ctx.restore();
    }

    private drawClassTreeOverlay(
        ctx: CanvasRenderingContext2D,
        state: WorldState,
        viewW: number,
        viewH: number,
        now: number,
        dpr: number,
    ): void {
        const cam = state.camera!;
        const current = this.net.getTank(cam.tank);
        if (!current) return;

        const w = Math.min(640, viewW - 80);
        const h = Math.min(340, viewH - 120);
        const x = (viewW - w) * 0.5;
        const y = (viewH - h) * 0.5;

        ctx.save();
        ctx.fillStyle = "rgba(32, 32, 32, 0.78)";
        ctx.strokeStyle = "#555555";
        ctx.lineWidth = 4;
        drawRoundedRect(ctx, x, y, w, h, 6);
        ctx.fill();
        ctx.stroke();

        // Matching flat diep.io two-tone header strip
        const headerH = 38;
        ctx.save();
        drawRoundedRect(ctx, x + 2, y + 2, w - 4, headerH, 4);
        ctx.clip();
        ctx.fillStyle = "#6e6e6e";
        ctx.fillRect(x, y, w, headerH);
        ctx.fillStyle = "rgba(0, 0, 0, 0.2)";
        ctx.fillRect(x, y + headerH * (7 / 12), w, headerH * (5 / 12));
        ctx.restore();
        ctx.strokeStyle = "#555555";
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(x, y + headerH);
        ctx.lineTo(x + w, y + headerH);
        ctx.stroke();

        this.textCache.drawOutlined(ctx, `Class Info: ${current.name} (Press Y to close)`, viewW * 0.5, y + headerH * 0.5, 16, "#ffffff", "#222222", 0.22, "center");

        this.tankSprites.draw(ctx, current, this.palette, x + 110, y + headerH + (h - headerH) * .5,
            .52 * dpr, dpr, this.reducedMotion ? 0 : now * .0005, false);

        const ups = (current.upgrades || [])
            .map((id) => this.net.getTank(id))
            .filter((d): d is TankDef => d !== null);

        if (ups.length === 0) {
            this.textCache.drawOutlined(ctx, "Max Tier Tank", x + w * 0.62, y + headerH + (h - headerH) * .5, 16, "#ffeb8e", "#222222", 0.22, "center");
        } else {
            const cols = Math.min(4, ups.length);
            const spacing = Math.min(115, (w - 220) / cols);
            const sx = x + 230;
            for (let i = 0; i < ups.length; i++) {
                const u = ups[i];
                const col = i % cols;
                const row = Math.floor(i / cols);
                const ux = sx + col * spacing + spacing * 0.4;
                const uy = y + 98 + row * 105;
                this.tankSprites.draw(ctx, u, this.palette, ux, uy, .24 * dpr, dpr, this.reducedMotion ? 0 : now * .0007, false);
                this.textCache.drawOutlined(ctx, `${u.name}`, ux, uy + 36, 12, "#ffffff", "#222222", 0.22, "center");
                this.textCache.drawOutlined(ctx, `Lv ${u.levelRequirement}`, ux, uy + 50, 10.5, "#ffeb8e", "#222222", 0.22, "center");
            }
        }
        ctx.restore();
    }

    private drawModeHints(ctx: CanvasRenderingContext2D, state: WorldState, viewW: number, viewH: number): void {
        if (!this.input) return;
        const badges: string[] = [];
        if (this.input.autoFire) badges.push("Auto Fire: ON (E)");
        if (this.input.autoSpin) badges.push("Auto Spin: ON (C)");
        if (this.input.autoTargetDisabled) badges.push("Auto Target: OFF (N)");
        if (badges.length === 0) return;

        const u = this.renderer.uiScale;
        const hasName = !!state.getPlayer()?.name;
        this.textCache.drawOutlined(
            ctx,
            badges.join("   "),
            viewW * 0.5,
            viewH - (hasName ? 124 : 84) * u,
            Math.max(11, Math.round(13 * u)),
            "#ffeb8e",
            "#333333",
            0.22,
            "center"
        );
    }

    private drawWaitingScreen(ctx: CanvasRenderingContext2D, state: WorldState, viewW: number, viewH: number): void {
        const arena = state.arena!;
        const secs = Math.max(0, Math.ceil(arena.ticksUntilStart * 0.04));
        const ready = (arena.arenaFlags & ArenaFlags.gameReadyStart) !== 0;
        const msg = ready ? `Starting in ${secs}s...` : `Waiting for ${arena.playersNeeded} more player(s)...`;

        ctx.fillStyle = "rgba(0,0,0,0.35)";
        ctx.fillRect(0, 0, viewW, viewH);
        this.textCache.drawOutlined(ctx, msg, viewW * 0.5, viewH * 0.5, 32, "#ffffff", "#333333", 0.2, "center");
    }

    private drawDeathScreen(ctx: CanvasRenderingContext2D, summary: DeathSummary,
        viewW: number, viewH: number, dpr: number, offset: number, enabled: boolean): void {
        const { tank } = summary;
        const u = hudUnit(ctx.canvas, dpr);
        const cx = viewW * 0.5;
        const cy = viewH * 0.5 + offset;
        ctx.save();
        if (this.reducedMotion) ctx.globalAlpha = this.motion.death;
        if (tank) {
            this.tankSprites.draw(ctx, tank, this.palette, cx + 100 * u, cy - 20 * u,
                .7 * this.previewScale, dpr, -Math.PI / 4, false);
        }
        this.textCache.drawHudText(ctx, summary.name, cx + 100 * u, cy + 54 * u, 18 * u, dpr);
        if (summary.killer) {
            this.textCache.drawHudText(ctx, "You were killed by:", cx, cy - 149.5 * u, 18 * u, dpr);
            this.textCache.drawHudText(ctx, summary.killer, cx, cy - 126 * u, 24 * u, dpr);
        } else {
            this.textCache.drawHudText(ctx, "You died!", cx, cy - 126 * u, 24 * u, dpr);
        }
        const anchor = cx - 99 * u;
        const rowY = cy - 49.5 * u;
        this.drawDeathLine(ctx, "Score:", summary.score, anchor, rowY, u, dpr);
        this.drawDeathLine(ctx, "Level:", summary.level, anchor, rowY + 33 * u, u, dpr);
        this.drawDeathLine(ctx, "Time Alive:", summary.time, anchor, rowY + 66 * u, u, dpr);
        const continueY = cy + 99 * u;
        const touch = this.interactive && this.touchPreference.matches;
        if (touch) {
            this.tiles.draw(ctx, cx, continueY, 1, dpr, 138, 40, 7, "#00b2e1", "#555555", false);
            this.textCache.drawHudText(ctx, "Continue", cx, continueY, 16, dpr);
        } else this.textCache.drawHudText(ctx, "(press enter to continue)", cx, continueY, 18 * u, dpr);
        ctx.restore();
        if (this.interactive && enabled) this.hitboxes.push({
            x: cx - 120 * u,
            y: continueY - Math.max(touch ? 22 : 0, 16 * u),
            w: 240 * u,
            h: Math.max(touch ? 44 : 0, 32 * u),
            cursor: "pointer",
            onClick: () => this.net.sendToRespawn(),
        });
    }

    private drawDeathLine(ctx: CanvasRenderingContext2D, label: string, value: string, x: number, y: number, u: number, dpr: number): void {
        const anchor = Math.round(x * dpr) / dpr;
        this.textCache.drawHudText(ctx, label, anchor, y, 18 * u, dpr, "right");
        this.textCache.drawHudText(ctx, value, anchor, y, 24 * u, dpr, "left");
    }

    private drawPerfHud(ctx: CanvasRenderingContext2D, state: WorldState, viewW: number, viewH: number, alive: boolean): void {
        const p = this.renderer.perf;
        const compact = this.interactive && viewW < 760;
        const fps = `${p.fps.toFixed(1)} FPS`;
        const text = !this.renderer.config.showPerf ? fps : compact
            ? `${fps} · ${this.net.pingMs}ms · R${p.renderMs.toFixed(1)}ms · D${state.lastDecodeUs.toFixed(0)}µs · ${p.visibleEntities}/${p.totalEntities}`
            : `${fps} · ${this.net.pingMs} ms · render ${p.renderMs.toFixed(2)} ms · decode ${state.lastDecodeUs.toFixed(0)} µs · ent ${p.visibleEntities}/${p.totalEntities}`;
        const x = compact || !this.interactive ? 6 : this.perfLeftOffset;
        const y = compact && !alive ? (this.sourceLink && !this.sourceLink.hidden ? viewH - 48 : viewH - 12) : compact ? 10 : 12;
        this.textCache.drawOutlinedDirect(
            ctx,
            text,
            x,
            y,
            compact ? 12 : 13,
            "#ffffff",
            "#000000",
            0.2,
            "left"
        );
    }
}
