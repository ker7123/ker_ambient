'use strict';
// 0.8.1: a car that drops every colour of ours and stops answering for 8 s while the right turn signal blinks and a
// blind spot light on the left just ended (car log 2026-12-15 14:09). The lights must all come back to the user's
// colour. `node test/lights-resync.js <other lights.js>` runs the same drive on another version, for comparison.
const assert = require('assert').strict;
const path = require('path');
const other = process.argv[2];
const { Lights } = require(other ? path.resolve(other) : '../native/ker-ambient/lights');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BLUE = [0, 0, 254], AMBER = [254, 90, 0], LCA = [224, 128, 3], HOLD = other ? 2 : 5;
const car = new Map();                      // what the car really shows: id -> { rgb, level, till }
let mutedTill = 0, silent = false;
const shows = (id) => { const c = car.get(id); return c && Date.now() < c.till ? c.rgb.join() : 'car'; };
const L = new Lights({
    write: async (id, rgb, sec, on, level) => {
        if (Date.now() < mutedTill) { await sleep(3000); silent = true; return { ok: false, text: 'no reply', ms: 3000 }; }
        await sleep(200);
        if (id === 0) ids.forEach((i) => car.set(i, { rgb: rgb.slice(), level: level, till: Date.now() + sec * 1000 }));
        else if (!on) car.delete(id);
        else if (shows(id) === 'car') car.set(id, { rgb: rgb.slice(), level: level, till: Date.now() + sec * 1000 });
        else { const c = car.get(id); c.level = level; c.till = Date.now() + sec * 1000; }        // lit: new colour ignored
        if (silent) { silent = false; if (L.renewAll) L.renewAll('test'); else if (L.resync) L.resync('test'); }                             // as ambient.js heardBdc
        return { ok: true, ms: 200 };
    },
    ready: () => true, baseRefreshOk: () => true, log: () => {}
}, { offFirst: true, logTurn: false });
setInterval(() => L.kick(), 1000);          // as ambient.js
const ids = Array.from({ length: 18 }, (v, i) => i + 1);
(async () => {
    ids.forEach((id) => L.setBase(id, BLUE, 100));
    await L.settle(ids, 10000);
    assert(ids.every((id) => shows(id) === '0,0,254'), 'user colour everywhere');
    L.want('lca', 14, LCA, HOLD, 100);
    await sleep(1500);
    let on = true;
    const blink = () => { L.want('turn', 3, AMBER, HOLD, on ? 100 : 0); on = !on; };
    blink(); const timer = setInterval(blink, 320);
    await sleep(1200);
    L.clear('lca', 14);
    // the other side must not fall back to the car's colour while the signal blinks (off + gap + on is allowed)
    let gap = 0;
    for (let t = 0; t < 6000; t += 50) { if (shows(14) === 'car') gap += 50; await sleep(50); }
    console.log('left door top in the car\'s colour after the blind spot warning: about ' + gap + ' ms; now ' + shows(14));
    if (!other) assert(gap <= 900 && shows(14) === '0,0,254', 'left top back to blue during the right signal');
    car.clear(); mutedTill = Date.now() + 8000;              // the engine stops at the light
    await sleep(8000);
    await sleep(3000); clearInterval(timer); L.clear('turn');   // signal off about 3 s after the BDC is back
    await sleep(8000);
    const bad = ids.filter((id) => shows(id) !== '0,0,254');
    console.log('8 s after the signal went off: ' + (bad.length ? 'still the car\'s colour: ' + bad.join(',') : 'all 18 in the user\'s colour'));
    if (!other) { assert.deepEqual(bad, [], 'all lights back'); }
    // a light the car takes back on its own, without a word: ours again within about 45 s
    car.delete(9);
    const t0 = Date.now();
    while (shows(9) === 'car' && Date.now() - t0 < 60000) await sleep(100);
    console.log('a light taken back silently: ' + (shows(9) === 'car' ? 'not back within 60 s' : 'back after ' + Math.round((Date.now() - t0) / 1000) + ' s'));
    if (!other) assert(shows(9) === '0,0,254', 'renewed');
    console.log((other ? 'DONE' : 'PASS') + ': resync after a silent BDC');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
