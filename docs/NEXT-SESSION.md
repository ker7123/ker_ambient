# Where things stand (2026-12-10 01:00 KST) - read this first in a new chat

## Cluster (this repo, native/ker-cluster)
- ker-cluster 0.3.6 on the car: mode change animation STILL not seen (user, 2026-12-10).
  0.3.3 log cause was "refused asset ...: the service's pixel memory is full" (16 MB shared with the
  cluster-redline HUD app). 0.3.6 moved masks/needles to etc2 (~4 MB steady, ~6.5 MB peak) and falls back to a
  change without animation when a picture is refused. Need: /var/opt/ker-cluster/log/cluster.log from the car
  (Store "SOME/IP catalog -> USB" 1.3.0 copies it to mgu-export/cluster-app/) to see refused / "without animation" lines.
- Map on cluster (carplay-map 0.4.1) and the black box fix (cut-out over the gear letter): confirmed OK on the car.
- Signals verified: speed /64, RPM x0.25, temp -48, fuel L/65, gear PT.dataDisplayGearboxSecure dummy4,
  mode FES.statusFESVehicleDynamicSwitchHMI (COMFORT, SPORT_DYNAMIC, SPORT_INDIVIDUAL, SPORT_EXPERT = sport+, ECO_PRO_*),
  Auto Hold VSM.StandStillFunction.statusAutoH (indicator design: preview first).
- Turn signal and stock warning lights: drawn by BMW on top, fine. Blink: 640 ms period.

## Ambient light (ker7123/ker_ambient)
- Works: BDC job 2E DA 5E [ID][on][bright][R][G][B][sec] over TASU, default session. Light map: ker_ambient/docs/LIGHT-MAP.md
  (IDs 1-18; ID 0 = all but rear footwells). ~200 ms per command. New colour while on is ignored -> off first.
  Green > 128 lost on most modules.
- 0.2.0 pushed: front door top (3 right, 14 left) blinks amber with the car's turn signal. To test on the car:
  sync with the cluster arrow, 3-blink, hazard.
- Later: blind spot (LCA signal not received by the logger yet), parking sensors by zone.

## User preferences
- Korean replies. Design changes: preview first, ask before changing.
- Suggest a new chat when a session gets long.
