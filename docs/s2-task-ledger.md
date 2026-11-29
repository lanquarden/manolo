# S2 — the task ledger moves into the pod

Design note for slice S2 of `relay-split.md` §6. §6 states *what* dies and what must survive; this note decides *how*, names the atomic boundaries, and fixes the test-migration rule. It is written before any code and is the review artifact for S2.

Revision 2. Revision 1 said cancel order "inverts" (it does not), narrowed `task_operations` in a way that deletes T5's own recovery path, treated the lease as sufficient evidence of death, and left `harness.resume()` out of the startup order. Those are corrected below and marked where it matters.

## 1. The one sentence

The ledger becomes the pod's own database next to the turns it schedules; the scheduler loop, the worker-facing write surface and every retry ladder that existed to survive HTTP disappear, and the guarantees they were carrying are re-expressed as **local transactions with explicit recovery**, not as network retries.

## 2. Why this is not a file move

`dispatch_pending`, `dispatch_attempts`, `dispatch_epoch`, `stop_*`, `heartbeat_at` and `admission_contract` are not bookkeeping. Each is the residue of a failure mode that only exists when the executor and the ledger are in different processes. Deleting them without naming the failure they absorbed would silently drop guarantees, so every deleted column must be answered by one of:

- **a transaction boundary** — the fact and the intent commit together, so the failure cannot be observed;
- **a recovery step** — startup finds the work and re-drives it with a stable identity;
- **an explicit debt row** — the outstanding obligation is visible until it is discharged.

Nothing is answered by "the pod is local, so it cannot fail".

## 3. Obligations, and what answers each

| Obligation | Today (relay) | After (pod) | Answered by |
| --- | --- | --- | --- |
| Claim orders pending work | `claim()` orders by `not_before`, `rowid` in one transaction | unchanged | transaction |
| A claim is never lost before admission | `dispatch_pending` + `dispatch_epoch` survive a relay restart | **start/resume intent**: the claim commits `status='running'`, `execution_id`, `execution_kind`, `resume_item_id` and a `next_at` retry in the same transaction; admission is attempted after | recovery |
| Retry of a dispatch keeps child identity | `execution_id` minted once, reused on retry | unchanged, and enforced harder: a new submission is never admitted for an `execution_id` that already has a recorded submission id | transaction |
| Backoff | `next_at` + `delay(attempts)` | unchanged, local policy | transaction |
| `not_before` independent of backoff | preserved | preserved | transaction |
| Long execution liveness | `heartbeat_at` is exposed in `taskView` and **acted on by nothing**; live work is the worker's own reattachment | **claim lease, renewed during execution** — but expiry is *not* evidence of death (§4 T4) | transaction + recovery |
| Parked work must not expire | none (relay never reclaimed `waiting`) | lease released on park; `waiting` is not lease-governed | transaction |
| Reclaim a crashed execution | **does not exist**: after an acknowledged dispatch the row is never read again; recovery is Pi's own `harness.resume()` | an **abort-answer** from Pi decides, never the lease alone; reattachment is the default, a new execution only when Pi reports nothing was ever placed | recovery |
| Stale submission cannot settle | `run_fence` + `admission_contract` | exact submission identity, recorded in the ledger (§10 D1) | transaction |
| Stale *obligation* cannot clear a newer one | `dispatch_epoch` | obligation identity is local: `(execution_id, kind, next_at)`; there is no acknowledgement to mis-order | transaction |
| Cancellation is final and confirmed | `cancelled` commits first *by design*, then `conversation.abort` is retried up to `MAX_STOP_ATTEMPTS` | same order; the abort becomes a visible **debt** discharged at startup and bounded **by reason**, not by attempts (§4 T6) | debt row |
| Cancellation beats an accepted finish | `cancel()` checks | unchanged | transaction |
| A replayed call repeats no outward effect | `task_operations` receipts for `inbox`, `progress`, `finish` | unchanged, and **kept for finish**, because settling from the receipt is T5's recovery path; `dispatch` receipts die with the wire | transaction |
| One open item per task | `task_inbox_open` unique index | unchanged | transaction |
| Notices survive to the next turn | `task_events`, stamped by the relay's injector (the worker already stamps carried seqs in its own admission transaction) | selection and stamping both in the pod's admission transaction, bound to that submission | transaction |
| A workspace that disappears is recoverable | `blockIntent` on the record, `promoteBlocked`, `MAX_CONTINUATIONS = 5`, `CONTINUE_TEXT` | same state machine, local: intent and reason commit with the block, promotion re-drives the same execution, bounded by the same count (§8) | transaction |
| Create-time verification | relay checks blueprint/profile/review/structured/Git | moves into the pod's create/settle path, one copy | transaction |

## 4. Transitions, with their atomic boundary

Each row is one test (§7). "Commits" means: the listed facts become durable in the same SQLite transaction.

**T1 claim → admission.** Commits: `status='running'`, `execution_id` (minted once), `execution_kind`, `resume_item_id`, `claim_expires`, `next_at` retry, and **the submission id the admission is about to create** is written by the admission commit that follows, not by the claim. Crash before the commit → the row is still `queued` and the next tick claims it. Crash after, before admission → startup finds `running` with an unspent intent and re-drives the **same** `execution_id`.

**T2 park → answer.** Commits: item `open`, `status='waiting'`, `claim_expires` cleared. The lease must not govern `waiting`: a person may take a day. Crash before → still `running`, reclaimed per T4. Crash after → `waiting` with an open item, and nothing to do until the owner answers.

**T3 answer → admission.** Commits: item `answered`, `status='running'`, `resume_item_id=item`, `claim_expires`, retry. The answer is delivered by admitting the child **that already exists**, never a new child. Crash before → item stays `open`. Crash after → startup re-drives the same item; a second answer cannot exist (`task_inbox_open` plus the item's status check).

**T4 execution → result, and the reclaim that is new.** Commits: `execution_id`, the admitted submission id, `status`, outcome fields, progress and events. The fence is checked in the ledger's own transaction against the currently admitted, non-withdrawn submission and an unexpired lease.

Reclaim does not exist today, so it cannot be ported. Two facts make the naive version wrong: Pi's `harness.resume()` **already** re-drives interrupted runs at startup, and a persisted submission reads as `placed` whether the child is running, died mid-run, or finished without settling. A lease expiry is therefore never evidence of death, and must not by itself admit a new submission. Instead the ledger **asks Pi by attempting to abort** that submission, and the answer decides:

- `already_placed` — Pi still owns it: **reattach** (re-read the submission, renew `claim_expires`, re-register the wait) and never re-admit;
- `aborted` — the submission was **never placed**: the execution may be re-submitted as the *original text under a fresh requestId* (`task-<taskId>-<executionId>-restart-<n>`), because the initial requestId is spent;
- `settled` — the result exists: settle from it, never re-run.

"Never admit a new submission for an `execution_id` with a recorded submission id" therefore means **never re-admit the initial requestId**; a restart requestId is the only way to run again, and it exists only after Pi answered `aborted`. A lease that expires while the child is alive produces a *refusal to settle*, not a takeover — and the tick **renews** `claim_expires` for every `running` row whose submission still reads `placed`, which is the replacement for the deleted heartbeat loop. There is no background renewer.

**T5 result → finish.** Commits: `finish_accepted_at`, `finish_summary`, evidence, then `status='done'`, with the finish receipt kept. `finish_required` still bars finishing without `acceptFinish`. Crash between accept and settle → the accepted finish is the durable boundary, and any later retry settles **from that receipt** instead of failing the task. This is why the finish receipt is not narrowed away: it is the recovery path, not an idempotency nicety.

**T6 cancel → abort.** Today's order is already correct and is kept: `status='cancelled'` commits **first**, precisely so a dispatch racing the stop is refused by the tombstone (`task-tools.mjs:1147`), and `conversation.abort` is retried behind it. What is added is `abort_pending`, so the debt is visible in `taskView` and re-driven at startup. What is removed is `MAX_STOP_ATTEMPTS`. A debt must therefore be bounded **by reason** instead of by attempts: a **definitive not-found** — Pi does not hold that conversation at all, as opposed to a read that errored — discharges it as moot; anything else stays owed and is retried. A not-found must never be inferred from a caught error. Re-aborting a dead conversation forever at every startup would be a worse failure than the bounded give-up being removed.

## 5. Startup order

The order is the protocol, and the first mutator today is not the ledger: `worker.mjs` calls `harness.resume()` in the listen callback, before `tasks.start()`. **Resume cannot be gated**: `Conversation.abort()`, `submission.wait()` and `waitForIdle()` all call `tasks.resume()` internally, so there is no deferral that holds. What can be made first is the tombstone.

1. open the ledger, run migrations;
2. **re-abort first**: every `cancelled` row with `abort_pending` is handed to Pi before anything else is read from it, so the replay that Pi's own resume performs is fenced by an abort it already committed;
3. **reconcile intents**: every `running` row whose admission never recorded a submission id re-drives with its recorded `execution_id`; every row with `abort_pending` is discharged by reason (§4 T6);
4. **reattach**: for each admitted execution, read the recorded submission, refresh the ledger's identity and renew the lease, so a child that finished during the crash is settled from its own result before anything is reclaimed;
5. start the tick, which renews leases for live submissions, reclaims per T4 and claims new work.

Resume is thus *implicit*: Pi has already re-driven interrupted work by the time step 3 runs, and the design relies on requestId idempotency to make that safe rather than pretending it can be prevented.

**When Pi cannot answer.** Pi's `TaskIndex` bounds the ids it can resume, but that index is Manolo's own bookkeeping, not Pi's record store: after the move the ledger *is* the index, so recovery is no longer truncated and an execution cannot be lost by that limit. A record that is genuinely gone — a wiped harness — is a stated failure carrying its reason, never a row left `running` forever.

## 6. Notices

"The same transaction" turns out not to be available, and the design must say what replaces it. The ledger opens its own handle, Pi exposes no raw SQL inside `harness.commit`, and there is no savepoint probe, so a notice can never be stamped in the transaction that admits the turn. **`turn_notices` is the authority** — it is written atomically with the turn row already — and the ledger's `task_events.submission_id` stamp is a **projection** of it, repaired at startup for any turn that was admitted without its stamp landing. That is the same shape S1b settled on for liveness: one authoritative record, one projection, and a repair path, rather than pretending two connections share a transaction.

The crash before `turn_notices` exists is covered by Pi's own turn document. Pi serialises the absence check and
admission; only the winner can reserve notices in the ledger. The turn document commits the exact notice sequences with
the submission ID. Startup repairs a reservation only when that receipt matches; a reservation that didn't travel with
the submission is released. Claims from before the `before_admission` column are classified against their own Pi turn
before HTTP or Inbox admissions start, so an admitted one repairs and an expired, unadmitted one can be offered again.

Once-only delivery is then provable without the relay's injector: the next turn receives the notices recorded in `turn_notices` for that conversation, the one after receives none, and a crash between admission and stamping is repaired rather than redelivering. `POST /v1/notify` remains for notices that must reach a transport; it dedupes the enqueue by key and cannot close the window where a transport accepted a message and the process died before recording it — that window is accepted and documented, not papered over.

## 7. Test migration rule

Measured first, so the delete is sized: **81 test cases — 35 WIRE, 43 INVARIANT, 3 INTERNAL.** The WIRE share is concentrated in two files (`task-flow` 17 of 21, `task-boundaries` 12 of 21); `task-git` is 10 of 12 invariant and mostly survives; `inbox-*`, `task-provider` and `web-tasks` are invariant and survive; `worker-inbox` is entirely wire.

Each case is classified before it is touched:

- **WIRE** — only meaningful because two processes talk HTTP (callback payloads, dispatch gates, epoch echoes, heartbeat timestamps, `MAX_STOP_ATTEMPTS`). Deleted with a note in the PR saying which guarantee, if any, it was the only proof of.
- **INVARIANT** — a state-machine or data property that must survive. Rewritten against the local store with a fake clock; never dropped.
- **INTERNAL** — asserts a column or helper a rewrite may legitimately change. Replaced by whatever the new code actually guarantees, or deleted.

The six invariants whose **only** proof today runs through the relay, each of which must gain a pod-side test *before* its wire path is deleted:

1. notice once-only delivery, proven only by the relay's `delivered_at`/`turn_id` stamp;
2. notices bound to the submission rather than the conversation — same probe, nothing else;
3. delivery never fabricated and never lost (the pair asserting `deliveredAt` absent before, receipt implies delivered after);
4. a cancelled task refusing a late claim (admission side);
5. **a cancelled row is never claimed again** — the claim-side half, whose only proof is the "never re-dispatches" case;
6. progress history read back, whose only read path is the relay's own `taskView`;
7. settling from the finish receipt rather than failing when a retry is exhausted — T5's own recovery, proven only through retry exhaustion over HTTP;
8. a lost execution failing with a stated reason and never being replaced by a fresh one (today a 404 from the wire).

Transition coverage today: **T1** exists but wire-only, with no local "claimed then died before admission" case; **T2** and **T3** exist, wire-only; **T4** has no reclaim case at all; **T5** exists and is closest to ready; **T6** is partial — nothing proves the abort is discharged, no repeated-cancel idempotency, no tombstone-before-replay.

The migration is done only when the invariant is provable without the wire. Each transition in §4 gets a crash test in the shape "commit, die, restart, assert", not "call, assert". `fixtures/admission.mjs` survives untouched; the new suite is built on `fixtures/task-ledger-harness.mjs`, a direct-store harness rather than the relay's `taskRaceHarness` (see §13 S2a for why).

## 8. The workspace block, and the two records problem

A blocked workspace is neither a failure nor a lease event: the child has **no live submission**, the intent is durable on the record, and the corrective turn is bounded by `MAX_CONTINUATIONS = 5`. Locally: the block commits `blocked_reason` with its intent in one transaction; promotion re-drives the **same** execution with the correction; a block that cannot be promoted ends as a failure carrying its reason. Because a blocked execution has no live submission, a lease-based reclaim must not classify it as crashed — the intent is what makes it recoverable.

The ledger and `TaskExecution` are two records of the same fact in one file today, on **different connections** (the ledger opens its own handle). After the move, the ledger is the authority for task state and for the admitted submission id; `TaskExecution` carries the run. On disagreement the ledger wins and the run is reconciled to it, and this is stated in code rather than left to whichever commit lands last. `requestId` (`task-<taskId>-<executionId>`) means a re-drive of an already-admitted execution returns the *existing* submission — so "re-drive" must be written to mean *reattach then continue*, never *run again*.

## 9. Relay routes that survive, as proxies

Six browser routes keep their shape and become proxies, because the page is served by the relay: `GET /api/inbox` (its Tasks half is a pure `openItems(scope)` read), `GET /api/tasks`, `GET /api/tasks/:id`, `POST /api/tasks/:id/cancel`, `POST /api/tasks/:id/inbox/:itemId/respond`, `GET /api/tasks/events`. Two more survive for a different reason: `POST /api/turns` keeps its shape but notice selection moves into the worker's own admission, and `POST /v1/notify` stays on the relay because it is the only path by which an agent reaches a transport.

Everything else is deleted, including the child-transcript second hop behind `GET /api/tasks/:id`. **No transport uses a task endpoint today** — `runMessage` only calls the worker — so nothing on the messaging path needs a compatibility shim.

## 10. Deletions, sized

`src/relay.mjs` (188 lines mention "task", not the 126 §6 estimated): the scheduler and dispatch loop (74), the worker-facing write surface (21), notice injection (5), and the client-facing half that duplicates pod checks (14 of 43 route lines). `src/worker.mjs`: `/v1/tasks/:id/{executions,executions/v2,resume,cancel,transcript}`, `/v1/task-protocol`, `/v1/tasks/*`. `src/task-store.mjs`: `heartbeat_at` (inert), `dispatch_pending`, `dispatch_attempts`, `dispatch_epoch`, `admission_contract`, `stop_attempts`, `stop_next_at`; `dispatch` receipts die, `finish` and `inbox` receipts stay.

`src/task-tools.mjs` (1363 lines) splits three ways: **~490 lines stay** as tools, **~150 die** — the `relay()` client, `publishBlock`, the recovery driver, `negotiate`, the heartbeat loop — and `dispatch`, `settle` and `resume` are **rewritten rather than moved**, because each is written to survive a failed HTTP call.

Cut first: `openTaskStore` is opened buried inside the relay's store, the ledger `scope` string is minted outside `task-store` entirely, and 44 `store.tasks.*` call sites live in `relay.mjs`. Create-time verification exists in **two copies** (relay and store) plus a rollout override (`MANOLO_TASK_FINISH`) that crosses with it.

Survives unchanged in meaning: statuses, `taskView`, blueprint/profile snapshots and verification, `finish_required`/`acceptFinish`, PR evidence, one open item per task, progress history, notices, `not_before`.

## 11. Decisions taken in this note

**D1 — the fence becomes exact, and the ledger owns it.** `run_fence` is ordinal because the relay could not hold the identity of the submission it admitted. The pod stores **the admitted submission id** in the ledger, and a settlement is permitted only when the caller's id equals it exactly. The ledger is a second connection to `harness.sqlite`, so the admit commit and the ledger write cannot be one transaction: the fence therefore **clears `admitted_submission_id` before calling `admit()` and records the new id after**. During that window the column is NULL, which refuses every settlement — fail closed — and both crash windows recover by the requestId re-drive of §4 T4. Without the clear-first step a stale id from the previous submission would pass the fence. `run_fence` remains only for rows admitted before the column exists.

**D1a — the identity cannot be recorded while the wire exists.** The dispatch acknowledgement carries the admission *ordinal*, not the submission id, and the submission id exists only inside the pod. S2a therefore lands the **clear** (so the window fails closed) and leaves the column NULL until S2b, where ledger and pod share a process and the id is a local value. Writing an ordinal into a column the fence compares exactly would be a permanently unmatched value, which is worse than NULL. The exact fence is therefore complete in S2b, and S2a's job is to make its window safe in advance.

**D6 — one busy timeout, shared.** The ledger opens its own SQLite handle, and the tests that drive a wire path open a second one; neither sets `busy_timeout`, so a concurrent write can surface as `SQLITE_BUSY`. S2a sets the timeout where the ledger is opened rather than letting callers discover it, because S2b multiplies the number of handles that write the same file.

**D8 — notices: authority plus projection, not one transaction.** `turn_notices` is written atomically with the turn and is the authority; the ledger's submission stamp is repaired at startup. See §6. This is a correction of the design's own wording, made before code rather than during it.

**D9 — the slice lands as one commit.** S2b's first two steps are not independently landable: the ledger is opened by the relay's store and feeds the browser routes, so removing either owner alone turns those routes red. The landing order inside the single commit is: store API → `task-loop.mjs` → `task-tools.mjs` → worker routes → relay proxies → tests. The suite must be green before and after, with nothing else running on the machine, because a load-sensitive failure is indistinguishable from a regression inside a diff this size.

**D2 — `admission_contract` dies.** It negotiated versions because a newer relay could admit an execution a rolled-back worker could not serve. One process has no peer to negotiate with; an upgrade replaces code while rows persist, which is an ordinary migration, and the fence covers the submission half. `protocol.mjs` already refuses a mismatched *peer*, the only place that question still means anything.

**D3 — one obligation row per intent, not an epoch.** `dispatch_epoch` existed so an acknowledgement of an older outbound RPC could not clear a newer obligation. Locally there is no acknowledgement: the obligation is the row, so "is this current" is a read, not an echoed counter.

**D4 — a debt is bounded by reason, not by attempts.** `MAX_STOP_ATTEMPTS` and `MAX_DISPATCH_ATTEMPTS` both gave up after N tries. The replacement debt row is discharged when it becomes undischargeable (Pi no longer knows the conversation) and is otherwise re-driven; it is never silently dropped and never retried forever.

**D5 — the lease answers "may this settle", not "did this die".** Only T4's abort-answer may authorise a re-submission, and only `already_placed` renews. The tick renews `claim_expires` for every `running` row whose submission still reads `placed`; a slow-but-alive execution is therefore never treated as a crash, and the deleted heartbeat loop has a named replacement. The tick-side renewal is S2b's: S2a renews `claim_expires` on the paths that exist today, `heartbeat` and `progress`, and those are provisional - S2b deletes the former and the latter is sporadic, so the renewal site moves with the scheduler rather than the lease changing meaning.

## 12. Open questions for review

1. **`task_operations` growth.** Receipts for `inbox`, `progress` and `finish` are unbounded; bound by age only, or by task lifetime (a terminal task owns no future replay)?
2. **Where the ledger's `scope` string comes from.** Minted outside `task-store` today; whichever module owns it must not drag the relay's store along.
3. **`MAX_IDS` truncation — closed, not open.** That bound is on Manolo's own `TaskIndex`, not on Pi's records; after the move the ledger is the index, so recovery is not truncated by it. A genuinely missing record is a stated failure per §5.

## 13. Sequencing: two shipped slices, not one

This note is one design but must not be one commit. There is no bisectable midpoint if schema, scheduler, cancel, notices and 5,600 lines of tests change together, so S2 ships as two slices with the wire cross-checking the new proofs for as long as it still exists.

**S2a — columns and proofs; the relay still drives.** Add `admitted_submission_id` (cleared before `admit()`, recorded after), `claim_expires` and `abort_pending`; write them from the *existing* relay paths, so behaviour does not change; add a **new direct-store harness, `fixtures/task-ledger-harness.mjs`**, and land the six "commit, die, restart, assert" tests for T1–T6 against today's code, where a wire test still exists to cross-check each one. The test classification of §7 happens here, while both proofs run side by side.

The harness is new rather than `taskRaceHarness` reused, and that was the right call: `taskRaceHarness` (in `test/task-boundaries.test.mjs`) exists to stand in for the *pod* behind the relay's `fetch`, so it carries the relay's gates. A slice that drives `openTaskStore` directly must not inherit them - a gate between the test and the store is exactly the indirection the local proof removes. What S2a needed is three properties, and each is one clause of §7: a **fake clock** every ledger mutator is called with (so nothing waits on a timer or reads `Date.now()`); a **real death** (`die()` closes the handle, `restart()` reopens the same file, so post-restart assertions are claims about durable state); and a **recorded Pi** fake that keeps the conversation and submission state that is not the ledger's, so a test can assert what recovery *asked* as well as what it wrote. The harness deliberately does not run recovery itself: the ordering is the caller's job, and a harness that chose it would be the thing under test. Proofs written against a relay-gated harness would prove the gate, not the store.

**S2b — the wire dies.** Move the tick, claim, cancel and notice stamping into the pod; delete the relay loop, the write surface and `/v1/tasks/*`; swap the six browser routes to proxies; delete the WIRE tests, which by then have a green local twin.

The cut line: **S2a ends when every transition in §4 has a green local crash test and the relay is still the driver.** S2b begins at the first deleted relay task line. If S2a cannot make a transition provable locally, that is a design answer owed before S2b, not a deletion to be discovered later.

**S2b is therefore one commit, not two.** The internal landing order in §11 D9 is the only order that can be written; it cannot be *shipped* in pieces because the ledger's owner and the browser routes are the same fact. The bisectable midpoint this note promised is S2a, not mid-S2b.

## 14. What implementing S2b changed in this note

Five things were only discoverable while building it. Each is recorded here because the note is the review artifact, and a
decision taken in code without one would be a decision nobody reviewed.

**D10 — the ledger's row table is `task_ledger`, not `tasks`.** Pi Durable's own storage keeps a `tasks` table in
`harness.sqlite` (its scheduler's records), so a ledger that opened `tasks` in the same file either failed Pi's migration or -
worse - would have been silently adopted by it. The rename is unconditional for a new file, and a table of the ledger's own
shape (`scope`, `origin_turn_id`) written under the old name by an earlier build is moved in place before the schema is
created. The rest of the ledger's tables did not collide and kept their names.

**D11 — `acceptFinish` and `park` are fenced by the exact submission too.** §4 T4 named `settle`; a retirement that left only
`settle` fenced still let a late finish mark the continuation complete, and a park from a withdrawn submission could suspend
its replacement. Both now take the admission identity, and the ledger records `admission_withdrawn` so that a *retired*
execution refuses every report - named or unnamed - until a newer admission is recorded. That column is what separates "this
claim has admitted nothing yet" from "this execution's admission ended", which `admitted_submission_id IS NULL` alone cannot.

**D12 — the projectors are stated, not inferred.** The tick claims, renews, reclaims and re-drives in one pass, and its order
is the protocol: `dueLease` (ask Pi) → `dueAbort` → `dueIntents` → `claim`. A tick that skipped the last step would leave a
newly created Task queued for ever, because nothing else calls `claim`; a tick that reclaimed before reattaching would treat a
finished child as a lost one.

**D13 — the submission identity is text.** Pi's own ids are opaque, and a storage may hand them back as numbers; a TEXT column
round-trips a number as `12.0`, which no `===` against the child's own record would match. The ledger stores the identity as
text and every comparison across the boundary is by text.

**D14 — the relay's item projection is not the Inbox projection.** A Task's own item rows carry no `taskId` (the Task owns
them); only the Inbox list's shape does. A relay that demanded `taskId` of both dropped every item from a Task detail, which is
a shape bug a proxy must not have.

The deleted `MANOLO_TASK_FINISH` rollout override is recorded in §10: it existed so a pre-finish worker could settle a bare
final, and no such worker can be dispatched now that the admission happens inside the pod.

**D15 — the fence has no unnamed path, and the admission window is a column.** §11 D1 said the clear-first step makes the
window fail closed, but a NULL identity with no other evidence was still accepted by an *unnamed* settlement on a
first-attempt row, so the only unnamed path through the fence was the first-attempt window itself. Two facts fix it:
`admission_pending` is set by the same transaction that authorises an admission and clears the old identity, and cleared only
by the identity that admission records; and the fence refuses a NULL identity outright. There is therefore no unnamed write
of any kind - `settle`, `park`, `acceptFinish` and `progress` all name their submission (D19) - and a corrective admission that replaces a
submission refuses reports for the whole window instead of leaving the old identity readable (which was the second hole: the
replaced submission could settle the replacement).
D15 also separates the two readers. The authorisation is one ledger read (`admissionTarget`), and a dispatch consults it
before Pi is asked anything; a cancellation that commits before an admission is therefore refused by the tombstone even when
Pi's own document still describes the execution as running, which is the only ordering Pi cannot answer for.

**D16 — a refusal never pays a debt.** §4 T6 makes the abort debt a row discharged by reason, but three admission paths were
still calling `dischargeAbort('never_admitted')` when they refused a cancelled row. That recorded a stop that never happened
for a submission Pi may still be running. The debt is now paid only by `abortTask`: a completed abort, or a definitively
absent record. Everything else - a refusal, a caught error, a read that threw - leaves it owed. This is the same rule D4
states, applied to the paths that could quietly break it.

**D17 — selection needs a durable claim, not just a projection read.** §6 said selection and stamping are the admission's, but
selection was a pure read of the projection, so two admissions of one conversation could select the same sequence before
either committed. `task_notice_claims` is the receipt that serialises them, keyed by the turn's stored key, and it also
survives the gap a crash leaves between Pi admitting the turn and the turn row committing - which is the one window
`turn_notices` cannot speak for. A turn's claim is frozen once it exists, so a retry re-offers exactly what the first attempt
selected and never a notice that arrived afterwards; the retry stamps that frozen set for the submission Pi holds, and a
replay of a turn that existed before the notices did releases what it claimed. `turn_notices` stays the authority (§11 D8),
and the repair now reads both the authority and the claims.

**D18 — the dead index, the dead protocol field and the dead notice header are gone.** §5 closed `TaskIndex`/`MAX_IDS` as a
question, but the column was still being written by every admission; since the ledger is the index, nothing writes it. The
`TASK_PROTOCOL` field travelled with the assignment and was read by nobody. The worker's `x-manolo-notices` header reported
what the ledger had already stamped, and nothing read it; the caller's `taskNotices`/`noticeIds` fields were validated and
then overwritten by the pod's own selection. All of them are deleted rather than documented as inert, because each one is a
second owner of a fact this slice consolidated.

**D19 — the last three writes outside the rule, and the identity at the boundary.** Three reports still had a path around
what D1/D15 say the fence is, and one comparison disagreed with D13.

`progress` wrote a note and renewed the claim lease without naming a submission, and did so while `admission_pending` was
set: the one unnamed write left, and the one whose *renewal* could keep an admission Pi may never have placed alive. It now
names its submission and is fenced exactly like `settle`, `park` and `acceptFinish`, and its renewal runs only after the
fence - so a lease can only be extended for an identity this ledger has already recorded, never for one in flight. The cost
is stated: a note that arrives in the few milliseconds between Pi admitting a submission and `recordAdmission` is refused,
because the ledger cannot yet attribute it to anything.

A replayed `settle` re-read the row instead of its own receipt, and accepted silence. A row that had since recorded another
identity answered the replay, and stamped the delivery evidence the replay carried; a replay with no identity was answered
as if it were the settlement. The receipt now records the identity that produced it, and a replay is answered by that
identity alone: NULL, an admission in flight, or another submission is refused exactly as a fresh write is, and only the
receipt's own submission may stamp evidence a retry brings.

The notice claim must be bound to the submission that carried it, not just made when a snapshot said the turn was
absent. §6 describes the admission receipt and the startup classification of legacy claims.

The submission identity was also compared inconsistently at one boundary: `turnSubmission` accepted a string only, so a
numeric id from Pi read as "cannot name the submission" and the repair released the claim of a notice the turn *had* carried.
`submissionIdentity` is now the one normal form (D13) for the fence, the admission, the stamp, the tool comparison and that
reader.
