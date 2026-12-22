import { PlayerPredictor } from "../input/predictor";
import {
    ArenaFlags,
    CameraFlags,
    ComponentBit,
    PhysicsFlags,
    PositionFlags,
    StyleFlags,
    TeamFlags,
} from "../protocol/constants";
import { ClientEntity, SampledPose, WorldState } from "../protocol/state";
import { ColorPalette } from "./colors";
import { EntityOverlays } from "./entityOverlays";
import { EntityDrawTarget, EntitySurfaces, invalidateStyle } from "./entitySurfaces";
import { drawEntityShape } from "./geometry";
import { MinimapMarkers } from "./minimapMarkers";
import { drawPracticeFloor } from "./fourArena";
import { TextCache } from "./textCache";

const GRID_STEP = 50; // Exact WASM grid tile size in world units (Func 980 op 7815)
const FRAME_MS_60 = 1000.0 / 60.0; // Exact WASM smoothing base (16.666666666666668)
const PREDATOR_ID = 28;
const STAR_SHRINK_MS = 320;
const CELL_SPLIT_MS = 240;
const TRIANGLE_SIZE = 55 * Math.SQRT1_2;
const f32 = Math.fround;

function clamp01(v: number): number {
    return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

export interface RenderConfig {
    solidBackground: boolean;
    showGrid: boolean;
    showHealthBars: boolean;
    rawHealthValues: boolean;
    showNames: boolean;
    showMinimap: boolean;
    minimapViewport: boolean;
    strokeSoftColor: boolean;
    showFps: boolean;
    showPerf: boolean;
    noRetina: boolean;
    predictAim: boolean;
}

export interface FramePerfStats {
    fps: number;
    frameTimeMs: number;
    renderMs: number;
    visibleEntities: number;
    totalEntities: number;
    bufferTicks: number;
}

export interface FrameInputContext {
    flags: number;
    mouseScreenX: number;
    mouseScreenY: number;
    autoSpin: boolean;
    autoSpinAngle: number;
    pingMs: number;
    move?: { readonly x: number; readonly y: number };
    aimAngle?: number;
}

/**
 * Canvas 2D world renderer modeled on the pinned diep.io WASM build:
 * - Per-field 100ms continuous InterpFloat (linear X/Y, smoothstep angle/size/width/opacity/health)
 * - Exact WASM `net_predict_movement` (continuous 0.9 friction + 300ms reconciliation)
 * - WASM camera follow (0.9^(dt/16.667)) and per-frame FOV smoothing
 * - Exact WASM 0ms own-tank aim prediction (Func 786)
 * - Exact WASM barrel recoil (Func 1026), damage flash (Func 433), spawn flash (Func 200),
 *   spawn pop-in (40ms), two-disc circles, 1.75 trapezoids, 0.4 trap stars, 7.5 borders
 * - Backing-pixel grid, border-over-grid draw order, health bars, minimap
 */
export class WorldRenderer {
    public readonly palette: ColorPalette;
    public readonly textCache: TextCache;
    public readonly predictor = new PlayerPredictor();
    public readonly config: RenderConfig = {
        solidBackground: false,
        showGrid: true,
        showHealthBars: true,
        rawHealthValues: false,
        showNames: true,
        showMinimap: true,
        minimapViewport: false,
        strokeSoftColor: true,
        showFps: false,
        showPerf: false,
        noRetina: false,
        predictAim: true,
    };

    // Smooth camera state (exact WASM Func 980)
    public camX = 0;
    public camY = 0;
    public camFov = 0.35;
    public viewW = 1280;
    public viewH = 720;
    public scale = 0.35;
    public uiScale = 1.0;
    private camInitialized = false;
    private cameraPlayerKey = 0;
    private leaderInitialized = false;
    private smoothLeaderX = 0;
    private smoothLeaderY = 0;
    private readonly arenaEdges = { left: 0, top: 0, right: 0, bottom: 0 };
    private gridBlend = 0;
    private gridTile: CanvasRenderingContext2D | null = null;
    private gridPattern: CanvasPattern | null = null;
    private gridTarget: CanvasRenderingContext2D | null = null;
    private gridScale = 0;
    private gridAlpha = 0;
    private gridBackground = "";

    // Reusable zero-GC scratch arrays & structs
    private renderFirstRoots: ClientEntity[] = [];
    private normalRoots: ClientEntity[] = [];
    private readonly overlays: EntityOverlays;
    private minimapEntities: ClientEntity[] = [];
    private readonly minimapMarkers = new MinimapMarkers();
    private sampledPose: SampledPose = {
        x: 0,
        y: 0,
        angle: 0,
        size: 0,
        width: 0,
        opacity: 1,
        health: 1,
        borderWidth: 7.5,
    };
    private mainTarget?: EntityDrawTarget;
    private readonly entitySurfaces = new EntitySurfaces();
    private frameStamp = 0;

    // Cached minimap screen bounds for non-overlapping HUD elements
    public readonly minimapRect = { x: 0, y: 0, size: 0, scale: 0 };
    public minimapPlacement: "bottom-right" | "top-right" = "bottom-right";

    // Perf telemetry
    public readonly perf: FramePerfStats = {
        fps: 60,
        frameTimeMs: 16.6,
        renderMs: 0,
        visibleEntities: 0,
        totalEntities: 0,
        bufferTicks: 2.5, // 100ms WASM InterpFloat window
    };
    private fpsAccumMs = 0;
    private fpsFrames = 0;

    public constructor(palette: ColorPalette, textCache: TextCache) {
        this.palette = palette;
        this.textCache = textCache;
        this.overlays = new EntityOverlays(palette, textCache, this.config);
    }

    public resetCamera(): void {
        this.camInitialized = false;
        this.cameraPlayerKey = 0;
        this.camX = this.camY = 0;
        this.arenaEdges.left = this.arenaEdges.top = this.arenaEdges.right = this.arenaEdges.bottom = 0;
        this.gridBlend = 0;
        this.leaderInitialized = false;
        this.predictor.reset();
    }

    public screenToWorld(screenX: number, screenY: number, out: { x: number; y: number }): void {
        out.x = this.camX + (screenX - this.viewW * 0.5) / this.scale;
        out.y = this.camY + (screenY - this.viewH * 0.5) / this.scale;
    }

    public worldToScreen(worldX: number, worldY: number, out: { x: number; y: number }): void {
        out.x = (worldX - this.camX) * this.scale + this.viewW * 0.5;
        out.y = (worldY - this.camY) * this.scale + this.viewH * 0.5;
    }

    private resolveWorldTransform(
        ent: ClientEntity,
        state: WorldState,
        now: number,
        stamp: number,
        selfPlayerKey: number,
        usePredPos: boolean,
        usePredAim: boolean,
        predAimAngle: number
    ): void {
        if (ent.transformStamp === stamp) return;
        ent.transformStamp = stamp;

        const pose = this.sampledPose;
        ent.sampleAtTime(now, pose);
        let lx = pose.x;
        let ly = pose.y;
        let la = pose.angle;
        let lop = pose.opacity;
        ent.renderSize = pose.size;
        ent.renderWidth = pose.width;
        ent.renderHealth = pose.health;
        ent.renderBorderWidth = pose.borderWidth;
        ent.overlayOpacity = clamp01(Math.fround(lop));

        const ageMs = now - ent.createdAtMs;
        if (ent.division) {
            const origin = ent.division;
            const t = clamp01(ageMs / CELL_SPLIT_MS);
            const u = t * t * (3 - 2 * t);
            // The server moves both bodies apart. Ease only their appearance.
            ent.renderSize = origin.size + (pose.size - origin.size) * u;
            ent.overlayOpacity *= clamp01((t - 0.8) * 5);
            if (t === 1) ent.division = null;
        } else if (ent.styleFlags & StyleFlags.starClaim) {
            // The captured triangle replaces a full-size shape without a spawn flash.
            const t = clamp01(ageMs / STAR_SHRINK_MS);
            ent.renderSize += (TRIANGLE_SIZE - pose.size) * (1 - t * t * (3 - 2 * t));
        } else if (ageMs >= 0 && ageMs < 40.0) {
            // Normal 40ms spawn pop-in opacity ramp.
            lop *= ageMs / 40.0;
        }
        ent.renderOpacity = clamp01(Math.fround(lop));

        // Apply client-side prediction on own tank root (Func 982 / Func 470 / Func 980 / Func 786)
        if (ent.key === selfPlayerKey && ent.parentKey === 0) {
            if (usePredPos) {
                lx = this.predictor.x;
                ly = this.predictor.y;
            }
            if (usePredAim) {
                la = predAimAngle;
            }
        }

        // Exact WASM Func 1026 barrel recoil:
        //   animTicks = trunc(clamp(reloadTime, 1, 7))
        //   kick = -5.0 * sin((elapsedTicks / animTicks) * PI) * (width / 42.0)
        //   applied along (localAngle + trapezoidDirection) in parent space
        let recoilX = 0;
        let recoilY = 0;
        if ((ent.mask & ComponentBit.Barrel) !== 0) {
            const elapsedTicks = (now - ent.lastShotMs) / 40.0;
            const rt = ent.reloadTime > 0 ? ent.reloadTime : 7.0;
            const animTicks = Math.trunc(rt < 1.0 ? 1.0 : rt > 7.0 ? 7.0 : rt);
            if (elapsedTicks >= 0 && elapsedTicks < animTicks) {
                const kick = -5.0 * Math.sin((elapsedTicks / animTicks) * Math.PI) * (ent.renderWidth / 42.0);
                const recoilAngle = la + ent.trapezoidDirection;
                recoilX = Math.cos(recoilAngle) * kick;
                recoilY = Math.sin(recoilAngle) * kick;
            }
        }

        if (ent.parentKey !== 0) {
            const parent = state.entities.get(ent.parentKey);
            if (parent) {
                this.resolveWorldTransform(
                    parent,
                    state,
                    now,
                    stamp,
                    selfPlayerKey,
                    usePredPos,
                    usePredAim,
                    predAimAngle
                );
                if (parent.division && parent.size > 0) {
                    ent.renderSize *= parent.renderSize / parent.size;
                    ent.renderOpacity = parent.renderOpacity;
                }
                const pa = parent.worldAngle;
                const cos = Math.cos(pa);
                const sin = Math.sin(pa);
                const px = lx + recoilX;
                const py = ly + recoilY;
                ent.worldX = parent.worldX + px * cos - py * sin;
                ent.worldY = parent.worldY + px * sin + py * cos;
                ent.worldAngle = (ent.posFlags & PositionFlags.absoluteRotation) !== 0 ? la : pa + la;
                return;
            }
        }

        ent.worldX = lx + recoilX;
        ent.worldY = ly + recoilY;
        ent.worldAngle = la;
    }

    /**
     * Step 1 of each frame: updates prediction, camera, aim, and world transforms
     * BEFORE input packets are sent so mouse world coordinates are 0 frames stale.
     */
    public prepareFrame(
        state: WorldState,
        viewW: number,
        viewH: number,
        now: number,
        dtSec: number,
        inputCtx?: FrameInputContext
    ): void {
        this.viewW = viewW;
        this.viewH = viewH;
        this.frameStamp++;
        const dtMs = Math.min(1000.0, Math.max(0.0, dtSec * 1000.0));

        const list = state.entityList;
        const count = list.length;

        // 1. Reset child lists & link children / classify roots
        const renderFirstRoots = this.renderFirstRoots;
        const normalRoots = this.normalRoots;
        const minimapEntities = this.minimapEntities;
        renderFirstRoots.length = 0;
        normalRoots.length = 0;
        minimapEntities.length = 0;
        this.overlays.beginFrame();

        for (let i = 0; i < count; i++) {
            list[i].childrenBelow.length = 0;
            list[i].childrenAbove.length = 0;
        }

        // f193/f897: upper siblings follow creation order, not zIndex. Use Map order here;
        // swap-removing an unrelated entity from entityList must not reorder the siblings.
        for (const e of state.entities.values()) {
            const isObj = (e.mask & ComponentBit.Physics) !== 0 && (e.mask & ComponentBit.Position) !== 0;
            if (!isObj) continue;
            if (!(e.styleFlags & StyleFlags.landmineOutline) || e.key === state.camera?.playerKey) this.overlays.include(e);

            if ((e.physFlags & PhysicsFlags.showsOnMap) !== 0) {
                minimapEntities.push(e);
            }

            if (e.parentKey !== 0) {
                const p = state.entities.get(e.parentKey);
                if (p) {
                    const children = (e.styleFlags & StyleFlags.showsAboveParent) ? p.childrenAbove : p.childrenBelow;
                    children.push(e);
                    continue;
                }
            }
            if ((e.styleFlags & StyleFlags.renderFirst) !== 0) {
                renderFirstRoots.push(e);
            } else {
                normalRoots.push(e);
            }
        }

        // 2. Step own-tank movement prediction (exact WASM Func 982 / 470 / 980)
        const cam = state.camera;
        const player = state.getPlayer();
        const selfPlayerKey = cam ? cam.playerKey : 0;

        const usePredPos =
            inputCtx !== undefined &&
            this.predictor.step(state, player, inputCtx.flags, inputCtx.pingMs, now, dtSec, inputCtx.move);

        // Player anchor position for camera & aim
        let playerPosX = 0;
        let playerPosY = 0;
        if (player) {
            if (usePredPos) {
                playerPosX = this.predictor.x;
                playerPosY = this.predictor.y;
            } else {
                playerPosX = player.evalX(now);
                playerPosY = player.evalY(now);
            }
        }

        // 3. f980: X/Y are time-based; FOV takes a 5% step per render frame.
        const frames60 = dtMs / FRAME_MS_60;
        const posAlpha = clamp01(1.0 - Math.pow(0.9, frames60));

        if (cam) {
            const targetFov = cam.fov || 0.35;
            const useCoords = player === null || (cam.cameraFlags & CameraFlags.usesCameraCoords) !== 0;
            const targetX = useCoords ? cam.cameraX : playerPosX;
            const targetY = useCoords ? cam.cameraY : playerPosY;
            // Keep the same player while scoped so unlocking follows the normal
            // camera smoothing curve and skips the respawn position and FOV jump.
            const scoped = useCoords && player !== null && cam.tank === PREDATOR_ID;
            const playerKey = useCoords && !scoped ? 0 : selfPlayerKey;
            const acquired = !useCoords && playerKey !== 0 && playerKey !== this.cameraPlayerKey;

            if (acquired) {
                this.camX = targetX;
                this.camY = targetY;
            } else {
                this.camX = Math.fround(this.camX + (targetX - this.camX) * posAlpha);
                this.camY = Math.fround(this.camY + (targetY - this.camY) * posAlpha);
            }
            if (!this.camInitialized) this.camFov = targetFov;
            else if (acquired) this.camFov = 1.3 * targetFov;
            this.camFov = Math.fround((19 * this.camFov + targetFov) / 20);
            this.camInitialized = true;
            this.cameraPlayerKey = playerKey;
        }

        // Exact WASM leader arrow position smoothing (Func 980 ops 12131..12195)
        const arena = state.arena;
        if (arena) {
            const edges = this.arenaEdges;
            // f980: arena bounds are filtered once per rendered frame, independent of dt.
            edges.left = Math.fround((4 * edges.left + arena.leftX) / 5);
            edges.top = Math.fround((4 * edges.top + arena.topY) / 5);
            edges.right = Math.fround((4 * edges.right + arena.rightX) / 5);
            edges.bottom = Math.fround((4 * edges.bottom + arena.bottomY) / 5);
        }
        const blendAlpha = 1 - Math.pow(0.95, frames60);
        this.gridBlend = Math.fround(this.gridBlend + ((cam ? 1 : 0) - this.gridBlend) * blendAlpha);
        if (arena) {
            if (!this.leaderInitialized) {
                this.smoothLeaderX = arena.leaderX;
                this.smoothLeaderY = arena.leaderY;
                this.leaderInitialized = true;
            } else {
                this.smoothLeaderX = this.smoothLeaderX * (1.0 - posAlpha) + arena.leaderX * posAlpha;
                this.smoothLeaderY = this.smoothLeaderY * (1.0 - posAlpha) + arena.leaderY * posAlpha;
            }
        }

        // Exact WASM viewport scale (Func 980 ops 6988..7004)
        const baseScale = Math.max(viewW / 1920.0, viewH / 1080.0);
        this.uiScale = Math.max(0.65, Math.min(1.5, baseScale));
        this.scale = baseScale * Math.max(0.05, this.camFov);

        // 4. Exact WASM 0ms own-tank aim prediction (Func 786)
        let usePredAim = false;
        let predAimAngle = 0;
        if (
            this.config.predictAim &&
            inputCtx !== undefined &&
            player !== null &&
            player.opacity > 0.01 &&
            cam !== null &&
            cam.movementSpeed > 0.01
        ) {
            if (inputCtx.autoSpin || inputCtx.aimAngle !== undefined) {
                usePredAim = true;
                predAimAngle = inputCtx.autoSpin ? inputCtx.autoSpinAngle : inputCtx.aimAngle!;
            } else {
                const mouseWorldX = this.camX + (inputCtx.mouseScreenX - viewW * 0.5) / this.scale;
                const mouseWorldY = this.camY + (inputCtx.mouseScreenY - viewH * 0.5) / this.scale;
                const dx = mouseWorldX - playerPosX;
                const dy = mouseWorldY - playerPosY;
                if (dx * dx + dy * dy > 1e-4) {
                    usePredAim = true;
                    predAimAngle = Math.atan2(dy, dx);
                }
            }
        }

        // 5. Resolve all world transforms once.
        const stamp = this.frameStamp;
        for (let i = 0; i < count; i++) {
            const e = list[i];
            if ((e.mask & ComponentBit.Position) !== 0) {
                this.resolveWorldTransform(
                    e,
                    state,
                    now,
                    stamp,
                    selfPlayerKey,
                    usePredPos,
                    usePredAim,
                    predAimAngle
                );
            }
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
        inputCtx?: FrameInputContext,
        alreadyPrepared = false
    ): void {
        const tStart = performance.now();
        if (!alreadyPrepared) {
            this.prepareFrame(state, viewW, viewH, now, dtSec, inputCtx);
        }
        this.textCache.beginFrame();

        const scale = this.scale;
        const arena = state.arena;

        const halfWorldW = (viewW * 0.5) / scale;
        const halfWorldH = (viewH * 0.5) / scale;
        const visMinX = this.camX - halfWorldW;
        const visMaxX = this.camX + halfWorldW;
        const visMinY = this.camY - halfWorldH;
        const visMaxY = this.camY + halfWorldH;

        // 1–2. Opaque background and the reference's backing-pixel grid tile.
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        if (!this.config.showGrid || this.config.solidBackground || !this.drawGrid(ctx, viewW, viewH, dpr)) {
            ctx.fillStyle = this.palette.background;
            ctx.fillRect(0, 0, viewW, viewH);
        }

        if (arena && state.serverGamemode === "4v4") {
            drawPracticeFloor(ctx, viewW / 2 - this.camX * scale, viewH / 2 - this.camY * scale, 400 * scale);
        }
        // 3. Dimmed out-of-bounds arena border ON TOP of grid (so grid shows subtly through border!)
        if (arena) {
            const { left, top, right, bottom } = this.arenaEdges;
            const x0 = Math.max(0, Math.min(viewW, (left - this.camX) * scale + viewW * 0.5));
            const x1 = Math.max(x0, Math.min(viewW, (right - this.camX) * scale + viewW * 0.5));
            const y0 = Math.max(0, Math.min(viewH, (top - this.camY) * scale + viewH * 0.5));
            const y1 = Math.max(y0, Math.min(viewH, (bottom - this.camY) * scale + viewH * 0.5));

            ctx.fillStyle = this.palette.border;
            ctx.globalAlpha = this.palette.borderAlpha;
            // Match f980's four non-overlapping rectangles, including its corner ownership.
            if (x0 > 0 && viewH > y0) ctx.fillRect(0, y0, x0, viewH - y0);
            if (y0 > 0) ctx.fillRect(0, 0, x1, y0);
            if (x1 < viewW && y1 > 0) ctx.fillRect(x1, 0, viewW - x1, y1);
            if (y1 < viewH) ctx.fillRect(x0, y1, viewW - x0, viewH - y1);
            ctx.globalAlpha = 1;
        }

        // 4. Sort roots by zIndex
        const renderFirstRoots = this.renderFirstRoots;
        const normalRoots = this.normalRoots;

        sortByDrawOrder(renderFirstRoots);
        sortByDrawOrder(normalRoots);

        ctx.lineJoin = "round";
        ctx.lineCap = "round";
        const target = this.mainTarget ??= { ctx, style: { fill: "", stroke: "", lineWidth: -1, alpha: -1 }, scale: 1, originX: 0, originY: 0 };
        target.ctx = ctx;
        target.scale = scale * dpr;
        target.originX = (viewW * 0.5 - this.camX * scale) * dpr;
        target.originY = (viewH * 0.5 - this.camY * scale) * dpr;
        invalidateStyle(target.style);

        let visibleCount = 0;
        const pad = 260;
        const cullMinX = visMinX - pad;
        const cullMaxX = visMaxX + pad;
        const cullMinY = visMinY - pad;
        const cullMaxY = visMaxY + pad;

        // Pass A: renderFirst entities (Team Bases)
        for (let i = 0; i < renderFirstRoots.length; i++) {
            const e = renderFirstRoots[i];
            if (this.isCulled(e, cullMinX, cullMaxX, cullMinY, cullMaxY)) continue;
            visibleCount += this.drawRootEntity(target, e, now);
        }

        // Pass B: regular world entities
        for (let i = 0; i < normalRoots.length; i++) {
            const e = normalRoots[i];
            if (this.isCulled(e, cullMinX, cullMaxX, cullMinY, cullMaxY)) continue;
            visibleCount += this.drawRootEntity(target, e, now);
            if (e.division) this.drawCellDivision(target, e, state, now);
        }

        // Pass C: f804 nameplates, then f807 health bars.
        this.overlays.draw(target, Math.trunc(viewW * dpr), Math.trunc(viewH * dpr), state, now,
            Math.min(1000, Math.max(0, dtSec * 1000)));
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.globalAlpha = 1;

        // Pass D: Smoothed Leader arrow & Mothership arrows
        if (arena) {
            if ((arena.arenaFlags & ArenaFlags.showsLeaderArrow) !== 0) {
                this.drawOffscreenArrow(ctx, this.smoothLeaderX, this.smoothLeaderY, "rgba(0,0,0,0.38)", "Leader");
            }
            for (let i = 0; i < state.teams.length; i++) {
                const team = state.teams[i];
                if ((team.teamFlags & TeamFlags.hasMothership) !== 0) {
                    const tc = this.palette.get(team.teamColor);
                    this.drawOffscreenArrow(ctx, team.mothershipX, team.mothershipY, tc.fill, "");
                }
            }
        }

        const renderMs = performance.now() - tStart;
        this.perf.renderMs = this.perf.renderMs * 0.85 + renderMs * 0.15;
        this.perf.frameTimeMs = this.perf.frameTimeMs * 0.85 + dtSec * 1000 * 0.15;
        this.perf.visibleEntities = visibleCount;
        this.perf.totalEntities = state.entityList.length;

        this.fpsAccumMs += dtSec * 1000;
        this.fpsFrames++;
        if (this.fpsAccumMs >= 500) {
            this.perf.fps = Number(((this.fpsFrames * 1000) / this.fpsAccumMs).toFixed(1));
            this.fpsAccumMs = 0;
            this.fpsFrames = 0;
        }
    }

    /** f980: rasterize a 50×50 tile, then project it at world scale in backing pixels. */
    private drawGrid(ctx: CanvasRenderingContext2D, viewW: number, viewH: number, dpr: number): boolean {
        const scale = Math.fround(this.scale * dpr);
        const step = GRID_STEP * scale;
        const alpha = Math.round(clamp01(this.palette.gridBaseAlpha * scale * this.gridBlend) * 1024) / 1024;
        const background = this.palette.background;
        if (this.gridTarget !== ctx || this.gridScale !== scale || this.gridAlpha !== alpha || this.gridBackground !== background) {
            if (!this.gridTile) {
                const tile = document.createElement("canvas");
                tile.width = tile.height = GRID_STEP;
                this.gridTile = tile.getContext("2d");
            }
            const tile = this.gridTile;
            if (!tile) return false;
            tile.globalAlpha = 1;
            tile.fillStyle = background;
            tile.fillRect(0, 0, GRID_STEP, GRID_STEP);
            tile.globalAlpha = alpha;
            tile.strokeStyle = "#000000";
            tile.lineWidth = 1 / scale;
            tile.beginPath();
            tile.moveTo(0.5, 0.5);
            tile.lineTo(0.5, GRID_STEP + 0.5);
            tile.moveTo(0.5, 0.5);
            tile.lineTo(GRID_STEP + 0.5, 0.5);
            tile.stroke();
            this.gridPattern = ctx.createPattern(tile.canvas, "repeat");
            this.gridTarget = ctx;
            this.gridScale = scale;
            this.gridAlpha = alpha;
            this.gridBackground = background;
        }
        if (!this.gridPattern) return false;
        const x = viewW * dpr * 0.5 - this.camX * scale;
        const y = viewH * dpr * 0.5 - this.camY * scale;
        const phaseX = ((x % step) + step) % step - step;
        const phaseY = ((y % step) + step) % step - step;
        ctx.setTransform(scale, 0, 0, scale, phaseX, phaseY);
        ctx.fillStyle = this.gridPattern;
        ctx.fillRect(0, 0, viewW * dpr / scale + GRID_STEP, viewH * dpr / scale + GRID_STEP);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        return true;
    }

    private isCulled(e: ClientEntity, minX: number, maxX: number, minY: number, maxY: number): boolean {
        const hw = e.sides === 2 ? Math.max(e.renderSize, e.renderWidth) * 0.5 : e.renderSize * 1.65;
        return (
            e.worldX + hw < minX ||
            e.worldX - hw > maxX ||
            e.worldY + hw < minY ||
            e.worldY - hw > maxY
        );
    }

    /** Resolves the root's effects once; descendants use the same flash until the next frame. */
    // Cover the inside borders with one continuous membrane until it pinches
    // apart. Each pair shares its own origin, including simultaneous divisions.
    private drawCellDivision(target: EntityDrawTarget, e: ClientEntity, state: WorldState, now: number): void {
        const origin = e.division!;
        if (origin.drawStamp !== this.frameStamp) {
            origin.drawStamp = this.frameStamp;
            origin.firstKey = e.key;
            return;
        }
        const other = state.entities.get(origin.firstKey);
        if (!other || other.division !== origin || other === e) return;
        const dx = e.worldX - other.worldX, dy = e.worldY - other.worldY;
        const distance = Math.hypot(dx, dy);
        const r = e.renderSize, half = distance / 2;
        const t = Math.max((now - e.createdAtMs) / (CELL_SPLIT_MS * 0.9), (half / r - 0.8) / 1.1);
        if (distance < 1 || r <= 0 || t >= 1) return;

        const { ctx, scale, originX, originY } = target;
        const c = dx * scale / distance, s = dy * scale / distance;
        ctx.save();
        ctx.setTransform(c, s, -s, c, originX + (other.worldX + dx / 2) * scale,
            originY + (other.worldY + dy / 2) * scale);
        const inset = Math.min(half * 0.68, r * 0.86);
        const angle = Math.acos(inset / r);
        const x = half - inset, y = Math.sqrt(r * r - inset * inset);
        const neck = y * (1 - t ** 3);
        ctx.beginPath();
        ctx.arc(-half, 0, r, angle, Math.PI * 2 - angle);
        ctx.bezierCurveTo(-x * 0.6, -y, -x * 0.5, -neck, 0, -neck);
        ctx.bezierCurveTo(x * 0.5, -neck, x * 0.6, -y, x, -y);
        ctx.arc(half, 0, r, Math.PI + angle, Math.PI * 3 - angle);
        ctx.bezierCurveTo(x * 0.6, y, x * 0.5, neck, 0, neck);
        ctx.bezierCurveTo(-x * 0.5, neck, -x * 0.6, y, -x, y);
        ctx.closePath();
        const color = this.palette.get(e.color);
        ctx.globalAlpha = Math.min(other.renderOpacity, e.renderOpacity, (1 - t) * 8);
        ctx.fillStyle = color.fill;
        ctx.fill();
        ctx.lineWidth = e.renderBorderWidth;
        ctx.strokeStyle = this.config.strokeSoftColor ? color.stroke : this.palette.solidStrokeColor;
        ctx.stroke();
        ctx.restore();
    }

    private drawRootEntity(target: EntityDrawTarget, e: ClientEntity, now: number): number {
        // Exact WASM Func 433: damage flash is evaluated on the root entity and inherited by all children!
        let rootDmgFlash = 0;
        if (e.lastDamageMs > 0) {
            const f = (e.lastDamageMs - now + 120.0) / 120.0;
            if (f > 0) rootDmgFlash = Math.fround(Math.min(1, f));
        }

        // Exact WASM Func 200 ops 1797..1898: 100ms alternating square-wave fill flash
        const rootInvincFlash =
            (e.styleFlags & StyleFlags.isFlashing) !== 0 &&
            (Math.trunc((now - e.flashStartMs) / 100.0) & 1) !== 0;

        return this.drawEntityTree(target, e, 0, rootDmgFlash, rootInvincFlash);
    }

    private drawEntityTree(
        target: EntityDrawTarget,
        e: ClientEntity,
        depth: number,
        rootDmgFlash: number,
        rootInvincFlash: boolean
    ): number {
        let drawn = 0;
        const alpha = e.renderOpacity;
        if (alpha > 0) {
            // f200: fade the body and its lower passes together. An upper part draws
            // afterwards onto the original destination and keeps its own alpha.
            const layer = alpha < 1 && e.childrenBelow.length ? this.entitySurfaces.begin(e, depth) : undefined;
            if (layer) {
                drawn += this.drawEntityBody(layer, e, 1, depth + 1, rootDmgFlash, rootInvincFlash);
                const { ctx, scale, originX, originY, style } = target;
                const blitScale = scale / layer.scale;
                ctx.setTransform(blitScale, 0, 0, blitScale, layer.left * scale + originX, layer.top * scale + originY);
                if (style.alpha !== alpha) ctx.globalAlpha = style.alpha = alpha;
                ctx.drawImage(layer.ctx.canvas, 0, 0, layer.width, layer.height, 0, 0, layer.width, layer.height);
            } else {
                drawn += this.drawEntityBody(target, e, alpha, depth, rootDmgFlash, rootInvincFlash);
            }
        }

        // f897: upper siblings use the original traversal order, even if the parent is invisible.
        const above = e.childrenAbove;
        for (let i = 0; i < above.length; i++) {
            drawn += this.drawEntityTree(target, above[i], depth, rootDmgFlash, rootInvincFlash);
        }
        return drawn;
    }

    private drawEntityBody(
        target: EntityDrawTarget,
        e: ClientEntity,
        alpha: number,
        depth: number,
        rootDmgFlash: number,
        rootInvincFlash: boolean
    ): number {
        let drawn = 0;
        // f200/f974: below siblings are sorted by renderFirst, then zIndex.
        const below = e.childrenBelow;
        if (below.length > 1) sortByDrawOrder(below);
        for (let i = 0; i < below.length; i++) {
            drawn += this.drawEntityTree(target, below[i], depth, rootDmgFlash, rootInvincFlash);
        }

        if ((e.styleFlags & StyleFlags.isVisible) !== 0 && e.sides > 0) {
            const entry = this.palette.get(e.color, !!(e.styleFlags & StyleFlags.stalkerSlowed));
            const softStroke = this.config.strokeSoftColor;
            let fill = entry.fill;
            let stroke = softStroke ? entry.stroke : this.palette.solidStrokeColor;

            // f200 resolves root style for both effects. Damage is continuous; flash then tints fill.
            if (rootDmgFlash > 0) {
                fill = this.palette.getDamageFlashFill(entry, rootDmgFlash, rootInvincFlash);
                stroke = this.palette.getDamageFlashStroke(entry, rootDmgFlash, softStroke);
            } else if (rootInvincFlash) {
                fill = entry.invincFill;
            }

            const { ctx, style, scale, originX, originY } = target;
            const tx = e.worldX * scale + originX;
            const ty = e.worldY * scale + originY;

            if (e.sides === 1) {
                // f200 takes the circle branch before rotation. Keep the resolved
                // angle for children/aim, but don't rotate the rasterized discs.
                ctx.setTransform(scale, 0, 0, scale, tx, ty);
            } else if (e.sides > 2) {
                // f200's float32 basis and center reduce polygon edge drift without a second transform for stroke.
                const angle = f32(e.worldAngle), s = f32(scale);
                const cos = f32(f32(Math.cos(angle)) * s), sin = f32(f32(Math.sin(angle)) * s);
                const x = f32(f32(f32(e.worldX) * s) + f32(originX));
                const y = f32(f32(f32(e.worldY) * s) + f32(originY));
                ctx.setTransform(cos, sin, -sin, cos, x, y);
            } else {
                const cos = Math.cos(e.worldAngle) * scale;
                const sin = Math.sin(e.worldAngle) * scale;
                ctx.setTransform(cos, sin, -sin, cos, tx, ty);
            }
            if (style.alpha !== alpha) ctx.globalAlpha = style.alpha = alpha;

            drawEntityShape(
                ctx,
                e.sides,
                e.renderSize,
                e.renderWidth,
                (e.physFlags & PhysicsFlags.isTrapezoid) !== 0,
                (e.styleFlags & StyleFlags.isStar) !== 0,
                fill,
                stroke,
                e.renderBorderWidth,
                style
            );
            drawn++;
        }

        return drawn;
    }

    private drawOffscreenArrow(
        ctx: CanvasRenderingContext2D,
        targetX: number,
        targetY: number,
        color: string,
        label: string
    ): void {
        const dx = targetX - this.camX;
        const dy = targetY - this.camY;
        const halfW = (this.viewW * 0.5) / this.scale;
        const halfH = (this.viewH * 0.5) / this.scale;
        if (Math.abs(dx) < halfW * 0.92 && Math.abs(dy) < halfH * 0.92) return;

        const angle = Math.atan2(dy, dx);
        const pad = 42;
        const rx = this.viewW * 0.5 - pad;
        const ry = this.viewH * 0.5 - pad;
        const cos = Math.cos(angle);
        const sin = Math.sin(angle);
        const t = Math.min(
            Math.abs(cos) > 1e-4 ? rx / Math.abs(cos) : Infinity,
            Math.abs(sin) > 1e-4 ? ry / Math.abs(sin) : Infinity
        );
        const ax = this.viewW * 0.5 + cos * t;
        const ay = this.viewH * 0.5 + sin * t;

        ctx.save();
        ctx.translate(ax, ay);
        ctx.rotate(angle);
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.moveTo(14, 0);
        ctx.lineTo(-10, -9);
        ctx.lineTo(-6, 0);
        ctx.lineTo(-10, 9);
        ctx.closePath();
        ctx.fill();
        ctx.restore();

        if (label) {
            this.textCache.drawOutlined(ctx, label, ax - cos * 22, ay - sin * 22, 12, "rgba(255,255,255,0.85)", "rgba(0,0,0,0.45)", 0.2, "center");
        }
    }

    public isMinimapBoxVisible(state: WorldState): boolean {
        return this.minimapRect.size > 0 && (!!state.getPlayer() || state.isShowingDeathScreen() || this.config.minimapViewport);
    }

    /** Bottom Y (CSS px) of the top-right minimap and its labels, or 0 when placed bottom-right/hidden. */
    public minimapBottomY(state: WorldState): number {
        const { y, size, scale: u } = this.minimapRect;
        if (this.minimapPlacement !== "top-right" || size <= 0) return 0;
        const hasPlayers = state.globalPlayerCount > 0;
        if (this.isMinimapBoxVisible(state)) {
            return y + size + (hasPlayers ? 51 : 33) * u;
        }
        return y + (hasPlayers ? 45 : 27) * u;
    }

    public layoutMinimap(state: WorldState, width: number, height: number, dpr: number): void {
        const rect = this.minimapRect;
        if (!this.config.showMinimap || !state.arena) {
            rect.size = 0;
            return;
        }
        // f973: a 175-unit square with 20-unit margins, in backing space and without UI scale caps.
        const unit = Math.fround(Math.max(width / 1920, height / 1080));
        const size = Math.fround(175 * unit);
        const margin = Math.fround(20 * unit);
        rect.x = Math.fround(Math.fround(width - margin) - size) / dpr;
        rect.y = (this.minimapPlacement === "top-right"
            ? margin
            : Math.fround(Math.fround(height - margin) - size)) / dpr;
        rect.size = size / dpr;
        rect.scale = unit / dpr;
    }

    /** Minimap interior for a separate square canvas; the page supplies the frame and labels. */
    public drawMinimapView(ctx: CanvasRenderingContext2D, state: WorldState, size: number, dpr: number, background = this.palette.background): void {
        const arena = state.arena;
        const backing = Math.max(1, Math.round(size * dpr));
        if (ctx.canvas.width !== backing) ctx.canvas.width = backing;
        if (ctx.canvas.height !== backing) ctx.canvas.height = backing;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.globalAlpha = 1;
        ctx.fillStyle = background;
        ctx.fillRect(0, 0, size, size);
        if (!arena) return;
        const aw = Math.max(1, arena.rightX - arena.leftX);
        const ah = Math.max(1, arena.bottomY - arena.topY);
        if (state.serverGamemode === "4v4") drawPracticeFloor(ctx, size / 2, size / 2, size / 40);
        const atlas = this.minimapMarkers.getAtlas(arena, this.minimapEntities, backing, this.palette);
        if (atlas) ctx.drawImage(atlas, 0, 0, size, size);
        if (this.config.minimapViewport) {
            const vw = (this.viewW / this.scale / aw) * size;
            const vh = (this.viewH / this.scale / ah) * size;
            ctx.globalAlpha = 0.1;
            ctx.fillStyle = "#000000";
            ctx.fillRect(((this.camX - arena.leftX) / aw) * size - vw * 0.5, ((this.camY - arena.topY) / ah) * size - vh * 0.5, vw, vh);
            ctx.globalAlpha = 1;
        }
        const player = state.getPlayer();
        if (!player) return;
        const unit = size * 0.02;
        const halfBase = unit * Math.sqrt(3) * 0.5;
        ctx.translate(((player.worldX - arena.leftX) / aw) * size, ((player.worldY - arena.topY) / ah) * size);
        ctx.rotate(player.worldAngle);
        ctx.fillStyle = "#000000";
        ctx.beginPath();
        ctx.moveTo(-0.75 * unit, halfBase);
        ctx.lineTo(-0.75 * unit, -halfBase);
        ctx.lineTo(1.5 * unit, 0);
        ctx.closePath();
        ctx.fill();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
    }

    /** Draw onto the opaque HUD group; the caller composites once at 70%. */
    public drawMinimap(ctx: CanvasRenderingContext2D, state: WorldState, dpr: number, title = "diepAI"): void {
        const arena = state.arena;
        const { x: mx, y: my, size: mapSize, scale: u } = this.minimapRect;
        if (!arena || mapSize <= 0) return;

        const right = mx + mapSize;
        const topRight = this.minimapPlacement === "top-right";
        const player = state.getPlayer();
        const showBox = this.isMinimapBoxVisible(state);

        if (!topRight) {
            if (state.globalPlayerCount > 0) {
                this.textCache.drawHudText(ctx, `${state.globalPlayerCount} players`, right, my - 17 * u, 16 * u, dpr, "right");
            }
            this.textCache.drawHudText(ctx, title, right, my - 41 * u, 20 * u, dpr, "right");
        }

        // f973 keeps the labels in the initial lobby, even on maps with global team markers.
        if (!showBox) {
            if (topRight) {
                this.textCache.drawHudText(ctx, title, right, my + 12 * u, 20 * u, dpr, "right");
                if (state.globalPlayerCount > 0) {
                    this.textCache.drawHudText(ctx, `${state.globalPlayerCount} players`, right, my + 33 * u, 15 * u, dpr, "right");
                }
            }
            return;
        }

        const aw = Math.max(1, arena.rightX - arena.leftX);
        const ah = Math.max(1, arena.bottomY - arena.topY);

        ctx.save();
        // Clipped minimap interior
        ctx.beginPath();
        ctx.rect(mx, my, mapSize, mapSize);
        ctx.clip();

        ctx.fillStyle = this.palette.background;
        ctx.fillRect(mx, my, mapSize, mapSize);

        if (state.serverGamemode === "4v4") drawPracticeFloor(ctx, mx + mapSize / 2, my + mapSize / 2, mapSize / 40);
        const atlas = this.minimapMarkers.getAtlas(arena, this.minimapEntities, mapSize * dpr, this.palette);
        if (atlas) ctx.drawImage(atlas, mx, my, mapSize, mapSize);

        // Optional Native viewport shading, clipped to the minimap.
        if (this.config.minimapViewport) {
            const vw = (this.viewW / this.scale / aw) * mapSize;
            const vh = (this.viewH / this.scale / ah) * mapSize;
            const vx = mx + ((this.camX - arena.leftX) / aw) * mapSize - vw * 0.5;
            const vy = my + ((this.camY - arena.topY) / ah) * mapSize - vh * 0.5;
            ctx.globalAlpha = 0.1;
            ctx.fillStyle = "#000000";
            ctx.fillRect(vx, vy, vw, vh);
        }

        if (player) {
            // f973: rotate the 2%-of-map basis; the tip lies 1.5 units forward.
            const unit = mapSize * 0.02;
            const halfBase = unit * Math.sqrt(3) * 0.5;
            const dpx = mx + ((player.worldX - arena.leftX) / aw) * mapSize;
            const dpy = my + ((player.worldY - arena.topY) / ah) * mapSize;
            ctx.globalAlpha = 1;
            ctx.translate(dpx, dpy);
            ctx.rotate(player.worldAngle);
            ctx.fillStyle = "#000000";
            ctx.beginPath();
            ctx.moveTo(-0.75 * unit, halfBase);
            ctx.lineTo(-0.75 * unit, -halfBase);
            ctx.lineTo(1.5 * unit, 0);
            ctx.closePath();
            ctx.fill();
        }

        ctx.restore(); // unclip

        ctx.save();
        ctx.strokeStyle = "#555555";
        ctx.lineWidth = mapSize * 0.03;
        ctx.lineJoin = "round";
        ctx.strokeRect(mx, my, mapSize, mapSize);

        ctx.restore();

        if (topRight) {
            this.textCache.drawHudText(ctx, title, right, my + mapSize + 18 * u, 20 * u, dpr, "right");
            if (state.globalPlayerCount > 0) {
                this.textCache.drawHudText(ctx, `${state.globalPlayerCount} players`, right, my + mapSize + 39 * u, 15 * u, dpr, "right");
            }
        }
    }
}

function sortByDrawOrder(arr: ClientEntity[]): void {
    for (let i = 1; i < arr.length; i++) {
        const cur = arr[i];
        const first = cur.styleFlags & StyleFlags.renderFirst;
        let j = i - 1;
        while (j >= 0) {
            const prev = arr[j];
            const prevFirst = prev.styleFlags & StyleFlags.renderFirst;
            if (prevFirst > first || (prevFirst === first && prev.zIndex <= cur.zIndex)) break;
            arr[j + 1] = prev;
            j--;
        }
        arr[j + 1] = cur;
    }
}
