// Optional Native extension on the game WebSocket. The legacy Init ends after
// party and debugId; older servers ignore this trailer and never send Ready.
export const CHAT_CAPABILITY = "diepai.chat.v1";
export const CHAT_HEADER = 0xf0;
export const CHAT_TEXT_LIMIT = 160;
export const CHAT_INTERVAL_MS = 1000;
const NAME_LIMIT = 16;

export const enum ChatKind {
    Ready = 0,
    Message = 1,
    SlowDown = 2,
    NotInGame = 3,
    Invalid = 4,
}

export type ChatEvent =
    | { kind: ChatKind.Ready }
    | { kind: ChatKind.Message; id: number; name: string; text: string }
    | { kind: ChatKind.SlowDown | ChatKind.NotInGame | ChatKind.Invalid; id: number };

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const initTrailer = encoder.encode(`\0\0${CHAT_CAPABILITY}\0`);

export function advertisesChat(bytes: Uint8Array): boolean {
    if (bytes[0] !== 0) return false;
    const buildEnd = bytes.indexOf(0, 1);
    if (buildEnd < 0) return false;
    const passwordEnd = bytes.indexOf(0, buildEnd + 1);
    return passwordEnd >= 0 && bytes.length === passwordEnd + 1 + initTrailer.length &&
        initTrailer.every((byte, i) => bytes[passwordEnd + 1 + i] === byte);
}

export function cleanChatText(text: string): string {
    // Keep the line single and strip directional overrides, but keep emoji joiners.
    return text.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, " ").trim();
}

function readString(bytes: Uint8Array, start: number, end: number, limit: number): string | undefined {
    // At most 3 UTF-8 bytes per UTF-16 unit. Reject embedded NULs and malformed UTF-8.
    if (end <= start || end - start > limit * 3 || bytes.indexOf(0, start) !== end) return;
    try {
        const text = decoder.decode(bytes.subarray(start, end));
        if (text.length <= limit) return cleanChatText(text) || undefined;
    } catch { /* drop invalid UTF-8 */ }
}

// Client -> server: [header, request ID, text\0]. Zero is reserved for peer messages.
export function readChatText(bytes: Uint8Array): string | undefined {
    return readString(bytes, 2, bytes.length - 1, CHAT_TEXT_LIMIT);
}

// Server -> client: [header, kind], optionally followed by request ID and name\0text\0.
export function writeChatMessage(id: number, name: string, text: string): Uint8Array {
    const payload = encoder.encode(`${cleanChatText(name).slice(0, NAME_LIMIT) || "Player"}\0${text}\0`);
    const bytes = new Uint8Array(payload.length + 3);
    bytes.set([CHAT_HEADER, ChatKind.Message, id]);
    bytes.set(payload, 3);
    return bytes;
}

export function readChatEvent(bytes: Uint8Array): ChatEvent | undefined {
    const kind = bytes[1];
    if (kind === ChatKind.Ready && bytes.length === 2) return { kind };
    const id = bytes[2];
    if (kind === ChatKind.Message && bytes.length <= 5 + 3 * (NAME_LIMIT + CHAT_TEXT_LIMIT)) {
        const nameEnd = bytes.indexOf(0, 3);
        const name = readString(bytes, 3, nameEnd, NAME_LIMIT);
        const text = readString(bytes, nameEnd + 1, bytes.length - 1, CHAT_TEXT_LIMIT);
        if (name && text) return { kind, id, name, text };
    } else if (bytes.length === 3 && id && (kind === ChatKind.SlowDown || kind === ChatKind.NotInGame || kind === ChatKind.Invalid)) {
        return { kind, id };
    }
}
