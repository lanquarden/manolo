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
4. Have the scratch Firstmate show a harmless **task-linked** decision card
   (for example, pick Blue or Green, with no external action). Find its ID and
   action ID with `card list` and `bridge card CARD_ID` on the disposable home.
   Before anyone clicks, capture the tuple with `bridge card-offer CARD_ID
   BUTTON_ID`. It prints only `taskId`, `id`, `version`, and `action` from the
   open card, not titles or labels. Use a fresh card for each trial.

   - **Remote native choice:** Given a paired disposable desktop already
     showing the same offer, click there; do not call `bridge answer`. Use the
     pre-click tuple on the home machine:

     ```sh
     bridge card-choice TASK_ID CARD_ID OFFER_ID/LIFECYCLE_ID BUTTON_ID
     ```

   - **Opt-in interaction binding:** On a fresh questionless decision, use
     the pre-click tuple from `card-offer` and the same journal for both calls:

     ```sh
     bridge answer-offer TASK_ID CARD_ID OFFER_ID/LIFECYCLE_ID BUTTON_ID --drop-ack
     bridge card-status CARD_ID
     ```

     Expect `uncertain` from the press and, once the choice is visible,
     `choice: "matched"`, `attempt.interaction: "matched"`, and
     `attempt.ackRecorded: false` from the read. Restart the disposable app on
     the same profile and run **only** `card-status` again. The command accepts
     no form answers and shares the same one-attempt fence as `answer`.
     A refusal or an unexpected response leaves the attempt fenced and
     `uncertain`. A normal empty ACK is transport evidence only: the home
     can also return it if the card vanished.

   - **Legacy bridge ACK loss:** Use the same pre-click version and action for the
     journaled press, and supply the pre-click task ID for the subsequent read:

     ```sh
     bridge answer CARD_ID OFFER_ID/LIFECYCLE_ID BUTTON_ID --drop-ack
     bridge card-status CARD_ID TASK_ID
     ```

     Omit `name=value` on a questionless card. For a form, use the displayed
     question names (repeat names for checkboxes); AXI also accepts
     `anything_else=<words>`. Try an unknown question or bogus version first:
     neither should press the button or spend the card's one attempt.
     `card-status` reports the journaled intent and ACK separately from the
     choice comparison. For legacy `answer`, omitting `TASK_ID` leaves the
     choice unverified; do not infer the pre-click task from the current card ID.

## Offline owner-answer proof

Run `node --test test/infinitary-export-choice.test.mjs` in a disposable checkout.
This test starts real loopback Manolo relay and worker processes with generated
fixture credentials. The local test driver configures one synthetic home, AXI
fixture and private journal, pre-reads one exact task/card/offer/lifecycle with
no form questions and exactly the stock dummy card's three controls: `csv`,
`json`, and the reserved `app-decline`. It binds the tuple and the two allowed
formats to the owner's authenticated parent turn and issued Conversation Inbox
question before accepting an answer. The reserved control is never forwarded.
Text, markers, peer claims and model output cannot select the destination or
authorize a dispatch.

Only an exact literal `csv` or `json` answer is POSTed to the existing owner
route. Another signed-in owner gets the real HTTP 404; a different answer to
the closed question gets HTTP 409. A successful response is Manolo's receipt
for the submitted answer and the intent to continue its Conversation. It is not
a continuation admission, a Task review or approval, Infinitary admission, or
an external effect. The AXI fixture records only the synthetic format choice;
it performs no export.

For a fresh dispatch `answerOffer` rechecks the exact active tuple and action
set. Only after the owner POST returns a valid receipt does the trusted fixture
write an origin (issued operation, question and exact answer) in the same
atomic one-attempt card fence as the task/version/action and submission ID.
Generic bridge calls cannot set that origin. An unrelated attempt still spends
the shared fence; the fixture refuses to return its status or ACK, even when
its task, version and action match. A stale offer or occupied fence can leave
a committed Manolo answer with no AXI dispatch for that question.

The test drops the AXI ACK and reopens the relay, workers and adapter on the
same state. Before reading AXI evidence, `choiceStatus` checks the issued tuple
and origin in the private journal, then uses `cardStatus` to verify the exact
interaction without replay or an active-offer read. Reopening does not enable
answer dispatch. The journal and in-process fixture are trusted local state,
not a transferable or signed proof. There is no recovery queue or atomic
transaction across Manolo and AXI. These tests use mock AXI, including the
controls for unrelated attempts and a different authenticated question winning
the shared fence. The separate [stock owner-answer trial](README.md#stock-owner-answer-trial)
injected a checked transport to stock AXI for one synthetic format choice and
suppressed its ACK locally. In the separate [command reply-loss trial](README.md#stock-command-reply-loss),
the harness instead closed the stdout pipe's read end before executing stock AXI.
The CLI died on SIGPIPE, with no JSON delivered to the bridge. The exact
owner-bound choice still reconciled after restart without a new action. These
trials did not test socket/TLS loss, concurrent redraws or production authority.

## What the boundary proves and does not prove

- Supported, pinned interfaces: `infinitary-axi api inf:app:healthcheck`,
  `inf:converse`, `inf:conversation:thread`, `inf:cards:list`, `inf:cards:past`,
  `inf:tasks:detail`, `inf:cards:act`, and `card show` / `card act --version`. No private DB or
  alternate client API. See upstream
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
  one operator and benign choices only, never approvals or external effects. A button
  ACK is not an effect receipt.
- Choice correlation uses the task detail's `timeline[].entry` card-choice
  observation and its `events[]` resolution joined by observation ID. It
  compares the observed offer/lifecycle and the resolution's action ID, not
  wording. The versionless past-card ending must agree with the joined
  captain choice on both sides of the detail read. `matched` means the observed
  choice matches the tuple; `mismatch` means a coherent choice differs in
  version or action; `unverified` means the evidence is absent, inconsistent or
  ambiguous (including taskless cards, conflicting task-event aliases or offer
  reply links, a retained exit for the same card, or multiple retained choices
  or lifecycles).
  The bounded task detail read stays local; neither comparison prints timeline
  text, answers, or interaction IDs.
- `answer-offer` journals the pre-click task/version/action and a random
  submission ID before passing that ID to stock `inf:cards:act`. A generic
  `choice: "matched"` does not identify a particular attempt. The additional
  `attempt.interaction: "matched"` requires the same task, card, offer,
  lifecycle, action, captain actor and journaled submission ID in the joined
  evidence. The reads do not form an atomic snapshot. Neither result identifies
  a device, grants authority, proves approval, or verifies an external effect.
  No result authorizes a retry.
- `node --test test/infinitary-bridge.test.mjs` verifies the adapter at the AXI
  JSON boundary with fixtures and an actual disk journal. It does not stand in
  for the stock-home/native-client run above. If no disposable app, native
  session or credential-free inference is available, mark those rows blocked;
  record the result of `probe` and any observed native state separately.
