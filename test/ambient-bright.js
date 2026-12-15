'use strict';
// 0.7.4: saved colours on by themselves when the engine runs, brightness (colour scaling / brightness byte),
// night with the dipped beam, warnings always 100%.
const assert = require('assert').strict;
const fs = require('fs'), net = require('net'), os = require('os'), path = require('path');
const { spawn } = require('child_process');

const state = fs.mkdtempSync(path.join(os.tmpdir(), 'ker-ambient-bright-'));
const endpoint = path.join(state, 'ctl.sock');
const child = spawn(process.execPath, [path.join(__dirname, '../native/ker-ambient/ambient.js')],
    { env: Object.assign({}, process.env, { KER_AMBIENT_FAKE: '1', KER_AMBIENT_STATE: state, KER_AMBIENT_CTL: endpoint }) });
const delay = ms => new Promise(r => setTimeout(r, ms));
const logs = [];
[child.stdout, child.stderr].forEach(st => { st.setEncoding('utf8'); st.on('data', c => logs.push(c)); });
let client, status;
async function until(check, what) {
    const end = Date.now() + 40000;
    while (Date.now() < end) { if (check()) return; await delay(25); }
    assert.fail(what + '\n' + logs.join('').split('\n').slice(-15).join('\n'));
}
const send = v => client.write(JSON.stringify(v) + '\n');
const heard = (s, from) => logs.slice(from || 0).join('').includes(s);
const lastOn = id => { const m = logs.join('').match(new RegExp('FAKE BDC ' + id + ' ON [0-9,]+( L\\d+)?', 'g')); return m ? m[m.length - 1] : ''; };

(async () => {
    await until(() => heard('control socket'), 'start');
    client = net.connect(endpoint); client.setEncoding('utf8');
    let buf = '';
    client.on('data', c => { buf += c; let i; while ((i = buf.indexOf('\n')) >= 0) { status = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); } });
    await until(() => status && !status.task, 'probe done');
    assert.equal(status.config.features.autoApply, true);
    assert.deepEqual(status.config.light, { day: 100, night: 40, nightAuto: true, method: 'byte', low: 0 });
    assert.equal(status.config.features.blink, 'level');
    send({ cmd: 'brightness', method: 'rgb' });
    await until(() => status.config.light.method === 'rgb', 'rgb method');

    // nothing before the engine runs, then the saved colours by themselves
    await delay(600);
    assert(!heard('FAKE BDC 9 ON'), 'no colour before the engine runs');
    send({ cmd: 'fakeEngine', on: true });
    await until(() => lastOn(9) === 'FAKE BDC 9 ON 224,128,3' && lastOn(18) === 'FAKE BDC 18 ON 224,128,3', 'saved colours at engine start');

    // day 40% by scaling the colour
    send({ cmd: 'brightness', day: 40 });
    await until(() => lastOn(9) === 'FAKE BDC 9 ON 90,51,1', '40% by colour: ' + lastOn(9));
    // same by the brightness byte: full colour, byte 40
    send({ cmd: 'brightness', method: 'byte' });
    await until(() => lastOn(9) === 'FAKE BDC 9 ON 224,128,3 L40', '40% by byte: ' + lastOn(9));

    // first headlight sample = night at once; night 10%
    send({ cmd: 'brightness', night: 10 });
    send({ cmd: 'fakeLight', v: { statusDippedBeam: 'EIN' } });
    await until(() => status.brightness && status.brightness.night === true && lastOn(9) === 'FAKE BDC 9 ON 224,128,3 L10', 'night 10%: ' + lastOn(9));
    // headlights off: stays night for 60 s (tunnel), not at once
    send({ cmd: 'fakeLight', v: { statusDippedBeam: 'AUS' } });
    await delay(1000);
    assert.equal(status.brightness.night, true, 'day only after 60 s');

    // warnings stay at 100%: the turn signal amber has no lower byte
    const from = logs.length;
    send({ cmd: 'turn', on: true });
    send({ cmd: 'fakeIndicators', v: { statusIndicateDirection: 'LINKS_EIN' } });
    await until(() => /FAKE BDC 14 ON 254,90,0 L0[\s\S]*FAKE BDC 14 ON 254,90,0[\r\n]/.test(logs.slice(from).join('')), 'turn: amber 100 -> 0 -> 100 by byte');
    {
        const t = logs.slice(from).join('');
        const blink = t.slice(t.indexOf('FAKE BDC 14 ON 254,90,0'));
        assert(!/FAKE BDC 14 OFF/.test(blink.slice(0, blink.lastIndexOf('L0'))), 'turn blink must not switch the light off');
    }
    send({ cmd: 'fakeIndicators', v: { statusIndicateDirection: 'BEIDE_BLINKER_AUS' } });
    await until(() => lastOn(14) === 'FAKE BDC 14 ON 224,128,3 L10', 'back to the dimmed colour');

    // dark side of the blink: 1%
    send({ cmd: 'brightness', low: 1 });
    await until(() => status.config.light.low === 1, 'low 1%');
    // test D / E: colour with a new byte while on, then 5% / 1%
    let f2 = logs.length;
    send({ cmd: 'brightTest' });
    await until(() => heard('brightness test done', f2), 'brightness test ends');
    const c = logs.slice(f2).join('');
    const d = c.slice(c.indexOf('FAKE BDC 14 ON 254,90,0'), c.indexOf('bright D4'));
    assert((d.match(/FAKE BDC 14 ON 0,32,254[\r\n]/g) || []).length === 2 && !/FAKE BDC 14 OFF/.test(d), 'D: blue twice, no off');
    assert(/FAKE BDC 14 ON 0,254,0 L90/.test(c), 'D4: green with byte 90');
    assert(/FAKE BDC 14 ON 254,90,0 L5/.test(c) && /FAKE BDC 14 ON 254,90,0 L1[\r\n]/.test(c) && /FAKE BDC 14 ON 254,90,0 L0/.test(c) && /FAKE BDC 14 ON 0,0,0 L0/.test(c), 'E: 5, 1, 0%, black 0%');
    assert(/bright F2[^\n]*: OK|bright F2[^\n]*6E/.test(c) || /bright F2/.test(c), 'F2 sent');
    send({ cmd: 'brightness', low: 0 });
    await until(() => status.config.light.low === 0, 'low 0%');
    // 0.8.1: the BDC silent for a while (engine stop at a standstill): every light is sent again afterwards
    await until(() => !status.task && status.lights.pending === 0, 'quiet');
    f2 = logs.length;
    send({ cmd: 'fakeMute', ms: 2500 });
    send({ cmd: 'fakeIndicators', v: { statusIndicateDirection: 'RECHTS_EIN' } });
    await until(() => heard('BDC answers again', f2), 'silence noticed');
    send({ cmd: 'fakeIndicators', v: { statusIndicateDirection: 'BEIDE_BLINKER_AUS' } });
    const f3 = logs.findIndex((l, i) => i >= f2 && l.includes('lights sent again'));
    await until(() => Array.from({ length: 18 }, (v, i) => i + 1).every((id) => heard('FAKE BDC ' + id + ' ON 224,128,3', f3)), 'all 18 sent again');
    // settings kept
    const saved = JSON.parse(fs.readFileSync(path.join(state, 'config.json'), 'utf8'));
    assert.deepEqual(saved.light, { day: 40, night: 10, nightAuto: true, method: 'byte', low: 0 });
    assert.equal(saved.rev, 4);
    console.log('PASS: auto colours at engine start, brightness by colour and by byte, night with the dipped beam, warnings 100%');
    child.kill('SIGTERM');
})().catch(e => { console.error(e); child.kill('SIGKILL'); process.exitCode = 1; });
