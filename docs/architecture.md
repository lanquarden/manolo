# Architecture and source map

For the proposed successor, see [Manolo on Roam](roam-architecture.md) and its [implementation plan](roam-plan.md).
Neither changes the deployment described here.

## Stock Infinitary target

One fresh stock **home** runs in Kubernetes and owns its persistent conversations, tasks, cards, and device grants.
The paired native **controller** is the operator's interface, not a work grant. A separate trusted native **workstation
worker** executes work placed on that device as its host user, without host shell isolation. Isolated Chromium is a
browser boundary only, not a sandbox for the worker. Use native interfaces first; browser automation is a fallback.

The home and paired devices connect over a private path with no public ingress. No Manolo relay, Pi worker, or text
adapter sits in this path. See the [deployment runbook](deployment.md) for per-device intelligence, approvals and
cutover checks. This describes the target, not a verified deployment.

## Legacy Pi relay and workers

The rest of this page maps code retained in this checkout, not components of the stock deployment.

The **relay** authenticates owners, routes each transport to its configured
agent, serves the workspace shell, and keeps durable messaging queues. It signs
turn admission; workers get only the public verification keys. A worker also
checks its configured set of principals.

Each **Pi worker** owns its Pi Durable conversations, web turn history, dashboard,
Task ledger, and workspace on its own volume. A restart on the same volume
reopens conversations and resumes unfinished runs. Worker submissions are
deduplicated by turn ID; interrupted side-effecting tools are not replayed.
See the [messaging guide](messaging.md) for outbound delivery limits.
An optional [private plan preview](plans.md#worker-preview-read-only) checks an admitted browser turn
against the worker's local grant and active catalog. The [owner API](plans.md#owner-api-for-private-offers)
uses that preview to sign `plan.offer` for storage on the same worker. The relay stores no proposal state.
A [Conversation proposal](plans.md#propose-from-a-conversation) instead uses the worker's own placed
input and ledger, with no HTTP save or model signing authority.
Neither saving nor reviewing an offer authorizes execution. Only an explicit owner decision on that
revision lets the relay sign `plan.file` or `plan.decline`. The worker rechecks the offer and records
the receipt in the same transaction as any local Tasks.

[Shared plan filing](plans.md#shared-batch-filing) adds a separate worker opt-in for one redacted
Board batch on the owner offer API. The same worker executes all its Tasks through the joined
queue, subject to both the local ledger gates and the corresponding Board claims. Upstream
completion is an opaque commitment, not an independently verifiable verdict or artifact.

## Legacy Infinitary text adapter

The [private text worker](infinitary-worker.md) is a separate reference CLI behind the legacy relay. Its HTTP API accepts signed,
scoped text turn submissions and serves principal-scoped status and history. The worker owns the durable attempt
records; the stock app owns the conversation. The worker uses public captain AXI to send once and match a completed
round, not Pi recovery, and never treats text as approval. This worker does not provide the Pi workspace, Tasks, Board
execution, or Inbox described elsewhere on this page.

## Shared Board readers

The relay can read Board-native tasks for a signed-in browser owner without asking a worker.
This does not read the [activity mirror](board-projection.md), enable dispatch or grant another
owner's workspace access. Omit `sharedBoards` (the default) to disable it. Example entry for the
JSON file named by `MANOLO_RELAY_CONFIG`, assuming `grace` is already in `owners`:

```json
{
  "sharedBoards": {
    "team": {
      "url": "https://board.example/api/board",
      "channel": "private/plan",
      "blueprints": ["impl", "review"],
      "actors": { "pilot:user:ada+impl": "implementer" },
      "readers": {
        "grace": { "principal": "pilot:user:grace", "tokenEnv": "GRACE_BOARD_TOKEN" }
      }
    }
  }
}
```

Use a trusted canonical HTTPS base (no trailing slash; HTTP only on loopback IPs) and one exact
channel. Bind each person to their own Board identity. Use a distinct token per entry, 32–256
non-space printable ASCII characters, supplied only to the relay. Give the token only the intended
read access. Never reuse the mirror writer or a worker credential. The same principal at a Board
origin cannot serve two owners. Board names, channel segments, public Blueprint names and actor
aliases match `[a-z][a-z0-9_-]{0,62}`. Use empty arrays or maps to publish no names.
Remove the binding and restart the relay to remove discovery; revoke access on the Board itself.

`GET /api/session` advertises only the owner's configured aliases. For every
`GET /api/shared/:board/tasks` (optional exact `blueprint`, `state` and decimal `after`),
`GET /api/shared/:board/tasks/:id` or `GET /api/shared/:board/tasks/:id/thread`, [the reader](../src/board-reader.mjs) checks `/me` for the
exact person, matching actor, no profile and only the channel read grant. Both requests use
`x-board-can: <channel>=read`, no redirects, a combined 2.5 s deadline and at most 1 MiB per
decoded response. Board must enforce authorization on the resource too. The relay rechecks the
web session before returning a successful read.

[The projection](../src/shared-board.mjs) accepts only matching, undeleted task roots and constructs
closed cards for the [Shared view](workspace.md#inspect-shared-work). Completed results other than
`approved`, `changes_requested`, `passed` and `rejected` are suppressed. Thread activity checks the channel, root, thread key and
reply order before returning up to 25 non-deleted reply times and configured actor aliases.
It never requests a personal receipt. No text, links, token or raw identity is forwarded. Denial (403), unavailable root (404) and upstream failure (503)
are not empty lists. The reader rejects mismatched filtered rows, including a lapsed claim
returned as `claimed` by a `ready` query. Use the unfiltered list to inspect stored state.
Only the number of dependencies and two reported hold kinds (`execution-hold` and
`awaiting-decision`) can appear, never the upstream IDs or reasons.

### Optional worker evidence

The [single-assignment worker](#one-shared-assignment) can publish a signed completion.
The relay never signs outcomes or mutates Board records. Without a trusted publisher, omit
`verification` from the Board entry. To understand the format, the following is the **shape**
inside the example `team` entry above, not usable keys:

```json
{
  "verification": {
    "instance": "<64 lowercase hex characters>",
    "publishers": [{
      "actor": "implementer",
      "agent": "ada",
      "publicKey": "<Ed25519 public JWK x>",
      "pins": [{ "blueprint": "impl", "profile": "standard", "model": "pilot-model" }]
    }]
  }
}
```

Generate a fresh 32-byte instance identifier per Board dataset; retain it across restarts and
replace it if IDs can be reused. Trust only a dedicated, independently authenticated worker public
key (canonical unpadded base64url), never an admission, UI signing or Board key. Map each assigned
actor alias once; only allow public names and exact Blueprint/profile/model combinations.
Removing the key or a combination and restarting removes verification on the next read, including
for old outcomes. It does not revoke the reader's underlying Board access.

[Verification](../src/board-outcome.mjs) binds the Board instance and alias, channel, root ID,
claim epoch, raw assignee and exact signed result. Only a completed root, no current claim,
and the matching configured publisher can yield `verified`. The two revisions are the worker's
[catalog and sealed snapshot](tasks/blueprints.md#pinning-and-revision), not the editable label.
The relay checks attribution and policy; it doesn't rerun the worker's checks. Missing, malformed,
off-policy or invalid proofs expose neither a signed result nor a fallback code. Legacy plain codes
remain separate reports. Neither kind of evidence admits work, proves consent or opens a trace.

## One shared assignment

Off by default. This is a **single first-generation canary**, not queue discovery, a shared plan,
handover or a general-purpose Board worker. The [real process test](../pilots/board/dispatch.mjs)
uses an isolated Board, a personal worker, the normal scheduler and a fixture model. Do not aim
it at the activity mirror. A reader grant alone enables no execution.

1. Use a private, authenticated Board on the pinned version, one writer for this task and one
   worker per personal principal. File one ready root as that principal, assigned to its own
   profile, without dependencies. Use only input suitable for that channel. No private prompts,
   instructions or credentials. The worker must be trusted: the pod is not a shell sandbox.
2. Configure the relay reader and publisher above for that owner and work-session agent. Use a
   dedicated worker credential (exact channel, read and label) and an independent Ed25519
   signing key. Never reuse admission or UI keys. Supply secrets to the worker only via
   `MANOLO_BOARD_DISPATCH_TOKEN` and `MANOLO_BOARD_DISPATCH_KEY` (PKCS8 PEM). Set
   `MANOLO_TASK_SLOTS`; a same-owner advisory mirror is refused. No Helm values or grants are
   installed by this change. The worker's `MANOLO_BOARD_DISPATCH` is one JSON object:

   ```json
   {
     "owner": "ada", "agent": "ada", "instance": "<64 lowercase hex characters>",
     "board": "team", "url": "https://board.example/api/board", "channel": "private/plan",
     "id": "18", "principal": "pilot:user:ada", "profile": "impl", "actor": "implementer",
     "blueprint": "impl", "model": "pilot-model", "input": "Summarize the public release criteria."
   }
   ```

   Here `profile` is the **Board** profile. The Blueprint must declare a reachable **model**
   profile with that exact public model name, only the three lifecycle tools, no repository,
   global context, memory or delegation. Its sealed revision and resolved profile are part of
   the owner's review. The assignment comes from this grant, not the Board or the request.
3. On an existing private work-session turn, the authenticated owner reviews
   `GET /api/turns/:clientId/board-dispatch`. This is a local preview; `ready` means local
   capacity, not that a remote claim is guaranteed. Only an explicit JSON POST to the same URL
   with `X-Manolo-Request: 1` and `{"decision":"approve","digest":"<reviewed digest>"}`
   signs `board.dispatch`. Neither a message nor a Shared screen action does this.
   The worker checks exact Pi placement, signature, input, identity, pin and capacity.
   A granted claim and an immutable approval receipt link one local Task to the original
   Conversation. Wait for room on `capacity`; retry an interrupted `claiming` with the
   same approval and turn. Never file replacement work from an ambiguous response.
4. The worker [reconciles](../src/board-dispatch.mjs) outside the scheduler. It journals the
   decision and first approval hash before sending, not a claim token. The original worker key
   re-derives the same token across restart. Drain before changing the signing key. The worker
   checks the granted expiry, fences new admission on
   uncertainty, and checks Pi's exact submission before renewing or publishing. A Board
   outage does not prove death. A lost claim or explicit denial stops local progression;
   cancellation retains any owed abort. In single-assignment mode questions and holds stay local.
   Once a failed or cancelled Task owes no abort or slot, the worker records `releasing`
   before returning its exact live claim. A lost response is repaired only from the same
   ready root and a unique attributed release in the latest 100 thread events. Missing
   proof shows `unavailable`, not a successful release. Do not retry the Task or take
   another claim. A later epoch is a conflict, not a reason to release that new claim.
   `passed` certifies the pinned Task's accepted finish only, not correctness, review or consent.
   A v2 signature additionally binds exact root text, first epoch, owner and empty dependencies;
   edits invalidate verification. Older pilot v1 signatures have no text binding.
   The worker records the exact signed bytes before completion; `published` needs the matching
   root and attributed completion in the latest 100 thread events. Missing proof stays
   `unavailable`. On `conflict`, inspect the owner Task and Board independently. Never infer
   a replacement grant or repeat a completed effect.

To roll back, stop approvals, drain or cancel this Task and check abort and publication receipts
before removing the three dispatch variables and restarting. Grant removal cancels unfinished
linked work; it does not retract a result or erase a receipt. Do not downgrade to a build without
these fences with a live obligation. Remove relay trust separately to stop displaying verification.

### Joined Board queues

An alternative, also disabled by default, is an array of 1–16 exact assignments in
`MANOLO_BOARD_DISPATCH`. Each element has the fields above. All belong to one personal
owner and agent. Each Board alias pins one distinct instance, endpoint, channel and principal;
several roots on it share a credential. Give `MANOLO_BOARD_DISPATCH_TOKEN` as a JSON object
mapping each alias to its own token. Use a single dedicated signing key on this worker.
Keep the Task tick enabled at 1–5000 ms (default 500). Keep the same bounded background slots,
lifecycle-only pins, publisher verification, no mirror and no handover. This is not a wildcard
subscription. No approvals or configuration in the read-only cluster canary enable this path.

Review and approve **each** root at `/api/turns/:clientId/board-dispatch/:board/:id`, using the
same GET, POST and headers as above. No implicit default, even with one array element. A signed
decision creates a `queued` local Task and its receipt atomically, even when the preview says
`capacity`. This authorizes later claim attempts without a new approval, not an execution.
Check the returned Task in Work for worker and profile waits. Cancel that Task to withdraw
queued work. Retrying approval on the same turn returns its current state, not another Task.

The [worker ledger](tasks/README.md#execution-capacity-and-the-worker-slots-that-bound-it)
selects the least recently served eligible Board or private queue. Only the winner can start
a claim. One acquisition runs at a time outside the scheduler; other Tasks can still run.
A later tick rechecks capacity and fresh lease evidence before it mints an execution.
A slot lost during I/O can therefore delay a claimed Task. A pending claim with a lost reply
uses the same derived capability after restart; cancellation never takes a claim to clean up.
`unavailable` means verification failed or a request is uncertain. Check connectivity and
grants, not a second assignment. The normal publication and cancellation fences still apply.
Drain before switching grant formats: approval digests differ and receipts cannot be recycled.

#### Joined stops and decisions

For a resumable joined root, **file as the assigned Board profile**, not as the bare
principal. Keep that profile the sole writer for the root. Board 0.75.0 allows the
creating profile to unblock with the existing narrowed read/label rights. A personally
filed root can run and be blocked, but this worker will not drop its profile or request
manage to lift the block. Drain any pre-upgrade parked work first.

A diagnostic stop or Inbox park journals the exact Task, execution, submission and
hold counter or offer revision in the local transaction. Even an immediate answer
cannot use the cached claim. After Pi confirms the stopped submission or parked
call, the worker spends the live claim on one `execution-hold` or `awaiting-decision`
with an opaque commitment. No question, answer, diagnostic text or local ID is posted.
The Board block ends the claim. Waiting and queued resumes hold no execution slot.

Only the scoped owner release or the matching accepted human Inbox receipt (including
an explicit decline) permits reconciliation. A reply, replaced offer, Board edit or
unblock alone does not. The worker checks the fresh root and attributed events in the
latest 100 thread events. Event messages reflect **current** state; the worker binds
the cycle to the claim event's epoch and journals the block cursor before unblock.
Board has no conditional unblock. The single-writer rule is essential: a concurrent
external writer can race even the final read. The worker reserves one POST durably,
never resends it, and requires one later attributed unblock not predating the reservation.
After a lost acknowledgement it repairs by reading only. A crash before send, missing
or compacted evidence, clock skew, cancellation on a blocked root or a changed offer
can leave `unavailable` or `conflict`. Inspect the owner Task and Board independently;
do not clear the receipt, manually unblock to force a resume or file a replacement.

For a queued Inbox answer, the worker checks the exact recorded Pi submission
before blocking, unblocking or reacquiring, and on restart. A failed read, a
mismatched binding or a missing park marker is not proof of loss. If Pi confirms
the submission is absent or ended, the Task fails with `execution_lost`; the
answer stays on the item. No replacement runs and no slot is taken. A blocked
root stays blocked for inspection. If the worker still holds the exact claim,
failure or cancellation releases it only after any abort debt and slot are clear.
Even before a block was posted, restart repairs a releasing receipt only from
the matching generation's attributed release event, never from readiness alone.

Only a new scheduler win can reacquire exactly the next epoch with a new derived token,
the original approval and pin, and the same Task and execution. A resumed finish uses
v3, binding the actual later epoch and the same root facts as v2; a first-epoch v2
result cannot move to it. See the [loopback test](local-development.md).

### Personal links on a shared outcome

A verified **detail**, never a list, can include `ownerTaskId`. Only when the signed-in reader's
principal owns the exact publishing actor and their personal agent is the publisher does the
relay ask that same worker for a receipt. It sends a digest of the Board endpoint and signed
result, never a Board ID as a Task ID. The worker rechecks the owner, active grant, published
receipt and terminal submission evidence. A missing receipt, mismatch or outage omits the links
without hiding the public result. The Task and Capabilities pages enforce their normal access
checks. A copied URL grants no access. This lookup is not a shared-agent trace grant.

## Inter-agent inbox

`send_inbox` delivers text along explicitly enabled directed edges in
`relayConfig.inbox`. The relay derives the sender from the worker credential.
The recipient's owner can read the note; receipt doesn't start a worker turn,
open tools, or send an automatic reply. The chart's sample edge is
`primary → canary`. This is separate from a [Task's Inbox item](tasks/README.md#use-tasks).

## Where to extend it

| Area | Source |
| --- | --- |
| Routing, durable delivery, reply correlation | [relay.mjs](../src/relay.mjs), [relay-store.mjs](../src/relay-store.mjs) |
| Telegram and Discord transport adapters | [telegram.mjs](../src/telegram.mjs), [discord.mjs](../src/discord.mjs) |
| Telegram attachments: file id, bounds, sniff, chunks, workspace write | [telegram-image.mjs](../src/telegram-image.mjs), [telegram-document.mjs](../src/telegram-document.mjs) |
| Pi durable conversations and dashboard revisions | [worker.mjs](../src/worker.mjs), [dashboard.mjs](../src/dashboard.mjs) |
| Opt-in Infinitary text admission, receipts and captain AXI | `src/infinitary-worker.mjs`, `src/infinitary-turns.mjs`, `src/infinitary-axi.mjs` |
| The Conversation context cut | [conversation-context.mjs](../src/conversation-context.mjs), [conversation-context-extension.mjs](../src/conversation-context-extension.mjs), [notes](conversation-context.md) |
| Prompt evidence: per-layer hashes of the composed request, linked to its generation and pinned model, each request's budget, plus each attempt's refusal or provider dispatch | [prompt-evidence.mjs](../src/prompt-evidence.mjs), [notes](prompt-evidence.md) |
| Prompt composition: the ordered instruction layers of a Conversation, a room and a Task child | [prompt-composition.mjs](../src/prompt-composition.mjs), [task-tools.mjs](../src/task-tools.mjs) |
| Prompt budget: the window, reserve, promised history, instructions, tools and trim target of each composition, reported offline | [prompt-budget.mjs](../src/prompt-budget.mjs), [check](../scripts/check-prompt-budget.mjs), [fixtures](../fixtures/prompt-budget/compositions.mjs) |
| Shared Chromium | [browser-proxy.mjs](../src/browser-proxy.mjs), [browser-tools.mjs](../src/browser-tools.mjs) |
| MCP file, registry, and OAuth | [mcp-config.mjs](../src/mcp-config.mjs), [mcp.mjs](../src/mcp.mjs), [mcp-oauth.mjs](../src/mcp-oauth.mjs) |
| pi-env workspace targets | [remote-env.mjs](../src/remote-env.mjs) |
| Task scheduler, ledger, and tools | [Task orchestration](tasks/README.md#what-ships) |

Transport adapters must preserve the authenticated sender, conversation ID,
and reply route. A bridge that collapses all senders into one account can't
support per-person routes. Telegram and Discord do not need a bridge.

## Design notes

These describe decisions, migrations, and deferred work, not configuration steps.

- [Relay and worker split](relay-split.md) — authority, state ownership, and rollout slices.
- [Task ledger migration](s2-task-ledger.md) and [test classification](s2-test-classification.md).
- [Task glossary](../GLOSSARY.md) and [checked lifecycle models](tasks/README.md#checked-models).
