# Car test, ker-ambient 0.1.0 (parked, engine on or ignition on)

1. MGU Store: add source `github.com/ker7123/ker_ambient`, install **Ambient light (ker7123)** and **Ambient test**.
2. Open **Ambient test**. First line: `link up`. Result lines show `BDC session read` and `BDC ambient status`.
3. **Light ID 1 red (5 s)**. Does any ambient light turn red for 5 s?
   - `OK` and a light changes: the route works.
   - `refused 33 (security access denied)` or `refused 22`: the BDC does not allow it from the head unit. Photo of the screen.
4. **Sweep IDs 1-31**: each ID is lit green for 3 s. Note (or film) which light changes at which ID shown on the screen.
5. Pick an ID that works, **Speed test**: 20 red/blue changes, the result line gives ms per change.
6. **Stop / lights back to normal**.
7. Photo of the page. Results are also in `/var/opt/ker-ambient/results.txt`.
