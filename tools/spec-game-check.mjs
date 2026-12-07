// Anonymous game client: production probe only asks which model the spec room uses.
// Local round-trip: two real clients, spectating, a mid-life publication, handoff and a fresh AI.
import assert from 'node:assert/strict';
import fs from 'node:fs';
const [url, mode='probe', slot, newModel] = process.argv.slice(2);
const regular = /^\/duel[1-3]$/.test(new URL(url).pathname);
assert(regular || new URL(url).pathname==='/spec');
assert(mode==='probe' || (mode==='play' && new URL(url).hostname==='127.0.0.1' && slot && newModel));
const nt = s => Buffer.from(s+'\0');
const sleep = ms => new Promise(r=>setTimeout(r,ms));
async function client() {
    const ws=new WebSocket(url); ws.binaryType='arraybuffer'; const lines=[];
    let accepted=false, closed=false;
    const send=(h,...fields)=>ws.send(Buffer.concat([Buffer.from([h]),...fields]));
    ws.onopen=()=>send(0,nt('6f59094d60f98fafc14371671d3ff31ef4d75d9e'),nt(''));
    ws.onclose=()=>{closed=true;}; ws.onmessage=e=>{const b=Buffer.from(e.data); if(b[0]===7)accepted=true;
        if(b[0]===3)lines.push(b.toString('utf8',1,b.indexOf(0,1)));};
    const wait=async (fn,what)=>{const stop=Date.now()+6500;while(!fn()){if(closed || Date.now()>stop)throw Error('Missing '+what);await sleep(30);}return fn();};
    const match=re=>wait(()=>lines.find(s=>re.test(s)),String(re));
    await wait(()=>accepted,'game handshake');
    return {ws,lines,match,spawn:(name)=>send(2,nt(name)),move:()=>send(1,Buffer.from([2,0,0])),
        cmd:(id,...args)=>{lines.length=0;send(6,nt(id),Buffer.from([args.length]),...args.map(nt));}};
}
const a=await client();let b;
try {
    if (regular) {
        a.cmd('bot_model'); await a.match(/(?:^|, )latest(?:,|$)/);
        console.log('PASS: bot_model lists latest in an ordinary 1v1 room');
        if (mode==='play') {
            a.spawn('latest-A'); await a.match(/你在.*和 AI 单挑/); a.move(); await sleep(400);
            a.cmd('bot_model','LATEST'); await a.match(/^AI model: Fleet 105\.013M \(latest\)$/);
            fs.copyFileSync(newModel,slot+'.test-next'); fs.renameSync(slot+'.test-next',slot);
            a.cmd('bot_me','overlord','02377707','model','latest'); const pilot=await a.match(/已接管你的 Overlord：Fleet [0-9.]+M/);
            assert(!pilot.includes('Fleet 105.013M'));
            a.cmd('bot_model'); await a.match(/^AI model now: Fleet 105\.013M \(latest\)/);
            b=await client(); b.spawn('latest-B');await b.match(/你在观战/); b.cmd('bot_model','default');await b.match(/只有正在单挑的玩家/);
            b.lines.length=0;a.cmd('bot_watch');await b.match(/你在.*和 AI 单挑/);b.move();await sleep(450);
            b.cmd('bot_model'); const active=await b.match(/^AI model now: Fleet [0-9.]+M \(latest\)/);
            assert(pilot.includes(active.match(/Fleet [0-9.]+M/)[0]));
            b.cmd('bot_model','105');await b.match(/^AI model: 105M \(105M samples\)$/);
            a.cmd('bot_play');await a.match(/已排队/);a.lines.length=0;b.cmd('bot_watch');await a.match(/你在.*和 AI 单挑/);a.move();await sleep(450);
            a.cmd('bot_model');await a.match(/^AI model now: 105M\./);a.cmd('bot_model','default');await a.match(/^AI model: 690M \(default\)$/);
            console.log('PASS: live select -> pinned despite publisher/pilot refresh -> next life advances -> named model cancels follow across respawn -> default');
        }
    } else {
    a.cmd('bot_model'); const line=await a.match(/^Spec 1v1：Fleet [0-9.]+M/);console.log('PASS: '+line);
    if(mode==='play'){
        const spawn=/^Spec AI: .+ · Lv45 · (?:\d{8}|\d+(?:\/\d+){7}) · Fleet [0-9.]+M$/;
        a.spawn('spec-check-A');await a.match(/你在Spec 1v1和 AI 单挑/);
        await sleep(400);assert(!a.lines.some(s=>spawn.test(s)),'spawned before input');
        a.cmd('bot_model','105');await a.match(/^Spec 1v1：Fleet 105\.013M/);
        a.move();const first=await a.match(spawn);assert(first.endsWith('Fleet 105.013M'));console.log('PASS: '+first);
        fs.copyFileSync(newModel,slot+'.test-next');fs.renameSync(slot+'.test-next',slot);
        a.cmd('bot_model');await a.match(/^Spec 1v1：Fleet 105\.013M/);
        b=await client();b.spawn('spec-check-B');await b.match(/你在观战/);
        b.lines.length=0;a.cmd('bot_watch');await b.match(/你在Spec 1v1和 AI 单挑/);
        b.move();const second=await b.match(spawn);assert(!second.endsWith('Fleet 105.013M')); console.log('PASS: '+second);
        await sleep(450);
    }
    }
} finally {a.ws.close();b?.ws.close();}
