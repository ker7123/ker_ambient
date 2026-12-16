'use strict';
// 0.8.0 test menu: pick tests (kept in config.json), run the picked ones in order, one result per test.
const assert = require('assert').strict;
const fs = require('fs'), net = require('net'), os = require('os'), path = require('path');
const { spawn } = require('child_process');

const state = fs.mkdtempSync(path.join(os.tmpdir(), 'ker-ambient-tests-'));
const endpoint = path.join(state, 'ctl.sock');
const env = Object.assign({}, process.env, { KER_AMBIENT_FAKE: '1', KER_AMBIENT_STATE: state, KER_AMBIENT_CTL: endpoint });
const script = path.join(__dirname, '../native/ker-ambient/ambient.js');
const delay = ms => new Promise(r => setTimeout(r, ms));
let child, logs, client, status;
async function until(check, what, ms) {
    const end = Date.now() + (ms || 60000);
    while (Date.now() < end) { if (check()) return; await delay(25); }
    assert.fail(what + '\n' + logs.join('').split('\n').slice(-20).join('\n'));
}
const send = v => client.write(JSON.stringify(v) + '\n');
const heard = (s, from) => logs.slice(from || 0).join('').includes(s);
async function start() {
    logs = [];
    child = spawn(process.execPath, [script], { env: env });
    [child.stdout, child.stderr].forEach(st => { st.setEncoding('utf8'); st.on('data', c => logs.push(c)); });
    await until(() => heard('control socket'), 'start');
    client = net.connect(endpoint); client.setEncoding('utf8');
    let buf = '';
    client.on('data', c => { buf += c; let i; while ((i = buf.indexOf('\n')) >= 0) { status = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); } });
    await until(() => heard('BDC ambient status') && status && !status.task, 'idle after the start probe');
}

(async () => {
    await start();
    assert.deepEqual(status.config.tests, []);
    // unknown names and repeats are dropped, the order is kept
    send({ cmd: 'testSelect', ids: ['colorOffFirst', 'nope', 'blinkPaced', 'colorOffFirst', 'allBus2', 'probe'] });
    await until(() => status.config.tests.length === 4, 'selected');
    assert.deepEqual(status.config.tests, ['colorOffFirst', 'blinkPaced', 'allBus2', 'probe']);

    // kept after a restart of the service
    client.destroy(); child.kill('SIGKILL'); await delay(300);
    await start();
    assert.deepEqual(status.config.tests, ['colorOffFirst', 'blinkPaced', 'allBus2', 'probe']);

    const from = logs.length;
    send({ cmd: 'testRun' });
    await until(() => status.task === 'tests' && status.tests.run, 'running');
    assert.equal(status.tests.run.total, 4);
    await until(() => !status.task && status.tests.results.probe, 'all done', 90000);
    const r = status.tests.results;
    assert.match(r.colorOffFirst.text, /blue after off: OK/);
    assert.match(r.blinkPaced.text, /reply median \d+, max \d+ ms; half median (3[2-9]\d|[4-9]\d\d), max \d+ ms/);
    assert.match(r.allBus2.text, /bus 2: OK/);
    assert.equal(status.tests.run, null);
    const out = logs.slice(from).join('');
    // the paced blink: 16 commands on ID 14, all with the light on (no off between)
    assert(/FAKE BDC 14 ON 254,90,0 L0/.test(out), 'dark half by the brightness byte');
    assert(out.includes('FAKE BDC 0 ON 0,32,254'), 'ID 0 blue');
    const results = fs.readFileSync(path.join(state, 'results.txt'), 'utf8');
    ['colorOffFirst', 'blinkPaced', 'allBus2', 'probe'].forEach(t => assert(results.includes('test ' + t + ': '), t + ' in results.txt'));

    // only the given ids, and stop ends the run
    send({ cmd: 'testRun', ids: ['brightSteps', 'restoreTwice'] });
    await until(() => status.task === 'tests', 'second run');
    await delay(1500);
    send({ cmd: 'stop' });
    await until(() => !status.task && status.tests.results.brightSteps && /stopped/.test(status.tests.results.brightSteps.text), 'stopped');
    assert(!status.tests.results.restoreTwice, 'the rest is not run after stop');

    // 0.8.1: the BDC's own door warning: only in P, the door's four lights given back first, two 4 s commands
    await until(() => heard('all lights back to normal'), 'stop finished'); await delay(300);
    send({ cmd: 'fakeGear', pos: 'D' });
    send({ cmd: 'testRun', ids: ['carDoorFL'] });
    await until(() => !status.task && status.tests.results.carDoorFL, 'refused in D');
    assert.match(status.tests.results.carDoorFL.text, /not sent: only in P/);
    assert(!heard('2E 48 04'), 'nothing sent in D');
    send({ cmd: 'fakeGear', pos: 'P' });
    send({ cmd: 'testRun', ids: ['carDoorFL', 'doorFade'] });
    await until(() => !status.task && status.tests.results.doorFade, 'door tests', 60000);
    const all = logs.join('');
    assert.equal((all.match(/2E 48 04 23 04 -> 6E/g) || []).length, 2, 'two commands');
    assert.match(status.tests.results.carDoorFL.text, /door warning OK/);
    assert.match(status.tests.results.doorFade.text, /done after its time/);

    console.log('ambient-tests: all OK');
    client.destroy(); child.kill('SIGKILL');
    process.exit(0);
})().catch(e => { console.error(e && e.stack || e); if (child) child.kill('SIGKILL'); process.exit(1); });
