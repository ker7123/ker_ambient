# Gemini 인수인계 (ker_ambient) — 2026-12-10 기준

이 파일은 Claude에서 작업하던 내용을 Gemini가 이어받기 위한 문서입니다. Gemini CLI는 저장소 최상위의 `GEMINI.md`를 자동으로 읽습니다. 웹 Gemini라면 이 파일과 아래 문서들을 먼저 읽어 주세요.

먼저 읽을 것 (순서대로):
1. 이 파일
2. `docs/NEXT-SESSION.md` — 마지막 세션 끝 상태 (영문, 계기판 프로젝트 내용도 섞여 있음)
3. `docs/LIGHT-MAP.md` — 차에서 확인한 조명 ID 지도와 색 규칙
4. `README.md`, `docs/TEST-PLAN.md`

## 사용자와 작업 방식
- 사용자: ker7123. 차량 2020 BMW G02 X4 M40i, 헤드유닛 MGU (iDrive 7, ID7 HMI), 좌핸들.
- **답변은 한국어로.** (코드·커밋·문서는 지금까지 영어로 써 왔음)
- 디자인(화면·표시) 변경은 바로 고치지 말고 **미리보기를 먼저 보여 주고 확인받은 뒤** 수정.
- 세션이 길어지면 새 대화로 이어가자고 먼저 제안.
- 평일엔 대중교통이라 차에서 시험할 기회가 드묾 → 한 번 차에 갈 때 시험할 항목을 한꺼번에 정리해 줄 것.
- 차에 설치는 사용자가 MGU Store에서 이 저장소를 소스로 추가해서 함 (`mgu-repo.json`). 즉 **main에 push = 배포**. 버전 번호를 올리지 않으면 Store가 업데이트로 보지 않음.

## 이 프로젝트가 하는 일
기존 엠비언트 앱(색 변경 지연, 깜빡이·측후방 반응 안 됨)을 대신할, 사용자 차 전용 엠비언트 라이트 앱.

| 구성 | 경로 | 내용 |
|---|---|---|
| `ker-ambient` 0.3.0 (Store 이름 "Ambient light (ker7123)") | `native/ker-ambient/` | 부팅 시 시작하는 백그라운드 서비스 (Node 8, root, systemd `ker-ambient.service`) |
| `ker_ambient_test` 0.3.0 (Store 이름 "Ambient test") | `app/ker_ambient_test/` | 센터 화면 앱: 깜빡이 조명 on/off, ID 하나씩 켜기, 색, 스윕, 속도·팔레트 시험, 정지 |

### 색 제어 방법 (차에서 확인됨)
- BDC(진단 주소 0x40) 작업 LAYERING_LIN_EIN: UDS `2E DA 5E [ID 0-31] [1 켜기/0 끄기] [밝기 0-100] [R] [G] [B] [초 0-254]`. 예비로 `2E E3 D1`(같은 바이트).
- 헤드유닛 자체 진단 통로 TASU(`com.harman.infotainment.systemfunctions.tasu.tasu.InternalTasu`)로 보냄 → `native/ker-ambient/tasu.js`.
- **기본(default) 세션에서 바로 됨**, 보안 접근 불필요. 지정한 초가 지나면 BDC가 알아서 원래 조명으로 돌아감.
- 안전장치: `ambient.js`의 `ALLOWED`에 있는 요청(조명 작업 2개, 읽기 `22`, 세션 `10 01/03`, `3E 80`)만 나갈 수 있음. **이 목록을 넓히지 말 것** — 차의 다른 설정을 쓰는 요청이 나가면 안 됨.

### 차에서 알아낸 규칙 (`docs/LIGHT-MAP.md` 요약)
- 조명 ID 1–18 (19–31은 없음). ID 0 = 뒤 발밑(7, 18) 빼고 전부, 하지만 색 변경은 일부 누락 → 앱에선 ID별로 보낼 것.
- 앞 도어 상단: 오른쪽 **3**, 왼쪽 **14**. 뒤 도어 상단 6(우)·17(좌).
- 명령 1개 ≈ 200 ms (전송 호출 자체 ~290 ms). 안 기다리고 보내도 빨라지지 않음.
- **켜진 상태에선 새 색이 안 먹음 → 항상 끄고 나서 새 색으로 켤 것.**
- **G 값 255는 대부분 모듈에서 0처럼 사라짐 → G는 128 이하로.** (예: 노랑 255,255,0 → 빨강으로 보임). R·B는 255 가능.
- 주황(깜빡이용) = `[255, 90, 0]`.

### 0.3.0 깜빡이 조명 (코드는 push됨, 차 시험 전)
- 신호: SOME/IP `de.bmw.body.Light`의 필드 `Indicators`를 듣기만 함 (`signals.js`). `statusIndicateDirection`에 RECHTS_EIN/LINKS_EIN/BEIDE_BLINKER_EIN, `statusIndicateDirectionStop`에 NEUEN_BLINKTAKT(새 주기)·SYNCHRONISATION(재동기). 켜고 끌 때만 오고 박자는 오지 않음 → 앱이 640 ms 주기(320 켜짐/320 꺼짐)로 직접 깜빡임, 명령 지연 때문에 `LEAD_MS`(기본 100 ms) 먼저 보냄.
- 오른쪽 → ID 3, 왼쪽 → ID 14, 비상등 → 둘 다. on/off는 `/var/opt/ker-ambient/turn`에 저장.
- 센터 앱 ↔ 서비스: 유닉스 소켓 `/dev/shm/ker-ambient/ctl.sock`, 줄 단위 JSON (명령 목록은 `ambient.js` 맨 위 주석).
- 로그: `/var/opt/ker-ambient/log/ambient.log`, 시험 결과: `/var/opt/ker-ambient/results.txt`.
- PC에서 차 없이 돌려 보기: `KER_AMBIENT_FAKE=1`(가짜 BDC `fake_bdc.js`), 상태 폴더는 `KER_AMBIENT_STATE`, 소켓은 `KER_AMBIENT_CTL`로 바꿀 수 있음.

## 다음에 할 일
1. **차 시험 (0.3.0)**: 계기판 깜빡이 화살표와 박자가 맞는지, 3번 깜빡임(차선변경 원터치), 비상등. 어긋나면 `KER_AMBIENT_LEAD`/`PERIOD` 조정. 결과는 사용자가 영상·사진과 `ambient.log`로 줄 것.
2. **측후방(사각지대) 경고**: 신호 후보 `LateralCollisionAvoidance`(0xd005) 이벤트 `requestWarningSteeringWheelExteriorMirror`, 필드 `lateralCollisionAvoidanceQualifiers`. 아직 주행 로거로 수신 확인 못 함(주차 중엔 서비스가 안 열리는 듯). 계획: 사각지대 차량 = 그쪽 주황 고정, + 그쪽 깜빡이 = 빨강 빠른 깜빡임, 해제 = 원래 색.
3. **PDC(주차 센서)**: 장애물에 가장 가까운 구역 색을 거리별로 변경 (PDC 앞/뒤 4+4 구역, 측면 보호 6+6).
4. 사용자 희망(나중에): 신형 BMW 방향지시등 같은 연출 — 서서히 밝아지다 잠깐 100% 후 탁 꺼짐, 간격 설정 가능. 단, 명령 1개 ~200 ms라 부드러운 디밍은 어려울 수 있음 → 먼저 가능 범위 설명.

신호 기록 도구(`ker-drive-logger`, Store 이름 "Drive signal logger")와 USB 복사 앱은 다른 저장소 `ker7123/aa_map_cluster`에 있음 (`docs/DRIVE-LOG-NOTES.md`). 계기판(`native/ker-cluster`) 작업도 그 저장소이며 `docs/NEXT-SESSION.md` 앞부분이 그 내용.

## 수정·배포할 때 지킬 것
- 버전은 여러 곳에 있음 — 같이 올릴 것: `mgu-repo.json`(두 컴포넌트 + `requires`), `native/ker-ambient/component.json`, `ambient.js`의 `VERSION`, `ker-ambient.service`의 Description, `app/ker_ambient_test/mgu-app.json`, 앱 트리 폴더 이름 `ker_ambient_test@x.y.z/`(안의 `package.json`), README.
- 센터 앱 소스를 바꾸면 `app/ker_ambient_test/ker_ambient_test.src.tgz`와 `ker_ambient_test@x.y.z.src.tgz`를 다시 묶어야 함 (내용: `mgu-app.json`, `release.json`, `src/`, `ker_ambient_test@x.y.z/` 트리). 지금 두 파일은 같은 내용.
- 차의 Node는 8 → 옵셔널 체이닝(`?.`), `??` 등 최신 문법 금지.
- ID7 화면 주의: 행의 표시/숨김을 바꾸지 말고 TEXT와 ENABLED만 바꿀 것.
- 라이선스: 서비스 MPL-2.0, `tasu.js`는 MIT(cauliflowermossgrape bimmer-lab 기반, 표기 유지), 센터 앱 GPL-3.0-or-later(carplay_map_toggle 기반). IterioDev Ambient Light 코드는 PolyForm Strict라 **복사·참고 개조 금지**.
- 차에서 결과가 나오면 `docs/LIGHT-MAP.md`·README "Car results"와 `docs/NEXT-SESSION.md`를 갱신.
