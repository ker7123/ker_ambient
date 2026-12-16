// SPDX-License-Identifier: MPL-2.0
// ker-ambient 0.8.2: ker7123's own ambient light functions on his G02 X4. Background service from boot (Node 8, root).
//   - Turn signal: front door top line (ID 3 right, 14 left; both for hazards) blinks amber (640 ms, 320 on / 320 off).
//   - Upper / Lower 2-zone RGB control (0..254) with 3 persistent saved slots in /var/opt/ker-ambient/config.json.
//   - Every RGB channel is capped at 254 when sent (255 is lost on the car; 254 works).
//   - 0.7.4: the saved colours go on by themselves once the engine runs; they are kept up through auto start-stop
//     (until P or 5 min without the engine); brightness for the user's colours (day / night with the dipped beam,
//     by scaling the colour or by the command's brightness byte); warnings (turn, blind spot, door) stay at 100%.
//   - 0.7.6: car test 2026-12-14: a light that is on takes a new brightness byte (A, C worked) but ignores a new
//     colour (B: no change). So the turn signal, blind spot and door warnings blink / fade by the brightness byte
//     with the light left on (no gap for the car's own colour), and the user's brightness uses the byte too.
//   - 0.8.1: car test 2026-12-15: the dark half of a blink is 0% (no car colour, fully dark). The BDC goes silent for
//     5-14 s whenever the engine stops at a standstill: afterwards every light is sent again (lights.js resync).
//     An open door's top line blinks red as the turn signal, its other lights stay red.
//
// Control: /dev/shm/ker-ambient/ctl.sock (newline JSON):
//   app -> service {"cmd":"status"}
//                | {"cmd":"light", id, color, sec, alone}
//                | {"cmd":"rgb", id, rgb:[r,g,b], sec, alone}   (capped at 254 per channel)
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
//                | {"cmd":"brightness", day?, night?, nightAuto?, method?:"rgb"|"byte", low?:1|5|10|20} | {"cmd":"brightTest"}
//                | {"cmd":"blinkMode", mode:"level"|"dim"|"off"}
//                | {"cmd":"autoApply", on:true|false}
//                | {"cmd":"testSelect", ids:[...]} (kept in config.json) | {"cmd":"testRun", ids?:[...]} (0.8.0 test menu)
//   service -> app {"ev":"status", version, link, session, did, task, now, lines, answered, turn, config}
'use strict';
const fs = require('fs'), path = require('path'), net = require('net');
const { Tasu, hex, hexs } = require('./tasu');
const { ParkingLights } = require('./pdc');
const { LaneChangeLights, FRONT_UPPER, YELLOW } = require('./lca');
const { BdcLcaReader } = require('./lca-bdc');
const { turnLevel, dim, doorSample, pdcActive } = require('./turn-profile');
const { Lights, IDS } = require('./lights');

const VERSION = '0.8.2';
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
    rev: 4,   // 0.8.1: rev 4 (dark half 0% once); 0.7.6: rev 2 (older ones move to blink 'level' and method 'byte' once); 0.7.8: rev 3 (blink back to 'level' once)
    features: { pdc: false, lca: false, door: false, group: false, liveColor: false, blink: 'level', autoApply: true },
    // 0.7.4: brightness of the user's colours only, in %. method 'rgb' scales the colour, 'byte' sends the
    // command's brightness byte (car test decides which works)
    // 0.7.6: low = the dark half of a warning blink (turn, blind spot) by the brightness byte, in %
    light: { day: 100, night: 40, nightAuto: true, method: 'byte', low: 0 },
    tests: []   // 0.8.0: the tests picked in the centre app's 테스트 tab, in the order picked
};
const LOWS = [0, 1, 5, 10, 20];   // 0.7.7: 0 = dark with the light still on (if the car keeps it ours)
const LEVELS = [10, 25, 40, 60, 80, 100];
function cleanLevel(v, fallback) { const n = Number(v); return isNaN(n) ? fallback : Math.max(10, Math.min(100, Math.round(n))); }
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
let migrated = false;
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
                config.features.group = raw.features.group === true;
                // 0.7.3: a light that is on ignores a new colour (seen on the car: amber stayed on), so every
                // colour change switches the light off first unless liveColor is set. The old 'offFirst' key is ignored.
                config.features.liveColor = raw.features.liveColor === true;
                config.features.blink = ['level', 'dim', 'off'].indexOf(raw.features.blink) >= 0 ? raw.features.blink : 'level';
                config.features.autoApply = raw.features.autoApply !== false;
            }
            if (raw.light) {
                config.light.day = cleanLevel(raw.light.day, 100);
                config.light.night = cleanLevel(raw.light.night, 40);
                config.light.nightAuto = raw.light.nightAuto !== false;
                config.light.method = raw.light.method === 'rgb' ? 'rgb' : 'byte';
                config.light.low = LOWS.indexOf(raw.light.low) >= 0 ? raw.light.low : 0;
            }
            // 0.7.6: the car took the brightness byte (test 2026-12-14): older configs move to it once
            if (!(raw.rev >= 2)) { config.features.blink = 'level'; config.light.method = 'byte'; migrated = true; }
            // 0.7.8: the car test 2026-12-14 picked 'level' (the left button) as the only clearly visible blink;
            // the buttons were tried in turn and 'dim' was left saved, so a rev 2 config goes back to 'level' once
            else if (raw.rev === 2) { config.features.blink = 'level'; migrated = true; }
            // 0.8.1: the car test 2026-12-15 (video) picked 100 / 0%: older configs move to 0% once
            if (!(raw.rev >= 4)) { config.light.low = 0; migrated = true; }
            if (Array.isArray(raw.tests)) config.tests = raw.tests.filter((t) => typeof t === 'string' && t.length < 40).slice(0, 40);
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
if (migrated) { saveConfig(); log('config moved to rev ' + config.rev + ': blink ' + config.features.blink + ', brightness by ' + config.light.method + ', dark half ' + config.light.low + '%'); }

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
    // 0.8.1, test menu only: the BDC's own open-door warning (doors 0x23-0x26), 1-5 s; never 0 s (may mean for ever)
    (sid === 0x2E && d[0] === 0x48 && d[1] === 0x04 && d.length === 4 && d[2] >= 0x23 && d[2] <= 0x26 && d[3] >= 1 && d[3] <= 5) ||
    (sid === 0x22 && d.length === 2) ||
    (sid === 0x10 && d.length === 1 && (d[0] === 0x01 || d[0] === 0x03)) ||
    (sid === 0x3E && d.length === 1 && d[0] === 0x80);
const NRC = { 0x11: 'service not supported', 0x12: 'sub-function not supported', 0x13: 'bad length', 0x21: 'busy',
    0x22: 'conditions not correct', 0x31: 'out of range', 0x33: 'security access denied', 0x7E: 'not in this session',
    0x7F: 'not in this session' };
let tasu = null;
// 0.8.1: the BDC stops answering for 5-14 s when the engine stops at a standstill (log 2026-12-15, every time), and
// our lights may be the car's own colour afterwards. The first answer after a silence sends them all again.
let silentSince = 0;
function heardBdc(r) {
    if (!r || r.verdict === 'SKIPPED') return r;
    if (!r.uds) { if (!silentSince) { silentSince = Date.now() - (r.ms || 0); log('BDC silent'); } }
    else if (silentSince) {
        const s = Math.round((Date.now() - silentSince) / 100) / 10;
        silentSince = 0;
        lights.renewAll('BDC answers again after ' + s + ' s');
    }
    return r;
}
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
async function req(sid, data, ms) {
    if (!ALLOWED(sid, data)) throw new Error('not allowed: ' + hex(sid) + ' ' + hexs(data));
    if (!tasu) throw new Error('no diagnostic link (' + linkState + ')');
    for (let i = 0; i < 100 && !avail; i++) await sleep(300);
    let r = await tasu.request(BDC, sid, data, ms);
    if (/unavailable/i.test(r.verdict)) { await sleep(2000); r = await tasu.request(BDC, sid, data, ms); }
    heardBdc(r);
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
const PALETTE = [['1 red', [254, 0, 0]], ['2 green', [0, 254, 0]], ['3 green 128', [0, 128, 0]], ['4 green+white', [60, 254, 60]],
    ['5 lime', [128, 254, 0]], ['6 yellow', [254, 254, 0]], ['7 cyan', [0, 254, 254]], ['8 blue', [0, 0, 254]],
    ['9 purple', [160, 0, 254]], ['10 orange', [254, 90, 0]], ['11 white', [254, 254, 254]]];
let did = [0xDA, 0x5E];
async function set(id, rgb, sec, on, level, useDid) {
    // every channel 0..254: 255 is lost on the car (green 255 showed as 0, 254 works - checked 2026-12)
    const ch = (v) => Math.max(0, Math.min(254, v | 0));
    // the byte after on/off has always been 100; 0.7.4 sends a lower value for the 'byte' brightness method
    // 0.7.7: 0 is allowed (ambient_config's dark blink: on, black, brightness 0 - not the car's own colour)
    const lv = level === undefined ? 100 : Math.max(0, Math.min(100, level | 0));
    const d = (useDid || did).concat([id & 31, on === false ? 0 : 1, lv, ch(rgb[0]), ch(rgb[1]), ch(rgb[2]), Math.max(0, Math.min(254, sec | 0))]);
    let r = await req(0x2E, d);
    if (!r.ok && (r.nrc === 0x7E || r.nrc === 0x7F || r.nrc === 0x22) && session !== 'extended') {
        if (await extended()) r = await req(0x2E, d);
    }
    if (!r.ok && !useDid && r.nrc === 0x31 && did[0] === 0xDA && id === 1) {
        const other = [0xE3, 0xD1].concat(d.slice(2));
        const r2 = await req(0x2E, other);
        if (r2.ok || r2.nrc !== 0x31) { did = [0xE3, 0xD1]; result('using 2E E3 D1 (DA 5E: ' + r.text + ')'); return r2; }
    }
    if (r.ok && on !== false) answered.add(id);
    if (task) touched.add(id);
    return r;
}

/* ------------------------------------------------------------------ tests & zone control */
let task = null, now = '', stopFlag = false;
let sceneResult = null;
const answered = new Set();
const touched = new Set();   // lights a test changed: the light manager sends their wanted state again afterwards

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

// Raw RGB light (sent as 0..254: set() caps every channel); always off before on.
async function lightRgb(id, rawRgb, sec, alone) {
    const rgb = cleanRgb(rawRgb, 254);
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

/* ------------------------------------------------------------------ the light manager (lights.js) */
const lights = new Lights({
    write: (id, rgb, sec, on, level) => set(id, rgb, sec, on, level).catch((e) => ({ ok: false, text: String(e && e.message || e), ms: 0 })),
    ready: () => !!tasu && avail,
    // the user's colour is kept up (254 s hold, sent again every 3 min) while the car is in use (0.7.4: also
    // through auto start-stop; before, a stopped engine let the colour run out and the car's own came back)
    baseRefreshOk: () => carInUse(),
    log: log
}, { group: config.features.group, offFirst: !config.features.liveColor });

/* ------------------------------------------------------------------ brightness (0.7.4) */
// Only the user's colours follow it; turn signal, blind spot and door warnings are always 100%.
let night = false, dipped = null, dippedSince = 0;
function levelNow() { return config.light.nightAuto && night ? config.light.night : config.light.day; }
function setBaseLight(id, rgb) {
    const lv = levelNow();
    if (config.light.method === 'byte') lights.setBase(id, rgb, lv);
    else lights.setBase(id, lv >= 100 ? rgb : rgb.map((v) => Math.max(v ? 1 : 0, Math.round(v * lv / 100))), 100);
}
// every saved colour again (start, brightness change, day / night)
function applyBase(why) {
    CABIN_KEYS.forEach((key) => CABIN[key].forEach((id) => setBaseLight(id, config.cabin[key])));
    log('base colours ' + levelNow() + '% (' + config.light.method + ', ' + (night ? 'night' : 'day') + '): ' + why);
}
// dipped beam = night: on after 15 s, off after 60 s (tunnels, underpasses); the first sample counts at once
function lightSample(v) {
    const d = v && v.statusDippedBeam;
    const on = d === 'EIN' ? true : d === 'AUS' ? false : null;
    if (on === null || on === dipped) return;
    const first = dipped === null;
    dipped = on; dippedSince = Date.now();
    log('dipped beam ' + (on ? 'on' : 'off'));
    if (first) { night = on; if (lights.base.size) applyBase('first light sample'); push(); }
}
function nightTick() {
    if (dipped === null || dipped === night) return;
    if (Date.now() - dippedSince < (dipped ? 15000 : 60000)) return;
    night = dipped; push();
    if (config.light.nightAuto && config.light.day !== config.light.night && lights.base.size) applyBase(night ? 'night' : 'day');
}
function setBrightness(m) {
    const before = JSON.stringify(config.light);
    if (m.day !== undefined) config.light.day = cleanLevel(m.day, config.light.day);
    if (m.night !== undefined) config.light.night = cleanLevel(m.night, config.light.night);
    if (typeof m.nightAuto === 'boolean') config.light.nightAuto = m.nightAuto;
    if (m.method === 'rgb' || m.method === 'byte') config.light.method = m.method;
    if (LOWS.indexOf(m.low) >= 0) config.light.low = m.low;
    if (JSON.stringify(config.light) === before) return;
    if (!saveConfig()) { result('brightness save failed'); return; }
    if (lights.base.size) applyBase('setting');
    push();
}
// 0.7.7 test, parked, driver door top (ID 14), ideas from ambient_config (idrive7-apps), which the user ran first:
//   D) a new colour while on: once, once more (ambient_config sends every still colour twice, 0.7 s apart), then
//      with a new brightness byte. If the 2nd write takes it, colour changes need no off at all.
//   E) the dark side: 10 / 5 / 1%, then black at brightness 0 with the light ON (ambient_config's dark blink:
//      "black, not the car's own colour"), then a 100 / black blink
//   F) ID 0 on both buses (2E DA 5E and 2E E3 D1): every light, the rear footwells 7 / 18 too?
async function brightnessTest() {
    const A = [254, 90, 0], BLUE = [0, 32, 254], GREEN = [0, 254, 0], BLACK = [0, 0, 0];
    async function wait(ms) { for (let t = 0; t < ms && !stopFlag; t += 100) await sleep(100); }
    async function step(label, rgb, lv, ms, id, useDid) {
        if (stopFlag) return;
        now = label; push();
        const r = await set(id === undefined ? 14 : id, rgb, 10, true, lv, useDid);
        result('bright ' + label + ': ' + r.text);
        await wait(ms);
    }
    await set(14, A, 0, false).catch(() => {});
    await step('D1 주황 100%', A, 100, 2500);
    await step('D2 파랑 (끄지 않고 한 번)', BLUE, 100, 2500);
    await step('D3 파랑 (한 번 더)', BLUE, 100, 2500);
    await step('D4 초록 + 밝기 90%', GREEN, 90, 3000);
    await set(14, A, 0, false).catch(() => {});
    await wait(1000);
    await step('E1 주황 100%', A, 100, 2000);
    await step('E2 주황 10%', A, 10, 2000);
    await step('E3 주황 5%', A, 5, 2000);
    await step('E4 주황 1%', A, 1, 2000);
    await step('E5 주황 0% (켠 채로)', A, 0, 2500);
    await step('E6 검정 0% (켠 채로)', BLACK, 0, 2500);
    if (!stopFlag) {
        now = 'E7 주황 100% ↔ 0% 깜빡임'; push();
        const t0 = Date.now();
        for (let i = 0; i < 12 && !stopFlag; i++) {
            await sleep(Math.max(0, t0 + i * 320 - Date.now()));
            await set(14, A, 2, true, i % 2 === 0 ? 100 : 0);
        }
    }
    await set(14, A, 0, false).catch(() => {});
    await wait(1000);
    // F: every light blue at once, bus 1 then bus 2; then both given back to the car
    IDS.forEach((id) => touched.add(id));
    await step('F1 전체 파랑 (버스 1)', BLUE, 100, 3000, 0, [0xDA, 0x5E]);
    await step('F2 전체 파랑 (버스 2 추가: 뒷좌석 발밑?)', BLUE, 100, 3000, 0, [0xE3, 0xD1]);
    await set(0, BLUE, 0, false, 0, [0xDA, 0x5E]).catch(() => {});
    await set(0, BLUE, 0, false, 0, [0xE3, 0xD1]).catch(() => {});
    now = ''; push();
    result('brightness test ' + (stopFlag ? 'stopped' : 'done') + ': D2/D3/D4 blue or green? E2-E6 lit, dark or car colour? E7 other colour? F2 rear footwells?');
}

// User colours: the base under every special function. Waits until the lights show them (for the centre app).
async function applyCabin(colors) {
    const before = Object.assign({}, config.cabin);
    Object.assign(config.cabin, colors);
    if (!saveConfig()) { config.cabin = before; result('Cabin: config save failed'); return false; }
    const ids = [];
    Object.keys(colors).forEach((key) => CABIN[key].forEach((id) => { setBaseLight(id, colors[key]); ids.push(id); }));
    const t0 = Date.now();
    const r = await lights.settle(ids, 20000);
    result('Cabin: ' + r.ok + '/' + r.total + ' OK (' + (Date.now() - t0) + ' ms)');
    return r.ok === r.total;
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
        lights.invalidate(Array.from(changed));
    }
}

let sceneSeq = 0;
function applyScene(id, colors) {
    const seq = ++sceneSeq;
    stopFlag = false;
    applyCabin(colors).catch((e) => { log('scene: ' + e.message); return false; }).then((ok) => {
        if (seq === sceneSeq || id) { sceneResult = { id: id, ok: !!ok }; push(); }
    });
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
    lights.clearBase();
    ['lca', 'pdc', 'door', 'turn', 'effect'].forEach((o) => lights.clear(o));
    const ids = Array.from(answered);
    for (let i = 0; i < ids.length; i++) await set(ids[i], COLORS.red, 0, false).catch(() => {});
    lights.forget();
    touched.clear();   // already off: nothing to send again
}

function run(name, fn) {
    if (task) { result('busy with ' + task + ', press Stop first'); return; }
    task = name; stopFlag = false; touched.clear(); push();
    lights.pause().then(fn).catch((e) => result(name + ' failed: ' + (e && e.message || e)))
        .then(() => {
            task = null; now = '';
            if (touched.size) lights.invalidate(Array.from(touched));
            touched.clear();
            lights.resume(); push();
        });
}

// Three questions the light design depends on, answered by watching the car (front right door top = ID 3,
// driver door top = ID 14). Each step is shown on the centre screen and written to results.txt.
async function decisionTests() {
    const R = [254, 0, 0], B = [0, 0, 254], G = [0, 128, 0];
    async function step(label, id, rgb, sec, on, waitMs) {
        now = label; push();
        const r = await set(id, rgb, sec, on);
        result(label + ': ' + r.text + ' (' + r.ms + ' ms)');
        for (let t = 0; t < waitMs && !stopFlag; t += 100) await sleep(100);
        return r;
    }
    // A: does a new colour take while the light is on?
    await step('A0 ID3 off', 3, R, 0, false, 500);
    await step('A1 ID3 red', 3, R, 30, true, 3000);
    if (!stopFlag) await step('A2 ID3 blue WITHOUT off (blue? red? stock?)', 3, B, 30, true, 4000);
    if (!stopFlag) await step('A3 ID3 off', 3, B, 0, false, 300);
    if (!stopFlag) await step('A4 ID3 green after off', 3, G, 30, true, 4000);
    if (!stopFlag) await step('A5 ID3 off', 3, G, 0, false, 1500);
    // B: ID 0 = every light but the rear footwells, in one command
    if (!stopFlag) await step('B0 ID0 off', 0, R, 0, false, 500);
    if (!stopFlag) await step('B1 ID0 blue (all at once?)', 0, B, 30, true, 4000);
    if (!stopFlag) await step('B2 ID0 red WITHOUT off (all red?)', 0, R, 30, true, 4000);
    if (!stopFlag) await step('B3 ID0 off', 0, R, 0, false, 300);
    if (!stopFlag) await step('B4 ID0 green after off (all green?)', 0, G, 30, true, 4000);
    if (!stopFlag) await step('B5 ID0 off', 0, G, 0, false, 1500);
    // C: 100% / 1% amber blink on ID 14: does the stock colour show between blinks?
    const late = [];
    if (!stopFlag) {
        now = 'C ID14 amber 100%/1% x10 (stock colour between?)'; push();
        const t0 = Date.now();
        for (let i = 0; i < 20 && !stopFlag; i++) {
            const at = t0 + i * 320;
            await sleep(Math.max(0, at - Date.now()));
            await set(14, i % 2 ? [3, 1, 0] : [254, 90, 0], 2, true);
            late.push(Date.now() - at);
        }
        result('C 100%/1%: each change done ' + Math.min.apply(null, late) + '-' + Math.max.apply(null, late) + ' ms after its time');
        for (let t = 0; t < 1500 && !stopFlag; t += 100) await sleep(100);
    }
    // D: the same with off instead of 1%, to compare
    if (!stopFlag) {
        now = 'D ID14 amber on/OFF x5 (compare with C)'; push();
        const t0 = Date.now();
        for (let i = 0; i < 10 && !stopFlag; i++) {
            await sleep(Math.max(0, t0 + i * 320 - Date.now()));
            await set(14, [254, 90, 0], i % 2 ? 0 : 2, !(i % 2));
        }
    }
    await set(14, R, 0, false).catch(() => {});
    result('decision tests ' + (stopFlag ? 'stopped' : 'done') + ': tell what A2, B1, B2, B4 and C looked like');
}

// 0.7.3: the two ways to blink, one after the other on the driver door top (ID 14), parked.
// 1) on / off: one command per half (the car's own colour may show in the dark half)
// 2) on / off + 1%: the dark half is off, then 1% amber (two commands, so it may lag)
async function blinkTest() {
    const A = [254, 90, 0], LOW = dim(A, 1);
    async function blinks(label, n, lowFn) {
        now = label; push();
        const t0 = Date.now(), late = [];
        for (let i = 0; i < n * 2 && !stopFlag; i++) {
            const at = t0 + i * 320;
            await sleep(Math.max(0, at - Date.now()));
            if (i % 2 === 0) await set(14, A, 2, true); else await lowFn();
            late.push(Date.now() - at);
        }
        await set(14, A, 0, false).catch(() => {});
        if (late.length) result(label + ': each half done ' + Math.min.apply(null, late) + '-' + Math.max.apply(null, late) + ' ms after its time (half = 320 ms)');
        for (let t = 0; t < 2500 && !stopFlag; t += 100) await sleep(100);
    }
    await set(14, A, 0, false).catch(() => {});
    await blinks('1) ID14 on / OFF x6', 6, () => set(14, A, 0, false));
    if (!stopFlag) await blinks('2) ID14 on / off+1% x6', 6, async () => { await set(14, A, 0, false); await set(14, LOW, 2, true); });
    result('blink test ' + (stopFlag ? 'stopped' : 'done') + ': pick 끄기(1) or 1%(2) on the 특수 기능 page');
}

/* ------------------------------------------------------------------ 0.8.0 test menu */
// One test = one thing to watch, on the driver door top (ID 14) unless named, parked. The centre app's 테스트 tab
// lists them by kind; the user picks some (kept in config.tests) and {"cmd":"testRun"} runs the picked ones in order,
// 2 s apart. Each test writes its own line to results.txt ("test <id>: ...") and its last result is in the status.
// Replaces the bundled 차량 결정 시험 (decide) and 추가 시험 (brightTest) buttons; those commands still work.
const T_ID = 14, T_AMBER = [254, 90, 0], T_BLUE = [0, 32, 254], T_BLACK = [0, 0, 0], T_HALF = 320;
async function tWait(ms) { for (let t = 0; t < ms && !stopFlag; t += 100) await sleep(Math.min(100, ms - t)); }
async function tOff(id) { await set(id === undefined ? T_ID : id, T_AMBER, 0, false).catch(() => {}); }
async function tStep(label, rgb, lv, ms) {
    if (stopFlag) return null;
    now = label; push();
    const r = await set(T_ID, rgb, 10, true, lv);
    log('test step ' + label + ': ' + r.text + ' ' + r.ms + ' ms');
    await tWait(ms);
    return r;
}
function spread(a) {
    if (!a.length) return '-';
    const s = a.slice().sort((x, y) => x - y);
    return 'median ' + s[s.length >> 1] + ', max ' + s[s.length - 1];
}
// halves on a fixed 320 ms clock (as the turn signal): how late each command was done
async function tBlinkFixed(label, n, bright, dark) {
    now = label; push();
    const t0 = Date.now(), late = [];
    for (let i = 0; i < n * 2 && !stopFlag; i++) {
        const at = t0 + i * T_HALF;
        await sleep(Math.max(0, at - Date.now()));
        if (i % 2) await dark(); else await bright();
        late.push(Date.now() - at);
    }
    return 'done after its time: ' + spread(late) + ' ms (half = ' + T_HALF + ' ms)';
}
const tBright = (lv) => () => set(T_ID, T_AMBER, 2, true, lv);
async function tBlinkPrep() { await tOff(); await tWait(300); }
async function tRestore(twice) {
    await tOff(); await tWait(250);
    await tStep('기준: 파랑 100% (내 색 대신)', T_BLUE, 100, 2000);
    await tOff(); await tWait(250);
    const s = await tBlinkFixed('주황 깜빡임 3번 (밝기 값)', 3, tBright(100), tBright(config.light.low));
    await tOff(); await tWait(250);
    now = '파랑으로 복귀' + (twice ? ' (0.7초 뒤 한 번 더)' : ' (한 번)'); push();
    const r1 = await set(T_ID, T_BLUE, 10, true, 100);
    let r2 = null;
    if (twice) { await tWait(700); r2 = await set(T_ID, T_BLUE, 10, true, 100); }
    now = '보기: 파랑으로 남는지, 순정 색이 끼어드는지'; push();
    await tWait(5000);
    return 'blink ' + s + '; back ' + r1.text + ' ' + r1.ms + ' ms' + (r2 ? ', again ' + r2.text + ' ' + r2.ms + ' ms' : '') + ' - blue stayed?';
}
// 0.8.1: the BDC's own open-door warning, one command and the BDC moves the door's lights itself (2E 48 04 <mode> <s>;
// modes as in BMW's BDC_G05 description, found by ambient_config, MIT). The door itself need not be open. Our colours
// on that door are given back first (they would cover it); 4 s, renewed once after 3 s, ends by itself. Only in P.
const CAR_DOOR = { frontLeft: 0x23, rearLeft: 0x24, frontRight: 0x25, rearRight: 0x26 };
async function tCarDoor(key, name) {
    if (gearPos !== 'P') return 'not sent: only in P (gear ' + (gearPos || '?') + ')';
    for (const id of doorIds[key]) { if (stopFlag) return 'not sent'; await tOff(id); }
    await tWait(500);
    const out = [];
    for (let i = 0; i < 2 && !stopFlag && gearPos === 'P'; i++) {
        now = '차 내장 경고 · ' + name + ' (부드러운 빨강? 다른 동작?)'; push();
        const r = await req(0x2E, [0x48, 0x04, CAR_DOOR[key], 4]);
        out.push(r.text + ' ' + r.ms + ' ms');
        if (!r.ok) break;
        await tWait(i ? 5000 : 3000);
    }
    return 'BDC door warning ' + out.join(', ') + ' - smooth red on this door?';
}
const TESTS = {
    carDoorFL: () => tCarDoor('frontLeft', '운전석 문'),
    carDoorFR: () => tCarDoor('frontRight', '조수석 문'),
    carDoorRL: () => tCarDoor('rearLeft', '왼쪽 뒷문'),
    carDoorRR: () => tCarDoor('rearRight', '오른쪽 뒷문'),
    doorFade: async () => {
        await tBlinkPrep();
        await tOff(); await tWait(250);
        return tBlinkFixed('문 열림 빨강 100↔' + config.light.low + '% · 0.64초 박자 8번', 8, () => set(T_ID, DOOR_RED, 5, true, 100), () => set(T_ID, DOOR_RED, 5, true, config.light.low));
    },
    blinkLevel: async () => { await tBlinkPrep(); return tBlinkFixed('밝기 값 100↔' + config.light.low + '% · 0.64초 박자 8번', 8, tBright(100), tBright(config.light.low)); },
    // the new way: the next command goes out as soon as the BDC answered the last one (never before 320 ms)
    blinkPaced: async () => {
        await tBlinkPrep();
        now = '밝기 값 100↔' + config.light.low + '% · 응답 오면 다음 명령 16번'; push();
        const halves = [], reply = [];
        for (let i = 0; i < 16 && !stopFlag; i++) {
            const h0 = Date.now();
            const r = await set(T_ID, T_AMBER, 2, true, i % 2 ? config.light.low : 100);
            reply.push(r.ms);
            const took = Date.now() - h0;
            if (took < T_HALF) await sleep(T_HALF - took);
            halves.push(Math.max(took, T_HALF));
        }
        return 'reply ' + spread(reply) + ' ms; half ' + spread(halves) + ' ms (car 320)';
    },
    blinkZero: async () => { await tBlinkPrep(); return tBlinkFixed('밝기 값 100↔0% · 8번', 8, tBright(100), tBright(0)); },
    blinkOff: async () => { await tBlinkPrep(); return tBlinkFixed('켜기 / 끄기 · 8번', 8, tBright(100), () => set(T_ID, T_AMBER, 0, false)); },
    blinkDim: async () => {
        await tBlinkPrep();
        return tBlinkFixed('끄고 1% 색 · 8번', 8, tBright(100), async () => { await set(T_ID, T_AMBER, 0, false); await set(T_ID, dim(T_AMBER, 1), 2, true); });
    },
    colorLive: async () => {
        await tOff(); await tWait(300);
        await tStep('주황 100%', T_AMBER, 100, 2500);
        const r = await tStep('끄지 않고 파랑 (파랑? 주황 그대로?)', T_BLUE, 100, 4000);
        return 'blue while on: ' + (r ? r.text : '-') + ' - blue or still amber?';
    },
    colorTwice: async () => {
        await tOff(); await tWait(300);
        await tStep('주황 100%', T_AMBER, 100, 2500);
        await tStep('끄지 않고 파랑', T_BLUE, 100, 700);
        const r = await tStep('파랑 한 번 더 (0.7초 뒤)', T_BLUE, 100, 4000);
        return 'blue twice: ' + (r ? r.text : '-') + ' - blue after the 2nd?';
    },
    colorOffFirst: async () => {
        await tOff(); await tWait(300);
        await tStep('주황 100%', T_AMBER, 100, 2500);
        now = '끄기 → 0.25초 → 파랑'; push();
        await tOff(); await tWait(250);
        const r = await tStep('파랑 (끈 뒤)', T_BLUE, 100, 4000);
        return 'blue after off: ' + (r ? r.text : '-') + ' - car colour in the gap?';
    },
    // 0.8.1: which yellow is clearly not the turn signal's orange (and not greenish)?
    lcaYellow: async () => {
        const list = [['깜빡이 주황', T_AMBER], ['노랑 1 (0.8.1 측후방)', [254, 190, 0]], ['노랑 2 (더 주황 쪽)', [254, 150, 0]], ['노랑 3 (지금 측후방)', YELLOW]];
        for (const [name, rgb] of list) { if (stopFlag) break; await tOff(); await tWait(250); await tStep(name + ' ' + rgb.join(','), rgb, 100, 3000); }
        return 'amber, yellow 1 / 2 / 3 - which one?';
    },
    brightSteps: async () => {
        await tOff(); await tWait(300);
        for (const lv of [100, 10, 5, 1, 0]) await tStep('주황 ' + lv + '% (켠 채로)', T_AMBER, lv, 2000);
        return '100/10/5/1/0% - which were visible, any car colour?';
    },
    brightBlack: async () => {
        await tOff(); await tWait(300);
        await tStep('주황 100%', T_AMBER, 100, 2000);
        await tStep('검정 0% (켠 채로)', T_BLACK, 0, 3000);
        await tStep('주황 100%', T_AMBER, 100, 2000);
        return 'black 0% - dark or car colour?';
    },
    restoreOnce: () => tRestore(false),
    restoreTwice: () => tRestore(true),
    allBus1: async () => {
        IDS.forEach((id) => touched.add(id));
        await tStep('ID 0 전체 파랑 · 버스 1', T_BLUE, 100, 0);
        await set(0, T_BLUE, 10, true, 100, [0xDA, 0x5E]).catch(() => {});
        await tWait(4000);
        await set(0, T_BLUE, 0, false, 0, [0xDA, 0x5E]).catch(() => {});
        return 'ID 0 bus 1 - which lights went blue?';
    },
    allBus2: async () => {
        IDS.forEach((id) => touched.add(id));
        now = 'ID 0 전체 파랑 · 버스 1 + 버스 2 (뒷좌석 발밑?)'; push();
        await set(0, T_BLUE, 10, true, 100, [0xDA, 0x5E]).catch(() => {});
        const r = await set(0, T_BLUE, 10, true, 100, [0xE3, 0xD1]).catch((e) => ({ text: String(e.message || e) }));
        await tWait(4000);
        await set(0, T_BLUE, 0, false, 0, [0xDA, 0x5E]).catch(() => {});
        await set(0, T_BLUE, 0, false, 0, [0xE3, 0xD1]).catch(() => {});
        return 'bus 2: ' + r.text + ' - rear footwells (7, 18) blue too?';
    },
    probe: async () => { await probe(); return 'see the lines above'; },
    zones: async () => {
        for (const key of CABIN_KEYS) { if (stopFlag) break; now = '영역 점등: ' + key; push(); await testCabinZone(key); }
        return '9 zones in turn' + (lastZoneTest ? ', last ' + lastZoneTest.ok + '/' + lastZoneTest.total : '');
    },
    speed: async () => { await speed(T_ID, 20); return 'see the speed line'; }
};
let testRun = null;
const testResults = {};
function selectTests(ids) {
    config.tests = (Array.isArray(ids) ? ids : []).filter((t, i, a) => TESTS[t] && a.indexOf(t) === i).slice(0, 40);
    saveConfig(); push();
}
function runTests(ids) {
    const list = (Array.isArray(ids) ? ids : config.tests).filter((t) => TESTS[t]);
    if (!list.length) { result('test menu: nothing picked'); return; }
    run('tests', async () => {
        for (let i = 0; i < list.length && !stopFlag; i++) {
            testRun = { idx: i, total: list.length, id: list[i] }; push();
            const t0 = Date.now();
            let text;
            try { text = (await TESTS[list[i]]()) || 'done'; } catch (e) { text = 'failed: ' + (e && e.message || e); }
            await tOff();
            if (stopFlag) text += ' (stopped)';
            testResults[list[i]] = { text: text, at: Date.now() };
            result('test ' + list[i] + ': ' + text + ' (' + Math.round((Date.now() - t0) / 1000) + ' s)');
            if (i < list.length - 1) await tWait(2000);
        }
        testRun = null;
    });
}

async function probe() {
    const s = await req(0x22, [0xF1, 0x86]).catch((e) => ({ text: String(e.message || e) }));
    result('BDC session read: ' + s.text + (s.ok ? ' (' + hexs(s.uds.slice(3)) + ')' : ''));
    const a = await req(0x22, [0xD5, 0xD3]).catch((e) => ({ text: String(e.message || e) }));
    result('BDC ambient status: ' + a.text + (a.ok ? ' (' + hexs(a.uds.slice(3)) + ')' : ''));
}

/* ------------------------------------------------------------------ turn signal */
// The front door top line blinks amber 100% / 1% with the car's 640 ms turn signal. 1% (not off) is meant to keep
// the light from going back to the car's own colour between blinks (still to be confirmed on the car).
const TURN_IDS = { right: [FRONT_UPPER.right], left: [FRONT_UPPER.left], both: [FRONT_UPPER.right, FRONT_UPPER.left] };
const AMBER = [254, 90, 0];
const WARN_HOLD = 5;   // 0.8.1: s (was 2): a slow reply or a read in between no longer lets the car's own colour in
const TURN_FILE = path.join(STATE, 'turn');
let turnEnabled = true;
try { turnEnabled = fs.readFileSync(TURN_FILE, 'utf8').trim() !== '0'; } catch (e) {}
let turnDir = null, turnAnchor = 0, turnTimer = null;
function setTurnEnabled(on) {
    turnEnabled = !!on;
    try { fs.writeFileSync(TURN_FILE, turnEnabled ? '1\n' : '0\n'); } catch (e) {}
    log('turn signal light ' + (turnEnabled ? 'on' : 'off'));
    if (!turnEnabled && turnDir) turnStop();
    push();
}
// 0.8.2: the car gives every light back to its own colour the moment the turn signal starts (car check 2026-12-16),
// whether we blink or not: all of them again at the start, and once more after the end in case it does so there too.
let indicatorDir = null, indicatorTimer = null;
function indicatorChanged(dir) {
    if (dir === indicatorDir) return;
    indicatorDir = dir;
    if (indicatorTimer) { clearTimeout(indicatorTimer); indicatorTimer = null; }
    if (task) return;
    if (dir) lights.renewAll('turn signal ' + dir);
    else indicatorTimer = setTimeout(() => { indicatorTimer = null; if (!task) lights.renewAll('turn signal ended'); }, 2000);
}
function onIndicators(v) {
    if (!v || typeof v !== 'object') return;
    const d = String(v.statusIndicateDirection || ''), st = String(v.statusIndicateDirectionStop || '');
    const dir = /RECHTS_EIN/.test(d) ? 'right' : /LINKS_EIN/.test(d) ? 'left' : /BEIDE_BLINKER_EIN/.test(d) ? 'both' : null;
    lca.setIndicator(dir);
    indicatorChanged(dir);
    if (!dir) { if (turnDir) { log('turn signal off'); turnStop(); } return; }
    if (!turnEnabled || !tasu) return;
    if (dir !== turnDir) { log('turn signal ' + dir + ' (' + st + ')'); turnStart(dir); }
    else if (/NEUEN_BLINKTAKT|SYNCHRONISATION/.test(st)) { turnAnchor = Date.now(); turnPhase(); }
}
// one phase: say what the lights want now, then wake at the next phase edge
function turnPhase() {
    if (turnTimer) { clearTimeout(turnTimer); turnTimer = null; }
    if (!turnDir) return;
    const elapsed = Math.max(0, Date.now() - turnAnchor);
    // dark half: 'level' (0.7.6) = amber stays on, brightness byte to the low level (no gap for the car's colour),
    // 'off' = switch the light off (the car's own colour may show), 'dim' = off, then 1% amber by colour
    const bright = turnLevel(elapsed) === 100;
    const mode = config.features.blink;
    TURN_IDS[turnDir].forEach((id) => {
        // 0.8.1: the first flash is bright whatever the phase: dark (0%) until the amber is on would only delay it
        if (bright || (mode === 'level' && !lights.shows(id, AMBER))) lights.want('turn', id, AMBER, WARN_HOLD, 100);
        else if (mode === 'level') lights.want('turn', id, AMBER, WARN_HOLD, config.light.low);
        else lights.want('turn', id, mode === 'dim' ? dim(AMBER, 1) : null, WARN_HOLD);
    });
    turnTimer = setTimeout(turnPhase, Math.max(10, 320 - elapsed % 320));
}
function turnStart(dir) {
    if (turnDir) TURN_IDS[turnDir].filter((id) => TURN_IDS[dir].indexOf(id) < 0).forEach((id) => lights.clear('turn', id));
    turnDir = dir; turnAnchor = Date.now(); push();
    turnPhase();
}
function turnStop() {
    if (turnTimer) { clearTimeout(turnTimer); turnTimer = null; }
    turnDir = null; push();
    lights.clear('turn');
}

/* ------------------------------------------------------------------ PDC, LCA, doors: they only say what they want */
const specialsBlocked = () => !tasu || !avail || !!task || stopFlag;
const pdc = new ParkingLights({
    log: log,
    blocked: specialsBlocked,
    write: async (id, rgb, seconds, stillWanted) => {
        if (!stillWanted()) return false;
        lights.want('pdc', id, rgb, Math.max(2, seconds));
        return true;
    },
    restore: async id => { lights.clear('pdc', id); return true; }
});
const lca = new LaneChangeLights({
    log: log,
    blocked: specialsBlocked,
    write: async (id, rgb, seconds, stillWanted) => {
        if (!stillWanted()) return false;
        if (seconds) log('LCA lamp ' + id + ' ' + hexs(rgb));
        // blink dark phase as the turn signal (0.7.6: same colour, low brightness byte)
        if (seconds > 0) lights.want('lca', id, rgb, WARN_HOLD, 100);
        else if (config.features.blink === 'level') lights.want('lca', id, rgb, WARN_HOLD, config.light.low);
        else lights.want('lca', id, config.features.blink === 'dim' ? dim(rgb, 1) : null, WARN_HOLD);
        return true;
    },
    restore: async id => { lights.clear('lca', id); return true; }
});
// Only read the mirror state while a fresh engine-running sample is present.
let engineRpmAt = null, engineRpm = 0;
let lastRunAt = 0, engineStopped = false;
function engineSample(value) {
    const raw = value && value.actualValueRPMEngineCrankshaft;
    engineRpm = typeof raw === 'number' && raw > 0 && raw < 65535 ? raw * 0.25 : 0;
    engineRpmAt = engineRpm > 0 ? Date.now() : null;
    if (raw === 0) engineStopped = true;
    if (engineRpm > 0) {
        lastRunAt = Date.now();
        if (engineStopped) { engineStopped = false; lights.renewAll('engine started again'); }
    }
}
let fakeEngine = false;   // test stand-in only (KER_AMBIENT_FAKE)
function engineRunning() {
    if (process.env.KER_AMBIENT_FAKE && fakeEngine) return true;
    return engineRpmAt !== null && engineRpm > 0 && Date.now() - engineRpmAt < 2500;
}
// 0.7.4: engine running, or stopped by auto start-stop: ran in the last 5 min and not in P
function carInUse() {
    if (engineRunning()) return true;
    return !!lastRunAt && Date.now() - lastRunAt < 300000 && gearPos !== 'P';
}
// D347 reads share the serial link with the light writes: they go in when no light waits, else at most every 1.2 s.
const lcaReader = new BdcLcaReader({
    now: Date.now,
    wanted: () => !process.env.KER_AMBIENT_FAKE && lca.enabled && !!tasu && avail && !stopFlag && carInUse() &&
        !(gearPos === 'P' && doorShown.size),   // 0.8.1: parked with a door open: the link is for the door's fade
    canRead: () => !task && lights.readAllowed(),
    read: () => { lights.markRead(); return tasu.request(BDC, 0x22, [0xD3, 0x47], 1000, () => !task && !stopFlag).then(heardBdc); },
    publish: sides => lca.receiveSides(sides, 'BDC D347'),
    clear: () => lca.availability(false),
    log: log
});
// Door alerts are supplemental and opt-in. Never issue a vehicle locking command.
// An open door: its top line blinks red as the turn signal (100% / dark, 640 ms a round), its other three lights stay red.
// 0.8.2: was a soft fade (0.8.1), too slow on the car and too coarse when faster (one command takes 200-300 ms).
// The level is always the one of this moment, nothing queues up behind a slow reply. More doors share the commands,
// so their round is longer: each top line needs one command in each half.
const doorIds = { frontLeft: [13, 14, 11, 12], frontRight: [2, 3, 1, 8], rearLeft: [16, 17, 15, 18], rearRight: [5, 6, 4, 7] };
const DOOR_TOP = { frontLeft: 14, frontRight: 3, rearLeft: 17, rearRight: 6 };
const DOOR_RED = [254, 0, 0], DOOR_STEADY_HOLD = 20, DOOR_NEXT_MS = 500;
const DOOR_ROUND = [0, 640, 1280, 1920, 2560];   // ms a round, by the number of open doors
let doorOpen = {}, doorAvailable = false, doorAnchor = 0, doorNextAt = 0;
function doorLevel(t, round) { return t % round < round / 2 ? 100 : config.light.low; }
const doorShown = new Set();
function receiveDoors(raw) {
    const sample = doorSample(raw);
    if (!sample) return;
    const before = JSON.stringify(doorOpen);
    Object.assign(doorOpen, sample); doorAvailable = true;
    if (JSON.stringify(doorOpen) !== before) { log('Doors ' + JSON.stringify(doorOpen)); push(); }   // the car repeats it all the time
    doorTick();
}
function doorTick() {
    const wanted = new Set(), tops = [];
    if (config.features.door && doorAvailable && !stopFlag) Object.keys(doorIds).forEach(key => {
        if (doorOpen[key]) { tops.push(DOOR_TOP[key]); doorIds[key].forEach(id => wanted.add(id)); }
    });
    Array.from(doorShown).forEach((id) => { if (!wanted.has(id)) { lights.clear('door', id); doorShown.delete(id); } });
    if (!wanted.size) return;
    const now = Date.now();
    const want = (id, hold, lv) => { lights.want('door', id, DOOR_RED, hold, lv); doorShown.add(id); };
    // top lines first and bright (the quick reaction), then they blink; the other lights come in one by one in between
    tops.forEach((id) => { if (!doorShown.has(id)) { doorAnchor = 0; want(id, WARN_HOLD, 100); } });
    const ours = (ids) => ids.filter((id) => lights.owner(id) === 'door');   // a blind spot warning keeps its light
    if (!ours(tops).every((id) => lights.shows(id, DOOR_RED))) return;
    if (!doorAnchor) { doorAnchor = now; doorNextAt = now + DOOR_NEXT_MS; }
    const next = Array.from(wanted).find((id) => !doorShown.has(id));
    if (next !== undefined && now >= doorNextAt) { want(next, DOOR_STEADY_HOLD, 100); doorNextAt = now + DOOR_NEXT_MS; }
    const level = doorLevel(now - doorAnchor, DOOR_ROUND[tops.length]);
    tops.forEach((id) => want(id, WARN_HOLD, level));
}
setInterval(() => { if (doorShown.size) doorTick(); }, 40);
function setFeature(name, on) {
    const previous = config.features[name];
    config.features[name] = on;
    if (!saveConfig()) {
        config.features[name] = previous;
        // OFF must still stop the live function if the disk is unavailable.
        if (!on && (name === 'pdc' || name === 'lca')) (name === 'pdc' ? pdc : lca).enable(false);
        if (!on && name === 'door') config.features.door = false;
        result(name + ' setting save failed');
    }
    if (name === 'pdc' || name === 'lca') (name === 'pdc' ? pdc : lca).enable(config.features[name]);
    if (name === 'door') doorTick();
    if (name === 'lca') lcaReader.tick();
    if (name === 'group') lights.opt.group = config.features.group;
    if (name === 'liveColor') lights.opt.offFirst = !config.features.liveColor;
    log(name + ' setting ' + (typeof config.features[name] === 'string' ? config.features[name] : config.features[name] ? 'on' : 'off'));
    push();
}
// 0.7.3: PDC colours only with the engine running and the gearbox not in P (after parking the PDC lights stayed on).
// Gear: Powertrain.dataDisplayGearboxSecure dummy4 (P R N D), as in ker-cluster. Unknown gear does not block.
let gearPos = null;
function gearSample(v) {
    const raw = v && v.dummy4;
    const names = { 1: 'P', 2: 'R', 3: 'N', 4: 'D' };
    const pos = typeof raw === 'number' ? names[raw] : typeof raw === 'string' ? (['P', 'R', 'N', 'D'].indexOf(raw) >= 0 ? raw : null) : null;
    if (pos && pos !== gearPos) { gearPos = pos; log('gear ' + pos); push(); }
}
function pdcAllowed() { return carInUse() && gearPos !== 'P'; }
pdc.enable(config.features.pdc);
lca.enable(config.features.lca);
// 0.7.4: the saved colours go on by themselves the first time the engine runs after the service starts
let baseStarted = false;
function autoApplyTick() {
    if (baseStarted || !config.features.autoApply || task || !tasu || !avail || !engineRunning()) return;
    baseStarted = true;
    if (!lights.base.size) applyBase('engine running, saved colours');
}
setInterval(() => { lca.tick(); pdc.setAllowed(pdcAllowed()); pdc.tick(); doorTick(); lcaReader.tick(); nightTick(); autoApplyTick(); }, 150);
// the user's colours are refreshed by the light manager (lights.js) before their 254 s hold ends
setInterval(() => lights.kick(), 1000);

/* ------------------------------------------------------------------ control socket */
const clients = new Set();
function status() {
    return {
        ev: 'status', version: VERSION, link: linkState, session: session, did: hexs(did),
        task: task, now: now, lines: lines,
        answered: Array.from(answered).sort((a, b) => a - b),
        turn: { enabled: turnEnabled, dir: turnDir },
        pdc: Object.assign({}, pdc.status(), { allowed: pdcAllowed(), engineRunning: engineRunning(), gear: gearPos }),
        lca: Object.assign({}, lca.status(), { diagnostic: lcaReader.status(), engineRunning: carInUse() }),
        brightness: { level: levelNow(), night: night, dipped: dipped },
        door: { enabled:config.features.door, available:doorAvailable, open:doorOpen },
        lights: lights.status(),
        zoneTest: lastZoneTest,
        sceneResult: sceneResult,
        tests: { run: testRun, results: testResults },
        config: {
            zones: { upper: config.zones.upper.slice(), lower: config.zones.lower.slice() },
            slots: config.slots.map((s) => s.slice()),
            cabin: config.cabin,
            scenes: config.scenes,
            features: config.features,
            light: config.light,
            tests: config.tests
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
            // Not a task: the light manager takes the newest colours at once, even while older ones are still going out.
            if (task) { sceneResult = { id: m.id || null, ok: false }; push(); }
            else applyScene(m.id || null, colors);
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
        } else if (config.scenes[m.idx] && !task) {
            applyScene(null, config.scenes[m.idx]);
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
    else if (m.cmd === 'fakeMute' && process.env.KER_AMBIENT_FAKE) require('./fake_bdc').mute(m.ms | 0);
    else if (m.cmd === 'fakeEngine' && process.env.KER_AMBIENT_FAKE) fakeEngine = !!m.on;
    else if (m.cmd === 'fakeGear' && process.env.KER_AMBIENT_FAKE) gearSample({ dummy4: m.pos });
    else if (m.cmd === 'zoneTest' && CABIN_KEYS.includes(m.zone)) run('zone test', () => testCabinZone(m.zone));
    else if (m.cmd === 'effectTest' && ['solid', 'fade', 'rainbow'].includes(m.effect)) {
        const zones = (Array.isArray(m.zones) ? m.zones : [m.zone]).filter(key => CABIN_KEYS.includes(key));
        if (zones.length) run('effect test', () => testCabinZone(zones, m.effect, cleanRgb(m.rgb, 254)));
    }
    else if (m.cmd === 'fakePdc' && process.env.KER_AMBIENT_FAKE) { pdc.setActive(true, {fake:true}); pdc.receive(m.source, m.v); }
    else if (m.cmd === 'fakeLca' && process.env.KER_AMBIENT_FAKE) lca.receive(m.v);
    else if (m.cmd === 'fakeLcaAvailability' && process.env.KER_AMBIENT_FAKE) lca.availability(!!m.on);
    else if (m.cmd === 'fakeIndicators' && process.env.KER_AMBIENT_FAKE) onIndicators(m.v);
    else if (m.cmd === 'group' && typeof m.on === 'boolean') setFeature('group', m.on);
    else if (m.cmd === 'offFirst' && typeof m.on === 'boolean') setFeature('liveColor', !m.on);
    else if (m.cmd === 'liveColor' && typeof m.on === 'boolean') setFeature('liveColor', m.on);
    else if (m.cmd === 'blinkMode' && (m.mode === 'off' || m.mode === 'dim' || m.mode === 'level')) setFeature('blink', m.mode);
    else if (m.cmd === 'blinkTest') run('blink test', blinkTest);
    else if (m.cmd === 'brightness') setBrightness(m);
    else if (m.cmd === 'brightTest') run('brightness test', brightnessTest);
    else if (m.cmd === 'autoApply' && typeof m.on === 'boolean') setFeature('autoApply', m.on);
    else if (m.cmd === 'fakeLight' && process.env.KER_AMBIENT_FAKE) lightSample(m.v);
    else if (m.cmd === 'decide') run('decision tests', decisionTests);
    else if (m.cmd === 'testSelect') selectTests(m.ids);
    else if (m.cmd === 'testRun') runTests(m.ids);
    else if (m.cmd === 'stop') {
        // "조명 원복": every light back to the car's own colour now. The feature switches stay as they are
        // (before 0.7.0 this also switched turn/PDC/LCA/door off for good).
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
    if (!process.env.KER_AMBIENT_FAKE) require('./signals').start([
        { id: 'de.bmw.body.Light', tag: 'Light', names: { Indicators: onIndicators } },
        { id: 'de.bmw.infotainment.vehicle.CDS', tag: 'LCA engine', generateFirst: true,
            available: on => { if (!on) engineSample(null); },
            pollMs: 1000, wanted: () => lca.enabled || pdc.enabled || lights.base.size > 0 || config.features.autoApply,
            names: { statusEngineSpeed2: engineSample } },
        { id: 'de.bmw.infotainment.vehicle.Vehicle2', tag: 'Headlights', generateFirst: true, names: { statusLightStatus: lightSample } },
        { id: 'de.bmw.powertrain.Powertrain', tag: 'Gear', generateFirst: true, names: { dataDisplayGearboxSecure: gearSample } },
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
    if (turnTimer) clearTimeout(turnTimer);
    turnDir = null;
    log('stopping');
    lights.pause().then(allOff).catch(() => {}).then(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000);
});
