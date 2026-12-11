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

    let start = logs.length;
    send({ cmd: 'pdc', on: true });
    send({ cmd: 'fakePdc', source: 'front', v: {
        gapBarrierSector1PDCFSLH: 253, gapBarrierSector2PDCFSLH: 253,
        gapBarrierSector3PDCFSLH: 253, gapBarrierSector4PDCFSLH: 253,
        gapBarrierSector1PDCFSRH: 25, gapBarrierSector2PDCFSRH: 253,
        gapBarrierSector3PDCFSRH: 253, gapBarrierSector4PDCFSRH: 253
    } });
    await until(() => heard('PDC lamp 2 raw 25, applied', start), 'recorded-format PDC warning');
    send({ cmd: 'pdc', on: false });
    await until(() => heard('PDC lamp 2 restored', start), 'PDC restore');

    start = logs.length;
    send({ cmd: 'turn', on: false });
    send({ cmd: 'lca', on: true });
    warn(2);
    await until(() => heard('FAKE BDC 3 ON 224,128,3', start), 'blind-spot amber regardless of reported stage');
    start = logs.length;
    send({ cmd: 'fakeIndicators', v: { statusIndicateDirection: 'RECHTS_EIN' } });
    await until(() => heard('FAKE BDC 3 ON 254,0,0', start), 'same-side direction changes to red');
    await until(() => heard('FAKE BDC 3 OFF 254,0,0', start), 'red pulse');
    start = logs.length;
    send({ cmd: 'fakeIndicators', v: { statusIndicateDirection: 'AUS' } });
    await until(() => heard('FAKE BDC 3 ON 224,128,3', start), 'direction cancels to amber');
    start = logs.length;
    warn(0);
    await until(() => heard('FAKE BDC 3 ON ' + colors.frontRightUpper.join(','), start), 'warning clears to saved RGB');
    console.log('PASS: nine zones, preset save/recall, timing, all three effects, PDC, and blind-spot/turn sequencing.');
}

test().catch(error => {
    console.error(error);
    console.error('Service test logs: ' + state);
    process.exitCode = 1;
}).finally(() => {
    if (client) client.destroy();
    child.kill();
});
