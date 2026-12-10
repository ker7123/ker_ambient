// SPDX-License-Identifier: MPL-2.0
// ker-ambient 0.3.0: ker7123's own ambient light functions on his G02 X4. Background service from boot (Node 8, root).
//   - Turn signal: front door top line (ID 3 right, 14 left; both for hazards) blinks amber (640 ms, 320 on / 320 off).
//   - Upper / Lower 2-zone RGB control (0..254) with 3 persistent saved slots in /var/opt/ker-ambient/config.json.
//   - 6-step RGB boundary test (128..255) allowing 0xFF per-channel verification.
//
// Control: /dev/shm/ker-ambient/ctl.sock (newline JSON):
//   app -> service {"cmd":"status"}
//                | {"cmd":"light", id, color, sec, alone}
//                | {"cmd":"rgb", id, rgb:[r,g,b], sec, alone}   (0..255 allowed for boundary test)
//                | {"cmd":"zone", zone:"upper"|"lower", rgb:[r,g,b], sec} (clamped 0..254)
//                | {"cmd":"slotSave", idx:0..2, rgb:[r,g,b]}    (clamped 0..254)
//                | {"cmd":"sweep", from, to, sec, color}
//                | {"cmd":"speed", id, n} | {"cmd":"fast", id, n} | {"cmd":"colours", id, gap}
//                | {"cmd":"blink", id, n} | {"cmd":"probe"} | {"cmd":"turn", on:true|false} | {"cmd":"stop"}
//   service -> app {"ev":"status", version, link, session, did, task, now, lines, answered, turn, config}
'use strict';
const fs = require('fs'), path = require('path'), net = require('net');
const { Tasu, hex, hexs } = require('./tasu');

const VERSION = '0.3.0';
const STATE = process.env.KER_AMBIENT_STATE || '/var/opt/ker-ambient';
const CATALOG = process.env.KER_AMBIENT_CATALOG || '/etc/oap/someip/someip-interfaces.json';
const SOMEIP_NODE = process.env.KER_AMBIENT_SOMEIP || '/usr/lib/someip.node';
const CTL = process.env.KER_AMBIENT_CTL || '/dev/shm/ker-ambient/ctl.sock';
const BDC = 0x40;
const IFACE = 'com.harman.infotainment.systemfunctions.tasu.tasu.InternalTasu';
const INST = 'SystemFunctionsInternalTasuInst1';

const ZONES = {
    upper: [3, 6, 10, 14, 17],
    lower: [1, 2, 4, 5, 7, 8, 9, 11, 12, 13, 15, 16, 18]
};

/* ------------------------------------------------------------------ log */
function mkdirs(d) { try { fs.mkdirSync(d); } catch (e) { if (e.code === 'ENOENT') { mkdirs(path.dirname(d)); fs.mkdirSync(d); } else if (e.code !== 'EEXIST') throw e; } }
const LOGDIR = path.join(STATE, 'log'), LOG = path.join(LOGDIR, 'ambient.log'), RESULTS = path.join(STATE, 'results.txt');
try { mkdirs(LOGDIR); } catch (e) {}
function log(s) {
    const line = new Date().toISOString() + ' ' + s + '\n';
    try {
        let size = 0; try { size = fs.statSync(LOG).size; } catch (e) {}
        if (size > 512 * 1024) { try { fs.renameSync(LOG, LOG + '.1'); } catch (e) {} }
        fs.appendFileSync(LOG, line);
    } catch (e) {}
    if (process.env.KER_AMBIENT_FAKE) process.stdout.write(line);
}
const lines = [];
function result(s) {
    log('RESULT ' + s);
    lines.unshift(s); if (lines.length > 6) lines.pop();
    try { fs.appendFileSync(RESULTS, new Date().toISOString() + ' ' + s + '\n'); } catch (e) {}
    push();
}
log('ker-ambient ' + VERSION + ' starting');

/* ------------------------------------------------------------------ config (zones & 3 saved slots) */
const CONFIG_FILE = path.join(STATE, 'config.json');
function clamp(n, max) {
    const v = Number(n);
    if (isNaN(v)) return 0;
    return Math.max(0, Math.min(max, v | 0));
}
function cleanRgb(rgb, max) {
    const a = Array.isArray(rgb) ? rgb : [0, 0, 0];
    return [clamp(a[0], max), clamp(a[1], max), clamp(a[2], max)];
}
const config = {
    zones: { upper: [215, 110, 20], lower: [0, 32, 254] },
    slots: [[215, 110, 20], [144, 224, 144], [0, 32, 254]]
};
function loadConfig() {
    try {
        const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
        if (raw && raw.zones) {
            if (raw.zones.upper) config.zones.upper = cleanRgb(raw.zones.upper, 254);
            if (raw.zones.lower) config.zones.lower = cleanRgb(raw.zones.lower, 254);
        }
        if (raw && Array.isArray(raw.slots)) {
            for (let i = 0; i < 3; i++) {
                if (raw.slots[i]) config.slots[i] = cleanRgb(raw.slots[i], 254);
            }
        }
    } catch (e) {}
}
function saveConfig() {
    try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2) + '\n'); } catch (e) { log('config save: ' + e.message); }
}
loadConfig();

/* ------------------------------------------------------------------ the transport */
let link = null, linkState = 'starting', avail = false;
function connect() {
    if (process.env.KER_AMBIENT_FAKE) { link = require('./fake_bdc').link(log); linkState = 'up (fake)'; avail = true; return Promise.resolve(); }
    let someip, db;
    try { someip = require(SOMEIP_NODE); } catch (e) { linkState = 'no someip.node'; log(linkState + ': ' + e.message); return Promise.resolve(); }
    try { db = JSON.parse(fs.readFileSync(CATALOG, 'utf8')); } catch (e) { linkState = 'no catalog'; log(linkState + ': ' + e.message); return Promise.resolve(); }
    const I = db.interfaces || db;
    if (!I[IFACE]) { linkState = 'no TASU in the catalog'; log(linkState); return Promise.resolve(); }
    let cfg;
    try {
        const text = fs.readFileSync('/usr/lib/oap-mainapp/src/AppManagement/AppManagement.js', 'utf8');
        const m = /"someip-interfaces-generator\/IFConfigGenerator(?:\.js)?":(\d+)/.exec(text);
        const tail = /,\{\},\[\d+\]\)\s*;?\s*$/;
        if (!m || !tail.test(text)) throw new Error('generator not found');
        const gen = new Function('require', 'return ' + text.replace(tail, ',{},[])'))(require)(m[1]);
        const one = { proxies: {}, providers: {} };
        one.proxies[IFACE] = { instances: INST, methods: ['sendTasuRequest'], broadcasts: ['sendTasuResponse'] };
        const out = gen.generate(db, one);
        cfg = out[IFACE] || out[Object.keys(out)[0]];
    } catch (e) { linkState = 'config: ' + e.message; log(linkState); return Promise.resolve(); }
    let chain = Promise.resolve();
    const tick = (fn) => { const r = chain.then(() => new Promise((res, rej) => setImmediate(() => { try { Promise.resolve(fn()).then(res, rej); } catch (e) { rej(e); } }))); chain = r.catch(() => {}); return r; };
    return tick(() => someip.buildProxy(cfg, INST).then((p) => p.init().then(() => p))).then((p) => {
        link = {
            call: (m, params, ms) => tick(() => p.callMethod(m, params, ms)),
            onEvent: (name, fn) => tick(() => p.subscribe({ name: name, onReceive: (v) => { try { fn(v); } catch (e) { log(name + ': ' + e); } } }))
                .catch((e) => log('subscribe ' + name + ': ' + (e && e.message || e))),
        };
        linkState = 'up';
        tick(() => { try { return p.subscribeToAvailability((a) => { avail = !!a; linkState = a ? 'up' : 'up, waiting for the diagnostic service'; log('TASU available ' + avail); push(); }); } catch (e) { avail = true; return null; } })
            .then(() => { if (p.isAvailable && p.isAvailable()) { avail = true; linkState = 'up'; } });
        log('TASU proxy up');
    }, (e) => { linkState = 'proxy: ' + (e && e.message || e); log(linkState); });
}

/* ------------------------------------------------------------------ requests (only these can leave) */
const ALLOWED = (sid, d) =>
    (sid === 0x2E && ((d[0] === 0xDA && d[1] === 0x5E) || (d[0] === 0xE3 && d[1] === 0xD1)) && d.length === 9) ||
    (sid === 0x22 && d.length === 2) ||
    (sid === 0x10 && d.length === 1 && (d[0] === 0x01 || d[0] === 0x03)) ||
    (sid === 0x3E && d.length === 1 && d[0] === 0x80);
const NRC = { 0x11: 'service not supported', 0x12: 'sub-function not supported', 0x13: 'bad length', 0x21: 'busy',
    0x22: 'conditions not correct', 0x31: 'out of range', 0x33: 'security access denied', 0x7E: 'not in this session',
    0x7F: 'not in this session' };
let tasu = null;
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
async function req(sid, data, ms) {
    if (!ALLOWED(sid, data)) throw new Error('not allowed: ' + hex(sid) + ' ' + hexs(data));
    if (!tasu) throw new Error('no diagnostic link (' + linkState + ')');
    for (let i = 0; i < 100 && !avail; i++) await sleep(300);
    let r = await tasu.request(BDC, sid, data, ms);
    if (/unavailable/i.test(r.verdict)) { await sleep(2000); r = await tasu.request(BDC, sid, data, ms); }
    const u = r.uds;
    r.ok = !!u && u[0] === sid + 0x40;
    r.nrc = u && u[0] === 0x7F ? u[2] : null;
    r.text = r.ok ? 'OK' : r.nrc != null ? 'refused ' + hex(r.nrc) + ' (' + (NRC[r.nrc] || '?') + ')' : u ? 'odd reply ' + hexs(u) : 'no reply (' + r.verdict + ')';
    if (task || !r.ok) log(hex(sid) + ' ' + hexs(data) + ' -> ' + (u ? hexs(u) : '-') + ' ' + r.ms + ' ms ' + r.verdict);
    return r;
}

let session = 'default', keep = null;
async function extended() {
    const r = await req(0x10, [0x03]);
    if (r.ok) { session = 'extended'; if (!keep) keep = setInterval(() => { if (!task) { clearInterval(keep); keep = null; session = 'default'; push(); return; } req(0x3E, [0x80], 300).catch(() => {}); }, 2000); }
    result('extended session: ' + r.text);
    return r.ok;
}

const COLORS = { red: [254, 0, 0], green: [0, 254, 0], blue: [0, 0, 254], white: [144, 224, 144], orange: [254, 90, 0] };
const PALETTE = [['1 red', [255, 0, 0]], ['2 green', [0, 255, 0]], ['3 green 128', [0, 128, 0]], ['4 green+white', [60, 255, 60]],
    ['5 lime', [128, 255, 0]], ['6 yellow', [255, 255, 0]], ['7 cyan', [0, 255, 255]], ['8 blue', [0, 0, 255]],
    ['9 purple', [160, 0, 255]], ['10 orange', [255, 90, 0]], ['11 white', [255, 255, 255]]];
let did = [0xDA, 0x5E];
async function set(id, rgb, sec, on) {
    const d = did.concat([id & 31, on === false ? 0 : 1, 100, rgb[0] & 255, rgb[1] & 255, rgb[2] & 255, Math.max(0, Math.min(254, sec | 0))]);
    let r = await req(0x2E, d);
    if (!r.ok && (r.nrc === 0x7E || r.nrc === 0x7F || r.nrc === 0x22) && session !== 'extended') {
        if (await extended()) r = await req(0x2E, d);
    }
    if (!r.ok && r.nrc === 0x31 && did[0] === 0xDA && id === 1) {
        const other = [0xE3, 0xD1].concat(d.slice(2));
        const r2 = await req(0x2E, other);
        if (r2.ok || r2.nrc !== 0x31) { did = [0xE3, 0xD1]; result('using 2E E3 D1 (DA 5E: ' + r.text + ')'); return r2; }
    }
    return r;
}

/* ------------------------------------------------------------------ tests & zone control */
let task = null, now = '', stopFlag = false;
const answered = new Set();

let lit = null;
async function light(id, color, sec, alone) {
    const rgb = COLORS[color] || COLORS.red;
    if (alone && lit !== null && lit !== id) await set(lit, rgb, 0, false);
    lit = alone ? id : null;
    now = 'ID ' + id + ' ' + color; push();
    await set(id, rgb, 0, false);
    const r = await set(id, rgb, sec || 5);
    if (r.ok) answered.add(id);
    result('ID ' + id + ' ' + color + ' ' + (sec || 5) + ' s: ' + r.text + ' (' + r.ms + ' ms)');
}

// Raw RGB light (0..255 allowed for 6-step boundary test); always off before on.
async function lightRgb(id, rawRgb, sec, alone) {
    const rgb = cleanRgb(rawRgb, 255);
    const hold = Math.max(1, Math.min(254, sec || 10));
    if (alone && lit !== null && lit !== id) await set(lit, rgb, 0, false);
    lit = alone ? id : null;
    now = 'ID ' + id + ' [' + rgb.join(',') + ']'; push();
    await set(id, rgb, 0, false);
    const r = await set(id, rgb, hold, true);
    if (r.ok) answered.add(id);
    result('ID ' + id + ' [' + rgb.join(',') + '] ' + hold + ' s: ' + r.text + ' (' + r.ms + ' ms)');
}

// Apply RGB (clamped 0..254) to upper (5 IDs) or lower (13 IDs) zone sequentially.
async function applyZone(zone, rawRgb, sec) {
    const ids = ZONES[zone];
    if (!ids) { result('unknown zone: ' + zone); return; }
    const rgb = cleanRgb(rawRgb, 254);
    const hold = Math.max(1, Math.min(254, sec || 254));
    config.zones[zone] = rgb;
    saveConfig();
    let ok = 0;
    for (let i = 0; i < ids.length && !stopFlag; i++) {
        const id = ids[i];
        now = zone + ' ' + (i + 1) + '/' + ids.length + ' (ID ' + id + ')'; push();
        await set(id, rgb, 0, false);
        if (stopFlag) break;
        const r = await set(id, rgb, hold, true);
        if (r.ok) { ok++; answered.add(id); }
    }
    result(zone + ' [' + rgb.join(',') + ']: ' + ok + '/' + ids.length + ' OK' + (stopFlag ? ' (stopped)' : ''));
}

function saveSlot(idx, rawRgb) {
    const i = idx | 0;
    if (i < 0 || i > 2) return;
    config.slots[i] = cleanRgb(rawRgb, 254);
    saveConfig();
    result('Slot ' + (i + 1) + ' saved: [' + config.slots[i].join(',') + ']');
}

async function sweep(from, to, sec, color) {
    const rgb = COLORS[color] || COLORS.green;
    let ok = 0, refused = 0;
    for (let id = from; id <= to && !stopFlag; id++) {
        now = 'sweep: ID ' + id + ' of ' + from + '-' + to; push();
        const r = await set(id, rgb, sec + 1);
        log('sweep ID ' + id + ': ' + r.text);
        if (r.ok) { ok++; answered.add(id); } else refused++;
        await sleep(r.ok ? sec * 1000 : 200);
        if (r.ok) await set(id, rgb, 0, false);
    }
    result('sweep ' + from + '-' + to + (stopFlag ? ' (stopped)' : '') + ': ' + ok + ' answered OK [' + Array.from(answered).sort((a, b) => a - b).join(',') + '], ' + refused + ' refused');
}

async function speed(id, n) {
    const ms = [];
    for (let i = 0; i < n && !stopFlag; i++) {
        now = 'speed test ' + (i + 1) + '/' + n; push();
        const r = await set(id, i % 2 ? COLORS.blue : COLORS.red, 5);
        if (!r.ok) { result('speed test stopped at ' + (i + 1) + ': ' + r.text); break; }
        ms.push(r.ms);
    }
    await set(id, COLORS.red, 0, false);
    if (ms.length) {
        const avg = Math.round(ms.reduce((a, b) => a + b, 0) / ms.length);
        result('speed ID ' + id + ': ' + ms.length + ' changes, avg ' + avg + ' ms, min ' + Math.min.apply(null, ms) + ', max ' + Math.max.apply(null, ms) + ' (about ' + (1000 / avg).toFixed(1) + ' per second)');
    }
}

async function colours(id, gapMs) {
    for (let i = 0; i < PALETTE.length && !stopFlag; i++) {
        now = 'ID ' + id + ' colour ' + PALETTE[i][0] + ' (' + PALETTE[i][1].join(',') + ')'; push();
        const t = Date.now();
        if (i > 0) await set(id, PALETTE[i][1], 0, false);
        const r = await set(id, PALETTE[i][1], 10);
        if (!r.ok) { result('palette stopped: ' + r.text); break; }
        await sleep(Math.max(0, gapMs - (Date.now() - t)));
    }
    await set(id, COLORS.red, 0, false);
    result('palette ID ' + id + ': 11 colours, ' + gapMs + ' ms each');
}

async function blink(id, n) {
    const late = [];
    const t0 = Date.now();
    for (let i = 0; i < n && !stopFlag; i++) {
        now = 'blink ID ' + id + ' ' + (i + 1) + '/' + n; push();
        const on = t0 + i * 640, off = on + 320;
        await sleep(Math.max(0, on - Date.now()));
        let r = await set(id, COLORS.orange, 2);
        late.push(Date.now() - on);
        if (!r.ok) { result('blink stopped: ' + r.text); break; }
        await sleep(Math.max(0, off - Date.now()));
        r = await set(id, COLORS.orange, 0, false);
        late.push(Date.now() - off);
    }
    result('blink ID ' + id + ': ' + n + ' x 640 ms, each command done ' + Math.min.apply(null, late) + '-' + Math.max.apply(null, late) + ' ms after its time');
}

async function fast(id, n) {
    let replies = 0, refused = 0;
    const onFrame = (f) => { if (f.ecu !== BDC) return; if (f.uds[0] === 0x6E) replies++; else if (f.uds[0] === 0x7F && f.uds[1] === 0x2E) refused++; };
    tasu.on('frame', onFrame);
    const verdicts = {};
    const t0 = Date.now();
    for (let i = 0; i < n && !stopFlag; i++) {
        now = 'fast test ' + (i + 1) + '/' + n; push();
        const rgb = i % 2 ? COLORS.blue : COLORS.red;
        const d = did.concat([id & 31, 1, 100, rgb[0], rgb[1], rgb[2], 5]);
        if (!ALLOWED(0x2E, d)) break;
        let v; try { v = await tasu._send(BDC, 0x2E, d); } catch (e) { v = 'call failed'; }
        verdicts[v] = (verdicts[v] || 0) + 1;
    }
    const sent = Date.now() - t0;
    await sleep(1500);
    tasu.removeListener('frame', onFrame);
    const per = Math.round(sent / n);
    result('fast ID ' + id + ': ' + n + ' sent in ' + sent + ' ms (' + per + ' ms each, about ' + (1000 / Math.max(1, per)).toFixed(1) + ' per second); answers OK ' + replies + ', refused ' + refused + '; ' + Object.keys(verdicts).map((k) => k + ' ' + verdicts[k]).join(', '));
    await set(id, COLORS.red, 0, false);
}

async function allOff() {
    lit = null;
    const ids = Array.from(answered);
    for (let i = 0; i < ids.length; i++) await set(ids[i], COLORS.red, 0, false).catch(() => {});
}

function run(name, fn) {
    if (task) { result('busy with ' + task + ', press Stop first'); return; }
    task = name; stopFlag = false; push();
    fn().catch((e) => result(name + ' failed: ' + (e && e.message || e))).then(() => { task = null; now = ''; push(); });
}

async function probe() {
    const s = await req(0x22, [0xF1, 0x86]).catch((e) => ({ text: String(e.message || e) }));
    result('BDC session read: ' + s.text + (s.ok ? ' (' + hexs(s.uds.slice(3)) + ')' : ''));
    const a = await req(0x22, [0xD5, 0xD3]).catch((e) => ({ text: String(e.message || e) }));
    result('BDC ambient status: ' + a.text + (a.ok ? ' (' + hexs(a.uds.slice(3)) + ')' : ''));
}

/* ------------------------------------------------------------------ turn signal */
const TURN_IDS = { right: [3], left: [14], both: [3, 14] };
const AMBER = [254, 90, 0];
const PERIOD = 640, ON_MS = 320;
const LEAD_MS = +process.env.KER_AMBIENT_LEAD || 100;
const TURN_FILE = path.join(STATE, 'turn');
let turnEnabled = true;
try { turnEnabled = fs.readFileSync(TURN_FILE, 'utf8').trim() !== '0'; } catch (e) {}
let turnDir = null, turnAnchor = 0, turnGen = 0, turnLit = [];
function setTurnEnabled(on) {
    turnEnabled = !!on;
    try { fs.writeFileSync(TURN_FILE, turnEnabled ? '1\n' : '0\n'); } catch (e) {}
    log('turn signal light ' + (turnEnabled ? 'on' : 'off'));
    if (!turnEnabled) turnStop();
    push();
}
function onIndicators(v) {
    if (!v || typeof v !== 'object') return;
    const d = String(v.statusIndicateDirection || ''), st = String(v.statusIndicateDirectionStop || '');
    const dir = /RECHTS_EIN/.test(d) ? 'right' : /LINKS_EIN/.test(d) ? 'left' : /BEIDE_BLINKER_EIN/.test(d) ? 'both' : null;
    if (!dir) { if (turnDir) log('turn signal off'); turnStop(); return; }
    if (!turnEnabled || !tasu) return;
    if (dir !== turnDir || /NEUEN_BLINKTAKT/.test(st)) { log('turn signal ' + dir + ' (' + st + ')'); turnStart(dir); }
    else if (/SYNCHRONISATION/.test(st)) turnAnchor = Date.now();
}
function turnStart(dir) {
    const gen = ++turnGen;
    const old = turnLit.filter((id) => TURN_IDS[dir].indexOf(id) < 0);
    turnDir = dir; turnAnchor = Date.now(); push();
    (async () => {
        for (let i = 0; i < old.length; i++) await set(old[i], AMBER, 0, false).catch(() => {});
        let shown = null;
        while (gen === turnGen) {
            const ph = (((Date.now() + LEAD_MS - turnAnchor) % PERIOD) + PERIOD) % PERIOD;
            const want = ph < ON_MS;
            if (want !== shown) {
                shown = want;
                for (let i = 0; i < TURN_IDS[dir].length; i++) {
                    const id = TURN_IDS[dir][i];
                    if (gen !== turnGen) break;
                    const r = await set(id, AMBER, want ? 1 : 0, want).catch((e) => ({ ok: false, text: String(e.message || e) }));
                    if (want && r.ok && turnLit.indexOf(id) < 0) turnLit.push(id);
                    if (!r.ok) log('turn ' + id + ' ' + (want ? 'on' : 'off') + ': ' + r.text);
                }
            } else {
                const toEdge = (want ? ON_MS : PERIOD) - ph;
                await sleep(Math.max(5, Math.min(toEdge, 100)));
            }
        }
    })().catch((e) => log('turn: ' + (e && e.message || e)));
}
function turnStop() {
    turnGen++;
    const litIds = turnLit; turnLit = []; turnDir = null; push();
    litIds.forEach((id) => set(id, AMBER, 0, false).catch(() => {}));
}

/* ------------------------------------------------------------------ control socket */
const clients = new Set();
function status() {
    return {
        ev: 'status', version: VERSION, link: linkState, session: session, did: hexs(did),
        task: task, now: now, lines: lines,
        answered: Array.from(answered).sort((a, b) => a - b),
        turn: { enabled: turnEnabled, dir: turnDir },
        config: {
            zones: { upper: config.zones.upper.slice(), lower: config.zones.lower.slice() },
            slots: config.slots.map((s) => s.slice())
        }
    };
}
function push() { const s = JSON.stringify(status()) + '\n'; clients.forEach((c) => { try { c.write(s); } catch (e) {} }); }
function command(m) {
    const id = Math.max(0, Math.min(31, m.id | 0));
    if (m.cmd === 'light') run('light', () => light(id, m.color, m.sec, !!m.alone));
    else if (m.cmd === 'rgb') run('rgb', () => lightRgb(id, m.rgb, m.sec, m.alone !== false));
    else if (m.cmd === 'zone') run('zone', () => applyZone(m.zone, m.rgb, m.sec));
    else if (m.cmd === 'slotSave') saveSlot(m.idx, m.rgb);
    else if (m.cmd === 'sweep') run('sweep', () => sweep(Math.max(0, m.from | 0), Math.min(31, m.to == null ? 31 : m.to | 0), Math.max(1, Math.min(10, m.sec || 3)), m.color));
    else if (m.cmd === 'speed') run('speed', () => speed(id, Math.max(2, Math.min(60, m.n || 20))));
    else if (m.cmd === 'colours') run('colours', () => colours(id, Math.max(300, Math.min(5000, Math.max(2500, m.gap || 2500)))));
    else if (m.cmd === 'blink') run('blink', () => blink(id, Math.max(2, Math.min(30, m.n || 10))));
    else if (m.cmd === 'fast') run('fast', () => fast(id, Math.max(2, Math.min(60, m.n || 20))));
    else if (m.cmd === 'probe') run('probe', probe);
    else if (m.cmd === 'turn') setTurnEnabled(m.on);
    else if (m.cmd === 'fakeIndicators' && process.env.KER_AMBIENT_FAKE) onIndicators(m.v);
    else if (m.cmd === 'stop') {
        stopFlag = true;
        const wait = () => (task ? sleep(100).then(wait) : Promise.resolve());
        wait().then(() => run('all off', () => allOff().then(() => result('all lights back to normal'))));
    }
}
(function control() {
    try { mkdirs(path.dirname(CTL)); } catch (e) {}
    try { fs.unlinkSync(CTL); } catch (e) {}
    const srv = net.createServer((c) => {
        clients.add(c);
        c.on('error', () => {}); c.on('close', () => clients.delete(c));
        let b = '';
        c.on('data', (d) => {
            b += d.toString('utf8'); let i;
            while ((i = b.indexOf('\n')) >= 0) {
                const l = b.slice(0, i).trim(); b = b.slice(i + 1);
                let m = null; try { m = JSON.parse(l); } catch (e) {}
                if (m && m.cmd && m.cmd !== 'status') { log('command ' + l); command(m); }
                try { c.write(JSON.stringify(status()) + '\n'); } catch (e) {}
            }
        });
        try { c.write(JSON.stringify(status()) + '\n'); } catch (e) {}
    });
    srv.on('error', (e) => log('control: ' + (e && e.message || e)));
    srv.listen(CTL, () => {
        try {
            const g = fs.readFileSync('/etc/group', 'utf8').split('\n').find((x) => x.indexOf('tm_oap_app:') === 0);
            if (g) fs.chownSync(CTL, 0, parseInt(g.split(':')[2], 10));
            fs.chmodSync(CTL, parseInt('660', 8));
        } catch (e) { log('control perm: ' + (e && e.message || e)); }
        log('control socket ' + CTL);
    });
    setInterval(push, 2000);
})();

connect().then(() => {
    if (link) { tasu = new Tasu(link, log); run('probe', probe); }
    push();
    if (!process.env.KER_AMBIENT_FAKE) require('./signals').start([{ id: 'de.bmw.body.Light', tag: 'Light', names: { Indicators: onIndicators } }], log);
});
process.on('SIGTERM', () => { stopFlag = true; log('stopping'); allOff().catch(() => {}).then(() => process.exit(0)); setTimeout(() => process.exit(0), 3000); });