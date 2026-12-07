// Loopback-only test harness, never part of the release. It invokes the real pack's hit callback
// on demand so the rendering regression does not depend on RNG, bot movement or spawn positions.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [bundle, policy, port = '18199'] = process.argv.slice(2);
assert(bundle && policy, 'usage: node client/test/serve-poison.mjs LIVE_TANK_SERVER POLICY [PORT]');
const root = fileURLToPath(new URL('../..', import.meta.url));
const base = readFileSync(bundle, 'utf8');
assert(base.includes('var liveTankMechanics ='), 'Build the live-tank server first');
const dir = mkdtempSync('/tmp/opencode/diep-poison-fixture-');
const script = `${dir}/server.cjs`;
writeFileSync(script, `${base}
command('fixture_poison', '[apply|stack|chip|direct|lethal]', 'Loopback poison fixture', false, (client, phase) => {
    const tank = client.camera?.cameraData.values.player;
    if (!TankBody.isTank(tank) || tank.game.gamemode !== 'sandbox' || tank.nameData.values.name !== 'PoisonFixture') return;
    const shell = tank.barrels[0];
    const venom = getTankById(71, 'sandbox').barrels.find(barrel => barrel.bullet.type === 'poison');
    const round = new liveTankMechanics.StatusRound({ ...shell,
        definition: { ...shell.definition, bullet: { ...venom.bullet, poisonDamage: phase === 'lethal' ? .6 : .12,
            poisonDuration: phase === 'stack' ? 80 : 45 } }
    }, tank, tank.definition, 0);
    tank.styleData.flags &= ~4; // begin after spawn protection, no spawn flash in the sample
    tank.damageReduction = 1;
    tank.regenPerTick = 0;
    if (phase === 'direct' || phase === 'chip') tank.receiveDamage(round, phase === 'chip' ? 7 : 1);
    else round.tankPackHit(tank);
    round.destroy(false);
});\n`, { flag: 'wx' });

const child = spawn(process.execPath, [script], {
    cwd: resolve(root, 'diepcustom'),
    env: { HOST: '127.0.0.1', PORT: port, NODE_PATH: resolve(root, 'node_modules'),
        BOT_DUEL_ROOMS: '0', BOT_RECORD: '', BOT_POLICY: resolve(policy) },
    stdio: 'inherit',
});
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => child.kill(sig));
child.on('exit', (code) => { unlinkSync(script); rmdirSync(dir); process.exitCode = code ?? 0; });
