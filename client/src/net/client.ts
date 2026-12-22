import { CHAT_CAPABILITY, CHAT_HEADER, CHAT_TEXT_LIMIT, ChatKind, type ChatEvent, cleanChatText, readChatEvent } from "../../../shared/roomChat";
import { PacketWriter } from "../protocol/coder";
import type { SandboxStatus } from "../ui/arena/sandboxPanel";
import type { MatchEntry } from "../ui/arena/matchBoard";
import {
    AchievementDef,
    BUILD_HASH,
    CommandDef,
    MAGIC_NUM,
    ServerBound,
    ServerEntry,
    STAT_XOR,
    TankDef,
} from "../protocol/constants";
import { decodePacket, type DecodeCallbacks } from "../protocol/decoder";
import { WorldState } from "../protocol/state";
import { AchievementProgress } from "./achievements";

export type ConnectionStatus = "idle" | "connecting" | "connected" | "disconnected";

export interface NetEvents {
    onStatusChange?: (status: ConnectionStatus, detail?: string) => void;
    onMetadataLoaded?: () => void;
    onAccept?: (permissionLevel: number) => void;
    onUpdate?: (tick: number, now: number) => void;
    onAchievement?: (defs: AchievementDef[]) => void;
    onConsoleLog?: (line: string, color?: string) => void;
    onCommandReply?: DecodeCallbacks["onCommandReply"];
    onChat?: (event: ChatEvent) => void;
    onSandboxStatus?: (status: SandboxStatus) => void;
    onMatchBoard?: (rows: MatchEntry[]) => void;
}

const PING_THROTTLE_MS = 500;
const PING_BYTES = new Uint8Array([ServerBound.Ping]);

export class DiepNetClient {
    public readonly state = new WorldState();
    public readonly writer = new PacketWriter(512);

    public servers: ServerEntry[] = [];
    public tanks: (TankDef | null)[] = [];
    private readonly standardTankMap = new Map<number, TankDef>();
    private readonly sandboxTankMap = new Map<number, TankDef>();
    public tankXor = 0;
    public commands: CommandDef[] = [];
    public colors: Record<string, number> = {};
    public achievements = new Map<string, AchievementDef>();
    private readonly achievementProgress: AchievementProgress;

    public currentGamemode = "";
    public status: ConnectionStatus = "idle";
    public statusDetail = "Loading...";
    public pingMs = 0;

    public socket: WebSocket | null = null;

    private lastPingSentAt = 0;
    private awaitingPong = false;
    private pingTimer: number | null = null;
    private reconnectTimer: number | null = null;
    private reconnectDelay = 1000;
    private intentionalClose = false;
    private socketObserver: AbortController | null = null;
    private sampleClock: number | undefined;
    private chatSupported = false;
    private events: NetEvents;
    private apiBase: string;
    private wsBase: string;

    public constructor(events: NetEvents = {}, private readonly passive = false) {
        this.events = events;
        let achievementStorage: Storage | undefined;
        try { if (!passive && typeof window !== "undefined") achievementStorage = window.localStorage; } catch {}
        // The comparison observer may display progress, but must not also write it.
        this.achievementProgress = new AchievementProgress(achievementStorage);
        const loc = typeof window !== "undefined" ? window.location : null;
        if (loc) {
            this.apiBase = `${loc.origin}/api/`;
            const wsProto = loc.protocol === "https:" ? "wss:" : "ws:";
            this.wsBase = `${wsProto}//${loc.host}`;
        } else {
            this.apiBase = "http://127.0.0.1:8080/api/";
            this.wsBase = "ws://127.0.0.1:8080";
        }
    }

    public setEndpoints(apiBase: string, wsBase: string): void {
        this.apiBase = apiBase.endsWith("/") ? apiBase : apiBase + "/";
        this.wsBase = wsBase.replace(/\/$/, "");
    }

    public async loadAllMetadata(): Promise<void> {
        const [servers, tanks, colors, commands, achievements] = await Promise.all([
            this.fetchJson<ServerEntry[]>("servers", []),
            this.fetchJson<(TankDef | null)[]>("tanks", []),
            this.fetchJson<Record<string, number>>("colors", {}),
            this.fetchJson<CommandDef[]>("commands", []),
            this.fetchJson<AchievementDef[]>("achievements", []),
        ]);

        this.servers = servers;
        this.setTanks(tanks);
        this.colors = colors;
        this.commands = commands;
        this.achievements.clear();
        for (const a of achievements) {
            if (a && a.hash) this.achievements.set(a.hash, a);
        }
        this.events.onMetadataLoaded?.();
    }

    public async reloadServers(): Promise<ServerEntry[]> {
        this.servers = await this.fetchJson<ServerEntry[]>("servers", this.servers);
        this.events.onMetadataLoaded?.();
        return this.servers;
    }

    public async reloadTanks(): Promise<(TankDef | null)[]> {
        const tanks = await this.fetchJson<(TankDef | null)[]>("tanks", this.tanks);
        this.setTanks(tanks);
        this.events.onMetadataLoaded?.();
        return this.tanks;
    }

    public async reloadColors(): Promise<Record<string, number>> {
        this.colors = await this.fetchJson<Record<string, number>>("colors", this.colors);
        this.events.onMetadataLoaded?.();
        return this.colors;
    }

    public async reloadCommands(): Promise<CommandDef[]> {
        this.commands = await this.fetchJson<CommandDef[]>("commands", this.commands);
        this.events.onMetadataLoaded?.();
        return this.commands;
    }

    public setTanks(tanks: (TankDef | null)[]): void {
        this.tanks = tanks;
        this.standardTankMap.clear();
        this.sandboxTankMap.clear();
        let nonNullCount = 0;
        for (let i = 0; i < tanks.length; i++) {
            const t = tanks[i];
            if (t) {
                nonNullCount++;
                if (!t.sandboxOnly) this.standardTankMap.set(t.id, t);
                this.sandboxTankMap.set(t.id, t.sandboxUpgrades ? { ...t, upgrades: t.sandboxUpgrades } : t);
            }
        }
        // The wire ID encoding still uses the entire catalog in every room.
        this.tankXor = nonNullCount > 0 ? MAGIC_NUM % nonNullCount : 0;
    }

    public get tankMap(): ReadonlyMap<number, TankDef> {
        return this.currentGamemode === "sandbox" || this.currentGamemode === "4v4" ? this.sandboxTankMap : this.standardTankMap;
    }

    public getTank(id: number): TankDef | null {
        return this.tankMap.get(id) ?? null;
    }

    private async fetchJson<T>(endpoint: string, fallback: T): Promise<T> {
        try {
            const res = await fetch(`${this.apiBase}${endpoint}`, { cache: "no-store" });
            if (!res.ok) return fallback;
            return (await res.json()) as T;
        } catch {
            return fallback;
        }
    }

    public pickInitialGamemode(): string {
        if (typeof window !== "undefined") {
            const params = new URLSearchParams(window.location.search);
            const q = params.get("mode") || params.get("gamemode");
            if (q && this.servers.some((s) => s.gamemode === q)) return q;
            const saved = window.localStorage.getItem("gamemode");
            if (saved && this.servers.some((s) => s.gamemode === saved)) return saved;
        }
        return this.servers[0]?.gamemode ?? "sandbox";
    }

    public connect(gamemode?: string): void {
        if (this.passive) return;
        const mode = gamemode || this.currentGamemode || this.pickInitialGamemode();
        this.currentGamemode = mode;
        if (typeof window !== "undefined") {
            try {
                window.localStorage.setItem("gamemode", mode);
            } catch {}
        }

        this.disconnect(true);
        this.state.clear();
        this.intentionalClose = false;
        this.setStatus("connecting", `Connecting to ${mode}...`);

        const url = `${this.wsBase}/${mode}`;
        const ws = new WebSocket(url);
        ws.binaryType = "arraybuffer";
        this.socket = ws;

        ws.onopen = () => {
            if (this.socket !== ws) return;
            this.reconnectDelay = 1000;
            this.setStatus("connected", `Connected (${mode})`);
            this.sendInit();
            this.startPingLoop();
        };

        ws.onmessage = (ev) => {
            if (this.socket !== ws) return;
            if (ev.data instanceof ArrayBuffer) this.receivePacket(new Uint8Array(ev.data));
        };

        ws.onerror = () => {
            if (this.socket !== ws) return;
            this.setStatus("disconnected", "WebSocket error");
        };

        ws.onclose = (ev) => {
            if (this.socket !== ws) return;
            this.stopPingLoop();
            this.socket = null;
            if (this.intentionalClose) return;
            const reason = ev.reason ? ` (${ev.reason})` : "";
            this.setStatus("disconnected", `Disconnected${reason} — reconnecting...`);
            this.scheduleReconnect();
        };
    }

    /** Observe the WASM client's stream without sending, closing, or reconnecting its socket. */
    public followSocket(ws: WebSocket): void {
        this.disconnect(true);
        this.state.clear();
        this.currentGamemode = new URL(ws.url).pathname.slice(1);
        this.setStatus("connecting", `Connecting to ${this.currentGamemode}...`);

        const observer = this.socketObserver = new AbortController();
        const opts = { signal: observer.signal };
        ws.addEventListener("open", () => this.setStatus("connected", `Connected (${this.currentGamemode})`), opts);
        ws.addEventListener("message", (ev) => {
            // The socket lives in another frame; instanceof ArrayBuffer would fail across realms.
            if (typeof ev.data !== "string") this.receivePacket(new Uint8Array(ev.data));
        }, opts);
        ws.addEventListener("close", () => {
            observer.abort();
            this.setStatus("disconnected", "WASM client disconnected");
        }, opts);
    }

    public markFrame(now: number): void {
        this.sampleClock = now;
    }

    private receivePacket(buf: Uint8Array): void {
        if (buf[0] === 0xf2) {
            if (!this.passive && this.state.accepted) {
                try {
                    const rows = JSON.parse(new TextDecoder().decode(buf.subarray(1)));
                    if (Array.isArray(rows)) this.events.onMatchBoard?.(rows);
                } catch (err) { console.error("Invalid match board", err); }
            }
            return;
        }
        if (buf[0] === 0xf1) {
            if (!this.passive && this.state.accepted && this.currentGamemode === "sandbox") {
                try {
                    this.events.onSandboxStatus?.(JSON.parse(new TextDecoder().decode(buf.subarray(1))));
                } catch (err) { console.error("Invalid sandbox status", err); }
            }
            return;
        }
        if (buf[0] === CHAT_HEADER) {
            if (this.passive || !this.state.accepted) return;
            const event = readChatEvent(buf);
            if (event?.kind === ChatKind.Ready) this.chatSupported = true;
            if (event && this.chatSupported) this.events.onChat?.(event);
            return;
        }
        const arrival = performance.now();
        // f403 reads the frame's cached clock; f405 refreshes it after decoding a message.
        const now = this.sampleClock ?? arrival;
        try {
            decodePacket(buf, this.state, now, {
                onAccept: (perm) => {
                    this.reloadCommands().catch(() => {});
                    this.events.onAccept?.(perm);
                },
                onUpdate: (tick) => {
                    this.events.onUpdate?.(tick, arrival);
                },
                onOutdated: (expected) => {
                    this.setStatus("disconnected", `Build mismatch: server expects ${expected}`);
                    this.events.onConsoleLog?.(`Build hash mismatch: server expects ${expected}`, "#ff6666");
                },
                onPing: () => {
                    if (this.awaitingPong) {
                        this.pingMs = Math.round(arrival - this.lastPingSentAt);
                        this.awaitingPong = false;
                    }
                },
                onAchievementProgress: (hashes) => {
                    const unlocked = this.achievementProgress.advance(this.achievements, hashes);
                    if (unlocked.length) this.events.onAchievement?.(unlocked);
                },
                onCommandReply: this.events.onCommandReply,
            });
        } catch (err) {
            console.error("[native-client] packet decode error:", err);
            this.events.onConsoleLog?.(`Decode error: ${String(err)}`, "#ff6666");
        } finally {
            this.sampleClock = performance.now();
        }
    }

    public disconnect(intentional = true): void {
        this.intentionalClose = intentional;
        this.chatSupported = false;
        this.sampleClock = undefined;
        this.socketObserver?.abort();
        this.socketObserver = null;
        this.stopPingLoop();
        if (this.reconnectTimer !== null) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        if (this.socket) {
            const ws = this.socket;
            this.socket = null;
            ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
            try {
                ws.close();
            } catch {}
        }
    }

    public reconnect(): void {
        this.connect(this.currentGamemode);
    }

    private scheduleReconnect(): void {
        if (this.reconnectTimer !== null) return;
        const delay = this.reconnectDelay;
        this.reconnectDelay = Math.min(8000, this.reconnectDelay * 1.5);
        this.reconnectTimer = window.setTimeout(() => {
            this.reconnectTimer = null;
            this.connect(this.currentGamemode);
        }, delay);
    }

    private startPingLoop(): void {
        this.stopPingLoop();
        const sendPing = () => {
            if (!this.isOpen()) return;
            const now = performance.now();
            if (now - this.lastPingSentAt >= PING_THROTTLE_MS) {
                this.lastPingSentAt = now;
                this.awaitingPong = true;
                this.sendRaw(PING_BYTES);
            }
        };
        sendPing();
        this.pingTimer = window.setInterval(sendPing, PING_THROTTLE_MS);
    }

    private stopPingLoop(): void {
        if (this.pingTimer !== null) {
            clearInterval(this.pingTimer);
            this.pingTimer = null;
        }
        this.awaitingPong = false;
    }

    private setStatus(status: ConnectionStatus, detail: string): void {
        this.status = status;
        this.statusDetail = detail;
        this.events.onStatusChange?.(status, detail);
    }

    public isOpen(): boolean {
        return this.socket !== null && this.socket.readyState === WebSocket.OPEN;
    }

    public sendRaw(bytes: ReturnType<PacketWriter["viewBytes"]>): boolean {
        if (!this.isOpen()) return false;
        try {
            this.socket!.send(bytes);
            return true;
        } catch {
            return false;
        }
    }

    public sendInit(): void {
        const pw = typeof window !== "undefined" ? window.localStorage.getItem("password") || "" : "";
        const w = this.writer.reset();
        w.u8(ServerBound.Init).stringNT(BUILD_HASH).stringNT(pw).stringNT("").vu(0);
        if (!this.passive) w.stringNT(CHAT_CAPABILITY);
        this.sendRaw(w.viewBytes());
    }

    public get canChat(): boolean {
        return this.chatSupported && this.status === "connected" && this.isOpen() &&
            this.state.accepted && this.state.isAlive() && !this.state.isWaitingStart();
    }

    public sendChat(id: number, draft: string): boolean {
        const text = cleanChatText(draft);
        if (!this.canChat || !text || text.length > CHAT_TEXT_LIMIT) return false;
        const w = this.writer.reset().u8(CHAT_HEADER).u8(id).stringNT(text);
        return this.sendRaw(w.viewBytes());
    }

    public sendInput(flags: number, mouseWorldX: number, mouseWorldY: number): void {
        if (!this.isOpen() || !this.state.accepted) return;
        if (!Number.isFinite(mouseWorldX) || !Number.isFinite(mouseWorldY)) return;
        const w = this.writer.reset();
        w.u8(ServerBound.Input).vu(flags).vf(mouseWorldX).vf(mouseWorldY);
        this.sendRaw(w.viewBytes());
    }

    public sendSpawn(name: string): void {
        if (!this.isOpen()) return;
        const w = this.writer.reset();
        w.u8(ServerBound.Spawn).stringNT(name.slice(0, 16));
        this.sendRaw(w.viewBytes());
    }

    public sendStatUpgrade(statId: number): void {
        if (!this.isOpen()) return;
        const w = this.writer.reset();
        w.u8(ServerBound.StatUpgrade).vi(statId ^ STAT_XOR);
        this.sendRaw(w.viewBytes());
    }

    public sendTankUpgrade(tankId: number): void {
        if (!this.isOpen()) return;
        const w = this.writer.reset();
        w.u8(ServerBound.TankUpgrade).vi(tankId ^ this.tankXor);
        this.sendRaw(w.viewBytes());
    }

    public sendCommand(cmdId: string, args: string[] = []): void {
        if (!this.isOpen()) return;
        const w = this.writer.reset();
        w.u8(ServerBound.Command).stringNT(cmdId).u8(args.length);
        for (let i = 0; i < args.length; i++) {
            w.stringNT(args[i]);
        }
        this.sendRaw(w.viewBytes());
    }

    public sendToRespawn(): void {
        if (!this.isOpen()) return;
        this.sendRaw(new Uint8Array([ServerBound.ToRespawn]));
    }

    public sendTakeTank(): void {
        if (!this.isOpen()) return;
        this.sendRaw(new Uint8Array([ServerBound.TakeTank]));
    }
}
