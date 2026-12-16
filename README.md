# ker_ambient

Own ambient light app for ker7123's 2020 BMW G02 X4 M40i (MGU, iDrive 7). MGU Store source: add this repository (`mgu-repo.json`).

## Centre display app

The native ID7 app is in [apps/ker_ambient_center](apps/ker_ambient_center). It targets the G02's 1920 × 720 centre display and uses the MGU renderer's touch-enabled app area. The nine zones and three full-cabin presets use the existing Unix socket in service 0.6.3. The dashboard groups IDs 9 and 10. The existing Ambient test app still handles individual light IDs and RGB boundary tests.

Add `ker7123/ker_ambient` as an MGU Store source on branch `main`. The Store reads the app and service versions in `mgu-repo.json`. On install or update, it supplies the BMW SDK from the head unit and runs `tools/build_center.py` there to produce the Korean OAP package. The repository carries the application source and the SDK-free build tools.

For releases, keep the centre app version in `apps/ker_ambient_center/app.json` and `mgu-repo.json` in sync. The app requires a touch-capable MGU renderer. The bundled build and runtime subset comes from the [MIT MGU App Kit](https://github.com/cauliflowermossgrape/idrive7-apps/tree/3fed1429b8f77b0b46d3aec0aec455f03296d4e8). To regenerate it, run `python tools/vendor_center_kit.py <pinned App Kit checkout>`.

The hardware applies solid RGB when the slider is released or the HEX code is confirmed. The service uses the BDC's timed override of up to 254 seconds. In **Effects**, select Solid, Fade or Rainbow and run the light effect trial on the selected zone. The BDC runs one short sequence and then restores the previous lighting. Fade and rainbow advance in steps at the pace of the BDC replies.

### Test without the car

Run `node test/ambient-smoke.js` from this repository. It starts an isolated simulated BDC and checks all nine zones, presets, effects, PDC, and the blind-spot/turn-signal sequence.

To try those inputs from the centre UI, run the App Kit emulator and the service with the same `KER_AMBIENT_CTL` path. Start the service with `KER_AMBIENT_FAKE=1` and use a separate `KER_AMBIENT_STATE` directory. **Settings** shows the simulated PDC, blind-spot and right-turn buttons when connected to the simulated service. The simulated signals expire just as live samples do.

### Parking light trial

The switch in **Special functions** enables a supplementary cabin light test for the current service session. The app reads the 8 named sectors in each PDC front/rear packet and the 6 flank protection fields per side from FASuS. The December 9 logs contain 344 front, 662 rear, 856 left-flank, and 1,349 right-flank samples. Each corner uses the mid-door lamp (IDs 13, 2, 16 and 5). The provisional raw-value thresholds are green up to 100, amber up to 60 and red up to 30. Values 253–255 clear that sensor's contribution, and samples age out after 2.5 seconds. The side groups provisionally use the first three values for the front door and the last three for the rear door.

In **Settings**, select a single cabin position and run its light test. The center panel reports the elapsed time to the BDC replies and the number of acknowledged lamps. Use a video to measure when the lamp visibly changes. Below that, compare the last raw sensor values with a measured distance and verify front/rear and left/right ordering. Unrecognized message structures are logged in `/var/opt/ker-ambient/log/ambient.log`. The app leaves the factory PDC displays and warnings to the vehicle.

### Blind-spot light trial

The switch in **Special functions** enables the supplementary blind-spot light for the current service session. It uses the catalog's `lateralCollisionAvoidanceQualifiers` and its typed left/right lane-change warning stages. An active warning lights the front upper door strip on that side steady amber (14 left, 3 right). The driver's same-side turn signal changes it to flashing red, including when the app's separate turn-signal lighting toggle is off. The opposite turn signal and hazards leave the warning amber. If the driver cancels the turn signal while the warning remains, amber returns. A warning takes priority on its side. When the warning clears, that strip resumes the app's turn signal lighting if it is active or returns to the prior lighting.

The December 9 logs show the LCA proxy initialized, with service availability false and no warning samples. The UI shows service availability and decoded stages. The service records the raw mirror event for comparison in a live test. Stage decoding was verified with catalog-based samples. Live warning receipt, timing and the vehicle's physical lights require an on-car check.

## 0.3.0: turn signal light

The front door top line of that side (ID 3 right, 14 left; both for the hazard lights) blinks amber with the car's own turn signal rhythm (640 ms). On/off from the centre screen app. The light tests of 0.1.x are still in the app.

| Store item | What it is |
|---|---|
| **Ambient light (ker7123)** (`ker-ambient` 0.6.3) | Background service. Sends the BDC job LAYERING_LIN_EIN (`2E DA 5E`, fallback `2E E3 D1`) over the head unit's diagnostic link. |
| **Ambient test** (`ker_ambient_test` 0.3.0) | Centre screen page: step through the IDs (each lit alone for 30 s), colour, 5 s light, sweep IDs 1–31, speed test, stop. |

Request bytes: `2E DA 5E [ID 0-31] [1 on / 0 off] [brightness 0-100] [R] [G] [B] [seconds 0-254]` to the BDC (0x40).
The BDC shows the colour for the given seconds and then the light goes back to normal by itself.

Only these requests can leave the service: the two light jobs, reads (`22`), session change (`10 01/03`) and tester present (`3E 80`).


## Planned (after the test)
- Blind spot (LCA): confirm live availability and the normal and acute stages against the factory mirror warning.
- Parking sensors: verify the raw distance unit, sensor order and visible response time on the car.

## Car results
- 2026-12-10, ker-ambient 0.1.0: `2E DA 5E` accepted by the BDC in the **default session** for IDs 1–31 (no extended session, no security access); lights around the cabin changed colour during the sweep.

## 0.6.4 / Center 0.3.4 — vehicle test update

Persistent PDC/LCA switches, read-only BDC D347 with engine-running gate, explicit preset select/apply/save/delete and completion acknowledgement. RGB changes avoid redundant OFF before ON, record individual BDC replies and refresh acknowledged session overrides after 180 s only when engine signal is fresh. This is not proof that the BDC physically retains the color. Turn fade is a conservative four-step 640 ms rise (160 ms spacing, 640 ms dark interval); no queued catch-up. Actual lamp timing, stock synchronization, PDC raw thresholds and G02 D347 support still require controlled validation. Factory warnings are not modified. All-off disables supplemental switches and clears custom overrides. Legacy Ambient test remains unchanged. Signal facts credited in docs/LCA-BDC-CANDIDATE.md.

## 0.6.5 / Center 0.3.5 (vehicle validation build)

Binary 640 ms indicator profile with 1% RGB floor, no OFF between edges. LCA flash also uses 1% RGB floor. Session colors retained for restoration; duplicate successful RGB values and unchanged status packets suppressed. Multi-zone effects and group selection. PDC uppermost mapping and FASuS active gate (160/162 observed in G02 logs; not a documented enum); native status qualifier logged for comparison. Opt-in four-door red breathing trial, roughly 9.6 s cycle, read-only door notifier. Actual brightness, physical timing, active qualifier, persistence and load require parked verification. No group-write protocol confirmed; requests remain serialized. Stock safety functions unchanged.

## 0.7.0 (2026-12-12) — one light manager

- `lights.js`: every function only says what it wants per light; one pump sends one BDC command at a time, always the most important light first (LCA > PDC > door > turn > effect > user colour > give back to the car) and always the newest value. Old values are never queued behind slow replies. When a function lets go, the light returns to the user colour (or to the car's own colour if the user set none).
- User colours (scenes, presets) are no longer a blocking task: a new colour replaces one still going out.
- PDC, LCA, door and turn signal no longer block each other (before: e.g. PDC could not even restore while the turn signal ran).
- LCA mirror reads (D347) go in when no light waits, else at most every 1.2 s (before: every 300 ms, also during the turn signal).
- Turn signal: phase timer says 100% / 1% amber; no separate send loop.
- "조명 원복" (stop) now only gives every light back to the car. It no longer switches turn/PDC/LCA/door off for good.
- New `decide` command: car tests A (new colour while on), B (ID 0 all at once), C (100%/1% blink), D (on/off blink). Results in results.txt.
- Options, off by default until the car tests answer them: `group` (ID 0 for the user colour when all lights share it: 3 commands instead of 18), `offFirst` (off before each colour change, the 0.1.5 rule).
- Not verified on the car.

## 0.7.1 (2026-12-12)
- Every RGB channel is capped at 254 in the one place every command goes through (`set()`): 255 is lost on the car, 254 works. Palette and raw-RGB tests no longer send 255. Legacy "Ambient test" app values of 255 are sent as 254.

## 0.7.2 (2026-12-12)
- Lane change warning: the `requestWarningSteeringWheelExteriorMirror` EVENT is now asked for as a broadcast in the generated proxy (it went in as an attribute, so the car's proxy answered `Unknown event` and nothing arrived). Same fix as ker-log 1.0.0 (ker7123/ker_tools). Not verified on the car.
- Repo clean-up: old app trees (Ambient test 0.2.0), the stale GEMINI.md / NEXT-SESSION.md / TEST-PLAN.md removed. Drive logs and USB copies now live in ker7123/ker_tools (KER Log).

## Center 0.3.6 (2026-12-12)
App icon (`apps/ker_ambient_center/icon.png`, 140×140, tile 130×130 with a 5 px clear margin like the other ID7 app icons).

## 0.7.3 / Center 0.3.7 (2026-12-13)
- Car result (2026-12-12): turn, door and blind-spot lights stayed in their first colour (amber stayed on). A light that is on ignores a new colour, so 100%/1% never dimmed.
- Every colour change now switches the light off first (was the `offFirst` option, now always on; `liveColor` turns it off for tests).
- Blink dark half (turn signal and blind spot), setting `blink`: `off` (default, one off command; the car's own colour may show) or `dim` (off, then 1% amber; two commands, can lag). Center: 특수 기능 → 깜빡임 방식 끄기 / 1%.
- New `blinkTest` (Center: 비교 시험, parked): driver door top blinks 6× on/off, then 6× on/off+1%, timing in results.txt.
- Center 설정 page: 차량 결정 시험 button (the `decide` tests A–D).
- Priority: blind spot > open door > turn signal > PDC > user colour (PDC was second).
- PDC colours only with the engine running and the gearbox not in P (gear from Powertrain.dataDisplayGearboxSecure, as ker-cluster). After parking the PDC lights had stayed on.
- ambient.log: every turn-signal command (`turn cmd ID 14 on|off ok N ms`), gear changes, `PDC allowed`.
- Checked with the fake BDC (tests pass); not verified on the car.

## 0.7.4 / Center 0.3.8 (2026-12-13)
- **시동 시 저장 색 자동 적용** (`autoApply`, 기본 켜짐): 서비스가 시작된 뒤 처음 엔진이 돌면 저장된 9개 영역 색을 켬. 예전에는 장면을 눌러야만 켜졌음.
- **오토 스톱 중에도 색 유지**: 내 색 재전송 조건이 "RPM > 0"에서 "엔진이 돌거나, 5분 안에 돌았고 P가 아님"으로 바뀜. 측후방 D347 읽기와 PDC 조건도 같음. 예전에는 신호 대기 중 엔진이 서면 4분 뒤 순정 색으로 돌아갔음.
- **밝기** (Center 새 탭 `밝기`): 주간·야간 밝기 10/25/40/60/80/100%, 야간 자동(전조등 `Vehicle2.statusLightStatus.statusDippedBeam`: 켜지고 15초 뒤 야간, 꺼지고 60초 뒤 주간 — 터널 대비). 내 색에만 적용, 깜빡이·측후방·문 열림은 항상 100%.
- 밝기 방식: `색 값`(RGB를 낮춤, 확실히 동작) / `밝기 값`(명령의 밝기 바이트, 지금까지 항상 100 — 차에서 동작 확인 필요). `비교 시험`(주차 중): 운전석 도어 상단에 주황 100/40/10%를 밝기 값으로, 그다음 색 값으로 보여 줌.
- 끄기 명령이 실패하면 3초가 아니라 0.5초 뒤 다시 보냄 (12-13 로그: `light 14 off: no reply` 두 번 → 주황이 남던 원인 후보).
- 테스트: `node test/ambient-bright.js` (자동 적용, 밝기 두 방식, 야간, 경고 100%). 가짜 BDC로만 확인, 차에서는 미확인.

## 0.7.5 (2026-12-13)
- 밝기 탭 `비교 시험`에 **C) 끄지 않고 밝기 값만 바꾸기** 추가: 운전석 도어 상단 주황을 켠 채 밝기 값 100 → 90 → … → 10% (1.2초 간격), 이어서 100 ↔ 10%를 깜빡이 박자(0.64초)로 8번.
  목적: 끄는 순간이 없으면 순정 색이 끼어들 틈이 없음. 차가 켜진 조명의 밝기 값 변경을 받아들이면 깜빡이·측후방·문 열림을 이 방식으로 바꿀 예정. 결과는 results.txt `bright C …`.


## 0.7.6 / Center 0.3.9 (2026-12-14)
차 시험 결과(12-14): A 밝기 값 ○, B 색 값 ✕(켜진 조명은 새 색을 무시), C 켠 채로 밝기 값 단계·깜빡임 ○.
- 깜빡이·측후방 깜빡임: 조명을 끄지 않고 밝기 값만 100% ↔ 어두운 쪽으로 바꿈(깜빡임 방식 `밝기 값`, 기본). 깜빡이는 사이 순정 색이 들어올 틈이 없음.
- 문 열림: 빨강을 켠 채로 밝기 값 10→25→60→100% 반복.
- 내 색 밝기: 기본 `밝기 값`. 주간·야간 전환 때 조명을 끄지 않음.
- 밝기 탭: `밝기 방식` 줄 → `깜빡임 어두운 쪽` 1/5/10/20%(기본 10%). 시험 진행 단계는 아래 줄 전체에 표시(버튼에 잘리던 문제).
- 기존 설정은 한 번 `밝기 값` 방식으로 옮김(rev 2).
- 남은 끄는 순간: 내 색 → 주황(깜빡이 시작), 주황 → 내 색(끝), 주황 ↔ 빨강(측후방 2단계). 색이 바뀌므로 한 번 끔.
- `추가 시험`(주차 중, 운전석 도어 상단): D) 켠 채로 파랑+밝기 90% → 색이 바뀌면 시작·끝의 끄는 순간도 없앨 수 있음. E) 10 → 5 → 1% 후 100 ↔ 1% 깜빡임 → 어두운 쪽 값 정하기.

## 0.7.7 / Center 0.3.10 (2026-12-14)
ambient_config(cauliflowermossgrape/idrive7-apps, 사용자가 처음 쓰던 앱)에서 참고한 것:
- 깜빡임의 어두운 쪽: 끄지 않고 "켠 채로 검정·밝기 0". 순정 색이 아님. → 밝기 값 0% 허용, 깜빡임 어두운 쪽에 0% 추가.
- 색 변경: 끄지 않고 바로 보내고, 0.7초 뒤 한 번 더 보냄(첫 쓰기가 안 먹을 때 대비).
- 전체 동시 변경: 버스마다 NAD 0 한 번(2E DA 5E = 버스 1, 2E E3 D1 = 버스 2). 우리 ID 0은 버스 1만 써서 뒷좌석 발밑(7, 18)이 빠졌을 가능성.
- 유지 시간: 고정 색 60초(40초마다 갱신), 움직이는 연출 5초(3초마다 갱신). 깜빡임 2~3번 뒤 순정 색이 들어오던 것은 유지 시간이 끝난 뒤 갱신이 늦던 버그(#197).
- BDC 자체 문 열림 경고 모드(2E 48 04 <mode> <sec>)도 있음.
추가 시험: D(켠 채로 새 색 두 번, 밝기와 함께), E(10/5/1/0%, 검정 0%, 100↔0% 깜빡임), F(ID 0 버스 1, 버스 2).

## 0.7.8 (2026-12-14, 주행 결과 반영)
- 깜빡임 방식: 차에서 가장 잘 보인 것은 `밝기 값`(왼쪽 버튼). 버튼을 차례로 눌러 보다 `1% (색)`이 저장돼 있어서, 기존 설정(rev 2)은 한 번 `밝기 값`으로 되돌림(rev 3).
- 깜빡이·측후방·PDC·문 열림이 끝나고 내 색으로 돌아갈 때 가끔 순정 색이 남던 문제: 끈 뒤 0.25초 쉬고 내 색을 켬, 0.7초 뒤 같은 색을 한 번 더 보냄.
- 내 색으로 돌아가는 명령과 다시 보낸 명령을 로그에 남김(`base ID n … after …` / `again`) — 다음 주행 때 순정 색이 남는지 기록으로 확인.

## 0.8.0 / Center 0.4.0 (2026-12-15) — 테스트 탭
- 상단에 **테스트** 탭 새로 추가. 시험을 한 버튼에 몰아 두지 않고 종류별로 하나씩 나눔. 왼쪽에서 종류를 고르고 가운데에서 시험을 눌러 선택/해제, 오른쪽 **선택한 시험 실행**으로 고른 순서대로 실행(시험 사이 2초). **정지**는 바로 멈추고 조명을 돌려놓음.
- 선택 목록은 서비스가 config.json(`tests`)에 저장 → 앱을 닫거나 재부팅해도 남음. 결과는 시험마다 results.txt에 `test <id>: …` 한 줄, 화면에는 시험 목록 아래에 마지막 결과.
- 시험(모두 운전석 도어 상단 ID 14, 주차 중):
  - 깜빡임: `blinkLevel` 밝기 값 100↔낮은 쪽 0.64초 박자 · `blinkPaced` **새 방식** — BDC가 앞 명령에 답하면 다음 명령(320ms보다 빠르게는 안 보냄), 응답 시간과 실제 반주기를 기록 · `blinkZero` 100↔0% · `blinkOff` 켜기/끄기 · `blinkDim` 끄고 1% 색
  - 색 바꾸기: `colorLive` 켠 채로 새 색 · `colorTwice` 0.7초 뒤 한 번 더 · `colorOffFirst` 끈 뒤 새 색
  - 밝기 단계: `brightSteps` 100→10→5→1→0% · `brightBlack` 켠 채로 검정 0%
  - 원래 색 복귀: `restoreOnce` / `restoreTwice` — 파랑(내 색 대신) → 주황 깜빡임 3번 → 끄고 파랑으로 복귀(한 번 / 0.7초 뒤 한 번 더), 5초 지켜봄
  - 전체 한 번에: `allBus1` ID 0 버스 1 · `allBus2` 버스 1 + 2(뒷좌석 발밑 7, 18)
  - 기본 점검: `probe` 연결 확인 · `zones` 9개 영역 차례로 점등 · `speed` 명령 속도 20번
- 설정 탭의 **차량 결정 시험**, 밝기 탭의 **추가 시험** 버튼은 뺌 (명령 `decide`, `brightTest`는 그대로 동작). 연결 확인은 테스트 탭으로 옮김.
- 새 명령: `{"cmd":"testSelect","ids":[…]}`, `{"cmd":"testRun","ids"?:[…]}`; 상태에 `tests.run`(진행 중 시험), `tests.results`, `config.tests`.
- 테스트: `node test/ambient-tests.js` (선택 저장·재시작 후 유지·순서대로 실행·정지). 가짜 BDC로만 확인, 차에서는 미확인.

## 0.8.1 (2026-12-15, 주행 결과 반영)
- **깜빡임 어두운 쪽 0%**: 차 시험 영상(12-15)에서 100↔0%가 완전히 꺼지고 순정 색도 안 보임. 기본값을 0%로 바꾸고 기존 설정도 한 번 0%로 옮김(rev 4). 깜빡이와 측후방 깜빡임에 적용, 밝기 탭에서 다시 바꿀 수 있음.
- **순정 색으로 돌아가 남던 문제**: 12-15 로그에서 차가 멈추고 오토 스톱이 걸릴 때마다 BDC가 5~14초 응답하지 않음(9번 중 9번). 이때 우리 색이 풀리는 것으로 추정. 예전에는 그 뒤에 다시 보낸 조명이 깜빡이 쪽 하나뿐이고 나머지는 최대 3분 기다렸음(14:09 오른쪽 깜빡이 중 무응답 → 오른쪽만 복귀).
  - BDC가 다시 답하면, 그리고 엔진이 다시 걸리면 켜 둔 조명을 전부 다시 보냄(`lights sent again (n): …` 로그). 도어 앞쪽 상단(3, 14)부터.
  - 내 색 갱신 주기 180초 → 40초(ambient_config와 같음). 한 번에 하나씩, 깜빡이 중에는 미룸.
- 측후방이 끝난 쪽이 반대쪽 깜빡이에 밀려 유지 시간이 끝나면 순정 색이 나올 수 있던 것: 경고색 유지 2초 → 5초, 끝나기 2.5초 전이면 깜빡이보다 먼저 보냄.
- 첫 점등: 경고색으로 바꿀 때 끈 뒤 0.25초 쉬던 것을 없앰. 첫 점등은 박자와 상관없이 밝게 시작.
- **측후방 감지 색: 주황 → 노랑** `254,190,0` (깜빡이 주황 `254,90,0`과 구분). 그쪽 깜빡이를 켰을 때의 빨강 깜빡임은 그대로. 차에서 어느 노랑이 잘 구분되는지는 테스트 탭 `색 바꾸기` → `노랑 고르기`(`lcaYellow`)로 확인.
- **문 열림 빨간 경고**: 예전에는 문 하나의 조명 4개를 1.6초마다 한 단계씩 같이 바꿔 한 주기가 9.6초였음(명령 하나에 약 0.2초). 이제 도어 상단만 100%→0→100%를 2.5초에 한 번 부드럽게 오가고(문 2개 3.5초, 3개 이상 4.5초), 나머지 3개는 빨강으로 계속 켜 둠. 항상 그 순간의 밝기를 보내므로 응답이 늦어도 밀려서 쌓이지 않음. P단에서 문이 열려 있는 동안은 측후방 읽기를 쉼. 문 상태 로그는 바뀔 때만 남김. 테스트 `node test/door-fade.js`(명령당 약 0.2초).
- **테스트 탭에 `문 열림 경고` 추가** (Center 0.4.1): `doorFade` 앱 그라데이션 · `carDoorFL/FR/RL/RR` 차 내장 문 열림 경고(`2E 48 04 <23 운전석 | 24 왼쪽 뒤 | 25 조수석 | 26 오른쪽 뒤> 04`, ambient_config의 G20/G26 시험 설정 `doorCar`와 같은 명령). 명령 하나로 BDC가 직접 조명을 움직임. P단에서만 보내고 4초 뒤 저절로 끝남. X4에서 부드럽게 되면 실제 문 열림 경고를 이 방식으로 바꿀 예정.
  - ambient_config는 이 명령에 BDC가 한 번이라도 답하지 않으면 다시 켤 때까지 0↔100% 깜빡임으로 바뀜. 이 차의 BDC 무응답과 겹치면 그렇게 될 수 있음(추정).
- 테스트: `node test/lights-resync.js` (차가 색을 모두 풀고 8초 무응답인 상황). `node test/lights-resync.js <예전 lights.js>`로 0.8.0의 증상을 재현해 비교. 가짜 BDC로만 확인, 차에서는 미확인.

## 0.8.2 (2026-12-16, 차 확인 반영)
- **깜빡이를 켜자마자 다른 구역까지 순정 색으로 돌아가던 문제**: 앱은 앞문 상단(3, 14)에만 명령을 보냈고 BDC 무응답도 없었음. 모듈 점검을 멈춘 뒤에도 같았음 → 깜빡이가 켜질 때 차가 조명을 한꺼번에 되가져가는 것으로 추정.
  - 깜빡이가 켜지면 ID 0 명령 하나로 내 색을 전 구역에 다시 보내고(`all lights … by ID 0` 로그) 그다음 주황 깜빡임. 끝나고 2초 뒤 한 번 더.
  - BDC 무응답 뒤와 엔진 재시동 뒤도 같은 방식(18개를 하나씩 보내지 않음). 구역마다 색이 다르면 가장 많은 색을 먼저 보내고 나머지를 하나씩.
  - `allBus1` 차 확인(12-16): ID 0 하나로 켜져 있던 초록이 2열 풋등까지 모두 파랑으로 바뀜.
- 측후방 노랑: 차에서 고른 3번 `254,230,0`.
- **문 열림 경고를 깜빡이처럼**: 상단만 빨강 100↔0%, 0.64초 박자(문 2개 1.28초, 3개 1.92초, 4개 2.56초). 아래 3개는 빨강 고정. 그라데이션(0.8.1)은 뺌. Center 0.4.2는 시험 이름만 바뀜.
- 차 내장 문 열림 경고(`2E 48 04`)는 이 차 BDC가 네 문 모두 거부(0x31) → 앱이 직접 깜빡임.
- 테스트: `node test/lights-turn-drop.js`. 가짜 BDC로만 확인, 차에서는 미확인.
