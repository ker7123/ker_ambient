// SPDX-License-Identifier: GPL-3.0-or-later
// LineSocket: Copyright (C) 2026 Isaak (from carplay_map_toggle/src/control.js, unchanged)
// Based on ker_cluster_toggle/src/control.js (ker7123)
/**
 * control - the "Ambient test" app's client of ker-ambient's control socket.
 *
 *   app     -> service  {"cmd":"status"|"light"|"sweep"|"speed"|"stop", id, color, sec, from, to, n}
 *   service -> app      {"ev":"status", version, link, session, did, task, now, lines, answered}
 *                       (on connect, after each change and every 2 s)
 *
 * AmbientControl keeps the chosen light ID and colour and turns the status into the page's lines.
 */
'use strict';

const EventEmitter = require('events');
const net = require('net');

const CTL_PATH = '/dev/shm/ker-ambient/ctl.sock';
const RETRY_MS = 1000;

/* One newline-delimited-JSON stream socket, reconnecting while open.
 * link: 'down' | 'up' | 'absent' (ENOENT) | 'refused' (ECONNREFUSED) | 'failed'.
 * Emits 'connect' and 'close'; each parsed object goes to onMessage(msg). */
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
            /* forgotten here, so its late events cannot touch a new connection */
            this._socket.end();
            this._socket = null;
        }
        this.link = 'down';
    }

    connected() {
        return this.link === 'up';
    }

    send(obj) {
        if (this._socket && this.link === 'up') {
            this._socket.write(JSON.stringify(obj) + '\n');
        }
    }

    _connect() {
        if (!this._open || this._socket) {
            return;
        }
        const socket = net.connect(this.path);
        this._socket = socket;
        this._buf = '';
        socket.setEncoding('utf8');
        socket.on('connect', () => {
            if (this._socket === socket) {
                this._log.info(`connected to ${this.path}`);
                this.link = 'up';
                this.linkCode = null;
                this.emit('connect');
            }
        });
        socket.on('data', (chunk) => {
            if (this._socket === socket) {
                this._onData(chunk);
            }
        });
        socket.on('error', (err) => {
            if (this._socket !== socket) {
                return;
            }
            const code = (err && err.code) || 'ERROR';
            this.link = code === 'ENOENT' ? 'absent' : code === 'ECONNREFUSED' ? 'refused' : 'failed';
            this.linkCode = code;
            this._log.warn(`${this.path}: ${code}`);
        });
        socket.on('close', () => {
            if (this._socket !== socket) {
                return;
            }
            this._socket = null;
            if (this.link === 'up') {
                this._log.info(`${this.path}: connection closed`);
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
            if (!line) {
                continue;
            }
            let msg = null;
            try {
                msg = JSON.parse(line);
            } catch (e) {
                this._log.warn(`bad line from ${this.path}: ${line.slice(0, 80)}`);
            }
            if (msg) {
                this._onMessage(msg, line);
            }
        }
    }
}

const COLORS = ['red', 'green', 'blue', 'white', 'orange'];

class AmbientControl extends EventEmitter {
    /* options: ctlPath, retryMs, log ({info, warn}). Emits 'change'. */
    constructor(options) {
        super();
        const o = options || {};
        this._log = o.log || { info() {}, warn() {} };
        this.status = null;
        this.id = 0;   /* the first "Next ID" lights ID 1 */
        this.color = 0;
        this.ctl = new LineSocket({
            path: o.ctlPath || CTL_PATH,
            retryMs: o.retryMs,
            log: this._log,
            onMessage: (msg) => { if (msg && msg.ev === 'status') { this.status = msg; this.emit('change'); } }
        });
        this.ctl.on('connect', () => { this.status = null; this.emit('change'); });
        this.ctl.on('close', () => { this.status = null; this.emit('change'); });
    }

    open() { this.ctl.open(); }

    close() { this.ctl.close(); this.status = null; this.emit('change'); }

    connected() { return this.ctl.connected() && !!this.status; }

    busy() { return this.connected() && !!this.status.task; }

    colorName() { return COLORS[this.color]; }

    /* step to the previous / next ID and light it alone for 30 s, to see which light it is */
    idDown() { this.id = this.id <= 1 ? 31 : this.id - 1; this._step(); }

    idUp() { this.id = this.id >= 31 ? 1 : this.id + 1; this._step(); }

    _step() { this.emit('change'); this.ctl.send({ cmd: 'light', id: this.id, color: this.colorName(), sec: 30, alone: true }); }

    nextColor() { this.color = (this.color + 1) % COLORS.length; this.emit('change'); }

    light() { this.ctl.send({ cmd: 'light', id: this.id, color: this.colorName(), sec: 5 }); }

    sweep() { this.ctl.send({ cmd: 'sweep', from: 1, to: 31, sec: 3, color: this.colorName() }); }

    speed() { this.ctl.send({ cmd: 'speed', id: Math.max(1, this.id), n: 20 }); }

    /* colour changes on the chosen ID (ID 0 = all) every 1 s */
    colours() { this.ctl.send({ cmd: 'colours', id: this.id, gap: 1000 }); }

    /* turn signal rhythm on the chosen ID (ID 0 = all) */
    blink() { this.ctl.send({ cmd: 'blink', id: this.id, n: 10 }); }

    /* choose ID 0 (all at once) for the colour and blink tests */
    pickAll() { this.id = 0; this.emit('change'); }

    /* turn signal light (front door top line blinks with the turn signal) on / off; the service keeps it */
    turnToggle() { if (this.connected()) this.ctl.send({ cmd: 'turn', on: !(this.status.turn && this.status.turn.enabled) }); }

    turnText() {
        const t = this.connected() && this.status.turn;
        if (!t) return 'Turn signal light: …';
        return t.enabled ? `Turn signal light: ON${t.dir ? ` (blinking ${t.dir})` : ''} · press to turn off` : 'Turn signal light: OFF · press to turn on';
    }

    fast() { this.ctl.send({ cmd: 'fast', id: Math.max(1, this.id), n: 20 }); }

    /* ID 0: does the BDC take it as every light at once? */
    lightAll() { this.ctl.send({ cmd: 'light', id: 0, color: this.colorName(), sec: 5 }); }

    stop() { this.ctl.send({ cmd: 'stop' }); }

    /* the page's label lines: state, what runs now, the last three results */
    lines() {
        if (this.ctl.link === 'down' || (this.ctl.connected() && !this.status)) {
            return ['Connecting…', ' ', ' ', ' ', ' '];
        }
        if (!this.ctl.connected()) {
            return ['Not running (install "Ambient light (ker7123)" from the Store)', ' ', ' ', ' ', ' '];
        }
        const s = this.status;
        const r = s.lines || [];
        return [
            `v${s.version} · link ${s.link} · session ${s.session} · ${s.did}`,
            s.task ? `Running: ${s.now || s.task}` : `Chosen: ID ${this.id} · ${this.colorName()}` +
                ((s.answered || []).length ? ` · answered: ${s.answered.join(',')}` : ''),
            r[0] || ' ', r[1] || ' ', r[2] || ' '
        ];
    }
}

module.exports = { AmbientControl, LineSocket, CTL_PATH };
