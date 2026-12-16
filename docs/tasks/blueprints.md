# Blueprints, profiles, and Task workspaces

A **Blueprint** is an operator-owned recipe for a kind of Task: explicit Markdown text, exact tools, a named model
profile, and optionally a bound repository. A **profile** is a named provider/model/reasoning selection. This page is
the authority for the bundle format, the Orchestrator Task grant, the finish gate, and repository worktrees. Task
lifecycle and tools live in the [Task orchestration README](README.md) and [Task tools](tools.md).

## Bundle layout

`MANOLO_BLUEPRINTS_DIR` points at a Git-managed directory:

```
manifest.json        required, version 1
IDENTITY.md          any files the manifest names, relative and inside the directory
AGENTS.md
```

```json
{
  "version": 1,
  "profiles": {
    "standard": { "description": "Default", "provider": "model-proxy", "model": "manolo-default", "thinkingLevel": "medium" }
  },
  "repositories": {
    "manolo": { "remote": "https://github.com/lanquarden/manolo.git", "base": "main",
                "handoff": "git@github.com:manolo-mistalibio/manolo.git" }
  },
  "blueprints": {
    "general": {
      "description": "Generic pod Task", "role": "task", "profile": "standard",
      "files": ["IDENTITY.md", "AGENTS.md"],
      "tools": ["read", "write", "edit", "bash", "report_progress", "post_inbox", "finish"]
    }
  }
}
```

Validation is closed: unknown manifest fields, an unknown profile or repository, a path outside the directory, a
symlink that resolves outside it, duplicate ids (including two members with the same name in the raw JSON, which
`JSON.parse` would silently collapse), duplicate tools, a base branch that is not a valid Git ref (`main//release`,
`release/`, `..`), more than 24 Blueprints, or a missing lifecycle tool fails startup. Every `role: "task"` Blueprint lists `report_progress`, `post_inbox`, and `finish` explicitly. A tool name
that is not installed on the worker fails that dispatch; nothing falls back to the default tool set.

`role` is `task` or `conversation`. At most one conversation Blueprint exists; it supplies context for the main
conversation and is never offered as a delegation target. The sample bundle in
[`examples/blueprints/manolo`](../../examples/blueprints/manolo) includes the conversation Blueprint, a generic Task, and
a Manolo repository Task.

The optional boolean `globalContext` is accepted only on `task` Blueprints. Set `"globalContext": true` to include
pod global guidance. Omit it or set it to `false` to keep the Task isolated from that guidance. This field does not
control conversation context.

Both roles accept an optional `memoryNamespace`, for example `"memoryNamespace": "manolo/tasks/review"`.
Private Conversations use the Conversation Blueprint's namespace; each Task pins its own Blueprint's namespace
at creation. Omit the field for no memory, or reuse the same name to deliberately share memory. Shared rooms never
use it. Use a canonical printable ASCII name (up to 256 bytes, with no surrounding whitespace or empty slash-separated
segments). See [Memini](../worker-tools.md#memini) for worker credentials, automatic capture, and optional memory tools.

The legacy `MANOLO_WORK_BLUEPRINTS` text map still loads and keeps the old behavior: no explicit tool set, profile,
or pod global guidance. Duplicate ids between the two formats are refused. A legacy Blueprint is never an Orchestrator
Blueprint.

## Agent-local bundle store

Open **Capabilities → Blueprints** while signed in to the agent you want to change. **Import the GitOps bundle** copies the
bundle this deployment mounts into the agent's own first revision, after the same validation a deployment gets. From then
on **Save changes** publishes a new revision of that bundle and **Restore previous revision** swaps the previous one back.
A stale editor cannot overwrite another save. Review any repository binding before importing: the pod's own API is not a
sandbox against the agent's shell, and the owner editor is the only supported way to change a revision.

```
$MANOLO_DATA_DIR/blueprints/
  active.json              the revision in force, and the one before it
  revisions/<revision>/    manifest.json and the files it names, exactly as the loader reads them
  meta/<revision>.json     where the revision came from, and when
```

The store is the same machinery as the [global context](../global-context.md) store, never a second one: one complete
revision written to a temporary directory and renamed, a pointer beside the revisions, optimistic concurrency against the
revision the editor read, and retained revisions with the same per-file and per-bundle caps — 64 KiB per file, 256 KiB per
bundle and 128 retained revisions. The file count is the closed manifest's own: 193 files, because at most 24 Blueprints may
name 8 files each, plus `manifest.json`. A publish carries exactly the files its manifest names; an extra file nothing
references is refused rather than stored and then read back as a different revision. When the store is full it refuses a new
revision rather than evicting one a Task may still pin. A revision directory *is* a bundle directory, so it is judged by the
loader described above: the closed manifest schema, the lifecycle tools, one Conversation Blueprint, the role and
Orchestrator rules, path and symlink containment, and unknown references all still fail. A tool *name* the manifest lists is
not the loader's test — whether that tool is installed decides dispatch, exactly as for a GitOps bundle. A revision id is
the SHA-256 of its own bytes.

**Nothing is copied at boot.** Until an owner imports, the worker runs the GitOps bundle exactly as it always has, and a
restart changes nothing. After the first import the local bundle is the *only* source: there is no per-Blueprint fallback to
GitOps, so an owner's edit to one Blueprint cannot be undone by an operator's older copy of it. A Blueprint the local bundle
does not define is unavailable with a reason that says so (and `create_task` refuses it instead of using the GitOps copy). A
Blueprint whose model profile this worker cannot resolve against the served catalog is unavailable with that reason too,
never swapped for another profile.

A locally published bundle may only name a repository the **GitOps** bundle already permits, unchanged — its remote, base
and handoff. The pod's volume can then never point a Task at a remote an operator did not allow. Tool names are still the
ones installed in code: a Blueprint naming a tool this worker does not have fails its dispatch, exactly as before.

**Provenance is recorded.** Each revision says how it came to be: published through the owner UI (an import, a save or a
restore), or — detected by comparing the digest of the stored revision with the bytes on disk — changed *outside* it. A
change found on disk is recorded and reported as a warning, and it is not blocked: resolution reads what is there. The owner
UI is the supported way to edit a revision; a shell edit is visible rather than silent. The label belongs to the server: a
`PUT` is always a save, whatever the request body says, and only an import or a restore records itself as one.

**A restore is judged before it happens.** Restoring the previous revision runs the same loader and repository check a
publish does, so a revision whose bytes changed on disk and no longer load cannot become the one in force. A revision whose
stored bytes no longer match its id is not reused either: publishing a bundle that hashes to an already-retained id verifies
that id's bytes first, and refuses instead of activating bytes the owner did not send.

**Repairing a broken local bundle is an offline owner action.** If the revision in force cannot be read — a file deleted or
edited outside the owner UI, or a pointer written by hand — the worker refuses to start, and the error names the repair: edit
`$MANOLO_DATA_DIR/blueprints/active.json` to point at the previous revision, or remove that file to return to the GitOps
bundle, and then start the worker again. Nothing performs that swap on its own: an unreadable local bundle is never silently
replaced by the operator's copy, because a fallback would undo an owner's edit without saying so. A revision whose bytes
changed but still load is the tolerant case above — it is reported, not repaired.

Owner API, the same five actions the global context store answers:

| Route | Meaning |
| --- | --- |
| `GET /api/blueprints` | The projection: source (local or GitOps), revision, origin, the bundle's own files, every Blueprint and profile with whether this worker can offer it, and the retained revisions. |
| `PUT /api/blueprints` | Publish `{revision, files}`; 409 when the revision read is stale, 400/413 when the loader or the caps refuse it. |
| `POST /api/blueprints/rollback` | Restore `{revision, target}` — the previous revision only. |
| `POST /api/blueprints/import` | Copy the GitOps bundle into the first local revision; 409 once a local bundle exists. |
| `GET /api/blueprints/revisions` | The retained revisions and which one is in force. |

A write is an owner action with the relay's own mutation guard, and the owner scope is the agent's own: an agent's bundle
is never visible from another agent, and another owner of the same agent edits the same one. The relay authenticates and
forwards; it stores no bundle.

**A publish applies to the next selection, never to running work.** A Task pins its snapshot — the Blueprint revision and
the resolved profile values — in the ledger when it is created, and dispatch reads that snapshot, so a mid-run edit or a
restore never changes a Task that already exists, a retry of it, or a child it dispatches. A Conversation Blueprint is
re-read for each new turn, and the existing rule stands: a new turn is refused while the session is busy on the old one.

## Orchestrator Task

An **Orchestrator Task** is an ordinary Task with a grant: its Blueprint sets `"orchestrator": true`, so it may start
related Tasks and read their outcomes while the Conversation stays the human-facing place and the scheduler owns every
technical wakeup. The flag is opt-in and narrow: only on `role: "task"`, only with an explicit `tools` list, and never on
a legacy Blueprint. Nothing here installs or deploys anything: a manifest that omits the flag produces exactly the worker
behaviour of this checkout. A general and a project-scoped orchestrator are just two more Blueprints that differ only in
the instructions they pin, so this fragment needs no profile or repository:

```json
{
  "version": 1,
  "blueprints": {
    "general-orchestrator": {
      "description": "Owns a multi-step assignment and delegates its parts",
      "role": "task", "orchestrator": true,
      "files": ["ORCHESTRATOR.md"],
      "tools": ["create_task", "wait_for_children", "report_progress", "post_inbox", "finish"]
    },
    "project-orchestrator": {
      "description": "Coordinates a named project's work across delegated Tasks",
      "role": "task", "orchestrator": true,
      "files": ["PROJECT-ORCHESTRATOR.md"],
      "tools": ["create_task", "wait_for_children", "report_progress", "post_inbox", "finish"]
    }
  }
}
```

`files` is the whole instruction text, and every entry is named explicitly: each blueprint reads the Markdown the
manifest lists and nothing else from the bundle. Of the Conversation's delegation tools, an Orchestrator Task can select
only `create_task`; `wait_for_children` is installed only where Pi's parent-event transport is ready, and the Task tools
`report_progress`, `post_inbox`, and `finish` stay mandatory and explicit. A Task that names an orchestrator tool
without the flag fails closed instead of inheriting it.

**Provenance is single and recorded.** A child names exactly one parent, and the ledger takes that relation from the
parent's own session and admitted execution, never from an argument the model supplies; a Task conversation that
creates work without its execution identity is refused. Orchestration does not nest: a child may not be an Orchestrator
Task, so the chain is one orchestrator deep. A **root** Task is one the owner asked for directly in a Conversation, so
its parent session names that Conversation. A legacy row that predates lineage may name no parent, but it still records
the turn it came from; the legacy `delegate_work` path keeps its own parent-turn provenance unchanged.

**The wait is the yield.** `wait_for_children` ends the current Pi run; it does not itself park the Task or release the
lease. Once Pi reports that exact run settled, the watcher either parks the Task as `waiting` and releases the lease, or
queues the same execution immediately when a child outcome is already owed. It must be the round's sole tool call; a
round that shares it with another call is refused rather than raced into a park, and every refusal is the same typed
contract the other Task tools answer with - a stable code, the rule responsible, the measured round, and only the moves
this caller actually has. The round's shape is named apart: a genuinely shared round is `wait_round_shared` with its call
count and the same call again as its one move, while one recorded slot that names another call (`wait_round_foreign`) and
no recorded call at all (`wait_round_absent`) have no move, because an identical retry meets them unchanged. The ledger's
admission fences - a Task this ledger no longer has or has finished, an execution that is not running or has moved, an
admission pending, withdrawn or absent, a submission that is not the admitted one, an accepted finish, a wait already
armed, another execution's key, a caller that is not an Orchestrator Task - carry the ledger's own sentence and offer no
retry. `wait_nothing_to_wait_for` is the one fence that offers a move: the work itself. A storage or lock fault answers
`wait_unavailable` with this boundary's fixed sentence, never the failing error's text, and offers retry. A refused wait
arms nothing. The wake freezes one FIFO event sequence at that moment, not while the Task is parked, so a lost
acknowledgement re-drives the same wake instead of consuming the next event.

**A child outcome resumes the same Task and session.** The wake keeps the orchestrator's execution identity and its
`task-<task id>-<execution id>-wake-<seq>` request id, so a restart continues the same child conversation with the same
pinned Blueprint and history rather than admitting a new one. One outcome is acknowledged once, against the parent's
frozen sequence and the admitted submission.

**A person's turn outranks a child event.** An orchestrator with an open Inbox item is never woken over it: the resume
slot names the item an answer resolves, an open item is the same fact before the row is rewritten, and the child event
stays owed until that turn ends.

**A root outcome reaches the Conversation without new wire.** Except for [private review handoffs](../plans.md#private-review-handoff-delivery)
that use normal notices, a root Task's terminal outcome becomes a pod-local Pi
Durable steer into the originating conversation, under the ledger-derived `manolo.task-update:outcome:<seq>` event id.
It goes through the pod's Task-update seam, which checks the existing web session's destination - private, Task-enabled,
and exactly that conversation - and Pi's steer admission; it does not take a user turn's authority or write a turn.
There is no new relay RPC and no relay-side state; the existing Chat notice route for Inbox items and Task outcomes
remains the visible record.

### Limits of this slice

These are measured limits, not silent downgrades:

- No explicit tool for an orchestrator to update the Conversation mid-workflow. `report_progress` is visible in Task
details; an owner update still waits for the next human turn.
- No watchdog. A parked orchestrator has no 30-minute timeout: a child outcome that never arrives leaves the wait owed and
visible in the task list instead of being timed out.
- A buffered child outcome is not delivered in the same run that an Inbox answer resumes the orchestrator. The answer's
  own wake resolves first; the outstanding outcome waits for a later one.
- No reparenting (#54): the parent relation is fixed at creation.
- The 50/10 limit is Conversation context pruning, not a rule for owed child outcomes; this slice adds no
  child-outcome pruning.
- The model's synthetic reply to a steer is not rendered as a normal Chat turn.

## Conversation Blueprint

The single `role: "conversation"` Blueprint supplies the main conversation's instructions, resolved model profile, and
optional exact tools. It is re-read for each new turn: an operator edit applies to the next turn, while a retry of an
already-admitted turn keeps the settings and history it was admitted with. If the selection changes while another run is
live, the new turn is refused until the session is idle. An unavailable profile or tool fails the new turn rather than
substituting another.

The three selections are applied explicitly, so removing one resets the conversation instead of leaving the previous
value behind: an omitted or `null` tool list restores the worker's default tool set, an empty list offers no tools, and a
removed profile restores the worker's default model and configured reasoning level (clearing the stored level only when
this worker has no default). Removing the whole conversation Blueprint takes the same path: the conversation returns to
the worker defaults, while already admitted turns and retries keep the settings they were admitted with.

A conversation Blueprint is never a delegation target. Only legacy text Blueprints are offered to `delegate_work`; a
configured Task bundle cannot run as an ungoverned work-session child.

In browser Chat, **Model profile** can override the default model and reasoning for that owner's conversation without
losing its history. The picker offers reachable named profiles; **Default** follows the conversation Blueprint or worker
setting. The preference is saved on the worker and applies to newly admitted turns, not a running turn or replay.
Switching it does not change the Blueprint's instructions or tools, messaging conversations, or Task profiles. If a
saved profile becomes unavailable, choose another or return to **Default** instead of silently running another model.

Chat shows the estimated active context against the selected model's context window and the conversation's recorded
token totals. Expand **Token usage** under a settled turn for its recorded model steps. **Tasks → Execution → Details**
shows the same metrics for the Task's own execution. Uncached input, output, cache reads and cache writes are separate
counters. Conversation and Task totals come from Pi's durable ledger, including recorded compaction and tool usage;
they do not aggregate child conversations. The active context estimate excludes compacted-away history and queued input,
and is not an exact prediction of provider tokenization. Providers that don't report usage may leave counts unavailable.

## Pinning and revision

A Task pins a **snapshot** at creation: role, description, rendered instruction text, exact tool names, the resolved
profile values, the resolved repository values, and file hashes. The revision is the SHA-256 of that canonical content,
so editing a file or profile is a new revision. The worker ledger stores the snapshot; dispatch reads the snapshot, not
a mutable path. A Task queued before an edit keeps its old text and policy, and a retry keeps its history.

For an opted-in Blueprint, `create_task` includes the active pod global context bundle's SHA-256 revision as
`globalContextRevision` in the snapshot hash. Before the first bundle exists, creation pins no guidance; saving a
bundle later does not change that Task. If the worker cannot determine the active revision, creation fails. At first
admission the worker reads the pinned revision; if it is unavailable, the Task blocks until that revision is restored.
It never uses the latest bundle instead. Existing Tasks and non-opted-in Blueprints keep their original behavior and
revision hashes.

The saved Blueprint policy survives an edit or removal of the manifest Blueprint and the named profile it pinned.
The worker validates the pinned provider, model, and reasoning level against the catalog it can actually reach,
never against a current alias, and never substitutes. On a `model-proxy` worker a pinned model with usable token
limits stays available as long as the proxy's `GET /v1/models` list includes it, even if the manifest profile is removed;
discovery stays restricted to the profiles the current manifest declares. An unavailable pinned profile, unknown tool, invalid
repository, or missing worktree blocks the Task with a visible reason and the same execution identity; restoring the
worker or workspace resumes it.

The assignment is not dispatched over a wire any more: the ledger, the scheduler and the child admission are one process,
so the snapshot, profile, review binding and finish rule travel from the ledger row straight into the child's own commit.
There is no versioned admission route and no capability probe to negotiate with; a pinned snapshot that this worker cannot
serve is refused as a blocked Task with the same execution identity, never substituted with defaults.

**A requested revision is a constraint on a new create.** `create_task` accepts an optional `blueprintRevision` alongside
`blueprint`. The worker resolves both against the catalog in force and admits the create only when that id exists and its
content-addressed revision is exactly the requested one; otherwise it writes no Task and substitutes nothing. A malformed
revision and a revision without an id are refused the same way. The refusal keeps its stable code -
`invalid_blueprint_revision`, `blueprint_revision_requires_blueprint`, or `blueprint_revision_mismatch` - and carries the
blueprint id, the requested revision and, for a mismatch, the revision in force as `observed` facts.
Those are content-addressed hashes of the recipe, and the refusal never echoes instruction text, a file path, or a credential. A resolved request is pinned like any other create: the
Task's own snapshot is what dispatch reads, so a later publish or restore cannot move it.

**The catalog revision and the resolved digest are two different hashes.** `blueprintRevision` names the revision of the
Blueprint recipe in this worker's catalog. The Task row's `blueprint.revision` is the sealed snapshot's own digest, which
also covers the resolved profile values and any pinned global context, so it can differ. When a create names a catalog
revision, the sealed snapshot records it as an optional `catalogRevision`, and `create_task` answers with both - `revision`
is the resolved digest and `catalogRevision` is the value a later pin must name while that revision is in force. Passing the
resolved digest as `blueprintRevision` is a mismatch, not a second way to pin the same Task. The field is inside the sealed
content, so verification covers it; a snapshot sealed before the field existed carries none and still verifies, and an
unpinned create is sealed exactly as before. A legacy text Blueprint has no sealed snapshot, so its Task row keeps the
catalog revision itself as `blueprint.revision`.

Two real workers with incompatible catalogs are covered end to end, not only against one store:
[`test/two-worker-blueprint-catalog.test.mjs`](../../test/two-worker-blueprint-catalog.test.mjs) files Tasks through each
worker's own `create_task`, publishes a revision through the owner API, and asserts that a cross-catalog or stale revision is
refused with no Task row or workspace written while a replay answers the committed Task and the pinned Task still runs its
own instructions, profile and tools. Two concurrent Tasks from one conversation under different Blueprints keep that one
identity and their own workspaces, which the same file proves.

The owner-authorized detail read reports all three facts it can prove: the Blueprint id, the resolved revision, and - only
when the sealed snapshot recorded one - the requested `catalogRevision`, beside the pinned profile's id, model and
reasoning level. It is the same read behind the workspace's Task detail and the worker's `get_task`. The list projection
carries the resolved revision and the pinned profile and never the requested one, so a list can filter and a quick view can
name the Blueprint without claiming which revision was asked for. Nothing of the snapshot itself crosses either read: no
instruction text, tool names, repository binding, file hashes or paths. A UI that speaks to an older worker simply has no
requested revision to show and must not infer one from the resolved hash.

The tool boundary is the harness's, not only `execute()`'s. Pi repairs a model's arguments before the schema sees them, and
its coercion turns `null` for an optional property into an absent one, which would silently pin whatever revision is in
force. `create_task` therefore inspects `blueprintRevision` at the repair boundary and refuses null, an object, an array, a
number, or an oversized value with `invalid_blueprint_revision`; a wrong-shaped value is never echoed back along with the
rest of the call's private arguments, as a schema validation error would. That code and its first sentence are stable, and a
call that is also wrong somewhere else is told both at once: the pin's fault travels with every other safe fault of the same
call, each parameter named once, the measure of the pin's own bound, and what did already pass.

Every other declared argument is answered at that same boundary, because Pi's schema refusal quotes the whole call
("Received arguments:" and the argument object) and that text is persisted as the tool result's content and as its
`invalid_arguments` diagnostic. A title that is an object, an empty title, a misspelled key, a `profile` that is not one of
the ids this tool lists, or a `notBefore` that is not plain text is refused by `create_task` itself, with
`invalid_arguments`, the rule `create_task.arguments` and every safe fault of that one call at once. The repair repeats the
checks the schema declares - it never widens them, and the schema still refuses anything the repair returns - and it
refuses only what the schema could not coerce into place or would have refused on length alone, so a call that used to be
admitted is still admitted. The refusal publishes shapes and lengths, never values, and never names an undeclared key: a key
is the caller's text too. If this worker cannot read its own Blueprint or
profile catalog - an unreadable local revision, a pointer to bytes it cannot load - the create is refused with
`blueprint_catalog_unavailable` and nothing is substituted. That message names no volume, path, or offline repair step;
those are operator facts, not model-visible ones.

**`notBefore` is read by `Date.parse`, so its accepted syntax is wider than ISO date-time text.** The repair checks only
that it is plain text within the field's 40-character bound; the instant itself is decided by the scheduling check in
`execute()`. ISO date-time text (`2026-12-31T16:00:00.000Z`) is the form this documentation and the Tasks view show, and it
is the form to send. The reader also accepts a bare date (`2030-01-01`) and forms such as `Jan 1 2030` or `2030/01/01`,
because those are what it has always accepted and a call that was admitted keeps being admitted: this is a compatibility
reader, not a narrower one. A string it cannot read (`tomorrow`) is refused by `create_task`'s own scheduling check with
`invalid_not_before` and the rule `create_task.schedule`, never by Pi's echo of the call. An instant already past is not
refused - the Task is queued and already due - and one beyond a 366-day horizon is clamped to that horizon rather than
rejected.

Discovery follows the same boundary. The worker's own `create_task` tool description lists each Task Blueprint it can offer
as an id with its catalog revision, so a caller already authorized to create Tasks can name exactly what it asked for. That
is the worker's catalog, not a Board field: a Board projection that displays a Blueprint is a separate change and may show
only the id and revision this worker reports, never the instruction text, file paths, or model outputs behind them. A
revision that has left the catalog stays readable on an existing Task, and a replay of its create answers the committed
Task instead of resolving the catalog again.

## Profiles

Profiles are resolved against the models the worker can actually reach at startup. An unresolvable profile is dropped,
and Task Blueprints that reference it are not discoverable. A profile may name a provider; it must match the worker's
configured provider (or `model-proxy`). A different provider requires its own worker deployment, not a silent fallback.

The `model-proxy` catalog is authoritative. The worker reads the proxy's OpenAI-compatible `GET /v1/models` at startup
and advertises only the ids it lists; a configured alias the proxy does not serve is not offered, its profile is
dropped, and a Blueprint pinned to it is not discoverable. A configured default model that the catalog omits fails
startup. If the list cannot be read, only the default is usable, and only with explicitly configured limits. The
authorized runtime catalog is wider than today's profile aliases: `create_task`, `inspect_manolo`, the capability API,
and the Tasks view list only profiles the manifest declares.

Proxy token budgets are read at startup. Manolo uses `context_length` (also capped by `max_context_length`) and
`max_completion_tokens` from `/v1/models`. If limits are missing, CLIProxyAPI's `/v1beta/models` can supply
`inputTokenLimit` and `outputTokenLimit` for the exact authorized ID; it cannot add routes. The reported input limit
is used conservatively as a combined context ceiling, without adding the output allowance. For routes that omit
metadata, set `MANOLO_MODEL_PROXY_LIMITS` with verified limits keyed by exact proxy model ID. Configuration can
lower an advertised limit, not raise it. A default without both limits fails startup; another route without them is
unavailable until configured. Before upgrading, check the catalog with the worker's inference key and supply any
missing limits needed by deployed profiles. Restart workers after changing limits. Pi Durable compacts against the
selected model's context ceiling, with smaller reserves and retained tails for narrow windows. The worker caps each
request by both the output limit and the estimated room left; upstream tokenization is still authoritative.

`create_task` accepts `profile` to override the Blueprint profile, or to pin a profile with no Blueprint. The
orchestrator sees short Blueprint and profile descriptions in the tool description and in `inspect_manolo`, chooses the
specialized Blueprint when it fits, and otherwise uses the generic Task (or no Blueprint, keeping the worker defaults).
A consequential repository ambiguity is a question for the owner, not a guess.

## Instructions and precedence

The child receives, in order: the Task worker rules, the trusted GitHub policy, the Blueprint text, and the workspace
description. An opted-in Task receives its pinned pod guidance below those rules. For Tasks with the `read` tool,
skill discovery uses the Task's own workspace: if a repository skill and a pod skill share a name, the repository
skill wins.
Repository files such as `AGENTS.md` are part of the Blueprint text when the manifest names them. Repository and pod
guidance cannot change tools, model, profile, repository binding, or the finish rules.

The Task worker rules are one text (`TASK_CHILD_RULES` in [`src/task-tools.mjs`](../../src/task-tools.mjs)) shared by
every Blueprint, so they also state where a deliverable goes. When the deliverable is read-only findings for the owner -
a design, review, investigation or recommendation - the Task submits it through `post_inbox` with kind `report` by
default; a progress note, a final message or the finish summary is not the deliverable. If the owner already approved
the substance, a report the owner asked to record says so instead of reopening the decision. For any Task, a material
ambiguity in scope, target, acceptance criteria, risk or approval is one focused `question` asked before guessing,
after checking what the existing evidence settles; related open questions travel in that item's body,
and small reversible details do not justify a pause. Implementation work keeps its ordinary commit/PR and `finish` path
unless the owner asks for an Inbox report or review, and an explicit owner instruction may change the routing, for
example to report in chat only.

Both kinds park the execution: `post_inbox` records the item, marks the Task waiting and releases its slot, then holds
no process. The owner's answer closes the item, queues the same Task and resumes the same child conversation with the
response; the Task then uses that actual response and calls `finish` when the work is done. `post_inbox` itself never
completes a Task. This is instruction text, not enforcement: the tool schema and receipts are unchanged, routing is
not derived from which tools ran, and no run is forced into a report or a question by a heuristic.

## Finish gate

A Task succeeds only after the child calls `finish`. The tool validates the workspace read-only and returns an
actionable error instead of ending a dirty or unverifiable Task. Acceptance is a **one-way durable boundary**:

- the relay stores the finish receipt and evidence; the worker's final turn then settles the Task;
- a replay after acceptance reads the relay receipt or the worker's marker without sampling Git again, so a workspace
  change after a lost acknowledgement cannot block recovery;
- a later failure settle cannot downgrade it, and no further `post_inbox`, progress, or other tool call runs. The yield
  guard blocks every tool after acceptance except an idempotent `finish` replay;
- an explicit cancellation after acceptance is still the owner's terminal decision; a success settle from the stopped
  execution is refused;
- an accepted finish also settles a Task whose execution has since disappeared. A lost resume acknowledgement, an
  `unknown_execution` reply, or an exhausted dispatch retry budget is reconciled from the receipt (and from the
  worker's own delivery receipt for an Inbox item), never turned into a failure;
- a required pull request is structural evidence: canonical `https://github.com/<owner>/<repository>/pull/<number>`, the
  accepted commit, and — when the repository has a GitHub destination — exactly that destination. A URL that only
  becomes canonical after normalization is refused. No live GitHub request is made.

A final turn without `finish` is never success. The first one gets exactly one durable corrective turn in the same Task
and session; a second one fails the Task. The counter lives in the execution record, so a worker restart does not grant
another correction. The relay refuses a success settle that has no finish acceptance unless the row is a genuinely
legacy assignment: one that records no pinned snapshot, no profile, no review binding, and no pull-request requirement.
That condition is checked independently of `finish_required`, so a migrated or hand-edited row cannot bare-settle its way
around a required pull request or a pinned assignment. Tasks created before this protocol keep the legacy settle behavior
so a queued or in-flight Task is not stranded.

Settlement is confirmed from the relay, not assumed. A 409, timeout, or exhausted retry budget leaves the local
execution non-terminal and preserves the workspace; a restart replays the same settle. Cleanup runs only after an
authoritative done/failed/cancelled state, and only a successfully handed-off or untouched tree is removed. Clean
detached work, worktrees switched to another branch, unhanded commits, dirty work, and local-only scratch files are
preserved with recovery metadata.

Every outbound dispatch or resume is an obligation with an **epoch**, not just an execution identity. The relay stamps
the epoch on the RPC it sends, a block opens a new one, and an acknowledgement only clears the obligation it belongs to.
A delayed start acknowledgement therefore cannot erase a block the worker reported while that RPC was in flight and leave
the Task running with nothing scheduled. A delivered Inbox response clears the resume slot *and* returns the Task to a
plain execution obligation in the same statement: if the workspace is lost after the answer reached the child, recovery
re-dispatches to the same admitted execution (continuing it) instead of scheduling a resume with no item left to deliver.

## Repository Tasks and worktrees

A Blueprint repository binding is operator-managed. On the first execution the worker:

1. clones/fetches the configured remote into a per-process bare mirror, and resolves the exact base commit;
2. records that SHA and creates `task/<task id>` plus a persistent Git worktree under the worker data directory;
3. records the worktree path in the execution record and uses it as the file/shell cwd.

A retry or resume reuses the same worktree with no fetch or rebase. The worktree must prove its identity: the recorded
mirror, branch, repository hash, and Git toplevel all have to match. A missing worktree, a replaced path, or a switched
branch blocks recoverably with a visible reason; it is never re-created or silently switched. Dispatch, resume, and
every Task tool check this identity. While a run is live, a workspace that disappears or is switched is reported as a
recoverable block: the Task does not spend its corrective turn or fail, the reason is shown in the Tasks list and detail,
and once the recorded path is restored the same execution continues in the same conversation.

Two Tasks in one repository get independent worktrees *and* independent Git common dirs. The shared seed mirror
(`<remote hash>.git`) is a read-only object store: the worker fetches it, never checks it out, and it carries no Task
remote. Each Task gets its own persistent bare store (`task-<task id>.git`) seeded with **objects only** plus the refs
this service fetched from the configured remote (kept under a private namespace, never as a branch). It is deliberately
not a clone: a clone of a shared mirror would inherit every local branch that mirror happens to hold — including other
Tasks' unpublished work — and would leave a writable `origin` pointing at another Task's future. The Task store has no
remote at all, so a routine `git push --all` has no destination and cannot publish another Task's refs; the handoff URL
in the instructions is the only push target. Its worktree, refs, `git stash`, hooks, and config cannot be read or
rewritten by another Task. Only the service's short admin operations (fetch, worktree add/remove) serialize, never Task
runs. Immutable seed packs are hardlinked (copied across filesystems) so seeding stays cheap. A record written before
per-Task stores keeps its existing worktree and Git directory in place: it is adopted only after the record's shared-mirror
registration is proven (the worktree's Git common dir is exactly the mirror the recorded remote names, the worktree is
registered there at its recorded path, and HEAD is still the recorded branch), and a replacement clone at the old path
fails closed with the old record untouched rather than being adopted.

A Task's handoff destination is metadata, not a named remote in its clone, so creating Task B cannot rewrite Task A's
push destination. The child receives the exact handoff URL and its `task/<task id>` branch in its instructions.

A **review Task** binds a finished source Task's exact handed-off commit and comparison base. It gets its own worktree
on branch `review/<task id>` at that commit, never a mutable branch tip, and it does not depend on the current upstream
base branch still existing: the pinned commit and base are objects. Sources are tried in order — the source Task's own
retained store (resolved from its trusted workspace record, and only after its recorded remote, handoff, and location
inside this service check out), its shared store, this repository's seed, then the configured handoff by exact object.
Only the two pinned commits move, under a private ref; no branch is copied and no tip is ever chosen. A commit that no
proven source can provide fails `review_commit_missing` rather than falling back to the tip. Its finish evidence and
instructions record the source Task, both SHAs, the source branch, and the handoff remote. A review binding recorded
before the source branch and handoff were part of that evidence is completed from its validated dispatch evidence — the
same exact commit and base — without moving the checkout. The Orchestrator and Task history expose the same evidence.

When an assignment explicitly requires a pull request, `finish` fails closed without a structured GitHub pull-request
URL bound to the accepted commit. That refusal is the [structural finish contract](github-policy.md#structural-finish-refusals):
it names the validator's fault and the URL's shape and length, never the URL's owner or the configured handoff, and the
only move it offers is a retry with the URL of an existing pull request that the unchanged validator accepts. It never
asks for a pull request to be created or re-opened. This is evidence validation, not a live GitHub
API check; no pull request is published automatically, and `finish` never merges or confirms a merge. Whether the child
may merge its own pull request is the trusted [GitHub policy's](github-policy.md#merging-a-tasks-own-pull-request) one
narrow exception for a first-party implementation Task; the service itself still holds no merge action.

The worktree is a working arrangement, not a security boundary. The shell is not a sandbox: it can run installed
binaries and read credentials the pod exposes. No external worktree setup hook runs.

`finish` is read-only. It rejects a dirty worktree, including untracked files, and it reports ignored files as well
(`--ignored=matching`, including output in nested directories that a plain status omits): it never deletes them, so the
child must move or remove what it no longer needs (`git clean -fdX` after checking) before finishing. Cleanup preserves
a worktree that still holds ignored work instead of removing files Git does not track. An unchanged worktree may finish
without a handoff. A commit beyond base must already be on the configured handoff remote at the Task branch and match `HEAD`
exactly; the check runs `ls-remote`, it never commits, pushes, resets, or deletes. After a terminal outcome, cleanup
removes only a clean worktree that is still on its recorded Task branch and leaves a tombstone; dirty, switched, or
local-only work is preserved with the recorded branch and commit.

Review handoff targets the exact Task branch commit, not a mutable branch. A pull request is created only when the owner
asks; this slice has no automated PR creation or live GitHub verification.

## Remaining gaps

These are measured limits of this slice, not silent downgrades:

- No automated pull-request creation, merge, or deployment. `finish` records the exact handed-off commit, branch, and
  remote, but a PR is still an owner action. Merging is instruction-level only: the trusted
  [GitHub policy](github-policy.md#merging-a-tasks-own-pull-request) permits a first-party implementation Task to
  squash-merge its own green, head-pinned pull request; no app code watches CI, merges, or verifies the merge.
- Pull-request evidence is structural (URL plus commit), not a live GitHub API verification. The Task fails closed
  when the required evidence is missing.
- A review binding needs a finished source Task with recorded handoff evidence. A read-only source with no commit has
  nothing to review.
- Profiles resolve within the worker's configured provider catalog (or proxy catalog). A profile naming another provider
  is dropped, so it is not discoverable; a Task pinned to it is refused.
- Terminal cleanup is opportunistic in the worker that observes the terminal outcome. A worker crash before cleanup
  leaves the worktree and tombstone untouched for recovery; nothing recreates it.
- There is no mixed-version Task rollout: the child admission happens inside the pod, so a Task cannot be handed to a build
  that speaks a different contract. New Tasks always record `finish_required=1`, and a bare settle is accepted only for a
  legacy row that carries none of the pinned fields and no pull-request requirement, whatever its `finish_required` says.
  `MANOLO_TASK_FINISH` was removed with the wire; the chart still templates its `taskFinish` value, and it is inert.
- A worktree preserved for ignored or unhanded work stays until an operator removes it, because cleanup is
  opportunistic. A workspace lost repeatedly stops continuing after five attempts.
- The local bundle store has no delete-to-return-to-GitOps action: an import is once, a publish and a restore are the two
  edits, and the GitOps bundle takes over again only in a worker whose data directory has no `blueprints/` pointer.
- The catalog advertised to the model (`create_task`'s own description, `inspect_manolo`) is read when the worker starts, so
  a Blueprint published afterwards is selectable by name and resolvable per call but is described only after a restart.
- A revision is held to the operator's repository map when it is published or imported. A revision that is already
  retained keeps working if the GitOps map later changes, because the Tasks pinned to it must keep resolving; nothing
  re-validates a stored revision against a newer GitOps bundle.
- The provenance check compares the stored revision's digest with the bytes on disk when the bundle is read. A file added
  to a revision directory that the manifest does not name is neither read nor reported.

## Wiring and rollout

Worker environment:

| Variable | Meaning |
| --- | --- |
| `MANOLO_BLUEPRINTS_DIR` | Bundle directory with `manifest.json`. |
| `MANOLO_WORK_BLUEPRINTS` | Legacy text map; still accepted beside a bundle directory. |
| `MANOLO_PROVIDER`, `MANOLO_MODEL`, `MANOLO_THINKING_LEVEL` | Default model and reasoning when no profile applies. |
| `MANOLO_MODEL_PROXY_URL`, `MANOLO_MODEL_PROXY_KEY` | Proxy runtime; the proxy's `GET /v1/models` list is the authorized catalog, and profiles are resolved from it. |
| `MANOLO_MODEL_PROXY_LIMITS` | Optional JSON map, for example `{"vendor/model":{"contextWindow":32000,"maxTokens":4000}}`. Both are positive integers, with `maxTokens` below `contextWindow`. In Helm, set `agents.<id>.modelProxyLimits` to the equivalent mapping. |
| `MANOLO_MODEL_PROXY_TEXT_ONLY` | Optional comma-separated list of exact served IDs that cannot accept an image, for example `vendor/text-only`. Every other route is declared image-capable, so a Telegram photo, a pasted picture and an image a tool read reach the model as an image; Pi replaces one with a placeholder on a route named here. In Helm, set `agents.<id>.modelProxyTextOnly` to the same list. |
| `MANOLO_TASK_TICK_MS` | Scheduler interval. Claims, lease renewal, reclaim, abort debts and owed admissions are driven from this tick, not from a transport. `0` runs recovery once and starts no tick. |
| `MANOLO_TASK_SLOTS` | Optional positive integer: how many background Task executions this worker runs at once. Unset means no total bound. See [execution capacity](README.md#execution-capacity-and-the-worker-slots-that-bound-it). |
| `MANOLO_TASK_PROFILE_SLOTS` | Optional comma-separated `profile=count` pairs, for example `fast=2,reasoning=1`, with `default` bounding every row the map does not name. Unset means no per-profile bound. See [execution capacity](README.md#execution-capacity-and-the-worker-slots-that-bound-it). |

The Task surfaces remain gated by `MANOLO_WORK_SESSION_AGENT`. An unconfigured worker keeps its old default model, no
Blueprint, and the default tool set, but still requires `finish` for new Tasks. Drop `MANOLO_BLUEPRINTS_DIR` to return to
the legacy behavior without changing the ledger; pinned snapshots already stored on Tasks remain runnable, and on a
`model-proxy` worker a pinned profile keeps resolving as long as the model is served and has usable token budgets. Nothing here is
enabled in the checked-in production configuration yet: the Tasks rollout still needs `MANOLO_WORK_SESSION_AGENT`, and a
demo credential guard would reject simply flipping it.

The Helm chart wires the same settings with safe defaults. `agents.<id>.blueprintsDir` points at a bundle directory
already inside the container; `agents.<id>.blueprintsMount.configMap` or `.secret` renders an operator-owned bundle
read-only at `/blueprints` and sets `MANOLO_BLUEPRINTS_DIR` for that worker. The two are mutually exclusive, a mount
name must be a Kubernetes object name, and unset means no bundle and no extra volume. A configured directory without a
readable `manifest.json` fails worker startup, and `test/deploy-blueprints.test.mjs` renders and validates the chart.
