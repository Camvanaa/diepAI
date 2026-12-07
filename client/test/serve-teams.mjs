// Optional loopback backend for the true four-team minimap comparison.
// Run from the repository root: node client/test/serve-teams.mjs [18196]
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const { outputFiles: [server] } = await build({
    stdin: { resolveDir: root, contents: `
        import './diepcustom/src/index';
        import GameServer from './diepcustom/src/Game';
        import Teams4Arena from './diepcustom/src/Gamemodes/Team4';
        new GameServer(Teams4Arena, '4 Teams');
    ` },
    bundle: true, write: false, platform: 'node', format: 'cjs', external: ['uWebSockets.js'],
    plugins: [{ name: 'loopback', setup(bundle) {
        bundle.onResolve({ filter: /^uWebSockets\.js$/ }, ({ importer }) => importer.includes('/diepcustom/')
            ? { path: `${root}bot/src/uws-shim.ts` } : undefined);
    } }],
});
process.env.HOST = '127.0.0.1';
process.env.TRUST_PROXY = '0';
process.env.PORT = process.argv[2] || '18196';
process.chdir(`${root}diepcustom`);
// The CJS bundle resolves the existing upstream native binding, with no changes to its checkout.
const entry = new URL('../../diepcustom/index.js', import.meta.url);
new Function('require', '__dirname', 'module', 'exports', server.text)(
    createRequire(entry), `${root}diepcustom`, { exports: {} }, {},
);
