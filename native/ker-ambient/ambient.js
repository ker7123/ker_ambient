// SPDX-License-Identifier: MPL-2.0
// ker-ambient 0.6.3: ker7123's own ambient light functions on his G02 X4. Background service from boot (Node 8, root).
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
//                | {"cmd":"scene", colors:{"dash":[r,g,b], ...}}
//                | {"cmd":"sceneSave"|"sceneLoad", idx:0..2}
//                | {"cmd":"pdc", on:true|false} | {"cmd":"zoneTest", zone:"dash"|...}
//                | {"cmd":"lca", on:true|false}
//                | {"cmd":"effectTest", zone:"dash"|..., effect:"solid"|"fade"|"rainbow", rgb:[r,g,b]}
//                | {"cmd":"sweep", from, to, sec, color}
//                | {"cmd":"speed", id, n} | {"cmd":"fast", id, n} | {"cmd":"colours", id, gap}
//                | {"cmd":"blink", id, n} | {"cmd":"probe"} | {"cmd":"turn", on:true|false} | {"cmd":"stop"}
//   service -> app {"ev":"status", version, link, session, did, task, now, lines, answered, turn, config}
'use strict';
const fs = require('fs'), path = require('path'), net = require('net');
const { Tasu, hex, hexs } = require('./tasu');
const { ParkingLights } = require('./pdc');
const { LaneChangeLights, FRONT_UPPER } = require('./lca');
const { BdcLcaReader } = require('./lca-bdc');
const { turnLevel, dim, doorSample, pdcActive } = require('./turn-profile');

const VERSION = '0.6.6';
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
const CABIN = {
    dash: [9, 10], frontLeftUpper: [13, 14], frontLeftLower: [11, 12],
    frontRightUpper: [2, 3], frontRightLower: [1, 8],
    rearLeftUpper: [16, 17], rearLeftLower: [15, 18],
    rearRightUpper: [5, 6], rearRightLower: [4, 7]
};
const CABIN_KEYS = Object.keys(CABIN);
const cabinOverrides = new Map();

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
    slots: [[215, 110, 20], [144, 224, 144], [0, 32, 254]],
    cabin: {},
    scenes: [null, null, null],
    features: { pdc: false, lca: false, door: false }
};
function cabinColors(value) {
    const colors = {};
    CABIN_KEYS.forEach((key) => {
        const rgb = value && value[key];
        if (Array.isArray(rgb) && rgb.length === 3 && rgb.every(Number.isFinite)) {
            colors[key] = cleanRgb(rgb, 254);
        }
    });
    return colors;
}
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
        if (raw) {
            config.cabin = cabinColors(raw.cabin);
            if (raw.features) {
                config.features.pdc = raw.features.pdc === true;
                config.features.lca = raw.features.lca === true;
                config.features.door = raw.features.door === true;
            }
            if (Array.isArray(raw.scenes)) {
                config.scenes = config.scenes.map((empty, idx) => {
                    const scene = cabinColors(raw.scenes[idx]);
                    return CABIN_KEYS.every((key) => scene[key]) ? scene : empty;
                });
            }
        }
    } catch (e) {}
    CABIN_KEYS.forEach((key) => {
        if (!config.cabin[key]) config.cabin[key] = [224, 128, 3];
    });
}
function saveConfig() {
    try {
        fs.writeFileSync(CONFIG_FILE + '.tmp', JSON.stringify(config, null, 2) + '\n');
        fs.renameSync(CONFIG_FILE + '.tmp', CONFIG_FILE);
        return true;
    } catch (e) {
        log('config save: ' + e.message);
        return false;
    }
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
    if (r.ok && on !== false) answered.add(id);
    return r;
}

/* ------------------------------------------------------------------ tests & zone control */
let task = null, now = '', stopFlag = false;
let sceneResult = null, cabinRefresh = false;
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

async function applyCabin(colors) {
    const before = Object.assign({}, config.cabin);
    Object.assign(config.cabin, colors);
    if (!saveConfig()) { config.cabin = before; result('Cabin: config save failed'); return false; }
    const groups = Object.keys(colors);
    let total = 0, ok = 0;
    for (const key of groups) {
        for (const id of CABIN[key]) {
            if (stopFlag) break;
            total++;
            const rgb = colors[key];
            const old = cabinOverrides.get(id);
            if (old && old.rgb.join(',') === rgb.join(',') && old.until > Date.now() + 30000 && !old.needsRestore) { ok++; continue; }
            const entry = { rgb: rgb, until: Date.now() + 254000, refreshAt: Date.now() + 180000 };
            cabinOverrides.set(id, entry);
            if (turnOwns(id) || doorApplied.has(id)) { entry.needsRestore = true; ok++; continue; }
            const reply = await set(id, rgb, 254, true);
            log('Cabin ID ' + id + ' RGB ' + hexs(rgb) + ' hold 254s: ' + reply.text + ' ' + reply.ms + ' ms');
            if (reply.ok) { ok++; answered.add(id); }
            else { entry.needsRestore = true; entry.refreshAt = Date.now() + 3000; }
        }
    }
    result('Cabin: ' + ok + '/' + total + ' OK' + (stopFlag ? ' (stopped)' : ''));
    return !stopFlag && ok === total;
}

async function restoreCabinLamp(id) {
    const prior = cabinOverrides.get(id);
    if (turnOwns(id)) return true;
    if (!stopFlag && prior) {
        const reply = await set(id, prior.rgb, 254, true);
        log('Cabin restore ID ' + id + ': ' + reply.text);
        if (reply.ok && cabinOverrides.get(id) === prior) {
            prior.until = Date.now() + 254000; prior.refreshAt = Date.now() + 180000; prior.needsRestore = false;
        } else { prior.needsRestore = true; prior.refreshAt = Date.now() + 3000; }
        return reply.ok;
    }
    const reply = await set(id, COLORS.red, 0, false);
    return reply.ok;
}

let lastZoneTest = null;
async function testCabinZone(zone, effect, color) {
    const zones = Array.isArray(zone) ? zone.filter(key => CABIN_KEYS.includes(key)) : [zone];
    const ids = Array.from(new Set(zones.reduce((all,key) => all.concat(CABIN[key] || []), [])));
    zone = zones.join(',');
    const rgb = color || [224, 128, 3];
    const palette = {
        solid: [rgb],
        fade: [0.01, 0.4, 1, 0.4, 0.01].map(scale => rgb.map(value => Math.round(value * scale))),
        rainbow: [[254, 0, 0], [224, 128, 3], [0, 128, 0], [0, 32, 254], [144, 0, 254]]
    };
    const frames = palette[effect || 'solid'];
    const changed = new Set();
    const start = Date.now();
    let ok = 0;
    try {
        for (const frame of frames) {
            if (stopFlag) break;
            for (const id of ids) {
                if (stopFlag) break;
                if (turnOwns(id)) continue;
                changed.add(id);
                const reply = await set(id, frame, 30, true);
                if (reply.ok) ok++;
            }
            if (frames.length > 1 && !stopFlag) await sleep(500);
        }
        lastZoneTest = { zone: zone, effect: effect || null, ms: Date.now() - start, ok: ok, total: ids.length * frames.length };
        result('Zone test ' + zone + (effect ? ' ' + effect : '') + ': ' + ok + '/' + lastZoneTest.total + ' OK, ' + lastZoneTest.ms + ' ms' +
            (stopFlag ? ' (stopped)' : ''));
        for (let i = 0; i < 20 && !stopFlag; i++) await sleep(100);
    } finally {
        for (const id of changed) {
            if (!turnOwns(id)) await restoreCabinLamp(id).catch(e => log('zone test restore: ' + e.message));
        }
    }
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
    cabinOverrides.clear();
    const ids = Array.from(answered);
    for (let i = 0; i < ids.length; i++) await set(ids[i], COLORS.red, 0, false).catch(() => {});
}

function run(name, fn) {
    if (task) { result('busy with ' + task + ', press Stop first'); return; }
    task = name; stopFlag = false; push();
    pdc.pause().then(() => lca.pause()).then(fn).catch((e) => result(name + ' failed: ' + (e && e.message || e)))
        .then(() => { task = null; now = ''; push(); });
}

async function probe() {
    const s = await req(0x22, [0xF1, 0x86]).catch((e) => ({ text: String(e.message || e) }));
    result('BDC session read: ' + s.text + (s.ok ? ' (' + hexs(s.uds.slice(3)) + ')' : ''));
    const a = await req(0x22, [0xD5, 0xD3]).catch((e) => ({ text: String(e.message || e) }));
    result('BDC ambient status: ' + a.text + (a.ok ? ' (' + hexs(a.uds.slice(3)) + ')' : ''));
}

/* ------------------------------------------------------------------ turn signal */
const TURN_IDS = { right: [FRONT_UPPER.right], left: [FRONT_UPPER.left], both: [FRONT_UPPER.right, FRONT_UPPER.left] };
const AMBER = [254, 90, 0];
const TURN_SAMPLE_MS = 320;
const TURN_FILE = path.join(STATE, 'turn');
let turnEnabled = true;
try { turnEnabled = fs.readFileSync(TURN_FILE, 'utf8').trim() !== '0'; } catch (e) {}
let turnDir = null, turnAnchor = 0, turnGen = 0, turnLit = [];
function turnOwns(id) {
    return turnDir !== null && TURN_IDS[turnDir].indexOf(id) !== -1;
}
function laneOwns(id) {
    return lca.owns(id, !task && !stopFlag);
}
async function releaseTurn(id, gen) {
    if (laneOwns(id)) return;
    if (gen !== turnGen || turnOwns(id) || laneOwns(id)) return;
    await restoreCabinLamp(id);
}
function setTurnEnabled(on) {
    turnEnabled = !!on;
    try { fs.writeFileSync(TURN_FILE, turnEnabled ? '1\n' : '0\n'); } catch (e) {}
    log('turn signal light ' + (turnEnabled ? 'on' : 'off'));
    if (!turnEnabled && turnDir) turnStop();
    push();
}
function onIndicators(v) {
    if (!v || typeof v !== 'object') return;
    const d = String(v.statusIndicateDirection || ''), st = String(v.statusIndicateDirectionStop || '');
    const dir = /RECHTS_EIN/.test(d) ? 'right' : /LINKS_EIN/.test(d) ? 'left' : /BEIDE_BLINKER_EIN/.test(d) ? 'both' : null;
    lca.setIndicator(dir);
    if (!dir) {
        if (turnDir) { log('turn signal off'); turnStop(); }
        return;
    }
    if (!turnEnabled || !tasu) return;
    if (dir !== turnDir) { log('turn signal ' + dir + ' (' + st + ')'); turnStart(dir); }
    else if (/NEUEN_BLINKTAKT|SYNCHRONISATION/.test(st)) turnAnchor = Date.now();
}
function turnStart(dir) {
    const gen = ++turnGen;
    const old = turnDir ? TURN_IDS[turnDir].filter((id) => TURN_IDS[dir].indexOf(id) < 0) : [];
    const newlyOwned = TURN_IDS[dir].filter((id) => !turnOwns(id));
    turnLit = turnLit.filter((id) => old.indexOf(id) < 0);
    turnDir = dir; turnAnchor = Date.now(); push();
    (async () => {
        for (const id of old) {
            if (gen !== turnGen) return;
            await releaseTurn(id, gen).catch(() => {});
        }
        for (const id of newlyOwned) { if (gen !== turnGen) return; }
        const shown = new Map();
        while (gen === turnGen && !stopFlag) {
            const level = turnLevel(Date.now() - turnAnchor);
            for (const id of TURN_IDS[dir]) {
                if (gen !== turnGen || stopFlag) break;
                if (laneOwns(id)) { shown.delete(id); continue; }
                if (shown.get(id) === level) continue;
                // Never queue obsolete animation levels behind a slow reply.
                if (turnLevel(Date.now() - turnAnchor) !== level) break;
                const rgb = AMBER.map(v => Math.round(v * level / 100));
                const r = await set(id, rgb, 2, true).catch(e => ({ ok: false, text: String(e.message || e) }));
                if (r.ok) shown.set(id, level);
                if (level && r.ok && turnLit.indexOf(id) < 0) turnLit.push(id);
                if (!r.ok) log('turn ' + id + ' ' + level + '%: ' + r.text);
            }
            const elapsed = Math.max(0, Date.now() - turnAnchor);
            await sleep(Math.max(10, TURN_SAMPLE_MS - elapsed % TURN_SAMPLE_MS));
        }
    })().catch((e) => log('turn: ' + (e && e.message || e)));
}
function turnStop() {
    const gen = ++turnGen;
    const litIds = turnDir ? TURN_IDS[turnDir].slice() : turnLit;
    turnLit = []; turnDir = null; push();
    litIds.forEach((id) => releaseTurn(id, gen).catch(() => {}));
}

const pdc = new ParkingLights({
    log: log,
    blocked: () => !tasu || !avail || !!task || !!turnDir || stopFlag || lca.busy() || doorBusy,
    write: async (id, rgb, seconds, stillWanted) => {
        if (!stillWanted()) return false;
        const reply = await set(id, rgb, seconds, true);
        return reply.ok;
    },
    restore: async id => { if (laneOwns(id) || turnOwns(id)) return true; return restoreCabinLamp(id); }
});
const lca = new LaneChangeLights({
    log: log,
    blocked: () => !tasu || !avail || !!task || stopFlag || !!pdc.inFlight || doorBusy,
    write: async (id, rgb, seconds, stillWanted) => {
        if (!stillWanted()) return;
        const reply = await set(id, seconds > 0 ? rgb : dim(rgb, 1), Math.max(2, seconds), true);
        if (reply.ok && seconds) log('LCA lamp ' + id + ' ' + hexs(rgb));
        return reply.ok;
    },
    restore: restoreCabinLamp
});
// Only read the mirror state while a fresh engine-running sample is present.
let engineRpmAt = null, engineRpm = 0;
function engineSample(value) {
    const raw = value && value.actualValueRPMEngineCrankshaft;
    engineRpm = typeof raw === 'number' && raw > 0 && raw < 65535 ? raw * 0.25 : 0;
    engineRpmAt = engineRpm > 0 ? Date.now() : null;
}
function engineRunning() {
    return engineRpmAt !== null && engineRpm > 0 && Date.now() - engineRpmAt < 2500;
}
const lcaReader = new BdcLcaReader({
    now: Date.now,
    wanted: () => !process.env.KER_AMBIENT_FAKE && lca.enabled && !!tasu && avail && !stopFlag && engineRunning(),
    canRead: () => !task && !pdc.inFlight && !lca.inFlight && !cabinRefresh && !doorBusy,
    read: guard => tasu.request(BDC, 0x22, [0xD3, 0x47], 1000, guard),
    publish: sides => lca.receiveSides(sides, 'BDC D347'),
    clear: () => lca.availability(false),
    log: log
});
// Door alerts are supplemental and opt-in. Never issue a vehicle locking command.
const doorIds = {frontLeft:[13,14,11,12],frontRight:[2,3,1,8],rearLeft:[16,17,15,18],rearRight:[5,6,4,7]};
let doorOpen = {}, doorAvailable = false, doorBusy = false, doorAnchor = 0;
const doorApplied = new Map();
function receiveDoors(raw) {
    const sample = doorSample(raw);
    if (!sample) return;
    const wasOpen = Object.values(doorOpen).some(Boolean);
    Object.assign(doorOpen, sample); doorAvailable = true;
    if (!wasOpen && Object.values(doorOpen).some(Boolean)) doorAnchor = Date.now();
    log('Doors ' + JSON.stringify(doorOpen)); push();
}
async function doorTick() {
    if (!tasu || !avail || task || stopFlag || turnDir || lca.busy() || pdc.inFlight || pdc.applied.size || cabinRefresh || lcaReader.pending || doorBusy) return;
    const wanted = new Set();
    if (config.features.door && doorAvailable) Object.keys(doorIds).forEach(key => { if (doorOpen[key]) doorIds[key].forEach(id => wanted.add(id)); });
    const release = Array.from(doorApplied.keys()).find(id => !wanted.has(id));
    const levels = [1, 25, 60, 100, 60, 25];
    const level = levels[Math.floor(Math.max(0, Date.now()-doorAnchor)/1600)%levels.length];
    const change = Array.from(wanted).find(id => !doorApplied.has(id) || doorApplied.get(id).level !== level || Date.now()-doorApplied.get(id).at > 4000);
    if (release === undefined && change === undefined) return;
    doorBusy = true;
    try {
        if (release !== undefined) { if (await restoreCabinLamp(release)) doorApplied.delete(release); }
        else {
            const r = await set(change, dim([254,0,0],level), 6, true);
            if (r.ok) doorApplied.set(change,{level:level,at:Date.now()});
        }
    } catch(e) { log('Door lamp: ' + e.message); }
    finally { doorBusy = false; }
}
function setFeature(name, on) {
    const previous = config.features[name];
    config.features[name] = on;
    if (!saveConfig()) {
        config.features[name] = previous;
        // OFF must still stop the live function if the disk is unavailable.
        if (!on && name !== 'door') (name === 'pdc' ? pdc : lca).enable(false);
        if (!on && name === 'door') config.features.door = false;
        result(name + ' setting save failed');
        return;
    }
    if (name !== 'door') (name === 'pdc' ? pdc : lca).enable(on);
    else doorTick();
    if (name === 'lca') lcaReader.tick();
    log(name + ' setting ' + (on ? 'on' : 'off'));
    push();
}
pdc.enable(config.features.pdc);
lca.enable(config.features.lca);
setInterval(() => { lca.tick(); pdc.tick(); doorTick(); lcaReader.tick(); }, 150);
// Refresh only successful, explicitly applied session colors, well before the 254 s expiry.
// No high-frequency retries: a refused refresh drops the override instead of flooding the BDC.
setInterval(async () => {
    if (!tasu || !avail || !engineRunning() || task || stopFlag || turnDir || pdc.inFlight || lca.inFlight || cabinRefresh || lcaReader.pending || doorBusy) return;
    const item = Array.from(cabinOverrides.entries()).find(([id, v]) => !laneOwns(id) && !pdc.applied.has(id) && !doorApplied.has(id) && v.refreshAt <= Date.now());
    if (!item) return;
    const id = item[0], entry = item[1];
    cabinRefresh = true;
    try {
        const reply = await set(id, entry.rgb, 254, true);
        if (cabinOverrides.get(id) !== entry) return;
        if (reply.ok) { entry.until = Date.now() + 254000; entry.refreshAt = Date.now() + 180000; entry.needsRestore = false; }
        else { entry.needsRestore = true; entry.refreshAt = Date.now() + 10000; }
        log('Cabin refresh ID ' + id + ': ' + reply.text + ' ' + reply.ms + ' ms');
    } catch (e) { if (cabinOverrides.get(id) === entry) { entry.needsRestore = true; entry.refreshAt = Date.now() + 10000; } log('Cabin refresh failed: ' + e.message); }
    finally { cabinRefresh = false; }
}, 2000);

/* ------------------------------------------------------------------ control socket */
const clients = new Set();
function status() {
    return {
        ev: 'status', version: VERSION, link: linkState, session: session, did: hexs(did),
        task: task, now: now, lines: lines,
        answered: Array.from(answered).sort((a, b) => a - b),
        turn: { enabled: turnEnabled, dir: turnDir },
        pdc: pdc.status(),
        lca: Object.assign({}, lca.status(), { diagnostic: lcaReader.status(), engineRunning: engineRunning() }),
        door: { enabled:config.features.door, available:doorAvailable, open:doorOpen },
        zoneTest: lastZoneTest,
        sceneResult: sceneResult,
        config: {
            zones: { upper: config.zones.upper.slice(), lower: config.zones.lower.slice() },
            slots: config.slots.map((s) => s.slice()),
            cabin: config.cabin,
            scenes: config.scenes,
            features: config.features
        }
    };
}
function push() { if (!clients.size) return; const s = JSON.stringify(status()) + '\n'; clients.forEach((c) => { try { if (c._lastStatus !== s) { c._lastStatus = s; c.write(s); } } catch (e) {} }); }
function command(m) {
    const id = Math.max(0, Math.min(31, m.id | 0));
    if (m.cmd === 'light') run('light', () => light(id, m.color, m.sec, !!m.alone));
    else if (m.cmd === 'rgb') run('rgb', () => lightRgb(id, m.rgb, m.sec, m.alone !== false));
    else if (m.cmd === 'zone') run('zone', () => applyZone(m.zone, m.rgb, m.sec));
    else if (m.cmd === 'slotSave') saveSlot(m.idx, m.rgb);
    else if (m.cmd === 'scene') {
        const colors = cabinColors(m.colors);
        if (Object.keys(colors).length) {
            if (task) { sceneResult = { id: m.id || null, ok: false }; push(); }
            else run('cabin', async () => {
                let ok = false;
                try { ok = await applyCabin(colors); }
                finally { sceneResult = { id: m.id || null, ok: !!ok }; }
            });
        }
    } else if ((m.cmd === 'sceneSave' || m.cmd === 'sceneLoad' || m.cmd === 'sceneDelete') &&
        Number.isInteger(m.idx) && m.idx >= 0 && m.idx < config.scenes.length) {
        if (m.cmd === 'sceneSave' || m.cmd === 'sceneDelete') {
            if (task) { result('Scene ' + (m.idx + 1) + ' busy'); return; }
            const previous = config.scenes[m.idx];
            const deleting = m.cmd === 'sceneDelete';
            config.scenes[m.idx] = deleting ? null : cabinColors(config.cabin);
            const saved = saveConfig();
            if (!saved) config.scenes[m.idx] = previous;
            result('Scene ' + (m.idx + 1) + (deleting ? (saved ? ' deleted' : ' delete failed') : (saved ? ' saved' : ' save failed')));
        } else if (config.scenes[m.idx]) {
            run('cabin', () => applyCabin(config.scenes[m.idx]));
        }
    }
    else if (m.cmd === 'sweep') run('sweep', () => sweep(Math.max(0, m.from | 0), Math.min(31, m.to == null ? 31 : m.to | 0), Math.max(1, Math.min(10, m.sec || 3)), m.color));
    else if (m.cmd === 'speed') run('speed', () => speed(id, Math.max(2, Math.min(60, m.n || 20))));
    else if (m.cmd === 'colours') run('colours', () => colours(id, Math.max(300, Math.min(5000, Math.max(2500, m.gap || 2500)))));
    else if (m.cmd === 'blink') run('blink', () => blink(id, Math.max(2, Math.min(30, m.n || 10))));
    else if (m.cmd === 'fast') run('fast', () => fast(id, Math.max(2, Math.min(60, m.n || 20))));
    else if (m.cmd === 'probe') run('probe', probe);
    else if (m.cmd === 'turn') setTurnEnabled(m.on);
    else if (m.cmd === 'pdc' && typeof m.on === 'boolean') setFeature('pdc', m.on);
    else if (m.cmd === 'lca' && typeof m.on === 'boolean') setFeature('lca', m.on);
    else if (m.cmd === 'door' && typeof m.on === 'boolean') setFeature('door', m.on);
    else if (m.cmd === 'fakeDoor' && process.env.KER_AMBIENT_FAKE) receiveDoors(m.v);
    else if (m.cmd === 'zoneTest' && CABIN_KEYS.includes(m.zone)) run('zone test', () => testCabinZone(m.zone));
    else if (m.cmd === 'effectTest' && ['solid', 'fade', 'rainbow'].includes(m.effect)) {
        const zones = (Array.isArray(m.zones) ? m.zones : [m.zone]).filter(key => CABIN_KEYS.includes(key));
        if (zones.length) run('effect test', () => testCabinZone(zones, m.effect, cleanRgb(m.rgb, 254)));
    }
    else if (m.cmd === 'fakePdc' && process.env.KER_AMBIENT_FAKE) { pdc.setActive(true, {fake:true}); pdc.receive(m.source, m.v); }
    else if (m.cmd === 'fakeLca' && process.env.KER_AMBIENT_FAKE) lca.receive(m.v);
    else if (m.cmd === 'fakeLcaAvailability' && process.env.KER_AMBIENT_FAKE) lca.availability(!!m.on);
    else if (m.cmd === 'fakeIndicators' && process.env.KER_AMBIENT_FAKE) onIndicators(m.v);
    else if (m.cmd === 'stop') {
        stopFlag = true;
        setTurnEnabled(false);
        cabinOverrides.clear();
        setFeature('pdc', false);
        setFeature('lca', false);
        setFeature('door', false);
        doorApplied.clear();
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
    if (!process.env.KER_AMBIENT_FAKE) require('./signals').start([
        { id: 'de.bmw.body.Light', tag: 'Light', names: { Indicators: onIndicators } },
        { id: 'de.bmw.infotainment.vehicle.CDS', tag: 'LCA engine', generateFirst: true,
            available: on => { if (!on) engineSample(null); },
            pollMs: 1000, wanted: () => lca.enabled || cabinOverrides.size > 0,
            names: { statusEngineSpeed2: engineSample } },
        { id: 'de.bmw.dass.ParkDistanceInformation', tag: 'PDC', generateFirst: true, names: {
            FrontDistanceNotificationPDC2: v => pdc.receive('front', v),
            RearDistanceNotificationPDC2: v => pdc.receive('rear', v)
        } },
        { id: 'de.bmw.body.DoorsWindowsRoofMirrors', tag:'Doors', generateFirst:true, available:on=>{if(!on){doorAvailable=false;doorOpen={};}}, names:{CentralLockingSystemAndPanelStatus:receiveDoors} },
        { id: 'de.bmw.dass.parking.PDCFunctions', tag:'PDC function', generateFirst:true, names:{statusFunctionActivePDC:v=>pdc.observeActive(v)} },
        { id: 'de.bmw.infotainment.fasus.FASuS', tag: 'FASuS', generateFirst: true, available:on=>{if(!on)pdc.setActive(false,null);}, names: {
            statusPDCStatusFunction: v => pdc.setActive(pdcActive(v), v),
            statusDistanceSideProtectionLeft: v => pdc.receive('left', v),
            statusDistanceSideProtectionRight: v => pdc.receive('right', v)
        } },
        { id: 'de.bmw.dass.driverassistanceapplications.LateralCollisionAvoidance', tag: 'LCA', generateFirst: true,
            names: {
                lateralCollisionAvoidanceQualifiers: v => lca.observeMirror(v),
                requestWarningSteeringWheelExteriorMirror: v => lca.observeMirror(v)
            } }
    ], log);
});
process.on('SIGTERM', () => {
    stopFlag = true;
    pdc.enable(false);
    lca.enable(false);
    lcaReader.tick();
    ++turnGen; turnDir = null;
    log('stopping');
    pdc.pause().then(() => lca.pause()).then(allOff).catch(() => {}).then(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000);
});
