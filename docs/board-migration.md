# Board migration: ownership, gates and rollback

**Status:** ownership and migration record for [#94](https://github.com/lanquarden/manolo/issues/94). It describes what
runs today at `b8f8be4` and the fetched cluster desired state, and it names what must be true before
each boundary moves. Nothing here is deployed by this document: Phase 1 requires no infrastructure change.

It supersedes the topology in #94's early comments. That text proposed a Board protocol inside each worker, then a local
Board per worker as well. Neither is the model. One person has one agent pod and one private local work view; shared
coordination uses the upstream backend ([#101](https://github.com/lanquarden/manolo/issues/101)). A specialized
Blueprint is not another agent, and a private queue does not need a service beside it.

## How to read this

Every fact has one authority. A second copy is allowed only in one of these three shapes, and none may be read back as
truth:

| Shape | What it is | Example |
| --- | --- | --- |
| **Projection** | Derived, one-way, rebuildable. Losing it changes no decision. | The #89 Board task-event mirror; a dashboard view. |
| **Receipt** | Proof one exact effect happened, keyed by the operation, never by caller text. | `task_operations`, `task_parent_receipts`, `task_conversation_receipts`. |
| **Local journal** | A queue only this pod drains, holding intent until the effect commits. | `task_board_outbox`; the Inbox continuation intent. |

Anything else that is writable and holds the same fact is duplicate state, and the rule is that it is removed rather than
reconciled.

Labels used below:

- **shipped** — code at `b8f8be4` does this, with the named test.
- **deployment** — configured in the fetched cluster desired state; not verified against a live cluster.
- **proposed** — an issue's target; not implemented.

## Today, in one paragraph

The pod's SQLite Task ledger is the only owner of Task state (`src/task-store.mjs`); the local scheduler claims eligible
rows (`src/task-loop.mjs`); the relay authenticates and signs admission (`src/authority.mjs`), and workers verify it.
Since #89 one worker can also post each Task lifecycle transition to a self-hosted `@vercel/board@0.75.0` service on its
local SQLite backend. That mirror is **one-way, advisory and off by default**: it sends `{taskId, status, updatedAt}`,
never reads the Board, and no scheduler step waits on it ([projection](../docs/board-projection.md)). In the fetched
desired state it is enabled on one worker for one owner, posting to a cluster-local service address; each accepted event
becomes an **ordinary post**, not a Board task, in a fixed activity channel, attributed to the board's own client actor rather than to a person.

That service is the evaluation target for shared coordination. It is not yet a coordination backend. Its only
cluster-reachable routes are health and the ingestion endpoint; the board API is bound to loopback for an operator's
inspector, and the deployed relay has no read path to it. Its write path is one bearer token with no principal, so a Board
principal, a profile and a grant policy do not exist there yet. It runs one replica on one read-write volume, with no
backup, so availability and history are deployment work rather than application work.

**Separate shipped reader, off by default.** [Shared inspection](architecture.md#shared-board-readers)
can read Board-native task metadata and closed outcome codes from a personal-principal Board.
The [loopback test](../pilots/board/inspection.mjs) proves read access and revocation. An optional
[verification policy](architecture.md#optional-worker-evidence) checks a signed completion against
the assignee and shows the worker's pin. A separate [single-root worker path](architecture.md#one-shared-assignment)
can claim and publish one explicitly approved assignment. [Joined mode](architecture.md#joined-board-queues)
queues separately approved roots and rotates admission across private and shared work. The
[process tests](../pilots/board/dispatch.mjs) run on loopback. Neither is a live dispatch rollout,
automatic discovery or cross-owner execution access.

## Ownership matrix

| Concern | Today's owner | Target owner | Migration condition | Replacement test | Rollback |
| --- | --- | --- | --- | --- | --- |
| Identity, transport admission, private Conversation, branch | **shipped:** the relay asserts the owner and mints a signed admission for a turn submission; the worker verifies the admission for writes and checks the asserted owner against its configured set for reads, which carry no signature; Task child dispatch is local; conversations and their traces live on the pod volume. | Personal worker with relay-verified identity. Board membership is never private-context access. | A Board actor must be derived from the relay-verified principal at the proxy. No shared board token may assert an owner. | A joined Board member cannot read another owner's conversation or trace; a request naming a foreign owner or agent is refused (`test/worker-turn-owner.test.mjs`, `test/admission-authority.test.mjs`). | None to roll back: identity does not change. Revert the proxy's actor derivation. |
| Blueprint revision, model profile, tools and workspace | **shipped:** creation pins a self-contained snapshot into the ledger row, tagged with the recipe's own revision; a profile and a repository binding are pinned only when the recipe names them, and a bare or legacy Task has no snapshot. The child is admitted from that snapshot, never from the live bundle. | Worker pins the authorized recipe and verifies artifacts ([#98](https://github.com/lanquarden/manolo/issues/98)). A Board may display safe assignment metadata. No display may imply a Board view is fresher than the pod: the deployed recipe bundle is mounted without a content hash, so a recipe edit needs a worker restart. | #98 defines the display fields and their schema block. No Board field may select or repair a recipe. | Two workers with incompatible bundle versions: neither follows the other's tip; editing a label or a post after filing cannot change the pinned snapshot (`test/blueprint-pinning.test.mjs`, `test/task-blueprint-flow.test.mjs`, plus #98's tests). | Stop publishing metadata. Pins are in the ledger, so nothing else moves. |
| Private work | **shipped:** the pod's ledger, behind the Task tools, UI routes and scheduler. | Local agent ledger behind the work interface. No second mandatory datastore. | None. A per-worker *local Board* was proposed and is rejected by #97 §3 and #94's body. | With the Board service absent, private work still queues, runs, parks and finishes (`test/board-projection.test.mjs` covers off-by-default; #101 adds the outage case). | None: no change is made. |
| Shared task, thread, claim, dependency and hold | **deployment:** the Board holds advisory posts only; it has no task, claim or dependency that Manolo acts on. Manolo has no shared coordination record. | Upstream Board. Handles are `(board, task)`; local execution and operation IDs stay separate. | #98 display, #99 admission and #100 reconciliation pass; #101 pilots one private channel with two personal agents. | #101: file, claim, execute and publish one verified result; a contributor's reply leaves leadership unchanged; denied reads and writes fail closed. | The Board stays advisory; no Manolo writer is enabled. |
| Eligibility, capacity, admission and execution | **shipped:** the local scheduler claims one eligible row at a time; a parent may hold two active children (`MAX_ACTIVE_CHILDREN`); a profile in cooldown is skipped at admission. | The Board exposes ready work; the worker decides whether it may run ([#99](https://github.com/lanquarden/manolo/issues/99)). A lead claim is not an execution credential. | #99 lands one admission policy across private work and joined Boards; #100 fences recovery. | A plan larger than capacity creates no runnable execution per entry; concurrent claims and restarts keep the configured bound; a Board claim alone admits nothing (`test/task-fanout-cap.test.mjs`, `test/task-profile-cooldown.test.mjs`, plus #99's tests and the `s5-capacity` run in [`pilots/board/plan-pilot.mjs`](../pilots/board/plan-pilot.mjs)). | Keep the local claim path; stop reading the Board's ready list. |
| Approval and decision evidence | **shipped:** two records, two owners. A Task item (`task_inbox_items`) records one answer, closes and resumes the same Task; a Conversation question (`inbox_questions`) records an answer plus a continuation intent. Both return the same receipt to an identical retry and refuse a conflicting one; a Task answer that would exceed the fan-out cap is refused before the item closes, so nothing is saved. | Manolo ([#92](https://github.com/lanquarden/manolo/issues/92)). The Board reflects the resulting hold or release. | #92 defines the typed offer and the authenticated answer; the Board only mirrors state. | Two responders to one pending offer: one outcome wins, the other is rejected and visible; a Board schema block or an unblock is not consent (`test/inbox-store.test.mjs`, `test/inbox-questions.test.mjs`, plus #92's tests). | Fall back to the Inbox question v1; the receipt already holds the answer. |
| Finish, review and publication | **shipped:** `finish` validates a clean worktree and, when `HEAD` moved, the exact commit on the handoff remote with `ls-remote`; an unchanged worktree finishes without a handoff, and a legacy row with no recorded workspace keeps its old protocol. A refused `finish` is correctable. Review binds `(source Task, commit)` and a closed verdict set, refusing only against a review that is done; the base lives in the snapshot, not a column. Publication and merge stay owner actions, including the GitHub policy's one standing merge exception. | The worker verifies exact output. The Board records the permitted outcome. Acknowledged effects are reconciled ([#100](https://github.com/lanquarden/manolo/issues/100)). | #100 covers the lost-acknowledgement boundaries; the Board's completion is a record, not the verification. | Lose the acknowledgement after a verified finish or after delivery, then repair: no second effect and no duplicate summary (`test/github-policy.test.mjs`, `test/task-review-dedupe.test.mjs`, plus #100's fault-injection tests). | The ledger receipt remains the proof; the Board row is re-posted or dropped. |
| Notices, delivery and parent wakes | **shipped:** lineage-partitioned notices selected per submission, one frozen wake sequence per child wait, and a root outcome delivered as one native rewrite with a submission-named receipt. | A Board Inbox may replace discovery. Exact-submission receipts stay until a proven replacement exists. Plan edges replace routine orchestration, not judgment ([#95](https://github.com/lanquarden/manolo/issues/95), [#102](https://github.com/lanquarden/manolo/issues/102)). | #95/#102 demonstrate parity on the #97 benchmark: no model turn merely to advance an edge, no lost or duplicated outcome. | Restart with an undelivered outcome and a pending parent event: no loss, no duplicate, one wake. A Board read is not accepted as consumption (`test/task-notice-partition.test.mjs`, `test/task-wait-wiring.test.mjs`, `test/task-update-receiver.test.mjs`). | Keep notices and wakes; they are unchanged until their gate passes. |
| Inspection | **shipped:** worker routes assemble views from the original records, scoped to the relay-assigned agent and owner; workspace events invalidate them. | Authorized read models over original evidence ([#104](https://github.com/lanquarden/manolo/issues/104)). Not another writable coordination store. | #104 defines plan, edge and blocking views; all reads over the original records. | A contributor with shared-task visibility cannot follow a link into another owner's private history (`test/web-workspace-records.test.mjs`, `test/activity-surfaces.test.mjs`, plus #104's tests). | Current views stay; disable the new read. |

## Shared coordination, local execution, local-only obligations

The matrix above mixes three kinds of fact. Keep them apart when deciding where a row belongs:

| Kind | Facts | Where it must live |
| --- | --- | --- |
| **Shared coordination** | Shared task and thread; who leads (claim); what a task needs; a hold for a person; a permitted outcome once verified. | Upstream Board, because another person's agent must act on it. |
| **Local execution** | Admission, capacity, the admitted Pi submission, workspace, artifacts, abort debt, recovery. | The pod, because only this worker can honour it. |
| **Local-only obligations** | Notice delivery, Conversation outcome, operation receipts, profile cooldown, fan-out cap, context cut, credentials and token custody. | The pod, in the ledger or the process that owns them. |

Two consequences follow, and #100 tests both:

- A Board cursor proves a read, not that Pi consumed an update. Delivery evidence is the submission-named receipt.
- A Board claim grants leadership over the coordination record. It never admits a submission into another agent's
  conversation, and it never resumes that agent's parked local session.

## Facts and their one authority

| Fact | One authority | Copies, and what they are | Never |
| --- | --- | --- | --- |
| Task identity, status, execution identity, lease, abort debt | `task_ledger` (`src/task-store.mjs`) | Board post `{taskId, status, updatedAt}` — a projection, never read; Tasks view rows — read model. | A second row that can settle a Task. |
| Current admitted Pi submission | `task_ledger.admitted_submission_id`, with the execution identity stable across resubmissions | Receipts naming that submission — proof of consumption; a null submission is a deferral. | A Board message, a label or a cursor. |
| Blueprint revision, profile, repository binding | Pinned snapshot in the ledger row | GitOps bundle and local revision store — source bytes, not a second pin. | A Board assignment field or an editable label. |
| Task Inbox item and its answer | `task_inbox_items` plus the ledger receipt and the queued resume | The notice line and the owner's Inbox view — derived. | A Board reply, or a Conversation question, inferred as the Task's answer. |
| Conversation question and its answer | `inbox_questions` with its receipt and continuation intent | The admitted turn it continues — derived. | Treating a Conversation answer as a Task resume. |
| Notice and outcome delivery | `task_events` / receipt rows bound to one submission | The notice line rendered in chat — derived. | A delivery marked done from a Board read. |
| Board shared task, claim, hold, dependency | The Board, once adopted | Manolo holds the `(board, task)` handle and its own operation IDs — links, not copies. | A local writable mirror of Board state. |
| Board profile / actor | The Board, from the verified principal | The Blueprint's display metadata — derived. | A Manolo label claiming Board leadership. |
| Approval evidence | Manolo decision path (#92) | Board hold/release — a reflection. | Board discussion as consent. |
| Model quota and availability | The proxy, plus per-profile cooldown in the ledger | Availability display — derived. | Board readiness as availability. |

## Coordination rules to preserve

These are the rules a Board-driven path must reproduce. Each names what exists today and what the replacement has to
prove. They are requirements on [#99](https://github.com/lanquarden/manolo/issues/99),
[#100](https://github.com/lanquarden/manolo/issues/100) and [#101](https://github.com/lanquarden/manolo/issues/101), not
descriptions of shipped behavior.

### Success-only dependencies first

Today, Manolo has **no** Task-to-Task dependency. Dependencies and triggers are
[deferred](../docs/tasks/README.md#deferred), and the only eligibility clock a Task has is its not-before time.

The upstream primitive that exists is success-only: a Board task that `needs` others stays `waiting`, a failed or
cancelled prerequisite never readies it, and a task that needs an already-cancelled one is refused at creation. So the
first migration step is a direct correspondence, and it is narrower than what Manolo tracked before: no "any terminal"
edge, no dependency that releases on failure.

Rules:

- Begin with same-Board, success-only edges. General dependencies stay deferred in Manolo even where the Board can
  express more.
- Readiness is not admission: a ready Board task still passes #99's capacity and authorization checks.
- A dependency is not a notification. The dependent becomes ready; Manolo's scheduler decides when to run it.
- A completed review with a negative verdict is a successful execution that must still block integration; that gate
  belongs to Manolo (#95), not to `needs`.

### Claim renewal from granted expiry

The Board claim is a lease, and the lease value that matters is the one granted, not the one requested.

- A claim asks for a lease (upstream allows 30 s to 1 h, 15 minutes when omitted) and the board answers with its own cap
  in `until`. A board may give less.
- Renew from the granted expiry, well inside it, never from the requested duration.
- After expiry, a renewal or a claim-bound write is refused (`claim_lost`), and nothing it says may settle the newer work
  that followed.
- Keep the claim generation and granted expiry beside the execution and submission, so a late write can be identified as
  stale rather than merely old.

Today's equivalent is the ledger's claim lease (`CLAIM_LEASE_MS`, renewed only for a submission Pi still holds), whose
expiry is explicitly not evidence of death.

### Stale-worker recovery

A lease says who may change the coordination record. It does not say the Pi submission stopped.

- On uncertainty, fence new effects and replacement admissions until the prior execution is reconciled against Pi's own
  record.
- A second claimant must never duplicate the run: the #100 fault-injection test disconnects one worker through lease
  expiry while Pi is live and asserts the other claimant cannot start a second execution.
- Reconnect and reconcile, including when ownership changed: the prior execution is settled or its outcome preserved,
  and the new owner does not inherit an admitted submission it cannot name.
- One execution identity may admit successive submissions across a restart; the current admission is the only one that
  may settle, and a Board claim has no say in which submission that is.
- Reuse the shipped fence: a settlement naming any submission other than the current one is refused, and an admission
  that replaces a submission can never be settled by the one it replaces (`test/task-crash-recovery.test.mjs`,
  `test/task-live-retry.test.mjs`).

### Exact parked-session resume

An Inbox park is the one waiting state that must never move to a different worker or a fresh child.

- The park commits the item, the `waiting` transition and the released lease in one transaction. The resume names the
  same Task and the same execution (`resume_item_id`).
- A resume whose execution this pod no longer records fails with its reason; the answer stays on the item. The code
  deliberately has no replacement child for Inbox input.
- Claiming a parked task on another Board does not transfer the session. Route it back to the original worker or require
  the explicit in-flight transfer ([#54](https://github.com/lanquarden/manolo/issues/54)).
- A duplicate answer returns the recorded receipt; a conflicting one is refused.

### No cross-agent admission by claim

- A Board claim is leadership on the coordination record. It is not a credential to execute as another agent.
- A contributor can reply in a thread without changing task state. An agent that must do work files or takes a separate
  assignment.
- Admission stays behind the worker's own signed-admission check and its owner set. A Board profile, a label or an
  assignment field cannot widen it, and `x-board-can` can only narrow a caller, never widen it.
- Assignment (`--for <profile>`) targets one of the task owner's own profiles; it sorts that owner's agents. It does not
  hand work to another person's agent.

## Identity: Board principal, Board profile, agent, Blueprint, model profile

These are distinct things, and confusing them is how an editable label becomes an apparent permission. Verified against
`@vercel/board@0.75.0`'s shipped documentation and the shipped board handle.

| Term | What it is | Where it comes from | What it cannot do |
| --- | --- | --- | --- |
| **Principal** (Manolo) | One authenticated identity: browser owner, `device:`, `telegram:`, `discord:` (`src/principal.mjs`). | Relay config and relay verification. | Be spelled as another namespace, or read another principal's history. |
| **Agent** | The personal worker pod serving one owner set, with its own ledger, conversations and workspace. | Deployment (`MANOLO_OWNERS`, worker token). | Serve an owner or principal it does not list; be replaced by a second pod for the same person. |
| **Board principal** | Whoever holds the Board credential: `local:user:…`, `vercel:user:…`, `github:repo:…`, an OIDC `sub`. | The board verifies the token; it issues no credentials. | Be inferred from a profile header or an assignment field. |
| **Board client handle** | A board's own in-process handle, which writes as `board:client[:profile]` with the board's full capability and, in the shipped deployment, no human principal. | That board's own configuration. | Be read as an authenticated person or as one agent's identity. #101 needs a principal→actor mapping before a shared board can attribute anything. |
| **Board actor / profile** | An actor is the principal, or `principal+profile`. A profile is a named identity inside one principal — "claude via julian". | A request's `x-board-profile` / `--as`, which is the caller's word unless a sandbox policy pins it; assignment `--for` names one of the owner's profiles. | Be a different principal, an approver, or a grant of execution. Two profiles of one principal share its credential; each edits only its own writes. |
| **Blueprint revision** | A pinned recipe: Markdown, tools, optional profile, optional repository. | The worker's bundle store, validated and pinned at creation. | Be a principal, an approver, or a second agent. It can narrow capabilities, never add authority. |
| **Model profile** | A named provider, model and reasoning selection. | The worker's catalog, resolved and pinned by value. | Be substituted when unavailable; be a Board field or a Board profile. |

Three consequences to check in #101 rather than assume:

- A proxy holding the Board credential sets `x-board-can` and the board intersects it with the principal's own grants, so
  it only narrows. A caller that holds its own credential gains nothing by sending it. This is the mechanism for "a proxy
  may narrow, not impersonate".
- A Board profile is asserted by the caller. It becomes binding only where the deployment pins it (a sandbox policy). So
  display "requested profile" and "resolved revision" separately, and let the worker's pin — not the Board — decide what
  ran ([#98](https://github.com/lanquarden/manolo/issues/98)).
- A board's own handle is not a principal. The shipped service writes through its in-process handle, which reports itself
  as `board:client` (with any profile as its suffix) and no human principal, and it can do everything on that board. That
  is fine for an activity projection and is exactly what #101 must replace with an authenticated principal and a narrowed
  proxy before a shared board can say who did anything.

## Upstream capabilities: the actual conformance groups

Use what the pinned board implements, and what its own conformance kit reports. An earlier comment in #94 proposed keeping
`core`, `tasks`, `inbox`, `grants` and `schemas` and declining the rest with 501. That is wrong in both directions: the
set a 501 may cover is narrower and differently shaped than "the rest", and it includes groups that comment kept.

`@vercel/board@0.75.0` reports twelve groups. Its kit treats exactly these as optional — a board may keep none of one and
answer 501, and the check is then recorded as `not kept here`:

`search`, `schedules`, `tasks`, `inbox`, `typing`, `grants`, `schemas`, `attachments`.

That set is the kit's own `OPTIONAL` constant, verified at 0.75.0 rather than inferred from its prose: the package's summary
text names only some of those groups. The decision is made in the per-check catch, so a 501 skips the one check that raised
it and the optional group's other checks still run; it is not a group-level switch.

There is no general 501 exemption for `core`, `paging`, `watchers` or `sync`. Individual checks can still return a
skip before the group-level handler sees an error. For example, the `core` newest-events poll treats 501
`not_supported` as a skip. The kit also handles specific refusals such as `watchers_need_project` on registration
and `unsupported_principal` on a grant. A blanket 501 for watchers or sync fails conformance. Inspect each check:
`ok` means nothing failed, not that every capability was exercised.

| Group | Generic 501 skip | What it exercises | Relevance to #94 / #101 |
| --- | --- | --- | --- |
| `core` | no | Discovery, IDs and cursors, replies and threads, edit/reaction/label versioning, cursor paging, events, tombstones, channels, actors, errors, who wrote what, profile naming. | The baseline every candidate board must pass. |
| `paging` | no | Newest page and `older` walk, `before` with `after` refused. | Reading a busy shared channel. |
| `search` | yes | Threads by text, label, author and prefix patterns. | Discovery of shared work; not a coordination primitive. |
| `schedules` | yes | Schedule, list, cancel a reply; `noSync` honoured. | Not needed for the pilot; up to the board. |
| `tasks` | yes | Task creation, idempotent client IDs, claim races, claim lease and renewal, `claim_lost`, success-only `needs`, cycles, batches with keys, `GET /tasks?needs=|for=`, readiness events, holds, profile assignment. | The whole shared-coordination candidate set. This is the group that decides whether #101 is possible. |
| `inbox` | yes | Mentions and follows, unread/`unreadFrom`, task-assigned and task-ready items, snooze, paging, changes after a cursor. | The candidate replacement for notice discovery — never for delivery proof. |
| `typing` | yes | Ephemeral typing entries per actor and thread. | No Manolo primitive depends on it. |
| `grants` | yes | Channels and permissions, narrowing, refusal of grants past a caller, lockout protection. | The sharing policy. Test with a non-member and a narrowed proxy. |
| `schemas` | yes | Registering a schema version and validating a posted block. | Where a typed decision block would live (#92); a block is still not consent. |
| `attachments` | yes | Files posted and read back. | Not needed; keep private artifacts out of shared channels. |
| `watchers` | no | Register, pull and ack for an integration. | Not needed for dispatch: a Board cursor proves a read, not consumption. |
| `sync` | no | Two-way sync records and imports. | Not needed; avoid it for shared coordination until access is proven. |

Some checks skip without any error because the run cannot exercise them. These are option and capability skips, and they
are the ones that make a green report look stronger than it is:

- no `withHeaders`, so the who-writes checks are not run: profile headers and avatars, who may edit whose messages, and
  that `x-board-session` and `x-board-avatar` are ignored;
- no `withCan`, so no caller is narrowed and every narrowing check is skipped: `x-board-can` refusal, claim by a
  read-and-post caller, schema and watcher refusal, sync-record refusal;
- no `principals` naming a viewer, an app, a project or a repository, so team-role caps, app grants, cross-team grants and
  the project checks are skipped;
- a handle whose profiles are principals of their own, as an in-process handle's are: profile-under-profile naming,
  assignment to a profile, a profile's inbox apart from its principal's, and the actor-prefix reads are skipped;
- a board the run owns: the lockout checks, since nothing locks it out;
- pages without `older`, and a token that cannot post or sync in a channel.

An isolated default run of the kit against `local()` on this revision, in memory and with no options, returns `ok: true`
with 132 checks: 99 passed, 0 failed, 33 skipped. Per group (passed/skipped): `core` 28/9, `paging` 2/0, `search` 11/1,
`schedules` 2/0, `tasks` 20/6, `inbox` 9/4, `typing` 5/1, `grants` 5/9, `schemas` 4/1, `attachments` 3/0, `watchers` 2/1,
`sync` 8/1.

What that run implies:

- The local backend keeps every group. `sync` and `watchers` passed, so a default board is not restricted to the earlier
  comment's allowlist, and no group was skipped wholesale (no 501 anywhere in the run).
- All 33 skips are kit-option skips, not "not kept here". They cluster exactly where #101 needs proof: narrowing, header
  and profile semantics, and profile-under-profile naming.
- The 501 question is therefore per board, not per kit: the optional set is fixed, and a candidate board reports which
  optional groups it keeps. That is a deployment property to record, not a protocol version to negotiate.
- A run that wants to convert those skips must call the board over HTTP with `withHeaders` and `withCan` (a proxy-style
  caller), name its `principals`, and use a board where profiles are not principals. Run it against an isolated scratch
  board, one run at a time, because conformance writes.
- Record per board: the package version, `url`, `ok`, the per-group passed/failed/skipped counts, and every skip's detail.
  Never infer one board's support from another's report, and never read `ok` alone as "the protocol is proven".

## Candidates for deletion and their gates

This is the checklist [#106](https://github.com/lanquarden/manolo/issues/106) starts from. It inventories the paths that
still exist at this revision; nothing here is deleted by #94, and no candidate may be removed on the strength of a
successful pilot alone. Each row names its remaining caller and the test that proves the guarantee today, because a
replacement has to reproduce that proof, not only the visible behavior.

| Path | Guarantee it carries today | Replacement | Gate before removal | Rollback | Remaining caller and today's proof |
| --- | --- | --- | --- | --- | --- |
| Board projection (#89): outbox, triggers, drain, snapshot | One operator can watch Task activity; ledger stays authoritative. | **pilot-only:** Board-native coordination events (#101), or a retained read-only projection. | The #101 pilot passes - and it states it is not a replacement for this projection - then a period with the projection disabled proves no decision depended on it. | Unset the three variables: startup removes the queue and triggers, and the Board is untouched. | `src/worker.mjs` opens it beside the Task loop, starts it unawaited and clears it on a boot with no config; no scheduler pass reads or awaits it. `test/board-projection.test.mjs` covers off-by-default, owner scope, ordering, bounded retry and removal on disable. |
| Notice selection, stamping and repair (`task-notices.mjs`, `task_notice_claims`) | An undelivered notice reaches the next Conversation turn exactly once, bound to a submission. | Board Inbox for discovery plus a submission-named receipt (**open:** a Board cursor proves a read, not consumption). | #95/#102 parity on the #97 benchmark; no model turn per edge; restart with an undelivered outcome loses and duplicates nothing. | Keep the module; the ledger columns are additive. | `src/worker.mjs` selects and stamps at admission; `src/task-loop.mjs` repairs from the turn authority at boot. `test/task-invariants.test.mjs` (claim once, stamp from the receipt, repair after a crash), `test/turn-notices.test.mjs`, `test/task-notice-partition.test.mjs`, `test/task-update-receiver.test.mjs`. |
| Child-wait and parent wake (`task-wait.mjs`, `task_child_waits`, `workflow_wake_seq`) | A parked parent wakes once for a pending child event, even after a lost acknowledgement, and never over a person's Inbox turn or a hold. | Plan edges (#95, shipped) that need no wake; #102 (pilot-only) for judgment. | #97 benchmark shows zero orchestration-only model turns and no stranded wait; legacy Orchestrator Tasks still supported while draining. | Re-arm waits; the frozen sequence is durable. | `src/task-store.mjs` owns the waits and arms and completes them; `src/task-loop.mjs` promotes them on each pass; `src/task-tools.mjs` arms from `wait_for_children`. `test/task-child-wait.test.mjs`, `test/task-parent-events.test.mjs`, `test/task-wake-dispatch.test.mjs`, `test/task-wait-wiring.test.mjs`, `test/task-pod-wake-integration.test.mjs`. |
| Directed inter-agent Inbox edges (`relayConfig.inbox`, `send_inbox`) | Two configured agents can exchange one-way notes that the recipient's owner can read, without starting a turn. The chart's sample edge is `primary` to `canary`; only explicitly configured edges are active. | **pilot-only:** shared Board thread. | #101 proves audience boundaries and that a reply changes no state; no private message becomes visible to a wider audience. | Remove the edge from the relay config; no message row needs migrating. | `src/relay.mjs` checks the edge on `POST /v1/inbox`; `src/worker-runtime.mjs` installs `send_inbox`; `src/relay-config.mjs` parses the edges; `archive/pi/helm/manolo/values.yaml` ships the sample. `test/relay.test.mjs` (real relay and worker: one-way edge, reverse edge `403`, forged sender `400`, identical replay `200`, conflicting `409`, the recipient's owner reads it and the sender's does not). |
| Orchestrator Tasks as the routine coordination path | A parent owns multi-step work, delegates and reads outcomes. | Declarative plans (#95) for known work, exception branches (#102, pilot-only) for judgment. The [private proposal path](plans.md#propose-from-a-conversation) files local Tasks only on explicit owner approval. [Shared batches](plans.md#shared-batch-filing) require a separate operator grant and owner decision. | #97 five-implementation benchmark before and after; a shipped way to file a plan; existing Orchestrator Tasks drain or migrate; no automatic re-drive of orphans is added. | Legacy rows stay readable; the tools stay available. | `src/task-tools.mjs` lets a verified pinned Orchestrator select `create_task` and `steer_task`, installs `wait_for_children` only with a ready parent-event transport, and keeps `report_progress`, `post_inbox` and `finish` mandatory; `src/task-store.mjs` refuses a child from a non-orchestrator and an Orchestrator child. `test/blueprint-orchestrator.test.mjs`, `test/task-fanout-cap.test.mjs`, `test/task-invariants.test.mjs` (invariants 8 and 8b), `test/task-failure-codes.test.mjs` (`orphans()` reports, never re-drives). |
| Per-worker local Board (rejected proposal, never built) | Nothing. | The pod's ledger, behind the work interface. | Do not build it. | n/a. | No such code in `src/`; `src/board-projection.mjs` posts outbound only; the relay reader does not run on workers. |
| Any custom Board protocol or second scheduler | Nothing. | Upstream Board plus the local scheduler. | Do not build it. | n/a. | `src/task-loop.mjs` is the only scheduler. Opt-in Board claims and shared batches are independent of the #89 outbox. A2A ([#3](https://github.com/lanquarden/manolo/issues/3)) stays a separate evaluation and replaces none of the paths above. |

The replacements are not at the same maturity, and that difference is the gate:

- #95 ships opt-in private and shared filing (`test/plan-offer-browser.test.mjs`,
  `test/relay-worker-plan-offers.test.mjs`) and deterministic reconciliation
  (`test/plan-runtime.test.mjs`), not migration of existing Orchestrator work.
- The #101 and #102 pilot drivers have no runtime imports from `src/` or `web/`. The worker now supports
  explicitly authorized joined assignments and private Chat second opinions, both off by default. Neither
  replaces consumption receipts or authorizes moving a private Inbox message into a Board thread.
- The notice, child-wait and directed-inbox paths keep their guarantees with the shipped tests above. Nothing in this
  revision deletes one.

Retained deliberately, with the reason and the proof that still runs:

- **Admission fences and recovery** until #100 demonstrates equivalence: a lease is not evidence of death, and a Board
  claim admits no submission. `test/admission-authority.test.mjs`, `test/task-invariants.test.mjs` (lease, reclaim, abort
  debt), `test/task-pod-wake-integration.test.mjs`.
- **Exact-submission receipts** until a Board cursor can prove Pi consumed an update (#100): a settlement names the child
  submission. `test/task-invariants.test.mjs` (invariant 3), `test/task-wake-dispatch.test.mjs` (a cut between Pi's
  commit and the receipt is the same wake).
- **Verified handoff and `finish` gating**, because a Board completion is a record, not a verification.
  `test/github-policy.test.mjs`, `test/task-review-dedupe.test.mjs`.
- **Approval evidence** in Manolo (#92), because a Board discussion, schema block or unblock is not consent.
  `test/inbox-store.test.mjs`, `test/inbox-typed-decisions.test.mjs`, `test/inbox-questions.test.mjs`.
- **Private workspace and traces**, because shared task visibility must not open another owner's execution detail.
  `test/activity-surfaces.test.mjs`, `test/web-workspace-records.test.mjs`.

### Private review handoff cutover

One exception to the historical root steer row above (#106): for [new private review handoffs](plans.md#private-review-handoff-delivery),
the ledger owns release and delivery selection together. The redundant caller removed is the root outbox's
extra Conversation submission for that success. No consumer is removed. In the settlement transaction,
`src/task-store.mjs` writes **one** `plan_handoff` event instead of `outcome` only for an approved new
private offer with the exact source bound to the newly queued review. The event is the durable owner
notice. `src/worker.mjs` admits it with the next eligible turn; `turn_notices` and the submission stamp,
not a graph edge or Board cursor, prove delivery. The review keeps its own execution and outcome.

- **Gate:** stop intake and the old writer under change control. Verify scoped offline evidence and review
  remaining callers before switching. Require the #97 comparison, restart coexistence and the local
  [upgrade](../test/plan-handoff-notice.test.mjs) and [worker](../test/plan-offer-browser.test.mjs)
  proofs: no handoff steer, owner inspection, exactly one carrying submission and separate review delivery.
  If scope or proof is uncertain, hold. This does not clear unrelated historical debt or authorize broad retirement.
- **Rollout:** start one compatible worker. No grant changes. The additive `task_plan_offers.handoff_notice`
  defaults to zero, including for previously pending offers. Only new private inserts set it. No backfill,
  event reclassification, receipt edits or debt transfer. Shared plans, direct filing, independent Tasks,
  existing approvals and exceptional outcomes retain the old path. Check notices through the carrying turn
  and check the review's own delivery before expanding.
- **Rollback:** stop intake and the new writer first. Restore the compatible prior worker on the current
  ledger. Its producer uses steers for future settlements; its notice selector already includes
  `plan_handoff` and its outbox only takes `outcome`. Keep the column, frozen claims, events and both
  sets of receipts. Do not replay settled work, restore an older snapshot or run writers together.

### Local coexistence after a restart

`test/task-coexistence-restart.test.mjs` reopens a ledger with a legacy Orchestrator waiting on children, an unanswered
Inbox item, an undelivered notice and root outcome, and a declarative plan. It checks the parent wake, exact submission
receipts, delivery, same-execution resume and dependent step release, then reopens the ledger again to check for repeats.
It also tests that the plan and the legacy family cannot settle each other's obligations.

This exercises local store and loop recovery, not Pi, a live worker or a shared Board. It does not establish Board
equivalence or authorize removal of any legacy path.

### Offline drain evidence for #106

The worker still owns Orchestrator execution, child waits, notice selection, receipts, Inbox resumes and aborts.
The operator owns evidence collection, **not** settlement. The [reader](../scripts/legacy-drain.mjs) is an offline
inventory for the corresponding checklist rows above. It is not a worker startup check, scheduler or migration.

1. With the owner's permission, use a protected, consistent SQLite backup for each worker. Have the backup owner
   produce a new, standalone SQLite `VACUUM INTO` export from the complete recovered **offline backup**, in a private
   directory. Keep the original backup intact. Never copy a live main file alone, combine files from different
   instants, remove sidecars, or point the reader at the worker. Keep the export unchanged, with no writers. A
   well-formed file cannot prove provenance, freshness or that a WAL was included in the backup.
2. On the matching checkout with Node 24, run:
   `node scripts/legacy-drain.mjs /absolute/private/path/to/export.sqlite`.
   No default path. It opens read-only, checks the standalone rollback format, integrity and required ledger
   structures, then reads in one transaction without opening the migrating store. Only aggregate JSON goes to
   stdout. Keep even counts private; record build, coverage and snapshot time separately. Do not attach the
   database or private paths to an issue.
3. Exit **2** (`unavailable`, including an empty ledger), missing output or any unexpected failure means no usable
   evidence. This includes a resume missing its Inbox anchor or an unresolved receipt reference.
   Obtain a fresh supported export; never repair or upgrade rows to get a reading. Exit **1** (`blocked`)
   means obligations or uncertainty remain. Exit **0** (`none-observed`) means only that the measured conditions
   were absent in that file. **No result authorizes deletion.**

For an **initial plan cutover only**, run `node scripts/legacy-drain.mjs --plan-cutover /absolute/private/path/to/export.sqlite`
on the same protected export. This checks for **no plan history**, including offers, decisions and pending shared
filings; any row in those tables, active Task, slot, abort debt, open Inbox item or notice claim blocks the cutover
(exit 1). Missing required tables/columns or a damaged export are unavailable (exit 2). A worker with the required
schema but no Tasks can meet this narrow check (exit 0), even when full historical drainage is unavailable. So can
a worker with unrelated closed Tasks. [Scope tests](../test/legacy-plan-scope.test.mjs) cover the distinction.
Do not infer delivery of any historical notice or permission to delete from this result. Keep new admissions
disabled during the cutover; recheck every worker and preserve the original receipts and recovery path.

Counts in the full report overlap; do not sum them. Active means queued, running or waiting, regardless of lease or retry time.

- `activeOrchestrators` reads the pinned flag, not a catalog name. `activeUnpinned` includes bare Tasks
  (`legacyNameHints` is the subset named `orchestrator`); `activeLegacyPins` counts legacy pins and any pin with the
  runtime default tool set (`tools: null`), even without a legacy marker.
  These conservatively block retirement; they do not prove delegation rights. `unknownPins` includes unreadable,
  inconsistent or unverifiable snapshots even on historical rows. Active children use the bound parent session
  and matching scope, owner and agent.
- Armed and parked waits count separately from frozen wakes awaiting admission. A historical woken row is not a
  pending wake. Child outcomes require the matching parent receipt; an unreceived outcome after parent closure
  blocks for manual review separately, **not** an instruction to re-drive a cancelled or orphaned family.
- Root Conversation outcomes include deferrals; only a matching submission-bearing receipt pays them. Notice
  counts follow the model partition. Frozen notice claims (even before that partition), open Task items, resume
  anchors, unconsumed answers on closed Tasks and `abort_pending` also block. The [restart test](../test/task-coexistence-restart.test.mjs) exercises
  the CLI before and after the store records consumption, including retry backoff. The file cannot verify Pi,
  repair the turn projection, prove receipt authenticity, or detect every logically missing row.

Before retiring **one** path, stop new intake for that path under change control, retain its existing single
writer to drain, and repeat across all affected workers after recovery. Separately establish remaining callers,
including configuration and external producers, directed messages and mirror consumers: this report does not
measure them. Require the row's replacement and restart proofs and owner review. On uncertainty or regression
hold the cutover; if already switched, stop the replacement writer before restoring the compatible legacy path.
Keep pins, receipts, waits and journals intact. Never restore an old snapshot over newer effects, clear debt by
hand, broaden a private audience or run both writers.

## Rollout and rollback

The gates are sequential on the Board side and independent on the private side:

1. **Read and coordinate only.** Board members write tasks and threads; Manolo files nothing and claims nothing. Private
   work is unchanged, and the projection may stay on.
2. **Pilot execution, one channel, two personal agents.** #98/#99/#100 pass first. Enable explicitly, with a single
   writer per fact and no simultaneous writers: while Manolo writes Board tasks, nothing else may also write them.
3. **Reconcile** every boundary in #100 before removing any receipt: filing → linking, claim → admission, verified
   finish → publication, decision → unblock → resume, outcome → conversation delivery.

### Pilot slices and their prerequisites

Each slice under [`pilots/board`](../pilots/board/README.md) is opt-in: `npm run check` and the root test suite
never invoke them. Before running one:

- Install both trees: `npm ci` at the root (the slices open the real `src/task-store.mjs`) and `npm ci` inside
  `pilots/board` (its own lockfile for the pinned `@vercel/board`). Replace `pilots/board/node_modules` with
  `unlink` and a fresh `npm ci` when it is a symlink to another checkout; a shared install proves nothing about
  this revision.
- Run under GNU `timeout` - `timeout -k 5s 60s npm run decision -- --json` - and write the output to a file, never
  into a pipe to `tail`. A leaked Board listener outlives its own checks, so an unbounded run can hang for hours.
- The `#100`/`#92` decision slice is `npm run decision` (real Board plus the real Task ledger, ~1 s). It proves
  decision → unblock → resume: one first-wins ledger receipt, at most one unblock by the owner at the bound hold
  epoch, and one resume. A reply, a schema block or an unblock is never consent, and the run asserts that rather
  than assuming it.
- The `#96`/`#100` shared hold recovery slice is `npm run hold` (real Board, real Task ledger, and real Pi Durable,
  ~2 s, under `timeout -k 5s 60s`). It proves one Board `execution-hold` with zero local `#99` slots held,
  owner `releaseHold` → Board unblock → `#99` capacity admission gate, live-Pi fencing after lease expiry, and
  fail-closed Board outage/conflict recovery exposing closed structured `operatorChoices` instead of silent infinite
  retries. It is an isolated pilot slice only; no worker runtime path imports it.
  The separate [joined worker path](architecture.md#joined-stops-and-decisions) uses the creating profile,
  local stop and decision receipts and a single reserved unblock. Its [loopback proof](local-development.md)
  covers two hold cycles, lost acknowledgements and verified completion; it does not ship the pilot's operator UI.
- The `#100` cancellation-vs-finish race slice is `npm run cancel` (real Board and real Task ledger, ~1 s, under
  `timeout -k 5s 60s`). It proves atomic single-winner enforcement between `finish` (with exact commit/base hashes) and
  `cancel`, rejecting the opposing outcome with `409` (`outcome-conflict`) while keeping both winner and rejected
  attempt visible in `outcome_attempts`, preserving `externalEffectCommitted` / `abortPending` visibility when `cancel`
  wins after an external commit, and failing closed with closed `operatorChoices` on Board conflict, foreign settlement,
  lost claim, lost ack, and outage. It is an isolated pilot slice only; no worker runtime path imports it.
- The `#101` end-to-end two-agent pilot is `npm run e2e` (`pilots/board/e2e-pilot.mjs`, ~33 s, under `timeout -k 5s 90s`,
  requiring root + pilot installs and Chromium). It exercises the three `#101` acceptance gates end-to-end in an isolated
  sandbox: filing, claiming, `src/authority.mjs` Ed25519 signed admission, Pi Durable execution with a real git handoff
  commit, publication via `cancel-finish-receipts.mjs`, contributor replies leaving leadership and pinned Blueprints
  untouched, and per-principal headless Chromium inspection via `card-viewer.mjs` (no CLI); fail-closed denial for
  non-members, `x-board-can` narrowed proxies, immediate revocation on next write and reload, direct `src/authority.mjs`
  `403` refusal for missing/malformed, tampered, and wrong-owner/agent admission tokens with zero local executions,
  and forged-metadata/off-catalog pin refusal; and Board outage independence,
  restart on a new port after lease expiry without duplicate execution across two personal pods (`claim-lost` /
  `outcome-foreign`), rollback with zero migration, and zero leaked event-loop resources. It is an isolated pilot proof
  only: shared Board dispatch remains disabled in production, and no `src/` or `web/` runtime path imports it.
- The `#97` §6 / `#106` before-vs-after benchmark on `#101`'s path is `npm run benchmark97`
  (see [benchmark method and results](../pilots/board/README.md#coordination-benchmark)). The scripted parent uses direct ledger calls, not the production tool path.
  The plan uses both worker slots without supervisory calls. Only the plan arm exercises Board replay, outage,
  restart and claim loss. Its wall time includes waiting for a real 30-second lease expiry and browser inspection.
  This pilot does not enable shared dispatch or retire any path.

Rollback is per boundary and requires no data migration:

- **Projection:** unset `MANOLO_BOARD_TASK_URL`, `MANOLO_BOARD_TASK_TOKEN` and `MANOLO_BOARD_TASK_OWNER` together;
  startup removes the outbox and triggers. Nothing on the Board is deleted.
- **Board service:** one pinned package on one persistent volume. Roll back the package pin and restart; the SQLite
  file, the activity history and the fixed author identity remain.
- **Shared writers:** stop the Manolo writer first, then the reader. A Board outage must never stall private work, so the
  private path may not depend on a successful Board call.
- **Local state:** the ledger has no Board columns, and the pilot's handles and receipts are additive. Rolling back code
  leaves rows a previous build ignores.

Do not deploy an image digest or a chart change as part of #94. The
[archived chart reference](deployment.md#archived-pi-deployment-reference) is
historical context only; it is not a route for a future deployment. Any future
stock deployment follows the cluster repository's own instructions, and its
generated workload file is not edited by hand.

## Unproven and open

- The isolated Board pilots above exercise claims, narrowing and outcomes, not a live shared deployment.
- The cluster side is desired state. The board service, its credential, its network policy and the projection variables
  are not verified against a live cluster here.
- The board's own `tasks` capability has never been exercised through this deployment: its ingestion route accepts
  ordinary posts only, and its board API is reachable only in-pod.
- Whether upstream Board Inbox can replace notice *discovery* without also becoming a delivery proof is open until #100's
  receipts are compared with a Board cursor in the pilot.
- The deployed recipe bundle offers a review recipe that binds no repository, while review creation refuses to bind a
  review without a repository binding; the operator instructions work around it with a repository recipe and a review
  profile. That is a recipe-level gap for [#98](https://github.com/lanquarden/manolo/issues/98), not a protocol gap.
- The worker's own shell already has broad cluster read access, so "a shared task's visibility never opens a private
  trace" is enforced by the identity boundary in code, not by the deployment. A Board-driven dispatch must not become the
  path that hands that shell a shared task.
