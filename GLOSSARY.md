# Manolo

## Proposed Manolo on Roam

These terms belong to the [proposed architecture](docs/roam-architecture.md), not the legacy runtime.

**Personal home** (proposed):
One person's private Manolo, across devices, conversations and kinds of work. A home is not a household.

**Household** (proposed):
A group of people and the resources they explicitly share. Membership does not confer access to personal homes.

**Project** (proposed):
A continuing area of work with its own context, resources and defaults, either Git-tracked or non-Git. A Project can contain many conversations and tasks; it is neither an assistant nor a grant of authority.
_Avoid_: Blueprint for a Project; the legacy recipe is narrower.

**Model tier** (proposed):
A category of work used for model selection: On demand, Hard, Normal or Simple. Only the person can request On demand; a tier is not a model, reasoning effort, permission or budget increase.

## Legacy Pi terminology

Language for task orchestration. See [Task orchestration](docs/tasks/README.md) for what ships in this checkout, [Primitives](primitives/README.md) for the contracts the words name, and [Board migration](docs/board-migration.md) for which owner holds which fact.

One human has one personal agent; Blueprints specialize its behavior; Boards coordinate its work; Conversations exercise judgment; executions provide the evidence.

Definitions marked **(proposed)** name a contract in an issue, not behavior in this checkout. Everything else is shipped here. A shipped word never means that a proposed feature exists.

## Language

**Agent**:
The one personal worker pod serving one human: it holds that person's Conversations, Task ledger, Blueprints, profiles and workspace, and it serves only the principals configured for it. A Blueprint specializes one Agent's behavior; it is not another Agent, and it never becomes another approver.
_Avoid_: Bot, assistant or reviewer, when naming a role a Blueprint plays.

**Conversation**:
The user-facing exchange with Manolo in web chat or a messaging thread, with its own authenticated principal, transcript and audience. A room Conversation is visible to everyone with room access; membership there is not access to a private Conversation.

**Board**:
The upstream record for shared work more than one person's agent touches, and the target owner of shared tasks and threads, lead claims, dependencies, holds and permitted outcomes. It is not a second scheduler and not a copy of a pod's ledger. Today the deployment runs one Board as a one-way activity display only; shared coordination through it is **(proposed)** in [#101](https://github.com/lanquarden/manolo/issues/101).
_Avoid_: Ledger, for the shared record; and Board, for the pod's private work view.

**Board task**:
One thread on one Board that its owner has made into work, identified by the pair `(board, task)`. A Board task is not a Task: it records shared coordination, while the Task records the obligation this pod must discharge. Board ids are opaque strings and each board has its own id space, so a bare id never crosses a board boundary.
_Avoid_: Task, when naming a shared record with no execution here.

**Board claim**:
A lease on a Board task that makes one actor its lead. The lead can renew before the granted expiry. Releasing, completing, failing or blocking the task ends the claim. A claim is leadership over the coordination record, never a credential to execute, admit a submission, resume another agent's session or approve anything.
_Avoid_: Claim, when naming the ledger's execution lease; say which record is held.

**Board actor**:
What a Board attributes a message or task to: the verified principal alone, or `principal+profile` when a profile is named. The actor is derived from the credential the Board verified. The advisory mirror uses a named in-process handle. Its actor and principal are both `board:client:<handle>` and `me()` reports a null profile. A post by this handle is not an authenticated person's action.

**Board profile**:
A named identity inside one Board principal, for example `claude via julian`, used so one person's agent can act as several roles. It is not a principal, not an approver and not a model selector, and it is the caller's word unless the deployment pins it. A board's own handle reports no profile from `me()`. It does not grant execution authority.
_Avoid_: Profile, unqualified, which means a model profile and nothing else.

**Context cut**:
The eviction of the oldest complete runs from the active context of a Conversation whose model window is 500k-1M tokens. It happens at the high-water mark of the usable input and stops at the low-water mark, and it is committed once as a `head` marker, so the next request derives from the retained range instead of deciding again: a restart, a retry, a config change, or a model switch cannot put an evicted run back. The fixed instructions and tool definitions always survive (the marker carries them), the whole current run (its tool calls, results, and steered messages) is never touched, and nothing is summarised or deleted: the transcript, the Inbox preview, and the owner's turn history keep every turn. Task executions on the same model are not cut.
_Avoid_: Compaction or summarization, for this eviction; those name Pi's synthetic-turn behaviour, which this replaces.

**Execution**:
The record of what ran. For a Conversation it is one admitted turn; for a Task it is the ledger's execution identity and its **current** admitted Pi submission. One execution may admit successive submissions - a restart after an abort records the next - and only the current `admitted_submission_id` may settle it. An execution is trace and evidence, not an obligation: a quick branch can have an execution without becoming a Task.
_Avoid_: Task, when naming a run rather than the obligation it discharges.

**Orchestrator Task**:
An ordinary Task that owns a multi-step assignment and delegates the related Tasks, then reads their outcomes, instead of the Conversation coordinating them. It remains a Task in every other respect, including how it reports progress and pauses for input. It is the supported coordination path today and is being replaced for routine work by declarative plans and exception branches; it is not removed before that replacement is proven.
_Avoid_: Orchestrator, when naming a Conversation role rather than this Task.

**Task**:
One durable assignment in this pod's ledger that keeps its identity through queuing, execution, and pauses for user input. A Task is local: shared coordination records are Board tasks, identified by `(board, task)`.
_Avoid_: Session, when referring to an assignment rather than its execution history; and Task, for a Board's shared record.

**Plan** (proposed):
A known workflow declared once, with success dependencies, verified output bindings and typed outcome gates, so routine transitions need no Orchestrator Task and no model turn. It is Manolo input, not a native Board file, and it grants no merge or deploy authority. Task dependencies and triggers do not ship here.
_Avoid_: Workflow engine or scripting engine, for this declaration.

**Exception branch** (proposed):
One bounded branch forked from the originating Conversation when judgment is needed - a rejected review, an ambiguous result or a conflict. It investigates, steers within the existing contract, files authorized corrective work, requests a decision or reports a blocker, and returns one summary with a trace link. It cannot broaden consent or override a failed gate.

**Decision** (proposed):
A typed question attached to work, with one immutable offer, one admissible answer and a durable receipt naming who answered, human or agent. Discussion, a schema block and an unblock are not decisions; an identical retry returns the receipt.
_Avoid_: Approval, for the Inbox question that exists today; that is a request for an answer, not consent to an effect.

**Blueprint**:
A reusable recipe for a kind of work: explicit Markdown text, exact tools, an optional named model profile, and an optional repository binding. It specializes one Agent's behavior and is not a principal, an approver or a second Agent; a task uses a particular pinned revision.
_Avoid_: Prompt, when referring to the versioned recipe rather than its text.

**Model profile**:
A named provider, model, and reasoning selection that a Blueprint or Task pins. A profile the worker cannot resolve is unavailable; it is never substituted. It is not a Board profile and not a Board assignment field.
_Avoid_: Profile, unqualified, and inference identity, when naming this selection.

**Task workspace**:
The directory a Task's file and shell tools use. A repository Task gets its own Git worktree on `task/<task id>`; any other Task gets its own scratch directory. It is not a security boundary.

**Steer**:
One durable redirect of a Task that is already assigned - emphasis, order, or an extra check - written by the owner's Conversation or by the Task's parent Task, and read by the Task at a safe boundary (after a live tool round, or at the start of its next turn). A steer is not an assignment: it cannot change the Task's tools, repository, Blueprint, model, or budget, and it never grants or removes merge, deploy, or any other authority.
_Avoid_: Instruction or message, when naming a redirect that outlives the turn it was written in.

**Handoff**:
The configured remote and scoped Task branch where a repository Task's final commit is verified before `finish`. The verification is read-only, and the evidence (commit, base, branch, remote) stays visible on the Task.

**Review Task**:
A Task bound to a finished source Task's exact handed-off commit and comparison base, with its own worktree. It never follows a mutable branch tip, and its verdict is a closed value: "go", "go_with_nits" or "no_go", with "unstated" reserved for a review that gave none. A review completes successfully with a negative verdict; it cannot release integration.

**Blocked Task**:
A running Task whose worker, profile, tool, or workspace is temporarily unavailable. It keeps the same execution identity and a visible reason; restoring the condition resumes it instead of substituting another selection.

**Trigger** (proposed):
A rule that creates a fresh Task for each matching time or event occurrence, with an admission key per occurrence and a catch-up policy. Scheduling one existing Task for later is not a Trigger: it only sets its not-before time.

**Inbox item**:
A question or report awaiting the user's response. A question requests an answer; a report requests a review. A progress update does neither, and an item is not consent for any effect. The answer, its receipt and the intent to resume the same Task commit together, so an identical retry returns the receipt and a conflicting one is refused.

**Board projection**:
The one-way, off-by-default mirror of one owner's Task lifecycle to a self-hosted Board: an opaque Task id, the ledger's status, and the timestamp the transition was committed with, and nothing else. The pod's ledger stays authoritative and the Board is advisory, so no scheduler step waits on it; the mirror is off unless the deployment names exactly one owner, one endpoint and one token, and only that owner's scope is ever recorded. It is an activity display, not a coordination record.
_Avoid_: Sync or integration, when naming a mirror the pod never reads back; and Board, when naming this projection.

**Finish**:
The child's explicit declaration that the Task's work is complete and verified. Acceptance is a one-way durable boundary: later work, progress, Inbox items, or a failure report cannot undo it. A bare final turn triggers at most one corrective turn, then fails.
