// Test stand-in for the car (KER_AMBIENT_FAKE=1): all 18 individual cabin lights and the legacy group ID 0.
'use strict';
// 0.8.1: mute(ms) = no answers for ms, as the real one after the engine stops at a standstill
let mutedTill = 0;
exports.mute = (ms) => { mutedTill = Date.now() + ms; };
exports.link = function (log) {
    const subs = {}; let ext = false;
    return {
        onEvent: (n, fn) => { subs[n] = fn; return Promise.resolve(); },
        call: (m, p) => {
            if (Date.now() < mutedTill) return Promise.resolve({ TasuErrorEnum: 'REQUEST_PENDING' });
            const d = Array.from(p.udsData), sid = p.serviceID; let u;
            if (sid === 0x10) { ext = d[0] === 0x03; u = [0x50, d[0], 0, 0x32, 0, 0xC8]; }
            else if (sid === 0x3E) u = null;
            else if (sid === 0x22) u = [0x62, d[0], d[1], ext ? 3 : 1];
            else if (sid === 0x2E) u = !ext ? [0x7F, 0x2E, 0x7F] : ((d[0] === 0x48 || (d[2] >= 0 && d[2] <= 18)) ? [0x6E, d[0], d[1]] : [0x7F, 0x2E, 0x31]);
            if (sid === 0x2E && u[0] === 0x6E && d[0] !== 0x48) {
                log('FAKE BDC ' + d[2] + (d[3] ? ' ON ' : ' OFF ') + d.slice(5, 8).join(',') + (d[3] && d[4] !== 100 ? ' L' + d[4] : ''));
            }
            if (u) setTimeout(() => subs.sendTasuResponse({ udsResponse: Buffer.from([0, 0, 0, 0, 0, 0, p.targetAddress, 0, 0].concat(u)), errorCode: 'NO_ERROR' }), (+process.env.KER_AMBIENT_FAKE_MS || 30) + Math.random() * 40);
            return Promise.resolve({ TasuErrorEnum: 'NO_ERROR' });
        },
    };
};
