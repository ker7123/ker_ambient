// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';

const net = require('net');
const mgu = require('./kit/mgu');
const G = require('./kit/gauges');

// ID7's 1920x720 display uses the kit's 1600x520 logical app page under native chrome.
const WIDTH = 1600, HEIGHT = 520;
const LIMIT = 254;
const SOCKET = process.env.KER_AMBIENT_CTL || '/dev/shm/ker-ambient/ctl.sock';
const UI = {
    bg: '#211d1b', panel: '#2d2724', editor: '#302925', dark: '#59504a',
    neutral: '#3b3938', text: '#fff5e9', dim: '#c7b7ab', accent: '#e08003',
    sel: '#e08003', selText: '#21170e'
};
const TABS = ['색상 지정', '효과 설정', '특수 기능', '밝기', '테스트', '설정'];
const TEST_TAB = 4;
// 0.4.0 테스트 tab: [kind, [[id, row text, short name for the picked list], ...]]; ids are the service's TESTS keys
const TEST_KINDS = [
    ['깜빡임', [['blinkLevel', '밝기 값 100↔낮은 쪽 · 0.64초 박자', '깜빡임 박자'],
        ['blinkPaced', '밝기 값 · 응답 오면 다음 명령 (새 방식)', '깜빡임 응답식'],
        ['blinkZero', '밝기 값 100↔0%', '깜빡임 100↔0%'],
        ['blinkOff', '끄기 깜빡임 (켜기 / 끄기)', '끄기 깜빡임'],
        ['blinkDim', '1% 색 깜빡임 (끄고 1%)', '1% 색 깜빡임']]],
    ['문 열림 경고', [['doorFade', '앱 그라데이션 (2.5초 주기)', '앱 그라데이션'],
        ['carDoorFL', '차 내장 경고 · 운전석 문', '내장 운전석'],
        ['carDoorFR', '차 내장 경고 · 조수석 문', '내장 조수석'],
        ['carDoorRL', '차 내장 경고 · 왼쪽 뒷문', '내장 왼쪽 뒤'],
        ['carDoorRR', '차 내장 경고 · 오른쪽 뒷문', '내장 오른쪽 뒤']]],
    ['색 바꾸기', [['colorLive', '켠 채로 새 색 (주황 → 파랑)', '켠 채로 새 색'],
        ['colorTwice', '켠 채로 새 색 두 번 (0.7초 간격)', '새 색 두 번'],
        ['colorOffFirst', '끈 뒤 새 색', '끈 뒤 새 색'],
        ['lcaYellow', '깜빡이 주황 → 측후방 노랑 후보 3개', '노랑 고르기']]],
    ['밝기 단계', [['brightSteps', '켠 채로 100 → 10 → 5 → 1 → 0%', '밝기 단계'],
        ['brightBlack', '켠 채로 검정 0%', '검정 0%']]],
    ['원래 색 복귀', [['restoreOnce', '깜빡임 뒤 한 번 복귀', '복귀 한 번'],
        ['restoreTwice', '깜빡임 뒤 두 번 복귀 (0.7초 뒤 한 번 더)', '복귀 두 번']]],
    ['전체 한 번에', [['allBus1', 'ID 0 전체 파랑 · 버스 1', '전체 버스 1'],
        ['allBus2', 'ID 0 전체 파랑 · 버스 1 + 2 (뒷좌석 발밑)', '전체 버스 2']]],
    ['기본 점검', [['probe', '연결 확인', '연결 확인'],
        ['zones', '9개 영역 차례로 점등', '영역 점등'],
        ['speed', '명령 속도 측정 (20번)', '명령 속도']]]
];
const TEST_NAME = {};
TEST_KINDS.forEach(([, list]) => list.forEach(([id, , short]) => { TEST_NAME[id] = short; }));
const LEVELS = [10, 25, 40, 60, 80, 100];
const EFFECTS = ['솔리드', '페이드', '레인보우'];
const CHANNELS = [['R', '#f47776'], ['G', '#81cc92'], ['B', '#7daaff']];
const HEX_KEYS = '0123456789ABCDEF'.split('');
const EMPTY = [224, 128, 3];
const CAR = { x: 91, y: 54, w: 326, h: 435 };
const ZONES = [
    ['dash', 116, 97, 276, 47],
    ['frontLeftUpper', 126, 187, 48, 107], ['frontLeftLower', 186, 187, 48, 107],
    ['frontRightLower', 274, 187, 48, 107], ['frontRightUpper', 334, 187, 48, 107],
    ['rearLeftUpper', 126, 332, 48, 107], ['rearLeftLower', 186, 332, 48, 107],
    ['rearRightLower', 274, 332, 48, 107], ['rearRightUpper', 334, 332, 48, 107]
];
const TRACK = { x: 550, w: 620, first: 232, gap: 88 };
const hex = rgb => '#' + rgb.map(v => v.toString(16).padStart(2, '0')).join('').toUpperCase();
const label = (cv, s, x, y, size, color, align) =>
    cv.text(s, x, y, size, color || UI.text, { align: align || 'left', font: 'label' });
const center = (cv, s, x, y, size, color) => label(cv, s, x, y, size, color, 'center');

mgu.run({
    start(ctx) {
        let socket = null, status = null, flight = null, pending = {};
        let flightSentAt = 0, flightId = null, seq = 0, deleteArm = null;
        let tab = 0, effect = 0, slot = 0, drag = null, digits = null;
        let selected = ['dash'];
        let testKind = 0, testSel = null;   // testSel: picked list sent, until the service's status shows it
        const effectKeys = ['solid', 'fade', 'rainbow'];
        let lastMessage = '';

        function current(key) {
            return pending[key] || (flight && flight[key]) ||
                (status && status.config && status.config.cabin && status.config.cabin[key]) || EMPTY;
        }
        function ready() {
            return !!(socket && status && /^up\b/.test(status.link) && status.config && status.config.cabin);
        }
        function command(message) { socket.write(JSON.stringify(message) + '\n'); }
        function flush() {
            if (!ready() || status.task || drag !== null || flight || !Object.keys(pending).length) return;
            flight = pending;
            flightSentAt = Date.now();
            pending = {};
            flightId = String(Date.now()) + '-' + (++seq);
            command({ cmd: 'scene', id: flightId, colors: flight });
        }
        function connect() {
            const client = net.createConnection(SOCKET);
            let buffer = '';
            client.setEncoding('utf8');
            client.on('connect', () => { socket = client; command({ cmd: 'status' }); });
            client.on('data', chunk => {
                buffer += chunk;
                let newline;
                while ((newline = buffer.indexOf('\n')) >= 0) {
                    const line = buffer.slice(0, newline);
                    buffer = buffer.slice(newline + 1);
                    let message;
                    try { message = JSON.parse(line); } catch (e) { continue; }
                    if (message.ev !== 'status') continue;
                    status = message;
                    if (flight && message.sceneResult && message.sceneResult.id === flightId && !message.task) {
                        lastMessage = message.sceneResult.ok ? '조명 적용 완료' : '조명 일부 또는 전체 적용 실패';
                        flight = null; flightId = null;
                    } else if (flight && !message.task && Date.now() - flightSentAt > 15000) {
                        flight = null; flightId = null; lastMessage = '적용 응답 없음 · 다시 선택';
                    }
                    flush();
                }
            });
            client.on('error', () => {});
            client.on('close', () => {
                socket = status = null;
                flight = null; flightId = null;
                lastMessage = '서비스 재연결 · 적용 상태 확인';
                setTimeout(connect, 1000);
            });
        }
        connect();

        function rgb() {
            return selected.length ? current(selected[selected.length - 1]) : null;
        }
        function setColor(color) {
            selected.forEach(key => { if (hex(current(key)) !== hex(color)) pending[key] = color.slice(); });
            lastMessage = '';
        }
        function selectGroup(keys) {
            selected = keys.every(k => selected.includes(k)) && selected.length === keys.length ? [] : keys.slice(); digits = null;
        }
        function toggleZone(key) {
            selected = selected.includes(key) ? selected.filter(item => item !== key) : selected.concat(key);
            digits = null;
        }
        function setChannel(index, value) {
            const color = rgb().slice();
            color[index] = Math.max(0, Math.min(LIMIT, value));
            setColor(color);
        }
        function changeTab(index) {
            tab = index;
            digits = null;
            if (drag !== null) { drag = null; flush(); }
        }
        ctx.onTab(changeTab);
        ctx.onTouch((phase, x, y) => {
            if (phase === 1) {
                if (tab !== 0 || !selected.length || digits !== null || x < TRACK.x - 12 || x > TRACK.x + TRACK.w + 12) return false;
                const index = Math.round((y - TRACK.first) / TRACK.gap);
                if (index < 0 || index >= CHANNELS.length || Math.abs(y - TRACK.first - index * TRACK.gap) > 23) return false;
                drag = index;
            }
            if (drag === null) return false;
            setChannel(drag, Math.round((x - TRACK.x) / TRACK.w * LIMIT));
            if (phase === 3) { drag = null; flush(); }
            return true;
        });

        function button(cv, key, x, y, w, h, text, action, active) {
            const edge = active ? UI.accent : UI.dark;
            cv.roundRect(x, y, w, h, 9, active ? '#493220' : UI.neutral);
            cv.strokeRoundRect(x, y, w, h, 9, 2, edge);
            center(cv, text, x + w / 2, y + h / 2 + 8, 22, action ? UI.text : UI.dim);
            if (action) cv.target(x, y, w, h, action, key, 9);
        }
        function drawCar(cv, height) {
            label(cv, '조명 영역', 34, 60, 25);
            label(cv, String(selected.length) + ' / 9 선택', 473, 60, 20, UI.dim, 'right');
            const shift = -10;
            cv.roundRect(CAR.x, CAR.y + shift, CAR.w, CAR.h, 66, '#3b322c');
            cv.strokeRoundRect(CAR.x, CAR.y + shift, CAR.w, CAR.h, 66, 2, '#817266');
            cv.roundRect(CAR.x + 14, CAR.y + 14 + shift, CAR.w - 28, CAR.h - 28, 54, '#26211e');
            cv.strokeRoundRect(CAR.x + 14, CAR.y + 14 + shift, CAR.w - 28, CAR.h - 28, 54, 1, '#61534a');
            cv.roundRect(78, 137 + shift, 22, 46, 9, '#61534a');
            cv.roundRect(408, 137 + shift, 22, 46, 9, '#61534a');
            cv.polyline([[121, 88 + shift], [167, 72 + shift], [341, 72 + shift], [387, 88 + shift]], 2, '#736359');
            cv.polyline([[123, 450 + shift], [167, 467 + shift], [341, 467 + shift], [385, 450 + shift]], 2, '#736359');
            cv.line(254, 167 + shift, 254, 440 + shift, 2, '#55463e');
            [150, 210, 298, 358].forEach((x, i) =>
                center(cv, ['상', '하', '하', '상'][i], x, 174 + shift, 21, UI.dim));
            ZONES.forEach(([key, x, baseY, w, h]) => {
                const y = baseY + shift;
                const on = selected.includes(key);
                const color = on ? hex(current(key)) : '#aaa4a0';
                const cx = x + w / 2, cy = y + h / 2;
                cv.roundRect(x, y, w, h, 7, on ? G.mix(UI.editor, color, .3) : UI.neutral);
                cv.strokeRoundRect(x, y, w, h, 7, 2, on ? G.mix(UI.dim, color, .62) : UI.dark);
                if (key === 'dash') {
                    const title = '대시보드';
                    const left = cx - (cv.textWidth(title, 21, { font: 'label' }) + 20) / 2;
                    drawZoneDot(cv, left + 5, cy, color, on);
                    label(cv, title, left + 20, cy + 7, 21);
                } else {
                    drawZoneDot(cv, cx, cy, color, on);
                }
                cv.target(x, y, w, h, () => toggleZone(key), key, 7);
            });
            const keys=ZONES.map(z=>z[0]);
            const groups=[keys,keys.filter(k=>k==='dash'||/Upper$/.test(k)),keys.filter(k=>/Lower$/.test(k))];
            ['전체선택','상단선택','하단선택'].forEach((name,i)=>button(cv,'group-'+i,10+i*166,height-40,158,36,name,()=>selectGroup(groups[i]),selected.length===groups[i].length&&groups[i].every(k=>selected.includes(k))));
        }
        function drawZoneDot(cv, x, y, color, on) {
            if (on) {
                cv.circle(x, y, 11, G.withAlpha(color, .22));
                cv.circle(x, y, 6, G.mix(UI.dim, color, .58));
            }
            cv.circle(x, y, on ? 4.5 : 4, color);
        }
        function drawRgb(cv) {
            const color = rgb();
            const code = color ? hex(color) : '#------';
            label(cv, '색상 조절', 550, 60, 25);
            if (color && selected.some(key => hex(current(key)) !== code)) label(cv, 'RGB · 혼합', 1170, 60, 19, UI.dim, 'right');
            cv.roundRect(550, 78, 620, 90, 11, UI.bg);
            cv.strokeRoundRect(550, 78, 620, 90, 11, 2, UI.dark);
            label(cv, digits === null ? code : '#' + digits.padEnd(6, '-'), 577, 138, 47);
            cv.roundRect(910, 92, 239, 62, 8, color ? code : UI.neutral);
            if (color && digits === null) cv.target(550, 78, 348, 90, () => { digits = ''; }, 'hex', 11);
            if (digits !== null) { drawKeypad(cv); return; }
            CHANNELS.forEach(([name, tint], i) => {
                const y = TRACK.first + i * TRACK.gap;
                label(cv, name, TRACK.x, y - 21, 22, tint);
                label(cv, color ? String(color[i]) : '–', TRACK.x + TRACK.w, y - 21, 22, UI.text, 'right');
                if (!color) { cv.roundRect(TRACK.x, y - 7, TRACK.w, 14, 7, UI.neutral); return; }
                const low = color.slice(), high = color.slice();
                low[i] = 0; high[i] = LIMIT;
                // A bounded number of native rectangles avoids retaining a GPU ramp for every live RGB value.
                cv.roundRect(TRACK.x, y - 7, TRACK.w, 14, 7, hex(low));
                const strips = 31;
                for (let step = 1; step <= strips; step++) {
                    high[i] = Math.round(step / strips * LIMIT);
                    cv.fillRect(TRACK.x + step * TRACK.w / (strips + 1), y - 7,
                        TRACK.w / (strips + 1), 14, hex(high));
                }
                const at = TRACK.x + color[i] / LIMIT * TRACK.w;
                cv.circle(at, y, 13, UI.text);
                cv.circle(at, y, 9, code);
                cv.target(TRACK.x, y - 23, TRACK.w / 2, 46,
                    () => { setChannel(i, color[i] - 1); flush(); }, name + '-', 3);
                cv.target(TRACK.x + TRACK.w / 2, y - 23, TRACK.w / 2, 46,
                    () => { setChannel(i, color[i] + 1); flush(); }, name + '+', 3);
            });
        }
        function drawKeypad(cv) {
            HEX_KEYS.forEach((key, i) => button(cv, 'hex-' + key, 550 + (i % 8) * 78,
                185 + Math.floor(i / 8) * 64, 69, 54, key,
                digits.length < 6 ? () => { digits += key; } : null));
            button(cv, 'hex-cancel', 550, 322, 177, 54, '취소', () => { digits = null; });
            button(cv, 'hex-delete', 763, 322, 177, 54, '지우기', () => { digits = digits.slice(0, -1); });
            button(cv, 'hex-apply', 993, 322, 177, 54, '적용', digits.length === 6 ? () => {
                setColor([0, 2, 4].map(i => Math.min(LIMIT, parseInt(digits.slice(i, i + 2), 16))));
                digits = null;
                flush();
            } : null, digits.length === 6);
        }
        function drawEffects(cv) {
            label(cv, '효과 설정', 550, 60, 25);
            EFFECTS.forEach((name, i) => button(cv, 'effect-' + i, 550 + i * 211, 76, 198, 61, name,
                () => { effect = i; }, effect === i));
            label(cv, '화면 미리보기', 550, 185, 20, UI.dim);
            const color = rgb() || EMPTY;
            if (effect === 2) {
                cv.rampRect(550, 212, 620, 34, 8, ['#e56851', '#e9ab3a', '#73c97f', '#65a7e9', '#d182da']);
            } else {
                const gain = effect === 1 ? .4 + .6 * (Math.sin(Date.now() / 480) + 1) / 2 : 1;
                cv.roundRect(550, 212, 620, 34, 8, hex(color.map(v => Math.round(v * gain))));
            }
            const zones = selected.slice();
            const test = status && status.zoneTest;
            button(cv, 'effect-test', 550, 276, 620, 62, status && status.task === 'effect test' ? '조명 효과 시험 중' : '선택 영역 조명 효과 시험',
                ready() && !status.task && zones.length ? () => command({ cmd: 'effectTest', zones: zones, effect: effectKeys[effect], rgb: color }) : null);
            if (test && test.effect) label(cv, '시험 결과   ' + test.ok + '/' + test.total + '   ' + test.ms + ' ms', 550, 377, 20);
        }
        function drawSpecial(cv) {
            label(cv, '특수 기능', 550, 60, 25);
            const enabled = !!(ready() && status.turn && status.turn.enabled);
            label(cv, '깜빡이 연동', 572, 125, 25);
            toggle(cv, 'turn', 116, enabled, ready() ? () => command({ cmd: 'turn', on: !enabled }) : null);
            label(cv, 'PDC 연동', 572, 214, 25);
            const parking = ready() && status.pdc;
            label(cv, parking ? '설정 유지' : '서비스 연결 대기', 1018, 213, 20, UI.dim, 'right');
            toggle(cv, 'pdc', 205, !!(parking && parking.enabled),
                parking ? () => command({ cmd: 'pdc', on: !status.pdc.enabled }) : null);
            label(cv, '측후방 경고 연동', 572, 303, 25);
            const lane = ready() && status.lca;
            const laneText = !lane ? '서비스 연결 대기' : !lane.enabled ? '꺼짐' : lane.diagnostic && lane.diagnostic.error ? 'BDC 응답 확인 필요' : lane.diagnostic && !lane.engineRunning ? '시동 신호 대기' : !lane.seen || lane.available === false ? 'BDC 신호 대기' : '좌 ' + lane.sides.left + '  ·  우 ' + lane.sides.right;
            label(cv, laneText, 1018, 302, 20, UI.dim, 'right');
            toggle(cv, 'lca', 294, !!(lane && lane.enabled),
                lane ? () => command({ cmd: 'lca', on: !status.lca.enabled }) : null);
            const door=ready() && status.door;
            label(cv, '문 열림 경고', 572, 392, 25);
            label(cv,door && door.available ? '신호 수신' : '신호 대기',1018,391,20,UI.dim,'right');
            toggle(cv,'door',383,!!(door&&door.enabled),door?()=>command({cmd:'door',on:!door.enabled}):null);
            // 0.3.9: how the dark half of a blink is made (turn signal and blind spot). 밝기 값 = the light stays on and
            // only the brightness byte goes down (car-checked 2026-12-14), so the car's own colour never shows.
            const mode = ready() && status.config && status.config.features ? status.config.features.blink || 'level' : null;
            label(cv, '깜빡임 방식', 572, 470, 25);
            button(cv, 'blink-level', 760, 440, 130, 56, '밝기 값', ready() ? () => command({ cmd: 'blinkMode', mode: 'level' }) : null, mode === 'level');
            button(cv, 'blink-off', 900, 440, 130, 56, '끄기', ready() ? () => command({ cmd: 'blinkMode', mode: 'off' }) : null, mode === 'off');
            button(cv, 'blink-dim', 1040, 440, 130, 56, '1% (색)', ready() ? () => command({ cmd: 'blinkMode', mode: 'dim' }) : null, mode === 'dim');
        }
        // 0.3.8: brightness of the user's colours (day / night), auto colours at start; warnings stay at 100%
        function drawBrightness(cv) {
            label(cv, '밝기', 550, 60, 25);
            const light = ready() && status.config.light;
            const b = ready() && status.brightness;
            const rows = [['day', '주간 밝기', 98], ['night', '야간 밝기', 187]];
            rows.forEach(([key, name, y]) => {
                label(cv, name, 572, y + 36, 25);
                LEVELS.forEach((lv, i) => button(cv, 'lv-' + key + '-' + lv, 760 + i * 68, y, 62, 54, lv + '%',
                    light ? () => { const m = { cmd: 'brightness' }; m[key] = lv; command(m); } : null, !!light && light[key] === lv));
            });
            label(cv, '야간 자동 (전조등)', 572, 279, 25);
            const nowText = !b ? '' : b.dipped === null ? '전조등 신호 대기' : (b.night ? '지금 야간' : '지금 주간') + ' · ' + b.level + '%';
            label(cv, nowText, 1018, 278, 20, UI.dim, 'right');
            toggle(cv, 'night-auto', 270, !!(light && light.nightAuto), light ? () => command({ cmd: 'brightness', nightAuto: !light.nightAuto }) : null);
            const features = ready() && status.config.features;
            label(cv, '시동 시 저장 색 자동 적용', 572, 349, 25);
            toggle(cv, 'auto-apply', 340, !!(features && features.autoApply !== false), features ? () => command({ cmd: 'autoApply', on: features.autoApply === false }) : null);
            // 0.3.9: the brightness byte works on the car, so the method row became the dark side of a warning blink
            label(cv, '깜빡임 어두운 쪽', 572, 425, 25);
            [0, 1, 5, 10, 20].forEach((lv, i) => button(cv, 'low-' + lv, 760 + i * 54, 395, 50, 54, lv + '%',
                light ? () => command({ cmd: 'brightness', low: lv }) : null, !!light && light.low === lv));
            label(cv, '경고는 밝은 쪽 항상 100% · 밝기는 밝기 값으로 조절', 572, 485, 19, UI.dim);
        }
        function toggle(cv, key, y, on, action) {
            cv.roundRect(1074, y - 20, 94, 40, 20, on ? UI.accent : UI.dark);
            cv.circle(on ? 1146 : 1096, y, 15, on ? UI.selText : action ? UI.text : '#a99b91');
            if (action) cv.target(1048, y - 28, 122, 56, action, key, 20);
        }
        // 0.4.0 테스트 tab: kinds on the left, the kind's tests in the middle (tap = pick / unpick), the picked list
        // and run / clear / stop on the right. The picked list is kept by the service (config.json).
        function picked() {
            const saved = ready() && status.config.tests || [];
            if (testSel && testSel.join() === saved.join()) testSel = null;
            return testSel || saved;
        }
        function pick(id) {
            const list = picked().slice(), at = list.indexOf(id);
            if (at >= 0) list.splice(at, 1); else list.push(id);
            testSel = list;
            command({ cmd: 'testSelect', ids: list });
        }
        function drawTests(cv, height) {
            const list = picked(), run = ready() && status.tests && status.tests.run;
            const results = ready() && status.tests && status.tests.results || {};
            const running = !!(ready() && status.task === 'tests');
            label(cv, '종류', 34, 60, 25);
            TEST_KINDS.forEach(([name, tests], i) => {
                const n = tests.filter(([id]) => list.includes(id)).length;
                button(cv, 'kind-' + i, 34, 78 + i * 58, 440, 50, name + (n ? '   ·   ' + n + '개 선택' : ''), () => { testKind = i; }, testKind === i);
            });
            const [kindName, tests] = TEST_KINDS[testKind];
            label(cv, kindName, 550, 60, 25);
            label(cv, (kindName === '문 열림 경고' ? 'P단에서만 · ' : '운전석 도어 상단 · 주차 중 · ') + '누르면 선택 / 해제', 1170, 60, 18, UI.dim, 'right');
            tests.forEach(([id, text], i) => {
                const on = list.includes(id), now = run && run.id === id;
                button(cv, 'test-' + id, 550, 78 + i * 64, 620, 54, (on ? '✓  ' : '') + text + (now ? '   ·   진행 중' : ''),
                    ready() ? () => pick(id) : null, on);
            });
            let y = 78 + tests.length * 64 + 26;
            tests.forEach(([id, , short]) => {
                const r = results[id];
                if (!r || y > height - 10) return;
                const t = short + ':  ' + r.text;
                label(cv, t.length > 68 ? t.slice(0, 67) + '…' : t, 550, y, 17, UI.dim);
                y += 26;
            });
            label(cv, '선택한 시험 ' + list.length + '개', 1241, 60, 25);
            const shown = list.slice(0, 8);
            shown.forEach((id, i) => {
                const now = run && run.id === id;
                label(cv, (i + 1) + '  ' + (TEST_NAME[id] || id) + (results[id] && !now ? '   ✓' : ''), 1241, 100 + i * 30, 20, now ? UI.accent : UI.text);
            });
            if (list.length > shown.length) label(cv, '… 외 ' + (list.length - shown.length) + '개', 1241, 100 + shown.length * 30, 18, UI.dim);
            button(cv, 'test-run', 1241, height - 190, 326, 61, running ? '시험 중' : '선택한 시험 실행',
                ready() && !status.task && list.length ? () => command({ cmd: 'testRun', ids: list }) : null, running);
            button(cv, 'test-clear', 1241, height - 118, 157, 61, '선택 지우기',
                ready() && list.length && !running ? () => { testSel = []; command({ cmd: 'testSelect', ids: [] }); } : null);
            button(cv, 'test-stop', 1410, height - 118, 157, 61, '정지',
                ready() && status.task ? () => command({ cmd: 'stop' }) : null);
            const line = !ready() ? '조명 서비스 연결 대기' : run ? '진행 ' + (run.idx + 1) + '/' + run.total + ' · ' + (status.now || TEST_NAME[run.id] || run.id) :
                status.lines && status.lines[0] || '';
            if (line) label(cv, line.length > 40 ? line.slice(0, 39) + '…' : line, 1241, height - 25, 17, UI.dim);
        }
        function drawSettings(cv) {
            label(cv, '설정', 550, 60, 25);
            const zone = selected[selected.length - 1];
            const test = status && status.zoneTest;
            const parking = status && status.pdc;
            const zoneLabel = {
                dash: '대시보드',
                frontLeftUpper: '1열 좌 상', frontLeftLower: '1열 좌 하',
                frontRightUpper: '1열 우 상', frontRightLower: '1열 우 하',
                rearLeftUpper: '2열 좌 상', rearLeftLower: '2열 좌 하',
                rearRightUpper: '2열 우 상', rearRightLower: '2열 우 하'
            };
            button(cv, 'stop', 550, 77, 298, 60, '조명 원복',
                ready() ? () => { pending = {}; flight = null; flightId = null; drag = null; command({ cmd: 'stop' }); } : null);
            button(cv, 'zone-test', 870, 77, 300, 60, zone ? zoneLabel[zone] + ' 점등' : '조명 영역 선택',
                ready() && parking && !status.task && zone ? () => command({ cmd: 'zoneTest', zone: zone }) : null);
            label(cv, '시험은 테스트 탭에서 종류별로 골라 실행', 550, 180, 19, UI.dim);
            if (test) label(cv, 'BDC 응답  ' + zoneLabel[test.zone] + '   ' + test.ok + '/' + test.total +
                '   ' + test.ms + ' ms', 550, 241, 19);
            label(cv, 'PDC 마지막 원시값', 550, 282, 22);
            if (parking) {
                const channels = [['front', '전방'], ['rear', '후방'], ['left', '좌측'], ['right', '우측']];
                channels.forEach(([key, name], i) => {
                    const values = parking.last[key];
                    const text = values ? values.join('  ') : parking.format[key] === false ? '형식 확인 필요' : '수신 대기';
                    const freshness = values && !parking.ranges[key] ? '   (이전)' : '';
                    label(cv, name + '   ' + text + freshness, 550, 318 + i * 33, 18, UI.dim);
                });
            }
            if (parking && status.lca && ready() && status.link === 'up (fake)') drawSimulators(cv);
        }
        function drawSimulators(cv) {
            const parking = status.pdc, lane = status.lca;
            const raw = parking && parking.ranges.front;
            const obstacle = !!(raw && raw[4] < 253);
            const warning = !!(lane && lane.sides.right);
            button(cv, 'fake-pdc', 550, 441, 198, 62, 'PDC 모의', () => {
                command({ cmd: 'pdc', on: true });
                command({ cmd: 'fakePdc', source: 'front', v: [253, 253, 253, 253, obstacle ? 253 : 30, 253, 253, 253] });
            }, obstacle);
            button(cv, 'fake-lca', 761, 441, 198, 62, '측후방 모의', () => {
                command({ cmd: 'lca', on: true });
                command({ cmd: 'fakeLca', v: { qualifierLaneChangeWarning: 9,
                    statusLaneChangeWarning: { statusLaneChangeWarningLeft: 0, statusLaneChangeWarningRight: warning ? 0 : 1 } } });
            }, warning);
            button(cv, 'fake-turn', 972, 441, 198, 62, '우측 깜빡이 모의', () => {
                command({ cmd: 'fakeIndicators', v: { statusIndicateDirection: lane.indicator ? 'AUS' : 'RECHTS_EIN' } });
            }, !!lane.indicator);
        }
        function drawPresets(cv, height) {
            label(cv, '프리셋', 1241, 60, 25);
            const scenes = status && status.config && status.config.scenes || [];
            const idle = ready() && !status.task && !flight && !Object.keys(pending).length;
            for (let i = 0; i < 3; i++) {
                button(cv, 'slot-' + i, 1241, 75 + i * 84, 326, 65,
                    '프리셋 ' + (i + 1) + (scenes[i] ? '   ·   저장됨' : '   ·   비어 있음'), () => {
                        slot = i;
                        deleteArm = null;
                        lastMessage = '';
                    }, slot === i);
            }
            button(cv, 'load', 1241, height - 190, 326, 61, '선택 프리셋 적용', idle && scenes[slot] ? () => {
                deleteArm = null; command({ cmd: 'sceneLoad', idx: slot });
            } : null);
            button(cv, 'save', 1241, height - 118, 157, 61, '저장', idle ? () => {
                deleteArm = null; command({ cmd: 'sceneSave', idx: slot });
                lastMessage = '프리셋 저장 요청';
            } : null, idle);
            const armed = deleteArm && deleteArm.slot === slot && Date.now() - deleteArm.at < 3000;
            button(cv, 'delete', 1410, height - 118, 157, 61, armed ? '삭제 확인' : '삭제', idle && scenes[slot] ? () => {
                if (armed) { command({ cmd: 'sceneDelete', idx: slot }); deleteArm = null; }
                else deleteArm = { slot: slot, at: Date.now() };
            } : null, !!armed);
            const result = status && status.lines && status.lines[0];
            const failedPreset = result && /^Scene \d (save|delete) failed$/.test(result);
            const savedPreset = result && /^Scene (\d) (saved|deleted)$/.exec(result);
            const applied = result && /^Cabin: (\d+)\/(\d+) OK$/.exec(result);
            const partial = applied && applied[1] !== applied[2];
            const notice = failedPreset ? '프리셋 처리 실패' : savedPreset ? '프리셋 ' + savedPreset[1] + (savedPreset[2] === 'saved' ? ' 저장 완료' : ' 삭제 완료') : partial ?
                '조명 ' + applied[1] + ' / ' + applied[2] + ' 적용' : lastMessage;
            const line = !ready() ? '조명 서비스 연결 대기' : status.task || flight ? '차량에 적용 중' : notice;
            if (line) label(cv, line, 1241, height - 25, 17, UI.dim);
        }
        ctx.loop('MAIN', 4, () => {
            flush();
            const cv = ctx.canvas(WIDTH, HEIGHT).clear(UI.bg);
            if (!cv.own) {
                center(cv, 'mgu-render 터치 모드가 필요합니다', WIDTH / 2, HEIGHT / 2, 34);
                return ctx.ui.image('MAIN_GFX', cv);
            }
            const height = G.pageBottom(cv);
            cv.fillRect(0, 0, 510, height, UI.panel);
            cv.fillRect(511, 0, 695, height, UI.editor);
            cv.fillRect(1207, 0, 393, height, '#282320');
            cv.fillRect(510, 0, 1, height, UI.dark);
            cv.fillRect(1206, 0, 1, height, UI.dark);
            G.frame(cv, UI, TABS, tab);
            if (tab === TEST_TAB) drawTests(cv, height);
            else {
                drawCar(cv, height);
                [drawRgb, drawEffects, drawSpecial, drawBrightness, null, drawSettings][tab](cv);
                drawPresets(cv, height);
            }
            return ctx.ui.image('MAIN_GFX', cv);
        });
    }
});
