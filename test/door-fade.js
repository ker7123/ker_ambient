'use strict';
// 0.8.1: the open door's red fade with a BDC as slow as the car's (~200 ms a command): reaction, round time, step size.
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
    async function check(v, tops, round, maxStep, what) {
        const t0 = Date.now();
        send({ cmd: 'fakeDoor', v: v });
        await until(() => tops.every((id) => red(id, t0).length), what + ': red');
        const react = Math.max.apply(null, tops.map((id) => red(id, t0)[0].at)) - t0;
        await delay(tops.length * 2500);                           // the other lights come in meanwhile
        const from = Date.now();
        await delay(round * 5);
        tops.forEach((id) => {
            const s = red(id, from), step = s.slice(1).map((e, i) => Math.abs(e.lv - s[i].lv)), gap = s.slice(1).map((e, i) => e.at - s[i].at);
            const lows = []; s.forEach((e, i) => { if (i && i < s.length - 1 && e.lv <= s[i - 1].lv && e.lv < s[i + 1].lv && e.lv < 30) lows.push(e.at); });
            const rounds = lows.slice(1).map((x, i) => x - lows[i]), avg = Math.round(rounds.reduce((a, b) => a + b, 0) / rounds.length);
            console.log(what + ', ID ' + id + ': red after ' + react + ' ms; round ' + avg + ' ms, ' + (s.length / 5).toFixed(1) + ' levels a round, ' + Math.min.apply(null, s.map((e) => e.lv)) + '-' + Math.max.apply(null, s.map((e) => e.lv)) + '%, biggest step ' + Math.max.apply(null, step) + '%, longest wait ' + Math.max.apply(null, gap) + ' ms');
            console.log('   ' + s.slice(0, 22).map((e) => e.lv).join(' '));
            assert(Math.abs(avg - round) < round * 0.15, 'round time');
            assert(Math.max.apply(null, step) <= maxStep, 'smooth');
        });
    }
    await check({ statusDoorSwitchDRD: 1 }, [14], 2500, 35, '1 door');
    assert([11, 12, 13].every((id) => { const l = ev.filter((e) => e.id === id).pop(); return l.on && l.rgb === '254,0,0' && l.lv === 100; }), 'the other three steady red');
    const t1 = Date.now();
    send({ cmd: 'fakeDoor', v: { statusDoorSwitchDRD: 0 } });
    const back = [11, 12, 13, 14];
    await until(() => back.every((id) => { const l = ev.filter((e) => e.id === id).pop(); return l.on && l.rgb === '224,128,3'; }), 'door closed: user colour');
    console.log('door closed: user colour on all four after ' + (Date.now() - t1) + ' ms');
    await delay(4000);
    // two doors: now and then two renewals of steady lights come in a row, one bigger step
    await check({ statusDoorSwitchDRD: 1, statusDoorSwitchPSD: 1 }, [14, 3], 3500, 65, '2 doors');
    console.log('PASS: door fade');
    child.kill('SIGKILL'); process.exit(0);
})().catch((e) => { console.error(e); child.kill('SIGKILL'); process.exit(1); });
