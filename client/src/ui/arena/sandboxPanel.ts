import type { DiepNetClient } from "../../net/client";
import { el, noFocus, withIcon } from "./dom";
import { ICONS } from "./icons";

type Role = "guest" | "admin" | "owner";
interface Player {
    id: string; name: string; role: Role; self: boolean; alive: boolean;
    canBan: boolean; level: number; tank: string; team: number;
}
export type SandboxStatus = { role: "guest"; message: string } | {
    role: "owner" | "admin"; message: string; roster: Player[]; size: number; width: number;
    shapes: number; cheats: boolean; mode: number; bots: number; botLimit: number;
    bosses: boolean; boss: boolean; bans: { id: string; name: string; until: number }[];
};
type Unlocked = Exclude<SandboxStatus, { role: "guest" }>;

function button(text: string, action: () => void, cls = "") {
    const b = el("button", cls, { type: "button" }, [text]);
    b.addEventListener("click", action);
    return b;
}
function numeric(label: string, value: number, min: number, max: number) {
    return el("input", "", { type: "number", "aria-label": label, value, min, max, required: true });
}
function row(title: string, detail: string, ...controls: (HTMLElement | string)[]) {
    return el("div", "sb-row", {}, [
        el("div", "sb-caption", {}, [el("strong", "", {}, [title]), el("small", "", {}, [detail])]),
        el("div", "sb-actions", {}, controls)
    ]);
}

export class SandboxPanel {
    private readonly launch = withIcon(el("button", "", { id: "sandbox-toggle", title: "Sandbox admin (F2)", hidden: true }, ["Admin"]), ICONS.lock);
    private readonly panel = el("dialog", "", { id: "sandbox-panel", "aria-label": "Sandbox admin" });
    private readonly content = el("section", "sb-content");
    private readonly message = el("div", "sb-message", { role: "status" });
    private status?: SandboxStatus;
    private tab = "Arena";
    private botTank = "0";
    private botLevel = 45;
    private botCount = 1;

    constructor(stage: HTMLElement, private net: DiepNetClient, private changed: () => void) {
        noFocus(this.launch);
        this.launch.addEventListener("click", () => this.toggle());
        const close = button("×", () => this.close(), "sb-red");
        close.setAttribute("aria-label", "Close admin");
        this.panel.append(el("header", "", {}, [
            withIcon(el("h2", "", {}, ["Sandbox admin"]), ICONS.gear), el("kbd", "", {}, ["F2"]), close
        ]), this.content, this.message);
        this.panel.addEventListener("cancel", e => { e.preventDefault(); this.close(); });
        this.panel.addEventListener("click", e => { if (e.target === this.panel) this.close(); });
        stage.append(this.launch, this.panel);
    }
    get isOpen() { return this.panel.open; }
    private send(...args: string[]) {
        if (this.net.currentGamemode === "sandbox" && this.net.state.accepted)
            this.net.sendCommand("sandbox_panel", args);
    }
    toggle() {
        if (this.isOpen) return this.close();
        if (!this.status || this.launch.hidden) return;
        this.message.textContent = "";
        this.render(this.status);
        this.panel.showModal();
        this.changed();
        if (this.status.role !== "guest") this.send("status");
    }
    close() {
        if (!this.isOpen) return;
        this.panel.close();
        this.content.replaceChildren();
        this.changed();
    }
    reset() {
        this.close();
        this.launch.hidden = true;
        this.status = undefined;
        this.tab = "Arena";
    }
    receive(status: SandboxStatus) {
        const wasGuest = this.status?.role === "guest";
        this.status = status;
        this.launch.hidden = false;
        this.launch.classList.toggle("sb-active", status.role !== "guest");
        if (!this.isOpen) return;
        this.message.textContent = status.message;
        if (status.role === "guest" && wasGuest && this.content.querySelector("input")) return;
        this.render(status);
        this.panel.querySelector<HTMLInputElement>("input[type=password]")?.focus();
    }
    private render(s: SandboxStatus) {
        this.panel.classList.toggle("sb-locked", s.role === "guest");
        if (s.role === "guest") {
            const password = el("input", "", {
                type: "password", placeholder: "Admin password", "aria-label": "Admin password",
                maxlength: 64, autocomplete: "off", required: true, autofocus: true
            });
            const form = el("form", "", { autocomplete: "off" }, [
                withIcon(el("div", "sb-key"), ICONS.lock),
                el("strong", "", {}, ["Unlock this sandbox"]),
                el("small", "", {}, ["Access ends when you disconnect."]),
                password, el("button", "sb-green", { type: "submit" }, ["Unlock"])
            ]);
            form.addEventListener("submit", e => {
                e.preventDefault();
                this.send("login", password.value);
                password.value = "";
                password.focus();
            });
            this.content.replaceChildren(form);
            return;
        }
        const nav = el("nav");
        for (const label of ["Arena", "Bots & bosses", "Players"]) {
            const tab = button(label, () => { this.tab = label; this.render(s); });
            tab.setAttribute("aria-pressed", String(this.tab === label));
            nav.append(tab);
        }
        nav.append(button("Lock", () => this.send("logout"), "sb-lock"));
        const body = el("div", "sb-body");
        if (this.tab === "Arena") this.arena(body, s);
        else if (this.tab === "Players") this.players(body, s);
        else this.bots(body, s);
        this.content.replaceChildren(nav, body);
    }
    private arena(body: HTMLElement, s: Unlocked) {
        const modes = ["FFA", "2 Teams", "4 Teams"].map((name, i) =>
            button(name, () => this.send("mode", String(i * 2)), s.mode === i * 2 ? "sb-green" : ""));
        const size = numeric("Arena size", s.width, 1500, 30000);
        const shapes = numeric("Shape count", s.shapes < 0 ? 50 : s.shapes, 0, 500);
        const tools = (input: HTMLInputElement, cmd: string, reset: string) => [
            input, button("Apply", () => { if (input.reportValidity()) this.send(cmd, input.value); }),
            button("Auto", () => this.send(cmd, reset))
        ];
        body.append(
            row("Game mode", "Reassigns live tanks", ...modes),
            row("Arena size", (s.size ? "Fixed" : "Auto") + " · " + s.width + " × " + s.width, ...tools(size, "size", "0")),
            row("Shapes", s.shapes < 0 ? "Automatic density" : s.shapes + " in the arena", ...tools(shapes, "shapes", "-1")),
            row("Guest cheats", "Level, class and sandbox commands",
                button(s.cheats ? "On" : "Off", () => this.send("cheats", s.cheats ? "0" : "1"), s.cheats ? "sb-green" : ""))
        );
    }
    private bots(body: HTMLElement, s: Unlocked) {
        const select = el("select", "", { "aria-label": "Bot tank" });
        for (const tank of this.net.tanks) {
            if (!tank || tank.flags?.devOnly) continue;
            select.append(el("option", "", { value: tank.id }, [tank.name]));
        }
        select.value = this.botTank;
        const level = numeric("Bot level", this.botLevel, 1, 45);
        const count = numeric("Bot count", this.botCount, 1, s.botLimit);
        body.append(
            row("Bot tank", "Autonomous opponents", select),
            row("Loadout", "Level 1–45", "Level", level, "Count", count),
            row("Practice bots", s.bots + " / " + s.botLimit + " active",
                button("Spawn", () => {
                    if (!level.reportValidity() || !count.reportValidity()) return;
                    this.botTank = select.value;
                    this.botCount = +count.value;
                    this.botLevel = +level.value;
                    this.send("bots", select.value, level.value, count.value);
                }, "sb-green"), button("Clear bots", () => this.send("clearBots"), "sb-red")),
            row("Boss", s.boss ? "Alive" : "None alive",
                button(s.boss ? "Remove boss" : "Spawn boss", () => this.send(s.boss ? "clearBoss" : "boss")),
                button(s.bosses ? "Auto on" : "Auto off", () => this.send("bosses", s.bosses ? "0" : "1"), s.bosses ? "sb-green" : ""))
        );
    }
    private players(body: HTMLElement, s: Unlocked) {
        body.append(row("Connected players", String(s.roster.length) + " in this room", button("Refresh", () => this.send("status"))));
        for (const p of s.roster) {
            const controls: HTMLButtonElement[] = [];
            if (!p.self && p.role !== "owner" && (p.role === "guest" || s.role === "owner")) {
                if (s.role === "owner") controls.push(button(p.role === "admin" ? "Revoke" : "Grant admin",
                    () => this.send(p.role === "admin" ? "revoke" : "grant", p.id)));
                controls.push(button("Kick", () => this.send("kick", p.id), "sb-red"));
                if (p.canBan) controls.push(button("Ban 10m", () => {
                    if (confirm("Ban " + p.name + " from this sandbox by address for 10 minutes?")) this.send("ban", p.id);
                }, "sb-red"));
            }
            const detail = [p.role, p.alive ? "Lv " + p.level + " " + p.tank : "Lobby"];
            if (p.team) detail.push(["", "Blue", "Red", "Purple", "Green"][p.team]);
            body.append(row(p.name + (p.self ? " (you)" : ""), detail.join(" · "), ...controls));
        }
        for (const ban of s.bans) body.append(row(ban.name, "Banned for 10 minutes", button("Unban", () => this.send("unban", ban.id))));
    }
}
