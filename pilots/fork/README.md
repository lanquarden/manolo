# Fork branch pilot — #102 first, second and third acceptance

[Back to the documentation index](../../docs/README.md) · [Pilot runs from the repository root](#run-it)

This is an isolated prototype of the first two acceptance criteria of
[#102](https://github.com/lanquarden/manolo/issues/102), plus the measurable half of the third: two Pi Durable fork
branches and a new main-line turn proceed concurrently, and cancelling one branch leaves the others untouched; a routine
plan edge advances with no model call, and a rejected review routes exactly one scoped exception; the handoff from a
branch request to a durable, usable receipt is timed apart from the branch's work, and the run reports what the real
[#99](https://github.com/lanquarden/manolo/issues/99) capacity policy can and cannot say about a branch. It is **not**
the running system. Nothing here is wired into a worker, relay, workspace route, deployment chart or the root package.

The pilot reuses existing mechanisms instead of proposing a new execution table:

| Existing mechanism | Use here |
| --- | --- |
| The pod's `manolo.task-execution` document family | One branch record carries originating turn, placed entry, fork conversation, execution identity and publication state |
| Pi's `ConversationTranscript` reader | Reads the originating Conversation and each branch transcript as a renderer sees them |
| Pi Durable `Tx.forkConversation()` | A real history fork at one concrete visible entry, not a copy of a latest turn |
| Pi Durable conversation admission (`whenBusy: 'reject'`) | The branch's placed entry, its stable request ID and its only refusal: a busy branch refuses a second input |
| The real `src/plan-declaration.mjs` `evaluateOutcomeConditions()` | Gates a review outcome deterministically, with no worker, scheduler or model call |
| A `manolo.plan-exception-delivery` document per (board, plan instance, step, originating place, outcome revision) | Durable dedupe record for exactly one routed exception |
| The real `src/task-store.mjs` `openTaskStore` with `maxRunningTasks` | The #99 capacity policy a branch is *not* charged to, and the private-work claim, refusal, cancellation and confirmed-stop contract beside it |

## Run it

From the repository root, with the root dependencies installed:

```sh
node pilots/fork/pilot.mjs          # 87 checks, temporary SQLite under /tmp, removed on exit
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
| capacity | The real #99 ledger claims its one slot and refuses the next claim | claimed, then `undefined` |
| capacity | The waiting private Task names the capacity that holds it back | `capacity`, used 1, limit 1 |
| capacity | Cancelling the running Task keeps its slot while the stop is unconfirmed | `abortPending`, reserved 1, the other Task still waits |
| capacity | A cancelled-but-unconfirmed slot admits no claim | no claim, reserved 1 |
| capacity | The confirmed stop returns the slot, and only then does the waiting Task claim it | reserved 0 -> 1, the waiting Task |
| capacity | The interactive main-line turn and the branch both run while the private slot stays with private work | both `placed`, reserved 1 |
| capacity | The branch is charged no ledger slot: this capacity policy cannot admit branch work | reserved 1 while the branch runs |
| capacity | A busy branch refuses a second input instead of queueing another run | `ConversationBusy`, 0 model calls |
| capacity | The branch completes while the ledger still holds its slot for private work | `done`, reserved 1 |
| capacity | Aborting a fork returns no ledger slot because the fork never held one | `unanswered/aborted`, reserved unchanged |
| capacity | The whole private-work capacity sequence makes no model call | 0 -> 0 |

The trace entry is a host-only `manolo.branch-trace` entry appended to the originating Conversation. It carries no model
message, so it is bookkeeping for the transcript reader and not new instructions. A routed exception is likewise a
host-only `manolo.plan-exception` entry with no model message. Private branch history stays in the branch conversation;
this pilot has no Board write path at all.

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

## Gaps this slice does not close

These are deliberate. The pilot is evidence for the first two acceptance criteria, not a proposal for the remaining
criteria.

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
- **Branches do not obey #99, and cannot yet.** The real capacity policy counts ledger rows with `slot_held=1`. A branch
  has no Task row, so the run measures the opposite of obedience: the branch and the interactive main-line turn both run
  beside a saturated ledger and are charged nothing, and a fork never holds a slot to give back. Making a branch obey #99
  needs a worker-level admission policy that owns branch and Task admission together - that primitive does not exist
  here, and this slice does not manufacture a Task for a branch, add a parallel scheduler, or call the result shared
  capacity. The only refusal a branch has today is Pi's per-conversation `ConversationBusy`, which is not a capacity
  bound.
- **Interactive capacity is not reserved either.** The main-line turn completing beside a full ledger shows that the
  ledger's bound does not govern interactive work, not that a reservation exists for it.
- **Acceptance 4 is only the transcript link.** The trace entry can be read and resolved from the Conversation with
  `ConversationTranscript`. Opening it in the web workspace, on the Board or through a route/UI is not implemented and no
  private branch history is published.
- **Timings are process-local.** They are wall-clock observations of faux-model work, not provider or workspace latency,
  and a restart is a close/reopen of SQLite, not a pod restart under a scheduler.
- **The document key is borrowed.** Production `manolo.task-execution` records are keyed by Task ID. This pilot keys a
  prototype branch record in the same family by branch ID. That is evidence that the family can carry the association,
  not a shipped schema decision.

## Files

| File | Role |
| --- | --- |
| [`pilot.mjs`](pilot.mjs) | The whole runnable pilot: real forks, two concurrent branches, isolated cancellation, restart, publication, race checks, the routine/rejected outcome gates, the timed handoff receipt and the fork beside the real #99 ledger |
| [`README.md`](README.md) | This page |
