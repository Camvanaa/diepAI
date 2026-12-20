import type { InputController } from "../../input/controller";
import type { DiepNetClient } from "../../net/client";
import { ArenaFlags, STAT_COUNT, type TankDef } from "../../protocol/constants";
import { NOTIFICATION_FADE_MS, type NotificationItem, type WorldState } from "../../protocol/state";
import type { ColorPalette } from "../../render/colors";
import { TankSpriteCache } from "../../render/geometry";
import { formatDuration, formatNumber, formatScoreShort } from "../../render/hud";
import type { WorldRenderer } from "../../render/world";
import { el, noFocus, paint, setShown, setStyle, setText, toggleClass, withIcon } from "./dom";
import { ICONS } from "./icons";
import { ArenaPanels } from "./panels";
import { type Convars, TOGGLES, loadPrefs } from "./settings";
import { TankCanvas } from "./tankCanvas";

type Screen = "lobby" | "game" | "death" | "wait";

const MODE_COLORS = ["#00b2e1", "#00e16e", "#f14e54", "#bf7ff5", "#768dfc", "#fcc376", "#f177dd"];
const DEATH_HANDOFF_MS = 500;
const MAX_TOASTS = 6;

interface StatRow {
    button: HTMLButtonElement;
    segs: HTMLElement;
    name: HTMLElement;
    limit: number;
    level: number;
    queued: number;
    freshUntil: number;
}

interface Card { button: HTMLButtonElement; preview: TankCanvas; def: TankDef }

interface BoardRow { li: HTMLLIElement; fill: HTMLElement; label: HTMLElement; icon: TankCanvas }

interface DeathSummary { tick: number; tank: TankDef | null; name: string; killer: string; score: string; level: string; time: string }

/** The standalone page's DOM interface. It reads the same state and calls the same actions as HudRenderer. */
export class ArenaHud {
    public showUpgrades = true;
    public showScoreboard = true;
    public upgradesIgnored = false;
    public showClassTree = false;
    public observeMenuTargets = false;
    public topRightBottom = 0;
    public perfLeftOffset = 6;

    private input: InputController | null = null;
    private readonly prefs = loadPrefs();
    private readonly sprites = new TankSpriteCache();
    private readonly motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    private readonly touchQuery = window.matchMedia("(pointer: coarse)");

    private readonly root: HTMLElement;
    private readonly scrim: HTMLElement;
    private readonly lobby: HTMLElement;
    private readonly nameInput: HTMLInputElement;
    private readonly playBtn: HTMLButtonElement;
    private readonly modes: HTMLElement;
    private readonly modeButtons = new Map<string, HTMLButtonElement>();
    private readonly status: HTMLElement;
    private readonly note: HTMLElement;
    private readonly panels: ArenaPanels;

    private readonly player: HTMLElement;
    private readonly badges: HTMLElement;
    private readonly pname: HTMLElement;
    private readonly scoreFill: HTMLElement;
    private readonly scoreLabel: HTMLElement;
    private readonly levelBar: HTMLElement;
    private readonly levelFill: HTMLElement;
    private readonly levelLabel: HTMLElement;

    private readonly stats: HTMLElement;
    private readonly statBadge: HTMLElement;
    private readonly statRows: StatRow[] = [];

    private readonly upgrades: HTMLElement;
    private readonly cardGrid: HTMLElement;
    private readonly restoreBtn: HTMLButtonElement;
    private cards: Card[] = [];
    private cardTank = -1;

    private readonly tr: HTMLElement;
    private readonly mapBox: HTMLElement;
    private readonly mapCtx: CanvasRenderingContext2D;
    private readonly players: HTMLElement;
    private readonly board: HTMLElement;
    private readonly boardList: HTMLOListElement;
    private readonly boardRows: BoardRow[] = [];

    private readonly toasts: HTMLElement;
    private readonly toastEls = new Map<NotificationItem, HTMLElement>();

    private readonly death: HTMLElement;
    private readonly killerLabel: HTMLElement;
    private readonly killer: HTMLElement;
    private readonly deathValues: HTMLElement[];
    private readonly deathTank: TankCanvas;
    private readonly deathTankName: HTMLElement;

    private readonly wait: HTMLElement;
    private readonly tree: HTMLElement;
    private readonly treeTitle: HTMLElement;
    private readonly treeCurrent: TankCanvas;
    private readonly treeList: HTMLElement;
    private treeItems: { def: TankDef; preview: TankCanvas }[] = [];
    private treeTank = -1;
    private readonly perf: HTMLElement;

    private screen: Screen | "" = "";
    private menuInteractive = true;
    private unitPx = 18;
    private compact = false;
    private viewW = 0;
    private viewH = 0;
    private mouseX = 0;
    private mouseY = 0;
    private deathSince?: number;
    private deathOpen = false;
    private deathSummary: DeathSummary | null = null;
    private displayScore = 0;
    private displayLevel = 0;
    private lastLevel = 0;
    private levelUpUntil = 0;
    private lastPlayerKey = 0;
    private lastUpgradeTankId = -9999;
    private upgradesResumeLevel = 0;
    private lastAvailable = 0;

    public constructor(
        private readonly stage: HTMLElement,
        private readonly canvas: HTMLCanvasElement,
        private readonly net: DiepNetClient,
        private readonly renderer: WorldRenderer,
        private readonly palette: ColorPalette,
        private readonly convars: Convars,
    ) {
        document.documentElement.dataset.ui = "arena";
        const sourceLink = document.getElementById("source-link");

        this.root = el("div", "", { id: "arena-hud" });
        this.scrim = el("div", "ah-layer ah-scrim");

        // Lobby
        this.nameInput = el("input", "ah-name", { type: "text", maxlength: 16, "aria-label": "Nickname", enterkeyhint: "go",
            autocomplete: "off", autocapitalize: "none", spellcheck: "false" });
        try { this.nameInput.value = window.localStorage.getItem("name") ?? ""; } catch {}
        this.nameInput.addEventListener("keydown", e => {
            if (e.code === "Enter" && !e.isComposing && e.keyCode !== 229 && !e.repeat) {
                e.preventDefault();
                this.triggerSpawn();
            }
        });
        this.playBtn = el("button", "ab ab-green ah-play", { type: "button", "aria-label": "Spawn" },
            [el("span", "ah-play-label", {}, ["Play"])]);
        this.playBtn.insertAdjacentHTML("beforeend", ICONS.play);
        noFocus(this.playBtn);
        this.playBtn.addEventListener("click", () => this.triggerSpawn());
        this.modes = el("div", "adark ah-modes", { role: "group", "aria-label": "Game mode" });
        this.status = el("div", "ah-status ol", { role: "status" });
        this.note = el("div", "ah-note ol");
        const form = el("form", "ah-form", { autocomplete: "off" }, [this.nameInput, this.playBtn]);
        form.addEventListener("submit", e => e.preventDefault());
        this.lobby = el("section", "ah-layer ah-lobby", { "aria-label": "diepAI" }, [
            el("h1", "ah-title", {}, ["diep", el("b", "", {}, ["AI"])]),
            el("div", "ah-called ol", {}, ["This tank is called..."]),
            form, this.modes, this.status, this.note,
            el("div", "ah-hint ah-desk ol", {}, ["(press Enter to spawn)"]),
        ]);

        const applyPrefs = () => {
            document.documentElement.dataset.motion = this.prefs.motion ? "on" : "off";
            this.viewW = 0; // re-scale on the next frame
        };
        this.panels = new ArenaPanels(net, convars, this.prefs, applyPrefs, sourceLink);
        applyPrefs();

        // Bottom center
        this.badges = el("div", "ah-badges");
        this.pname = el("div", "ah-pname ol");
        this.scoreFill = el("i");
        this.scoreLabel = el("span", "ol");
        this.levelFill = el("i");
        this.levelLabel = el("span", "ol");
        this.levelBar = el("div", "ah-bar ah-level", {}, [this.levelFill, this.levelLabel]);
        this.player = el("div", "ah-layer ah-player", {}, [this.badges, this.pname,
            el("div", "ah-bar ah-score", {}, [this.scoreFill, this.scoreLabel]), this.levelBar]);

        // Bottom left
        this.statBadge = el("div", "ah-stat-badge ol");
        this.stats = el("div", "ah-stats", { role: "group", "aria-label": "Stat upgrades" }, [this.statBadge]);
        for (let statId = 0; statId < STAT_COUNT; statId++) {
            const segs = el("span", "ah-segs");
            const name = el("span", "ah-stat-name ol");
            const plus = withIcon(el("span", "ah-plus"), ICONS.plus);
            const button = el("button", "ah-stat", { type: "button" },
                [segs, plus, name, el("span", "ah-stat-key ol", {}, [`[${STAT_COUNT - statId}]`])]);
            noFocus(button);
            button.hidden = true;
            button.addEventListener("click", () => this.input?.handleStatKey(statId));
            this.stats.append(button);
            this.statRows.push({ button, segs, name, limit: -1, level: -1, queued: -1, freshUntil: 0 });
        }

        // Top left
        this.cardGrid = el("div", "ah-cards");
        const ignoreBtn = el("button", "ab ab-gray ah-ignore", { type: "button" }, ["Ignore"]);
        noFocus(ignoreBtn);
        ignoreBtn.addEventListener("click", () => {
            this.upgradesIgnored = true;
            this.upgradesResumeLevel = (Math.floor((this.net.state.camera?.level ?? 0) / 15) + 1) * 15;
        });
        this.upgrades = el("section", "ah-upgrades", { "aria-label": "Upgrades" },
            [el("div", "ah-up-title ol", {}, ["Upgrades"]), this.cardGrid, ignoreBtn]);
        this.upgrades.inert = true;
        this.restoreBtn = withIcon(el("button", "ab ab-gray ah-restore", { type: "button", "aria-label": "Show upgrades" }), ICONS.arrow);
        this.restoreBtn.append("Upgrades");
        this.restoreBtn.hidden = true;
        noFocus(this.restoreBtn);
        this.restoreBtn.addEventListener("click", () => { this.upgradesIgnored = false; });

        // Top right
        const mapCanvas = el("canvas", "", { "aria-hidden": "true" });
        this.mapCtx = mapCanvas.getContext("2d")!;
        this.mapBox = el("div", "ah-map", {}, [mapCanvas]);
        this.players = el("div", "ah-players ol");
        this.boardList = el("ol");
        this.board = el("section", "ah-board", { "aria-label": "Scoreboard" }, [el("div", "ah-board-head ol", {}, ["Scoreboard"]), this.boardList]);
        this.tr = el("div", "ah-tr", {}, [this.mapBox, this.players, this.board]);
        this.mapBox.hidden = this.players.hidden = this.board.hidden = true;

        this.toasts = el("div", "ah-toasts", { "aria-live": "polite" });

        // Death
        this.killerLabel = el("div", "ah-killer-label ol");
        this.killer = el("div", "ah-killer ol");
        this.deathValues = [el("dd", "ol"), el("dd", "ol"), el("dd", "ol")];
        const labels = ["Score:", "Level:", "Time Alive:"];
        this.deathTank = new TankCanvas(this.sprites);
        this.deathTankName = el("span", "ol");
        const continueBtn = el("button", "ab ab-blue ah-continue", { type: "button" }, ["Continue"]);
        noFocus(continueBtn);
        continueBtn.addEventListener("click", () => {
            if (this.net.state.isShowingDeathScreen()) this.net.sendToRespawn();
        });
        this.death = el("section", "ah-layer ah-death", { "aria-label": "Game over" }, [
            this.killerLabel, this.killer,
            el("div", "adark ah-death-card", {}, [
                el("dl", "ah-death-stats", {}, labels.flatMap((label, i) => [el("dt", "ol", {}, [label]), this.deathValues[i]])),
                el("div", "ah-death-tank", {}, [this.deathTank.el, this.deathTankName]),
            ]),
            continueBtn,
            el("div", "ah-hint ah-desk ol", {}, ["(press Enter to continue)"]),
        ]);

        this.wait = el("div", "ah-layer ah-wait ol");

        // Class tree
        this.treeTitle = el("h2", "ol");
        const treeClose = withIcon(el("button", "ax", { type: "button", "aria-label": "Close class tree" }), ICONS.close);
        noFocus(treeClose);
        treeClose.addEventListener("click", () => { this.showClassTree = false; });
        this.treeCurrent = new TankCanvas(this.sprites);
        this.treeList = el("div", "ah-tree-list");
        this.tree = el("section", "ap ah-layer ah-tree", { "aria-label": "Class tree" }, [
            el("div", "ah-modal-head", {}, [this.treeTitle, treeClose]),
            el("div", "ah-tree-body", {}, [el("div", "ah-tree-current", {}, [this.treeCurrent.el]), this.treeList]),
            el("div", "ah-tree-hint ol", {}, ["Press Y to close"]),
        ]);

        this.perf = el("div", "ah-perf");
        this.perf.hidden = true;

        for (const layer of [this.lobby, this.death, this.tree]) layer.inert = true;
        this.root.append(this.scrim, this.wait, this.tr, this.toasts, this.player, this.stats, this.upgrades, this.restoreBtn,
            this.lobby, this.death, this.tree, this.panels.menu, this.panels.modal, this.perf);
        stage.append(this.root);

        if (typeof ResizeObserver !== "undefined") new ResizeObserver(() => this.measureTopRight()).observe(this.tr);
    }

    /** Apply saved display options once the console variables exist. URL flags keep priority. */
    public applySavedSettings(): void {
        const params = new URLSearchParams(window.location.search);
        for (const { convar } of TOGGLES) {
            const value = this.prefs.convars[convar];
            if (value === undefined) continue;
            if ((convar === "ren_perf" && params.has("perf")) || (convar === "ren_fps" && (params.has("fps") || params.has("perf")))) continue;
            this.convars.set(convar, value);
        }
    }

    public setInputController(input: InputController): void {
        this.input = input;
    }

    public isTyping(): boolean {
        return document.activeElement === this.nameInput;
    }

    public get continueReady(): boolean {
        return this.deathOpen;
    }

    public setObservedNickname(name: string): void {
        if (this.nameInput.value !== name) this.nameInput.value = name;
    }

    public triggerSpawn(overrideName?: string): void {
        const state = this.net.state;
        if (!state.accepted || state.isAlive() || state.isShowingDeathScreen() || state.isWaitingStart()) return;
        const name = (overrideName !== undefined ? overrideName : this.nameInput.value).slice(0, 16);
        try { window.localStorage.setItem("name", name); } catch {}
        this.nameInput.blur();
        this.net.sendSpawn(name);
    }

    public refreshServerButtons(): void {
        const modes = [...this.modeButtons.keys()];
        if (this.net.servers.length === this.modeButtons.size && this.net.servers.every((s, i) =>
            modes[i] === s.gamemode && this.modeButtons.get(s.gamemode)?.getAttribute("aria-label") === (s.name || s.gamemode))) return;
        for (const btn of this.modeButtons.values()) btn.remove();
        this.modeButtons.clear();
        this.net.servers.forEach((s, i) => {
            const label = s.name || s.gamemode;
            const btn = el("button", "ab ah-mode", { type: "button", "aria-label": label }, [label]);
            paint(btn, MODE_COLORS[i % MODE_COLORS.length]);
            btn.disabled = !this.menuInteractive;
            noFocus(btn);
            btn.addEventListener("click", () => {
                if (this.net.currentGamemode !== s.gamemode) {
                    this.net.connect(s.gamemode);
                    this.updateActiveModeButton();
                }
            });
            this.modes.append(btn);
            this.modeButtons.set(s.gamemode, btn);
        });
        this.updateActiveModeButton();
    }

    public updateActiveModeButton(): void {
        for (const [mode, btn] of this.modeButtons) btn.setAttribute("aria-pressed", String(mode === this.net.currentGamemode));
    }

    public onPointerMove(x: number, y: number): void {
        this.mouseX = x;
        this.mouseY = y;
    }

    /** Menu items are DOM elements above the canvas, so a press that reaches the canvas never hits one. */
    public onPointerDown(_x: number, _y: number, _button: number): boolean {
        return false;
    }

    private targetAt(x: number, y: number): HTMLElement | null {
        const { left, top } = this.canvas.getBoundingClientRect();
        const hit = document.elementFromPoint(left + x, top + y);
        if (!hit || hit === this.canvas || !this.stage.contains(hit) || hit.closest("[inert]")) return null;
        const target = hit.closest<HTMLElement>("button, a, input");
        return target && !(target as HTMLButtonElement).disabled ? target : null;
    }

    public hasMenuTarget(x: number, y: number): boolean {
        return !!this.targetAt(x, y);
    }

    public menuKeyAt(_x: number, _y: number): number | undefined {
        return undefined;
    }

    public selectMenuTarget(x: number, y: number): void {
        const target = this.targetAt(x, y);
        if (target instanceof HTMLInputElement) target.focus({ preventScroll: true });
        else target?.click();
    }

    public onEnterPressed(): void {
        const state = this.net.state;
        if (state.isShowingDeathScreen()) this.net.sendToRespawn();
        else if (!state.isAlive() && !state.isWaitingStart()) this.triggerSpawn();
    }

    private get reducedMotion(): boolean {
        return this.motionQuery.matches || !this.prefs.motion;
    }

    private measureTopRight(): void {
        const visible = !this.mapBox.hidden || !this.board.hidden || !this.players.hidden;
        this.topRightBottom = visible ? this.tr.offsetTop + this.tr.offsetHeight : 0;
    }

    private setScreen(screen: Screen): void {
        if (screen === this.screen) return;
        this.screen = screen;
        this.root.dataset.screen = screen;
        const menu = screen === "lobby" || screen === "death";
        toggleClass(this.scrim, "is-on", menu);
        toggleClass(this.lobby, "is-on", screen === "lobby");
        this.lobby.inert = screen !== "lobby";
        toggleClass(this.player, "is-on", screen === "game");
        toggleClass(this.wait, "is-on", screen === "wait");
        this.panels.setShown(menu);
        if (screen !== "lobby" && document.activeElement === this.nameInput) this.nameInput.blur();
    }

    private layout(viewW: number, viewH: number): void {
        if (viewW === this.viewW && viewH === this.viewH) return;
        this.viewW = viewW;
        this.viewH = viewH;
        const base = Math.max(viewW / 1920, viewH / 1080);
        const u = Math.max(this.touchQuery.matches ? .7 : .62, Math.min(1.5, base)) * this.prefs.scale;
        this.unitPx = 18 * u;
        setStyle(this.root, "--u", u.toFixed(4));
        this.compact = viewW <= 560 || viewH <= 520;
        if (this.root.hasAttribute("data-compact") !== this.compact) this.root.toggleAttribute("data-compact", this.compact);
    }

    public render(_ctx: CanvasRenderingContext2D, state: WorldState, viewW: number, viewH: number, dpr: number,
        now: number, dtSec: number, previewNow = now): void {
        const alive = state.isAlive();
        const deathScreen = state.isShowingDeathScreen();
        const waiting = state.isWaitingStart();
        const lobby = !alive && !deathScreen && !waiting;
        this.layout(viewW, viewH);
        this.setScreen(alive ? "game" : deathScreen ? "death" : waiting ? "wait" : "lobby");

        const menuInteractive = lobby || deathScreen;
        if (menuInteractive !== this.menuInteractive) {
            this.menuInteractive = menuInteractive;
            for (const btn of this.modeButtons.values()) btn.disabled = !menuInteractive;
            if (menuInteractive) {
                this.upgradesIgnored = false;
                this.input?.clearStatQueue();
            }
        }
        state.pruneNotifications(now);

        if (lobby) this.updateLobby(state);
        this.updatePlayer(state, alive, dtSec, now);
        this.updateStats(state, alive, now);
        this.updateUpgrades(state, alive, dpr, previewNow);
        this.updateTopRight(state, alive, deathScreen, dpr);
        this.updateToasts(state, alive, now);
        this.updateDeath(state, deathScreen, now, dpr);
        if (waiting && state.arena) {
            const arena = state.arena, secs = Math.max(0, Math.ceil(arena.ticksUntilStart * 0.04));
            setText(this.wait, (arena.arenaFlags & ArenaFlags.gameReadyStart) !== 0
                ? `Starting in ${secs}s...` : `Waiting for ${arena.playersNeeded} more player(s)...`);
        }
        this.updateTree(state, alive, dpr, previewNow);
        this.updatePerf(state, viewW);
    }

    private updateLobby(state: WorldState): void {
        const ready = state.accepted && this.net.status === "connected";
        if (this.playBtn.disabled === ready) this.playBtn.disabled = !ready;
        let text = "", tone = "ok";
        if (this.net.status === "disconnected") { text = this.net.statusDetail || "Disconnected"; tone = "bad"; }
        else if (!state.accepted) { text = "Connecting..."; tone = "wait"; }
        else if (state.globalPlayerCount > 0) text = `${state.globalPlayerCount} ${state.globalPlayerCount === 1 ? "player" : "players"} online`;
        setText(this.status, text);
        if (this.status.dataset.tone !== tone) this.status.dataset.tone = tone;
        const level = state.camera?.respawnLevel ?? 0;
        setText(this.note, level > 1 ? `You will spawn at Level ${level}` : "");
        setShown(this.note, level > 1);
    }

    private updatePlayer(state: WorldState, alive: boolean, dtSec: number, now: number): void {
        const cam = state.camera;
        if (!alive || !cam) return;
        const player = state.getPlayer();
        const tank = this.net.getTank(cam.tank);
        const playerKey = player?.key ?? 0;
        if (playerKey !== this.lastPlayerKey) {
            this.lastPlayerKey = playerKey;
            this.lastLevel = cam.level;
            this.displayScore = cam.cameraScore;
        }
        setText(this.pname, player?.name || "");
        setShown(this.pname, !!player?.name);

        const dtMs = Math.min(1000, Math.max(0, dtSec * 1000));
        const smooth = 1 - Math.pow(0.9, dtMs / (1000 / 60));
        const target = cam.levelbarMax > 0 ? Math.max(0, Math.min(1, cam.levelbarProgress / cam.levelbarMax)) : 1;
        if (Math.abs(target - this.displayLevel) > 0.6) this.displayLevel = target;
        else this.displayLevel += (target - this.displayLevel) * smooth;
        if (Math.abs(cam.cameraScore - this.displayScore) > 50000 || cam.cameraScore < this.displayScore) this.displayScore = cam.cameraScore;
        else this.displayScore += (cam.cameraScore - this.displayScore) * smooth;

        setStyle(this.levelFill, "transform", `scaleX(${Math.max(0, Math.min(1, this.displayLevel)).toFixed(4)})`);
        setText(this.levelLabel, `Lvl ${cam.level} ${cam.tankOverride || tank?.name || "Tank"}`);
        setText(this.scoreLabel, `Score: ${formatNumber(Math.round(this.displayScore))}`);
        setStyle(this.levelFill, "--c", this.palette.xpBarColor);
        setStyle(this.scoreFill, "--c", this.palette.scoreBarColor);

        if (cam.level > this.lastLevel && !this.reducedMotion) {
            this.levelBar.classList.remove("is-up");
            void this.levelBar.offsetWidth;
            this.levelBar.classList.add("is-up");
            this.levelUpUntil = now + 700;
        } else if (this.levelUpUntil && now > this.levelUpUntil) {
            this.levelUpUntil = 0;
            this.levelBar.classList.remove("is-up");
        }
        this.lastLevel = cam.level;

        const fire = !!this.input?.autoFire, spin = !!this.input?.autoSpin;
        const noTarget = !!this.input?.autoTargetDisabled;
        const key = `${+fire}${+spin}${+noTarget}`;
        if (this.badges.dataset.key !== key) {
            this.badges.dataset.key = key;
            this.badges.replaceChildren(...[fire && "Auto Fire: ON (E)", spin && "Auto Spin: ON (C)", noTarget && "Auto Target: OFF (N)"]
                .filter((t): t is string => !!t).map(t => el("span", "ah-badge ol", {}, [t])));
        }
    }

    private updateStats(state: WorldState, alive: boolean, now: number): void {
        const cam = state.camera;
        if (!cam || !alive || !cam.statLimits.some(limit => limit > 0)) {
            toggleClass(this.stats, "is-open", false);
            this.stats.inert = true;
            this.lastAvailable = 0;
            return;
        }
        const queue = this.input?.statQueue;
        for (let statId = 0; statId < STAT_COUNT; statId++) {
            const row = this.statRows[statId];
            const limit = cam.statLimits[statId] || 0, level = Math.min(limit, cam.statLevels[statId] || 0);
            setShown(row.button, limit > 0);
            if (limit <= 0) continue;
            let queued = 0;
            if (queue) for (const id of queue) if (id === statId) queued++;
            if (limit !== row.limit) {
                row.level = row.queued = -1;
                row.segs.replaceChildren(...Array.from({ length: limit }, () => el("i")));
                setStyle(row.button, "--n", String(limit));
                row.limit = limit;
            }
            setStyle(row.button, "--c", this.palette.statColors[statId] || "#85ff43");
            setText(row.name, cam.statNames[statId] || "");
            const fresh = row.level >= 0 && level > row.level && !this.reducedMotion;
            if (level !== row.level || queued !== row.queued || (row.freshUntil && now > row.freshUntil)) {
                const segs = row.segs.children;
                for (let s = 0; s < limit; s++) {
                    const seg = segs[s];
                    toggleClass(seg, "on", s < level);
                    toggleClass(seg, "queued", s >= level && s < level + queued);
                    toggleClass(seg, "fresh", fresh && s >= row.level && s < level);
                }
                row.freshUntil = fresh ? now + 400 : 0;
                row.level = level;
                row.queued = queued;
            }
            const can = level < limit;
            toggleClass(row.button, "can", can);
            toggleClass(row.button, "avail", cam.statsAvailable > 0);
            if (row.button.disabled === can) row.button.disabled = !can;
            const label = `${cam.statNames[statId] || "Stat"} ${level}/${limit}`;
            if (row.button.getAttribute("aria-label") !== label) row.button.setAttribute("aria-label", label);
        }

        const open = cam.statsAvailable > 0 || !!this.input?.holdUpgradePreview || !!this.input?.holdMaxStat;
        toggleClass(this.stats, "is-open", open);
        toggleClass(this.stats, "is-fast", !!this.input?.holdMaxStat);
        if (this.stats.inert === open) this.stats.inert = !open;

        setShown(this.statBadge, cam.statsAvailable > 0);
        setText(this.statBadge, `x${cam.statsAvailable}`);
        if (cam.statsAvailable !== this.lastAvailable && cam.statsAvailable > 0 && !this.reducedMotion) {
            this.statBadge.classList.remove("bump");
            void this.statBadge.offsetWidth;
            this.statBadge.classList.add("bump");
        }
        this.lastAvailable = cam.statsAvailable;
    }

    private updateUpgrades(state: WorldState, alive: boolean, dpr: number, previewNow: number): void {
        const cam = state.camera;
        const current = alive && cam ? this.net.getTank(cam.tank) : null;
        const tankId = current?.id ?? -1;
        if (tankId !== this.lastUpgradeTankId) {
            this.lastUpgradeTankId = tankId;
            this.upgradesIgnored = false;
        }
        if (this.upgradesIgnored && cam && (cam.level >= this.upgradesResumeLevel ||
            (this.mouseX >= 0 && this.mouseX < 2 * this.unitPx && this.mouseY < this.viewH / 2))) {
            this.upgradesIgnored = false;
        }
        const eligible: TankDef[] = [];
        if (current && cam && this.showUpgrades) {
            for (const id of current.upgrades) {
                const def = this.net.getTank(id);
                if (def && cam.level >= (def.levelRequirement || 0)) eligible.push(def);
            }
        }
        setShown(this.restoreBtn, this.upgradesIgnored && eligible.length > 0);
        const on = eligible.length > 0 && !this.upgradesIgnored;
        if (on && (tankId !== this.cardTank || eligible.length !== this.cards.length || eligible.some((d, i) => d !== this.cards[i].def))) {
            this.buildCards(eligible, tankId);
        }
        toggleClass(this.upgrades, "is-on", on);
        if (this.upgrades.inert === on) this.upgrades.inert = !on;
        if (!on) return;
        const short = this.compact && this.viewH <= 520;
        setStyle(this.cardGrid, "--cols", String(this.cards.length > 6 || (short && this.cards.length > 4) ? 3 : 2));
        const inner = this.compact ? 4.7 * this.unitPx - 2 * .18 * this.unitPx : 6.3 * this.unitPx - 2 * .22 * this.unitPx;
        const size = Math.round(inner);
        const angle = this.reducedMotion ? 0 : previewNow / 3000;
        for (const card of this.cards) card.preview.draw(card.def, this.palette, size, dpr, .36 * inner / 95, angle, .43, true);
    }

    private buildCards(defs: TankDef[], tankId: number): void {
        this.cardTank = tankId;
        const colors = this.palette.upgradeCardColors;
        this.cards = defs.map((def, i) => {
            const preview = new TankCanvas(this.sprites);
            const button = el("button", "ah-card", { type: "button", "aria-label": `Upgrade to ${def.name}` },
                [preview.el, el("span", "ol", {}, [def.name])]);
            paint(button, colors[i % colors.length]);
            setStyle(button, "--i", String(i));
            noFocus(button);
            button.addEventListener("click", () => {
                if (this.net.state.camera?.tank === tankId) this.net.sendTankUpgrade(def.id);
            });
            return { button, preview, def };
        });
        this.cardGrid.replaceChildren(...this.cards.map(c => c.button));
        // A new tier slides in afresh even when the previous one was still showing.
        if (this.upgrades.classList.contains("is-on") && !this.reducedMotion) {
            this.upgrades.classList.add("is-reset");
            this.upgrades.classList.remove("is-on");
            void this.upgrades.offsetWidth;
            this.upgrades.classList.remove("is-reset");
        }
    }

    private updateTopRight(state: WorldState, alive: boolean, deathScreen: boolean, dpr: number): void {
        const arena = state.arena;
        const config = this.renderer.config;
        const mapOn = config.showMinimap && !!arena;
        const box = mapOn && (alive || deathScreen || config.minimapViewport);
        const playerCount = state.globalPlayerCount;
        const rows = this.showScoreboard && arena && (arena.arenaFlags & ArenaFlags.hiddenScores) === 0
            ? Math.min(10, arena.scoreboardAmount) : 0;
        let changed = false;
        if (this.mapBox.hidden === box) { this.mapBox.hidden = !box; changed = true; }
        const showPlayers = mapOn && playerCount > 0 && !this.screen.startsWith("lobby");
        if (this.players.hidden === showPlayers) { this.players.hidden = !showPlayers; changed = true; }
        if (this.board.hidden === rows > 0) { this.board.hidden = rows <= 0; changed = true; }
        if (showPlayers) setText(this.players, `${playerCount} players`);
        if (box) this.renderer.drawMinimapView(this.mapCtx, state, Math.round((this.compact ? 7 : 9.4) * this.unitPx), dpr, this.palette.background);

        if (rows > 0 && arena) {
            while (this.boardRows.length < rows) {
                const fill = el("i"), label = el("span", "ol"), icon = new TankCanvas(this.sprites);
                const li = el("li", "", {}, [fill, label, icon.el]);
                this.boardList.append(li);
                this.boardRows.push({ li, fill, label, icon });
                changed = true;
            }
            const max = arena.scoreboardScores[0];
            const iconSize = Math.round(1.9 * (this.compact ? .86 : 1) * this.unitPx);
            for (let i = 0; i < this.boardRows.length; i++) {
                const row = this.boardRows[i];
                if (row.li.hidden === i < rows) { row.li.hidden = i >= rows; changed = true; }
                if (i >= rows) continue;
                const score = arena.scoreboardScores[i];
                const name = arena.scoreboardNames[i] || "";
                const suffix = arena.scoreboardSuffixes[i] || "";
                const ratio = max > 0 ? Math.max(0, Math.min(1, score / max)) : 1;
                setStyle(row.fill, "--c", this.palette.get(arena.scoreboardColors[i]).fill);
                setStyle(row.fill, "transform", `scaleX(${ratio.toFixed(4)})`);
                setText(row.label, `${name || "unnamed"}${suffix ? " " + suffix : ""} - ${formatScoreShort(score)}`);
                row.icon.draw(this.net.getTank(arena.scoreboardTanks[i]), this.palette, iconSize, dpr, .13 * this.unitPx / 18, Math.PI, .5, false);
            }
        }
        if (changed) this.measureTopRight();
    }

    private updateToasts(state: WorldState, alive: boolean, now: number): void {
        const reduced = this.reducedMotion;
        let shown = 0;
        const live = new Set<NotificationItem>();
        if (alive) for (const item of state.notifications) {
            if (shown >= MAX_TOASTS) break;
            const t = Math.max(0, Math.min(1, (now - item.createdAt) / NOTIFICATION_FADE_MS, (item.expiresAt - now) / NOTIFICATION_FADE_MS));
            if (t <= 0) continue;
            live.add(item);
            let node = this.toastEls.get(item);
            if (!node) {
                node = el("div", "ah-toast ol", {}, [item.text]);
                const c = item.color >>> 0;
                setStyle(node, "--c", `rgba(${(c >> 16) & 255},${(c >> 8) & 255},${c & 255},.55)`);
                this.toastEls.set(item, node);
            }
            if (this.toasts.children[shown] !== node) this.toasts.insertBefore(node, this.toasts.children[shown] ?? null);
            shown++;
            const alpha = t * t * (3 - 2 * t);
            setStyle(node, "opacity", alpha >= 1 ? "1" : alpha.toFixed(3));
            setStyle(node, "transform", reduced || alpha >= 1 ? "none" : `translateY(${((alpha - 1) * .6).toFixed(3)}em) scale(${(.85 + .15 * alpha).toFixed(3)})`);
        }
        for (const [item, node] of this.toastEls) {
            if (live.has(item)) continue;
            node.remove();
            this.toastEls.delete(item);
        }
    }

    private updateDeath(state: WorldState, deathScreen: boolean, now: number, dpr: number): void {
        const cam = state.camera;
        if (!deathScreen || !cam) {
            this.deathSince = undefined;
            this.deathSummary = null;
            if (this.deathOpen) {
                this.deathOpen = false;
                toggleClass(this.death, "is-on", false);
                this.death.inert = true;
            }
            return;
        }
        this.deathSince ??= now;
        if (this.deathSummary?.tick !== cam.deathTick) {
            const tank = this.net.getTank(cam.tank);
            const s = this.deathSummary = { tick: cam.deathTick, tank, name: cam.tankOverride || tank?.name || "Tank", killer: cam.killedBy,
                score: formatNumber(cam.cameraScore), level: String(cam.level), time: formatDuration(cam.deathTick - cam.spawnTick) };
            setText(this.killerLabel, s.killer ? "You were killed by:" : "You died!");
            setText(this.killer, s.killer);
            setShown(this.killer, !!s.killer);
            setText(this.deathValues[0], s.score);
            setText(this.deathValues[1], s.level);
            setText(this.deathValues[2], s.time);
            setText(this.deathTankName, s.name);
            this.deathTank.draw(s.tank, this.palette, Math.round(7.5 * this.unitPx), dpr, .7 * this.unitPx / 18, -Math.PI / 4, .5, false);
        }
        if (!this.deathOpen && now - this.deathSince >= DEATH_HANDOFF_MS) {
            this.deathOpen = true;
            toggleClass(this.death, "is-on", true);
            this.death.inert = false;
        }
    }

    private updateTree(state: WorldState, alive: boolean, dpr: number, previewNow: number): void {
        const cam = state.camera;
        const current = alive && cam && this.showClassTree ? this.net.getTank(cam.tank) : null;
        const on = !!current;
        if (this.tree.classList.contains("is-on") !== on) {
            toggleClass(this.tree, "is-on", on);
            this.tree.inert = !on;
        }
        if (!current) return;
        if (current.id !== this.treeTank) {
            this.treeTank = current.id;
            setText(this.treeTitle, `Class Info: ${current.name}`);
            const ups = (current.upgrades || []).map(id => this.net.getTank(id)).filter((d): d is TankDef => d !== null);
            const colors = this.palette.upgradeCardColors;
            this.treeItems = ups.map(def => ({ def, preview: new TankCanvas(this.sprites) }));
            this.treeList.replaceChildren(...(this.treeItems.length ? this.treeItems.map(({ def, preview }, i) => {
                const item = el("div", "ah-tree-item", {}, [preview.el, el("span", "n ol", {}, [def.name]), el("span", "lv ol", {}, [`Lv ${def.levelRequirement}`])]);
                paint(item, colors[i % colors.length]);
                setStyle(item, "--i", String(i));
                return item;
            }) : [el("div", "ah-tree-max ol", {}, ["Max Tier Tank"])]));
        }
        const reduced = this.reducedMotion;
        this.treeCurrent.draw(current, this.palette, Math.round(9 * this.unitPx), dpr, .8 * this.unitPx / 18, reduced ? 0 : previewNow * .0005, .5, false);
        const w = Math.round(5.9 * this.unitPx), h = Math.round(5.5 * this.unitPx);
        for (const { def, preview } of this.treeItems) {
            preview.draw(def, this.palette, h, dpr, .3 * this.unitPx / 18, reduced ? 0 : previewNow * .0007, .52, false, w);
        }
    }

    private updatePerf(state: WorldState, viewW: number): void {
        const config = this.renderer.config;
        const on = config.showFps || config.showPerf;
        setShown(this.perf, on);
        if (!on) return;
        const p = this.renderer.perf;
        const compact = viewW < 760 || this.viewH <= 520;
        const fps = `${p.fps.toFixed(1)} FPS`;
        const text = !config.showPerf ? fps : compact
            ? `${fps} · ${this.net.pingMs}ms · R${p.renderMs.toFixed(1)}ms · D${state.lastDecodeUs.toFixed(0)}µs · ${p.visibleEntities}/${p.totalEntities}`
            : `${fps} · ${this.net.pingMs} ms · render ${p.renderMs.toFixed(2)} ms · decode ${state.lastDecodeUs.toFixed(0)} µs · ent ${p.visibleEntities}/${p.totalEntities}`;
        setText(this.perf, text);
        setStyle(this.perf, "--perf-left", compact ? "8px" : `${Math.round(this.perfLeftOffset)}px`);
        setStyle(this.perf, "top", compact ? "40px" : "10px");
    }
}
