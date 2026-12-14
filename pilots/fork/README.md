# Fork branch pilot — #102 first, second, third and fourth acceptance

[Back to the documentation index](../../docs/README.md) · [Pilot runs from the repository root](#run-it)

This is an isolated prototype of the first two acceptance criteria of
[#102](https://github.com/lanquarden/manolo/issues/102), plus the measurable half of the third and the trace half of the
fourth: two Pi Durable fork branches and a new main-line turn proceed concurrently, and cancelling one branch leaves the
others untouched; a routine plan edge advances with no model call, and a rejected review routes exactly one scoped
exception; the handoff from a branch request to a durable, usable receipt is timed apart from the branch's work; a branch
is admitted through the real [#99](https://github.com/lanquarden/manolo/issues/99) capacity policy, reserving one of the
worker's slots before the submit and returning it only on Pi's confirmed terminal evidence; and the trace a finished
branch publishes is opened from the Conversation through the real transcript reader with the process's redactor,
resolved from the durable association and Pi's own fork record rather than from the pointer. It is **not** the running
system. Nothing here is wired into a worker, relay, workspace route, deployment chart or the root package, and production
still has no branch execution to charge.

The pilot reuses existing mechanisms instead of proposing a new execution table:

| Existing mechanism | Use here |
| --- | --- |
| The pod's `manolo.task-execution` document family | One branch record carries originating turn, placed entry, fork conversation, execution identity and publication state |
| Pi's `ConversationTranscript` reader and the real `src/tool-transcript.mjs` `conversationTranscript()` | Read the originating Conversation and each branch transcript as a renderer sees them; the trace result is that projection, not the raw entry text |
| A `manolo.branch-trace-access` document per branch | The host's own answer to "who may open this trace", committed with the publication and re-read on every open, so the pointer itself grants nothing |
| Pi Durable `Tx.forkConversation()` | A real history fork at one concrete visible entry, not a copy of a latest turn |
| Pi Durable conversation admission (`whenBusy: 'reject'`) | The branch's placed entry, its stable request ID and its only refusal: a busy branch refuses a second input |
| The real `src/plan-declaration.mjs` `evaluateOutcomeConditions()` | Gates a review outcome deterministically, with no worker, scheduler or model call |
| A `manolo.plan-exception-delivery` document per (board, plan instance, step, originating place, outcome revision) | Durable dedupe record for exactly one routed exception |
| The real `src/task-store.mjs` `openTaskStore` with `maxRunningTasks` | The #99 capacity policy the branch now reserves a slot from (before submit, bound to the exact submission), and the private-work claim, refusal, cancellation and confirmed-stop contract beside it |
| The real `src/execution-health.mjs` `detectTiming()` and `detectRepetitions()` | Evaluates retained Pi branch entries against `HUNG_TOOL_MS` (60 min), `SLOW_INFERENCE_MS` (10 min), and `WHOLE_TURN_BACKSTOP_MS` (2 hours), keeping legitimate 30-minute tools distinct from confirmed hangs |

## Run it

From the repository root, with the root dependencies installed:

```sh
node pilots/fork/pilot.mjs          # 154 checks, temporary SQLite under /tmp, removed on exit
node pilots/fork/pilot.mjs --json   # one JSON summary
node pilots/fork/pilot.mjs --keep   # leave the temporary SQLite directories for inspection
```

The run is opt-in. `npm run check` does not invoke it, and it adds no `test/*.test.mjs`, dependency, script or discovery
change to the root suite. The models are `@earendil-works/pi-ai` faux models; the forks, documents, submissions,
transcripts, SQLite reopen and the Task ledger (`openTaskStore`) are real.

## What the run proves

| Area | Check | Observed |
| --- | --- | --- |
| origin | An input admitted behind a busy Conversation is `queued` | `queued` |
| origin | Branching from that queued input fails closed: no execution document, no conversation, no fork | `queued`, 1 conversation before and after |
| origin | A distinctive parent turn settles after the origin and before any fork; the branch still forks at the submitted origin entry | origin entry 14, later turn after it |
| association | The record names the originating turn, placed entry, fork conversation and execution ID | all four agree |
| association | The association survives closing and reopening the SQLite Session | same turn, entry, fork and execution |
| authority | The fork starts with the parent's stored agent, then the branch explicitly sets its own model, instructions, tools and extensions | `tools: []`, parent extension removed, branch model and instructions |
| authority | The parent request keeps its parent tool and prompt | tool and prompt present |
| authority | The branch request has no parent tool, no parent instructions and the branch model | `tools: []`, branch marker only, `pilot-branch` |
| concurrency | Two branches are placed and running, then a new main-line turn completes while both remain running | main `done`; both branches `placed` |
| isolation | Cancelling one branch ends only that branch | `unanswered/aborted`; other branch still `placed` |
| isolation | The other branch and the main turn complete afterwards | branch A `done`, main `done` |
| transcript | The branch inherited exactly the parent prefix through the placed entry, not the later answer or turn | inherited IDs `[8,11,13,14]`, no `MAIN:LATER` text |
| transcript | The parent still retains the later turn and its answer | both present in the parent transcript |
| transcript | Branch A keeps A's work and not B's; B produced no answer; the main transcript has no branch content | as stated |
| routing | Branch creation made no extra classification or supervisory model call | 5 model calls before, 5 after |
| plan | A completed branch settles a structured review verdict in its answer entry | `done`/`go`, `done`/`no_go` |
| plan | The verdict is read from the exact persisted settled answer entry, not the prompt or a latest turn | `go` and `no_go` agree with the answer entries |
| plan | A routine successful review releases the edge through the real `evaluateOutcomeConditions()` | `ok`/`released`, `exception: null` |
| plan | A routine gate adds no model call and writes no exception | 2 calls before, 2 after; 0 exception entries |
| plan | Replacing the settled answer with `go` falsifies the rejection check | `rejectionHolds(routine) === false` |
| plan | An unrecognized structured verdict becomes `unstated` and blocks the edge | `unstated`, `verdict_rejected`-class failure |
| plan | A `no_go` answer from the persisted settled entry blocks the edge | `no_go`, `verdict_rejected`, one descriptor |
| exception | A rejected review routes exactly one exception to the originating Conversation | 1 entry, anchored to the placed entry |
| exception | Duplicate delivery of the same work and revision commits one entry | same entry ID, second call deduplicated |
| exception | An exception is a host entry with no model message and no private review text | no model, no review block or marker |
| exception | A conflicting descriptor for the same work and revision is rejected | `Conflicting exception descriptor`, count unchanged |
| collision | Two plan instances at the same conversation, turn and revision do not collide | equal descriptor ID, different dedupe key and entry |
| collision | The same plan instance on another board is distinct work | a third distinct entry |
| boundary | The exception cannot override the gate, release the edge or grant authority | re-evaluated `ok: false`; merge/deploy false |
| boundary | Automatic replanning is bounded at zero and the exception is report-only | `automaticReplans: 0`, budget `0` |
| boundary | Routing the exception starts no branch, plan or model call | call and conversation counts unchanged |
| restart | A replayed delivery after a process restart returns the committed entry | deduplicated, same entry ID, 0 calls |
| restart | A restarted replay with a conflicting descriptor is rejected | `Conflicting exception descriptor`, count unchanged |
| exception | A new outcome revision for the same work is a second distinct exception | 4 entries across 3 works, each revision once |
| restart | A completed branch and its association survive a process restart | answer and record readable |
| publication | Two duplicate completion publications commit one host-recorded trace entry | same entry ID, second call deduplicated |
| publication | The trace entry links the originating turn to the branch transcript, and the link opens that transcript | entry data and read both agree |
| publication | A replayed publication after another restart returns the first trace entry and makes no model call | deduplicated, 0 calls |
| race | Cancellation while publication is waiting to commit wins: no trace and no publication | refused, 0 trace entries |
| race | Publication committed before cancellation survives; a later replay does not add a second trace | retained, 1 trace entry |
| handoff | The caller holds a usable receipt while the branch work is still blocked | `placed` submission with a placed entry; the work is still `placed` |
| handoff | The receipt names the request, the branch submission, the execution, the fork and the originating placed entry | all agree |
| handoff | Acknowledging the handoff added no classification call: the only new call on the path is the work itself | none at the receipt, one work call in total |
| handoff | A second fresh read, bracketed once the work call is entered and gated, returns the identical receipt and adds no model call | identical, 0 calls |
| handoff | The ordering is causal, not a comparison of durations: the receipt is read while the submission is `placed` and the work is gated, and settlement exists only after release | receipt 2 ms at `placed`/gated, work 12 ms to `done` |
| handoff | The branch work is one model call and the handoff path added none | 1 work call |
| handoff | The receipt re-reads identically after a restart, with no model call | same submission, entry and execution; 0 calls |
| trace | The origin holds one host-recorded pointer with no model message, and publishing left no branch text in it | one pointer, `model` absent, no secret or `branch body` in any origin entry |
| trace | The pointer carries no branch body, no secret and no reader identity | no `reader` or `access` field |
| trace | The authorized origin resolves that pointer to the exact branch, turn, placed entry, fork and execution | origin entry 8, fork conversation 18, `turn-trace`, revision 1, Pi's own `parent` edge `{2, 8}` |
| trace | The delivered result is the real `conversationTranscript()` projection, byte-identical to a direct read of the same page | 3 rows |
| trace | The branch result is rendered as transcript rows, not the raw entry text or a history dump | `role`/`text`/`entryId` rows, assistant row present |
| trace | The rendered result is redacted while the stored entry still holds the secret | `[redacted]` in the row, the secret still in the branch answer entry |
| trace | Opening the trace invents no Conversation and makes no model call | 4 conversations, 5 calls, both unchanged |
| storage | The reader bounds one row instead of publishing a whole branch answer | 16,001 characters, ending in the ellipsis |
| storage | A long branch renders only the page a renderer reads, says it was truncated, and loses the older work | 50 of the newest 134 entries, `truncated: true`, the old answer row gone |
| leak | A different Conversation cannot open the pointer, and learns no branch identity or summary | `no_trace_entry`, no fork ID, no summary |
| leak | A copied pointer opens nothing, whether appended to another Conversation or beside the real one | `association_mismatch` / `publication_mismatch` |
| leak | A forged pointer opens nothing: execution, fork and association are each re-read | `association_mismatch` / `association_mismatch` / `no_association` |
| leak | A pointer to a completed branch whose outcome was never committed opens nothing | `uncommitted_outcome` |
| leak | Another reader at the same authorized origin and the same pointer is refused | `access_denied`, no rows, no fork ID |
| leak | Identifiers supplied by a caller are ignored: only the durable association and the grant decide | a forged `branchId`/`executionId`/`forkConversationId` changes nothing |
| leak | The inherited prefix renders exactly the origin entries through the placed entry, and nothing after it | inherited IDs `[8]`, no `MAIN:PRIVATE-AFTER` |
| leak | A revocation committed while the read is in flight discards the render | grant revision 1 -> 2, `access_changed`, no rows |
| leak | After revocation the granted reader is refused on every later open, and the branch and pointer still exist | `access_denied`; record still `published`, pointer still committed |
| restart | The pointer re-resolves to the same turn, entry, fork, execution and rendered result after a restart | identical identity and identical rows |
| restart | Re-opening the trace after a restart makes no model call | 0 calls |
| restart | The revocation is durable: the revoked pointer stays closed after the restart | `access_denied` |
| capacity | The real #99 ledger claims its one slot and refuses the next claim | claimed, then `undefined` |
| capacity | The waiting private Task names the capacity that holds it back | `capacity`, used 1, limit 1 |
| capacity | Cancelling the running Task keeps its slot while the stop is unconfirmed | `abortPending`, reserved 1, the other Task still waits |
| capacity | A cancelled-but-unconfirmed slot admits no claim | no claim, reserved 1 |
| capacity | The confirmed stop returns the slot, and only then does the waiting Task claim it | reserved 0 -> 1, the waiting Task |
| capacity | The branch reserves the worker slot before submit and binds the exact submission after admission | reserved `pending` -> `bound`, total 1 |
| capacity | A full worker refuses a second branch before submit, with no Task created for either | `capacity`, used 1/1, no row |
| capacity | The branch holds the slot against the private Task, and the Task names the branch-held capacity | claim refused, `capacity` used 1, limit 1 |
| capacity | A duplicate bound request returns its receipt and submits nothing | same submission, 0 added calls |
| capacity | An uncertain submission keeps its slot through every settlement that is not Pi-conferred evidence | `unknown`, `mismatch`, `not_terminal`, `unknown`, reserved 1 |
| capacity | The interactive main-line turn completes while the branch holds the worker slot | `done`, reserved 1 |
| capacity | The confirmed terminal submission returns the branch slot, and only then does the Task claim | `done`, released, the waiting Task |
| capacity | Cancelling a branch does not release its slot; Pi's confirmed stopped submission does | `cancelled` kept it, `unanswered` released it |
| capacity | A settled `not_admitted` replay is refused while the worker is full and launches no Pi submission | `settled`, no submission, 0 added calls |
| capacity | An unbound reservation survives a restart, keeps its slot, and is named for reconciliation | 1 pending, reserved 1 |
| capacity | A pending duplicate replays the row and is told not to submit | `submit: false`, `pending` |
| capacity | A definite non-admission for the exact request returns the restarted slot | released, the waiting Task |
| capacity | A bound reservation survives a restart, is enumerated, and an unknown answer keeps its slot | 1 bound, `not_terminal`, reserved 1 |
| capacity | Pi's exact terminal status releases the restarted bound reservation | `done`, released |
| capacity | The whole private-work capacity sequence makes no model call | 0 -> 0 |
| hang | Parent turn settles before forking concurrent quick branches | `done` |
| hang | Both quick branches hold #99 profile slots and refuse excess work before submit | reserved 2, `profile` refusal |
| hang | Branch probe requests never inherit parent tool or parent rules | `branch_probe` only, no `parent_secret` or parent rules |
| hang | Parent Conversation stays intact and serves turns while branches run | `done` |
| hang | A healthy sibling branch holds its own profile slot while both quick branches still run | reserved 3, sibling `bound`/`placed` |
| hang | Omitting `asOf` leaves pending wait `unknown` with zero findings | `unknown`, 0 findings |
| hang | At 30m both pending tools are `observed`, not hung, with zero findings | `observed`, 0 findings |
| hang | Legitimate 30m tool finishes with Pi-measured duration and zero hang findings | `done`, longest >= 1,800,000 ms, reserved 2 |
| hang | `detectTiming()` keeps 1 ms below `HUNG_TOOL_MS` unconfirmed and confirms `hung-tool` at exact threshold | `observed` -> `hung-tool`, sibling still `observed` |
| hang | Confirmed hang cancels only the hung branch while a healthy sibling is still live in the same worker | `abortSignal` hung only, sibling `placed`/`bound`, premature false |
| hang | The slot the hung branch returned is claimable while the sibling keeps its own reservation | waiting Task claimed, sibling `placed`, reserved 2 |
| hang | The hung branch leaks no #99 slot: only the still-live sibling holds one | reserved 1 |
| hang | Parent Conversation serves new turns after hung branch cancellation | `done` |
| hang | The concurrent healthy sibling completes with its own answer and returns its own slot | `done`, no cancellation record, reserved 0 |
| hang | Parent Conversation still serves turns after the hung branch is gone and the sibling finished | `done` |
| hang | `reportHungBranch()` refuses missing or empty reader without writing `BranchTraceAccess` | `TypeError`, no grant written |
| hang | Concurrent hang report emits one report entry and one trace entry with zero model calls | 1 report, 1 trace, 0 calls |
| hang | Report entry is host-only, actively redacted and report-only | `model` absent, `[redacted]` present, `reportOnly: true`, zero ladder block serialized |
| hang | Authorized trace link opens redacted hung branch transcript and refuses unauthorized or empty reader | opened true, `[redacted]` present, stranger/empty `access_denied` |
| hang | `detectRepetitions()` flags 3 identical failed calls distinctly with zero timing hang findings | `done`, 1 candidate, streak 3, 0 timing findings |
| hang | The hang path wrote no hold, Inbox, steer, plan or re-admission row to the real ledger | `task_ledger`/`task_inbox_items` hold nothing, 4 settled `branch_reservations`, 0 live |
| hang | Hang report replay after SQLite restart deduplicates to the first entry with zero model calls | deduplicated, 1 entry, 0 calls |
| hang | `detectTiming()` detects `slow-inference` at exact `SLOW_INFERENCE_MS` threshold | `slow-inference`, >= 600,000 ms |
| hang | In-flight open turn at 30m does not prematurely trigger whole-turn backstop | `open: true`, `backstop: false`, 0 findings |
| hang | In-flight open turn crossing `WHOLE_TURN_BACKSTOP_MS` confirms `whole-turn-backstop` hang | `whole-turn-backstop`, 7,200,000 ms |
| hang | Cancelling `whole-turn-backstop` hang aborts stream signal, settles `aborted`, and releases #99 slot | `signalAborted: true`, `unanswered/aborted`, reserved 0 |
| notice | Wrong-conversation, nonexistent, and pre-notice submissions cannot stamp notice delivered | refused `wrong_conversation`/`receipt_invalid`/`pre_notice_submission` |
| notice | Two monitor passes persist only the check itself, with no extra report, trace, turn, call, hold, Inbox or ledger row | 2 checks, `lastCheckedAt` advanced, every other field and row identical |
| notice | A persisted count with no receipt is reported by the monitor and left on disk, not zeroed | `counted_without_receipt`, persisted `2`/`1` |
| notice | The undelivered notice and every measured effect come back identical after a SQLite restart | 2 checks, `lastCheckedAt` intact, 0 calls |
| notice | A third pass after the restart adds nothing but the check, and no duplicate report or trace | 3 checks, 1 report, 1 trace |
| notice | Valid parent Conversation submission receipt proves delivery idempotently and rejects mismatch/wrong-conv/overwrite | `delivered: true`, receipt immutable, `already_delivered_by_other` refused |
| notice | The delivery receipt survives a restart and a later pass advances only the check counter | same receipt ID and `deliveredAt`, 5 checks, 0 calls |

The trace entry is a host-only `manolo.branch-trace` entry appended to the originating Conversation. It carries no model
message, so it is bookkeeping for the transcript reader and not new instructions, and it names the branch without
carrying any of its text: no body, no summary of the work, no reader. A routed exception is likewise a host-only
`manolo.plan-exception` entry with no model message. Private branch history stays in the branch conversation; this pilot
has no Board write path at all.

Opening a trace takes an already-authorized Conversation handle, the entry ID and the host's reader identity. It trusts
nothing else: the branch, execution, fork, originating turn and placed entry are all re-read from the durable association
and required to agree with Pi's own fork record, the pointer must be committed in that Conversation, and the publication
must name that exact entry. The result is the real `src/tool-transcript.mjs` projection of the branch page, not the raw
entry text, so it is redacted, clipped and bounded the way every other owner transcript is.

## Storage guarantees demonstrated

- `forkConversation()` commits the fork and the association record in the same Pi commit. A crash cannot leave a fork
  with no durable edge to its originating turn.
- The branch input is admitted with its stable request ID inside the same commit that records its submission ID, so a
  restart can find the branch's own submission.
- Publication is one operation key per branch and outcome revision. The commit that appends the trace also stores the
  key and entry ID, so a lost acknowledgement is repaired by replaying the same key rather than by appending again.
- Cancellation is a separate committed fact. If it commits before publication, publication refuses. If publication
  already committed, cancellation cannot remove the trace entry; a replay still returns the first trace link.
- One `manolo.plan-exception-delivery` document is keyed by the explicit work identity (board, plan instance, step),
  the originating place and the outcome revision. The commit that appends the exception also stores its entry ID, so a
  duplicate, replayed or restarted delivery returns the committed exception instead of writing another. A different
  plan instance or board at the same turn is different work and gets its own document. A replay whose descriptor ID
  differs from the stored one is refused as a conflict instead of silently returning the earlier entry.
- The exception entry carries the descriptor, the origin and a zero replan budget. It carries no authority and no
  review or branch text, so failing closed never means publishing private history.
- The handoff receipt is two durable reads of what the fork already committed: the branch record's association and the
  branch's own submission. A caller that loses the answer can re-read the same request ID and recover the same
  submission, placed entry and execution, after a restart, without a model call. No acknowledgement is invented: the
  pilot times the reads a caller can already make.
- The ledger's slot is released by the confirmed stop, not by the cancellation. `cancel` tombstones the row and leaves
  `slot_held=1` with `abort_pending=1`; only `dischargeAbort` clears the slot, and until then the next claim is refused
  and the waiting Task still states `capacity`.
- The publication commit appends the trace entry, stores the publication key and entry ID, and writes the host's access
grant in one transaction. A pointer therefore cannot exist without the grant that decides who may open it, and a replayed
publication returns the same pointer with the grant untouched.
- Revocation is one committed field on that grant. The open path reads it twice - in the transaction that resolves the
identity, and again after the render - so a revocation committed while the read was in flight discards the result rather
than returning rows the host had just withdrawn.

### Quick-branch confirmed-hang cancellation and undelivered-notice non-escalation (#96, isolated)

Implemented in [`hang-recovery.mjs`](hang-recovery.mjs) and wired into [`pilot.mjs`](pilot.mjs), still isolated from the
worker runtime:

- **Legitimate long tools stay distinct:** a 30-minute branch tool (`1,800,000 ms`, the worker's bash ceiling) reads as
  `observed` while running and completes with zero `detectTiming()` findings.
- **The hang is cancelled next to a live sibling, not in an empty worker:** a healthy branch is parked inside a real tool
  call on its own profile bucket before the hung branch crosses its threshold. Immediately after the hung branch's
  cancellation commits and Pi reports `unanswered`, that sibling's submission is still `placed`, its
  `branch_reservations` row is still `bound` with `settled_at` null, its branch record carries no cancellation, its tool
  call was never aborted, and it is the only holder of a slot the worker still has. Only after the cancellation does the
  scenario release it, and it finishes `done` with its own answer, untouched by the sibling that died beside it. The
  worker slot the hung branch returned is claimed by a waiting Task while the sibling keeps its own, so "the slot came
  back" and "the other branch kept running" are both measured, in that order, against the real `#99` tables.
- **Confirmed hangs skip any escalation ladder:** when `detectTiming()` reports `hung-tool` (`HUNG_TOOL_MS`),
  `slow-inference` (`SLOW_INFERENCE_MS`) or `whole-turn-backstop` (`WHOLE_TURN_BACKSTOP_MS`), only the hung branch is
  aborted via Pi's cancellation signal. Its reservation releases only on Pi's terminal `unanswered` status - never on
  the local cancellation - and the parent Conversation keeps serving turns before, during and after. One host-only
  redacted `manolo.branch-hang-report` plus an authorized `manolo.branch-trace` pointer are committed idempotently. The
  real ledger is then read back: no hold epoch, no hold code, no held slot, no Inbox row or receipt, no steer, no plan
  row, no conversation receipt, no notice claim, and no live reservation - four settled `branch_reservations` rows are
  the whole record of the branch work.
- **Undelivered notices stay uncounted, and that is measured, not asserted:** while `manolo.branch-notice` has no valid
  parent Conversation submission receipt, every monitor pass writes exactly one thing - that the pass happened - and
  `monitorChecks`/`lastCheckedAt` advancing is the only difference between two full reads of the durable state. The
  comparison covers the notice's identity and receipt fields, every entry of the parent and branch Conversations, the
  branch's own submission status, the model call total and every row of the real ledger, across advancing time, repeated
  passes and a SQLite restart. A pass that finds `ignoredCount` or `escalationCount` set without a receipt reports
  `counted_without_receipt` and leaves the number on disk: erasing it would erase the only evidence that something
  counted an undelivered notice. The pilot drives that path with a deliberately corrupted notice, so the absence of a
  count is a finding rather than a value the monitor wrote for itself. Only a verified post-notice parent Conversation
  submission receipt stamps delivery, the receipt is idempotent and cannot be overwritten, and it survives a restart.

**Scope, stated plainly.** Nothing in this bullet list exists in the running system. There is no production hang monitor,
no production escalation ladder, no production hold or Inbox offer for a hung branch, and no production branch dispatch -
so these checks are evidence about this prototype's own behaviour and about the real `#99` ledger tables it drives, not
evidence that a shipped ladder was observed refraining from something. The `escalation` block the report entry carries is
the pilot serializing its own refusal, and the zero rows in `openTaskStore` are what this path wrote, measured in SQLite.
The point of the slice is that the shape it would need - cancel one, keep the others, report once, count nothing that has
no receipt - has been exercised against real forks, real submissions, real reservations and real restarts, so that
whoever ships it has a test to fail against.

## Storage limits this slice demonstrates

These are limits the prototype *showed*, not limits it removed. The trace open is a read of a bounded page, not the
branch.

- **A trace open is one page, and it says so.** The render reads the newest 50 committed entries in descending order, the
same page the Task detail reads, with Pi's own `next` cursor as `truncated`. A branch of 134 entries renders 50 rows and
reports `truncated: true`; the branch's own earlier answer is then not reachable through the open at all. The trace open
offers no cursor, no "load earlier" and no continuation, so a long branch is permanently partly unreadable from the
Conversation.
- **The projection bounds the page a second time.** `conversationTranscript()` keeps at most 100 rows and about 768 KB of
JSON, clips one row to 16,000 characters, tool arguments to 2,000, tool output and diffs to 6,000, and projections to 100
tool calls. Only the per-row clip is measured here: a 20,000-character answer arrives as 16,001 characters ending in an
ellipsis. The row and byte caps are the projection's constants, read from the source, not exercised by this run.
- **Nothing bounds what a branch contains.** Entries are immutable and unbounded, and this prototype has no retention,
eviction or per-branch size policy, so the part of a branch beyond the page above is kept but unreadable.
- **A render is not a snapshot.** Every open re-reads and re-renders, so nothing stores what an owner was shown, and the
same pointer can render differently later as the branch grows - which is exactly what the truncation check demonstrates.
- **There is no `Conversation -> traces` index.** The pilot scans the originating Conversation's own page for the entry
kind; the durable one-directional lookup is the branch record's `publication.traceEntryId`, which is exact but is only
reachable from the branch record, not from a Conversation.
- **The pointer is bounded only by what the host writes into it.** The pilot stores a fixed summary string and no body;
nothing checks its length beyond the entry itself.

## Gaps this slice does not close

These are deliberate. The pilot is evidence for the measured halves of the four acceptance criteria it names, and a
proposal for nothing.

- **The trace access grant is a pilot invention.** `manolo.branch-trace-access`, the reader identity and the revocation
  are here only to show what an open has to check and re-check; nothing in production records them, and no route or tool
  consults them. Where a real grant lives, who may revoke it and what an owner sees after revocation are open decisions
  for the shipped surface.
- **A quick branch is not a Task.** No Task, plan (#95), Inbox decision (#92), Steer, Board projection or shared
  schedule is filed. Cancelling an already-filed obligation is therefore not implemented and remains a separate
  contract from aborting a fork.
- **No Manolo authority object exists here.** "No tool or permission inheritance" is proved for the Pi agent
  configuration and the actual request: parent tools and instructions are absent from the branch request. A production
  branch still needs a deliberate Blueprint, memory scope and workspace binding. The record stores proposed values
  (`blueprint`, `memoryScope`, empty permissions), but no Blueprint store or memory lookup is exercised.
- **Branch creation is idempotent within one process only.** The deterministic branch key and document lookup prevent a
  second branch in the same Session, but two processes creating the same branch concurrently are not fenced by Pi. The
  prototype proves duplicate *publication*, not duplicate fork creation.
- **Exception dedupe is fenced within one Session.** Concurrent duplicate delivery in one process and a replay after
  restart collapse to one entry, but two processes racing the same delivery document are not fenced by Pi here.
- **Acceptance 2 is measured, not shipped.** The faux branch emits a fenced `manolo.review` verdict, which the pilot
  reads from the exact persisted settled answer entry and validates against the allowlist; there is no review tool,
  plan runner, Board filing or scheduler here. "Qualified work" (board, plan instance, step, originating place) and the
  zero replan budget are pilot definitions, not a production schema.
- **Acceptance 3's first half is measured, not shipped.** The handoff receipt is the two durable reads a caller can
  already make (the execution document and the submission); there is no production handoff route, acknowledgement
  message or freshness event, and the ~2 ms figure is a local SQLite commit, not a relay, transport or workspace round
  trip.
- **The reservation ships in the store; no worker calls it yet.** `src/task-store.mjs` now owns branch reservations
  beside `task_ledger` (unit-tested in `test/branch-reservations.test.mjs`): one durable row per branch execution and
  exact Pi request identity, counted in the same total and per-profile reads as a Task's slot, bound to the admitted
  submission, and released only by Pi's confirmed terminal evidence or a definite non-admission. This pilot is its only
  caller. Production has no branch execution, no fork route and no worker dispatch that reserves one, so a production
  branch is not charged because it does not exist - not because the store cannot. Interactive capacity is still merely
  ungoverned rather than reserved, and nothing here turns a branch into a Task or adds a second scheduler.
- **Interactive capacity is not reserved either.** The main-line turn completing beside a full ledger shows that the
  ledger's bound does not govern interactive work, not that a reservation exists for it.
- **Acceptance 4 is the trace open, not workspace navigation.** The pointer resolves from an already-authorized
  Conversation, through the real transcript reader, and delivers a redacted, bounded render. Opening it *in the web
  workspace* - a Tasks or Chat view, a Board link, a route, a freshness event, or a URL that carries the entry ID - is
  [#104](https://github.com/lanquarden/manolo/issues/104) and is not implemented here. The open takes a Conversation
  handle the host already authorized; there is no route, no public path and nothing that would read a reader identity
  or a branch ID out of a link, so this is evidence about resolution and refusal, not about an authenticated surface.
- **Timings are process-local.** They are wall-clock observations of faux-model work, not provider or workspace latency,
  and a restart is a close/reopen of SQLite, not a pod restart under a scheduler.
- **The document key is borrowed.** Production `manolo.task-execution` records are keyed by Task ID. This pilot keys a
  prototype branch record in the same family by branch ID. That is evidence that the family can carry the association,
  not a shipped schema decision.

## Files

| File | Role |
| --- | --- |
| [`pilot.mjs`](pilot.mjs) | The runnable pilot: real forks, two concurrent branches, isolated cancellation, restart, publication, race checks, the routine/rejected outcome gates, the timed handoff receipt, the fork beside the real #99 ledger, and the #96 hang/notice scenarios |
| [`hang-recovery.mjs`](hang-recovery.mjs) | Isolated #96 Slice 8 helper and scenarios: quick-branch confirmed-hang detection via `src/execution-health.mjs`, cancellation of the hung branch beside a live healthy sibling, `#99` reservation release and the slot's reuse, idempotent hang report + authorized trace link, real-ledger row reads, and undelivered-notice monitoring that measures its own effects instead of zeroing counters |
| [`README.md`](README.md) | This page |
