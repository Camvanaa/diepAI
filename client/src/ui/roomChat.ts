import { CHAT_INTERVAL_MS, CHAT_TEXT_LIMIT, ChatKind, type ChatEvent, cleanChatText } from "../../../shared/roomChat";

const HISTORY_LIMIT = 50;
const PREVIEW_LIMIT = 3;
const PREVIEW_MS = 7000;
const ACK_TIMEOUT_MS = 5000;

export class RoomChat {
    private readonly root: HTMLElement;
    private readonly toggle: HTMLButtonElement;
    private readonly panel: HTMLElement;
    private readonly log: HTMLElement;
    private readonly empty: HTMLElement;
    private readonly status: HTMLElement;
    private readonly recent: HTMLElement;
    private readonly field: HTMLInputElement;
    private readonly send: HTMLButtonElement;
    private readonly coarse = window.matchMedia("(pointer: coarse)");

    private openState = false;
    private composing = false;
    private lastID = 0;
    private nextSendAt = 0;
    private pending?: { id: number; draft: string; timer: number };
    private previewTimer?: number;
    private right = -1;
    private bottom = -1;
    private space = -1;

    public constructor(stage: HTMLElement, template: HTMLTemplateElement, queue: (id: number, draft: string) => boolean,
        private readonly onOpenChange: (open: boolean) => void) {
        this.root = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
        this.toggle = this.root.querySelector<HTMLButtonElement>("#room-chat-toggle")!;
        this.panel = this.root.querySelector<HTMLElement>("#room-chat-panel")!;
        this.log = this.root.querySelector<HTMLElement>("#room-chat-log")!;
        this.empty = this.root.querySelector<HTMLElement>("#room-chat-empty")!;
        this.status = this.root.querySelector<HTMLElement>("#room-chat-status")!;
        this.recent = this.root.querySelector<HTMLElement>("#room-chat-recent")!;
        this.field = this.root.querySelector<HTMLInputElement>("#room-chat-input")!;
        this.send = this.root.querySelector<HTMLButtonElement>("#room-chat-send")!;
        this.field.maxLength = CHAT_TEXT_LIMIT;
        stage.append(this.root);

        this.toggle.addEventListener("click", () => this.open());
        this.root.querySelector("#room-chat-close")!.addEventListener("click", () => this.close());
        this.field.addEventListener("compositionstart", () => { this.composing = true; });
        this.field.addEventListener("compositionend", () => { this.composing = false; });
        this.field.addEventListener("input", () => this.showStatus(""));
        this.field.addEventListener("keydown", e => {
            if (this.composing || e.isComposing || e.keyCode === 229) {
                e.stopPropagation();
                return;
            }
            if (e.key !== "Enter" && e.code !== "Enter" && e.code !== "NumpadEnter") return;
            e.preventDefault();
            if (!e.repeat) this.submit(queue);
        });
        // Retain the caret and soft keyboard while waiting for a server reply.
        this.send.addEventListener("mousedown", e => { if (document.activeElement === this.field) e.preventDefault(); });
        this.root.querySelector("form")!.addEventListener("submit", e => {
            e.preventDefault();
            this.submit(queue);
        });
    }

    public get isOpen(): boolean { return this.openState; }

    public setAvailable(available: boolean): void {
        const hidden = !available;
        if (this.root.hidden === hidden) return;
        this.root.hidden = hidden;
        if (hidden) this.close();
    }

    /** Anchor cleanly to the bottom-right corner, aligned with the HUD margin and clearing top-right Scoreboard/Minimap. */
    public layout(w: number, h: number, topRightBottom: number, map: { x: number; size: number; scale: number }): void {
        if (this.root.hidden) return;
        const wideTouch = this.coarse.matches && w > h * 1.3;
        const shortComposer = this.isOpen && (wideTouch || h < 340);
        const unit = map.scale > 0 ? map.scale : Math.max(w / 1920, h / 1080);
        const hudMargin = Math.max(12, Math.min(20, Math.round(20 * unit)));
        const edgeRight = map.size > 0 ? Math.max(12, Math.round(w - (map.x + map.size))) : hudMargin;
        const right = Math.round(shortComposer || this.coarse.matches ? 10 : edgeRight);
        const bottom = Math.round(shortComposer || this.coarse.matches ? 10 : hudMargin);
        const maxStageSpace = Math.max(0, Math.floor(h - bottom - 10));
        const ceiling = topRightBottom > 0 ? Math.min(h * 0.54, topRightBottom + 12) : 12;
        const space = shortComposer ? maxStageSpace : Math.min(maxStageSpace, Math.max(132, Math.floor(h - bottom - ceiling)));
        if (right === this.right && bottom === this.bottom && space === this.space) return;
        this.right = right;
        this.bottom = bottom;
        this.space = space;
        this.root.style.setProperty("--chat-right", `${right}px`);
        this.root.style.setProperty("--chat-bottom", `${bottom}px`);
        this.root.style.setProperty("--chat-space", `${space}px`);
    }

    public open(): boolean {
        if (this.root.hidden || this.isOpen) return false;
        this.openState = true;
        this.toggle.hidden = this.recent.hidden = true;
        this.toggle.setAttribute("aria-expanded", "true");
        this.panel.hidden = false;
        this.onOpenChange(true);
        this.field.focus({ preventScroll: true });
        this.log.scrollTop = this.log.scrollHeight;
        return true;
    }

    public close(): void {
        if (!this.isOpen) return;
        this.openState = this.composing = false;
        const active = document.activeElement;
        if (active instanceof HTMLElement && this.panel.contains(active)) active.blur();
        this.panel.hidden = true;
        this.toggle.hidden = false;
        this.toggle.setAttribute("aria-expanded", "false");
        this.recent.hidden = !this.recent.childElementCount;
        this.onOpenChange(false);
    }

    public reset(): void {
        this.setAvailable(false);
        this.clearPending();
        this.clearPreview();
        this.log.replaceChildren(this.empty);
        this.empty.hidden = false;
        this.field.value = "";
        this.showStatus("");
        this.nextSendAt = 0;
    }

    private showStatus(text: string): void {
        this.status.hidden = !text;
        this.status.textContent = text;
    }

    private submit(queue: (id: number, draft: string) => boolean): void {
        if (!this.isOpen || this.composing || this.pending) return;
        const draft = this.field.value;
        if (!cleanChatText(draft)) {
            this.field.value = "";
            this.close();
            return;
        }
        const now = performance.now();
        if (now < this.nextSendAt) return this.showStatus("Wait a moment before sending again.");
        this.lastID = this.lastID % 255 + 1;
        if (!queue(this.lastID, draft)) return this.showStatus("Message not sent.");
        this.nextSendAt = now + CHAT_INTERVAL_MS;
        this.showStatus("");
        this.send.disabled = true;
        this.pending = { id: this.lastID, draft, timer: window.setTimeout(() => {
            this.clearPending();
            this.showStatus("No reply. Your draft was kept.");
        }, ACK_TIMEOUT_MS) };
    }

    private clearPending(): void {
        if (!this.pending) return;
        window.clearTimeout(this.pending.timer);
        this.pending = undefined;
        this.send.disabled = false;
    }

    private clearPreview(): void {
        window.clearTimeout(this.previewTimer);
        this.previewTimer = undefined;
        this.recent.replaceChildren();
        this.recent.hidden = true;
    }

    public receive(event: ChatEvent): void {
        if (event.kind === ChatKind.Ready) return;
        if (event.kind === ChatKind.Message) this.append(event);
        const pending = this.pending;
        if (!pending || pending.id !== event.id) return;
        this.clearPending();
        if (event.kind === ChatKind.Message) {
            if (!this.composing && this.field.value === pending.draft) {
                this.field.value = "";
                this.close();
            }
        } else {
            this.showStatus(event.kind === ChatKind.SlowDown ? "Wait a moment before sending again."
                : event.kind === ChatKind.NotInGame ? "Enter the game to chat." : "Message not sent.");
        }
    }

    private append(event: Extract<ChatEvent, { kind: ChatKind.Message }>): void {
        const follow = this.isOpen && this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight <= 2;
        const line = document.createElement("div");
        line.className = "room-chat-line";
        if (event.id) line.dataset.self = "";
        const name = document.createElement("bdi");
        name.className = "room-chat-name";
        name.textContent = event.name;
        const text = document.createElement("bdi");
        text.textContent = event.text;
        line.append(name, ": ", text);

        this.empty.hidden = true;
        this.log.append(line);
        if (this.log.childElementCount > HISTORY_LIMIT + 1) this.empty.nextElementSibling!.remove();
        if (follow) this.log.scrollTop = this.log.scrollHeight;

        this.recent.append(line.cloneNode(true));
        if (this.recent.childElementCount > PREVIEW_LIMIT) this.recent.firstElementChild!.remove();
        this.recent.hidden = this.isOpen;
        window.clearTimeout(this.previewTimer);
        this.previewTimer = window.setTimeout(() => this.clearPreview(), PREVIEW_MS);
    }
}
