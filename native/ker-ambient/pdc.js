// SPDX-License-Identifier: MPL-2.0
'use strict';

// One mid-door light per corner. The front upper lights are shared by turn and LCA.
const CORNERS = { frontLeft: 14, frontRight: 3, rearLeft: 17, rearRight: 6 };
const LIMITS = [30, 60, 100]; // Raw sensor values, pending calibration on this car.
const COLORS = [[254, 0, 0], [224, 128, 3], [0, 128, 0]];
const FRESH_MS = 2500, HOLD_SEC = 3, REFRESH_MS = 2000;
const PACE_MS = 400;
const SOURCES = { front: 8, rear: 8, left: 6, right: 6 };

function readArray(value, size) {
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) value = Array.from(value);
    if (Array.isArray(value) && value.length === size &&
        Array.from(value).every(n => Number.isInteger(n) && n >= 0 && n <= 255)) return value.slice();
    return null;
}

function indexed(value, keys, size) {
    if (keys.length !== size || keys.some(key => !/[0-9]$/.test(key))) return null;
    const entries = keys.map(key => [Number(key.match(/[0-9]+$/)[0]), value[key]]).sort((a, b) => a[0] - b[0]);
    const first = entries[0][0];
    if ((first !== 0 && first !== 1) || entries.some(([index], i) => index !== first + i)) return null;
    return readArray(entries.map(([, distance]) => distance), size);
}

function decode(source, raw) {
    const size = SOURCES[source];
    let value = raw;
    for (let depth = 0; depth < 4; depth++) {
        const flat = readArray(value, size);
        if (flat) return flat;
        if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
        const keys = Object.keys(value);
        if (size === 8) {
            const end = source === 'front' ? 'F' : 'R';
            const sectors = ['LH', 'RH'].reduce((all, side) =>
                all.concat([1, 2, 3, 4].map(i => value['gapBarrierSector' + i + 'PDC' + end + 'S' + side])), []);
            const actual = readArray(sectors, size);
            if (actual) return actual;
            const position = source === 'front' ? 'Front' : 'Rear';
            const mirrored = ['Left', 'Right'].reduce((all, side) => all.concat([1, 2, 3, 4].map(i =>
                value['gapBarrierSector' + i + 'PDC' + position + 'Side' + side + 'Hand'])), []);
            const fasus = readArray(mirrored, size);
            if (fasus) return fasus;
            const left = keys.filter(key => /left/i.test(key) && readArray(value[key], 4));
            const right = keys.filter(key => /right/i.test(key) && readArray(value[key], 4));
            if (left.length === 1 && right.length === 1) {
                return readArray(value[left[0]], 4).concat(readArray(value[right[0]], 4));
            }
            const numberedLeft = indexed(value, keys.filter(key => /left/i.test(key)), 4);
            const numberedRight = indexed(value, keys.filter(key => /right/i.test(key)), 4);
            if (numberedLeft && numberedRight) return numberedLeft.concat(numberedRight);
        } else {
            const numbered = indexed(value, keys, size);
            if (numbered) return numbered;
        }
        const next = ['value', 'data', 'distances'].find(key => Object.prototype.hasOwnProperty.call(value, key));
        if (next) value = value[next];
        else if (keys.length === 1) value = value[keys[0]];
        else return null;
    }
    return null;
}

function nearest(values) {
    return Math.min.apply(null, values.filter(value => value < 253));
}

class ParkingLights {
    constructor(options) {
        this.io = options;
        this.enabled = false;
        this.active = false; this.activeRaw = null; this.nativeRaw = null; this.allowed = null;
        this.samples = {};
        this.format = {};
        this.applied = new Map();
        this.inFlight = null;
        this.after = 0;
    }

    enable(on) {
        this.enabled = on;
        this.tick();
    }

    // 0.7.3: the service says whether PDC colours may show at all (engine running, not in P)
    setAllowed(on) {
        on = !!on;
        if (this.allowed !== on) { this.allowed = on; this.io.log('PDC allowed ' + on); if (!on) this.samples = {}; }
    }
    setActive(on, raw) {
        if (this.active !== on || JSON.stringify(raw) !== JSON.stringify(this.activeRaw)) this.io.log('PDC active ' + on + ' ' + JSON.stringify(raw));
        this.active = on; this.activeRaw = raw;
        if (!on) this.samples = {};
        this.tick();
    }
    observeActive(raw) { const key=JSON.stringify(raw); if(key!==this.nativeRaw){ this.nativeRaw=key; this.io.log('PDC native qualifier '+key.slice(0,320)); } }
    receive(source, raw) {
        if (!Object.prototype.hasOwnProperty.call(SOURCES, source)) return;
        const values = decode(source, raw);
        if (this.format[source] !== !!values) {
            this.format[source] = !!values;
            let sample;
            try { sample = JSON.stringify(raw); } catch (e) { sample = String(raw); }
            this.io.log('PDC ' + source + (values ? ' sample ' : ' unrecognized payload ') +
                String(sample).slice(0, 420));
        }
        this.samples[source] = values ? { values: values, at: Date.now() } : null;
        this.tick();
    }

    ranges() {
        const now = Date.now();
        const values = {};
        Object.keys(SOURCES).forEach(source => {
            const sample = this.samples[source];
            values[source] = sample && now - sample.at <= FRESH_MS ? sample.values : null;
        });
        return values;
    }

    distances(ranges) {
        const r = ranges;
        const active = this.allowed !== false && this.active && [r.front, r.rear].some(values => values && values.some(n => n < 253));
        if (!active) return {};
        const part = (a, start, end) => a ? a.slice(start, end) : [];
        return {
            frontLeft: nearest(part(r.front, 0, 4).concat(part(r.left, 0, 3))),
            frontRight: nearest(part(r.front, 4, 8).concat(part(r.right, 0, 3))),
            rearLeft: nearest(part(r.rear, 0, 4).concat(part(r.left, 3, 6))),
            rearRight: nearest(part(r.rear, 4, 8).concat(part(r.right, 3, 6)))
        };
    }

    status() {
        const ranges = this.ranges();
        const last = {};
        Object.keys(SOURCES).forEach(source => {
            last[source] = this.samples[source] ? this.samples[source].values : null;
        });
        return { enabled: this.enabled, allowed: this.allowed, active: this.active, activeRaw: this.activeRaw, ranges: ranges, last: last, format: this.format,
            distances: this.distances(ranges), limits: LIMITS };
    }

    async release(id) {
        if (await this.io.restore(id) === false) return;
        this.applied.delete(id);
        this.io.log('PDC lamp ' + id + ' restored');
    }

    async pause() {
        if (this.inFlight) await this.inFlight;
        for (const id of this.applied.keys()) {
            try { await this.release(id); } catch (e) { this.io.log('PDC restore: ' + e.message); }
        }
    }

    desired() {
        const distance = this.enabled ? this.distances(this.ranges()) : {};
        const desired = new Map();
        Object.keys(distance).forEach(corner => {
            const level = LIMITS.findIndex(max => distance[corner] <= max);
            if (level >= 0) desired.set(CORNERS[corner], { level: level, distance: distance[corner] });
        });
        return desired;
    }

    tick() {
        if (this.inFlight || this.io.blocked() || Date.now() < this.after) return;
        const now = Date.now();
        const desired = this.desired();
        // Clear expired/disabled indications before lighting another corner.
        const release = Array.from(this.applied.keys()).find(id => !desired.has(id));
        const updates = Array.from(desired).sort((a, b) => a[1].distance - b[1].distance);
        const change = updates.find(([id, next]) => {
            const old = this.applied.get(id);
            return !old || old.level !== next.level;
        });
        const update = change || updates.find(([id]) => now - this.applied.get(id).at >= REFRESH_MS);
        if (release === undefined && !update) return;
        this.inFlight = (async () => {
            if (release !== undefined) { await this.release(release); return; }
            const [id, next] = update;
            // Track it before sending so a failed write is also cleared/restored.
            this.applied.set(id, { level: next.level, at: now });
            const ok = await this.io.write(id, COLORS[next.level], HOLD_SEC, () => {
                const current = this.desired().get(id);
                return !this.io.blocked() && current && current.level === next.level;
            });
            if (change) this.io.log('PDC lamp ' + id + ' raw ' + next.distance + ', ' +
                 (ok ? 'applied' : 'not applied') + ' in ' + (Date.now() - now) + ' ms');
            if (!ok) this.applied.set(id, { level: next.level, at: now - REFRESH_MS + PACE_MS });
        })().catch(e => this.io.log('PDC light: ' + e.message)).then(() => {
            this.after = Date.now() + PACE_MS;
            this.inFlight = null;
        });
    }
}

module.exports = { ParkingLights: ParkingLights, decode: decode };
