import type { DiepNetClient } from "../../net/client";
import { el } from "./dom";
import { equipmentTile, SLOT_COUNT } from "./petalShop";

export interface MatchEntry {
    name: string; level: number; xp: number; tank: number; team: number;
    self: boolean; down?: boolean; equipment: (number | null)[];
}

/** Informational only. T never steals focus or interrupts tank movement. */
export class MatchBoard {
    readonly panel = el("section", "", { id: "match-board", "aria-label": "Scoreboard", hidden: true });
    private readonly body = el("div", "mb-body");
    private next = 0;
    private previous = "";

    constructor(private net: DiepNetClient) {
        this.panel.append(el("header", "", {}, [el("strong", "", {}, ["Scoreboard"]), el("kbd", "", {}, ["T"])]), this.body);
    }

    update(visible: boolean, now: number) {
        if (!visible) {
            this.panel.hidden = true;
            return;
        }
        if (this.panel.hidden) {
            this.panel.hidden = false;
            this.body.replaceChildren(el("div", "mb-wait", {}, ["Loading…"]));
            this.previous = "";
            this.next = 0;
        }
        if (now >= this.next) {
            this.net.sendCommand("match_board");
            this.next = now + 1000;
        }
    }

    receive(rows: MatchEntry[]) {
        if (this.panel.hidden) return;
        const key = JSON.stringify(rows);
        if (key === this.previous) return;
        this.previous = key;
        const four = this.net.currentGamemode === "4v4";
        const groups = four ? ["Blue", "Red"] : ["Player"];
        this.body.replaceChildren(...groups.map((title, i) => {
            const players = four ? rows.filter(p => p.team === i + 1) : rows;
            const section = el("div", "mb-team", { "data-team": title });
            section.append(el("div", "mb-row mb-label", {}, [
                el("span", "", {}, [four ? title + "  ·  " + players.length + "/4" : title]),
                el("span", "", {}, ["Lv"]), el("span", "", {}, ["XP"]), el("span", "", {}, ["Equipment"])
            ]));
            for (let n = 0; n < (four ? 4 : players.length); n++) {
                const p = players[n];
                const name = p ? p.name + (p.self ? " (you)" : "") : "Open slot";
                const tank = p ? this.net.getTank(p.tank)?.name || "Tank" : "";
                const cells = el("ol", "mb-equipment", { "aria-label": "Equipment" });
                for (let j = 0; j < SLOT_COUNT; j++) cells.append(equipmentTile(p?.equipment?.[j] ?? null));
                section.append(el("div", "mb-row" + (!p ? " empty" : p.self ? " self" : ""), {}, [
                    el("div", "mb-player", {}, [el("strong", "", {}, [name]), el("small", "", {}, [p?.down ? "Respawning" : tank])]),
                    el("span", "", {}, [p ? String(p.level) : "–"]),
                    el("span", "", {}, [p ? p.xp.toLocaleString("en-US") : "–"]), cells
                ]));
            }
            return section;
        }));
    }
}
