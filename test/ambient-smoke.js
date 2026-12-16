'use strict';

const assert = require('assert').strict;
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const state = fs.mkdtempSync(path.join(os.tmpdir(), 'ker-ambient-smoke-'));
const endpoint = process.platform === 'win32'
    ? '\\\\.\\pipe\\ker-ambient-smoke-' + process.pid
    : path.join(state, 'ctl.sock');
const env = Object.assign({}, process.env, {
    KER_AMBIENT_FAKE: '1', KER_AMBIENT_STATE: state, KER_AMBIENT_CTL: endpoint
});
const child = spawn(process.execPath, [path.join(__dirname, '../native/ker-ambient/ambient.js')], { env });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const logs = [];
let client, status, failure;
child.on('error', error => { failure = error; });
[child.stdout, child.stderr].forEach(stream => {
    stream.setEncoding('utf8');
    stream.on('data', chunk => { logs.push(chunk); });
});

async function until(check, message) {
    const end = Date.now() + 12000;
    while (Date.now() < end) {
        if (failure) throw failure;
        if (check()) return;
        await delay(25);
    }
    assert.fail(message);
}

function send(value) { client.write(JSON.stringify(value) + '\n'); }
function heard(value, after) { return logs.slice(after || 0).join('').includes(value); }
function warn(right) {
    send({ cmd: 'fakeLca', v: { qualifierLaneChangeWarning: 9,
        statusLaneChangeWarning: { statusLaneChangeWarningLeft: 0, statusLaneChangeWarningRight: right } } });
}

async function test() {
    await until(() => heard('control socket'), 'mock service did not start');
    client = net.connect(endpoint);
    client.on('error', error => { failure = error; });
    client.setEncoding('utf8');
    let buffer = '';
    client.on('data', chunk => {
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf('\n')) >= 0) {
            status = JSON.parse(buffer.slice(0, end));
            buffer = buffer.slice(end + 1);
        }
    });
    await until(() => status && !status.task, 'initial BDC checks');

    const zones = {
        dash: [9, 10], frontLeftUpper: [13, 14], frontLeftLower: [11, 12],
        frontRightUpper: [2, 3], frontRightLower: [1, 8],
        rearLeftUpper: [16, 17], rearLeftLower: [15, 18],
        rearRightUpper: [5, 6], rearRightLower: [4, 7]
    };
    const colors = {};
    Object.keys(zones).forEach((zone, i) => { colors[zone] = [20 + i, 254, 4]; });
    send({ cmd: 'scene', colors: colors });
    await until(() => heard('Cabin: 18/18 OK') && !status.task, 'apply all nine zones');
    Object.keys(zones).forEach(zone => zones[zone].forEach(id =>
        assert(heard('FAKE BDC ' + id + ' ON ' + colors[zone].join(',')), 'wrong lamp for ' + zone)));
    send({ cmd: 'sceneSave', idx: 2 });
    await until(() => status.config.scenes[2], 'save all zones');
    assert.deepEqual(status.config.scenes[2], colors);
    send({ cmd: 'scene', colors: { dash: [255, 0, 1] } });
    await until(() => status.config.cabin.dash[0] === 254 && !status.task, 'RGB clamp');
    send({ cmd: 'sceneLoad', idx: 2 });
    await until(() => status.config.cabin.dash[0] === 20 && !status.task, 'recall preset');

    send({ cmd: 'zoneTest', zone: 'rearLeftLower' });
    await until(() => status.zoneTest && status.zoneTest.zone === 'rearLeftLower' && !status.task, 'zone timing');
    assert.equal(status.zoneTest.ok, 2);
    assert(status.zoneTest.ms > 0);
    for (const effect of ['solid', 'fade', 'rainbow']) {
        send({ cmd: 'effectTest', zone: 'frontRightUpper', effect: effect, rgb: [224, 128, 3] });
        await until(() => status.zoneTest.effect === effect && !status.task, effect + ' light trial');
        assert.equal(status.zoneTest.total, effect === 'solid' ? 2 : 10);
        assert.equal(status.zoneTest.ok, status.zoneTest.total);
    }

    const last = (id) => { const m = logs.join('').match(new RegExp('FAKE BDC ' + id + ' (ON|OFF) [0-9,]+', 'g')); return m ? m[m.length - 1] : ''; };
    const color = (rgb) => rgb.join(',');

    // newest colour wins: a second scene sent at once replaces the first without queuing it behind
    let start = logs.length;
    const first = {}, second = {};
    Object.keys(zones).forEach((zone) => { first[zone] = [1, 2, 3]; second[zone] = colors[zone]; });
    send({ cmd: 'scene', colors: first });
    await delay(150);
    send({ cmd: 'scene', colors: second });
    await until(() => Object.keys(zones).every((zone) => zones[zone].every((id) => last(id) === 'FAKE BDC ' + id + ' ON ' + color(second[zone]))), 'newest scene shown');
    const writes = (logs.slice(start).join('').match(/FAKE BDC \d+ ON/g) || []).length;
    assert(writes < 36, 'older scene was not dropped: ' + writes + ' writes');

    // PDC: nearest corner red, then back to the user colour
    start = logs.length;
    send({ cmd: 'pdc', on: true });
    // 0.7.3: no PDC colour with the engine off or in P
    const pdcFront = { cmd: 'fakePdc', source: 'front', v: {
        gapBarrierSector1PDCFSLH: 253, gapBarrierSector2PDCFSLH: 253, gapBarrierSector3PDCFSLH: 253, gapBarrierSector4PDCFSLH: 253,
        gapBarrierSector1PDCFSRH: 25, gapBarrierSector2PDCFSRH: 253, gapBarrierSector3PDCFSRH: 253, gapBarrierSector4PDCFSRH: 253 } };
    send({ cmd: 'fakeGear', pos: 'P' }); send({ cmd: 'fakeEngine', on: true });
    send(pdcFront); await delay(1200);
    assert(!heard('FAKE BDC 3 ON 254,0,0', start), 'PDC must stay dark in P');
    send({ cmd: 'fakeGear', pos: 'R' });
    send({ cmd: 'fakePdc', source: 'front', v: {
        gapBarrierSector1PDCFSLH: 253, gapBarrierSector2PDCFSLH: 253,
        gapBarrierSector3PDCFSLH: 253, gapBarrierSector4PDCFSLH: 253,
        gapBarrierSector1PDCFSRH: 25, gapBarrierSector2PDCFSRH: 253,
        gapBarrierSector3PDCFSRH: 253, gapBarrierSector4PDCFSRH: 253
    } });
    await until(() => heard('FAKE BDC 3 ON 254,0,0', start), 'PDC warning on the front right top light');
    send({ cmd: 'pdc', on: false });
    await until(() => last(3) === 'FAKE BDC 3 ON ' + color(colors.frontRightUpper), 'PDC off restores the user colour');

    // turn signal (0.7.6 default 'level'): amber stays on, the brightness byte goes 100 / 0, never off while blinking
    start = logs.length;
    send({ cmd: 'turn', on: true });
    send({ cmd: 'fakeIndicators', v: { statusIndicateDirection: 'LINKS_EIN' } });
    await until(() => /FAKE BDC 14 ON 254,90,0 L0[\s\S]*FAKE BDC 14 ON 254,90,0[\r\n]/.test(logs.slice(start).join('')), 'level mode blink');
    {
        const t = logs.slice(start).join(''), b = t.slice(t.indexOf('FAKE BDC 14 ON 254,90,0'), t.lastIndexOf('L0'));
        assert(!/FAKE BDC 14 OFF/.test(b), 'level mode must not switch off');
    }
    send({ cmd: 'fakeIndicators', v: { statusIndicateDirection: 'AUS' } });
    await until(() => last(14) === 'FAKE BDC 14 ON ' + color(colors.frontLeftUpper), 'turn end restores the user colour (level)');
    // 'off' mode: amber / off, colour changes go off first, then the user colour again
    send({ cmd: 'blinkMode', mode: 'off' });
    await delay(300);
    start = logs.length;
    send({ cmd: 'fakeIndicators', v: { statusIndicateDirection: 'LINKS_EIN' } });
    await until(() => heard('FAKE BDC 14 ON 254,90,0', start), 'turn on');
    const onAt = logs.length;
    await until(() => heard('FAKE BDC 14 OFF', onAt), 'turn dark half = off');
    await until(() => heard('FAKE BDC 14 ON 254,90,0', onAt + 1), 'turn on again');
    assert(!heard('FAKE BDC 14 ON 3,1,0', start), 'no 1% in off mode');
    send({ cmd: 'fakeIndicators', v: { statusIndicateDirection: 'AUS' } });
    await until(() => last(14) === 'FAKE BDC 14 ON ' + color(colors.frontLeftUpper), 'turn end restores the user colour');
    // 'dim' mode: off, then 1%
    start = logs.length;
    send({ cmd: 'blinkMode', mode: 'dim' });
    send({ cmd: 'fakeIndicators', v: { statusIndicateDirection: 'LINKS_EIN' } });
    await until(() => heard('FAKE BDC 14 ON 3,1,0', start), 'dim mode 1%');
    send({ cmd: 'fakeIndicators', v: { statusIndicateDirection: 'AUS' } });
    send({ cmd: 'blinkMode', mode: 'off' });
    await until(() => last(14) === 'FAKE BDC 14 ON ' + color(colors.frontLeftUpper), 'turn end restores the user colour');

    // blind spot: yellow, red blink with the same-side indicator (low phase 1%), back to the user colour
    start = logs.length;
    send({ cmd: 'turn', on: false });
    send({ cmd: 'lca', on: true });
    warn(1);
    await until(() => heard('FAKE BDC 3 ON 254,230,0', start), 'blind-spot amber');
    start = logs.length;
    send({ cmd: 'fakeIndicators', v: { statusIndicateDirection: 'RECHTS_EIN' } });
    await until(() => heard('FAKE BDC 3 ON 254,0,0', start), 'same-side indicator: red');
    await until(() => heard('FAKE BDC 3 OFF', start), 'red blink dark half off');
    send({ cmd: 'fakeIndicators', v: { statusIndicateDirection: 'AUS' } });
    start = logs.length;
    await until(() => heard('FAKE BDC 3 ON 254,230,0', start), 'indicator off: amber again');
    warn(0);
    await until(() => last(3) === 'FAKE BDC 3 ON ' + color(colors.frontRightUpper), 'warning clears to the user colour');

    // door: top line blinks red (0.8.2), the other three stay red, then the user colour
    start = logs.length;
    send({ cmd: 'door', on: true });
    send({ cmd: 'fakeDoor', v: { statusDoorSwitchPSD: 1 } });
    await until(() => [2, 3, 1, 8].every((id) => heard('FAKE BDC ' + id + ' ON 254,0,0', start)), 'open door lights red');
    {
        // only the top line blinks (test/door-blink.js has the pace), the others steady, nothing switched off
        await delay(1500);
        const at = logs.length;
        await delay(4200);
        const t = logs.slice(at).join('');
        const n = (re) => (t.match(re) || []).length;
        assert(n(/FAKE BDC 3 ON 254,0,0 L0/g) >= 5 && n(/FAKE BDC 3 ON 254,0,0(?! L)/g) >= 5, 'door top line blinks');
        assert(!/FAKE BDC (1|2|8) ON 254,0,0 L/.test(t) && !/FAKE BDC (1|2|3|8) OFF/.test(t), 'others steady, nothing off');
    }
    send({ cmd: 'fakeDoor', v: { statusDoorSwitchPSD: 0 } });
    await until(() => last(1) === 'FAKE BDC 1 ON ' + color(colors.frontRightLower) && last(2) === 'FAKE BDC 2 ON ' + color(colors.frontRightUpper), 'door closed restores');

    // "조명 원복": lights back to the car, feature switches kept
    start = logs.length;
    send({ cmd: 'stop' });
    await until(() => heard('all lights back to normal', start) && !status.task, 'all off');
    assert(heard('FAKE BDC 9 OFF', start), 'user colour released');
    assert.equal(status.config.features.lca, true, 'stop must not switch LCA off');
    assert.equal(status.config.features.door, true, 'stop must not switch door alert off');
    assert.equal(status.turn.enabled, false);
    console.log('PASS: nine zones, newest scene wins, presets, timing, effects, PDC (not in P), turn by brightness byte, off and off+1%, blind spot, door, stop keeps settings.');
}

test().catch(error => {
    console.error(error);
    console.error('Service test logs: ' + state);
    process.exitCode = 1;
}).finally(() => {
    if (client) client.destroy();
    child.kill();
});
