// SPDX-License-Identifier: MPL-2.0
'use strict';
// Independent implementation of the public signal facts documented in:
// https://github.com/jaimeen77-cmyk/apps/blob/main/NOTICE.cluster-redline.md
// Signal discovery credited there to akakingj/myapp-id7 and mlurker/bmw-idrive7-apps.
// D347 is read only. Never write to the mirror-warning identifier.
function decodeMirror(uds) {
    if (!uds || uds.length < 5 || uds[0] !== 0x62 || uds[1] !== 0xD3 || uds[2] !== 0x47) return null;
    function lamp(n) {
        return n === 1 ? 1 : Number.isInteger(n) && n >= 2 && n <= 4 ? 2 : 0;
    }
    return { left: lamp(uds[3]), right: lamp(uds[4]) };
}

class BdcLcaReader {
    constructor(io) {
        this.io = io;
        this.active = false;
        this.pending = false;
        this.generation = 0;
        this.next = 0;
        this.lastGood = null;
        this.reads = 0;
        this.good = 0;
        this.error = null;
        this.lastState = '';
    }
    clear() {
        if (this.lastGood !== null) this.io.clear();
        this.lastGood = null;
        this.lastState = '';
    }
    report(error) {
        if (this.error !== error) this.io.log('LCA D347: ' + (error || 'valid response'));
        this.error = error;
    }
    tick() {
        const now = this.io.now();
        if (!this.io.wanted()) {
            if (this.active) {
                this.active = false;
                this.generation++;
                this.clear();
                this.io.clear();
                this.next = 0;
                this.error = null;
            }
            return;
        }
        if (!this.active) {
            this.active = true;
            this.next = 0;
            this.io.log('LCA D347 read-only polling enabled');
        }
        if (this.lastGood !== null && now - this.lastGood >= 3000) this.clear();
        if (this.pending || now < this.next || !this.io.canRead()) return;
        const generation = this.generation;
        const valid = () => this.active && generation === this.generation && this.io.wanted();
        const guard = () => valid() && this.io.canRead();
        this.pending = true;
        this.next = now + 300;
        return Promise.resolve().then(() => guard() ? this.io.read(guard) : null).then(result => {
            if (!valid() || !result || result.verdict === 'SKIPPED') return;
            this.reads++;
            const t = this.io.now();
            if (t - now >= 3000) {
                this.report('late response discarded');
                this.clear();
                this.next = t + 2000;
                return;
            }
            const uds = result.uds;
            const sides = decodeMirror(uds);
            if (!sides) {
                const refused = uds && uds[0] === 0x7F && uds[1] === 0x22;
                this.report(refused ? 'read refused NRC ' + uds[2] : 'missing or invalid response');
                this.clear();
                this.next = t + (refused ? 30000 : 2000);
                return;
            }
            this.good++;
            this.lastGood = t;
            this.report(null);
            const state = sides.left + '/' + sides.right;
            if (state !== this.lastState) {
                this.io.log('LCA D347 lamps ' + state + ' raw ' + uds[3] + '/' + uds[4] + ' ' + result.ms + ' ms');
                this.lastState = state;
            }
            this.io.publish(sides);
        }).catch(e => {
            if (!valid()) return;
            this.report('read error: ' + String(e && e.message || e).slice(0, 120));
            this.clear();
            this.next = this.io.now() + 2000;
        }).then(() => { this.pending = false; });
    }
    status() {
        return { source: 'BDC D347', polling: this.active, pending: this.pending, reads: this.reads,
            good: this.good, error: this.error, ageMs: this.lastGood === null ? null : this.io.now() - this.lastGood };
    }
}

module.exports = { BdcLcaReader, decodeMirror };
