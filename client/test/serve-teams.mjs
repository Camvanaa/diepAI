// Optional loopback backend for the four-team minimap comparison and Native room chat.
// Run from the repository root: node client/test/serve-teams.mjs [18196] [--no-chat]
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { packServer } from '../../bot/game/pack-server.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const { outputFiles: [server] } = await build({
    stdin: { resolveDir: root, contents: `
        import './diepcustom/src/index';
        import Client from './diepcustom/src/Client';
        import TankBody from './diepcustom/src/Entity/Tank/TankBody';
        import GameServer from './diepcustom/src/Game';
        import Teams4Arena from './diepcustom/src/Gamemodes/Team4';
        import { installRoomChat } from './bot/src/room-chat';
        if (${!process.argv.includes('--no-chat')}) installRoomChat(Client, TankBody);
        new GameServer(Teams4Arena, '4 Teams');
    ` },
    bundle: true, write: false, platform: 'node', format: 'cjs', external: ['uWebSockets.js'],
    plugins: [{ name: 'loopback', setup(bundle) {
        bundle.onResolve({ filter: /^uWebSockets\.js$/ }, ({ importer }) => importer.replaceAll('\\', '/').includes('/diepcustom/')
            ? { path: `${root}bot/src/uws-shim.ts` } : undefined);
    } }],
});
process.env.HOST = '127.0.0.1';
process.env.TRUST_PROXY = '0';
process.env.PORT = process.argv.slice(2).find(arg => arg !== '--no-chat') || '18196';
process.chdir(`${root}diepcustom`);
// The CJS bundle resolves the existing upstream native binding, with no changes to its checkout.
const entry = new URL('../../diepcustom/index.js', import.meta.url);
new Function('require', '__dirname', 'module', 'exports', packServer(server.text, { bots: false }))(
    createRequire(entry), `${root}diepcustom`, { exports: {} }, {},
);
