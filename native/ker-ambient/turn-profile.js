// SPDX-License-Identifier: MPL-2.0
'use strict';
function turnLevel(elapsed) {
    const phase = ((elapsed % 1280) + 1280) % 1280;
    if (phase >= 640) return 0;
    // Coalesce the 64 ms desired steps to at most four writes per rising edge.
    return Math.min(100, (Math.floor(phase / 160) + 1) * 25);
}
module.exports = { turnLevel };
