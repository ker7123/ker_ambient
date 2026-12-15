// SPDX-License-Identifier: MPL-2.0
'use strict';

const FRONT_UPPER = { left: 14, right: 3 };
const SIDES = Object.keys(FRONT_UPPER);
// 0.8.1: a car in the blind spot is yellow (was 224,128,3, too close to the turn signal's 254,90,0)
const YELLOW = [254, 190, 0], RED = [254, 0, 0];
const FRESH_MS = 3000, FLASH_MS = 450, HOLD_SEC = 2, REFRESH_MS = 1300;
const ACTIVE = [9, 11, 'FUNCTION_ACTIVE', 'FUNCTION_ACTIVE_REDUCED'];
const NAMES = {
    left: ['NO_WARNING_LEFT', 'WARNING_LEFT', 'ACUTE_WARNING_LEFT', 'ACUTE_WARNING_LEFT_AND_STEERING'],
    right: ['NO_WARNING_RIGHT', 'WARNING_RIGHT', 'ACUTE_WARNING_RIGHT', 'FUNCTION_ACTIVE_ACUTE_WARNING_RIGHT_AND_STEERING']
};

function decode(raw) {
    if (!raw || !ACTIVE.includes(raw.qualifierLaneChangeWarning)) return { left: 0, right: 0 };
    const status = raw.statusLaneChangeWarning;
    if (!status || typeof status !== 'object') return { left: 0, right: 0 };
    function stage(value, side) {
        const code = Number.isInteger(value) ? value : NAMES[side].indexOf(value);
        return code >= 0 && code <= 3 ? Math.min(2, code) : 0;
    }
    return { left: stage(status.statusLaneChangeWarningLeft, 'left'),
        right: stage(status.statusLaneChangeWarningRight, 'right') };
}

class LaneChangeLights {
    constructor(io) {
        this.io = io;
        this.enabled = false;
        this.available = null;
        this.seen = false;
        this.observation = null;
        this.indicator = null;
        this.indicatorAt = 0;
        this.applied = new Map();
        this.inFlight = null;
        this.mirrorValue = '';
        this.mirrorLogAt = -Infinity;
    }

    enable(on) {
        this.enabled = on;
        if (!on) this.observation = null;
        this.tick();
    }

    availability(on) {
        this.available = on;
        if (!on) this.observation = null;
        this.tick();
    }

    setIndicator(direction) {
        if (this.indicator === direction) return;
        this.indicator = direction;
        this.indicatorAt = Date.now();
        this.tick();
    }

    receive(raw) {
        this.receiveSides(decode(raw), 'SOME/IP', raw);
    }

    receiveSides(sides, source, raw) {
        if (!this.enabled || !sides) return;
        const now = Date.now();
        const previous = this.observation;
        this.seen = true;
        this.available = true;
        const anchor = {};
        SIDES.forEach(side => {
            anchor[side] = previous && now - previous.at < FRESH_MS &&
                previous.sides[side] && sides[side] ? previous.anchor[side] : now;
        });
        this.observation = { sides: sides, at: now, anchor: anchor };
        if (!previous || SIDES.some(side => previous.sides[side] !== sides[side])) {
            this.io.log('LCA ' + source + ': ' + sides.left + '/' + sides.right + (raw ? ' ' + String(JSON.stringify(raw)).slice(0, 320) : ''));
        }
        this.tick();
    }

    observeMirror(raw) {
        const value = JSON.stringify(raw === undefined ? null : raw);
        const now = Date.now();
        if (value !== this.mirrorValue && now - this.mirrorLogAt >= 450) {
            this.mirrorValue = value;
            this.mirrorLogAt = now;
            this.io.log('LCA mirror sample: ' + value.slice(0, 320));
        }
    }

    current() {
        const sample = this.observation;
        return sample && Date.now() - sample.at < FRESH_MS ? sample : null;
    }

    phase(sample, side, now) {
        const blink = sample.sides[side] === 2 || this.indicator === side;
        const anchor = blink ? Math.max(sample.anchor[side], this.indicatorAt) : sample.anchor[side];
        return { blink: blink, anchor: anchor,
            on: !blink || Math.floor((now - anchor) / FLASH_MS) % 2 === 0 };
    }

    status() {
        const current = this.current();
        return { enabled: this.enabled, available: this.available, seen: this.seen, indicator: this.indicator,
            sides: current ? current.sides : { left: 0, right: 0 } };
    }

    busy() {
        const sample = this.current();
        return !!(this.inFlight || this.applied.size ||
            (this.enabled && sample && (sample.sides.left || sample.sides.right)));
    }

    owns(id, canStart) {
        if (this.applied.has(id)) return true;
        const sample = canStart && this.enabled && this.current();
        return !!sample && SIDES.some(side => FRONT_UPPER[side] === id && sample.sides[side] > 0);
    }

    async pause() {
        if (this.inFlight) await this.inFlight;
        for (const id of this.applied.keys()) {
            await this.io.restore(id).catch(e => this.io.log('LCA restore: ' + e.message));
            this.applied.delete(id);
        }
    }

    tick() {
        if (this.inFlight || this.io.blocked()) return;
        const sample = this.enabled ? this.current() : null;
        const now = Date.now();
        const side = SIDES.find(name => this.applied.has(FRONT_UPPER[name]) && (!sample || !sample.sides[name]));
        if (!side && (!sample || (!sample.sides.left && !sample.sides.right))) return;
        this.inFlight = (async () => {
            if (side) {
                if (await this.io.restore(FRONT_UPPER[side]) !== false) this.applied.delete(FRONT_UPPER[side]);
                return;
            }
            if (!sample) return;
            // The side being indicated gets the next write if both sides are active.
            const order = this.indicator === 'right' ? ['right', 'left'] : SIDES;
            for (const name of order) {
                if (!sample.sides[name]) continue;
                const id = FRONT_UPPER[name], last = this.applied.get(id);
                const phase = this.phase(sample, name, now);
                if (last && last.blink === phase.blink && last.on === phase.on &&
                    last.anchor === phase.anchor && now - last.at < REFRESH_MS) continue;
                this.applied.set(id, { blink: phase.blink, on: phase.on, anchor: phase.anchor, at: now });
                const written = await this.io.write(id, phase.blink ? RED : YELLOW, phase.on ? HOLD_SEC : 0, () => {
                    const live = this.enabled && this.current();
                    if (this.io.blocked() || !live || !live.sides[name]) return false;
                    const wanted = this.phase(live, name, Date.now());
                    return wanted.blink === phase.blink && wanted.anchor === phase.anchor && wanted.on === phase.on;
                });
                if (written === false) this.applied.delete(id);
                break;
            }
        })().catch(e => this.io.log('LCA light: ' + e.message)).then(() => { this.inFlight = null; });
    }
}

module.exports = { LaneChangeLights: LaneChangeLights, YELLOW: YELLOW, FRONT_UPPER: FRONT_UPPER, decode: decode };
