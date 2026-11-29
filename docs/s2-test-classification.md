# S2a test classification — the 81 task/inbox cases

Companion to `s2-task-ledger.md` §7. §7 fixes the rule and the expected shape (81 cases, 35 WIRE / 43 INVARIANT / 3
INTERNAL); this file applies it, one line per case, **before** anything is deleted, and records where the measurement
disagrees with the estimate. It is written against the tree at the S2a cut line, so the six crash tests
(`test/task-crash-recovery.test.mjs`), the busy-timeout pair (`test/task-ledger-busy-timeout.test.mjs`) and S2a-1's
`test/task-ledger-columns.test.mjs` are **additive** and outside the inventory of 81: they are the local twins the
inventory exists to produce, not cases to be classified.

The inventory is the same ten files §7 counts: `task-flow` 21, `task-boundaries` 21, `task-git` 12, `task-provider` 2,
`inbox-drain` 6, `inbox-questions` 4, `inbox-store` 6, `worker-inbox` 5, `web-tasks` 1, `task-blueprint-flow` 3 = 81.
`test/turn-notices.test.mjs` is deliberately not in it — it is a turn-transport test that happens to assert Task notice
stamping, and §7's inventory was drawn before the worker grew its own admission stamp; it matters below only as
evidence.

## The rule, and how it was applied

- **WIRE** — the assertion holds only because two processes talk HTTP: a dispatch acknowledgement, an epoch echo, a
  callback payload, a route's own shape, a retry ladder that exists to survive a lost reply, a protocol probe, a relay
  restart mid-RPC. The local system cannot fail that way, so the case is deleted with the path it tests, and the PR says
  what guarantee it was the only proof of.
- **INVARIANT** — the subject is a state-machine or data property the pod must keep. It may be driven through HTTP
  today; that does not make it a wire test, it makes it an invariant whose current proof is in the wrong place. Never
  dropped: rewritten against the local store with a fake clock.
- **INTERNAL** — asserts the current shape of a column, a helper, a migration of one historical row, or a negotiated
  contract that the rewrite deletes on purpose. Replaced by whatever the new code actually guarantees, or deleted.

Two calls were genuinely close and are made explicit rather than averaged away:

- a *lost acknowledgement* case is WIRE even when the property behind it survives (a replay must not re-sample Git,
  a settlement must not be attributed to a superseded submission), because the failure mode itself dies; the surviving
  half becomes part of the local twin;
- a case that inspects `run_fence`/`admission_contract` is INVARIANT only where the *distinction* survives (a retirement
  withdraws an admission, an observation does not) and INTERNAL where the column does not (§11 D1, D2).

## Counts, and the disagreement

| bucket | measured here | §7 estimate | delta |
| --- | --- | --- | --- |
| WIRE | 32 | 35 | −3 |
| INVARIANT | 45 | 43 | +2 |
| INTERNAL | 4 | 3 | +1 |

The arithmetic in §7 cannot quite hold: `task-flow` 17 + `task-boundaries` 12 + `worker-inbox` 5 = 34, and the prose
calls `web-tasks` invariant, so the 35th WIRE case is unaccounted for; and "`task-git` is 10 of 12 invariant" rules out
the two remaining `task-git` cases being WIRE, because nothing in that file speaks HTTP at all. This pass therefore
reports what it measured:

1. **`task-git` has no WIRE case.** Its two non-invariant cases are INTERNAL, not WIRE: `361` upgrades one legacy
   shared-mirror record, `391` pins the seeded store's internal layout. A local rewrite may legitimately change both.
2. **`task-flow:1244` is INVARIANT, not WIRE.** The property — a structured Task still needs `acceptFinish` and
   pull-request evidence bound to its commit and destination — moves into the pod's create/settle path (§3) and
   survives. What dies is the `MANOLO_TASK_FINISH` rollout override that crosses with it, which is not this case's
   subject.
3. **`task-flow:1646`, `task-boundaries:876` and the two `task-git` cases above are INTERNAL.** All four assert a
   historical migration or a contract that the design deletes (`admission_contract`, §11 D2). Calling them invariant
   would promise to keep a shape S2b removes.
4. **`task-boundaries:32`, `:84` and `:914` stay WIRE even though each contains a surviving property.** The lost
   acknowledgement, the ambiguous 409 and the relay's retry of a refused settlement are all wire failures; the fence and
   the receipt behaviour behind them are now proven locally by T5 and T4.
5. **`task-boundaries:663`, `:778`, `:840` are INVARIANT**, not WIRE, although each drives the fake relay: their subject
   is the ledger's refusal and its observation-vs-retirement rule, both of which survive as local rules. Their
   `run_fence` assertions shrink to legacy rows (§11 D1) and S2b must restate them against the exact fence.

## The 81 cases


### `test/task-flow.test.mjs` — 21 cases (16 WIRE / 4 INVARIANT / 1 INTERNAL)

| line | case | bucket | why |
| --- | --- | --- | --- |
| 71 | a durable Task queues, parks on Inbox, survives relay and worker restart, resumes once, and settles without a new chat turn | WIRE | end-to-end relay + worker restart; sole proof of invariants 1, 3, 4, 6 |
| 349 | a Task ledger refuses stale executions, keeps retries stable, and fences cancellation | INVARIANT | direct store; the whole state machine, incl. invariant 7 at L462 |
| 530 | a definitively lost execution fails the Task, keeps the answer, and never starts a replacement child | WIRE | lost execution over the wire; sole proof of invariant 8 |
| 600 | a legacy row without the finish protocol still settles a queued Task | WIRE | asserts the legacy assignment route payload, which dies with the route |
| 655 | an unavailable pinned profile blocks and later resumes the same assignment without substitution | WIRE | block/resume dispatch gate |
| 711 | a new-style Task is blocked before an old worker is asked to run a substituted assignment, then resumes | WIRE | protocol probe; D2 deletes the negotiation |
| 756 | a lost dispatch acknowledgement retries the same execution and accepts a finish that lands meanwhile | WIRE | lost dispatch acknowledgement |
| 819 | a lost resume acknowledgement is retried under the same IDs and is never replaced by a new child | WIRE | lost resume acknowledgement; carries invariant 3 (L892) |
| 896 | a settle that carries the worker receipt records the delivery when the resume acknowledgement was lost | WIRE | settle receipt after a lost resume ack; carries invariant 3 (L966) |
| 969 | an ambiguous resume acknowledgement is retried with the same IDs and answered from the receipt | WIRE | ambiguous acknowledgement retried |
| 1045 | a relay restart between claim and dispatch re-drives the same execution identity | WIRE | relay restart between claim and dispatch |
| 1114 | cancelling a Task retries the worker stop, reports it as unconfirmed, and never re-dispatches | WIRE | stop retry ladder; sole proof of invariant 5 (L1170) |
| 1176 | the detail names the newest open item, and History pages and filters without crowding out active work | INVARIANT | store views: active/history paging, detail item order |
| 1244 | a legacy finish rollout still requires finish and pull-request evidence for a structured new Task | INVARIANT | create-time verification and finish evidence survive; only the rollout override dies |
| 1335 | a worker downgraded between the protocol probe and dispatch is blocked, never fed the assignment on the old path | WIRE | protocol probe |
| 1409 | an accepted finish survives a lost resume acknowledgement and a lost execution | WIRE | wire twin of invariant 7 |
| 1484 | a delayed dispatch acknowledgement never clears a block the worker reported while it was in flight | WIRE | epoch echo: a delayed ack must not clear a newer block |
| 1569 | a migrated row cannot bare-settle around a required pull request, whatever its finish flag says | INVARIANT | direct store: a migrated row cannot bare-settle around PR evidence |
| 1646 | a cf21513 ledger with a delivered resume and no item left migrates to a start of the same execution | INTERNAL | migration of one historical row shape |
| 1765 | the relay offers the admission contract and refuses runless results only after an execution negotiates it | WIRE | the admission contract itself; D2 deletes it |
| 1880 | the turn scope a Task request is filed under is resolved once and then reused | WIRE | scope resolved through the worker route and cached; scope origin is open question 2 |

### `test/task-boundaries.test.mjs` — 21 cases (11 WIRE / 9 INVARIANT / 1 INTERNAL)

| line | case | bucket | why |
| --- | --- | --- | --- |
| 32 | a lost finish acknowledgement reconciles authoritative state without resampling Git | WIRE | recovery from a lost finish acknowledgement; the surviving half (no Git resample) stays with the tool |
| 74 | cancellation after an accepted finish is the explicit terminal decision and blocks a later success settle | INVARIANT | cancel beats an accepted finish, direct store |
| 84 | an ambiguous settlement is not local terminal and a restart replays it | WIRE | an ambiguous (409) settlement is not terminal; ambiguity is the wire |
| 119 | a restart reconciles an accepted finish whose local marker was lost | INVARIANT | startup reconciles an accepted finish from the ledger |
| 150 | a late Inbox acknowledgement cannot clear a newer response | INVARIANT | late Inbox acknowledgement cannot clear a newer response |
| 163 | a configured Task bundle cannot be selected as an ungoverned work-session child | INVARIANT | a bundle is not selectable as an ungoverned work-session child |
| 170 | legacy text keeps its old revision and legacy executions finish without a workspace check | INVARIANT | legacy text keeps its revision; legacy executions finish without a workspace check |
| 338 | a dispatch retry during a delayed block report is answered blocked, never running, and the Task still recovers | WIRE | dispatch gate answer during a delayed block report |
| 383 | a continuation admitted before the old watcher tears down owns its own watcher and is never settled by the stale one | WIRE | watcher ownership across a continuation |
| 413 | a restart re-reports a durable block intent whose acknowledgement was lost and never strands the execution | WIRE | a durable block intent re-reported after restart |
| 449 | an unacknowledged block intent recovers while the worker stays alive, without a restart | WIRE | unacknowledged block intent while the worker stays alive |
| 503 | a cancelled Task stops the recovery driver instead of publishing a dead intent | WIRE | the recovery driver stops on a cancelled row |
| 529 | a lost start ACK during the corrective handoff never installs a second watcher for one submission | WIRE | lost start ACK never installs a second watcher |
| 579 | a stale watcher whose relay read resolves after a newer continuation never settles the Task | WIRE | a stale watcher whose relay read resolves late |
| 607 | a dispatch retry stalled in the workspace check never reattaches to a submission a block already ended | WIRE | dispatch retry stalled in the workspace check |
| 663 | a settlement already on the wire when a newer recovery admission becomes current is refused by the ledger | INVARIANT | the ledger refuses a settlement a newer admission superseded |
| 725 | the admission fence settles an acknowledged finish, tells a withdrawal from an observation, and keeps legacy rows | INVARIANT | the admission fence: finish, withdrawal vs observation, legacy rows |
| 778 | a dispatch retry that only observes an unavailable workspace never retires the live run that later finishes | INVARIANT | an observation never retires a live run |
| 840 | a retirement still fences the run it ends, while an observation leaves the same run able to settle | INVARIANT | retirement fences the run it ends; observation leaves it able to settle |
| 876 | a versioned finish that lands before the dispatch acknowledgement still refuses a later runless result | INTERNAL | the versioned admission contract, which D2 deletes |
| 914 | a refused versioned settlement is never retried without its admission | WIRE | a refused settlement retried by the relay |

### `test/task-git.test.mjs` — 12 cases (0 WIRE / 10 INVARIANT / 2 INTERNAL)

| line | case | bucket | why |
| --- | --- | --- | --- |
| 33 | repository Tasks get independent worktrees, isolated handoffs, restart reuse, and safe cleanup | INVARIANT | worktrees, handoffs, restart reuse, cleanup |
| 112 | cleanup preserves a worktree that moved to another named branch at the initial head | INVARIANT | cleanup keeps a worktree that moved branch |
| 151 | a tag named like the Task branch does not break identity or a safe cleanup | INVARIANT | a tag named like the Task branch |
| 182 | a replaced or missing worktree is reported and never accepted as the recorded workspace | INVARIANT | a missing or replaced worktree is never accepted |
| 205 | two Tasks in one repository get independent Git common dirs, stashes, checkouts, and config | INVARIANT | two Tasks, independent Git state |
| 253 | ignored and nested ignored additions are detected, blocked at finish, and preserved at cleanup | INVARIANT | ignored additions blocked at finish and preserved |
| 287 | a review opens its exact pinned commit and base even after the upstream base ref is renamed or deleted | INVARIANT | a review opens its pinned commit and base |
| 361 | a legacy shared-mirror record is upgraded only when its mirror registration is proven | INTERNAL | upgrade of one legacy mirror record |
| 391 | a Task store is seeded with objects and proven refs only, with no inherited Task branch and no pushable seed | INTERNAL | the seeded store layout (objects and proven refs only) |
| 426 | a review opens the exact handed-off commit from the source Task store after the remote branch rewinds | INVARIANT | a review opens the handed-off commit after a rewind |
| 461 | a review record written without source provenance is completed from its validated dispatch evidence | INVARIANT | a review record completed from validated dispatch evidence |
| 519 | a Task store inherits a SHA-256 source and validates exact 40- or 64-character object ids | INVARIANT | SHA-256 sources and exact object ids |

### `test/task-provider.test.mjs` — 2 cases (0 WIRE / 2 INVARIANT / 0 INTERNAL)

| line | case | bucket | why |
| --- | --- | --- | --- |
| 16 | the selected profile reaches the model request and explicitly listed deferred tools are callable | INVARIANT | the selected profile reaches the model request |
| 94 | a saved snapshot keeps its pinned provider, model, reasoning, tools, and text after the manifest profile changes | INVARIANT | a saved snapshot keeps its pin after the manifest changes |

### `test/inbox-drain.test.mjs` — 6 cases (0 WIRE / 6 INVARIANT / 0 INTERNAL)

| line | case | bucket | why |
| --- | --- | --- | --- |
| 51 | a retry that itself throws cannot reject the drain or lose the intent | INVARIANT | a throwing retry cannot reject the drain |
| 87 | a failed admission is recorded once, and the intent stays pending with a retry deadline | INVARIANT | a failed admission is recorded once, intent stays pending |
| 106 | a store that fails after the turn was accepted leaves the intent pending too | INVARIANT | a store failing after acceptance leaves the intent pending |
| 123 | a database that is closed under the drainer is a failed tick, not a dead process | INVARIANT | a closed database is a failed tick, not a dead process |
| 136 | a discharged intent is admitted once and stops being drained | INVARIANT | a discharged intent is admitted once |
| 159 | an obligation that commits during a pass is drained by the same drain, not a later one | INVARIANT | an obligation committed during a pass is drained by it |

### `test/inbox-questions.test.mjs` — 4 cases (0 WIRE / 4 INVARIANT / 0 INTERNAL)

| line | case | bucket | why |
| --- | --- | --- | --- |
| 102 | the worker owns the question, isolates it by owner, and answers it exactly once | INVARIANT | the worker owns the question and answers it once |
| 187 | an answered question is never stranded: the receipt commits, admission is refused, one restart admits one continuation | INVARIANT | an answered question is never stranded |
| 247 | the relay proxies the owner Inbox and keeps no question of its own | INVARIANT | the relay keeps no question of its own (the proxy shape §9 keeps) |
| 366 | with the drain tick off, ordinary traffic admits what an answer owes | INVARIANT | without the drain tick, ordinary traffic admits what an answer owes |

### `test/inbox-store.test.mjs` — 6 cases (0 WIRE / 6 INVARIANT / 0 INTERNAL)

| line | case | bucket | why |
| --- | --- | --- | --- |
| 32 | a question is scoped by its owner, and its ID is the key the relay used to mint | INVARIANT | questions are scoped by owner |
| 60 | the receipt and the continuation intent commit together, and a replay returns the recorded receipt | INVARIANT | receipt and continuation intent commit together |
| 90 | a refusal before the commit leaves neither a receipt nor an intent | INVARIANT | a refused commit leaves neither receipt nor intent |
| 105 | a decline closes the item and owes no continuation, and the cap is per owner | INVARIANT | a decline owes no continuation; the cap is per owner |
| 133 | prompts, answers and keys are bounded before anything is stored | INVARIANT | prompts, answers and keys are bounded |
| 150 | a failed admission keeps the intent with a bounded local backoff instead of losing the answer | INVARIANT | a failed admission keeps a bounded local backoff |

### `test/worker-inbox.test.mjs` — 5 cases (5 WIRE / 0 INVARIANT / 0 INTERNAL)

| line | case | bucket | why |
| --- | --- | --- | --- |
| 113 | only a trusted parent turn is offered the Inbox question tool and can send a question | WIRE | the tool is offered only to a trusted parent turn |
| 148 | a restart after the relay receives a question replays the exact operation identity | WIRE | a restart replays the operation identity against the relay |
| 172 | invalid prompts stay local and invalid or oversized relay receipts stay out of tool errors | WIRE | relay receipts stay out of tool errors |
| 212 | a stalled Inbox receipt reaches the deadline and remains an unknown outcome | WIRE | a stalled receipt is an unknown outcome |
| 226 | the question tool is not offered when no relay is configured | WIRE | no relay configured, no tool |

### `test/web-tasks.test.mjs` — 1 cases (0 WIRE / 1 INVARIANT / 0 INTERNAL)

| line | case | bucket | why |
| --- | --- | --- | --- |
| 110 | the Tasks view groups active work, filters and pages history, answers the newest Task item, and shows durable notices | INVARIANT | the browser Tasks view: grouping, paging, answering, notices; the route survives as a proxy |

### `test/task-blueprint-flow.test.mjs` — 3 cases (0 WIRE / 3 INVARIANT / 0 INTERNAL)

| line | case | bucket | why |
| --- | --- | --- | --- |
| 84 | Blueprint snapshots pin profiles and tools; model/reasoning reach the request; bare finals get one corrective turn | INVARIANT | pinned snapshots reach the request; a bare final gets one corrective turn |
| 300 | a workspace lost after the Inbox answer reached the child resumes the same execution, never an empty resume | INVARIANT | a workspace lost after the answer resumes the same execution |
| 433 | a workspace lost during a live initial submission is observed by the start retry, then the same run answers Inbox once and finishes | INVARIANT | a workspace lost during a live submission is observed, then the same run answers once |


## The eight invariants of §7

For each: the only proof that exists today, and the pod-side proof that must exist before the wire path is deleted. The
pod-side column names the test that proves it *now* where S2a already landed one, and otherwise states the debt.

**1. Notice once-only delivery.** Only proof: `test/task-flow.test.mjs:71`, the instructions probe at L257–261 — the turn
after the notice sees it, the turn after that does not. A narrower second proof already sits on the worker's own
admission stamp: `test/turn-notices.test.mjs:70` (a replayed turn stamps nothing; the carrying turn stamps once, and
`delivered_at`/`turn_id` are read straight out of the ledger). **Pod-side:** selection and stamping in the admission
transaction (§6), proven by admitting two consecutive turns locally and reading `task_events` between them. Debt: S2b.

**2. Notices bound to the submission, not the conversation.** Only proof: **none.** Both probes above are turn-scoped,
and the wire cannot even name a submission (§11 D1a), so nothing today distinguishes "this turn carried it" from "this
submission carried it". **Pod-side:** the stamp is keyed by submission, and the test asserts that a second admission of the
*same* conversation selects nothing while a different submission's admission cannot consume another's notice. This is the
one invariant of the eight with no evidence at all, and it is a design answer owed before S2b rather than a test to be
written after it.

**3. Delivery never fabricated and never lost.** Only proof: the pair `test/task-flow.test.mjs:819` (L892: a settle that
carries no receipt fabricates no `deliveredAt`) and `test/task-flow.test.mjs:896` (L966: the worker's receipt records the
delivery even when the resume acknowledgement was lost). **Pod-side:** `delivered_at` written only by the settle that
carries the item's receipt, asserted twice locally — absent, then implied by the receipt. Debt: S2b.

**4. A cancelled task refuses a late claim (admission side).** Only proof: `test/task-flow.test.mjs:71`, L304 — the late
dispatch is answered 409 with `reason: task_cancelled`. **Pod-side:** the tombstone check inside the pod's admit path,
proven by admitting after cancel locally and getting the same refusal. Debt: S2b.

**5. A cancelled row is never claimed again (claim side).** Only proof: `test/task-flow.test.mjs:1114` (L1170: the
pending dispatch is not retried after cancellation). **Pod-side:** already partly proven —
`test/task-crash-recovery.test.mjs:231` (T6) shows a restart neither claims nor re-drives the row, and
`test/task-ledger-columns.test.mjs` pins the tombstone. The claim-side half still needs its own local assertion together
with invariant 4, because a claim is the operation that must refuse.

**6. Progress history read back.** Only proof: `test/task-flow.test.mjs:71` (L270), whose only read path is `taskView`.
**Pod-side:** `progress()` plus the detail view locally; `test/task-flow.test.mjs:349` already covers the write half.
Debt: the read half, in the pod's own view. Cheap and outstanding.

**7. Settling from the finish receipt instead of failing when a retry is exhausted.** Only proof: **`test/task-flow.test.mjs:349`**
(L462–470), which is a *direct-store* test, not a wire one — §7's "proven only through retry exhaustion over HTTP" is
stale. The wire twin is `test/task-flow.test.mjs:1409`. **Pod-side:** done —
`test/task-crash-recovery.test.mjs:196` (T5) accepts a finish, dies, and settles `done` from the receipt both through the
retried obligation and through the owed settle, never `failed`.

**8. A lost execution fails with a stated reason and is never replaced by a fresh one.** Only proof:
`test/task-flow.test.mjs:530` — a 404 from the wire, and `calls.dispatch.length === 1`. **Pod-side:** S2b's
abort-answer (§4 T4): `aborted` is the *only* answer that may re-submit, `already_placed` must reattach and never
re-admit. Not provable today: no local code path asks Pi yet, and T4 proves only the fail-closed fence. Debt: S2b, and it
is the reason T4's reclaim half is a design item rather than a test item.

## What this classification does not claim

- It does not weaken an existing assertion: no test in the inventory was edited by S2a.
- The 81 cases are counted, not the 374 cases in the suite. Everything outside the ten files above is out of scope for
  §7 and is neither protected nor condemned by it.
- A bucket is a plan for a deletion, not a verdict on the guarantee. Three INVARIANT cases (`task-flow:1244`,
  `task-boundaries:663`, `:778`/`:840`) are proven through the fake relay today and will need a local twin before their
  wire path can go; the table says so per case.
