# Fork branch pilot — #102 first acceptance

[Back to the documentation index](../../docs/README.md) · [Pilot runs from the repository root](#run-it)

This is an isolated prototype of the first acceptance criterion of
[#102](https://github.com/lanquarden/manolo/issues/102): two Pi Durable fork branches and a new main-line turn proceed
concurrently, and cancelling one branch leaves the others untouched. It is **not** the running system. Nothing here is
wired into a worker, relay, workspace route, deployment chart or the root package.

The pilot reuses two existing Pi Durable mechanisms instead of proposing a new execution table:

| Existing mechanism | Use here |
| --- | --- |
| The pod's `manolo.task-execution` document family | One branch record carries originating turn, placed entry, fork conversation, execution identity and publication state |
| Pi's `ConversationTranscript` reader | Reads the originating Conversation and each branch transcript as a renderer sees them |
| Pi Durable `Tx.forkConversation()` | A real history fork at one concrete visible entry, not a copy of a latest turn |

## Run it

From the repository root, with the root dependencies installed:

```sh
node pilots/fork/pilot.mjs          # 43 checks, temporary SQLite under /tmp, removed on exit
node pilots/fork/pilot.mjs --json   # one JSON summary
node pilots/fork/pilot.mjs --keep   # leave the temporary SQLite directories for inspection
```

The run is opt-in. `npm run check` does not invoke it, and it adds no `test/*.test.mjs`, dependency, script or discovery
change to the root suite. The models are `@earendil-works/pi-ai` faux models; the forks, documents, submissions,
transcripts and SQLite reopen are real `@earendil-works/pi-durable` behaviour.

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
| restart | A completed branch and its association survive a process restart | answer and record readable |
| publication | Two duplicate completion publications commit one host-recorded trace entry | same entry ID, second call deduplicated |
| publication | The trace entry links the originating turn to the branch transcript, and the link opens that transcript | entry data and read both agree |
| publication | A replayed publication after another restart returns the first trace entry and makes no model call | deduplicated, 0 calls |
| race | Cancellation while publication is waiting to commit wins: no trace and no publication | refused, 0 trace entries |
| race | Publication committed before cancellation survives; a later replay does not add a second trace | retained, 1 trace entry |

The trace entry is a host-only `manolo.branch-trace` entry appended to the originating Conversation. It carries no model
message, so it is bookkeeping for the transcript reader and not new instructions. Private branch history stays in the
branch conversation; this pilot has no Board write path at all.

## Storage guarantees demonstrated

- `forkConversation()` commits the fork and the association record in the same Pi commit. A crash cannot leave a fork
  with no durable edge to its originating turn.
- The branch input is admitted with its stable request ID inside the same commit that records its submission ID, so a
  restart can find the branch's own submission.
- Publication is one operation key per branch and outcome revision. The commit that appends the trace also stores the
  key and entry ID, so a lost acknowledgement is repaired by replaying the same key rather than by appending again.
- Cancellation is a separate committed fact. If it commits before publication, publication refuses. If publication
  already committed, cancellation cannot remove the trace entry; a replay still returns the first trace link.

## Gaps this slice does not close

These are deliberate. The pilot is evidence for the first acceptance criterion, not a proposal for the remaining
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
- **Acceptance 2 is not measured.** A routine successful plan causing no supervisory inference, and a rejected review
  causing exactly one scoped exception, need the #95 plan runner and a review outcome. This run only shows that branch
  creation itself adds no extra model call.
- **Acceptance 3 is not measured.** The run reports branch handoff time (fork and association commit) separately from
  branch work time (submission to settlement), but it does not prove handoff receipt latency, acknowledgement without a
  classification call, or obedience to #99. Those need the real delivery path.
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
| [`pilot.mjs`](pilot.mjs) | The whole runnable pilot: real forks, two concurrent branches, isolated cancellation, restart, publication and race checks |
| [`README.md`](README.md) | This page |
