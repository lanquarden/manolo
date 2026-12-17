# Synthetic family scheduling (#207)

**PASS on stock Linux, offline.** The post-review run `f63940cbf0c8` at `40ee3cf` passed on the first attempt with fresh homes, relay state and journals. The real Manolo relay polled one synthetic Telegram bot over a loopback Bot API. Three [pilot HTTP endpoints](routing-home.mjs), not Pi workers, verified signed turn admission before dispatch. Each endpoint was bound to a separate stock Infinitary home and bridge journal (Linux amd64 `0.8.20-alpha.208`, AXI `16.0.0`). Stock ran the captain command; a deterministic local provider supplied replies, and the trusted pilot driver coordinated the exchange. This was not autonomous scheduling or live inference.

## Audience and authority

- **Telegram:** Alice (`101`) and Bob (`202`) each had an exact personal DM route (`dm-a` and `dm-b`) and were allowlisted in room `-1001` (`family`). Bob's exact `PILOT207 weekends` room message triggered the one schedule. The tagged private canaries went only to their own DMs; the room got one shortlist: **2030-01-12, 2030-01-26**. Room replies are visible to everyone with [room access](../../docs/messaging.md#opt-in-telegram-rooms); the allowlist controls who can trigger a turn, not who can read it.
- **Directed Inbox:** `family → dm-a/dm-b` carried two requests; `dm-a/dm-b → family` carried two availability masks. The [driver](scheduling.mjs) explicitly dispatched the personal turns, authenticated recipient read-back of all four distinct notes, and intersected the masks. An [Inbox note](../../docs/architecture.md#inter-agent-inbox) does not start a turn. Private canaries stayed out of the family stock history, which recorded only the request and its fixed reply. The family Inbox **does** contain both masks, readable by the trusted fixture's `family-reader`, configured as the family browser owner. This is not a narrow production permission; the room gets only the intersection, not the masks, personal histories, or Inbox access.
- **Preference, not effect approval:** Room eligibility grants no right to answer. The [private preference fixture](preference.mjs) verified Alice's exact Basic browser session (`alice` / `dm-a`) against the relay and accepted only a choice bound to the exact schedule ID and revision. Alice recorded January 12 once; identical submissions returned the same receipt. Telegram answers, Bob and the family roles, wrong IDs, stale revisions, unoffered dates and changed choices were refused. There was no stock card press, calendar access, booking or approval to act.

## Evidence and limits

Five sends and five stock converse calls produced `2/2/1` rounds, with no resubmission. The 10 s deadline passed; **3.606 s** measured family stock dispatch to the last observed stock reply, not relay admission-to-delivery latency. The controller rejected 15 calls before AXI dispatch. Bounded thread and last-turn read-back agreed, with five unique, exact bridge markers and unchanged stock projections before relay restart, after restart and after revocation. Stock homes stayed up. Relay restart preserved all four notes and the exact preference receipt. The revoked reopen removed Alice's grants and all scheduling edges, refused new scheduling and preserved surviving owner views. The direct probe of the formerly enabled `dm-b → family` edge returned **HTTP 403** without a stock call. Cleanup found no remaining scoped containers, relay, profiles or journals.

The stock run's trusted synthetic notification probe returned HTTP 400 for `family` targeting Bob's DM despite its Inbox edge. A [separate notification test](../../test/infinitary-scheduling-notify.test.mjs) checked that no job was queued and used `dm-b` as the positive control (HTTP 202 and one synthetic delivery, no stock calls). Neither is evidence about live Telegram. Scheduling did not pair devices, test durable reconnect or forced recovery, establish production authorization, or show that an external effect can safely be replayed.

## Reproduce offline

From the current Manolo repository root with dependencies installed, run the fixture regressions. These exercise the real relay and journals **over mock AXI**, not the stock app.

```sh
node --test test/infinitary-scheduling*.test.mjs test/infinitary-preference.test.mjs
```

For stock:

1. Use the [pinned offline setup](offline/README.md#build-and-isolate) with cached assets only. Start three fresh rootless `--network none` containers without mounts, published ports or forwarded credentials. Verify the pinned package, proof, bridge, provider and staged models. In private Xvfb disable telemetry and enable the local command, then stop the desktop and start each same profile windowless. Set `PILOT207_SCHEDULE_HOME` to its home; set `PILOT207_FREE_MASK` to `1101` for `dm-a`, `0111` for `dm-b`, and leave it unset for `family`.
2. Run [`proveScheduling({root, stocks, inspect})`](scheduling-proof.mjs) with an empty private root and three `{bridge, history(limit)}` bindings. The proof opts into pilot-only `connected: true` on the routing fixture. Bind AXI by exact container/profile with distinct journals; allow only health, bounded thread, last-turn and the once-only marked prompts for that home. Verify empty histories, exact deliveries and unchanged projections at `before-restart`, `after-restart` and `after-revoke`; then verify teardown of all owned state and processes.

The fence admits one schedule request per disposable root, including across relay reopen. It is not a general retry mechanism: an ambiguous submission is held for read-back, never automatically replayed or replaced. Stop if evidence is missing or disagrees; do not resend. The [next gate](README.md#adoption-gate) remains isolated; no rollout or deployment.
