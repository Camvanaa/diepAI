// Public probe only lists self-pilots. Local integration also drives a real challenger against the room bot.
import assert from 'node:assert/strict';
const [url,mode='probe']=process.argv.slice(2);assert(mode==='probe'||(mode==='play' && new URL(url).hostname==='127.0.0.1'));
const delay=ms=>new Promise(r=>setTimeout(r,ms));const nt=s=>Buffer.from(s+'\0');
async function open(){
    const ws=new WebSocket(url);ws.binaryType='arraybuffer';const lines=[];let accepted=false,closed=false;
    const send=(h,...parts)=>ws.send(Buffer.concat([Buffer.from([h]),...parts]));
    ws.onopen=()=>send(0,nt('6f59094d60f98fafc14371671d3ff31ef4d75d9e'),nt(''));ws.onclose=()=>{closed=true;};
    ws.onmessage=e=>{const b=Buffer.from(e.data);if(b[0]===7)accepted=true;if(b[0]===3)lines.push(b.toString('utf8',1,b.indexOf(0,1)));};
    const wait=async(fn,what)=>{const end=Date.now()+7000;while(!fn()){if(closed||Date.now()>end)throw Error('Missing '+what+(mode==='play'?' ('+lines.slice(-4).join(', ')+')':''));await delay(25);}};
    await wait(()=>accepted,'handshake');
    return {ws,send,match:re=>wait(()=>lines.some(l=>re.test(l)),re),cmd:(id,...args)=>{lines.length=0;send(6,nt(id),Buffer.from([args.length]),...args.map(nt));}};
}
const a=await open(); let b;
const set=(c,tank,build,id)=>c.cmd('bot_me',tank,build,'model',id);
try{
    a.cmd('bot_me','models');await a.match(/可用驾驶模型：.*105M.*自己：手动/);console.log('PASS: public bot_me models');
    if(mode==='play'){
        a.send(2,nt('pilot-check'));await a.match(/你在.*和 AI 单挑/);
        b=await open();b.send(2,nt('pilot-observer'));await b.match(/你在观战/);
        set(b,'overlord','02377707','690');await b.match(/请先在 1v1 房间上场/);
        a.cmd('bot_me','overlord','02377707');await a.match(/You are now a lv45 Overlord/);
        a.send(1,Buffer.from([2,0,0]));await delay(450);
        set(a,'overlord','02377707','105');await a.match(/已接管你的 Overlord：105M/);
        // Deliberately send only neutral human inputs while the real model moves and aims.
        for(let i=0;i<24;i++){a.send(1,Buffer.from([0,0,0]));await delay(45);}
        set(a,'overlord','02377707','missing');await a.match(/找不到驾驶模型/);
        a.cmd('bot_me','models');await a.match(/自己：105M/);
        a.cmd('bot_model');await a.match(/AI model now: 690M \(default\)/);
        set(a,'fighter','00057777','690');await a.match(/仅支持 Overlord/);
        set(a,'fighter','00057777','latest');await a.match(/已接管你的 Fighter：Fleet /); await delay(350);
        set(a,'overlord','02377707','690');await a.match(/已接管你的 Overlord：690M/);await delay(350);
        a.cmd('bot_me','manual');await a.match(/已切回手动驾驶/);
        a.send(1,Buffer.from([16,0,0]));await delay(450);
        a.cmd('bot_me','models');await a.match(/自己：手动/);
        console.log('PASS: own 105M -> latest (Fighter) -> 690M -> manual; spectator denied, invalid requests preserve pilot, opponent stays 690M');
    }
}finally{b?.ws.close();a.ws.close();}
