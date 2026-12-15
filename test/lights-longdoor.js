'use strict';
// 0.8.1: a fade that always has something to send must not starve the user's colours until their 254 s hold ends.
const assert = require('assert').strict;
const { Lights } = require('../native/ker-ambient/lights');
let now = 1000000; const last = new Map(); let worst = 0;
const L = new Lights({ now: () => now, ready: () => true, baseRefreshOk: () => true, log: () => {},
    write: async (id) => { now += 200; last.set(id, now); return { ok: true, ms: 200 }; } }, { offFirst: false, logTurn: false });
(async () => {
    for (let id = 1; id <= 18; id++) L.setBase(id, [0, 0, 254], 100);
    await L.drain(); await new Promise((r) => setTimeout(r, 50));
    const end = now + 600000;
    for (let i = 0; now < end; i++) {
        L.want('door', 14, [254, 0, 0], 5, i % 101);
        await new Promise((r) => setImmediate(r)); await L.drain();
        for (let id = 1; id <= 18; id++) if (id !== 14) worst = Math.max(worst, now - last.get(id));
    }
    assert(last.size === 18 && worst < 250000, 'oldest colour ' + worst + ' ms');
    console.log('PASS: 10 min with a door open, no user colour older than ' + Math.round(worst / 1000) + ' s (hold 254 s)');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
