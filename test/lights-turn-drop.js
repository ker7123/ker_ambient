'use strict';
// 0.8.2: a car that takes every light back the moment its turn signal starts (car check 2026-12-16).
const assert = require('assert').strict;
const { Lights, IDS } = require('../native/ker-ambient/lights');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function drive(name, base) {
    const car = new Map(); let writes0 = 0;
    const shows = (id) => { const c = car.get(id); return c && Date.now() < c.till ? c.rgb.join() : 'car'; };
    const put = (id, rgb, sec) => car.set(id, { rgb: rgb.slice(), till: Date.now() + sec * 1000 });
    const L = new Lights({
        write: async (id, rgb, sec, on) => {
            await sleep(200);
            if (id === 0) { writes0++; IDS.forEach((i) => put(i, rgb, sec)); }
            else if (!on) car.delete(id);
            else if (shows(id) === 'car') put(id, rgb, sec); else car.get(id).till = Date.now() + sec * 1000;
            return { ok: true, ms: 200 };
        }, ready: () => true, baseRefreshOk: () => true, log: () => {}
    }, { offFirst: true, logTurn: false });
    IDS.forEach((id) => L.setBase(id, base(id), 100));
    await L.settle(IDS, 15000); await sleep(5000);
    const good = (id) => shows(id) === base(id).join();
    assert(IDS.every(good), name + ': base');
    car.clear(); const t0 = Date.now();
    L.renewAll('test'); let on = true;
    const blink = () => { L.want('turn', 14, [254, 90, 0], 5, on ? 100 : 0); on = !on; };
    blink(); const timer = setInterval(blink, 320);
    let back = 0, amber = 0;
    while (Date.now() - t0 < 3000) { if (!amber && shows(14) === '254,90,0') amber = Date.now() - t0; if (!back && IDS.every((id) => id === 14 || good(id))) back = Date.now() - t0; await sleep(20); }
    clearInterval(timer); L.clear('turn'); await sleep(2000); L.renewAll('end'); await sleep(8000);
    console.log(name + ': other lights back after ' + (back || '>3000') + ' ms, amber after ' + amber + ' ms, ID 0 sent ' + writes0 + ' x');
    assert(IDS.every(good), name + ': all in the user colour at the end');
    assert(amber && amber < 1000, name + ': amber'); return back;
}
(async () => {
    const one = await drive('one colour', () => [0, 254, 0]);
    assert(one && one < 400, 'fast with one colour');
    await drive('two colours', (id) => (id > 12 ? [0, 0, 254] : [0, 254, 0]));
    console.log('PASS: lights back when the turn signal starts'); process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
