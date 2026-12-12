# Light IDs on ker7123's G02 X4 (BDC job 2E DA 5E), checked 2026-12-10

Seen by eye with Ambient test 0.1.1 (one ID at a time). LHD: driver = left.

| ID | Where |
|---|---|
| 1 | front right (passenger) door, bottom |
| 2 | front right door, middle |
| 3 | front right door, top |
| 4 | rear right door, bottom |
| 5 | rear right door, middle |
| 6 | rear right door, top |
| 7 | rear right footwell |
| 8 | passenger (front right) footwell |
| 9 | centre console, light low on the centre stack |
| 10 | front row, passenger side, top (dashboard) |
| 11 | driver footwell |
| 12 | driver door, bottom |
| 13 | driver door, middle |
| 14 | driver door, top |
| 15 | rear left door, bottom |
| 16 | rear left door, middle |
| 17 | rear left door, top |
| 18 | rear left footwell |
| 19-31 | nothing changes (no light there) |

Groups for the app:
- right side (turn signal right, blind spot right): 1 2 3 (front) + 4 5 6 (rear)
- left side: 12 13 14 (front) + 15 16 17 (rear)
- footwells: 8 front right, 7 rear right, 11 front left, 18 rear left
- centre: 9 centre stack low, 10 dashboard passenger side top
- 18 lights in all: IDs 1-18

## ID 0 and speed (2026-12-10, ker-ambient 0.1.3)
- ID 0 = every light at once, except the two rear footwells (7, 18).
- One command takes about 200 ms (speed test: avg 199-204, min 154-164, max 204-299); sending without waiting is not faster (the transport call itself takes ~290 ms).
- Red/blue every ~200-290 ms on one ID: red showed, then the light went off and blue never showed.
- 0.1.4: blink (on 320 ms / off 320 ms, orange) works on one ID and on ID 0. A new colour sent while the light is on is not taken: ID 0 stayed red, a single ID went off after red.
- 0.1.5: colour change = off, then on with the new colour: works on a single ID. On ID 0 some lights missed a change (green did not come on in a few), so ID 0 is not reliable for colour changes (repeat it, or address the IDs one by one).
- 0.1.5: pure green [0,255,0] shows nothing on quite a lot of the lights (also when sent to one ID).
- Pure green shows on: the door tops (3, 6, 14, 17) and the rear footwells (7, 18). Not on the others (door bottom/middle 1 2 4 5 12 13 15 16, front footwells 8 11, centre 9 10): likely a different LED module with fewer colours. Palette test (0.1.6) to find what they show.
- 0.1.6 palette test on a lower light: green does show. So the missing green earlier was most likely a light still on (step: 30 s) taking no new colour, not the module. Rule for the app: always off before a new colour.
- Palette video, front passenger door with the door lines and footwell (2026-12-10 01:00): red OK; green 255 = dark (only the top line showed it); green 128 OK;
  60,255,60 -> purple; lime 128,255,0 -> red; yellow 255,255,0 -> red; cyan 0,255,255 -> blue; blue OK; purple OK; orange 255,90,0 OK; white 255,255,255 -> purple.
  So on these modules a green value of 255 is lost (as if 0), green 128 works; red and blue take 255. Rule for the app: keep green at or below 128 until the limit is measured.

## Colour limit (user check, 2026-12-12)
- Green 255 is lost, but **254 works** (the earlier "green ≤ 128" rule is replaced). Rule for the app: every channel 0..254.
  From ker-ambient 0.7.1 `set()` caps R, G and B at 254 for every command (user colours, presets, effects, turn, PDC, LCA, door, tests).
