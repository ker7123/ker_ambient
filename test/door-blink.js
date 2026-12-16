'use strict';
// 0.8.2: the open door's red blink with a BDC as slow as the car's (~200 ms a command): reaction, round time.
const assert = require('assert').strict;
const fs = require('fs'), net = require('net'), os = require('os'), path = require('path');
const { spawn } = require('child_process');
const state = fs.mkdtempSync(path.join(os.tmpdir(), 'ker-ambient-door-')), endpoint = path.join(state, 'ctl.sock');
const child = spawn(process.execPath, [path.join(__dirname, '../native/ker-ambient/ambient.js')],
    { env: Object.assign({}, process.env, { KER_AMBIENT_FAKE: '1', KER_AMBIENT_FAKE_MS: '180', KER_AMBIENT_STATE: state, KER_AMBIENT_CTL: endpoint }) });
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const ev = []; let buf = '', all = '';
child.stdout.setEncoding('utf8');
child.stdout.on('data', (c) => { all += c; buf += c; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = /FAKE BDC (\d+) (ON|OFF) ([\d,]+)(?: L(\d+))?/.exec(buf.slice(0, i)); if (m) ev.push({ at: Date.now(), id: +m[1], on: m[2] === 'ON', rgb: m[3], lv: m[4] === undefined ? 100 : +m[4] }); buf = buf.slice(i + 1); } });
async function until(f, what) { const end = Date.now() + 30000; while (Date.now() < end) { if (f()) return; await delay(10); } assert.fail(what); }
(async () => {
    await until(() => all.includes('control socket'), 'start');
    const c = net.connect(endpoint); c.on('data', () => {});
    const send = (v) => c.write(JSON.stringify(v) + '\n');
    await delay(1500);
    send({ cmd: 'fakeEngine', on: true });
    await until(() => new Set(ev.filter((e) => e.on).map((e) => e.id)).size === 18, 'user colours');
    await delay(1500);
    send({ cmd: 'door', on: true });
    const red = (id, from) => ev.filter((e) => e.at >= from && e.id === id && e.on && e.rgb === '254,0,0');
    async function check(v, tops, round, what) {
        const t0 = Date.now();
        send({ cmd: 'fakeDoor', v: v });
        await until(() => tops.every((id) => red(id, t0).length), what + ': red');
        const react = Math.max.apply(null, tops.map((id) => red(id, t0)[0].at)) - t0;
        await delay(tops.length * 2500);                           // the other lights come in meanwhile
        const from = Date.now();
        await delay(round * 10);
        tops.forEach((id) => {
            const s = red(id, from), ups = [];
            s.forEach((e, i) => { if (i && e.lv === 100 && s[i - 1].lv === 0) ups.push(e.at); });
            const avg = Math.round((ups[ups.length - 1] - ups[0]) / (ups.length - 1));
            console.log(what + ', ID ' + id + ': red after ' + react + ' ms; round ' + avg + ' ms; ' + s.slice(0, 16).map((e) => e.lv).join(' '));
            assert(s.every((e) => e.lv === 0 || e.lv === 100), 'only full or dark');
            assert(Math.abs(avg - round) < round * 0.15, 'round time');
        });
    }
    await check({ statusDoorSwitchDRD: 1 }, [14], 640, '1 door');
    assert([11, 12, 13].every((id) => { const l = ev.filter((e) => e.id === id).pop(); return l.on && l.rgb === '254,0,0' && l.lv === 100; }), 'the other three steady red');
    const t1 = Date.now();
    send({ cmd: 'fakeDoor', v: { statusDoorSwitchDRD: 0 } });
    const back = [11, 12, 13, 14];
    await until(() => back.every((id) => { const l = ev.filter((e) => e.id === id).pop(); return l.on && l.rgb === '224,128,3'; }), 'door closed: user colour');
    console.log('door closed: user colour on all four after ' + (Date.now() - t1) + ' ms');
    await delay(4000);
    await check({ statusDoorSwitchDRD: 1, statusDoorSwitchPSD: 1 }, [14, 3], 1280, '2 doors');
    console.log('PASS: door blink');
    child.kill('SIGKILL'); process.exit(0);
})().catch((e) => { console.error(e); child.kill('SIGKILL'); process.exit(1); });
