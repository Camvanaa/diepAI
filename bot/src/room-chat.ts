import type Client from "../../diepcustom/src/Client";
import type TankBody from "../../diepcustom/src/Entity/Tank/TankBody";
import type GameServer from "../../diepcustom/src/Game";
import { advertisesChat, CHAT_HEADER, CHAT_INTERVAL_MS, ChatKind, readChatText, writeChatMessage } from "../../shared/roomChat";

const READY = new Uint8Array([CHAT_HEADER, ChatKind.Ready]);
const ROOM_BURST = 8; // Aggregate limit even when several connections send at once.

/** Install alongside the existing game server. Legacy clients only get their usual packets. */
export function installRoomChat(clientClass: typeof Client, tankClass: typeof TankBody): void {
    const sessions = new WeakMap<Client, { supported: boolean; nextAt: number; nextSlowReply: number }>();
    const roomBudget = new WeakMap<GameServer, { at: number; tokens: number }>();
    const activeTank = (client: Client) => {
        const tank = client.camera?.cameraData.values.player;
        return client.ws && !client.terminated && !client.inputs.deleted && tankClass.isTank(tank) &&
            tank.hash !== 0 && !tank.deletionAnimation ? tank : null;
    };

    const { acceptClient, onMessage } = clientClass.prototype;
    clientClass.prototype.acceptClient = function () {
        acceptClient.call(this);
        if (sessions.get(this)?.supported && this.ws) this.send(READY);
    };

    clientClass.prototype.onMessage = function (buffer, binary) {
        if (binary) {
            const bytes = new Uint8Array(buffer);
            const header = bytes[0];
            if (header === 0 && bytes.length > 1 && !sessions.has(this)) {
                // The upstream input queue retains the first Init of the tick.
                sessions.set(this, { supported: advertisesChat(bytes), nextAt: 0, nextSlowReply: 0 });
            }
            if (header === CHAT_HEADER) {
                const session = sessions.get(this), id = bytes[1];
                if (!session?.supported || !this.ws || !this.camera || !id) return;
                const now = performance.now();
                const reply = (kind: ChatKind) => this.send(new Uint8Array([CHAT_HEADER, kind, id]));
                const slowDown = () => {
                    if (now < session.nextSlowReply) return;
                    session.nextSlowReply = now + CHAT_INTERVAL_MS;
                    reply(ChatKind.SlowDown);
                };
                if (now < session.nextAt) return slowDown();
                session.nextAt = now + CHAT_INTERVAL_MS;
                const tank = activeTank(this);
                if (!tank) return reply(ChatKind.NotInGame);
                const text = readChatText(bytes);
                if (!text) return reply(ChatKind.Invalid);

                let budget = roomBudget.get(this.game);
                if (!budget) roomBudget.set(this.game, budget = { at: now, tokens: ROOM_BURST });
                budget.tokens = Math.min(ROOM_BURST, budget.tokens + (now - budget.at) * ROOM_BURST / CHAT_INTERVAL_MS);
                budget.at = now;
                if (budget.tokens < 1) return slowDown();
                --budget.tokens;

                // Use the server's tank name, never a name in the chat packet. Invisible
                // spectators stay anonymous and players possessing AI don't speak as that AI.
                const name = !tank.isPhysical ? "Spectator" : this.inputs.isPossessing ? "Player" : tank.nameData.values.name;
                const message = writeChatMessage(0, name, text);
                const echo = message.slice();
                echo[2] = id;
                this.send(echo);
                for (const peer of this.game.clients) {
                    if (peer !== this && sessions.get(peer)?.supported && activeTank(peer)) peer.send(message);
                }
                return;
            }
        }
        return onMessage.call(this, buffer, binary);
    };
}
