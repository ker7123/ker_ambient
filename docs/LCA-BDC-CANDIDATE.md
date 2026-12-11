# LCA BDC development candidate — not a vehicle release

Base: dab28ee2669bdc995da183d51aecd47407f2ffb9. Main and Store versions remain unchanged.

- Read-only BDC D347, via existing serialized TASU queue. No D347 write, no new session or wake command.
- Poll only with LCA enabled, fresh positive engine RPM from CDS, and available TASU. 300 ms minimum scheduling interval, one pending request, no retry burst, 30 s backoff on negative reply. Clear invalid/late/cancelled/stale samples; no warning based on old data.
- SOME/IP LCA remains subscribed for observations only; BDC is the candidate source. Existing turn-indicator and lamp mapping preserved.
- PDC/LCA flags persist in config.json; missing flags default false. Explicit all-off disables both; normal shutdown does not overwrite saved preferences.
- Existing lighting writes/priority logic is unchanged. RGB hold failure, preset UI, turn animation and map are separate work.

Signal reference: [Cluster Redline NOTICE](https://github.com/jaimeen77-cmyk/apps/blob/main/NOTICE.cluster-redline.md) credits akakingj/myapp-id7 and mlurker/bmw-idrive7-apps. No Redline code copied.

## Gates before release

Run node --check on the changed modules; node test/lca-bdc.js; node test/ambient-smoke.js. Validate persisted flags across reconnect/restart and explicit off, engine RPM availability, D347 support on G02, rejection/backoff, no contention with Redline or other diagnostic clients, response latency under existing light writes, and stock restoration on signal loss. Begin with parked/read-only checks; do not rely on this feature for safety. Factory alerts must remain unchanged. Use a controlled environment for comparison with the stock mirror indications. Do not install as a normal Store update before those gates are met.
