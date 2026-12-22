import { el, withIcon } from "./dom";
import { ICONS } from "./icons";
import { petalIcon, shopFlower } from "./petalIcons";

// Legacy catalogue, including distinct versions of petals that occur in multiple tiers.
// https://florrio.wiki.gg/zh/wiki/旧/花瓣
const TIERS = [
    ["Common", ["Basic", "Fast", "Heavy"]],
    ["Unusual", ["Iris", "Leaf", "Rose", "Stinger", "Twin"]],
    ["Rare", ["Bubble", "Cactus", "Dandelion", "Faster", "Honey", "Missile", "Peas", "Rock", "Rose", "Salt", "Web", "Wing"]],
    ["Epic", ["Cactus", "Corn", "Egg", "Heaviest", "Peas", "Pollen", "Rice", "Rose", "Triplet", "Yin Yang"]],
    ["Legendary", ["Antennae", "Cactus", "Egg", "Peas", "Stinger", "Web"]],
    ["Unique", ["Basic", "Square"]],
] as const;
export const SLOT_COUNT = 7;

// Stable zero-based card ids in catalogue order. The server owns the slots.
export function equipmentTile(id: number | null): HTMLElement {
    const slot = el("li", "", { "aria-label": "Empty slot" });
    if (id == null || !Number.isInteger(id) || id < 0) return slot;
    for (const [tier, names] of TIERS) {
        if (id < names.length) {
            slot.className = "ps-tier";
            slot.dataset.tier = tier;
            slot.setAttribute("aria-label", tier + " " + names[id]);
            const card = el("div", "ps-item", { "aria-label": names[id] });
            if (tier !== "Legendary") withIcon(card, petalIcon(names[id], tier));
            slot.append(card);
            return slot;
        }
        id -= names.length;
    }
    return slot;
}

function petalGroup([tier, names]: typeof TIERS[number]): HTMLElement {
    const title = el("h3", "", {}, [tier]);
    const list = el("ul", "ps-items", { "aria-label": tier });
    const tile = (name: string) => el("li", "ps-item", { "aria-label": name });
    // The six Legendary cards have high-resolution originals in the shop stylesheet.
    if (tier === "Legendary") {
        list.append(...names.map(tile));
    } else {
        for (const name of names) list.append(withIcon(tile(name), petalIcon(name, tier)));
    }
    return el("section", "ps-tier", { "data-tier": tier }, [title, list]);
}

/** The catalogue is local to the Native client. Opening it sends no inventory commands. */
export class PetalShop {
    private dialog?: HTMLDialogElement;

    constructor(private readonly stage: HTMLElement, private readonly onChange: () => void) {}

    get isOpen(): boolean { return this.dialog?.open ?? false; }

    toggle(): void {
        if (this.isOpen) return this.close();
        this.dialog ??= this.build();
        this.dialog.showModal();
        this.onChange();
    }

    close(): void {
        if (!this.dialog?.open) return;
        this.dialog.close();
        this.onChange();
    }

    private build(): HTMLDialogElement {
        const close = withIcon(el("button", "ps-close", { type: "button", "aria-label": "Close shop", title: "Close (Esc)" }), ICONS.close);
        close.addEventListener("click", () => this.close());
        const head = el("header", "ps-head", {}, [
            withIcon(el("h2", "", { id: "ps-title" }, ["Petal Shop"]), shopFlower),
            el("kbd", "", {}, ["Tab"]), close,
        ]);
        const catalogue = el("div", "ps-catalogue", { "aria-label": "Legacy petals", role: "region" }, TIERS.map(petalGroup));
        const slots = el("ol", "ps-slots", { "aria-label": "Equipment slots" });
        for (let i = 1; i <= SLOT_COUNT; i++) {
            slots.append(el("li", "", { "aria-label": `Slot ${i}, empty` }, [String(i)]));
        }
        const foot = el("footer", "ps-equipment", {}, [el("h3", "", {}, ["Equipment"]), slots]);
        const dialog = el("dialog", "", { id: "petal-shop", "aria-labelledby": "ps-title" }, [head, catalogue, foot]);
        dialog.addEventListener("cancel", e => { e.preventDefault(); this.close(); });
        dialog.addEventListener("click", e => { if (e.target === dialog) this.close(); });
        dialog.addEventListener("contextmenu", e => e.preventDefault());
        this.stage.append(dialog);
        return dialog;
    }
}
