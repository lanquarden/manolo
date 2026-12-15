# Task tools

The tool contract for the [Task lifecycle](README.md), as implemented in this checkout. Tools marked **shipped** exist
and are covered by tests; tools marked **proposed** are design only. All tools call the same task service as the web UI;
chat and worker transcripts are not a second source of truth.

## Delegate: plan and observe work

Offered to the Conversation on a flagged web turn of an agent listed in `MANOLO_WORK_SESSION_AGENT`. An Orchestrator
Task - a Task Blueprint with `orchestrator: true` ([Blueprints](blueprints.md#orchestrator-task)) - may select only
`create_task`, `steer_task` and, when its Blueprint lists it and the parent-event transport is ready,
`wait_for_children`; those are the only tools in this section a Task can select. `list_tasks`, `get_task`,
`cancel_task`, `propose_plan`, and `subscription_usage` remain Conversation tools and are not offered inside a Task. Authority and owner come from the Conversation's placed
input; inside a Task they come from the Task's own record. No tool accepts an owner, scope, or delivery destination.

| Tool | Status | Contract |
| --- | --- | --- |
| `propose_plan` | **Shipped, opt-in** | Save one [private proposal](../plans.md#propose-from-a-conversation) for the granted web turn. Pass only `tasks`. Point the owner to **Review private plan** in Chat. Do not start the proposed work with `create_task`; the owner decides in Tasks. |
| `create_task` | **Shipped** | Queue one task with a title, task text, optional Blueprint and named model profile, optional `reviewOf` a finished Task's exact handed-off commit (from an Orchestrator Task, one of its own children), optional `rereview`, optional `requiresPullRequest`, and optional `notBefore` ISO time. The resolved Blueprint text, tools, profile, and repository are pinned as a content-addressed snapshot. Returns the Task ID and current status without waiting. A future time makes it Scheduled until due. A malformed argument is refused at Pi's repair boundary with `invalid_arguments` and every safe fault of that call at once, so the harness never echoes the call back ([the boundary](blueprints.md#pinning-and-revision) is in the Blueprint page). Called from a web turn the new Task is a root of that Conversation; called from an Orchestrator Task it is that Task's child, with the parent relation taken from the record rather than the call. At most two of one Task's children may be queued or running at once; the next create is refused with the cap and the two legal moves (wait with `wait_for_children`, or do the work yourself), never queued silently. A profile that is cooling down after a confirmed capacity failure is refused too, with the instant it clears and the profiles that are not cooling; those facts are the catalog's own, the requested profile is never swapped for another, and a `notBefore` already past the cooldown is accepted. One source Task and commit gets **one** review: a second `reviewOf` of the same pair is refused with `review_exists` (naming the Task that already has it, and its verdict), unless `rereview: true` asks for a deliberate re-review, which the ledger stamps with the review it supersedes. A pair whose reviews all failed or were cancelled is free to run again without the flag. |
| `wait_for_children` | **Shipped** | Orchestrator Task only, only when its Blueprint lists it, and the round's sole tool call. Ends the current Pi run and returns nothing to read; once Pi reports that run settled, the Task parks as `waiting` and releases its lease, or queues the same execution immediately when a child outcome is already owed. The outcome arrives in the next run of the same Task and session. Every refusal is the same typed contract as the other Task tools, returned as a retained producer diagnostic so the Task detail reads it back, and the moves it offers are only the ones that exist. The round's shape is named apart: only a genuinely shared round is `wait_round_shared` - with its measured call count and the same call again, alone, as the one move that can arm - while one recorded slot that names another call is `wait_round_foreign` and no recorded call is `wait_round_absent`, both without an action because an identical retry meets them unchanged. The ledger's admission fences are its decisions, carry its own sentence and offer no retry: `wait_task_not_found`, `wait_task_finished`, `wait_execution_not_running`, `wait_execution_stale`, `wait_admission_pending`, `wait_admission_withdrawn`, `wait_admission_missing`, `wait_submission_mismatch`, `wait_not_orchestrator`, `wait_finish_accepted`, `wait_already_armed` and `wait_other_execution`. `wait_nothing_to_wait_for` is the one fence with a move: do that work here. A storage or lock fault is not a fence - it answers `wait_unavailable` with the boundary's fixed sentence, never the failing error's text, and retry. A refused wait arms nothing and the run keeps its own turn. |
| `steer_task` | **Shipped** | Redirect a **non-terminal** Task this caller created: `taskId`, `text` (1-2000 characters), optional `dedupeKey` and `priority` (`normal`/`high`). A Conversation may steer a Task it created; a Task may steer only its own direct children - never itself, a grandchild, another scope's Task, or a terminal one. The call writes one row of the durable `task_steers` queue and answers `queued` with the boundary the text will reach the Task at (`post_tool_round` when it was placed into a run Pi is holding now, `next_turn` otherwise) or `refused` with `not_found`, `terminal`, `unauthorized`, `self`, `scope`, `rate_limited`, `queue_full`, or `empty`. See [Steering a Task](#steering-a-task). |
| `list_tasks` / `get_task` | **Shipped** | List or read this conversation's Tasks, including blueprint, latest progress, the open or answered Inbox item, and the terminal outcome. Filter by state, blueprint, or text. The single read also names the requested catalog revision when the create recorded one, beside the resolved revision and the pinned profile values; a list row carries neither requested revision nor an inference of one. |
| `cancel_task` | **Shipped** | Cancel a non-terminal Task, close its pending Inbox item, and fence late execution updates. The ledger cancellation and the retried worker stop are reported separately. Does not undo external effects. |
| `subscription_usage` | **Shipped, opt-in** | Read-only quota snapshots from Prometheus for the worker default and configured Task model profiles. Reports remaining and used percentages, each window's reset time, and Codex banked reset count/earliest expiry when available. No arguments; no reset, purchase, or Task mutation. |
| `list_blueprints` | **Proposed** | Discovery stays on `inspect_manolo`, which lists task Blueprints and their short descriptions plus resolvable profiles. |
| `create_trigger` / `list_triggers` / `disable_trigger` | **Proposed** | No trigger engine ships in this slice. |

### Subscription-aware scheduling

On a `model-proxy` worker, set `MANOLO_SUBSCRIPTION_PROMETHEUS_URL` to the root URL of internal Prometheus and
`MANOLO_SUBSCRIPTION_MODEL_MAP` to a JSON object mapping exact proxy model IDs to `codex`, `opencode-go`, `zai`, or `agy`.
For example: `{"gpt-6.2-sol":"codex","opencode-go/deepseek-v4.1-flash":"opencode-go"}`. Omit both variables to leave the tool off.
The worker sends a fixed instant query for Manolo's `cliproxy_quota_*` series. No proxy management key, arbitrary PromQL,
raw Prometheus labels, or account identities enter the tool. Multiple accounts and Antigravity model groups are not summed.

Use the snapshot to choose a suitable subscription profile for flexible new work, or use `create_task.notBefore` for a
known regular refresh. Each window carries `remainingPercent` (100 = untouched, 0 = exhausted), `usedPercent` as its
complement, and `resetsAt` when the provider reported one; a window whose reported reset has already passed is omitted
until a new snapshot arrives. Read the direction from those fields rather than assuming a bare percentage is
consumption. Keep explicit choices and existing Task pins. Unknown, stale, or unmapped quota is not exhaustion
and does not authorize paid fallback. Antigravity may return cached provider data even when the proxy fetch is recent.
Before an expiring banked reset, recheck between batches and ask the owner to redeem it if useful for requested work.
Banked resets are not regular refreshes, and the tool neither redeems them nor sends unattended expiry notifications.
Quota is advisory: the Task scheduler does not automatically pause, reroute, or launch work based on these readings, and
unknown, stale or unmapped stays *not exhaustion*. What the scheduler does act on is an **observed** confirmed capacity
failure: a `quota_exhausted` or `capacity_cooldown` model failure cools that profile in the ledger, and the next dispatch
pinned to it is refused with the profile and the instant it clears instead of being attempted again - never rerouted to
another profile, never failed. See [the breaker](README.md#a-profile-that-is-cooling-is-skipped-not-retried).

### Steering a Task

A steer redirects work that is already assigned - emphasis, order, one extra check - and nothing else. It is deliberately
narrower than a Task: it cannot change the Task's tools, repository, Blueprint, model, or budget, and it can neither grant
nor remove merge, deploy, or any other authority. Those limits travel with the text: every steer is delivered under one
fixed advisory header that says so, so a Task reading it knows what it may not do with it.

The ledger row is the source of truth. `task_steers` keeps the caller (the owner's Conversation or the parent Task), a
monotonic per-Task `seq`, the text, the dedupe key, the priority, and the row's whole life: `pending` until a
submission carries it, `applied` with the Pi submission that did, `superseded` when a later owner steer replaced it
while it was still pending, `expired` when the Task reached a terminal state first. Rows are never deleted, so what was
not applied stays answerable. `(task_id, seq)` is unique: the sequence is how a row is named by the submission that
carries it, so two writers can never share one.

One row has one carrier. A submission that is about to carry steers *reserves* them inside the same commit that admits
it, and composes its text from what the ledger actually gave that admission - so a steer is either delivered live into a
run or composed into one turn, never both, and `applied` keeps its one meaning: a request was prompted with it. An
admission that places nothing, or that fails, gives its reservation back, and the rows stay pending for the next turn. A
reservation cannot outlive the carrier that wrote it: while a handle is carrying an admission its rows are out of every
other carrier's reach, and when that turn ends without applying them - the process died between its admitting commit and
the claim, or the claim could not be written - the next turn takes them and applies them once, under its own submission,
instead of leaving a queue the owner was told was accepted unread until the Task ends. A live delivery whose own claim
could not be written is the one exception: the input it admitted may already have been read, so its row stays held and the
terminal expiry reports it rather than risking a second injection of the same text.

There are two boundaries, and neither is mid-tool-call:

- **`post_tool_round`** - the Task has a live run. The text is admitted into that exact run with `whenBusy: 'steer'`,
  so Pi reads it after the in-flight tool round and before the next model request. The admission is decided in the same
  commit that reads the run, so a steer can never start a run of its own; a waiting Task is therefore never woken by one.
  A Task whose finish is already accepted, or one that has reached a terminal state, takes no live delivery at all: the
  row stays pending and the terminal path expires it with the count the owner reads.
  The input carries this pod's own `manolo.task-steer` entry, which the run-input resolver treats as an internal machine
  input rather than as the owner speaking - the Task's own tools keep resolving the authority they had.
- **`next_turn`** - a Task with no live run (queued, parked, blocked, or dead). The steers still pending when the next
  submission is composed - a first start or reattach, a child-outcome wake, a workspace continuation, the one corrective
  turn - ride in that submission's own text under a fixed header, and are marked applied only after Pi answers with the
  submission's identity.

Ordering: the owner outranks the parent, then `high` before `normal`, then arrival. A later owner steer supersedes the
parent steers still pending (kept and reported, never deleted). Bounds: 8 pending per Task, 10 steers per caller per
minute, 1-2000 characters, and a dedupe key that defaults to a hash of the caller and the text - so a retried call is the
same steer, not a second one. Queueing, applying and expiring each add a progress note to the Task; applying and expiring
also write one `task_events` row (`steer_applied`, `steer_expired`) beside it, and the notice partition keeps both kinds
out of every prompt - they are the Task's own audit, never a Conversation notice. A Task that ends with steers still
pending states "N steer(s) not applied" in its outcome.
Because the default key is the caller and the text, the same sentence twice is one steer: pass a distinct `dedupeKey` to
steer the same words again later.

Use it rarely and precisely. A steer is not an answer to a Task's Inbox item (that is `post_inbox`'s response route and
never a steer), not a way to undo work already done, and not a substitute for cancel and re-create when the target itself
was wrong.

## Task: execute and communicate about its own work

Offered only inside the Task's child execution. The Task ID and active execution claim come from the child conversation's
own record; the model cannot name either. An Orchestrator Task may additionally select `create_task` and, when its
Blueprint lists it and the parent-event transport is ready, `wait_for_children`; every other Task sees neither.

| Tool | Status | Contract |
| --- | --- | --- |
| `report_progress` | **Shipped** | Save a concise milestone without pausing. Visible in Task details; no conversation interruption. An execution that has already yielded for Inbox input is refused with `execution_yielded` (rule `report_progress.yield`), no action, and no note written. That denial is returned as the result's one error diagnostic, so the Task detail can show the same facts the model read. |
| `finish` | **Shipped** | The only success path and a one-way durable boundary. Validates the Task workspace read-only (dirty/untracked work and an unverified handoff commit are refused with the stable check code, a code-owned sentence and a measured shape, never a worktree path, file list or handoff URL), records replay-stable finish evidence, and blocks all later tools/progress/Inbox work. A lost acknowledgement is reconciled from relay state without resampling Git. A required pull request must cite the URL of an existing pull request bound to the accepted commit; a URL that is missing, malformed or names another destination is refused with `pull_request_required` (rule `finish.pull_request`), which measures the URL's shape and length, never echoes it, and never asks for a pull request to be created or re-opened (see [structural finish refusals](github-policy.md#structural-finish-refusals)). A bare final turn gets one corrective turn in the same session; a second one fails the Task. An execution that has already yielded for Inbox input is refused with `execution_yielded` (rule `finish.yield`) and no action; the result carries the contract once, as its error diagnostic, and nothing is recorded for it because that refusal is not a finish this run attempted. The structural evidence denials (`finish.evidence`, `finish.pull_request`) are returned the same way: one error diagnostic, no separate output, and the execution still records the refusal. A blank summary is a refusal of that kind too (`empty_summary`), not a thrown error: the schema accepts it, so the model is told what to fix and the refusal is recorded. A refused finish is also *state*: the execution records the refusal, so a Task that ends after one fails as `finish_rejected` rather than `missing_finish` (see [failure categories](README.md#failure-categories-and-the-children-a-parent-leaves-behind)). A Task that reviews a commit states its `verdict` - `go`, `go_with_nits` or `no_go` - which is recorded on the Task as `review_verdict` when the Task is bound to the reviewed commit (a review created against a repository Blueprint); stating none on such a review is accepted and recorded as `unstated`, never guessed, while a Task that is not bound to a reviewed commit records no verdict at all and its summary is the only record (see [one review of a commit](README.md#one-review-of-a-commit-and-a-verdict-you-can-count)). |
| `post_inbox` | **Shipped** | Open one **question** or **report for review** and release the Task's execution slot until the owner responds. Provide a short title, a [body](#write-an-inbox-item) in plain text or Markdown, and optional typed `choices` (2–3 unique options with exactly 1 marked `recommended: true`); model-opened offers always bind audience to the Task owner. Every parked item records an immutable `offerRevision` SHA-256 digest over its bound fields, body digest, choices, audience and author; browser decisions sign `inbox.respond` over `{ taskId, itemId, offerRevision, action, choiceId, answer }` via `x-manolo-approval`, enforce audience, active membership, and unconditional non-self-approval (`403`, refusing any agent or different Blueprint), filter Inbox lists, counts, bodies, assets, and `#104` Task detail items server-side by caller audience/membership, resolve atomically with first-valid-response-wins (`409` on conflict or on a stale revision), and record an append-only `task_inbox_receipts` row. A replaced offer is a closed row rather than a rewritten one, so a decision that names it is refused `offer_superseded` whatever it carries - the old revision, a stale one, or none at all - which is what keeps a revision-less free-text answer from being applied to the newer offer. A typed offer also refuses a decision that omits its revision or names a choice it did not offer; a choice-less free-text offer keeps the revision optional, so a client that predates offers still answers, and still refuses a supplied revision that does not match. The call parks on a durable signal; this execution does no further work while waiting. A refused call is a typed refusal and a partial write of nothing: a body its own gate rejects is `invalid_body` with the rule it broke, malformed choices are refused with `invalid_choices`, a body whose picture would exceed the Task's preview picture budget is `preview_budget_exceeded` (a resource bound - the Markdown is not malformed, and repeating the same call does not help, so the move is the body without that picture or with fewer pictures), and a park the ledger refuses is `inbox_conflict` whose fault names the fact that refused it - a finish already accepted, a Task that has ended, an execution the ledger has moved past, or the item this Task still has open. A conflict offers no action, because the only move left is the owner's answer. A call from an execution that has already yielded is `execution_yielded` with no action, and it opens nothing. |
| `get_task_context` | **Proposed** | The child receives its assignment, blueprint, and any response in its input and the tool result. |
| `propose_follow_up` | **Proposed** | Follow-up proposals do not ship; the Conversation, or an Orchestrator Task inside it, creates Tasks directly. |

An accepted `finish` plus the end of the final turn settles the current execution; a progress note, Inbox review, or bare final turn does not.
The notification path is separate from tool calls: the service records an event for an Inbox request or a Task outcome,
the chat shows it as a durable notice, and the next Conversation turn receives undelivered notices once as data. A root
Task's outcome takes the same route under the ledger's own event id; an Orchestrator Task's child outcomes resume that
Task instead. The Conversation does not have to poll `get_task` to learn that input is needed. An Inbox response goes to
the Task, not through model interpretation of a chat reply.

### Write an Inbox item

Set `kind` to `question` or `report`, give it a short plain-text `title`, and put the content in `body`. All three fields
are required. The body can be plain text or Markdown. For a diagram, use a fenced `mermaid` block. For a picture or mockup,
create a PNG, JPEG, or WebP file in the Task workspace and use a Markdown image link relative to the workspace root.

```json
{
  "kind": "report",
  "title": "Checkout latency comparison",
  "body": "## Results\n\nPeak latency fell after batching.\n\n![Checkout latency by step](./charts/latency.png)"
}
```

There is no attachment step: posting validates and snapshots the referenced files, so the owner reviews the posted
versions even if the Task later changes the originals. Use local raster files, not absolute paths or remote image URLs.
The body doesn't load raw HTML or navigate to links. The owner can quote passages in a report and send those notes with
a general review. When an item includes `choices` (2–3 options with exactly one `recommended: true`), the UI never
pre-selects the recommended choice, requires an explicit choice or Decline, binds the submission to `offerRevision`,
and displays the recorded decision receipt in `#104` Task detail. The waiting Task receives one response only after the
owner sends it.

## Blocked and recovered

A running Task can be blocked on a recoverable condition: an unavailable model profile, a missing tool, a lost or
replaced worktree, or a worker that predates the Task protocol. The row stays running with a `blocked` reason and the
same execution identity; restoring the worker/profile/workspace resumes it. The relay never substitutes another model,
tool set, or workspace.

## Blueprint and workspace

A Task child receives only its pinned Blueprint text, the trusted GitHub policy, and its assignment. Tools are the
explicit manifest list plus nothing inherited; an unknown name fails closed. A repository Blueprint gets its own
persistent worktree on `task/<task id>`; every other Task gets its own scratch directory. See
[Blueprints, profiles, and Task workspaces](blueprints.md) for the format, precedence, finish gate, and shell boundary.

## Authority and replay

- Owner and conversation scope are bound from the admitting turn; Task ID and execution claim from the worker context.
  A task tool does not accept an arbitrary owner, Task ID, or delivery destination from the model.
- Mutating calls carry replay-stable operation IDs. A retried call returns the existing receipt, not another task, Inbox
  item, or notice. A new intentional call is a separate operation. The Task mutation and its pending notice commit
  together; transport delivery is at-least-once.
- A stale execution cannot post progress, open an Inbox item, or settle the Task after yielding or cancellation. An exact
  retry of an already committed operation may read its receipt without changing state.
- Default authority split: Tasks **propose** follow-ups; the Conversation, or an Orchestrator Task inside it, **creates**
  them within the user's scope. Recurring schedules and event triggers stay with the Conversation.

## A refusal an owner can read

A tool refusal is one [contract](../../src/refusals.mjs): a stable code, the rule responsible, the parameters and faults it
is about, the measured or redacted shape of what arrived, what already passed, and the typed moves that remain. The model
reads it as the tool's error - thrown, or returned as the result's one error diagnostic by `refusalResult`, which Pi renders
as the same `<harness>` block exactly once and stores beside the result. An owner reads the same facts in the Task detail's
**Execution** pane, because Pi persists that record with the tool result and the transcript is a read of it - there is no
second store.

- The pane shows the code, rule, faults, measured values, what passed and the available actions as **text only**. Every
  action is a move the refused caller already had (retry the same call, retry after an instant, choose an offered value,
  wait, do the work in this Task, ask the owner, read a tool description), and nothing in the pane is a control: a suggested
  action can never turn an unavailable capability into an authorized one.
- The model's JSON and the `invalid_arguments` diagnostic that repeats it are **not** shown beside the facts. A refused
  `post_inbox` call is the one exception that shows no facts at all: its body is exactly the private text a refusal must not
  repeat, so the row keeps its fixed note.
- A row is read as a refusal only when the evidence binds to **that call**: the call's own name and the name Pi stored on
  its result must agree, the diagnostic must be the harness's `error` for the path that raised it (`invalid_arguments` for a
  `prepareArguments` throw, `tool_error` for one inside `execute`, `refusal` for a result built by `refusalResult`), and the rule must be one the exact producer table
  (`REFUSAL_PRODUCERS` in `src/refusals.mjs`) lists for that tool on that path - never a prefix, a wildcard or a name a
  caller made up. A contract another tool recorded, a harness answer to a tool that was never offered, a mismatched call id
  or name, or a malformed record is not a refusal: the row keeps its own generic error and diagnostics, and the model's JSON
  is not repeated beside them. A legacy sentence, another build's JSON, an untyped action or a sentence posing as a measured
  value fails the same way, and a contract above the projection bound (4 KiB of JSON) is not published in pieces either.
  The relay applies the same reader and the tool-to-rule binding it can see; the browser applies the shape, because a second
  copy of the producer table there would be a second source of truth to drift. A diagnostic that fails this binding is never
  turned into facts, and it is not hidden either: it stays in the row as the tool's own diagnostic text, redacted and bounded
  like every other one, so the generic error is preserved without being dressed up as a refusal.
- The read is the ordinary Task detail route (`/api/tasks/{id}?details=1`), so it carries the owner session and the worker's
  own Task scope. Nothing here is a new route, a new scope or a new authority.

What is deliberately not shown, and why:

- A refused `post_inbox` call: the payload rule keeps a refused body out of every routine projection, so no facts are
  published for it even though its refusal is a real contract.
- A refusal returned only as tool output, with no diagnostic behind it. The pane does not treat that text as evidence, even
  if it matches the refusal schema. Publishing these facts needs a producer change, not a reader guess: `refusalResult`
  records the contract as the result's one error diagnostic, and its tool, code and rule join `REFUSAL_PRODUCERS` in the same
  commit. `wait_for_children`, `report_progress.yield` and `finish.yield` are recorded that way; `post_inbox.yield` stays
  output-only, because a refused payload call publishes nothing at all.

## Shipped tool coverage

Every tool marked **Shipped** above names the test that asserts its behavior. `node scripts/check-docs.mjs` fails when a
shipped tool has no row, when a row names a tool the contract no longer ships, when the test file or the named test is
missing or renamed, and when a row offers only a filename instead of a test title. The test title is the exact title
declared in that file.

| Tool | Behavior test | Named test |
| --- | --- | --- |
| `propose_plan` | [`test/relay-worker-plan-offers.test.mjs`](../../test/relay-worker-plan-offers.test.mjs) | `a placed Conversation proposes one immutable plan without deciding or creating Tasks` |
| `create_task` | [`test/task-orchestrator-runtime.test.mjs`](../../test/task-orchestrator-runtime.test.mjs) | `a root Conversation launch records the Conversation it came from and replays as one create` |
| `wait_for_children` | [`test/task-wait-wiring.test.mjs`](../../test/task-wait-wiring.test.mjs) | `an exact wait turn parks its settled run instead of spending a corrective` |
| `steer_task` | [`test/task-steer-pod.test.mjs`](../../test/task-steer-pod.test.mjs) | `the authorization matrix: the Conversation owns the Tasks it created, a Task only its direct children` |
| `list_tasks` | [`test/task-tool-surface.test.mjs`](../../test/task-tool-surface.test.mjs) | `list_tasks answers this scope newest first and filters by status and text` |
| `get_task` | [`test/task-tool-surface.test.mjs`](../../test/task-tool-surface.test.mjs) | `get_task reads one Task and refuses an id this conversation does not hold` |
| `cancel_task` | [`test/task-cancel-tool.test.mjs`](../../test/task-cancel-tool.test.mjs) | `cancel_task answers a tombstone, repeats it, and refuses unknown and other-terminal Tasks` |
| `subscription_usage` | [`test/worker.test.mjs`](../../test/worker.test.mjs) | `subscription_usage is offered only to orchestrating turns and reads quota through the real tool` |
| `report_progress` | [`test/task-tool-surface.test.mjs`](../../test/task-tool-surface.test.mjs) | `report_progress records one note for the Task's current execution` |
| `post_inbox` | [`test/inbox-authoring.test.mjs`](../../test/inbox-authoring.test.mjs), [`test/inbox-typed-decisions.test.mjs`](../../test/inbox-typed-decisions.test.mjs) | `a Task child parks with a title and body, the owner answers, and the same execution resumes with the response` |
| `finish` | [`test/task-failure-codes.test.mjs`](../../test/task-failure-codes.test.mjs), [`test/refusals.test.mjs`](../../test/refusals.test.mjs) | `a finish the ledger refused fails as finish_rejected, and one never called fails as missing_finish` |
