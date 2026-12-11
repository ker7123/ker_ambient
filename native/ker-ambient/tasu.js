// SPDX-License-Identifier: MIT
// Copyright (c) 2026 cauliflowermossgrape (bimmer-lab apps/kit/runtime/diag.js: the TASU frame layout and send/reply
// handling); changes for ker-ambient Copyright (c) 2026 ker7123. MIT licence text: LICENSE-MIT in this folder.
//
// UDS over TASU, the head unit's own diagnostic transport (com.harman...tasu.InternalTasu):
//   request : method sendTasuRequest { sourceAddress 0xF2, targetAddress, serviceID, subroutineID 0, udsData = bytes after the id }
//   reply   : event sendTasuResponse { udsResponse, errorCode }; frame: [2] 0x7F = the transport refused (code in [4]),
//             [6] = address of the unit that answered, the UDS reply from [9] on.
// Only physical requests, one at a time.
'use strict';
const EventEmitter = require('events');

const TESTER = 0xF2;
const hex = (n) => (n < 16 ? '0' : '') + n.toString(16).toUpperCase();
const hexs = (a) => Array.prototype.map.call(a || [], hex).join(' ');

function toBytes(b) {
    if (!b) return [];
    if (Buffer.isBuffer(b) || b instanceof Uint8Array) return Array.prototype.slice.call(b);
    if (Array.isArray(b)) return b.slice();
    if (b.type === 'Buffer' && Array.isArray(b.data)) return b.data.slice();
    if (b.data) return toBytes(b.data);
    return [];
}

class Tasu extends EventEmitter {
    // link = { call(method, params, timeoutMs) -> Promise, onEvent(name, fn) }
    constructor(link, log) {
        super();
        this.link = link; this.log = log;
        this.chain = Promise.resolve();
        link.onEvent('sendTasuResponse', (v) => this._onResponse(v));
    }

    _onResponse(v) {
        const err = v && v.errorCode;
        if (err !== undefined && err !== 'NO_ERROR' && err !== 0) { this.emit('tasError', String(err)); return; }
        const b = toBytes(v && (v.udsResponse !== undefined ? v.udsResponse : v));
        if (b.length >= 5 && b[2] === 0x7F) { this.emit('tasReject', b[4]); return; }
        if (b.length < 10) { this.log('short TASU frame ' + hexs(b)); return; }
        this.emit('frame', { ecu: b[6], uds: b.slice(9) });
    }

    async _send(target, sid, data, canStart) {
        for (let attempt = 0; ; attempt++) {
            if (canStart && !canStart()) return 'SKIPPED';
            const r = await this.link.call('sendTasuRequest', {
                sourceAddress: TESTER, targetAddress: target, serviceID: sid, subroutineID: 0,
                udsDataLength: data.length, udsData: Buffer.from(data), deadlockTime: 0,
            }, 8000);
            const v = r && typeof r === 'object' ? (r.TasuErrorEnum || Object.keys(r).map((k) => r[k]).find((x) => typeof x === 'string')) : r;
            const verdict = v === undefined ? 'NO_ERROR' : String(v);
            if (!/TEMPORARILY_NOT_ACCEPTED|BUSY/i.test(verdict) || attempt >= 3 || canStart) return verdict;
            await new Promise((res) => setTimeout(res, 300 * (attempt + 1)));
        }
    }

    /** One request to one unit, queued behind the previous one. Resolves { uds: reply bytes | null, ms, verdict }. */
    request(target, sid, data, timeoutMs, canStart) {
        const run = () => canStart && !canStart() ? { uds: null, ms: 0, verdict: 'SKIPPED' } :
            this._request(target, sid, data || [], timeoutMs || 3000, canStart);
        const p = this.chain.then(run, run);
        this.chain = p.catch(() => {});
        return p;
    }

    async _request(target, sid, data, timeoutMs, canStart) {
        const t0 = Date.now();
        // the reply must echo the request: 6E DA 5E for 2E DA 5E, 50 03 for 10 03 ...; or be a refusal of this service
        const echo = data.slice(0, sid === 0x2E || sid === 0x22 ? 2 : sid === 0x10 || sid === 0x3E ? 1 : 0);
        let onFrame, timer, done;
        const got = new Promise((resolve) => {
            done = resolve;
            onFrame = (f) => {
                if (f.ecu !== target) return;
                const u = f.uds;
                if (u[0] === 0x7F && u[1] === sid && u[2] === 0x78) { clearTimeout(timer); timer = setTimeout(() => resolve(null), 5000); return; }
                const ok = u[0] === sid + 0x40 && echo.every((b, i) => u[i + 1] === b);
                if (ok || (u[0] === 0x7F && u[1] === sid)) resolve(u);
            };
            this.on('frame', onFrame);
        });
        let verdict;
        try { verdict = await this._send(target, sid, data, canStart); } catch (e) { verdict = 'call failed: ' + (e && e.message || e); }
        let uds = null;
        if (/^(NO_ERROR|REQUEST_PENDING|0|1)$/.test(verdict)) {
            timer = setTimeout(() => done(null), timeoutMs);   // counted from when the transport took it
            uds = await got;
        }
        clearTimeout(timer);
        this.removeListener('frame', onFrame);
        return { uds: uds, ms: Date.now() - t0, verdict: verdict };
    }
}

module.exports = { Tasu, hex, hexs, toBytes };
