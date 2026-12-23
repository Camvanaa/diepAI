import type { DiepNetClient } from "../../net/client";
import type { AchievementDef } from "../../protocol/constants";
import { el, noFocus, setText, toggleClass, withIcon } from "./dom";
import { ICONS } from "./icons";
import { type Convars, SCALES, TOGGLES, type UiPrefs, savePrefs } from "./settings";

type PanelId = "settings" | "achievements" | "controls";

const ACHIEVEMENT_PREFIX = "diepai-achievement:v1:";

function threshold(def: AchievementDef): number {
    const target = def.conds?.find(cond => cond.type === "counter")?.threshold;
    return typeof target === "number" && Number.isSafeInteger(target) && target > 0 ? target : 1;
}

function savedCount(hash: string): number {
    try {
        const n = Number(window.localStorage.getItem(ACHIEVEMENT_PREFIX + hash));
        return Number.isSafeInteger(n) && n > 0 ? n : 0;
    } catch { return 0; }
}

const CONTROLS: readonly (string | [string[], string])[] = [
    "Move and shoot",
    [["W", "A", "S", "D"], "Move (or arrow keys)"],
    [["Mouse"], "Aim"],
    [["Click", "Space"], "Shoot"],
    [["Right click", "Shift"], "Secondary action"],
    [["E"], "Auto fire"],
    [["C"], "Auto spin"],
    [["N"], "Toggle turret and drone targeting"],
    "Upgrades",
    [["1", "…", "8"], "Upgrade a stat"],
    [["U", "+", "1–8"], "Queue stat points"],
    [["M", "+", "1–8"], "Max out a stat"],
    [["Y"], "Class tree"],
    [["Tab"], "Petal shop"],
    [["T"], "Match scoreboard"],
    [["F2"], "Sandbox admin"],
    "Other",
    [["Enter"], "Spawn, continue or chat"],
    [["Home"], "Console"],
    [["Esc"], "Close a window"],
];

/** Bottom-left menu buttons and the panels that open beside them. */
export class ArenaPanels {
    public readonly menu: HTMLElement;
    public readonly modal: HTMLElement;
    private readonly title: HTMLHeadingElement;
    private readonly body: HTMLElement;
    private readonly foot: HTMLElement;
    private readonly buttons = new Map<PanelId, HTMLButtonElement>();
    private readonly badge: HTMLElement;
    private openId: PanelId | "" = "";
    private shown = false;

    public constructor(private readonly net: DiepNetClient, private readonly convars: Convars,
        private readonly prefs: UiPrefs, private readonly applyPrefs: () => void, sourceLink: HTMLElement | null) {
        this.menu = el("nav", "ah-layer ah-menu", { "aria-label": "Menu" });
        const make = (id: PanelId, label: string, icon: string, cls: string) => {
            const button = withIcon(el("button", `ai ${cls}`, { type: "button", "aria-label": label, title: label,
                "aria-expanded": "false", "aria-controls": "arena-panel" }), icon);
            noFocus(button);
            button.addEventListener("click", () => this.toggle(id));
            this.buttons.set(id, button);
            this.menu.append(button);
            return button;
        };
        make("achievements", "Achievements", ICONS.trophy, "ai-trophy");
        make("controls", "Controls", ICONS.keys, "ai-keys");
        make("settings", "Settings", ICONS.gear, "ai-settings");
        this.badge = el("span", "ai-badge", { "aria-hidden": "true" });
        this.badge.hidden = true;
        this.buttons.get("achievements")!.append(this.badge);
        if (sourceLink) {
            sourceLink.className = "ai";
            sourceLink.textContent = "";
            sourceLink.setAttribute("aria-label", "Source code (AGPL-3.0)");
            withIcon(sourceLink, ICONS.code);
            this.menu.append(sourceLink);
        }

        this.title = el("h2", "ol");
        const close = withIcon(el("button", "ax", { type: "button", "aria-label": "Close", title: "Close (Esc)" }), ICONS.close);
        noFocus(close);
        close.addEventListener("click", () => this.close());
        this.body = el("div", "ah-modal-body");
        this.foot = el("div", "ah-modal-foot ol");
        this.modal = el("section", "ap ah-layer ah-modal", { id: "arena-panel", role: "dialog", "aria-label": "Panel" },
            [el("div", "ah-modal-head", {}, [this.title, close]), this.body, this.foot]);
        this.modal.inert = true;

        window.addEventListener("keydown", e => {
            if (this.openId && (e.key === "Escape" || e.code === "Escape") && !e.defaultPrevented) {
                e.preventDefault();
                this.close();
            }
        });
    }

    public get isOpen(): boolean { return this.openId !== ""; }

    public setShown(shown: boolean): void {
        if (shown === this.shown) return;
        this.shown = shown;
        toggleClass(this.menu, "is-on", shown);
        this.menu.inert = !shown;
        if (shown) this.refreshBadge();
        else this.close();
    }

    public close(): void {
        if (!this.openId) return;
        this.buttons.get(this.openId)?.setAttribute("aria-expanded", "false");
        this.openId = "";
        toggleClass(this.modal, "is-on", false);
        this.modal.inert = true;
        const active = document.activeElement;
        if (active instanceof HTMLElement && this.modal.contains(active)) active.blur();
    }

    private toggle(id: PanelId): void {
        if (this.openId === id) return this.close();
        this.close();
        this.openId = id;
        this.buttons.get(id)?.setAttribute("aria-expanded", "true");
        this.modal.dataset.panel = id;
        this.modal.setAttribute("aria-label", this.buttons.get(id)?.getAttribute("aria-label") ?? id);
        this.foot.textContent = "";
        if (id === "settings") this.buildSettings();
        else if (id === "achievements") this.buildAchievements();
        else this.buildControls();
        this.body.scrollTop = 0;
        this.modal.inert = false;
        // Restart the entrance even when switching directly between panels.
        this.modal.classList.add("is-reset");
        void this.modal.offsetWidth;
        this.modal.classList.remove("is-reset");
        toggleClass(this.modal, "is-on", true);
    }

    private buildSettings(): void {
        setText(this.title, "Settings");
        const rows: HTMLElement[] = [];
        const check = (label: string, get: () => boolean, set: (on: boolean) => void) => {
            const box = withIcon(el("span", "ah-check"), ICONS.check);
            const row = el("button", "ah-row-check", { type: "button", role: "checkbox", "aria-checked": String(get()) },
                [box, el("span", "ol", {}, [label])]);
            noFocus(row);
            row.addEventListener("click", () => {
                set(!get());
                row.setAttribute("aria-checked", String(get()));
            });
            rows.push(row);
        };
        for (const { convar, label } of TOGGLES) {
            check(label, () => this.convars.get(convar) === "true", on => {
                this.convars.set(convar, String(on));
                if (convar !== "no_retina") this.prefs.convars[convar] = String(on);
                savePrefs(this.prefs);
            });
        }
        check("Interface animations", () => this.prefs.motion, on => {
            this.prefs.motion = on;
            savePrefs(this.prefs);
            this.applyPrefs();
        });
        const seg = el("div", "ah-seg", { role: "group", "aria-label": "Interface size" });
        const sizes = ["S", "M", "L"];
        SCALES.forEach((scale, i) => {
            const b = el("button", "ab ab-gray", { type: "button", "aria-pressed": String(this.prefs.scale === scale),
                "aria-label": `Interface size ${sizes[i]}` }, [sizes[i]]);
            noFocus(b);
            b.addEventListener("click", () => {
                this.prefs.scale = scale;
                savePrefs(this.prefs);
                this.applyPrefs();
                for (const other of seg.children) other.setAttribute("aria-pressed", String(other === b));
            });
            seg.append(b);
        });
        rows.push(el("div", "ah-seg-row", {}, [el("span", "ol", {}, ["Interface size"]), seg]));
        this.body.replaceChildren(...rows);
        this.foot.textContent = "Saved in this browser";
    }

    private buildAchievements(): void {
        const defs = [...this.net.achievements.values()];
        let done = 0;
        const items = defs.map(def => {
            const need = threshold(def), have = Math.min(need, savedCount(def.hash));
            const complete = have >= need;
            if (complete) done++;
            const text = el("div", "ah-ach-text", {}, [el("div", "ah-ach-name ol", {}, [def.name]), el("div", "ah-ach-desc ol", {}, [def.desc])]);
            if (need > 1 && !complete) {
                const fill = el("i");
                fill.style.width = `${(have / need) * 100}%`;
                text.append(el("div", "ah-ach-bar", {}, [fill]));
            }
            const row = el("div", `ah-ach${complete ? " is-done" : ""}`, {}, [
                withIcon(el("span", "ah-ach-ico"), complete ? ICONS.star : ICONS.lock), text]);
            if (need > 1) row.append(el("span", "ah-ach-count ol", {}, [`${have}/${need}`]));
            return row;
        });
        setText(this.title, `Achievements ${done}/${defs.length}`);
        if (!items.length) items.push(el("div", "ah-ach-desc ol", {}, ["No achievements on this server."]));
        this.body.replaceChildren(...items);
        this.foot.textContent = "Progress from FFA games is saved in this browser";
        this.refreshBadge();
    }

    private buildControls(): void {
        setText(this.title, "Controls");
        const grid = el("div", "ah-keys");
        for (const item of CONTROLS) {
            if (typeof item === "string") {
                grid.append(el("h3", "ol", {}, [item]));
                continue;
            }
            const [keys, label] = item;
            grid.append(el("span", "ah-k", {}, keys.map(k => k === "+" || k === "…" ? el("span", "ol", {}, [k]) : el("kbd", "", {}, [k]))),
                el("span", "ol", {}, [label]));
        }
        this.body.replaceChildren(grid);
        this.foot.textContent = "Touch: left stick moves, right stick aims and shoots";
    }

    private refreshBadge(): void {
        let done = 0;
        for (const def of this.net.achievements.values()) if (savedCount(def.hash) >= threshold(def)) done++;
        this.badge.hidden = done === 0;
        setText(this.badge, String(done));
    }
}
