# Synthetic broker-owner specification

Run from the repository root with Node 26:

```sh
node --test test/broker-owner/*.test.mjs
```

This test-only companion to [the `ha-state-v1` design](../../docs/broker-owned-ha-state.md)
creates and removes disposable SQLite databases. Invented principals, a manual
clock, opaque owner-confirmation fixtures, and mock provider counters stand in
for external systems. The proposal interface always returns the same receipt
and has no status or execute operation. Only the exact current confirming
owner gets a minimized, non-retrievable result. An exact authenticated owner
denial durably revokes the pending challenge; forged or mismatched denials do
not revoke it. Each mock provider boundary
checks durable progress and current policy; effects already dispatched cannot
be recalled.

The witness is ordinary in-memory test state deliberately kept outside the
SQLite snapshot used for restore tests. It models one writer and a reservation
before each SQL commit: an interrupted checkpoint blocks further writers even
if the database is restored to the last acknowledged snapshot. Reopening
without an interrupted checkpoint retires pending reviews and marks interrupted
consumption or dispatch `unknown`; no reconciliation/reset API is modeled. A
response dropped after local settlement cannot be sent again; there is no real
client delivery guarantee here. One proposal per scope/generation and an active
window per scope are conservative fixture bounds, not a production admission or
rate-limit design.

No network, provider SDK, runtime broker, secrets, or package operations are
used. This does not establish authentication, timing indistinguishability,
crash-safe witness publication, distributed fencing, privacy of transport or
browser, provider permissions, safe release, or live readiness.
