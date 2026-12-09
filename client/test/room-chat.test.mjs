import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const { outputFiles: [bundle] } = await build({
    stdin: {
        resolveDir: fileURLToPath(new URL('../../', import.meta.url)),
        contents: `export * from './shared/roomChat'; export * from './bot/src/room-chat';`,
    },
    bundle: true, write: false, platform: 'node', format: 'esm',
});
const { CHAT_HEADER: header, CHAT_CAPABILITY, CHAT_TEXT_LIMIT: limit, ChatKind: kind, advertisesChat,
    readChatText, readChatEvent, writeChatMessage, installRoomChat } =
    await import(`data:text/javascript;base64,${Buffer.from(bundle.contents).toString('base64')}`);

const bytes = (prefix, text) => new Uint8Array([...prefix, ...new TextEncoder().encode(text)]);
const init = native => bytes([0], `build\0password\0\0\0${native ? `${CHAT_CAPABILITY}\0` : ''}`);
const chat = (id, text) => bytes([header, id], `${text}\0`);

test('room chat capability and bounded UTF-8 messages', () => {
    assert.equal(advertisesChat(init(true)), true);
    assert.equal(advertisesChat(init(false)), false);
    assert.equal(advertisesChat(init(true).subarray(0, -1)), false);
    assert.equal(readChatText(chat(1, '  你好\n👋 <demo>  ')), '你好 👋 <demo>');
    assert.equal(readChatText(chat(1, '界'.repeat(limit)))?.length, limit);
    assert.equal(readChatText(chat(1, '👋'.repeat(limit / 2)))?.length, limit);
    for (const frame of [chat(1, ' '), chat(1, 'a'.repeat(limit + 1)), chat(1, 'a\0b'),
        chat(1, 'hello').subarray(0, -1), new Uint8Array([header, 1, 0xe2, 0])]) {
        assert.equal(readChatText(frame), undefined);
    }
    const packet = writeChatMessage(7, '驾驶员', '你好 👋');
    assert.deepEqual(readChatEvent(packet), { kind: kind.Message, id: 7, name: '驾驶员', text: '你好 👋' });
    assert.equal(readChatEvent(packet.subarray(0, -1)), undefined);
    assert.equal(readChatEvent(writeChatMessage(0, ' \u202e ', 'hi')).name, 'Player');
});

test('the server fans out only to opted-in active peers and limits sends', t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    class Client {
        ws = {};
        inputs = {};
        sent = [];
        upstream = [];
        constructor(game) { this.game = game; game.clients.add(this); }
        acceptClient() { this.camera = { cameraData: { values: { player: null } } }; }
        onMessage(buffer) { this.upstream.push(new Uint8Array(buffer)[0]); }
        send(packet) { this.sent.push(readChatEvent(packet)); }
        spawn(name, isPhysical = true) {
            this.camera.cameraData.values.player = { hash: 1, isPhysical, nameData: { values: { name } } };
        }
    }
    installRoomChat(Client, { isTank: tank => !!tank });
    const room = { clients: new Set() }, elsewhere = { clients: new Set() };
    const join = (name, { native = true, spectator = false, game = room } = {}) => {
        const client = new Client(game);
        client.onMessage(init(native).buffer, true);
        client.acceptClient();
        assert.deepEqual(client.sent.splice(0), native ? [{ kind: kind.Ready }] : []);
        if (name) client.spawn(name, !spectator);
        return client;
    };
    const alice = join('Alice'), bob = join('Bob'), legacy = join('Old', { native: false });
    const observer = join('Private', { spectator: true }), lobby = join(), other = join('Other', { game: elsewhere });
    lobby.onMessage(chat(1, 'not spawned').buffer, true);
    assert.deepEqual(lobby.sent.splice(0), [{ kind: kind.NotInGame, id: 1 }]);
    alice.onMessage(chat(2, '你好').buffer, true);
    assert.deepEqual(alice.sent.splice(0), [{ kind: kind.Message, id: 2, name: 'Alice', text: '你好' }]);
    const peerMessage = { kind: kind.Message, id: 0, name: 'Alice', text: '你好' };
    assert.deepEqual(bob.sent.splice(0), [peerMessage]);
    assert.deepEqual(observer.sent.splice(0), [peerMessage]);
    for (const client of [legacy, lobby, other]) assert.deepEqual(client.sent, []);
    alice.onMessage(chat(3, 'too soon').buffer, true);
    alice.onMessage(chat(4, 'still too soon').buffer, true);
    assert.deepEqual(alice.sent.splice(0), [{ kind: kind.SlowDown, id: 3 }]);
    assert.deepEqual(bob.sent, []);
    now = 1000;
    observer.onMessage(chat(1, 'watching').buffer, true);
    assert.deepEqual(alice.sent.splice(0), [{ kind: kind.Message, id: 0, name: 'Spectator', text: 'watching' }]);
    alice.onMessage(new Uint8Array([5]).buffer, true);
    assert.deepEqual(alice.upstream, [0, 5]);
    assert.deepEqual(legacy.upstream, [0]);

    now = 2000;
    for (const sender of Array.from({ length: 8 }, () => join('Driver'))) {
        sender.onMessage(chat(1, 'room burst').buffer, true);
        assert.equal(sender.sent.at(-1)?.kind, kind.Message);
    }
    alice.onMessage(chat(5, 'room at its limit').buffer, true);
    assert.deepEqual(alice.sent.at(-1), { kind: kind.SlowDown, id: 5 });
    other.onMessage(chat(1, 'independent limit').buffer, true);
    assert.equal(other.sent.at(-1)?.kind, kind.Message);
});
