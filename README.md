# ker_ambient

Own ambient light app for ker7123's 2020 BMW G02 X4 M40i (MGU, iDrive 7). MGU Store source: add this repository (`mgu-repo.json`).

## 0.2.0: turn signal light

The front door top line of that side (ID 3 right, 14 left; both for the hazard lights) blinks amber with the car's own turn signal rhythm (640 ms). On/off from the centre screen app. The light tests of 0.1.x are still in the app.

| Store item | What it is |
|---|---|
| **Ambient light (ker7123)** (`ker-ambient` 0.2.0) | Background service. Sends the BDC job LAYERING_LIN_EIN (`2E DA 5E`, fallback `2E E3 D1`) over the head unit's diagnostic link. |
| **Ambient test** (`ker_ambient_test` 0.2.0) | Centre screen page: step through the IDs (each lit alone for 30 s), colour, 5 s light, sweep IDs 1–31, speed test, stop. |

Request bytes: `2E DA 5E [ID 0-31] [1 on / 0 off] [brightness 0-100] [R] [G] [B] [seconds 0-254]` to the BDC (0x40).
The BDC shows the colour for the given seconds and then the light goes back to normal by itself.

Only these requests can leave the service: the two light jobs, reads (`22`), session change (`10 01/03`) and tester present (`3E 80`).

See [docs/TEST-PLAN.md](docs/TEST-PLAN.md) for the car test.

## Planned (after the test)
- Blind spot (LCA): amber, red blink with the turn signal.
- Parking sensors: the zone nearest the obstacle changes colour by distance (PDC front/rear 4+4 sectors, side protection 6+6).

## Car results
- 2026-12-10, ker-ambient 0.1.0: `2E DA 5E` accepted by the BDC in the **default session** for IDs 1–31 (no extended session, no security access); lights around the cabin changed colour during the sweep.
