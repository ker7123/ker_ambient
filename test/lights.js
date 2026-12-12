'use strict';
// Light manager with a slow link (300 ms per command, like the car): priority and newest-value-wins.
const assert = require('assert').strict;
const { Lights, GROUP0 } = require('../native/ker-ambient/lights');
const sent = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lights = new Lights({
    write: async (id, rgb, sec, on) => { sent.push({ id: id, rgb: rgb.join(','), on: on, at: Date.now() }); await sleep(300); return { ok: true, ms: 300 }; },
    ready: () => true, baseRefreshOk: () => true, log: () => {}
}, { offFirst: false });
(async () => {
    for (let id = 1; id <= 18; id++) lights.setBase(id, [10, 20, 30]);
    await sleep(700);                                          // ~2-3 base writes out
    lights.want('turn', 14, [254, 90, 0], 2);
    lights.want('lca', 3, [224, 128, 3], 2);
    await sleep(1000);
    const after = sent.slice(-4).map((x) => x.id);
    assert(after.indexOf(3) >= 0 && after.indexOf(14) >= 0, 'special lights jump the queue: ' + after);
    assert(after.indexOf(3) < after.indexOf(14), 'LCA before turn');
    for (let id = 1; id <= 18; id++) lights.setBase(id, [40, 50, 60]);   // user moved on: old colour must not be sent any more
    await lights.settle(Array.from({ length: 18 }, (v, i) => i + 1).filter((id) => id !== 3 && id !== 14), 15000);
    const n = sent.length;
    assert.equal(sent.filter((x) => x.rgb === '10,20,30').length < 18, true, 'old colour stopped');
    lights.clear('turn'); lights.clear('lca');
    await lights.settle([3, 14], 3000);
    assert.equal(sent[sent.length - 1].rgb, '40,50,60');
    // ID 0 group write when enabled: one command for 16 lights
    lights.opt.group = true;
    const before = sent.length;
    for (let id = 1; id <= 18; id++) lights.setBase(id, [70, 80, 90]);
    await lights.settle(Array.from({ length: 18 }, (v, i) => i + 1), 5000);
    const g = sent.slice(before);
    assert.equal(g[0].id, 0); assert.equal(g.length, 3, 'ID 0 + two rear footwells: ' + g.map((x) => x.id));
    // 0.7.3: colour change while on goes off first; an explicit off want switches the light off; door beats turn
    lights.opt.group = false; lights.opt.offFirst = true;
    let b = sent.length;
    lights.want('turn', 14, [254, 90, 0], 2);
    await lights.settle([14], 3000);
    assert.deepEqual(sent.slice(b).map((x) => x.on), [false, true], 'off first, then the new colour');
    b = sent.length;
    lights.want('turn', 14, null);
    await lights.settle([14], 3000);
    assert.deepEqual(sent.slice(b).map((x) => x.on), [false], 'dark half = one off command');
    lights.want('door', 14, [254, 0, 0], 6);
    assert.equal(lights.desired(14).owner, 'door', 'door above turn');
    lights.want('pdc', 3, [254, 0, 0], 3); lights.want('turn', 3, [254, 90, 0], 2);
    assert.equal(lights.desired(3).owner, 'turn', 'turn above PDC');
    console.log('PASS: lights manager (priority, newest wins, ' + (n) + ' writes, ID 0 group = ' + g.length + ' commands for ' + (GROUP0.length + 2) + ' lights)');
})().catch((e) => { console.error(e); process.exitCode = 1; });
