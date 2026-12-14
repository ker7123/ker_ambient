// 0.7.8: going back to the user's colour after a warning: off, a short gap, the colour, then the same colour once more
'use strict';
const assert = require('assert');
const { Lights } = require('../native/ker-ambient/lights.js');
const sent = [];
const t0 = Date.now();
const L = new Lights({
    write: async (id, rgb, sec, on, level) => { sent.push({ id, on, rgb: rgb.join(','), level, at: Date.now() - t0 }); await new Promise((r) => setTimeout(r, 20)); return { ok: true, ms: 20 }; },
    ready: () => true, baseRefreshOk: () => true, log: () => {}
}, { offFirst: true });
(async () => {
    L.setBase(3, [0, 0, 254], 100);
    await new Promise((r) => setTimeout(r, 100));
    L.want('turn', 3, [254, 90, 0], 2, 100);
    await new Promise((r) => setTimeout(r, 500));
    const mark = sent.length;
    L.clear('turn', 3);
    await new Promise((r) => setTimeout(r, 1500));
    const after = sent.slice(mark);
    assert.deepEqual(after.map((x) => (x.on ? 'on ' + x.rgb : 'off')), ['off', 'on 0,0,254', 'on 0,0,254'], JSON.stringify(after));
    assert(after[1].at - after[0].at >= 240, 'gap after the off');
    assert(after[2].at - after[1].at >= 650, 'colour sent again about 0.7 s later');
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal(sent.length, mark + 3, 'only once more');
    console.log('PASS: back to the user colour: off, gap, colour, colour again');
})().catch((e) => { console.error(e); process.exitCode = 1; });
