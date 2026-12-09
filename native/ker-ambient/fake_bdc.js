// Test stand-in for the car (KER_AMBIENT_FAKE=1): a BDC that wants the extended session for 2E DA 5E and has IDs 1-12.
'use strict';
exports.link = function (log) {
    const subs = {}; let ext = false;
    return {
        onEvent: (n, fn) => { subs[n] = fn; return Promise.resolve(); },
        call: (m, p) => {
            const d = Array.from(p.udsData), sid = p.serviceID; let u;
            if (sid === 0x10) { ext = d[0] === 0x03; u = [0x50, d[0], 0, 0x32, 0, 0xC8]; }
            else if (sid === 0x3E) u = null;
            else if (sid === 0x22) u = [0x62, d[0], d[1], ext ? 3 : 1];
            else if (sid === 0x2E) u = !ext ? [0x7F, 0x2E, 0x7F] : (d[2] >= 1 && d[2] <= 12 ? [0x6E, d[0], d[1]] : [0x7F, 0x2E, 0x31]);
            if (u) setTimeout(() => subs.sendTasuResponse({ udsResponse: Buffer.from([0, 0, 0, 0, 0, 0, p.targetAddress, 0, 0].concat(u)), errorCode: 'NO_ERROR' }), 30 + Math.random() * 40);
            return Promise.resolve({ TasuErrorEnum: 'NO_ERROR' });
        },
    };
};
