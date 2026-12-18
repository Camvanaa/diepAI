const KEY = "diepai-arena:v1";

export interface Convars {
    get(name: string): string | null;
    set(name: string, value: string): void;
}

export interface UiPrefs {
    convars: Record<string, string>;
    motion: boolean;
    scale: number;
}

export const SCALES = [.85, 1, 1.15] as const;

/** Each toggle drives an existing console variable; nothing here changes how the game plays. */
export const TOGGLES: readonly { convar: string; label: string }[] = [
    { convar: "ren_grid", label: "Background grid" },
    { convar: "ren_names", label: "Names" },
    { convar: "ren_health_bars", label: "Health bars" },
    { convar: "ren_minimap", label: "Minimap" },
    { convar: "ren_scoreboard", label: "Scoreboard" },
    { convar: "ren_fps", label: "FPS counter" },
    { convar: "ren_perf", label: "Ping and render stats" },
    { convar: "no_retina", label: "Low resolution (faster)" },
];

export function loadPrefs(): UiPrefs {
    const prefs: UiPrefs = { convars: {}, motion: true, scale: 1 };
    try {
        const saved = JSON.parse(window.localStorage.getItem(KEY) || "{}");
        if (saved && typeof saved === "object") {
            if (saved.convars && typeof saved.convars === "object") {
                for (const { convar } of TOGGLES) {
                    const value = saved.convars[convar];
                    if (convar !== "no_retina" && (value === "true" || value === "false")) prefs.convars[convar] = value;
                }
            }
            if (saved.motion === false) prefs.motion = false;
            if (SCALES.includes(saved.scale)) prefs.scale = saved.scale;
        }
    } catch {}
    return prefs;
}

export function savePrefs(prefs: UiPrefs): void {
    try { window.localStorage.setItem(KEY, JSON.stringify(prefs)); } catch {}
}
