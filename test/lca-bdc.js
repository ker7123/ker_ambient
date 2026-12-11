'use strict';
const assert = require('assert');
const { BdcLcaReader, decodeMirror } = require('../native/ker-ambient/lca-bdc');
async function runTests(assert) {
    let t=1000, enabled=true, readable=true, reply={uds:[0x62,0xD3,0x47,1,4],ms:30}, publishes=[],clears=0,readCount=0, deferred=null;
    const reader=new BdcLcaReader({now:()=>t,wanted:()=>enabled,canRead:()=>readable,read:async guard=>{assert(guard(),'guard');readCount++;return deferred?await deferred:reply;},publish:s=>publishes.push(s),clear:()=>clears++,log:()=>{}});
    assert(JSON.stringify(decodeMirror([0x62,0xD3,0x47,1,4]))==='{"left":1,"right":2}','decode');
    assert(JSON.stringify(decodeMirror([0x62,0xD3,0x47,0x0D,0xFF]))==='{"left":0,"right":0}','invalid lamps');
    assert(decodeMirror([0x62,0xD3,0x47,1])===null,'short');
    await reader.tick(); assert(publishes.length===1&&reader.status().good===1,'first read');
    t+=299; await reader.tick(); assert(readCount===1,'rate limit');
    t++; reply={uds:[0x7F,0x22,0x31],ms:30}; await reader.tick(); assert(clears===1&&reader.status().error.includes('refused'),'refusal clears');
    t+=1000; await reader.tick(); assert(readCount===2,'backoff');
    enabled=false; await reader.tick(); enabled=true; readable=false; await reader.tick(); assert(readCount===2,'blocked');
    readable=true; reply={uds:[0x62,0xD3,0x47,1,0],ms:30}; await reader.tick(); assert(publishes.length===2,'reenable');
    t+=300; let resolve; deferred=new Promise(r=>resolve=r); const pending=reader.tick(); await Promise.resolve(); enabled=false; await reader.tick(); resolve(reply); await pending; assert(publishes.length===2,'discard cancelled response');
    deferred=null; enabled=true; await reader.tick(); t+=3001; readable=false; await reader.tick(); assert(reader.status().ageMs===null,'stale cleared');
}
runTests((ok,label)=>assert(ok,label)).then(()=>console.log('PASS: BDC LCA reader')).catch(e=>{ console.error(e); process.exitCode=1; });
