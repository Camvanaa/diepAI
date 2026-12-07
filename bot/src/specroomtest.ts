// Exercise production spawns/inputs on actual tank bodies. Force each of the 31 equiprobable draw intervals.
import assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";
import GameServer from "../../diepcustom/src/Game";
import { InputFlags } from "../../diepcustom/src/Const/Enums";
import { patchHashGrid, routeConsoleToStderr } from "../../env/src/engine";
import { FLEET } from "../../env/src/fleet";
import { OBS_DIM } from "../../env/src/obs";
import { pointerTarget } from "../../env/src/action";
import { BotManager, PolicyStore, spawnTank } from "./bot";
import { duelArenaClass } from "./rooms";
routeConsoleToStderr(); patchHashGrid();
const [src, older, classic, work] = process.argv.slice(2);
const file = path.join(work, 'spec.dpol');
fs.copyFileSync(older, file);
assert.throws(() => new PolicyStore(classic, true));
assert.throws(() => new PolicyStore(src));
const store = new PolicyStore(file, true), old = store.policy;
const game = new GameServer(duelArenaClass('spec'), 'Spec 1v1');
clearInterval((game as any)._tickInterval);
const m = new BotManager(game, store, 1, 0), b = m.spawnBot()!;
const foe = spawnTank(game,FLEET[0].id,FLEET[0].build,'opponent');
b.beforeTick(game, m.policy, 0); assert(b.tank);
fs.copyFileSync(src, file); fs.utimesSync(file, new Date(), new Date(Date.now()+2000));
(m as any).beforeTick(); assert.equal(m.policy,old,'live round changed weights');
b.vanish(game,'test');
const orig = Math.random;
let seen = 0;
for (let i = 0; i < FLEET.length; ++i) {
    const e = FLEET[i]; Math.random = () => { Math.random = orig; return (i + 0.5) / FLEET.length; };
    b.beforeTick(game, m.policy, 0);
    assert.notEqual(store.policy,old); assert(store.policy.header.samples > old.header.samples);
    const t = b.tank!;
    assert.equal(t.currentTank,e.id); assert.equal(t.cameraEntity.cameraData.values.level,45);
    assert.deepEqual(Array.from(t.cameraEntity.cameraData.values.statLevels.values),e.build);
    const obs = (b as any).obs as Float32Array;
    const oneHot = Array.from(obs.slice(OBS_DIM,OBS_DIM+32));
    assert.equal(oneHot[i],1); assert.equal(oneHot.reduce((a,v) => a+v,0),1);
    const act = m.policy.act;
    try {
        // Force the real four-way action head's both-button case, including Predator+drone steering.
        foe.positionData.values.x=t.positionData.values.x+120;foe.positionData.values.y=t.positionData.values.y+60;
        m.policy.act = () => ({move:0,btn:3,anchor:1,offset:5,value:0});
        (b as any).nextDecision=game.tick; b.beforeTick(game,m.policy,0);
        assert.equal(t.inputs.flags,InputFlags.leftclick|InputFlags.rightclick);
        assert.equal((b as any).view.enemy,foe);
        const expected = pointerTarget(t,(b as any).view,3,1,5,e.controlDrones);
        assert.deepEqual([t.inputs.mouse.x,t.inputs.mouse.y],expected);
    } finally { m.policy.act=act; }
    b.vanish(game,'test'); ++seen;
}
assert.equal(seen,31);
// A later invalid slot keeps the last-good model on the next life, not a classic fallback.
const good=store.policy;fs.copyFileSync(classic,file);fs.utimesSync(file,new Date(),new Date(Date.now()+5000));
b.beforeTick(game,m.policy,0);assert.equal(m.policy,good);assert(b.tank);
console.log(`PASS: ${seen}/31 real lv45 tanks, exact builds/class observations/four-button input; per-life policy change and invalid update fallback`);
