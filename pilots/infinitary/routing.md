# Synthetic enrollment and routing pilot (#207)

**PASS on stock Linux, offline.** One shared synthetic Telegram bot identity used loopback Bot API polling against the [real Manolo relay](../../docs/architecture.md). Three simultaneously running stock Infinitary homes (Linux amd64 `0.8.20-alpha.208`, AXI `16.0.0`) had separate profiles and bridge journals. Three [pilot HTTP endpoints](routing-home.mjs), not Pi workers, verified signed turn admission before dispatch. Two native Linux controllers enrolled for control only; the family home had no device grant. This was an admission and messaging trial, with no production transport, credentials, or live inference.

## Identity and removal

The [pilot launcher](routing.mjs) configures mappings by hand: Alice / Telegram `101` → `dm-a`, Bob / `202` → `dm-b`, both allowlisted in room `-1001` → `family`. This is not self-service linking. The fixture selects a test-only Basic role, then checks the real authenticated `GET /api/session` for the expected person and home. Only then does a trusted operator callback use that exact home endpoint and its preassigned desktop. The caller cannot select an invitation or another desktop; there are no public enrollment or removal routes.

Device removal and routing removal are separate, not atomic. Close the relay, use stock **Remove** on Alice's actual personal controller, then reopen the relay on the same data root without Alice's browser grant, DM route, or family allowlist entry. Removing a route does not remove a Telegram chat member, redact history, or undo effects. The family home has one shared conversation; [room replies](../../docs/messaging.md#opt-in-telegram-rooms) are visible to everyone with room access, not just senders on the allowlist.

## Reproduce

From the Manolo root with dependencies installed, run the real relay and journal tests against mock AXI:

```sh
node --test test/infinitary-routing*.test.mjs
```

The tests also check the pilot HTTP admission boundary. In the mock-AXI revocation test, the revoked case skips read-back and delivery of Alice's pending reply and never submits her queued turn; the unchanged-membership control delivers both. Revocation does not erase the existing mock round. The stock run below did not test pending or queued turns.

For a stock rerun, use only disposable profiles and synthetic inputs:

1. Use the [pinned offline image and provider](offline/README.md#build-and-isolate) with three separate rootless `--network none` home containers. Enable [Infinitary command](offline/README.md#enable-the-local-command-in-the-gui) in each and start the same profile windowless. Start two fresh native desktops on private Xvfb in separate networkless containers. Verify loopback only, no host mounts or published ports, and empty conversation histories and device lists.
2. Bind one [bridge](bridge.mjs) per home to its exact profile and distinct private journal. Run AXI through a fixed same-user `podman exec` binding to that container. For `history(limit)`, return the `.value` from `infinitary-axi api inf:conversation:thread '{"limit":30}' --json`, substituting the given limit. For each personal controller, use a fixed-destination stdio tunnel between that desktop's and home's loopback device sockets, with no host listener. Follow the [native Control it from here flow](offline/desktop.md#open-and-pair-the-actual-desktop) with an invite addressed to the desktop's tunnel endpoint. Issue it only in the trusted callback and keep invite bytes out of logs, arguments, files, and screenshots. No device tunnel for `family`.
3. Run `proveRouting({root, stocks, pair, revoke, inspect})` from `pilots/infinitary/routing-proof.mjs` with a fresh private root and a plain object keyed by `dm-a`, `dm-b`, and `family`, each `{bridge, history(limit)}`. In `pair`, join only the designated personal desktop and check its stock `view` row and live socket (on Bob's second callback, read back his existing device). In `revoke`, remove Alice's exact controller and verify session closure. In `inspect`, read back public history and devices before and after the change. Require the exact tags and destinations below; stop on ambiguity instead of resending or re-enrolling. Close and remove the owned tunnels, containers, and scratch state; keep only sanitized observations.

## Observed stock proof

Offline run `42ca0aa31da5` used a separate scratch acceptance driver. The two native joins produced distinct `view` devices; wrong-home, invalid browser owner, family and unknown-agent requests made no pairing callback. Stock Remove cleared Alice's device and closed her socket. Bob retained the same device and still had one established socket; the family device list remained empty. After relay reopen, Alice's browser, DM and room requests were denied, and Bob's browser and both Telegram routes remained authorized.

| Home / synthetic chat | Exact reply tags before removal | Added after reopen | Final public rounds |
| --- | --- | --- | --- |
| `dm-a` / `101` | `alice-dm-1` | — | 1 |
| `dm-b` / `202` | `bob-dm-1` | `bob-dm-2` | 2 |
| `family` / `-1001` | `alice-room-1`, `bob-room-1` | `bob-room-2` | 3 |

The synthetic Bot API recorded six exact `sendMessage` deliveries with `PILOT207 reply <home> <tag>`. Unlinked and wrong DM pairs, an unknown group, a foreign sender in the family room, and Alice's two revoked routes produced no extra delivery or stock dispatch. Stock history had no extra, foreign, or duplicate tags; the applicable latest and previous turns matched the public thread. Bridge sends and stock converse attempts were `1/2/3` by home. The provider also closed `1/2/3` repeated empty stock wakes, not additional bridge conversations. A reoffered update was filtered at the mock Bot API cursor, not proof of exactly-once delivery.

The run does not establish durable reconnect, isolation of arbitrary task traces, files or credentials, or safe replay of external effects. See the [adoption gate](README.md#adoption-gate) for the next isolated check.
