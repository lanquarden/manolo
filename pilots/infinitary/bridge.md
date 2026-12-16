# Infinitary bridge pilot (#207, check 5)

This is a Phase 1 experiment, not a Manolo route or service. It runs on the same
machine, account and loopback network namespace as one **disposable** Infinitary
home. Do not use personal profiles, volumes, accounts, provider credentials or
routes. Do not expose a port. Use only a scratch project, synthetic text, and a
credential-free local inference fixture if available. The upstream command acts
as the captain; this pilot does not establish a narrower authority.

## Run

1. In a disposable Linux environment use the stock `v0.8.20-alpha.208` amd64
   package (source `5f54890380fffedef297b62dfbb40e4afe1584d1`):

   ```sh
   printf '%s  %s\n' 7a3f3082dbc96fdfaad25173a700bef338536b0908671ea649de966592e62f74 \
     infinitary-0.8.20-alpha.208-linux-amd64.deb | sha256sum -c -
   ```

   Start the native app in the disposable account with an explicit data folder
   (`infinitary --user-data-dir="$INFINITARY_DATA"`, with the variable set as
   below). In **Settings → Integrations → Infinitary command**, enable the switch
   if off. No pairing is needed for this same-home desktop check. The adapter
   never reads or copies the local-door files; the stock command handles the
   disposable session internally. For restart testing, close the app normally
   and reopen with the **same** data path. Keep the same journal.
2. In the Manolo checkout, use Node 22+ and explicit disposable paths. Run the
   commands on the home machine, not from a crewmate shell:

   ```sh
   export INFINITARY_AXI=/usr/bin/infinitary-axi
   export INFINITARY_DATA=/absolute/path/to/disposable-app-data
   export MANOLO_BRIDGE_STATE=/absolute/path/to/private-bridge-journal
   mkdir -p -m 700 "$MANOLO_BRIDGE_STATE"
   bridge() { node pilots/infinitary/bridge.mjs "$@"; }
   bridge probe
   bridge send trial-1 'Remember the toy code BLUE17. Acknowledge it briefly.' --drop-ack
   bridge status trial-1
   ```

   `probe` must report release `0.8.20-alpha.208` and protocol `16.0.0`.
   `--drop-ack` discards a successful command result before saving it in the
   adapter journal. It does not simulate an Infinitary server crash. Only
   `status` reconciles a message; repeat `send` with the **same** ID to verify
   `already-attempted`, not with a new ID. Confirm one matching native round and
   its reply. `problem` or `queued` is not a successful Firstmate reply. Try
   `status` with the home stopped (must fail), then again after restarting it
   (must use the same journal and refetch, never re-send).
3. In the native client's own main composer for that home, confirm the prior
   round appears in Conversation. Type `What was the toy code?` followed by the
   exact `nativeMarker` from `status`, and send it there. Run `bridge status
   trial-1` again. Record both native round IDs, one occurrence of each, and
   whether the native reply actually used `BLUE17`. The marker correlation alone
   does not verify use of the context or identify a particular device.
4. Have the scratch Firstmate show a harmless native decision card (for
   example, pick Blue or Green, with no external action). Find its ID using
   `"$INFINITARY_AXI" card list --json`. Read and answer it explicitly:

   ```sh
   bridge card CARD_ID
   bridge answer CARD_ID OFFER_ID/LIFECYCLE_ID BUTTON_ID
   bridge card-status CARD_ID
   ```

   Use the `version` and action ID from `card`, not its title or button label.
   Omit `name=value` on a questionless card. For a form, use the displayed
   question names (repeat names for checkboxes); AXI also accepts
   `anything_else=<words>`. Try an unknown question or bogus version first:
   neither should press the button or spend the card's one attempt.
   On a fresh pilot card you can add `--drop-ack`. In `card-status`, `attempt`
   reports the journaled version and ACK. Separately, `cardIdObservation`
   reports the ending currently visible under that reusable ID, or `null` for
   no past-card result. AXI publishes no version on the past-card read, so
   `lifecycleCorrelation` is always `unverified`, even if the ending chose the
   attempted button. Do not use it to settle the attempt or retry the press.

## What the boundary proves and does not prove

- Supported, pinned interfaces: `infinitary-axi api inf:app:healthcheck`,
  `inf:converse`, `inf:conversation:thread`, `inf:cards:past`, and `card show` /
  `card act --version`. No private DB or alternate client API. See upstream
  [`docs/axi-commands.md`](https://github.com/infinitary-labs/infinitary-apps/blob/5f54890380fffedef297b62dfbb40e4afe1584d1/docs/axi-commands.md#infinitary-from-your-terminal).
- `inf:converse` has no caller idempotency key and its ACK is just `{ok:true}`.
  The journal records send intent before calling AXI and never drains or retries.
  A fresh status call searches the newest 30 native rounds for the exact tagged
  text and the `command` origin. Malformed round IDs, timestamps or reply
  evidence make the read fail closed, including for native continuation.
  Multiple matches are ambiguous; no match is **not** evidence of non-delivery.
  Reconnect is a new local AXI process and
  bounded refetch, not an event cursor or event-to-turn deduplication. Retain the
  journal on restart; resetting it or issuing a new ID defeats the fence.
- Card preflight rejects closed, revised or unknown offers/buttons. The same
  version is sent upstream, but upstream atomically refuses stale versions only
  for the decision kinds its
  [card evidence contract](https://github.com/infinitary-labs/infinitary-apps/blob/5f54890380fffedef297b62dfbb40e4afe1584d1/docs/card-evidence.md#what-a-click-carries)
  names. Ordinary cards can still race with a redraw between read and press; use
  one operator and no consequential or externally effective actions. A button
  ACK is not an effect receipt.
- `node --test test/infinitary-bridge.test.mjs` verifies the adapter at the AXI
  JSON boundary with fixtures and an actual disk journal. It does not stand in
  for the stock-home/native-client run above. If no disposable app, native
  session or credential-free inference is available, mark those rows blocked;
  record the result of `probe` and any observed native state separately.
