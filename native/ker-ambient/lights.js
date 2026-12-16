// SPDX-License-Identifier: MPL-2.0
// ker-ambient: the one place that decides what each cabin light shows and sends it to the BDC.
//
// Every function (LCA, PDC, door, turn signal, effects) only says what it WANTS for a light ID
// (want / clear). The user's own colour is the base under all of them. The pump sends one
// command at a time (the TASU link is serial anyway), always for the most important light that
// differs from what it last sent, and always with the newest wanted value: an old value is never
// queued behind a slow reply. When a function lets go, the light goes back to the user's colour,
// or to the car's own colour (off) when the user set none.
'use strict';

// 0.7.3: blind spot > open door > turn signal > PDC (was blind spot > PDC > door > turn)
const OWNERS = ['lca', 'door', 'turn', 'pdc', 'effect'];          // highest priority first
const RANK = { lca: 0, door: 1, turn: 2, pdc: 3, effect: 4, base: 5, off: 6 };
const IDS = Array.from({ length: 18 }, (v, i) => i + 1);
const GROUP0 = IDS.filter((id) => id !== 7 && id !== 18);          // ID 0 = all of these at once (car-checked)
// 0.8.1: the base (254 s hold) is sent again every 40 s, one light at a time, not every 180 s: a light the car took
// back (or a write that was answered but not taken) is ours again soon. Not while the turn signal blinks, unless the
// hold is about to run out.
const BASE_REFRESH_MS = 40000;
const BASE_REFRESH_LATEST_MS = 200000;
const BASE_REFRESH_GAP_MS = 1500;
const EXPIRY_MS = 2500;                                            // a warning colour this close to its end goes first
const FRONT_TOP = [3, 14];                                         // the lights in the driver's view: first after a resync
const URGENT = 1.5;                                                // rank between door and turn
const SPECIAL_MARGIN_MS = 1200;                                    // refresh a short hold this long before it ends
// 0.7.8: after turn signal off the light sometimes stayed in the car's own colour. A new colour is sent as
// off + on; the on right behind the off seems to be lost now and then. So: a short gap after the off, and the
// same colour once more a little later (ambient_config sends every still colour twice, 0.7 s apart).
const OFF_GAP_MS = 250;
const CONFIRM_MS = 700;

function same(a, b) { return !!a && !!b && a[0] === b[0] && a[1] === b[1] && a[2] === b[2]; }
// 0.7.4: the brightness byte of the BDC command (100 = full); only the base can be lower
function lvl(x) { return x && typeof x.level === 'number' ? x.level : 100; }   // 0.7.7: 0 is a level

class Lights {
    // io: { write(id, rgb, sec, on, level) -> Promise<{ok, text, ms}>, ready() -> bool, baseRefreshOk() -> bool, log(s), now() }
    constructor(io, options) {
        this.io = io;
        this.opt = Object.assign({ group: false, offFirst: true, logTurn: true }, options || {});
        this.layers = {};                       // owner -> Map(id -> {rgb, hold})
        OWNERS.forEach((o) => { this.layers[o] = new Map(); });
        this.base = new Map();                  // id -> {rgb, level} (user colour applied in this session)
        this.shown = new Map();                 // id -> {on, rgb, hold, at} as last sent successfully
        this.failAt = new Map();                // id -> time of the last failed write (back off 3 s)
        this.confirmAt = new Map();             // id -> time to send the same colour once more (0.7.8)
        this.resend = new Set();                // ids to send again as they are (0.8.1, resync)
        this.renew = null;                      // why, when one ID 0 command is to bring every light back (0.8.2)
        this.lastRefresh = -Infinity;
        this.busy = false;
        this.paused = false;
        this.lastWriteEnd = 0;
        this.lastRead = 0;
        this.stats = { writes: 0, failed: 0, group: 0, lastMs: 0 };
        this.waiters = [];
    }
    now() { return this.io.now ? this.io.now() : Date.now(); }

    /* ------------------------------------------------ what the functions want */
    // rgb null = this function wants the light OFF. On the car a light that is on ignores a new colour,
    // but it does take a new brightness byte (car test 2026-12-14), so a blink keeps the colour and only
    // changes level (1..100): the light never goes back to the car, and the car's own colour cannot show.
    want(owner, id, rgb, hold, level) {
        const m = this.layers[owner];
        const old = m.get(id);
        const lv = typeof level === 'number' ? Math.max(0, Math.min(100, level | 0)) : 100;
        if (rgb === null) { if (!old || old.rgb !== null) m.set(id, { rgb: null, hold: 0 }); }
        else if (!old || !old.rgb || !same(old.rgb, rgb) || old.hold !== hold || lvl(old) !== lv) m.set(id, { rgb: rgb.slice(), hold: hold, level: lv });
        this.kick();
    }
    clear(owner, id) {
        const m = this.layers[owner];
        if (id === undefined) { if (m.size) { m.clear(); this.kick(); } return; }
        if (m.delete(id)) this.kick();
    }
    owner(id) { for (const o of OWNERS) if (this.layers[o].has(id)) return o; return null; }
    setBase(id, rgb, level) { if (rgb) this.base.set(id, { rgb: rgb.slice(), level: typeof level === 'number' ? level : 100 }); else this.base.delete(id); this.kick(); }
    clearBase() { this.base.clear(); this.kick(); }

    // what the light should show now: {on, rgb, hold, rank}
    desired(id) {
        for (const o of OWNERS) {
            const v = this.layers[o].get(id);
            if (v && v.rgb === null) return { on: false, rgb: null, hold: 0, rank: RANK[o], owner: o };
            if (v) return { on: true, rgb: v.rgb, level: lvl(v), hold: v.hold, rank: RANK[o], owner: o };
        }
        const b = this.base.get(id);
        if (b) return { on: true, rgb: b.rgb, level: b.level, hold: 254, rank: RANK.base, owner: 'base' };
        return { on: false, rgb: null, hold: 0, rank: RANK.off, owner: null };
    }
    // something else (a test) changed these lights: send their wanted state again
    invalidate(ids) { (ids || IDS).forEach((id) => this.shown.set(id, { on: true, rgb: [-1, -1, -1], hold: 0, at: 0 })); this.kick(); }
    // forget what was sent (e.g. after the car's own reset): only lights that something wants are sent again
    forget() { this.shown.clear(); this.resend.clear(); this.renew = null; }
    // 0.8.1: the BDC was silent, or the engine started again: it may have given our lights back to the car without
    // a word. Every light we hold is sent once more as it is (same colour: no off, so nothing flickers if it was kept).
    resync(why) {
        let n = 0;
        this.shown.forEach((s, id) => { if (s.on) { this.resend.add(id); n++; } });
        this.failAt.clear();
        if (n) this.io.log('lights sent again (' + n + '): ' + why);
        this.kick();
    }
    // 0.8.2: the car took every light back at once (car check 2026-12-16: the moment its turn signal starts). One
    // command to ID 0 brings the user's colour back on all 18 (checked the same day, rear footwells too), then only
    // the lights that want something else are sent. Without a user colour on every light: one by one, as before.
    renewAll(why) {
        if (!IDS.every((id) => this.base.has(id))) { this.resync(why); return; }
        if (!this.io.baseRefreshOk()) return;
        this.renew = why;
        this.kick();
    }
    async sendAll() {
        const why = this.renew; this.renew = null;
        const count = {}; let best = null;
        this.base.forEach((b) => { const k = b.rgb.join() + '/' + lvl(b); count[k] = (count[k] || 0) + 1; if (!best || count[k] > count[best.k]) best = { k: k, b: b }; });
        const b = best.b;
        const r = await this.io.write(0, b.rgb, 254, true, lvl(b));
        const at = this.now();
        this.io.log('all lights ' + b.rgb.join(',') + ' L' + lvl(b) + ' by ID 0 ' + (r.ok ? 'ok' : 'FAILED') + ': ' + why);
        if (!r.ok) { this.stats.failed++; this.resync(why); return; }
        this.stats.writes++; this.stats.group++;
        this.failAt.clear(); this.confirmAt.clear(); this.resend.clear();
        // 7 and 18 (rear footwells) missed ID 0 in an older check: their own renewal is due as soon as the link is free
        IDS.forEach((id) => this.shown.set(id, { on: true, rgb: b.rgb.slice(), level: lvl(b), hold: 254, at: GROUP0.indexOf(id) >= 0 ? at : at - BASE_REFRESH_MS }));
    }
    shows(id, rgb, level) { const s = this.shown.get(id); return !!s && s.on && same(s.rgb, rgb) && (level === undefined || lvl(s) === level); }

    /* ------------------------------------------------ what needs sending */
    need(id, now) {
        const d = this.desired(id), s = this.shown.get(id);
        const fail = this.failAt.get(id);
        if (fail && now - fail < 3000) return null;
        if (!d.on) return s && s.on ? d : null;                        // give the light back to the car
        if (!s || !s.on || !same(s.rgb, d.rgb) || lvl(s) !== lvl(d)) {
            // 0.8.1: a warning colour nobody wants any more must be replaced before its short hold ends, else the car's
            // own colour comes up (a blind spot light on one side waited behind the turn signal on the other)
            if (s && s.on && s.hold < 60 && d.owner === 'base' && now >= s.at + s.hold * 1000 - EXPIRY_MS) return Object.assign({}, d, { rank: URGENT });
            return d;
        }
        const c = this.confirmAt.get(id);
        if (c !== undefined && now >= c) return Object.assign({}, d, { confirm: true });
        if (this.resend.has(id) && (d.owner !== 'base' || this.io.baseRefreshOk())) return Object.assign({}, d, { again: true, rank: FRONT_TOP.indexOf(id) >= 0 ? Math.min(d.rank, URGENT) : d.rank });
        if (d.owner === 'base') {
            const age = now - s.at;
            if (age < BASE_REFRESH_MS || !this.io.baseRefreshOk()) return null;
            if (age < BASE_REFRESH_LATEST_MS && (this.layers.turn.size || now - this.lastRefresh < BASE_REFRESH_GAP_MS)) return null;
            // about to run out: before everything but a blind spot warning (an open door's fade keeps the link busy for minutes)
            return Object.assign({}, d, age < BASE_REFRESH_LATEST_MS ? { refresh: true } : { refresh: true, rank: 0.5 });
        }
        return now - s.at >= d.hold * 1000 - SPECIAL_MARGIN_MS ? d : null;
    }
    pending(now) {
        const t = now === undefined ? this.now() : now;
        const out = [];
        IDS.forEach((id) => { const d = this.need(id, t); if (d) out.push({ id: id, d: d }); });
        out.sort((a, b) => a.d.rank - b.d.rank || ((this.shown.get(a.id) || { at: 0 }).at - (this.shown.get(b.id) || { at: 0 }).at));
        return out;
    }
    idle() { return !this.busy && !this.renew && this.pending().length === 0; }
    // the LCA mirror read may go in when no light is waiting, else at most every 1.2 s between writes
    readAllowed() {
        if (this.paused) return false;
        return this.idle() || this.now() - this.lastRead >= 1200;
    }
    markRead() { this.lastRead = this.now(); }

    /* ------------------------------------------------ the pump */
    kick() { if (!this.busy && !this.paused) setImmediate(() => this.pump()); }
    pause() { this.paused = true; return this.drain(); }
    resume() { this.paused = false; this.kick(); }
    drain() { return this.busy ? new Promise((res) => this.waiters.push(res)) : Promise.resolve(); }

    async pump() {
        if (this.busy || this.paused || !this.io.ready()) return;
        this.busy = true;
        try {
            for (;;) {
                if (this.paused || !this.io.ready()) break;
                if (this.renew) { await this.sendAll(); continue; }
                const list = this.pending();
                if (!list.length) break;
                const first = list[0];
                const group = this.groupWrite(list);
                if (group) await this.send(0, group.d, group.ids);
                else await this.send(first.id, first.d, [first.id]);
            }
        } catch (e) { this.io.log('lights pump: ' + (e && e.message || e)); }
        finally {
            this.busy = false;
            this.lastWriteEnd = this.now();
            const w = this.waiters; this.waiters = []; w.forEach((f) => f());
        }
    }
    // ID 0 sets every light but the rear footwells at once. Only for the user's base colour, only
    // when all of those lights want the same colour, and only when the setting is on (car test first).
    groupWrite(list) {
        if (!this.opt.group) return null;
        const first = list[0];
        if (first.d.owner !== 'base') return null;
        const rgb = first.d.rgb;
        const waiting = list.filter((x) => x.d.owner === 'base' && same(x.d.rgb, rgb) && lvl(x.d) === lvl(first.d) && GROUP0.indexOf(x.id) >= 0);
        if (waiting.length < 3) return null;
        if (!GROUP0.every((id) => { const d = this.desired(id); return d.owner === 'base' && same(d.rgb, rgb) && lvl(d) === lvl(first.d); })) return null;
        return { d: first.d, ids: GROUP0.slice() };
    }
    async send(target, d, ids) {
        const s = target ? this.shown.get(target) : null;
        // 0.7.6: only a new colour needs the light off first; a new brightness byte is taken while it stays on
        const recolour = this.opt.offFirst && d.on && s && s.on && !same(s.rgb, d.rgb);
        if (recolour) {
            await this.io.write(target, d.rgb, 0, false);
            // 0.8.1: no gap before a warning colour: it is sent again and again anyway, so a lost one does not matter
            if (d.owner === 'base') await new Promise((res) => setTimeout(res, OFF_GAP_MS));
        }
        if (d.refresh) this.lastRefresh = this.now();
        const t0 = this.now();
        const r = await this.io.write(target, d.on ? d.rgb : [254, 0, 0], d.on ? d.hold : 0, d.on, d.on ? lvl(d) : 100);   // off: as car-tested (colour ignored)
        const at = this.now();
        // every turn-signal command, to compare its timing with the car's blink (video) afterwards
        // 0.7.8: a colour change back to the user's colour (after turn, blind spot, PDC, door) and its repeat
        if (d.owner === 'base' && target && (recolour || d.confirm)) this.io.log('base ID ' + target + ' ' + d.rgb.join(',') + ' L' + lvl(d) + (d.confirm ? ' again' : ' after ' + (s && s.rgb ? s.rgb.join(',') : '?')) + ' ' + (r.ok ? 'ok' : 'FAILED') + ' ' + (at - t0) + ' ms');
        if (d.owner === 'turn' && this.opt.logTurn) this.io.log('turn cmd ID ' + target + ' ' + (d.on ? 'on ' + d.rgb.join(',') + ' L' + lvl(d) : 'off') + ' ' + (r.ok ? 'ok' : 'FAILED') + ' ' + (at - t0) + ' ms');
        this.stats.lastMs = r.ms || 0;
        if (r.ok) {
            this.stats.writes++;
            if (target === 0) this.stats.group++;
            ids.forEach((id) => {
                this.failAt.delete(id);
                this.resend.delete(id);
                if (d.confirm) this.confirmAt.delete(id);
                else if (recolour && d.owner === 'base') { this.confirmAt.set(id, at + CONFIRM_MS); setTimeout(() => this.kick(), CONFIRM_MS + 20); }
                else if (!d.on || d.owner !== 'base') this.confirmAt.delete(id);
                if (d.on) this.shown.set(id, { on: true, rgb: d.rgb.slice(), level: lvl(d), hold: d.hold, at: at });
                else this.shown.delete(id);
            });
        } else {
            this.stats.failed++;
            // 0.7.4: a failed OFF is tried again after 0.5 s, not 3 s (an amber light stayed on after the turn signal)
            ids.forEach((id) => this.failAt.set(id, d.on ? at : at - 2500));
            this.io.log('light ' + target + ' ' + (d.on ? d.owner + ' ' + d.rgb.join(',') : 'off') + ': ' + r.text);
        }
        return r;
    }
    // resolves when these lights show what is wanted (or after timeoutMs): {ok, total}
    settle(ids, timeoutMs) {
        const t0 = this.now();
        return new Promise((resolve) => {
            const check = () => {
                const now = this.now();
                const left = ids.filter((id) => { const d = this.desired(id), s = this.shown.get(id); return d.on ? !(s && s.on && same(s.rgb, d.rgb) && lvl(s) === lvl(d)) : !!(s && s.on); });
                if (!left.length || now - t0 >= timeoutMs) return resolve({ ok: ids.length - left.length, total: ids.length });
                setTimeout(check, 100);
            };
            check();
        });
    }
    status() {
        const own = {};
        OWNERS.forEach((o) => { if (this.layers[o].size) own[o] = Array.from(this.layers[o].keys()); });
        return { resend: this.resend.size, pending: this.pending().length, busy: this.busy, paused: this.paused, owners: own, base: this.base.size,
            group: this.opt.group, offFirst: this.opt.offFirst, writes: this.stats.writes, failed: this.stats.failed,
            groupWrites: this.stats.group, lastMs: this.stats.lastMs };
    }
}

module.exports = { Lights, IDS, GROUP0, OWNERS };
