// SPDX-License-Identifier: MPL-2.0
// ker-ambient (copied from ker-cluster): listens to SOME/IP notifications (read only, nothing is called or set), as ker-drive-logger does.
// start(WANT, log): WANT = [{ id, tag, names: { fieldOrEvent: handler(raw) } }]; a name the car lacks is skipped (logged).
'use strict';
const fs = require('fs');

const CATALOG = process.env.KER_AMBIENT_CATALOG || '/etc/oap/someip/someip-interfaces.json';
const SOMEIP_NODE = process.env.KER_AMBIENT_SOMEIP || '/usr/lib/someip.node';
const RETRY_MS = 60000;

function start(WANT, log) {
    let someip = null, db = null, gen = null;
    try { someip = require(SOMEIP_NODE); } catch (e) { log('no someip.node: ' + e.message); return; }
    try { db = JSON.parse(fs.readFileSync(CATALOG, 'utf8')); } catch (e) { log('no catalog: ' + e.message); return; }
    function loadGenerator() {
        const text = fs.readFileSync('/usr/lib/oap-mainapp/src/AppManagement/AppManagement.js', 'utf8');
        const m = /"someip-interfaces-generator\/IFConfigGenerator(?:\.js)?":(\d+)/.exec(text);
        const tail = /,\{\},\[\d+\]\)\s*;?\s*$/;
        if (!m || !tail.test(text)) throw new Error('generator not found');
        return new Function('require', 'return ' + text.replace(tail, ',{},[])'))(require)(m[1]);
    }
    function catalogEntry(id) {
        const I = db.interfaces || db;
        if (I[id]) return I[id];
        const short = id.split('.').pop();
        const k = Object.keys(I).find((x) => x === id || (x.split('.').pop() === short && x.indexOf(id.split('.').slice(0, 3).join('.')) === 0));
        return k ? I[k] : null;
    }
    function configDirect(entry) {
        const cfg = JSON.parse(JSON.stringify(entry));
        if (!cfg.methods) cfg.methods = {};
        if (!cfg.fields) cfg.fields = {};
        if (!cfg.events) cfg.events = {};
        return cfg;
    }
    function configGenerated(w, have) {
        if (!gen) gen = loadGenerator();
        // fields go in as attributes, EVENTS as broadcasts (0.7.1 and before: the LCA event as an attribute -> "Unknown event")
        const entry = catalogEntry(w.id) || {};
        const attrs = {}, casts = [];
        have.forEach((n) => { if (entry.events && entry.events[n]) casts.push(n); else attrs[n] = 's'; });
        const one = { proxies: {}, providers: {} }; one.proxies[w.id] = { attributes: attrs, broadcasts: casts, instances: w.inst };
        const configs = gen.generate(db, one);
        return configs[w.id] || configs[Object.keys(configs)[0]];
    }
    let chain = Promise.resolve();
    function tick(fn) { const r = chain.then(() => new Promise((res, rej) => setImmediate(() => { try { Promise.resolve(fn()).then(res, rej); } catch (e) { rej(e); } }))); chain = r.catch(() => {}); return r; }
    function withTimeout(p, ms, what) { return Promise.race([p, new Promise((res, rej) => setTimeout(() => rej(new Error(what + ' timeout')), ms))]); }

    function one(w, tries) {
        const entry = catalogEntry(w.id);
        if (!entry) { if (tries === 0) log(w.tag + ': not in the catalog'); return; }
        const catalogInstances = db.instanceIDs && db.instanceIDs[w.id];
        const instances = entry.instances || catalogInstances || {};
        const inst = w.inst || Object.keys(instances)[0] || '1';
        w.inst = inst;
        // notified names only: one without a notifier makes the generated proxy fail as a whole (seen with VSM on the car)
        const has = (n) => (entry.fields && entry.fields[n] && entry.fields[n].notifier) || (entry.events && entry.events[n]);
        const names = Object.keys(w.names).filter(has);
        const missing = Object.keys(w.names).filter((n) => !has(n));
        if (tries === 0) log(w.tag + ': service ' + entry.serviceId + ' inst ' + inst + ', ' + names.join(',') + (missing.length ? '; not in the car: ' + missing.join(',') : ''));
        if (!names.length) return;
        const direct = ['direct', () => configDirect(entry)];
        const generated = ['generator', () => configGenerated(w, names)];
        const ways = w.generateFirst ? [generated, direct] : [direct, generated];
        const tryWay = (i) => {
            if (i >= ways.length) { if (tries < 600) setTimeout(() => one(w, tries + 1), RETRY_MS); return; }
            let cfg; try { cfg = ways[i][1](); } catch (e) { if (tries === 0) log(w.tag + ' ' + ways[i][0] + ' config: ' + e.message); tryWay(i + 1); return; }
            tick(() => withTimeout(someip.buildProxy(cfg, inst).then((p) => p.init().then(() => p)), 20000, 'init')).then((p) => {
                log(w.tag + ': up (' + ways[i][0] + ')');
                const on = {};
                names.forEach((n) => {
                    const fn = w.names[n];
                    on[n] = (raw) => { try { fn(raw); } catch (e) { log(w.tag + '.' + n + ' handler: ' + (e && e.message || e)); } };
                    tick(() => p.subscribe({ name: n, onReceive: on[n] })).catch((e) => log(w.tag + '.' + n + ' subscribe: ' + (e && e.message || e)));
                });
                // a field's current value at once (a parked car notifies nothing until it changes), as bimmer-lab's kit does
                let online = false, reading = false;
                const fetchAll = () => {
                    if (reading || (w.wanted && !w.wanted())) return;
                    const fields = names.filter(n => cfg.fields && cfg.fields[n] && cfg.fields[n].getter && typeof p.getValue === 'function');
                    reading = true;
                    Promise.all(fields.map(n => p.getValue(n, 1000).then(v => { if (online) on[n](v); }, () => {}))).then(() => { reading = false; }, () => { reading = false; });
                };
                if (w.pollMs) setInterval(() => { if (online) fetchAll(); }, w.pollMs);
                tick(() => { try {
                    return p.subscribeToAvailability((a) => {
                        online = !!a;
                        if (w.available) w.available(!!a);
                        if (a) setImmediate(fetchAll);
                    });
                } catch (e) { return null; } });
            }, (e) => { if (tries === 0 || tries % 30 === 0) log(w.tag + ' ' + ways[i][0] + ': ' + (e && e.message || e)); tryWay(i + 1); });
        };
        tryWay(0);
    }
    WANT.forEach((w) => one(w, 0));
}

module.exports = { start: start };
