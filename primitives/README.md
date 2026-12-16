# Primitives

The reusable contracts Manolo is built from, so a new feature arranges them instead of inventing a parallel system. This
folder is a map, not a runtime registry: no prompt loads it, and no code reads it.

One human has one personal agent and one worker pod. A [Blueprint](../docs/tasks/blueprints.md) specializes that one
agent's behavior; it is not another agent and not another approver. [Boards](../docs/board-migration.md) coordinate shared
work between people. [Conversations](../docs/messaging.md) exercise judgment. Executions provide the evidence. Start any
design question with those four sentences, then find the primitive the change needs below.

Shipped behavior is marked **shipped**; a contract that exists only in an issue or design note is marked **proposed** and
lives in [Proposed primitives](#proposed-primitives). The [glossary](../GLOSSARY.md) fixes the words this catalog uses.

## What counts as a primitive

A primitive is a feature-independent contract with one owner and a clear composition boundary. Several unrelated features
use it, and its owner never learns their names. A screen, a provider, a transport adapter or a SQLite table is not a
primitive; it implements one. The Tasks view, an Inbox report kind, a particular Blueprint and a repository policy are
features; they compose primitives.

The test is the owner: if a change needs a second writer for the same fact, it is not a new feature arranging primitives,
it is a second authority for one primitive. Do not add one.

## Before adding behavior

1. Find the primitives the feature needs in [the catalog](#the-catalog) and read their sections.
2. Use each primitive through its owner and entry points, never through a second store, queue, writer or projection
   beside it.
3. Put the feature's own judgment in Blueprint Markdown, global context or Task input, not in a host rule that knows the
   feature's name.
4. When no primitive fits, add the missing one generally, mark whether it ships, and name it here.

A fact has one authority. A copy that is derived, read-only or one-way is a **projection**; a record that proves one
effect happened is a **receipt**; a queue that only this pod will drain is a **local journal**. None of the three may be
read back as truth. The [migration note](../docs/board-migration.md#facts-and-their-one-authority) lists every fact's
authority, and the [deletion gates](../docs/board-migration.md#candidates-for-deletion-and-their-gates) name what may
retire.

## The catalog

Each row is one contract, one owner. "Local" means it lives on the agent's own pod and volume; "shared" means it may
cross people.

| Primitive | Scope | Status | Use it to |
| --- | --- | --- | --- |
| [Conversation](#conversation) | local | shipped | Hold one authenticated exchange with one principal and its trace. |
| [Turn admission](#turn-admission) | local | shipped | Prove who admitted which input to which agent. |
| [Principal](#principal) | local | shipped | Name one authenticated identity across browser, messaging and devices. |
| [Context cut](#context-cut) | local | shipped (large windows) | Evict the oldest complete runs without summarising or losing a turn. |
| [Task](#task) | local | shipped | Record one durable obligation through queuing, execution and pauses. |
| [Execution](#execution) | local | shipped | Bind one Task execution to its current admitted submission and fence its effects. |
| [Blueprint revision](#blueprint-revision) | local | shipped | Pin an authorized recipe to one Task. |
| [Model profile](#model-profile) | local | shipped | Name a provider, model and reasoning selection that is never substituted. |
| [Task workspace](#task-workspace) | local | shipped | Give a Task its own worktree or scratch directory. |
| [Inbox item](#inbox-item) | local | shipped | Ask the owner or request a review, and record the answer once. |
| [Steer](#steer) | local | shipped | Redirect an assigned Task without changing its assignment. |
| [Notification and wake](#notification-and-wake) | local | shipped | Reach the originating Conversation, and wake a parked parent. |
| [Operation receipt](#operation-receipt) | local | shipped | Repeat no outward effect when a call or delivery is replayed. |
| [Handoff](#handoff) | local | shipped | Verify a Task's exact commit on the configured remote before `finish`. |
| [Review binding](#review-binding) | local | shipped (with a binding gap) | Bind a review to a finished Task's exact commit and base. |
| [Inter-agent Inbox edge](#inter-agent-inbox-edge) | shared (configured) | shipped, limited | Send one directed note between configured agents. |
| [Board projection](#board-projection) | shared (one-way) | shipped, advisory | Report one owner's Task lifecycle where a person can watch it. |
| [Inspection read model](#inspection-read-model) | local | shipped | Read authorized views over the original records. |

## Conversation

**Purpose.** The user-facing exchange with Manolo in web chat or a messaging thread, with its own authenticated
principal, transcript and audience.

**When not to use it.** Not for work that must progress on its own: schedule, shared or approval-dependent work is a
[Task](#task). Not for a second copy of a Task's transcript.

**Owner and entry points.** The worker owns retained conversations and their history (`src/worker.mjs`,
`src/conversations.mjs`); the relay routes and authenticates (`src/relay.mjs`). The owner reads and posts through the
workspace shell and the messaging adapters.

**Lifecycle.** A turn is admitted ([Turn admission](#turn-admission)), runs, and keeps its messages and tool calls in the
durable store. A Conversation may hold root Tasks and receive their notices; it is a notification destination, not the
execution owner. See [use Manolo](../docs/workspace.md) and [messaging](../docs/messaging.md).

**Authority.** Only an authenticated principal whose agent lists it may read or write a Conversation. A browser owner
name and a transport principal are different namespaces and cannot be spelled as one another (`src/principal.mjs`). DMs,
rooms and browser chat are separate conversations; membership in a room is not access to a private Conversation
([messaging](../docs/messaging.md#opt-in-telegram-rooms)).

**Composition.** Turns admit Tasks; Task notices and terminal outcomes come back as native updates, never as a second
conversation. [Context cut](#context-cut) bounds its model window.

**Recovery.** A restart on the same volume reopens conversations and resumes unfinished runs; interrupted side-effecting
tools are not replayed. Submission dedupe is by turn ID.

**Consumers.** Web workspace, Telegram, Discord, Task notices, inspection views.

**Checks.** `test/conversations.test.mjs`, `test/web-workspace-records.test.mjs`, `test/worker-turn-owner.test.mjs`.

**Deeper references.** [Workspace](../docs/workspace.md), [messaging](../docs/messaging.md), [architecture](../docs/architecture.md).

## Turn admission

**Purpose.** One relay-signed statement of *who admitted which input to which agent* at a validity window.

**When not to use it.** It is not an approval and not a session. A privileged action needs the separate approval purpose;
a long run does not extend it. Do not reuse one admission for a second input or agent.

**Owner and entry points.** The relay is the only minter (`src/authority.mjs`); workers hold public keys and verify
(`src/relay-proxy.mjs`, `src/worker.mjs`). The turn store closes replay inside the window (`src/turn-store.mjs`).

**Lifecycle.** Minted when the relay forwards one input or admits one approval or device operation, verified once per
request, and dead after its lifetime plus skew. Nothing is stored by the minter.

**Authority.** Asymmetric signature only: a worker that verifies cannot mint for another owner. The signature proves
admission, never that a target was approved.

**Composition.** It covers the state-changing admissions: a turn submission, an approval, and a device assertion. It does
not cover every read. A read is scoped by the owner header the relay asserts and re-injects (stripping anything a client
sent), and the worker checks that principal against its configured owner set without a signature; the relay is the only
component that authenticates a caller. Task child dispatch happens inside the pod, so it mints no admission either, and
[Execution](#execution) fences it by the admitted submission instead.

**Recovery.** Durable dedupe on the admission and a per-invocation receipt for runtime dispatch; a signed token is never
replayed into a second effect.

**Consumers.** Turn submission, approval flows, device API, runtime dispatch.

**Checks.** `test/admission-authority.test.mjs`, `test/authority.test.mjs`, `test/relay-proxy.test.mjs`.

**Deeper references.** [Relay and worker split](../docs/relay-split.md), [`src/authority.mjs`](../src/authority.mjs).

## Principal

**Purpose.** One authenticated identity: a browser owner name, a paired device, or a messaging transport user.

**When not to use it.** Not a Blueprint, not a model, not a Board profile. A principal is who holds authority, not what a
single run may do.

**Owner and entry points.** `src/principal.mjs` owns the grammar; relay config owns which principals exist
(`src/relay-config.mjs`); a worker lists the principals it serves (`MANOLO_OWNERS`).

**Lifecycle.** Configured, asserted by the relay on every request, checked by the worker against its own set.

**Authority.** A principal is the scope of every owner route. A read needs only the relay's asserted owner header, checked
against the worker's configured set; a state-changing turn submission also needs a signed admission naming the same
owner. Namespacing (`telegram:`, `discord:`, `device:`) exists so a transport user id cannot be spelled as a browser owner
and read that owner's history.

**Composition.** [Turn admission](#turn-admission) carries it; [Task](#task) and [Inbox item](#inbox-item) scope rows by
it; the [Board projection](#board-projection) exports one principal's scope only.

**Recovery.** None needed: it is configuration, not state. A change takes a restart.

**Consumers.** Every owner-facing read and write.

**Checks.** `test/worker-turn-owner.test.mjs`, `test/protocol.test.mjs`, `test/relay-config.test.mjs`.

**Deeper references.** [`src/principal.mjs`](../src/principal.mjs), [worker tools](../docs/worker-tools.md).

## Context cut

**Purpose.** Bound the active input of a large-window Conversation by evicting the oldest complete runs at the
high-water mark, down to the low-water mark, committed once as a `head` marker.

**When not to use it.** Not a summary, not a deletion, and not for Task executions. Nothing is rewritten and no turn
leaves the transcript, the Inbox preview or the owner's turn history.

**Owner and entry points.** `src/conversation-context.mjs` decides; `src/conversation-context-extension.mjs` applies it
in the worker's request path.

**Lifecycle.** Decided at the start of a request, committed as one marker, reused by every later request, retry, restart,
config change or model switch. The current run is never cut.

**Authority.** None beyond the Conversation's own scope. It cannot reach another Conversation or a Task execution.

**Composition.** Composes with [Conversation](#conversation) only. Fixed instructions and tool definitions are carried
by the marker.

**Recovery.** The marker is the recovery: a retry derives the same retained range instead of deciding again. A model
switch cannot put an evicted run back.

**Consumers.** Worker request path, owner's retained history.

**Checks.** `test/conversation-context.test.mjs`, `test/conversation-context-policy.test.mjs`.

**Deeper references.** [Conversation context cut](../docs/conversation-context.md).

## Task

**Purpose.** One durable assignment that keeps its identity through queuing, execution, pauses for a person and a
terminal outcome.

**When not to use it.** Not for a quick branch or casual chat, and not for shared coordination between agents: shared
tasks belong to a Board ([migration](../docs/board-migration.md)). Not a second scheduler.

**Owner and entry points.** The pod's ledger is the only owner (`src/task-store.mjs`); the local scheduler claims
eligible rows (`src/task-loop.mjs`); the Orchestrator and worker tool surfaces are in `src/task-tools.mjs`. Owners use the
Task routes through the relay and the Tasks view.

**Lifecycle.** `queued` → `running` → `waiting` (Inbox park or child wait) → terminal `done`, `failed` or `cancelled`.
`not_before` defers eligibility; there is no second dispatch route. A Task's own dependencies do not ship yet
([deferred](../docs/tasks/README.md#deferred)).

**Authority.** Creation pins the recipe snapshot and, when the recipe names them, a by-value profile and a repository
binding; a bare or legacy Task has none. The ledger refuses a settlement that does not name its current admitted
submission. A Task may hold a limited number of active children; the cap is a refusal at creation, not a hidden queue.
Nothing a Task or a Board label says can grant merge, deploy or another Task's authority.

**Composition.** A Task composes [Execution](#execution), [Blueprint revision](#blueprint-revision),
[Model profile](#model-profile), [Task workspace](#task-workspace), [Inbox item](#inbox-item), [Steer](#steer),
[Notification and wake](#notification-and-wake), [Handoff](#handoff) and [Review binding](#review-binding).

**Recovery.** Every mutator takes `now` and commits the fact with the intent; startup re-drives an owed admission under
the same execution identity, keeps an abort debt visible, and never mints a replacement child for Inbox input. See
[the ledger migration](../docs/s2-task-ledger.md).

**Consumers.** Web and messaging Conversations, the Tasks view, the Inbox, the Board projection, the reflection dataset.

**Checks.** `test/task-flow.test.mjs`, `test/task-invariants.test.mjs`, `test/task-boundaries.test.mjs`,
`test/task-lineage.test.mjs`, `test/task-ledger-columns.test.mjs`, `test/task-crash-recovery.test.mjs`.

**Deeper references.** [Task orchestration](../docs/tasks/README.md#what-ships), [ledger design](../docs/s2-task-ledger.md).

## Execution

**Purpose.** One Task execution and its current admitted Pi submission, with the claim lease and the submission fence
that decide which live run may settle or speak for it.

**When not to use it.** Not an obligation: an execution is trace and evidence, and a quick branch may have a trace without
becoming a Task. Never a second row that can settle a Task.

**Owner and entry points.** The ledger owns the execution identity, `admitted_submission_id`, the claim lease and the
abort debt (`src/task-store.mjs`); admission is attempted by `src/task-tools.mjs`; the tick renews or asks Pi
(`src/task-loop.mjs`).

**Lifecycle.** Minted once at claim. The execution identity survives for the Task's life, but it may admit successive Pi
submissions: an abort withdraws the current one, and a restart records the next. `admitted_submission_id` always names the
current admission, and only it may settle; an admission being replaced is a state, not "no admission yet".

**Authority.** A settlement naming any submission other than the current one is refused with a conflict, so a superseded
run cannot speak for the execution. An expired lease is not evidence of death: the tick asks Pi about the recorded
submission, and only Pi's own abort answer authorises a new one.

**Composition.** Owned by [Task](#task); carries [Blueprint revision](#blueprint-revision) and
[Task workspace](#task-workspace); produces [Operation receipt](#operation-receipt)s and the owner-visible trace.

**Recovery.** Restart reattaches to a live submission, records an abort debt on cancellation, and fails a definitively
lost resume with its reason instead of starting a fresh child.

**Consumers.** The Tasks view's execution detail, Task notices, the reflection dataset, inspection.

**Checks.** `test/task-live-retry.test.mjs`, `test/task-crash-recovery.test.mjs`, `test/task-failure-codes.test.mjs`,
`test/task-orchestrator-runtime.test.mjs`.

**Deeper references.** [Task orchestration, flow as implemented](../docs/tasks/README.md#flow-as-implemented), [ledger design §11](../docs/s2-task-ledger.md).

## Blueprint revision

**Purpose.** A reusable recipe for a kind of work — explicit Markdown, exact tools, an optional model profile and an
optional repository binding — published as an immutable, content-addressed revision that a Task pins before it runs.

**When not to use it.** Not a principal, not a permission and not a second agent. Specializing one agent's behavior is the
whole point; granting it authority is not. A locally published bundle cannot name a repository the deployment did not
already permit.

**Owner and entry points.** `src/blueprint-store.mjs` stores revisions atomically; `src/blueprint-source.mjs` resolves the
one source; `src/work-blueprints.mjs` validates the manifest through the same loader as the GitOps bundle. Operators
import or edit through the owner UI and routes.

**Lifecycle.** Three identities must stay apart. A **bundle revision** is the digest of the whole bundle directory: one
publish replaces the bundle, and the same bytes published twice are one revision. A **Blueprint revision** is the hash of
one recipe's own pinned content (id, description, instructions, tools, files, role, memory namespace, and — only when
present — its profile, repository and opt-ins). A **snapshot** is the resolved recipe written into the Task row at
creation, tagged with its Blueprint revision; it is self-contained and carries the resolved profile and repository when
the recipe named them, which is conditional. A bare or legacy Task has no snapshot and keeps its pre-bundle recipe.

**Authority.** A Task's recipe, tools, workspace and profile come from its pinned snapshot, never from the live bundle or
the bundle's active revision. A missing or incompatible Blueprint is unavailable with a reason; it is never substituted.

**Composition.** Pinned by [Task](#task), selects [Model profile](#model-profile) and [Task workspace](#task-workspace),
and supplies the completion contract that [Handoff](#handoff) and [Review binding](#review-binding) enforce.

**Recovery.** A revision directory is exactly bundle bytes, so re-importing the GitOps bundle is byte-identical; publishing
is temp-plus-rename; a full store refuses rather than evicting a pinned revision.

**Consumers.** Task creation, Conversation Blueprint, Blueprint discovery, the #98 display slice.

**Checks.** `test/blueprint-pinning.test.mjs`, `test/blueprint-store.test.mjs`, `test/blueprint-bundles.test.mjs`,
`test/work-blueprints.test.mjs`, `test/task-blueprint-flow.test.mjs`.

**Deeper references.** [Blueprints and workspaces](../docs/tasks/blueprints.md).

## Model profile

**Purpose.** A named provider, model and reasoning selection that a Blueprint or Task pins.

**When not to use it.** Not a Board profile and not an inference credential. A profile the worker cannot resolve is
unavailable; it is never swapped for another.

**Owner and entry points.** `src/work-blueprints.mjs` validates the catalog; `src/profile-health.mjs` owns cooldown;
`src/model-retry.mjs` classifies a failure; the proxy owns quota.

**Lifecycle.** Declared in the manifest or proxy catalog, resolved at creation, pinned by value into the Task, cooled by a
definitive `retry-after`-style answer, probed once at expiry.

**Authority.** Pinning overrides the Blueprint's own profile and survives later config edits. A cooldown skips a dispatch;
it never reroutes work or counts a bare throttle as a reason to cool anything.

**Composition.** Selected by [Blueprint revision](#blueprint-revision), stored on [Task](#task), enforced at
[Execution](#execution) admission.

**Recovery.** One probe at expiry; the rest wait for that answer; a successful probe clears the lease, and a deferral
keeps the same execution.

**Consumers.** Task admission, the Tasks view, the owner's capability list.

**Checks.** `test/task-profile-cooldown.test.mjs`, `test/task-model-retry.test.mjs`, `test/worker-models.test.mjs`.

**Deeper references.** [Task orchestration, the breaker](../docs/tasks/README.md#a-profile-that-is-cooling-is-skipped-not-retried).

## Task workspace

**Purpose.** The directory a Task's file and shell tools use: its own Git worktree on `task/<task id>` for a repository
Task, or its own scratch directory otherwise.

**When not to use it.** Not a security boundary and not a way to share artifacts. A repository Task's worktree is not a
place to run two tasks; verified output crosses as a commit, never as a shared path.

**Owner and entry points.** `src/task-git.mjs` prepares, records and cleans it; the Task child's tools use it through
the pinned snapshot.

**Lifecycle.** Prepared at admission, recorded by location and remote, preserved when it still holds unhanded or ignored
work, and removed only when clean and on its recorded branch.

**Authority.** The handoff destination is metadata, so creating Task B cannot rewrite Task A's push destination. A
recorded worktree may be adopted after a crash only when its Git common dir, registration and `HEAD` still match.

**Composition.** Required by [Execution](#execution) and by [Handoff](#handoff); supplies the checkout a
[Review binding](#review-binding) replaces with its own `review/<task id>` worktree at the pinned commit.

**Recovery.** Adoption is proven, not assumed; a replacement clone at the old path fails closed with the old record
intact; cleanup leaves a tombstone.

**Consumers.** Task tools, review preparation, the execution detail.

**Checks.** `test/task-git.test.mjs`, `test/task-instructions.test.mjs`.

**Deeper references.** [Blueprints and workspaces](../docs/tasks/blueprints.md).

## Inbox item

**Purpose.** A question or report awaiting the owner's response, with a durable record of who answered and what resumed.

**Two owners, one word.** The owner depends on what is waiting, and the two must not be confused:

- a **Task Inbox item** pauses a Task and is owned by the Task ledger (`task_inbox_items` in `src/task-store.mjs`); its
  answer resumes that same Task execution;
- a **Conversation question** pauses a Chat turn and is owned by `src/inbox-store.mjs` (`inbox_questions` plus a
  continuation intent); its answer admits a new turn in the same Conversation.

**When not to use it.** Not a progress note and not approval. A question requests an answer; a report requests a review;
posting an item is not consent for any effect.

**Owner and entry points.** A Task item is written by the worker's `post_inbox` (`src/task-tools.mjs`, with
`src/inbox-body.mjs` for Markdown and scoped images) and answered through the Task Inbox route, which calls the ledger's
`respond`. A Conversation question is written and answered by `src/inbox-store.mjs`. Neither is a Board item.

**Lifecycle.** A Task item commits with the `waiting` transition and the released lease in one transaction; one answer
closes it, stores the response and queues the **same** Task as a resume. A Conversation question commits its answer and
its continuation intent together and drains into one admitted turn.

**Authority.** Only the owner the waiting record belongs to answers. Messaging replies are not Inbox responses in this
slice. An answer cannot settle a Task or a sibling's item.

**Composition.** A Task item pauses [Task](#task) and releases [Execution](#execution)'s slot; a Conversation question
composes with [Conversation](#conversation) and [Turn admission](#turn-admission). Both produce
[Operation receipt](#operation-receipt)s and a [Notification and wake](#notification-and-wake) notice.

**Recovery.** An identical retry returns the receipt and a conflicting one is refused. A Task answer is refused by the
fan-out cap **before** the item closes, so the answer is not saved and sending it again after a child finishes is the
retry. A resume whose execution this pod no longer records fails with its reason and keeps the answer visible; the
Conversation path is one intent under one idempotency key.

**Consumers.** Task lifecycle, the Inbox view, notices, the originating Conversation.

**Checks.** `test/task-flow.test.mjs` and `test/task-invariants.test.mjs` for Task items; `test/inbox-store.test.mjs` and
`test/inbox-questions.test.mjs` for Conversation questions; `test/inbox-authoring.test.mjs` and
`test/inbox-resolved.test.mjs` for the body and the resolved list.

**Deeper references.** [Write an Inbox item](../docs/tasks/tools.md#write-an-inbox-item), [use Tasks](../docs/tasks/README.md#use-tasks).

## Steer

**Purpose.** One durable redirect of an assigned Task — emphasis, order or an extra check — read at a safe boundary.

**When not to use it.** Not an assignment: it cannot change tools, repository, Blueprint, model, budget or authority. It
never answers an Inbox item and never undoes work already done.

**Owner and entry points.** `src/task-store.mjs` stores the queue and dedupe; `src/task-steer.mjs` owns the boundaries and
limits; the Orchestrator's `steer_task` model tool is the only writer (`src/task-tools.mjs`). There is no owner HTTP route
for steering.

**Lifecycle.** Queued, read after the current tool round or at the next turn, then consumed. Superseded steers do not
linger.

**Authority.** The writer must be the owner's Conversation or the Task's parent, and the Task must be non-terminal. The
payload is a closed shape; anything naming tools or authority is refused.

**Composition.** Composes with [Task](#task) and [Execution](#execution) only.

**Recovery.** The queue is durable, so a restart reads the same steer once.

**Consumers.** Running Task executions, the originating Conversation.

**Checks.** `test/task-steer-store.test.mjs`, `test/task-steer-pod.test.mjs`, `test/task-steer-live.test.mjs`,
`test/steer-authority.test.mjs`.

**Deeper references.** [Task orchestration](../docs/tasks/README.md#what-ships), [`src/task-steer.mjs`](../src/task-steer.mjs).

## Notification and wake

**Purpose.** Get one fact to the place that can act on it: an undelivered Task notice into the originating Conversation,
or a wake for a parent Task parked on its children.

**When not to use it.** Not a poll and not a delivery guarantee for a Board. A Board cursor or a Board Inbox read is not
proof that Pi consumed an update. A notice is not an Inbox answer.

**Owner and entry points.** `src/task-notices.mjs` selects and stamps notices in the admission transaction;
`src/task-wait.mjs` owns child-wait state and the single wake; `src/task-update.mjs` delivers a root Task's terminal
outcome as one native steer except for a [private review handoff](../docs/plans.md#private-review-handoff-delivery),
which uses the notice path instead.

**Lifecycle.** Notice rows are selected once per submission, stamped by that submission, and repaired on restart. A
child wait is armed while the parent is still the running subscription, then parks the parent or wakes it when the event
already exists.

**Authority.** Delivery is partitioned by lineage: a descendant's outcome is worker-only housekeeping and never enters the
Conversation. The receipt names the exact Pi submission that received an update.

**Composition.** Carries [Inbox item](#inbox-item) and [Task](#task) outcomes; uses [Operation receipt](#operation-receipt)
to avoid a second effect; competes with no second notification path.

**Recovery.** A frozen event sequence makes a replay re-drive the same wake; an acknowledgement binds to an admission, not
to the wait row, so a lost acknowledgement cannot mark an undelivered notice as delivered.

**Consumers.** Conversations, parent Tasks, the Tasks view.

**Checks.** `test/task-notice-partition.test.mjs`, `test/task-wait-wiring.test.mjs`, `test/task-wake-dispatch.test.mjs`,
`test/task-parent-events.test.mjs`, `test/turn-notices.test.mjs`, `test/task-update-receiver.test.mjs`.

**Deeper references.** [Task orchestration, flow step 7](../docs/tasks/README.md#flow-as-implemented).

## Operation receipt

**Purpose.** Prove that one outward effect already happened, so a retry returns the recorded result instead of repeating
the effect.

**When not to use it.** Not a copy of state and not a queue. A receipt answers "did this exact operation run", never "what
is true now".

**Owner and entry points.** The ledger owns receipt tables beside the row they settle (`src/task-store.mjs`):
`task_operations` for `inbox`, `progress` and `finish`, `task_parent_receipts` for a parent notice, and
`task_conversation_receipts` for a Conversation outcome.

**Lifecycle.** Written in the same transaction as the effect; read by a replay under the same operation key; never edited
afterwards except to stamp the submission that consumed it. A parent or outcome receipt whose submission is still null is
a pending deferral, not delivery: only a stamped submission proves the effect landed.

**Authority.** A receipt is keyed by the operation key, not by the text a caller sent. The tool-derived keys name the
execution and the admitted submission (progress, an Inbox item, a finish), a steer's key names its caller and text unless
the caller supplies one, and the outcome receipts key on the event sequence. Repeating an operation under the same key
returns the recorded result; a **new** key with identical text is a new effect, so dedupe protects the operation identity,
not repeated model intent.

**Composition.** Settles [Task](#task) finish, [Inbox item](#inbox-item) answers, [Notification and wake](#notification-and-wake)
delivery, and a parent or Conversation wake.

**Recovery.** This is the recovery path: a lost acknowledgement is repaired by reading the receipt, not by replaying the
side effect. A null-submission deferral is retried; it is never read as proof that Pi consumed anything.

**Consumers.** Task mutators, the outcome pump, the update receiver.

**Checks.** `test/task-flow.test.mjs`, `test/task-conversation-outcome-pump.test.mjs`, `test/task-update-receiver.test.mjs`.

**Deeper references.** [Ledger design §3](../docs/s2-task-ledger.md), [Board reconciliation gates](../docs/board-migration.md#coordination-rules-to-preserve).

## Handoff

**Purpose.** Verify a repository Task's final commit on the configured remote and scoped branch before `finish` accepts it.

**When not to use it.** Not publication: it never pushes, merges, opens a pull request or verifies CI. It is not a place
to pick a mutable tip.

**Owner and entry points.** `src/task-tools.mjs` implements `finish`; `src/task-git.mjs` performs the read-only check;
`src/github-policy.mjs` validates structured pull-request evidence and allowed destinations.

**Lifecycle.** At `finish`: reject a dirty worktree, require a clean one, and compare `HEAD` with the recorded expected
head. An unchanged worktree finishes **without** a handoff, because there is no commit to verify. When `HEAD` moved, run
`ls-remote`, confirm the commit is on the handoff remote at the Task branch and equals `HEAD`, then settle. A legacy row
with no recorded workspace keeps its old protocol instead of inventing one.

**Authority.** Reading only. Whether a Task may squash-merge its own green, head-pinned pull request is the GitHub
policy's single documented exception; the service holds no merge action.

**Composition.** Uses [Task workspace](#task-workspace); its evidence feeds [Review binding](#review-binding) and the
`finish` gate.

**Recovery.** A refused `finish` is correctable: the refusal says what to fix and the child calls it again. An
unverifiable handoff fails closed rather than settling on a guess; cleanup preserves anything not handed off.

**Consumers.** `finish`, review creation, the execution detail.

**Checks.** `test/github-policy.test.mjs`, `test/task-git.test.mjs`, `test/task-boundaries.test.mjs`.

**Deeper references.** [GitHub policy](../docs/tasks/github-policy.md), [blueprints, remaining gaps](../docs/tasks/blueprints.md#remaining-gaps).

## Review binding

**Purpose.** Bind a review Task to a finished source Task's exact handed-off commit and comparison base, in its own
worktree, so two reviews of one commit cannot look like reviews of two and no review follows a branch tip.

**When not to use it.** Not an approval and not an integration step: a review completes successfully with a negative
verdict, and integration stays gated. Not a way to review a branch.

**Owner and entry points.** `src/task-tools.mjs` builds the binding at creation; the ledger stores `review_source_id`,
`review_commit` and `review_verdict`, with the base and the source branch inside `review_snapshot.baseSha` (there is no
separate base column, and `src/task-store.mjs` is the owner); `src/task-git.mjs` prepares `review/<task id>`.

**Lifecycle.** Created only for a finished source with recorded commit and base, refused if the source handed off to a
different repository, and deduplicated by `(source Task, commit)` against a review that is **done**; a failed or
cancelled review does not block a retry and needs no explicit re-review. A deliberate re-review is stamped by the ledger
with the review it supersedes. The verdict is a closed set; `unstated` is never asked for and fails closed for a gate.

**Authority.** A child may review only work it started; a root Conversation keeps the owner's scope. The binding is
recorded before dispatch and never re-read from the source, so a later branch move changes nothing.

**Composition.** Requires [Blueprint revision](#blueprint-revision)s repository binding and [Handoff](#handoff) evidence;
composes with [Task workspace](#task-workspace).

**Recovery.** Only the two pinned commits move, under a private ref; a commit no proven source can provide fails
`review_commit_missing` rather than falling back to the tip.

**Consumers.** Orchestrator and Task creation, review history, the proposed integration gate
([#95](https://github.com/lanquarden/manolo/issues/95)).

**Checks.** `test/task-review-dedupe.test.mjs`, `test/task-git.test.mjs`, `test/task-boundaries.test.mjs`.

**Deeper references.** [Blueprints, review Tasks](../docs/tasks/blueprints.md#remaining-gaps).

**Known gap.** The deployed recipe bundle offers a review recipe that binds no repository, and creation refuses to bind a
review without a repository binding; the operator instructions therefore use a repository recipe with a review profile.
The recipe and the binding contract disagree, and [#98](https://github.com/lanquarden/manolo/issues/98) is where the
display and pinning of that selection is settled.

## Inter-agent Inbox edge

**Purpose.** Exchange notes between two configured agents along an explicitly enabled edge, so one agent can leave the
other's owner a message without starting a turn.

**When not to use it.** Not for shared coordination or task assignment: it starts no turn, opens no tools and sends no
automatic reply. Not a private Conversation and not a permission.

**Owner and entry points.** The relay derives the sender from the worker credential and keeps the queue
(`src/relay.mjs`, `src/relay-store.mjs`); the chart includes a sample edge. The operator configuration assessed here enables no such edge.

**Lifecycle.** Sent, queued, and read by either side's owner as an "agent notes" exchange. No worker turn is started.

**Authority.** Only configured edges deliver, and only the owners of the two configured agents may read them. The relay
keeps the notes in both directions, so this is a shared exchange rather than a one-way delivery to the recipient, and it
grants nothing.

**Composition.** Parallels [Inbox item](#inbox-item), which is scoped to one owner's Task and does resume work.

**Recovery.** Durable in the relay store, which serves the exchange in both directions; it is not a Task receipt and it
does not prove that anyone consumed a note.

**Consumers.** Operators testing cross-agent notes; the proposed shared coordination path
([#101](https://github.com/lanquarden/manolo/issues/101)) is a Board, not this edge.

**Checks.** `test/relay-work-agents.test.mjs`, `test/relay-store.test.mjs`.

**Deeper references.** [Architecture, inter-agent inbox](../docs/architecture.md#inter-agent-inbox).

## Board projection

**Purpose.** Report one owner's Task lifecycle — an opaque id, the ledger's status and the committed timestamp — to a
self-hosted Board so a person can watch activity.

**When not to use it.** Never as a command queue, an execution authority, a delivery proof or a second ledger. The Board
mirror is not read back; nothing may block, retry or decide on it. The separate
[relay reader](../docs/architecture.md#shared-board-readers) displays native Board task metadata,
never a private execution or a source of approval.

**Owner and entry points.** `src/board-projection.mjs` owns the outbox, triggers, drain and replay; the deployment sets
three variables on exactly one worker. The [board service](../docs/board-projection.md) accepts or duplicates.

**Lifecycle.** Two SQLite triggers copy a transition into `task_board_outbox` in the same transaction. One loop drains at
most 25 rows per pass, one request in flight, stopping at the first failure so order holds. A row is deleted on 2xx.

**Authority.** Bindable to one owner scope and one endpoint. The token is write-only, removed from the worker environment
and redacted; the payload is a fixed three-key object.

**Composition.** Reads [Task](#task) rows only. Composes with nothing in the scheduler, and emits no Task, claim or
decision.

**Recovery.** Restart resumes the durable queue; a changed owner or endpoint discards it and seeds a bounded snapshot of
the newest 200 Tasks; an outage holds the head with backoff and keeps at most 5,000 transitions; a payload rejection drops
that event only.

**Consumers.** The self-hosted board's fixed activity channel, and an operator reading it.

**Checks.** `test/board-projection.test.mjs`.

**Deeper references.** [Board Task projection](../docs/board-projection.md), [migration ownership](../docs/board-migration.md).

## Inspection read model

**Purpose.** Read authorized views over the original evidence — counts, trees, history, execution detail — without a
second writable store.

**When not to use it.** Not a place to accept writes, reconcile state or hold a copy that outlives its source. A view
that needs a write is a new primitive, not a read model.

**Owner and entry points.** Worker routes assemble views from the ledger, turn store and conversation store
(`src/worker.mjs`, `src/dashboard.mjs`); the web workspace renders them; workspace events invalidate them
(`src/workspace-events-relay.mjs`).

**Lifecycle.** Derived per request or per retained revision, invalidated by one event stream, dropped and rebuilt when
the stream is gone.

**Authority.** The scope is the agent the relay assigned to the signed-in owner. No request names an agent, an owner or a
peer, and a shared view never grants access to a private trace.

**Composition.** Reads [Task](#task), [Execution](#execution), [Inbox item](#inbox-item) and [Conversation](#conversation).

**Recovery.** A lost stream falls back to bounded refetching; nothing is written back.

**Consumers.** Web workspace, the owner's Tasks and Inbox views, the reflection dataset (read-only).

**Checks.** `test/web-workspace-records.test.mjs`, `test/workspace-counts.test.mjs`, `test/dashboard.test.mjs`,
`test/activity-surfaces.test.mjs`.

**Deeper references.** [Workspace freshness](../docs/workspace-events.md), [workspace](../docs/workspace.md).

## Proposed primitives

Each is a contract the roadmap wants and the code does not own yet. Read them as placement instructions: when the work
lands, it goes through an existing owner above or adds the missing owner once.

| Primitive | Issue | Today's substitute | What must not be built twice |
| --- | --- | --- | --- |
| **Plan** — declare a known workflow once, with dependencies, verified output bindings and typed gates. | [#95](https://github.com/lanquarden/manolo/issues/95) | An Orchestrator Task calling `create_task` and waiting; no Task-to-Task dependencies ship. | A second scheduler, a scripting engine, or model calls to advance a known edge. |
| **Exception branch** — fork judgment from the Conversation without a permanent parent. | [#102](https://github.com/lanquarden/manolo/issues/102) | The Conversation answers, or an Orchestrator Task owns the exception. | A new execution table before the Pi fork prototype; a second transcript. |
| **Typed decision** — an authenticated offer with one admissible answer and an immutable receipt. | [#92](https://github.com/lanquarden/manolo/issues/92) | An Inbox question with a recorded answer and receipt. | Approval inferred from discussion, a schema block or an unblock. |
| **Shared coordination (Board task, thread, claim, hold)** — one upstream Board for work more than one person's agent touches. | [#101](https://github.com/lanquarden/manolo/issues/101) | The local ledger plus the advisory projection. | A custom Board protocol, a Board per private queue, or a second global scheduler. |
| **Capacity policy** — one admission decision across private work and joined Boards. | [#99](https://github.com/lanquarden/manolo/issues/99) | The child fan-out cap and profile cooldown. | A Board claim as an execution credential, or a queue nobody is told about. |
| **Reconciliation** — stable operation identities across Board, worker and delivery boundaries. | [#100](https://github.com/lanquarden/manolo/issues/100) | Ledger receipts inside one pod. | A second writable copy of Board state, or a replay to repair publication. |
| **Cross-surface continuity** — link personal identities and resolve a reply to its origin without mirrored transcripts. | [#103](https://github.com/lanquarden/manolo/issues/103) | Separate authenticated principals and reply correlation. | A merged identity that reads another principal's history. |
| **Plan and exception inspection** — every edge, binding and blocking reason, readable. | [#104](https://github.com/lanquarden/manolo/issues/104) | The Tasks view and execution detail. | A new writable coordination store behind a read. |

## Not primitives

These implement primitives and must not become a second owner: the web workspace screens, the Telegram, Discord and
device transports, the provider/proxy catalog, the SQLite tables, the Helm chart, the self-hosted Board service, and the
advisory projection's outbox. The [ownership map](../docs/board-migration.md#ownership-matrix) says which of them owns
what during migration.
