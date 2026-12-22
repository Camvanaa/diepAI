import { InputController } from "./input/controller";
import type { EntryAction } from "./input/deviceControls";
import { DiepNetClient } from "./net/client";
import { ColorPalette } from "./render/colors";
import { HudRenderer } from "./render/hud";
import { TextCache } from "./render/textCache";
import { ArenaHud } from "./ui/arena/arenaHud";
import { PetalShop } from "./ui/arena/petalShop";
import { SandboxPanel } from "./ui/arena/sandboxPanel";
import { type FrameInputContext, WorldRenderer } from "./render/world";
import { GameConsole } from "./ui/console";
import { RoomChat } from "./ui/roomChat";
import { fitVisibleViewport } from "./ui/viewport";

interface MixInputSnapshot extends FrameInputContext {
    autoFire: boolean;
    holdUpgradePreview: boolean;
    holdMaxStat: boolean;
    nickname?: string;
    upgradesIgnored: boolean;
    menuInput: boolean;
}

interface MixScene { playerKey: number; entry: EntryAction }

declare global {
    interface Window {
        input?: Record<string, unknown>;
        Game?: Record<string, unknown>;
        __DIEP_MIX__?: {
            start: (source: Window, onSocket: (socket: WebSocket) => void,
                readScene: () => MixScene, menuKeyAt: (x: number, y: number) => number | undefined) => void;
            readInput?: (source: Window) => MixInputSnapshot | undefined;
        };
        __DIEP_NATIVE__?: {
            net: DiepNetClient;
            renderer: WorldRenderer;
            hud: HudRenderer | ArenaHud;
            console: GameConsole;
            input: InputController;
        };
    }
}

async function bootstrap(): Promise<void> {
    const mix = window.frameElement?.id === "native-layer" ? window.parent.__DIEP_MIX__ : undefined;
    const reference = mix ? (window.parent.document.getElementById("wasm-layer") as HTMLIFrameElement)?.contentWindow : null;
    const canvas = document.getElementById("canvas") as HTMLCanvasElement;
    const stage = canvas.parentElement!;
    fitVisibleViewport(stage);
    const loadingEl = document.getElementById("loading");
    const ctx = canvas.getContext("2d", { alpha: false })!;

    const palette = new ColorPalette();
    const textCache = new TextCache(512);
    const renderer = new WorldRenderer(palette, textCache);

    try {
        if (window.localStorage.getItem("no_retina")) {
            renderer.config.noRetina = true;
        }
    } catch {}

    let viewW = 0, viewH = 0;
    let dpr = 1;
    let inputCtrl: InputController;

    const resize = () => {
        dpr = renderer.config.noRetina ? 1 : window.devicePixelRatio || 1;
        const { left, top, width, height } = stage.getBoundingClientRect();
        viewW = width;
        viewH = height;
        const w = Math.max(1, Math.trunc(width * dpr)), h = Math.max(1, Math.trunc(height * dpr));
        if (canvas.width !== w) canvas.width = w;
        if (canvas.height !== h) canvas.height = h;
        inputCtrl?.setViewport(left, top, width, height);
    };
    window.addEventListener("resize", resize);
    new ResizeObserver(resize).observe(stage);
    // A moving visual viewport can change pointer offsets without changing the stage dimensions.
    window.visualViewport?.addEventListener("scroll", resize);
    resize();

    let hud!: HudRenderer | ArenaHud;
    let gameConsole!: GameConsole;
    let roomChat: RoomChat | undefined;
    let admin: SandboxPanel | undefined;
    const shop = mix ? undefined : new PetalShop(stage, () => inputCtrl.resetHeld());
    const toggleConsole = () => {
        admin?.close();
        shop?.close();
        roomChat?.close();
        gameConsole.toggle();
        inputCtrl?.resetHeld();
    };

    const net = new DiepNetClient({
        onMetadataLoaded: () => {
            palette.loadMap(net.colors);
            hud?.refreshServerButtons();
        },
        onStatusChange: (status, detail) => {
            if (status !== "connected") {
                roomChat?.reset();
                admin?.reset();
                shop?.close();
            }
            if (status === "connecting") {
                renderer.resetCamera();
                if (!mix) inputCtrl?.resetHeld(true);
            }
            if (status === "connected" && loadingEl) {
                loadingEl.style.display = "none";
            }
            if (detail && gameConsole) {
                gameConsole.log(`[net] ${detail}`, "#aaaaaa");
            }
        },
        onAccept: () => {
            hud?.updateActiveModeButton();
            if (admin && net.currentGamemode === "sandbox") net.sendCommand("sandbox_panel", ["status"]);
        },
        onSandboxStatus: status => admin?.receive(status),
        onMatchBoard: rows => { if (hud instanceof ArenaHud) hud.board.receive(rows); },
        onUpdate: (_tick, now) => {
            if (shop?.isOpen && !net.state.isAlive()) shop.close();
            roomChat?.setAvailable(net.canChat);
            inputCtrl?.onServerUpdate(now);
        },
        onChat: (event) => {
            roomChat?.setAvailable(net.canChat);
            roomChat?.receive(event);
        },
        onAchievement: (defs) => {
            const now = performance.now();
            for (const d of defs) {
                net.state.pushNotification(`Achievement unlocked: ${d.name} — ${d.desc}`, 0x00b2e1, 6000, `ach-${d.hash}`, now);
            }
        },
        onConsoleLog: (line, color) => gameConsole?.log(line, color),
        // The passive comparison uses the reference client's console and notifications.
        onCommandReply: mix ? undefined : (line, color) => gameConsole?.log(line, color ? palette.hexString(color) : undefined),
    }, !!mix);

    // Standalone shows telemetry by default. Comparison stays clean unless explicitly enabled.
    const params = new URLSearchParams(window.location.search);
    renderer.config.showPerf = params.has("perf") ? params.get("perf") !== "0" : !mix;
    renderer.config.showFps = renderer.config.showPerf || (params.has("fps") && params.get("fps") !== "0");

    // The comparison keeps the reference canvas HUD; the standalone page uses its own DOM interface.
    hud = mix ? new HudRenderer(canvas, net, renderer, palette, textCache, toggleConsole, false)
        : new ArenaHud(stage, canvas, net, renderer, palette, {
            get: (name) => gameConsole?.getConvar(name) ?? null,
            set: (name, value) => { gameConsole?.setConvar(name, value); },
        });

    gameConsole = new GameConsole(net, renderer, palette, {
        get showUpgrades() {
            return hud.showUpgrades;
        },
        set showUpgrades(v: boolean) {
            hud.showUpgrades = v;
        },
        get showScoreboard() {
            return hud.showScoreboard;
        },
        set showScoreboard(v: boolean) {
            hud.showScoreboard = v;
        },
        onRetinaChange: resize,
        onSpawn: (name) => hud.triggerSpawn(name),
        onToggle: toggleConsole,
        showToggle: !mix,
    }, stage);
    if (hud instanceof ArenaHud) hud.applySavedSettings();
    if (!mix) admin = new SandboxPanel(stage, net, () => {
        if (admin?.isOpen) {
            hud.showClassTree = false;
            hud.showScoreboard = false;
            roomChat?.close();
            gameConsole.setOpen(false);
        }
        inputCtrl?.resetHeld();
    });

    // Cached HTML from before the release is still playable with the new bundle.
    const chatTemplate = stage.querySelector<HTMLTemplateElement>("#room-chat-template");
    if (!mix && chatTemplate?.content.firstElementChild) roomChat = new RoomChat(stage, chatTemplate, (id, text) => net.sendChat(id, text), open => {
        if (open && gameConsole.isOpen) gameConsole.setOpen(false);
        inputCtrl?.resetHeld();
    });

    inputCtrl = new InputController(
        canvas,
        net,
        (sx, sy, out) => renderer.screenToWorld(sx, sy, out),
        {
            onPointerDown: (x, y, btn) => hud.onPointerDown(x, y, btn),
            onPointerMove: (x, y) => hud.onPointerMove(x, y),
            hasMenuTarget: (x, y) => hud.hasMenuTarget(x, y),
            selectMenuTarget: (x, y) => hud.selectMenuTarget(x, y),
            onToggleConsole: toggleConsole,
            isConsoleOpen: () => gameConsole.isOpen,
            isTyping: () => hud.isTyping(),
            onEnterPressed: () => hud.onEnterPressed(),
            isChatOpen: () => roomChat?.isOpen ?? false,
            onOpenChat: () => roomChat?.open() ?? false,
            onCloseChat: () => roomChat?.close(),
            isShopOpen: () => shop?.isOpen ?? false,
            isAdminOpen: () => admin?.isOpen ?? false,
            onToggleAdmin: () => admin?.toggle(),
            onToggleBoard: () => {
                hud.showClassTree = false;
                hud.showScoreboard = !hud.showScoreboard;
            },
            onToggleShop: shop && (() => {
                hud.showClassTree = false;
                hud.showScoreboard = false;
                shop.toggle();
            }),
            onToggleUpgradeTree: () => {
                hud.showScoreboard = false;
                hud.showClassTree = !hud.showClassTree;
            },
        },
        !mix
    );
    resize();
    hud.setInputController(inputCtrl);

    // Expose diep.io / diepcustom compatible window.input & window.Game APIs
    window.input = {
        get_convar: (key: string) => gameConsole.getConvar(String(key)),
        set_convar: (key: string, val: unknown) => gameConsole.setConvar(String(key), String(val)),
        execute: (cmd: string) => gameConsole.execute(String(cmd)),
        print_convar_help: () => gameConsole.execute("help"),
        should_prevent_unload: () => net.state.isAlive(),
    };

    window.Game = {
        get socket() {
            return net.socket;
        },
        spawn: (name: string) => hud.triggerSpawn(name),
        reconnect: () => net.reconnect(),
        reloadServers: () => net.reloadServers(),
        reloadTanks: () => net.reloadTanks(),
        reloadCommands: () => net.reloadCommands(),
        reloadColors: async () => {
            const c = await net.reloadColors();
            palette.loadMap(c);
        },
    };

    window.__DIEP_NATIVE__ = {
        net,
        renderer,
        hud,
        console: gameConsole,
        input: inputCtrl,
    };

    // Wait briefly for Ubuntu font if available, without blocking startup
    if (document.fonts) {
        document.fonts.ready.then(() => textCache.clear()).catch(() => {});
    }

    // Load REST metadata and connect
    await net.loadAllMetadata();
    if (loadingEl) loadingEl.style.display = "none";
    if (mix) {
        const scene: MixScene = { playerKey: 0, entry: "" };
        mix.start(window, (socket) => net.followSocket(socket), () => {
            const state = net.state;
            scene.playerKey = state.getPlayer()?.key ?? 0;
            scene.entry = state.isShowingDeathScreen() ? (hud.continueReady ? "Continue" : "")
                : state.accepted && state.camera && !scene.playerKey && !state.isWaitingStart() ? "Play" : "";
            return scene;
        }, (x, y) => hud.menuKeyAt(x, y));
    } else {
        net.connect(net.pickInitialGamemode());
        hud.updateActiveModeButton();
    }

    // Main animation loop: use performance.now() (matching WASM getNow) so frame & WS timestamps share one clock
    let lastTime = performance.now();
    const frame = () => {
        const now = performance.now();
        const dtSec = Math.min(0.1, Math.max(0.001, (now - lastTime) / 1000));
        lastTime = now;
        net.markFrame(now);

        // Same live input for rendering only. The native layer must not send its own actions.
        const observed = mix?.readInput?.(window);
        if (observed) {
            inputCtrl.autoFire = observed.autoFire;
            inputCtrl.autoSpin = observed.autoSpin;
            inputCtrl.holdUpgradePreview = observed.holdUpgradePreview;
            inputCtrl.holdMaxStat = observed.holdMaxStat;
            if (observed.nickname !== undefined) hud.setObservedNickname(observed.nickname);
            hud.upgradesIgnored = observed.upgradesIgnored;
            hud.observeMenuTargets = observed.menuInput;
            hud.onPointerMove(observed.mouseScreenX, observed.mouseScreenY);
        }
        const inputCtx = mix ? observed : inputCtrl.step(dtSec, net.pingMs);
        renderer.prepareFrame(net.state, viewW, viewH, now, dtSec, inputCtx);
        if (!mix) inputCtrl.tickSend(now);
        renderer.render(ctx, net.state, viewW, viewH, dpr, now, dtSec, inputCtx, true);
        // Translate only the decorative menu clock between the two independent iframe time origins.
        const previewNow = reference ? now + (performance.timeOrigin - reference.performance.timeOrigin) : now;
        hud.perfLeftOffset = gameConsole.toggleRight;
        hud.render(ctx, net.state, viewW, viewH, dpr, now, dtSec, previewNow);
        roomChat?.layout(viewW, viewH, hud.topRightBottom, renderer.minimapRect);

        requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
}

bootstrap().catch((err) => {
    console.error("[native-client] bootstrap failed:", err);
    const el = document.getElementById("loading");
    if (el) el.textContent = `Init failed: ${String(err)}`;
});
