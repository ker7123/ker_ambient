// SPDX-License-Identifier: GPL-3.0-or-later
// LineSocket: Copyright (C) 2026 Isaak (from carplay_map_toggle/src/control.js, unchanged)
// Based on ker_cluster_toggle/src/control.js (ker7123)
'use strict';

const EventEmitter = require('events');
const net = require('net');

const CTL_PATH = '/dev/shm/ker-ambient/ctl.sock';
const RETRY_MS = 1000;

class LineSocket extends EventEmitter {
    constructor(options) {
        super();
        const o = options || {};
        this.path = o.path;
        this.retryMs = o.retryMs || RETRY_MS;
        this._log = o.log || { info() {}, warn() {} };
        this._onMessage = o.onMessage || function () {};
        this.link = 'down';
        this.linkCode = null;
        this._open = false;
        this._socket = null;
        this._buf = '';
        this._retryTimer = null;
    }

    open() {
        if (!this._open) {
            this._open = true;
            this._connect();
        }
    }

    close() {
        this._open = false;
        clearTimeout(this._retryTimer);
        this._retryTimer = null;
        if (this._socket) {
            this._socket.end();
            this._socket = null;
        }
        this.link = 'down';
    }

    connected() { return this.link === 'up'; }

    send(obj) {
        if (this._socket && this.link === 'up') {
            this._socket.write(JSON.stringify(obj) + '\n');
        }
    }

    _connect() {
        if (!this._open || this._socket) return;
        const socket = net.connect(this.path);
        this._socket = socket;
        this._buf = '';
        socket.setEncoding('utf8');
        socket.on('connect', () => {
            if (this._socket === socket) {
                this._log.info('connected to ' + this.path);
                this.link = 'up';
                this.linkCode = null;
                this.emit('connect');
            }
        });
        socket.on('data', (chunk) => {
            if (this._socket === socket) this._onData(chunk);
        });
        socket.on('error', (err) => {
            if (this._socket !== socket) return;
            const code = (err && err.code) || 'ERROR';
            this.link = code === 'ENOENT' ? 'absent' : code === 'ECONNREFUSED' ? 'refused' : 'failed';
            this.linkCode = code;
            this._log.warn(this.path + ': ' + code);
        });
        socket.on('close', () => {
            if (this._socket !== socket) return;
            this._socket = null;
            if (this.link === 'up') {
                this._log.info(this.path + ': connection closed');
                this.link = 'refused';
            }
            this.emit('close');
            this._retryTimer = setTimeout(() => {
                this._retryTimer = null;
                this._connect();
            }, this.retryMs);
        });
    }

    _onData(chunk) {
        this._buf += chunk;
        let nl;
        while ((nl = this._buf.indexOf('\n')) >= 0) {
            const line = this._buf.slice(0, nl).trim();
            this._buf = this._buf.slice(nl + 1);
            if (!line) continue;
            let msg = null;
            try { msg = JSON.parse(line); } catch (e) { this._log.warn('bad line: ' + line.slice(0, 80)); }
            if (msg) this._onMessage(msg, line);
        }
    }
}

const COLORS = ['red', 'green', 'blue', 'white', 'orange'];
const STEPS = [16, -16, 1, -1];
const BOUNDARY_TARGETS = [
    { id: 1, name: 'ID 1 (Front R Low)' },
    { id: 2, name: 'ID 2 (Front R Mid)' },
    { id: 3, name: 'ID 3 (Front R Top)' },
    { id: 8, name: 'ID 8 (Front R Foot)' },
    { id: 9, name: 'ID 9 (Centre Stack)' },
    { id: 10, name: 'ID 10 (Dash Top)' },
    { id: 0, name: 'ID 0 (All Lights)' }
];
const BOUNDARY_CHANS = [
    { key: 'R', name: 'R (Red)', rgb: (v) => [v, 0, 0] },
    { key: 'G', name: 'G (Green)', rgb: (v) => [0, v, 0] },
    { key: 'B', name: 'B (Blue)', rgb: (v) => [0, 0, v] },
    { key: 'W', name: 'W (White)', rgb: (v) => [v, v, v] }
];
const BOUNDARY_VALS = [128, 192, 224, 250, 254, 255];

function bar(val, max) {
    const filled = Math.round((Math.max(0, Math.min(max, val)) / max) * 10);
    let s = '';
    for (let i = 0; i < 10; i++) s += i < filled ? '█' : '░';
    return s;
}
function pad3(n) {
    const s = String(n | 0);
    return s.length === 1 ? '  ' + s : s.length === 2 ? ' ' + s : s;
}
function fmtRgb(a) {
    return '[' + a[0] + ', ' + a[1] + ', ' + a[2] + ']';
}
function emptyBtn() { return { text: ' ', enabled: false, onPress: null }; }

class AmbientControl extends EventEmitter {
    constructor(options) {
        super();
        const o = options || {};
        this._log = o.log || { info() {}, warn() {} };
        this.status = null;
        this.page = 'main';
        this.zone = 'upper';
        this.rgb = [215, 110, 20];
        this._rgbSynced = false;
        this.stepIdx = 0;
        this.saveMode = false;
        this.bTargetIdx = 0;
        this.bChanIdx = 1; // default G (Green)
        this.id = 0;
        this.color = 0;

        this.ctl = new LineSocket({
            path: o.ctlPath || CTL_PATH,
            retryMs: o.retryMs,
            log: this._log,
            onMessage: (msg) => {
                if (msg && msg.ev === 'status') {
                    this.status = msg;
                    if (!this._rgbSynced && msg.config && msg.config.zones && msg.config.zones[this.zone]) {
                        this.rgb = msg.config.zones[this.zone].slice();
                        this._rgbSynced = true;
                    }
                    this.emit('change');
                }
            }
        });
        this.ctl.on('connect', () => { this.status = null; this._rgbSynced = false; this.emit('change'); });
        this.ctl.on('close', () => { this.status = null; this._rgbSynced = false; this.emit('change'); });
    }

    open() { this.ctl.open(); }
    close() { this.ctl.close(); this.status = null; this.emit('change'); }
    connected() { return this.ctl.connected() && !!this.status; }
    busy() { return this.connected() && !!this.status.task; }
    colorName() { return COLORS[this.color]; }

    _slots() {
        const s = this.status && this.status.config && this.status.config.slots;
        return (Array.isArray(s) && s.length === 3) ? s : [[215, 110, 20], [144, 224, 144], [0, 32, 254]];
    }
    _zoneRgb(z) {
        const zs = this.status && this.status.config && this.status.config.zones;
        return (zs && zs[z]) ? zs[z] : (z === 'upper' ? [215, 110, 20] : [0, 32, 254]);
    }

    _go(page) {
        this.page = page;
        this.saveMode = false;
        this.emit('change');
    }
    _toggleZone() {
        this.zone = this.zone === 'upper' ? 'lower' : 'upper';
        this.rgb = this._zoneRgb(this.zone).slice();
        this.saveMode = false;
        this.emit('change');
    }
    _adjustChannel(chIdx) {
        const delta = STEPS[this.stepIdx];
        this.rgb[chIdx] = Math.max(0, Math.min(254, this.rgb[chIdx] + delta));
        this.emit('change');
    }
    _pressSlot(idx) {
        if (!this.connected()) return;
        if (this.saveMode) {
            this.ctl.send({ cmd: 'slotSave', idx: idx, rgb: this.rgb.slice() });
            this.saveMode = false;
            this.emit('change');
        } else {
            const slotRgb = this._slots()[idx].slice();
            this.rgb = slotRgb;
            this.emit('change');
            if (!this.busy()) {
                this.ctl.send({ cmd: 'zone', zone: this.zone, rgb: slotRgb, sec: 254 });
            }
        }
    }

    turnToggle() {
        if (this.connected()) {
            this.ctl.send({ cmd: 'turn', on: !(this.status.turn && this.status.turn.enabled) });
        }
    }
    stop() { this.ctl.send({ cmd: 'stop' }); }

    pressButton(index) {
        const vm = this.viewModel();
        const b = vm.buttons[index];
        if (b && b.enabled && typeof b.onPress === 'function') {
            b.onPress();
        }
    }

    viewModel() {
        const conn = this.connected();
        const free = conn && !this.busy();
        const s = this.status;
        const r = (s && s.lines) || [];

        if (!conn) {
            const msg = (this.ctl.link === 'down' || this.ctl.connected())
                ? 'Connecting…'
                : 'Not running (install "Ambient light (ker7123)" from the Store)';
            const btns = [];
            for (let i = 0; i < 12; i++) btns.push(emptyBtn());
            return { lines: [msg, ' ', ' ', ' ', ' '], buttons: btns };
        }

        if (this.page === 'colour') return this._vmColour(s, r, conn, free);
        if (this.page === 'boundary') return this._vmBoundary(s, r, conn, free);
        if (this.page === 'diag') return this._vmDiag(s, r, conn, free);
        return this._vmMain(s, r, conn, free);
    }

    _vmMain(s, r, conn, free) {
        const t = s.turn || {};
        const turnTxt = t.enabled
            ? 'Turn signal light: ON' + (t.dir ? ' (blinking ' + t.dir + ')' : '') + ' · press to turn off'
            : 'Turn signal light: OFF · press to turn on';
        const up = this._zoneRgb('upper'), lo = this._zoneRgb('lower');
        const lines = [
            'v' + s.version + ' · link ' + s.link + ' · ' + s.did,
            s.task ? ('Running: ' + (s.now || s.task)) : ('Upper ' + fmtRgb(up) + ' · Lower ' + fmtRgb(lo)),
            r[0] || ' ',
            r[1] || ' ',
            ' '
        ];
        const buttons = [
            { text: turnTxt, enabled: conn, onPress: () => this.turnToggle() },
            { text: '▶ Upper / Lower Colour (RGB 0-254)', enabled: true, onPress: () => this._go('colour') },
            { text: '▶ RGB Boundary Test (128-255)', enabled: true, onPress: () => this._go('boundary') },
            { text: '▶ Test & Diagnostics', enabled: true, onPress: () => this._go('diag') },
            { text: '■ Stop / lights back to normal', enabled: conn, onPress: () => this.stop() },
            emptyBtn(), emptyBtn(), emptyBtn(), emptyBtn(), emptyBtn(), emptyBtn(), emptyBtn()
        ];
        return { lines: lines, buttons: buttons };
    }

    _vmColour(s, r, conn, free) {
        const isUp = this.zone === 'upper';
        const step = STEPS[this.stepIdx];
        const stepStr = step > 0 ? ('+' + step) : String(step);
        const slots = this._slots();
        const lines = [
            'COLOUR · Zone: ' + (isUp ? 'UPPER (5 lights: 3,6,10,14,17)' : 'LOWER (13 lights: mid/low/foot)'),
            'Current RGB (0-254): ' + fmtRgb(this.rgb) + (s.task ? (' · ' + (s.now || s.task)) : ''),
            this.saveMode ? 'SAVE MODE ON · Tap Slot 1-3 to overwrite' : 'Tap Slot 1-3 to load & apply immediately',
            r[0] || ' ',
            ' '
        ];
        const slotAction = this.saveMode ? 'SAVE HERE' : 'Apply';
        const buttons = [
            { text: '◀ Back to Main', enabled: true, onPress: () => this._go('main') },
            { text: 'Zone: ' + (isUp ? 'UPPER (5)' : 'LOWER (13)') + ' · press to switch', enabled: true, onPress: () => this._toggleZone() },
            { text: 'Slot 1: ' + fmtRgb(slots[0]) + ' · ' + slotAction, enabled: this.saveMode ? conn : free, onPress: () => this._pressSlot(0) },
            { text: 'Slot 2: ' + fmtRgb(slots[1]) + ' · ' + slotAction, enabled: this.saveMode ? conn : free, onPress: () => this._pressSlot(1) },
            { text: 'Slot 3: ' + fmtRgb(slots[2]) + ' · ' + slotAction, enabled: this.saveMode ? conn : free, onPress: () => this._pressSlot(2) },
            { text: 'Save Mode: ' + (this.saveMode ? 'ON (cancel)' : 'OFF · press to save into Slot'), enabled: conn, onPress: () => { this.saveMode = !this.saveMode; this.emit('change'); } },
            { text: 'R  [' + bar(this.rgb[0], 254) + '] ' + pad3(this.rgb[0]) + '  (' + stepStr + ')', enabled: true, onPress: () => this._adjustChannel(0) },
            { text: 'G  [' + bar(this.rgb[1], 254) + '] ' + pad3(this.rgb[1]) + '  (' + stepStr + ')', enabled: true, onPress: () => this._adjustChannel(1) },
            { text: 'B  [' + bar(this.rgb[2], 254) + '] ' + pad3(this.rgb[2]) + '  (' + stepStr + ')', enabled: true, onPress: () => this._adjustChannel(2) },
            { text: 'Step: ' + stepStr + '  (cycle +16 / -16 / +1 / -1)', enabled: true, onPress: () => { this.stepIdx = (this.stepIdx + 1) % STEPS.length; this.emit('change'); } },
            { text: '▶ Apply ' + fmtRgb(this.rgb) + ' to ' + (isUp ? 'UPPER' : 'LOWER'), enabled: free, onPress: () => this.ctl.send({ cmd: 'zone', zone: this.zone, rgb: this.rgb.slice(), sec: 254 }) },
            { text: '■ Stop / restore stock', enabled: conn, onPress: () => this.stop() }
        ];
        return { lines: lines, buttons: buttons };
    }

    _vmBoundary(s, r, conn, free) {
        const tgt = BOUNDARY_TARGETS[this.bTargetIdx];
        const ch = BOUNDARY_CHANS[this.bChanIdx];
        const lines = [
            'RGB BOUNDARY TEST · ' + tgt.name,
            'Channel: ' + ch.name + ' · off before on (10 s hold)',
            s.task ? ('Running: ' + (s.now || s.task)) : 'Tap 128-255 below to light immediately',
            r[0] || ' ',
            r[1] || ' '
        ];
        const buttons = [
            { text: '◀ Back to Main', enabled: true, onPress: () => this._go('main') },
            { text: 'Target: ' + tgt.name + ' · change', enabled: true, onPress: () => { this.bTargetIdx = (this.bTargetIdx + 1) % BOUNDARY_TARGETS.length; this.emit('change'); } },
            { text: 'Channel: ' + ch.name + ' · change', enabled: true, onPress: () => { this.bChanIdx = (this.bChanIdx + 1) % BOUNDARY_CHANS.length; this.emit('change'); } }
        ];
        for (let i = 0; i < BOUNDARY_VALS.length; i++) {
            const val = BOUNDARY_VALS[i];
            const rgb = ch.rgb(val);
            const warn = val === 255 ? '  [0xFF]' : '';
            buttons.push({
                text: 'Light ' + val + '   ' + fmtRgb(rgb) + warn,
                enabled: free,
                onPress: () => this.ctl.send({ cmd: 'rgb', id: tgt.id, rgb: rgb, sec: 10, alone: true })
            });
        }
        buttons.push({ text: '■ Stop / restore stock', enabled: conn, onPress: () => this.stop() });
        buttons.push(emptyBtn());
        buttons.push(emptyBtn());
        return { lines: lines, buttons: buttons };
    }

    _vmDiag(s, r, conn, free) {
        const which = this.id === 0 ? 'ID 0 (all)' : ('ID ' + this.id);
        const lines = [
            'DIAGNOSTICS · v' + s.version + ' · session ' + s.session,
            s.task ? ('Running: ' + (s.now || s.task)) : ('Chosen: ' + which + ' · ' + this.colorName()),
            r[0] || ' ',
            r[1] || ' ',
            r[2] || ' '
        ];
        const buttons = [
            { text: '◀ Back to Main', enabled: true, onPress: () => this._go('main') },
            { text: '◀ Previous ID (lights ID ' + (this.id <= 1 ? 31 : this.id - 1) + ')', enabled: free, onPress: () => { this.id = this.id <= 1 ? 31 : this.id - 1; this.emit('change'); this.ctl.send({ cmd: 'light', id: this.id, color: this.colorName(), sec: 30, alone: true }); } },
            { text: '▶ Next ID (lights ID ' + (this.id >= 31 ? 1 : this.id + 1) + ')', enabled: free, onPress: () => { this.id = this.id >= 31 ? 1 : this.id + 1; this.emit('change'); this.ctl.send({ cmd: 'light', id: this.id, color: this.colorName(), sec: 30, alone: true }); } },
            { text: this.id === 0 ? 'ID 0 (all) chosen' : 'Choose ID 0 (all at once)', enabled: true, onPress: () => { this.id = 0; this.emit('change'); } },
            { text: 'Colour: ' + this.colorName(), enabled: true, onPress: () => { this.color = (this.color + 1) % COLORS.length; this.emit('change'); } },
            { text: 'Light ' + which + ' ' + this.colorName() + ' (5 s)', enabled: free, onPress: () => this.ctl.send({ cmd: 'light', id: this.id, color: this.colorName(), sec: 5 }) },
            { text: 'Colour change test on ' + which, enabled: free, onPress: () => this.ctl.send({ cmd: 'colours', id: this.id, gap: 2500 }) },
            { text: 'Blink test on ' + which + ' (0.64 s, 10x)', enabled: free, onPress: () => this.ctl.send({ cmd: 'blink', id: this.id, n: 10 }) },
            { text: 'Sweep IDs 1-31 (3 s each)', enabled: free, onPress: () => this.ctl.send({ cmd: 'sweep', from: 1, to: 31, sec: 3, color: this.colorName() }) },
            { text: 'Speed test on ID ' + Math.max(1, this.id), enabled: free, onPress: () => this.ctl.send({ cmd: 'speed', id: Math.max(1, this.id), n: 20 }) },
            { text: 'Fast test on ID ' + Math.max(1, this.id), enabled: free, onPress: () => this.ctl.send({ cmd: 'fast', id: Math.max(1, this.id), n: 20 }) },
            { text: '■ Stop / restore stock', enabled: conn, onPress: () => this.stop() }
        ];
        return { lines: lines, buttons: buttons };
    }
}

module.exports = { AmbientControl, LineSocket, CTL_PATH };