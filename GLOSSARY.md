# Manolo

Language for task orchestration. See [Task orchestration](docs/tasks/README.md) for what ships in this checkout and what is still design.

## Language

**Conversation**:
The user-facing exchange with Manolo in web chat or a messaging thread.

**Context cut**:
The eviction of the oldest complete runs from the active context of a Conversation whose model window is 500k-1M tokens. It happens at the high-water mark of the usable input and stops at the low-water mark, and it is committed once as a `head` marker, so the next request derives from the retained range instead of deciding again: a restart, a retry, a config change, or a model switch cannot put an evicted run back. The fixed instructions and tool definitions always survive (the marker carries them), the whole current run (its tool calls, results, and steered messages) is never touched, and nothing is summarised or deleted: the transcript, the Inbox preview, and the owner's turn history keep every turn. Task executions on the same model are not cut.
_Avoid_: Compaction or summarization, for this eviction; those name Pi's synthetic-turn behaviour, which this replaces.

**Orchestrator Task**:
An ordinary Task that owns a multi-step assignment and delegates the related Tasks, then reads their outcomes, instead of the Conversation coordinating them. It remains a Task in every other respect, including how it reports progress and pauses for input.
_Avoid_: Orchestrator, when naming a Conversation role rather than this Task.

**Task**:
One durable assignment that keeps its identity through queuing, execution, and pauses for user input.
_Avoid_: Session, when referring to an assignment rather than its execution history.

**Blueprint**:
A reusable recipe for a kind of work: explicit Markdown text, exact tools, an optional named model profile, and an optional repository binding. A task uses a particular pinned revision.
_Avoid_: Prompt, when referring to the versioned recipe rather than its text.

**Profile**:
A named provider, model, and reasoning selection that a Blueprint or Task pins. A profile the worker cannot resolve is unavailable; it is never substituted.

**Task workspace**:
The directory a Task's file and shell tools use. A repository Task gets its own Git worktree on `task/<task id>`; any other Task gets its own scratch directory. It is not a security boundary.

**Steer**:
One durable redirect of a Task that is already assigned - emphasis, order, or an extra check - written by the owner's Conversation or by the Task's parent Task, and read by the Task at a safe boundary (after a live tool round, or at the start of its next turn). A steer is not an assignment: it cannot change the Task's tools, repository, Blueprint, model, or budget, and it never grants or removes merge, deploy, or any other authority.
_Avoid_: Instruction or message, when naming a redirect that outlives the turn it was written in.

**Handoff**:
The configured remote and scoped Task branch where a repository Task's final commit is verified before `finish`. The verification is read-only, and the evidence (commit, base, branch, remote) stays visible on the Task.

**Review Task**:
A Task bound to a finished source Task's exact handed-off commit and comparison base, with its own worktree. It never follows a mutable branch tip.

**Blocked Task**:
A running Task whose worker, profile, tool, or workspace is temporarily unavailable. It keeps the same execution identity and a visible reason; restoring the condition resumes it instead of substituting another selection.

**Trigger**:
A rule that creates a new task for each matching time or event occurrence.

**Inbox item**:
A question or report awaiting the user's response. A question requests an answer; a report requests a review. A progress update does neither.

**Board projection**:
The one-way, off-by-default mirror of one owner's Task lifecycle to a self-hosted Board: an opaque Task id, the ledger's status, and the timestamp the transition was committed with, and nothing else. The pod's ledger stays authoritative and the Board is advisory, so no scheduler step waits on it; the mirror is off unless the deployment names exactly one owner, one endpoint and one token, and only that owner's scope is ever recorded.
_Avoid_: Sync or integration, when naming a mirror the pod never reads back.

**Finish**:
The child's explicit declaration that the Task's work is complete and verified. Acceptance is a one-way durable boundary: later work, progress, Inbox items, or a failure report cannot undo it. A bare final turn triggers at most one corrective turn, then fails.
