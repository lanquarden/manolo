# Task orchestration

**Status:** the durable Task slice ships with operator-owned Blueprint bundles, named model profiles, the explicit
`finish` gate, and repository Task worktrees. The rest of the agreed direction is still design. See
[What ships](#what-ships), [Blueprints and workspaces](blueprints.md), and [Deferred](#deferred). The [checked models](#checked-models) describe the agreed
lifecycle; they are not a checked distributed implementation.

See [Task tools](tools.md) for the Orchestrator and worker tool contract as implemented.

## Use Tasks

Tasks are opt-in for authenticated web chat. Set `workSessionAgent` as
described in [Work sessions](../work-sessions.md#enable-and-try-a-work-session),
then ask the agent to create a Task with a title and instructions. You can
also specify a Blueprint or a not-before time. A Task runs in its own child
conversation and is recorded in the worker's SQLite ledger.

- **Tasks** shows active work grouped by state and Blueprint. **History**
  contains terminal Tasks with status, Blueprint, and text filters.
- **Activity** defaults to the same Tasks surface on its other view: one feed of this
  owner's private Task activity, the loaded Active rows and History pages
  merged into one row per Task and ordered by the ledger's last recorded
  update. Each row states when it last changed, or that no time was recorded.
  Its Status, Blueprint and Search filters narrow only the rows already loaded
  and the panel says how many that is; the ledger has no time filter, no active
  cursor and no newest-first query, so a filter issues no read. Switching the
  rail between Tasks and Activity moves the one panel, not a second reader: it
  reads nothing and keeps the list, its pages and the selected detail. A Task
  is never presented as an execution or a run - the ledger records an
  execution only for work it admitted - so a queued Task appears here as
  queued, with no run invented for it. A row opens the same detail and leaves
  the same `/?task=` link. A direct `/?section=activity` link opens Activity directly
  (and `/?section=activity&task=<taskId>` opens that Task inside Activity). Back
  returns to the feed with its filters, loaded
  pages and keyboard; a reload of a bare `/?task=<taskId>` link opens the same detail on the Tasks
  tab, because the link names the Task and not the tab it was opened from.
- [**Quick branches**](../workspace.md#inspect-quick-branches) in Activity reads only published #102 traces.
  The delegated owner API (`GET /api/agent-workspace/v2/branches`, optional exclusive `before` entry ID,
  and `GET /api/agent-workspace/v2/branches/<traceEntryId>`) derives the private Conversation and grant
  reader from the owner's web session key, not the URL. The worker checks the host entry, association,
  placed origin, Pi fork and submission, publication and unrevoked grant before listing a summary or
  opening the fork. The grant is checked again after rendering. Only explicit Web authorization can start a second opinion.
  The signed preview binds the origin, exact Pi configuration, prompt and watchdog duration. The watchdog
  requests cancellation for a still-live submission at the next sweep, not at a hard deadline. A completed
  result can win that race. A restart can retry inference within the same Pi submission; publication is deduplicated.
- Open a Task to see progress, a blocked reason if any, the Inbox item, and
  the outcome. The facts at the top name the Blueprint and its resolved
  revision, the catalog revision a create requested when it recorded one,
  the pinned profile and model, and the recorded `executionId` across pause,
  resume, restart, and settlement (or explicit non-fabricated unavailable notices
  when a legacy or standalone Task lacks Blueprint, plan, or execution metadata).
  Choose **Execution → Details** for retained
  messages and tool calls, including across resumes and model-context
  compaction, and for the health line: history completeness, last
  progress, model requests, tools, pending calls, a repetition streak, any
  timing finding, and — when a Task is held after bounded recovery — its durable
  hold reason, failure class and permitted **Release hold** / **Cancel task**
  actions over that same authorized read. When no hold is active, the health
  panel offers no controls, and it says when the evidence is partial or
  unavailable rather than drawing "healthy".
  Open **Evidence** to inspect retained prompt and tool fingerprints, model
  request budgets, dispatch attempts and any matching evaluation reading without
  revealing prompt text.
- A Task that is eligible but not being admitted says why, and what releases
  it: the worker's execution slots in use against the bound, or the model
  profile bucket it is short of, or the time of its next admission attempt.
  The line is in the Quick view of a Tasks or Activity row and in the detail's
  facts, and it is read, never remembered - see
  [execution capacity](#execution-capacity-and-the-worker-slots-that-bound-it).
  A Task that is running, blocked, scheduled or parked on a question names no
  such wait.
- A Task's detail is a link: `/?task=<taskId>`, the ledger's own Task ID.
  Opening a Task from Chat, the Inbox or the list writes it, so a copied URL, a
  reload and a Back traversal all land on the same authorized detail, and the
  transcript stays unread until Execution is unfolded. An address that names a
  Task shows the Task even when it also names an Inbox card (`/?inbox=`), which
  the Inbox tab still opens; an address that names only a card is the Inbox.
  Back out of a detail returns to the list it was opened from with that list's
  filter, loaded pages and keyboard position intact. Selecting another tab does
  not rewrite the address, so a Task link keeps opening its detail until a
  press replaces it. The workspace's other execution link is `/?session=<id>`
  for a delegated work session, which opens inside **Conversations** (see
  [delegate from web chat](../work-sessions.md)); one address names one
  detail, so writing either link retires the other's key and an address that
  names both is the Task's. A Back to the entry that named the detail a write
  displaced returns to that detail, not to the tab the write moved the owner
  to. Closing a detail answers the key the address still names: a Task closed
  out of `/?task=<taskId>&session=<sessionId>` leaves that session's link and
  opens the session, and a session closed over a Task opens the Task. A Back
  that leaves an Inbox card as the address's only link opens the Inbox.
- A Task whose record the ledger no longer answers for this owner (`404`), or one this
  session may not read (`403 membership_revoked` / `unauthorized_actor`), clears any stale
  list or detail on screen rather than leaving prior data visible, states the reason, and stops
  the one-second running read behind the summary. Worker unavailability (`502`/`503`) renders an
  explicit outage notice distinct from an empty list or `404`, and expired Inbox or execution
  images (`404`/`410`) render an explicit expired/unavailable artifact notice instead of a broken image.
- In **Inbox**, answer a question or review a report to resume the same Task.
  The Task releases its execution slot while waiting. The response does not
  add a new chat turn; the originating chat gets durable Task notices. Every
  Inbox list, count, body, asset, response, and `#104` Task detail item read
  enforces `offerAudience` and active membership server-side (`403` on
  out-of-audience, revoked membership, or agent/Blueprint self-approval), and
  `#104` Task detail renders the exact authorized offer (revision,
  choices/recommendation, audience), actor (`human` vs `agent`), decision,
  execution, durable receipt, and earlier superseded/withdrawn offers.
- A chat can hand over the page and nothing else. `/inbox` as the whole of a message in an
  admitted private chat is answered by the relay - no model turn - with
  `<publicUrl>/?section=inbox` and the sentence that a reply in chat is not a
  decision; unset `publicUrl` is answered neutrally, rooms keep their ordinary
  behaviour, and the answer names no item, Task or offer. See
  [messaging](../messaging.md#inbox-decisions-over-chat).
- Every Task Inbox item has a title and a [body](tools.md#write-an-inbox-item)
  in plain text or Markdown. Use Mermaid for diagrams and reference Task-produced
  pictures, including mockup captures, as Markdown images. In a report, quote a
  passage or comment on an image or diagram, then send all notes in one review.
- Cancelling closes the pending item and prevents further updates from that
  execution. The worker stop is confirmed separately and doesn't undo
  actions already taken outside Manolo.

See [Blueprints and workspaces](blueprints.md) to pin instructions, tools,
a model profile, or a repository.

## Lifecycle

This is the agreed lifecycle, written once so the shipped parts read in context. The path this build runs is
[What ships](#what-ships); everything a bullet describes that is not in that table is listed under [Deferred](#deferred).

- Web chat and messaging talk to an Orchestrator. It creates and looks up Tasks in a durable ledger rather than inferring
  state from the transcript. Every delegation creates a Task; casual chat need not. The originating conversation is a
  notification destination, not the execution owner.
- Creation pins the blueprint revision and queues the Task. “Run now” is eligibility now, not a second dispatch route. A
  future not-before time keeps a Task from being eligible in this build. **Dependencies between Tasks are designed, not
  shipped** - they are under [Deferred](#deferred), and the ledger has no dependency column. An earlier design note
  recorded an unresolved dependency keeping a Task from being eligible, a dependent Task normally requiring upstream
  success, and an explicit **any terminal outcome** dependency also accepting failure or cancellation. That is history,
  not a commitment in this build. Waiting for input is never a terminal outcome.
- One parent Task may hold **two** children that are queued or running at once (`MAX_ACTIVE_CHILDREN` in
  [`src/task-store.mjs`](../../src/task-store.mjs), settable once per store as `openTaskStore(db, { maxActiveChildren })`).
  The create past the cap is refused with `fan_out_cap`, inside the transaction that would have written the row, and
  `create_task` answers with the cap and the two legal moves; nothing is queued silently behind a scheduler. A child parked
  in Inbox is `waiting`, which is not active: one slow question cannot freeze a whole fan-out. The same cap is applied to an
  Inbox answer, because answering queues that parked child and is the same increase a create would be: if the answer would
  make the third child active it is refused with `fan_out_cap` **before** the item closes, so the item stays open and
  sending the answer again once a child has finished is the retry. A Conversation's own root
  Tasks are not one Task's fan-out and are never limited.
- A model profile that confirmed it will not answer until a deadline is **skipped**, not retried: the failure cools the
  profile in the ledger (`profile_health`), the next dispatch pinned to it is refused with the profile and the instant it
  clears, and the same execution resumes when the window closes. At the deadline exactly one Task probes the profile and the
  rest keep waiting for that answer. No Task is rerouted to another profile, and none is failed *because* of a cooldown. A
  bare `429` throttle is load and cools nothing. See
  [the breaker](#a-profile-that-is-cooling-is-skipped-not-retried).
- The scheduler claims eligible work. Opening a question or submitting a report for review changes the Task to **waiting
  for input** and releases its scheduler slot. Save the open Inbox item and pending notification durably with the pause.
  Progress updates and completion summaries are non-blocking.
- The Orchestrator surfaces the notification in the originating conversation. In messaging, relay a short summary and a
  link to the authorized web Inbox item. Messaging replies are not Inbox responses in v1. A web response closes its item
  and queues the **same Task**; it does not settle the Task. An identical response retry returns the recorded receipt,
  without another execution; a conflicting or stale response cannot advance the Task.
- Completed, failed, and cancelled Tasks are terminal. Cancellation closes any pending item and fences off late worker
  results. Cancellation stops further Task progression; it does not promise that actions already dispatched to external
  systems were stopped or undone.
- A recurring schedule or event Trigger creates a fresh Task for each distinct occurrence. Dedupe admission on
  `(trigger ID, occurrence ID)`, not on blueprint or message text. An outgoing notification does not match an inbound
  message trigger. Scheduling one existing Task for Friday sets its not-before time; it is not a Trigger that creates
  another Task.
- The user-facing work list is Tasks grouped by blueprint identity across revisions. Execution history lives inside Task
  details. Grouping and history retention do not define the scheduler's authority or change eligibility.

## What ships

One durable path, end to end, for flagged web conversations. Every row is implemented, every row names the test that
asserts it, and `node scripts/check-docs.mjs` (part of `npm run check`) fails when a linked test or implementation file is
missing, when a line anchor points past the end of a file, or when none of a row's tests reach its implementation. Each
shipped tool in the Orchestrator row below has its own named behavior test in the
[shipped tool coverage](tools.md#shipped-tool-coverage) table, which the same check enforces.

| Piece | Implementation | Test |
| --- | --- | --- |
| Task ledger, claim, Inbox items, progress, operation receipts, notice claims | [`src/task-store.mjs`](../../src/task-store.mjs) (the pod's own SQLite database) | [`test/task-flow.test.mjs`](../../test/task-flow.test.mjs), [`test/task-boundaries.test.mjs`](../../test/task-boundaries.test.mjs), [`test/task-capacity.test.mjs`](../../test/task-capacity.test.mjs), [`test/task-capacity-integration.test.mjs`](../../test/task-capacity-integration.test.mjs) |
| Opt-in Chat second opinion: signed owner decision, exact fork, receipt, terminal publication and revocation without a Task | [`src/quick-branch.mjs`](../../src/quick-branch.mjs), [`web/features/chat/quick-branch.tsx`](../../web/features/chat/quick-branch.tsx) | [`test/quick-branch.test.mjs`](../../test/quick-branch.test.mjs), [`test/execution-detail-unified-browser.test.mjs`](../../test/execution-detail-unified-browser.test.mjs) |
| Private Activity: authorized, bounded #102 publication pages and exact fork transcript, read only | [`src/branch-trace.mjs`](../../src/branch-trace.mjs), [`src/owner-workspace.mjs`](../../src/owner-workspace.mjs), [`web/features/tasks/branch-activity.tsx`](../../web/features/tasks/branch-activity.tsx) | [`test/branch-activity.test.mjs`](../../test/branch-activity.test.mjs), [`test/execution-detail-unified-browser.test.mjs`](../../test/execution-detail-unified-browser.test.mjs) |
| Branch reservations beside the Task ledger: one durable row per branch execution and exact Pi request identity, counted in the same worker and profile bounds, bound to the admitted submission and released only on Pi's confirmed terminal evidence or a definite non-admission | [`src/task-store.mjs`](../../src/task-store.mjs) | [`test/branch-reservations.test.mjs`](../../test/branch-reservations.test.mjs) |
| Orchestrator tools `create_task`, `list_tasks`, `get_task`, `cancel_task`, `steer_task` | [`src/task-tools.mjs`](../../src/task-tools.mjs#L66) | [`test/task-cancel-tool.test.mjs`](../../test/task-cancel-tool.test.mjs), [`test/steer-authority.test.mjs`](../../test/steer-authority.test.mjs), [`test/task-steer-pod.test.mjs`](../../test/task-steer-pod.test.mjs) |
| Durable steer queue: `task_steers`, its boundaries, dedupe and supersede | [`src/task-store.mjs`](../../src/task-store.mjs), [`src/task-steer.mjs`](../../src/task-steer.mjs) | [`test/task-steer-store.test.mjs`](../../test/task-steer-store.test.mjs), [`test/task-steer-live.test.mjs`](../../test/task-steer-live.test.mjs) |
| Worker tools `report_progress`, `post_inbox` and the yield guard | [`src/task-tools.mjs`](../../src/task-tools.mjs#L230), [guard](../../src/task-tools.mjs#L276) | [`test/inbox-authoring.test.mjs`](../../test/inbox-authoring.test.mjs), [`test/tool-guard.test.mjs`](../../test/tool-guard.test.mjs) |
| One child execution per Task, parked on a signal, reattached after restart | [`dispatch`](../../src/task-tools.mjs), [`deliverResume`](../../src/task-tools.mjs) | [`test/task-invariants.test.mjs`](../../test/task-invariants.test.mjs), [`test/task-child-wait.test.mjs`](../../test/task-child-wait.test.mjs) |
| Scheduler loop, passive watcher restoration, recovery order and lease renewal | [`src/task-loop.mjs`](../../src/task-loop.mjs) | [`test/task-invariants.test.mjs`](../../test/task-invariants.test.mjs), [`test/task-pod-wake-integration.test.mjs`](../../test/task-pod-wake-integration.test.mjs), [`test/task-crash-recovery.test.mjs`](../../test/task-crash-recovery.test.mjs) |
| Notice selection, stamping and repair | [`src/task-notices.mjs`](../../src/task-notices.mjs) | [`test/turn-notices.test.mjs`](../../test/turn-notices.test.mjs) |
| Task routes the relay proxies for the browser | [`src/relay.mjs`](../../src/relay.mjs), [`src/worker.mjs`](../../src/worker.mjs) | [`test/task-live-retry.test.mjs`](../../test/task-live-retry.test.mjs), [`test/task-update-receiver.test.mjs`](../../test/task-update-receiver.test.mjs) |
| Blueprint bundles, snapshot pinning, profiles, finish gate, Task worktrees | [`src/work-blueprints.mjs`](../../src/work-blueprints.mjs), [`src/task-tools.mjs`](../../src/task-tools.mjs), [`src/task-git.mjs`](../../src/task-git.mjs), [design](blueprints.md) | [`test/blueprint-bundles.test.mjs`](../../test/blueprint-bundles.test.mjs), [`test/task-git.test.mjs`](../../test/task-git.test.mjs), [`test/two-worker-blueprint-catalog.test.mjs`](../../test/two-worker-blueprint-catalog.test.mjs) |
| GitHub operating policy and structured handoff validation | [`src/github-policy.mjs`](../../src/github-policy.mjs), [policy](github-policy.md) | [`test/github-policy.test.mjs`](../../test/github-policy.test.mjs) |
| [Shared plan admission and confirmed completion](../plans.md#shared-batch-filing), off by default | [`src/shared-plan.mjs`](../../src/shared-plan.mjs), [`src/board-dispatch.mjs`](../../src/board-dispatch.mjs), [`src/task-store.mjs`](../../src/task-store.mjs) | [`test/shared-plan.test.mjs`](../../test/shared-plan.test.mjs), [`test/relay-worker-plan-offers.test.mjs`](../../test/relay-worker-plan-offers.test.mjs) |
| [Owner-only local Board dispatch receipt in Task detail](../workspace.md#board-dispatch-on-a-private-task) | [`src/board-dispatch.mjs`](../../src/board-dispatch.mjs), [`web/features/tasks/task-detail.tsx`](../../web/features/tasks/task-detail.tsx) | [`test/board-dispatch.test.mjs`](../../test/board-dispatch.test.mjs), [`test/task-execution-health-browser.test.mjs`](../../test/task-execution-health-browser.test.mjs) |
| [Single](../architecture.md#one-shared-assignment) and [joined Board dispatch](../architecture.md#joined-board-queues) with durable fair admission and [joined hold reconciliation](../architecture.md#joined-stops-and-decisions), off by default | [`src/board-dispatch.mjs`](../../src/board-dispatch.mjs), [`src/board-hold.mjs`](../../src/board-hold.mjs), [`src/board-transport.mjs`](../../src/board-transport.mjs), [`src/task-store.mjs`](../../src/task-store.mjs) | [`test/board-dispatch.test.mjs`](../../test/board-dispatch.test.mjs), [`test/relay-board-dispatch.test.mjs`](../../test/relay-board-dispatch.test.mjs), [`test/board-transport.test.mjs`](../../test/board-transport.test.mjs) |
| [Read-only shared Board tasks and thread activity](../workspace.md#inspect-shared-work), with personal receipt links only for the owner | [`src/shared-board.mjs`](../../src/shared-board.mjs), [`src/board-reader.mjs`](../../src/board-reader.mjs), [`src/board-outcome.mjs`](../../src/board-outcome.mjs), [`web/features/shared/shared-panel.tsx`](../../web/features/shared/shared-panel.tsx) | [`test/shared-board-relay.test.mjs`](../../test/shared-board-relay.test.mjs), [`test/board-outcome.test.mjs`](../../test/board-outcome.test.mjs), [`test/shared-board-browser.test.mjs`](../../test/shared-board-browser.test.mjs), [`test/board-owner-links.test.mjs`](../../test/board-owner-links.test.mjs) |
| Tasks view: active tree, history filters, detail, chat notices, the Activity feed, and one direct link per detail | [`web/features/tasks/tasks-panel.tsx`](../../web/features/tasks/tasks-panel.tsx), [`web/components/chat.tsx`](../../web/components/chat.tsx), [`web/app/task-target.ts`](../../web/app/task-target.ts) | [`test/tasks-hierarchy-browser.test.mjs`](../../test/tasks-hierarchy-browser.test.mjs), [`test/tasks-hierarchy-projection.test.mjs`](../../test/tasks-hierarchy-projection.test.mjs), [`test/next-workspace.test.mjs`](../../test/next-workspace.test.mjs) |
| Bounded failure recovery and durable holds without consuming `#99` slots, explicit `releaseHold`, and #104 hold/permitted-action exposure (`POST /api/tasks/:id/release-hold`) | [`src/task-tools.mjs`](../../src/task-tools.mjs), [`src/task-store.mjs`](../../src/task-store.mjs), [`src/execution-health-view.mjs`](../../src/execution-health-view.mjs), [`src/worker.mjs`](../../src/worker.mjs), [`src/relay.mjs`](../../src/relay.mjs), [`web/features/tasks/execution-health.tsx`](../../web/features/tasks/execution-health.tsx) | [`test/task-hold-recovery.test.mjs`](../../test/task-hold-recovery.test.mjs), [`test/execution-health-view.test.mjs`](../../test/execution-health-view.test.mjs), [`test/execution-health-relay.test.mjs`](../../test/execution-health-relay.test.mjs), [`test/task-execution-health-browser.test.mjs`](../../test/task-execution-health-browser.test.mjs) |
| The Execution pane's health detail: history completeness, last progress, model requests, tools, pending calls, repetition streak, timing findings, and active hold/recovery actions from the same authorized execution read, with a bounded allowlist | [`src/execution-health.mjs`](../../src/execution-health.mjs), [`src/execution-health-view.mjs`](../../src/execution-health-view.mjs), [`src/relay.mjs`](../../src/relay.mjs), [`web/features/tasks/execution-health.tsx`](../../web/features/tasks/execution-health.tsx), [what it reads](../execution-health.md#the-task-details-health-projection) | [`test/execution-health-view.test.mjs`](../../test/execution-health-view.test.mjs), [`test/execution-health-relay.test.mjs`](../../test/execution-health-relay.test.mjs), [`test/task-execution-read-binding.test.mjs`](../../test/task-execution-read-binding.test.mjs), [`test/task-execution-health-browser.test.mjs`](../../test/task-execution-health-browser.test.mjs) |
| A retained tool refusal in the Task detail's Execution pane: its code, rule, measured values and typed moves as text, and nothing that is not exactly one contract | [`src/refusals.mjs`](../../src/refusals.mjs), [`src/tool-transcript.mjs`](../../src/tool-transcript.mjs), [`src/relay.mjs`](../../src/relay.mjs), [`web/lib/refusal.ts`](../../web/lib/refusal.ts), [what an owner reads](tools.md#a-refusal-an-owner-can-read) | [`test/refusal-detail.test.mjs`](../../test/refusal-detail.test.mjs), [`test/task-refusal-browser.test.mjs`](../../test/task-refusal-browser.test.mjs) |
| Inbox Markdown bodies, image references, and the scoped read | [`src/inbox-body.mjs`](../../src/inbox-body.mjs), [`web/features/inbox/inbox-body.tsx`](../../web/features/inbox/inbox-body.tsx), [authoring](tools.md#write-an-inbox-item) | [`test/inbox-body.test.mjs`](../../test/inbox-body.test.mjs), [`test/inbox-body-relay.test.mjs`](../../test/inbox-body-relay.test.mjs) |
| Quota circuit breaker: a profile in cooldown is skipped at admission, one probe at expiry, clamped on write and on read, and counted from the ledger | [`src/profile-health.mjs`](../../src/profile-health.mjs), [`src/model-retry.mjs`](../../src/model-retry.mjs), [the breaker](#a-profile-that-is-cooling-is-skipped-not-retried) | [`test/task-profile-cooldown.test.mjs`](../../test/task-profile-cooldown.test.mjs), [`test/model-retry.test.mjs`](../../test/model-retry.test.mjs) |
| Authorized execution prompt evidence and evaluation reading (`#104` / `#90`): composition fingerprints, dispatch facts, budget and fail-closed `behavioral`/`host-replay` match | [`src/prompt-evidence.mjs`](../../src/prompt-evidence.mjs), [`src/prompt-evidence-view.mjs`](../../src/prompt-evidence-view.mjs), [`src/eval-evidence.mjs`](../../src/eval-evidence.mjs), [`web/features/tasks/execution-evidence.tsx`](../../web/features/tasks/execution-evidence.tsx), [prompt evidence](../prompt-evidence.md#the-authorized-view-104) | [`test/prompt-evidence.test.mjs`](../../test/prompt-evidence.test.mjs), [`test/prompt-evidence-view.test.mjs`](../../test/prompt-evidence-view.test.mjs), [`test/behavioral-eval.test.mjs`](../../test/behavioral-eval.test.mjs), [`test/task-execution-evidence-browser.test.mjs`](../../test/task-execution-evidence-browser.test.mjs) |
| Typed Inbox choices, immutable offer revisions, server-side audience & active-membership enforcement (`openItems`, `resolvedItems`, `openItemCounts`, `inboxBody`, `inboxAsset`, Task detail, `respond`), unconditional non-self-approval (`403`), exact-action `inbox.respond` approval signing, durable decision receipts (`task_inbox_receipts`), and `#104` offer/decision/receipt display (`#92`) | [`src/inbox-decision.mjs`](../../src/inbox-decision.mjs), [`src/task-store.mjs`](../../src/task-store.mjs), [`src/task-tools.mjs`](../../src/task-tools.mjs), [`src/owner-workspace.mjs`](../../src/owner-workspace.mjs), [`src/relay.mjs`](../../src/relay.mjs), [`src/worker.mjs`](../../src/worker.mjs), [`web/features/inbox/inbox-panel.tsx`](../../web/features/inbox/inbox-panel.tsx), [`web/features/tasks/task-item-form.tsx`](../../web/features/tasks/task-item-form.tsx), [`web/features/tasks/task-detail.tsx`](../../web/features/tasks/task-detail.tsx) | [`test/inbox-typed-decisions.test.mjs`](../../test/inbox-typed-decisions.test.mjs), [`test/inbox-typed-decisions-browser.test.mjs`](../../test/inbox-typed-decisions-browser.test.mjs) |
| Explicitly requested Web Inbox in a chat: an admitted Telegram or Discord DM whose whole message is `/inbox` is answered by the relay with `<publicUrl>/?section=inbox` and the sentence that a reply is not a decision - no model turn, no item/Task/offer in the answer, no room behavior change, and a neutral answer when the deployment has no public address ([messaging](../messaging.md#inbox-decisions-over-chat)) | [`src/inbox-command.mjs`](../../src/inbox-command.mjs), [`src/relay.mjs`](../../src/relay.mjs), [`web/app/capabilities-target.ts`](../../web/app/capabilities-target.ts), [`web/components/workspace-shell.tsx`](../../web/components/workspace-shell.tsx) | [`test/inbox-command.test.mjs`](../../test/inbox-command.test.mjs), [`test/relay-inbox-command.test.mjs`](../../test/relay-inbox-command.test.mjs), [`test/inbox-polish-browser.test.mjs`](../../test/inbox-polish-browser.test.mjs), [`test/deploy-runtime.test.mjs`](../../test/deploy-runtime.test.mjs) |
| Store-only offer replacement and withdrawal: `supersedeOffer` replaces an offer with a fresh immutable row whose `wait_item_id` inherits the parked wait, and `withdrawOffer` retires one; a withdrawn wait is reopened only by one replacement for that exact offer on the same waiting execution and submission. **No route and no tool calls either** - they are the ledger's own API, exercised by its tests | [`src/task-store.mjs`](../../src/task-store.mjs), [`src/task-tools.mjs`](../../src/task-tools.mjs) | [`test/inbox-typed-decisions.test.mjs`](../../test/inbox-typed-decisions.test.mjs), [`test/inbox-offer-resume.test.mjs`](../../test/inbox-offer-resume.test.mjs) |
| [Private and shared plan blocks reported on the originating private Chat turn](../plans.md#blocked-step-reports) | [`src/task-store.mjs`](../../src/task-store.mjs), [`src/worker.mjs`](../../src/worker.mjs), [`src/relay.mjs`](../../src/relay.mjs), [`web/features/chat/turn-view.tsx`](../../web/features/chat/turn-view.tsx) | [`test/plan-offer-browser.test.mjs`](../../test/plan-offer-browser.test.mjs), [`test/relay-worker-plan-offers.test.mjs`](../../test/relay-worker-plan-offers.test.mjs) |
| [Conversation proposal and Chat review link](../plans.md#propose-from-a-conversation) | [`src/conversation-plan.mjs`](../../src/conversation-plan.mjs), [`src/worker.mjs`](../../src/worker.mjs), [`web/features/chat/turn-view.tsx`](../../web/features/chat/turn-view.tsx) | [`test/plan-placement.test.mjs`](../../test/plan-placement.test.mjs), [`test/relay-worker-plan-offers.test.mjs`](../../test/relay-worker-plan-offers.test.mjs), [`test/plan-offer-browser.test.mjs`](../../test/plan-offer-browser.test.mjs) |
| Private plan preview (opt-in, read-only [worker endpoint](../plans.md#worker-preview-read-only)) | [`src/worker.mjs`](../../src/worker.mjs), [`src/private-plan-policy.mjs`](../../src/private-plan-policy.mjs) | [`test/worker-private-plan-preview.test.mjs`](../../test/worker-private-plan-preview.test.mjs), [`test/private-plan-grant.test.mjs`](../../test/private-plan-grant.test.mjs) |
| [Private and shared plan review and explicit owner decision in Tasks](../workspace.md#open-and-decide-a-saved-plan) | [`web/components/workspace-shell.tsx`](../../web/components/workspace-shell.tsx), [`web/features/tasks/plan-offer-dialog.tsx`](../../web/features/tasks/plan-offer-dialog.tsx), [`web/features/tasks/plan-offer.ts`](../../web/features/tasks/plan-offer.ts) | [`test/plan-offer-browser.test.mjs`](../../test/plan-offer-browser.test.mjs) |
| [Owner API for private plan offers, review and decisions](../plans.md#owner-api-for-private-offers) | [`src/relay.mjs`](../../src/relay.mjs), [`src/plan-declaration.mjs`](../../src/plan-declaration.mjs), [`src/plan-offer-view.mjs`](../../src/plan-offer-view.mjs) | [`test/relay-plan-offers.test.mjs`](../../test/relay-plan-offers.test.mjs), [`test/relay-worker-plan-offers.test.mjs`](../../test/relay-worker-plan-offers.test.mjs), [`test/plan-offer-view.test.mjs`](../../test/plan-offer-view.test.mjs) |
| Signed private plan offers and [owner review](../plans.md#worker-offers-and-owner-review) (worker) | [`src/worker.mjs`](../../src/worker.mjs), [`src/task-store.mjs`](../../src/task-store.mjs) | [`test/signed-plan-offers.test.mjs`](../../test/signed-plan-offers.test.mjs), [`test/worker-private-plan-preview.test.mjs`](../../test/worker-private-plan-preview.test.mjs) |
| Verified private plan decisions and atomic filing ([plans](../plans.md#private-decisions)) | [`src/private-plan-policy.mjs`](../../src/private-plan-policy.mjs), [`src/task-store.mjs`](../../src/task-store.mjs) | [`test/private-plan-policy.test.mjs`](../../test/private-plan-policy.test.mjs), [`test/plan-decisions.test.mjs`](../../test/plan-decisions.test.mjs), [`test/plan-decision-authority.test.mjs`](../../test/plan-decision-authority.test.mjs) |
| Local worker declarative plan ledger (`task_plans`, `task_plan_steps`), `filePlan`, deterministic `reconcilePlanSteps` (0 supervisory model calls), authorized `plan` projections (`GET /v1/tasks/:id`, `/v2/owner-workspace/tasks/:id`, `GET /api/tasks/:id`), `#104` Plan view, and `#98` Capabilities Blueprint link ([plans](../plans.md)) | [`src/plan-declaration.mjs`](../../src/plan-declaration.mjs), [`src/task-store.mjs`](../../src/task-store.mjs), [`src/task-loop.mjs`](../../src/task-loop.mjs), [`src/owner-workspace.mjs`](../../src/owner-workspace.mjs), [`src/relay.mjs`](../../src/relay.mjs), [`web/features/tasks/plan-view.tsx`](../../web/features/tasks/plan-view.tsx), [`web/features/tasks/task-detail.tsx`](../../web/features/tasks/task-detail.tsx), [`web/features/tasks/task-meta.tsx`](../../web/features/tasks/task-meta.tsx), [`web/app/capabilities-target.ts`](../../web/app/capabilities-target.ts) | [`test/plan-runtime.test.mjs`](../../test/plan-runtime.test.mjs), [`test/task-plan-browser.test.mjs`](../../test/task-plan-browser.test.mjs) |
| Unified `#104` execution detail across Conversation (`Chat` notices), Work (`Tasks` / `Plan`), and `Activity` (`?task=`, `?section=activity`, `?section=capabilities`), preserving continuity across restart, Inbox resume, and Conversation context cuts; server-side `403`/`404` authorization; and explicit `403`/`502`/`503`/legacy/expired-artifact UI states | [`src/task-store.mjs`](../../src/task-store.mjs), [`src/worker.mjs`](../../src/worker.mjs), [`src/relay.mjs`](../../src/relay.mjs), [`web/components/workspace-shell.tsx`](../../web/components/workspace-shell.tsx), [`web/features/tasks/tasks-panel.tsx`](../../web/features/tasks/tasks-panel.tsx), [`web/features/tasks/task-detail.tsx`](../../web/features/tasks/task-detail.tsx), [`web/features/tasks/task-meta.tsx`](../../web/features/tasks/task-meta.tsx), [`web/components/artifact-image.tsx`](../../web/components/artifact-image.tsx), [`web/features/inbox/body-pictures.ts`](../../web/features/inbox/body-pictures.ts) | [`test/execution-detail-unified-browser.test.mjs`](../../test/execution-detail-unified-browser.test.mjs) |

### Flow, as implemented

1. A flagged web turn calls `create_task`. The tool writes one `queued` row in the pod's own ledger with the pinned
   blueprint revision, an optional not-before time, and the originating turn ID, and returns the Task ID without waiting
   for execution. The roof over the tool, not the relay, is what owns the row.
2. The pod's scheduler (`src/task-loop.mjs`) claims one eligible `queued` row at a time. The claim is one intellect and
   resolves into one ledger transaction: `running`, the execution identity (minted once), the claim lease, and the
   admission it now owes. A crash before that admission re-drives the same execution; nothing mints a second one.
3. The owed admission is attempted by `src/task-tools.mjs`: one ownerless child conversation with the pinned Blueprint
   snapshot (explicit text, exact tools, profile, repository; refusing an unavailable snapshot or tool), the Task's own
   worktree or scratch directory, and the task input. The ledger authorises the admission, opens its window, and records
   the submission identity Pi returns. The child gets the manifest's exact tools with `report_progress`, `post_inbox` and
   `finish`; nothing is inherited from the parent.
4. `post_inbox` writes the item, the `waiting` transition and the lease release in one ledger transaction, then parks the
   tool on a pi-durable signal and holds no process. The worker's yield guard refuses every other tool call in that
   execution, and the ledger refuses progress, another item, or a settlement from it. A Task tool that still reaches its
   implementation after the yield answers the typed `execution_yielded` refusal with no action and writes nothing.
5. A web Inbox response is the only transition out of `waiting`. One transaction closes the item, stores the response, and
   queues the **same Task** with `execution_kind='resume'`; an identical retry returns the recorded receipt, a
   conflicting one is refused, and no chat turn is inserted. The scheduler claims it and delivers the response to the
   parked call by execution ID. The run continues in the same child conversation, and an accepted `finish` followed by the
   end of the run settles the Task. The [browser restart test](../../test/execution-detail-unified-browser.test.mjs)
   disables scheduler ticks while the Task is parked, verifies the exact receipt and queued resume on disk after
   shutdown, then restarts with scheduling enabled and checks the same execution and receipt in all three views.
6. A resume whose execution this pod no longer records is **not** replaced by a fresh child: the Task ends `failed` with
   a clear reason and the owner's response stays recorded on the item. A delivery that is only ambiguous - a child that
   has not parked yet, a signal whose acknowledgement was lost - is retried under the same execution and item IDs, and the
   execution's own durable receipt answers a replay instead of it being judged missing.
7. Conversation delivery is partitioned by lineage. A Task's Inbox question or report is a durable notice scoped to the
   originating conversation: the chat shows it, and the next orchestrator turn receives the undelivered ones once. A
   [private review handoff](../plans.md#private-review-handoff-delivery) that queues its bound review uses this same
   notice and receipt path instead of starting another turn. Otherwise a root Task's terminal outcome is delivered
   as one native `manolo.task-update` steer into that conversation, with its
   receipt naming the Pi submission, not as a second notice line. The outbox yields the event loop between Pi admission
   and the synchronous receipt write so Pi can finish pending SQLite work. A crash in this gap still replays the
   same event ID. The [cold recovery test](../../test/plan-offer-browser.test.mjs) checks both startup batches
   against Pi's exact submissions and reopens the worker. A descendant Task's outcome, blocked notice and
   response are worker-only housekeeping: they stay visible in the Tasks view and never enter the Conversation.
   `list_tasks` and `get_task` remain the authoritative read path; the model never polls to learn that input is needed.

### Atomic boundaries

- **Task creation:** one insert with its operation receipt.
- **Claim:** `queued → running` with the execution ID, the claim lease and the owed admission in one transaction, so a
  Task is never claimed twice and a claim committed just before a crash is re-driven after a restart with the same ID.
- **Admission:** the ledger's own read authorises it (a cancelled row is refused there, not by a later call), the
  clear-first `beginAdmission` opens the window, Pi commits, and `recordAdmission` records the identity and closes the
  window. Nothing else may write for that execution in between.
- **Park:** item insert, `waiting` transition and lease release in one transaction. A replayed park returns the same item;
  a second open item is refused. A park must name the admission it belongs to: there is no unnamed form of it.
- **Response:** item close, stored response, `queued` resume transition and notice in one transaction. Retries are
  receipts; conflicts are refused.
- **Offer replacement (store-only):** `supersedeOffer` replaces an open offer with a fresh row - new item id, new body,
  choices and a new immutable `offerRevision` - so a decision that names the replaced offer is refused
  `409 offer_superseded` instead of being judged against a digest, and nothing the earlier offer recorded is rewritten.
  The wait does not move: the replacement inherits the item the parked child's durable signal sleeps on as
  `wait_item_id` (NULL on a first offer, which is its own anchor), while the ledger's `resume_item_id` names the current
  offer - what a response resolves and what a delivery is receipted against. `src/task-tools.mjs` translates the two at
  the one boundary that signals Pi, and nowhere else. A replacement is not a decision: it never answers, declines,
  cancels or queues anything, so the Task stays `waiting`. `withdrawOffer` retires an open offer the same way and clears
  the wait anchor, so a withdrawn wait is not claimable, not cancelled and not resumed: it is reopened only by one
  replacement for that exact offer, on the same waiting execution and submission, while nothing newer exists. Neither has
  a route or a tool.
- **Resume delivery:** the item's `delivered_at` is the durable receipt, written by the admission that carried it; the
  execution keeps its own receipt for a replay.
- **Settle:** fenced by the exact admitted submission identity. `admission_withdrawn` refuses every report for an
  execution whose submission ended, `admission_pending` refuses every report while a replacement is being admitted, and a
  NULL identity refuses too - there is no unnamed settlement. A replayed receipt repeats no outward effect.
- **Cancellation:** the ledger transition and the stop are separate facts. `abort_pending` is the debt, `abortPending` is
  how the Task reports it, and `abort_reason`/`stop_confirmed_at` record how it was paid. The debt is due until it is
  discharged **by reason** - a definitive not-found is moot, anything else stays owed and is retried behind a local
  backoff - so no attempt ladder can drop it and no read error can record a stop that never happened. Cancellation stops
  further progression; it does not undo work already done outside Manolo.
- **Notices:** selection claims the sequences it offers in the ledger, so one notice cannot be selected for two turns.
  `turn_notices` is the authority, the ledger's `delivered_at`/`submission_id` column is a projection, and a claim that
  survived a crash is repaired from it at startup. A notice is never fabricated and never consumed by a turn that did not
  carry it.

Everything else is idempotent by operation key: resume delivery, progress, settle, stop, and the next-turn notice
exposure.

### Execution capacity, and the worker slots that bound it

A plan may declare thirty Tasks while a worker can run four. Consent to the plan is not a reservation of thirty
executions, so `create_task` files every entry whole and the **claim** admits only what fits: the plan waits in the
ledger, in order, instead of refusing the operator. The bound is opt-in per worker, read once from its environment, and
unset means the legacy claim exactly - one eligible `queued` row at a time, in `not_before, rowid` order, with no worker
bound at all.

| Variable | Meaning |
| --- | --- |
| `MANOLO_TASK_SLOTS` | Positive integer. How many background Task executions this worker runs at once, across every Conversation and every joined Board. Unset means no total bound. |
| `MANOLO_TASK_PROFILE_SLOTS` | Comma-separated `profile=count` pairs, for example `fast=2,reasoning=1`. Each count is a positive integer, profiles must be distinct, and a profile id is a catalog profile id: a lowercase letter then lowercase letters, digits or `-`, at most 32 characters. The optional `default` entry bounds every row the map does not name, unprofiled Tasks included; without it those rows are unbounded. Unset means no per-profile bound. |

A limit is charged to the profile the dispatch resolved - the row's own pin, else its Blueprint's profile, else the one
Pi reported for the admission - so a legacy assignment that pins only a Blueprint id is charged to the profile it really
runs, not silently to `default`. A profile the map does not name shares nothing with `default`: it is simply unlimited
unless `default` is set. Both variables may be used together; the total is checked first, then the profile bucket.

What holds a slot is a **row fact**, `slot_held`, not a count derived from status. One claimed execution reserves one, and
it is returned by a park, a finish or a failure, a lost execution, a capacity refusal, a confirmed withdrawn submission
and a confirmed stop. It is **kept** by a cancellation whose stop nobody confirmed yet, because that execution may still
be live; a parked question, a queued obligation, a cooling profile and a row whose submission Pi confirmed was never
placed hold none. So a full worker is not a leak: the reported Inbox question and the queued resume leave room at once,
and an uncertain live submission never becomes a free slot. A claim, the slot check and the execution identity land in one
`BEGIN IMMEDIATE` transaction over durable rows, so two connections, a restart and a second process all see the same
total. A lowered limit admits nothing new until the reservations fall back inside it: it cancels nothing and ends nothing
that already runs, and a retry it refuses is deferred, with a fresh horizon, until the room is free.

A refusal is a deferral, never an answer about the provider: the row stays `running` with a short `next_at` and no
submission, and the dispatch retries when the room is free. The profile cooldown and its single probe are untouched by
all of this - a cooling profile is still skipped at dispatch, and a probe taken by a dispatch that capacity then refuses
is handed back rather than held for the rest of its lease. Quota accounting stays at the model proxy; nothing here changes
a model or reroutes a Task.

An invalid value fails worker startup (`ConfigurationError`) instead of becoming a different bound, and the failure names
the variable and never echoes its contents.

Scope, stated because it is easy to assume more: these are **this worker's** background Task executions. Interactive turns
never queue behind them. With [joined Boards](../architecture.md#joined-board-queues) the private queue and each
Board instance get one turn apiece under sustained eligible load. The least recently served queue wins, preserving
ledger order within it. Both a remote attempt (even if unreachable) and a successful local claim advance the queue's
turn in SQLite. Restart and adding more roots do not reset it. A fresh acquisition has priority to finish its local claim.
An unresponsive Board does not block the private loop. No cross-worker scheduler, automatic discovery or provider
quota reservation is involved. Without joined mode the existing ledger order applies.

A branch reservation is the same slot seen from the other side. A fork branch is a real Pi execution that is not a Task,
so the store keeps one durable **branch reservation** beside `task_ledger` - keyed by the branch execution and the exact
Pi request identity - and every capacity decision above counts it: the total, the profile bucket, the waiting note and
the atomic reacquisition read the Task rows and the live branch rows together, in one `BEGIN IMMEDIATE` transaction. The
row is written *before* Pi is asked to place the request, so a crash in between is a recorded unknown rather than a lost
slot; the admitted submission is then bound to it. A replay of the same request finds its own row and never submits
again: a bound duplicate returns its existing receipt, a pending duplicate says the original request must be reconciled
with Pi and bound before anything else runs, and a settled duplicate is never admitted at all - that request already
spent its identity, so re-admitting it would launch without holding a slot. A different identity sharing either half, or
the same request under another profile, is a typed conflict that writes nothing. One Pi submission binds exactly one
reservation, before and after that reservation settled, so a finished branch's identity cannot be adopted by a later one.
Nothing expires a reservation and no local reason releases it: the slot returns only when Pi confirms the exact bound
submission ended, or when Pi confirms the exact request was never admitted (`{kind: 'submission', submissionId, status}`
for the bound one, `{kind: 'not_admitted', requestId}` for the unbound one). An unbound reservation is never settled by
naming some submission, an uncertain answer keeps the slot (fail closed), and a cancellation of the branch is not
evidence that its execution stopped. `pendingBranchReservations()` is the restart read: it names every unsettled row,
pending and bound alike, so a caller can ask Pi about that exact request or submission, and it schedules nothing. A store
opened without capacity options leaves branch reservations unbounded, exactly as the legacy claim is.

The [private Chat producer](../workspace.md#inspect-quick-branches) creates an idle fork at the settled input,
then reserves the worker and default profile slot before submitting anything. A full bucket leaves an idle
association, not a queued run. Pi commits the explicitly approved grant and submission together. The single
volume writer serializes admission and repair; a pending row after restart is checked against that exact fork
and request, never resubmitted. A rejected admission with confirmed absence spends its identity without a grant.
Unknown evidence keeps the slot. The worker checks outstanding reservations on startup and every two seconds.
A ten-minute budget on this tool-free generation requests abort only on that fork. Cancellation, unanswered
input, missing consent and invalid answers publish nothing. Only a normal settled answer yields a bounded
redacted summary and one host-only pointer, committed together before slot release. Retrying repair cannot
publish twice or restore a revoked grant.

Older Tasks need no migration of their own: `slot_held` is an additive column and the first open that adds it also
reserves exactly the rows that may still be live - a `running` row whose stop was not confirmed, and a `cancelled` row
that still owes its abort and names an execution. A row whose submission Pi confirmed was never placed, a parked or queued
row, and a cancellation that never ran all arrive with no slot, which is what the deployed build already meant by them.
The promotion runs once: a slot this build released on purpose is not handed back by the next restart.

A wait is **shown where the Task is**, and it is a derivation rather than a record. An eligible `queued` row - and a
`running` row whose admission is deferred - carries a `waiting` note on every read (the Task list, the Activity feed and
the detail): `capacity` with the total reservations and the worker's bound, `profile` with the bucket the limits name, or
`retry` with the instant of the next admission attempt. The numbers are the same `slot_held` rows `claim` compares, read
at the same instant, so a note can never disagree with the claim that refused. Nothing is written when a refusal happens
and nothing is replayed afterwards: a freed slot, a raised bound or an elapsed horizon removes the note on the next read,
which is what keeps a stale refusal and an invented hold off the screen. Because the bound is the worker's and a note can
sit on any owner's row, the commit that takes or gives back a slot announces `tasks` for every owner whose row can carry a
note, not only for the owner whose row moved - and so does a reassignment that keeps a reservation but moves the profile
bucket it is charged to, because that alone changes what another owner's note says. A commit that only moves one row's
retry horizon announces that row's own owner. Without both, a healthy stream, which never polls, would keep the old
explanation on screen. No revision moves when a time passes either, so the workspace takes one read at the instant a
visible row names: a note's next admission attempt, which drops the clause, and a scheduled row's `notBefore`, which is
when the row becomes eligible and the note it then sits behind appears. Both reads are scheduled from the row itself
rather than polled for. The counts are the whole disclosure - no other
Task, owner or scope is named, and the workspace words a bound as "2 of 4 in use", or as two facts when a lowered bound
leaves more reservations than it now allows. A row that holds a slot says nothing (a full worker is often full of that
very row), and so does an owner-facing block (its reason is the thing to read), a scheduled row while its `notBefore` is
still ahead (`notBefore` is its own field), a parked question and a terminal row. With no capacity configured there is no
note at all, which is the legacy claim unchanged.

### Startup and recovery

The order is the protocol (`src/task-loop.mjs`): repair the notice projection, re-abort every owed stop before anything is
read from Pi, re-drive owed admissions under their recorded executions, restore live watches, then tick.
A restart loses the process's waiters even when the ledger lease is still fresh. For those admissions the worker
waits on the original Pi submission without aborting queued input, renewing the lease or starting another run.
If Pi already finished, the watcher can settle from the accepted finish immediately. If a Pi read or wait throws
before reporting starts, the scheduler retries observation after a second, in bounded batches and only while
the admission is still current and unexpired. This neither retries a refused settlement nor starts a new run.
A tick asks Pi about each expired lease before reclaiming anything. A conflicting Task, execution, session or
submission cannot replace a recorded admission. The worker checks the binding again after opening the Pi handle,
before attempting withdrawal. Only Pi's `aborted` answer permits resubmission; a placed or settled input keeps
its watcher. Pi's execution record retains the exact withdrawal ID until the restart admission so a crash
before the ledger update cannot strand the old claim. A blank submission alone proves nothing.
A confirmed missing submission ends the Task with that reason. An admission still awaiting its
first ledger stamp is a separate intent: a retry recovers the submission from Pi rather than admitting it twice.

### Failure categories, and the children a parent leaves behind

A failure is a sentence and a category. `failure` stays the sentence a reader recognises; `failure_code` is a short token
beside it, so a failure can be counted and compared without parsing prose. The column is additive and nullable: a row that
failed before it existed reads `NULL`, which means *before the codes existed*, and every query over it must `COALESCE`.
The codes this build writes:

| Code | What happened |
| --- | --- |
| `missing_finish` | The Task ended, after its one corrective turn, without a `finish` the ledger accepted. |
| `finish_rejected` | A `finish` was **attempted in this execution and refused** (dirty worktree, unverified commit, missing pull-request evidence, unfinished children), and the Task ended anyway. |
| `worker_lost` | The execution the row recorded is not this worker's any more: reclaimed, superseded, bound elsewhere, or gone. |
| `workspace_lost` | The execution kept losing its Task workspace and the same execution was not resumed. |
| `execution_lost` | An Inbox answer had no execution left to reach. |

The last two are the *execution* problems; `missing_finish` and `finish_rejected` are the two different shapes of *finish
discipline* and are deliberately not the same row - a Task whose finish was refused and a Task that never called the tool
take the same failure path, so only the recorded refusal can tell them apart. A model failure records the classifier's own
kind instead (`quota_exhausted`, `capacity_cooldown`, `provider_refusal`, `auth`, `context_overflow`, `permanent`,
`transient`, `unknown` -
[`src/model-retry.mjs`](../../src/model-retry.mjs)),
and a definitive start refusal records its own reason code (`another_execution_current`, `unknown_blueprint`, ...). Nothing
acts on a code: it records what happened.

A parent that ends `failed` or `cancelled` while it has children records **exactly one** roll-up, in the same transaction as
its own outcome, in `task_ledger.rollup` - a nullable column of the parent's own row. It carries counts and child ids only -
never a child's title, summary or failure text - and it cancels nothing: a child that is nearly done may still be the
deliverable, and stopping it would be a change to what cancellation means. For a cancelled parent the roll-up is written
before the cascade, so it says what the parent had *delivered* rather than a row of cancellations it caused. It is a column
and not an event on purpose: every `task_events` row is a chat line to whoever reads that table, including a build older than
this one started again on the same data, so a record of state must not live there. The counts are the ledger's own aggregate
and the record names the first twelve live children (with `more` for the rest), so a parent with a long delegation history
never has that history loaded under its terminal write lock.

The record is bounded and readable as state:

```json
{ "parent": "failed", "children": 3, "counts": { "done": 1, "queued": 2 }, "delivered": 1,
  "live": 2, "left": [{ "id": "…", "status": "queued" }], "more": 0 }
```

`store.orphans(scope, { now, deadlineMs })` is the read that finds what such a parent left: a child still non-terminal
under a parent that ended `failed` or `cancelled`, with the parent's failure code and `pastDeadline`
(`ORPHAN_DEADLINE_MS`, 15 minutes by default). It reports; it does not fail, cancel, re-drive or rewrite anything. A child
inside the deadline is still an orphan - how long it has been one is the only difference. A parent that ended `done` has
none, and a cancelled parent's children were stopped with it.

What this deliberately does **not** do: re-drive an orphaned parent (auto follow-up creation stays deferred), cancel a
failed parent's children, or put a deadline on a Task. The roll-up is the record that was missing; acting on it stays the
owner's or the Orchestrator's decision.

### Transient model failures

A model generation can fail in a way a second attempt would answer. Pi Durable already owns that retry: a failed generation
commits a `retry` checkpoint (the attempt and a deadline), `pi.live.generation` projects it, and the retry re-prepares the
*same* run - the same submission of the same conversation of the same Task execution. Nothing re-dispatches the Task, no
input is replayed, and no tool call of the failed attempt is dispatched: a streamed tool call in an interrupted answer is
committed as an aborted entry, never run, so a side effect that already happened stays exactly once.

Which failures are worth that attempt is decided once, at the model boundary (`src/model-retry.mjs`), before Pi classifies
the generation's terminal message:

| Failure | Class | Attempts |
| --- | --- | --- |
| Dropped or interrupted stream (including this deployment's `upstream stream closed before any chunk carried finish_reason`), timeout, temporary upstream failure, `5xx` | `transient` | retried |
| Ordinary `429` throttle, or a `Retry-After` inside the backoff | `transient` | retried |
| Confirmed exhausted quota or billing (`insufficient_quota`, `quota exceeded`, monthly usage limit, out of budget, Go/free-tier usage limit) | `quota_exhausted` | not retried |
| The gateway says the model itself is in a cooldown (`model_cooldown`, "in cooldown", "cooling down until ...") | `capacity_cooldown` | not retried, and the profile is skipped until the instant it named |
| Credentials, permissions or a route the account may not use (`invalid api key`, `x-api-key`, `401`, `permission denied`) | `auth` | not retried |
| The provider declined to answer this content (safety/moderation/policy block, `content_filter`, `declined to answer`, `provider stopped with: sensitive`) | `provider_refusal` | not retried |
| The request did not fit the window, by pi-ai's own overflow predicate (`prompt is too long`, `context_length_exceeded`, `Prompt exceeds max length`) | `context_overflow` | not retried; the durable layer compacts instead of repeating |
| Unknown model or route, or a capability the provider does not offer (`model_not_found`, `unsupported model`) | `permanent` | not retried |
| An availability failure (`5xx`, `overloaded`, service unavailable, `at capacity`), even when it names a subsystem or a unit - `503 moderation service overloaded`, `429 ... tokens per minute` | settled by the transport list | retried when Pi recognizes the wording |
| Anything unrecognized | `unknown` | not retried, and no quota claim is made |

pi-ai already recognizes most transient provider text. What it cannot know is a gateway's own wording, so the boundary
annotates a message it refuses with the phrase pi-ai's list does read (`stream ended before a terminal response event`)
and leaves the provider's sentence after it. It never annotates a recognized message, so the attempt budget stays Pi's own
and is not multiplied by a second classifier or an inner retry loop.

The other direction exists for every kind the classifier calls terminal. The retry is decided by Pi Durable's generation
task through pi-ai's `isRetryableAssistantError`, which is a text match with no veto hook, and a gateway's own frame -
`Provider returned error: ...` - matches it whatever the sentence says inside. So a confirmed capacity failure used to
spend the submission's whole budget inside a window the provider had already closed, and a wrapped credential failure or
refusal spent it on answers that could not differ. The boundary therefore appends a marker to such a message
(`TERMINAL_CAPACITY_MARKER` for the two cooling kinds, one marker per kind otherwise, in
[`src/model-retry.mjs`](../../src/model-retry.mjs)), which is the one input both layers read: the provider's own words come
first, then manolo's annotation saying nothing was repeated. A marker is only added where pi-ai would have retried and the
kind is terminal - so a throttle stays a retry, a `context_overflow` needs none (the durable layer never repeats one),
`unknown` stays pi-ai's own decision, and a message pi-ai already refuses is untouched. The classifier reads the sentence
with manolo's markers removed, so a marker can never change the kind it was written beside.

The budget is three retries after the first attempt, doubling from 2s and capped at 60s (2s, 4s, 8s), with no jitter; it is
written out in `GENERATION_RETRY_POLICY` rather than left to a dependency default. Fixture mode shortens only the waits.
The normal waits are not operator-configurable: a longer or shorter ladder is a change to that one constant.

While a generation is retrying, `pi.live.generation.retry` and `attempt` are what Pi holds. The Task live route
(`GET /api/tasks/:id?live=1`) projects them as `live.retry = { attempt, at, error, kind }` next to the tool round, with the
message redacted and bounded and the class named, so an exhausted quota is never shown as a transient retry. A cancelled
Task stops the backoff with the run (the abort settles the sleeping generation), and a worker restart continues the retry
from the checkpoint instead of starting the Task again. The Task detail panel does not render `live.retry` yet: it shows the
attempt in the tool round and the failure reason once the Task settles.

### A profile that is cooling is skipped, not retried

A confirmed capacity failure is not one Task's private bad luck: every Task pinned to that profile would meet the same
closed window, which is why 14 of the 16 measured quota failures landed on one profile, nine within an hour of an earlier
one and ten of them dying within 15-34 s. So the profile itself is cooled, in the ledger, by whichever worker observed the
failure: `profile_health` (one row per profile, created with the rest of the schema) records `cooling_until`, the reason
and the Task that set it, and the next admission for that profile is refused instead of attempted
([`src/profile-health.mjs`](../../src/profile-health.mjs)). The two kinds that cool a profile are `quota_exhausted` and
`capacity_cooldown`; a bare `429 Too Many Requests` throttle - and the gateway's "the model is at capacity" - stay
`transient`, are retried inside the budget above, and cool nothing.

What a refusal looks like: the Task **stays `running`** with `blocked_reason` naming the profile and the instant it
clears, `next_at` set to the shorter of that instant and five minutes, and one `task_events` row of kind `profile`. So
"dispatches skipped because a profile was cooling" is a count - `SELECT count(*) FROM task_events WHERE kind='profile'` -
and a cooldown is one contiguous skip however many ticks it spans. The same execution resumes when the window closes; a
cooldown never fails a Task, never reroutes one and never changes the profile it pinned. `create_task` refuses a cooling
profile outright and names the profiles that are not cooling, so routing is a decision the caller makes with the state in
front of it, and a `notBefore` already past the cooldown is allowed.

The length: the instant the provider named when it named a usable one, otherwise 30 minutes, never less than a minute and
never more than an hour. That upper clamp is the point of the design rather than a detail - `cooling_until` is milliseconds
epoch, written by one process and read by another, and a value in the wrong unit, a clock that jumped or a pasted
timestamp must cost at most one hour of one profile and never admission at all. It is therefore clamped on write **and** on
read, a row that cannot be read as a millisecond instant is removed and the profile admitted, and a past deadline never
blocks. A second observation only ever extends a cooldown, so two workers cannot shorten each other's verdict.

An expired cooldown is not open - it is **probeable**, and exactly one Task at a time probes it. A deadline that simply
expired admitted every deferred Task at once (measured: three Tasks deferred on one profile, three admissions on the first
tick after the deadline, three attempts into a window nobody had checked). So the first dispatch after the deadline takes a
**lease** on the profile - `probe_task_id` and `probe_until` columns on the same row, claimed by one guarded UPDATE inside
`BEGIN IMMEDIATE`, so two processes cannot both win it - and every other dispatch is refused with the instant the lease is
forfeit instead of a deadline that has passed. A probe that succeeds (`done`) deletes the row and admission is unconditional
again; a probe that fails with a capacity failure clears the lease and the cooldown written beside it extends the window,
so the other deferred Tasks wait for the new deadline; a probe that ends any other way clears only the lease, and the next
dispatch probes. The lease is five minutes (`PROBE_LEASE_MS`), which is longer than a measured attempt (15-34 s) and equal
to the longest horizon the scheduler waits before looking at a Task again, so a process that takes the lease and dies is
re-probed within one scheduling horizon. It is a constant, not a setting, and it is a lease rather than a lock precisely so
that a crash can never close a profile for ever.

Two properties hold the state together. The cooldown is written **inside the transaction that records the failure**
(`store.settle`), so a crash cannot leave a failed Task behind a profile the breaker still believes is open, and a replayed
settle is answered by its receipt and never extends a deadline it already set; the row is the smaller of the two facts, so a
savepoint keeps a cooldown that cannot be written from costing the failure record. And the profile that is **cooled** is
resolved exactly as the profile admission **refused** it - the Task's own pin first, its Blueprint's second - so a Task whose
profile comes from its Blueprint is skipped and cooled on the same name. A replayed `create_task` call is the create it
already made: it answers with that Task even if the profile has cooled since, because a breaker refuses new work and never
denies an answer the tool already gave.

Clearing one is supported: `DELETE FROM profile_health` (or `store.profiles.clear(profileId)`) restores admission
immediately, the table is new, nothing else reads it, and rollback is a code rollback. Deleting a row is not a repair of a
Task - it never rewrites one.

Not implemented, and not implied by the above: cross-model fallback (another model or profile after the budget is spent,
and the breaker never substitutes one), wake-on-reset for an exhausted quota (the cooldown is a timer, not a subscription),
live auth or limits changes, and operator profile ordering. Each needs its own decision about where an attempt is charged
and what the owner is told.

### One review of a commit, and a verdict you can count

A review Task binds the exact commit its source Task handed off, and that binding is now also the review's identity: the
pair **(source Task, commit)**. Both halves are recorded on the review row when it is created - `review_source_id` and
`review_commit`, taken from the binding, never re-read from the source afterwards - so a later move of the branch cannot
make two reviews of one commit look like reviews of two. The measured waste this closes: 33 review runs over 21 sources,
**every** re-review on a commit that had already been reviewed, and 12 of the 33 re-runs after a mechanical failure.

The rule is in `create()`'s own transaction, not only in the tool that asks, because the ledger is the single writer:

| existing review of that (source, commit) | a second create |
| --- | --- |
| `queued`, `running` or `waiting` | **Refused**, always. It has not answered yet, so a second reviewer would duplicate work and report. |
| `done` | **Refused** with `code:'review_exists'` and the verdict the **latest** finished review recorded - unless the create is an explicit re-review (`rereview: true`). |
| only `failed` or `cancelled` | **Allowed.** A mechanical failure is not an opinion about the commit; the retry needs no flag. |

A re-review is a distinct, named intent rather than a duplicate nobody can tell apart: the tool passes `rereview: true`,
and the ledger stamps the row with `rereviewOf` naming the review it supersedes - the latest finished one, so A → B → C
leaves B superseded by C and C's row naming B. The caller never supplies that id - which review a re-review supersedes
is a ledger fact. So "reviews per source-commit" is one number and re-reviews are countable
separately (`SELECT count(*) FROM task_ledger WHERE review_source_id IS NOT NULL GROUP BY review_source_id, review_commit`).

Two creates that race cannot both pass: the rule runs inside the create's `BEGIN IMMEDIATE` transaction, so the second
writer sees the first row and is refused. A refused create writes **no Task row** - that is the point - so the decision is
recorded on the source Task instead, as one `task_events` row of kind `review`: the commit, the Task that already holds
the key, the reason and, when there is one, its verdict. Like the roll-up, it is a ledger record and not a notice, so a
refusal costs no turn in the conversation.

The verdict is a column beside that identity. `review_verdict` holds one of a closed set - `go` (acceptable as it stands),
`go_with_nits` (acceptable, with remarks that need not hold up the merge), `no_go` (not acceptable) - and `finish` records
it on a review Task that states one. `unstated` is the fallback and is never asked for: a review that finished without
stating a verdict, a review that finished before the column existed, and any value this build does not recognise all read
as `unstated`, so the column is additive in both directions and an unknown value is never mistaken for a verdict somebody
gave. A Task that is not a review leaves the column `NULL` whatever its finish said. What this deliberately is **not**: a
gate. A review that states no verdict is recorded, not refused - no finish semantics changed here, and the instruction that
asks reviewers for one lives in their Blueprint.

`store.get(scope, id).reviewVerdict` is the read, and it applies the same fallback. Not implemented, and not implied: a
verdict that blocks a merge (the ledger records, the GitHub policy decides), verdict-aware roll-ups, and dedupe across
scopes - the key is compared inside one scope, which is exactly one owner's ledger.

### Rollout and reversal

- The ledger lives in the pod's own `harness.sqlite`, as tables of its own (`task_ledger`, `task_inbox_items`,
  `task_progress`, `task_operations`, `task_events`, `task_notice_claims`). They are created on startup with `CREATE
  TABLE IF NOT EXISTS` and later columns are added in place, so an existing database gains them on the next start.
- There is no mixed-version Task path and no compatibility runner: the ledger, the scheduler and the child admission are
  one process, so a Task route can no longer be served by a build that speaks a different contract. The `MANOLO_TASK_FINISH`
  rollout override and the relay/worker admission handshake are gone with the wire they existed for.
- Rollback is a code rollback: stop the worker, restore the previous ref, and keep the data directory. Columns a previous
  build does not know are inert to it. The browser routes the relay proxies keep their shape, so a rollback does not
  change what the Tasks view asks for.
- The slice is gated by the existing `MANOLO_WORK_SESSION_AGENT` list: without it, `/api/tasks` is 404, the pod's task
  routes are 404, and no turn is flagged for orchestration tools. No chart change is required.
- Reversal: drop `MANOLO_WORK_SESSION_AGENT` (or the agent from it) and the Task surfaces disappear while existing rows
  stay for a later re-enable. Deleting the six `task*` tables removes the ledger; queued Tasks are then lost, so drain or
  cancel them first.
- The failure category and the roll-up are additive in the same way: `task_ledger.failure_code` and `task_ledger.rollup`
  are added in place on the next start, and neither writes a new `task_events` kind. A previous build reads neither
  column, and a rollback leaves both inert - there is no new event kind for its notice query to pick up.
  The codes start at this build; there is no backfill, because inferring one from a sentence is exactly what the column
  exists to stop.
- The breaker is additive too: `profile_health` is a new `CREATE TABLE IF NOT EXISTS` beside the ledger, with one row per
  cooling profile and no Task column changed; the probe lease's two columns (`probe_task_id`, `probe_until`) are added in
  place on an existing table, so a database written before the half-open state gains them on the next start. A previous
  build ignores the whole table and admits exactly as it did (its behaviour is the pre-breaker behaviour, which is the
  rollback). It is cleared automatically when a cooldown expires - and by a successful probe at expiry - and
  `DELETE FROM profile_health` clears it by hand. Every skip it causes is one `task_events` row of kind `profile`, so the
  first week of a rollout can be read as *how many dispatches the breaker saved* without any new query language.
- The review identity and the verdict are additive in the same way. `review_source_id`, `review_commit` and
  `review_verdict` are added in place on the next start (nullable, so a row written before them reads `NULL`), and the two
  key columns are **backfilled once from the binding the row already stores** (`review_snapshot`) - an idempotent update
  that only fills a `NULL` column, and never refuses, re-states or removes a row. That backfill is what keeps dedupe honest
  across the upgrade: without it, the first duplicate created after the deploy would look like the first review of that
  commit. A row whose binding is not readable keeps no key and therefore blocks nothing, so it cannot refuse work. A
  previous build ignores the three columns; rollback is a code rollback, and the refusal record is one event kind it does
  not read.
- Durable holds and bounded recovery are additive too: `hold_code`, `hold_reason`, `hold_at`, `hold_failure_class`,
  `hold_attempts` and `hold_epoch` are added in place on `task_ledger`, keeping `status='waiting'` and releasing `#99` slots.
- The Tasks view is additive. The legacy Sessions view and `/api/sessions` are unchanged, so old work sessions stay
  readable even though they are not Tasks.

## Deferred

Not implemented in this slice, and not implied by the UI:

- Messaging (Telegram/Discord) notification or delegation of Tasks; messaging replies are not Inbox responses.
- Automatic Board discovery, claim transfer, cross-worker execution and multi-writer reconciliation.
  [Joined stop recovery](../architecture.md#joined-stops-and-decisions) and
  [shared batches](../plans.md#shared-batch-filing) require explicit, separate operator configuration.
- Recurring schedules and event Triggers, occurrence admission keys, and catch-up/DST policy.
- Dependencies outside an approved plan, automatic follow-up creation, and the proposed `propose_follow_up` tool. A failed or
  cancelled parent records a roll-up of the children it left (counts and ids) and nothing acts on it: no re-drive, no
  cancellation, and no watchdog.
- Automatic branch routing, tool-bearing branches, automatic replanning and notice escalation from the
  [fork pilot](../../pilots/fork/README.md). Private blocked-step reports do not start a branch.
- Multiple concurrent executions of one Task, and graph-wide cycle handling. A lease is not evidence of death: an expired
  lease only asks Pi about the submission the ledger recorded, and Pi's own answer decides between reattaching, a restart
  submission after `aborted`, and settling. There is deliberately no replacement child for Inbox input: a definitively
  lost execution fails the Task with its reason.
- Declined-item policy beyond "the child is told the item was declined and continues".
- Migrating legacy work sessions into Tasks.
- Automated pull-request creation, merge, or deployment. A requested pull request needs structured URL/commit evidence;
  this slice does not publish or live-verify the GitHub write. Review Tasks bind the exact handed-off commit and base.
  Merging is instruction-level only: the trusted
  [GitHub policy](github-policy.md#merging-a-tasks-own-pull-request) lets a first-party implementation Task
  squash-merge its own green, head-pinned pull request; no app code watches CI, merges, or verifies the merge.
- Security isolation between Tasks. A worktree and a scratch directory are working arrangements; `bash` is not a
  sandbox and can use the pod's binaries and credentials.
- Automatic stall-detector holds acted directly from repetition or timing diagnostics (#96). Bounded failure-driven
  recovery and durable holds (`repeated_refusal_hold`, `unexpected_stop_hold`, `context_overflow_hold`), explicit hold
  release (`POST /api/tasks/:id/release-hold`), and #104 hold/action projection now ship (see
  [execution health](../execution-health.md)); the [repetition and timing diagnostics](../execution-health.md) themselves
  remain read-only observations without automatic side effects or lease inputs.

## Checked models

| Model | What TLC checked | Reachable states |
| --- | --- | ---: |
| [`TaskFlow`](model/TaskFlow.tla), lifecycle and dependency views | No early claim, slot released when not running, one open item only while waiting, no extra run from replayed input, dependency outcome gate, stale execution cannot publish a result, terminal state stays terminal. | 72 |
| [`InboxRouting`](model/InboxRouting.tla) | Questions and reports, not progress, require input; a publish creates a logical notice; responses only through web Inbox; notices stay in the originating conversation. | 33 |
| [`Triggers`](model/Triggers.tla) | No admission before the time is due or a matching message is present, one Task per occurrence, and admission keys remain recorded. | 63 |

These are separate projections, not a checked distributed implementation. They cover up to two pauses on one Task, one
dependent Task through its first claim, one Inbox publication, two messaging destinations, and two occurrences per
trigger source. The views hide modeled no-ops and transitions irrelevant to the selected view. The trigger view shows
occurrence one per source. Responses and delivery may happen independently. Terminal or idle states can wait; safety
checks do not prove eventual execution or delivery. The models do not check DB transactions, authorization, transport
duplicate delivery, external side effects, checkpoint replay, lease recovery, graph-wide cycle handling, trigger
catch-up/DST, or policy on declined/expired Inbox items.

### Rerun

From the repo root, with the statechart skill runner installed locally (set `STATECHART` to its absolute path if
installed elsewhere):

```bash
(
  set -e
  runner=${STATECHART:-$HOME/.agents/skills/statechart/scripts/statechart}
  scratch=$(mktemp -d)
  cp docs/tasks/model/* "$scratch/"
  cd "$scratch"
  "$runner" TaskFlow.tla --config TaskFlow.cfg --view task-view.mjs --out lifecycle
  "$runner" TaskFlow.tla --config TaskFlow.cfg --view follower-view.mjs --out dependency
  "$runner" InboxRouting.tla --config InboxRouting.cfg --view inbox-view.mjs --out inbox
  "$runner" Triggers.tla --config Triggers.cfg --view trigger-view.mjs --out triggers
  printf 'Mermaid, reports and TLC logs: %s\n' "$scratch"
)
```

## Code audit

| Target transition | Current checkout | Evidence |
| --- | --- | --- |
| Conversation delegates a Task and later reads status | **Shipped** for flagged web turns: `create_task` pins the blueprint revision, returns a durable Task ID, and `list_tasks`/`get_task` read it back. The legacy `delegate_work` path still launches a work session whose ID derives from the parent turn. | [`src/task-tools.mjs`](../../src/task-tools.mjs#L66), [`src/task-store.mjs`](../../src/task-store.mjs#L66), [task flow test](../../test/task-flow.test.mjs) |
| Task waits for a web Inbox answer/review and resumes by Task ID | **Shipped.** `post_inbox` parks the child execution; the web response queues the same Task and resumes the same child conversation by execution ID. The legacy parent question still queues a continuation turn in the original chat. | [`post_inbox`](../../src/task-tools.mjs#L230), [`respond`](../../src/task-store.mjs#L355), [`resume`](../../src/task-tools.mjs#L432) |
| Messaging Orchestrator relays the Task's Inbox item in the originating thread | **Missing.** Message jobs deliver ordinary replies; Task notices reach the web conversation only. | [`src/relay.mjs`](../../src/relay.mjs#L973) |
| Task scheduler gates claims, applies dependencies, cancels work, admits triggers | **Partial.** Claims, not-before eligibility, one execution at a time, fencing and cancellation ship. Dependencies and triggers do not. | [`claim`](../../src/task-store.mjs#L243), [`runTask`](../../src/relay.mjs#L1065) |
| Tasks view groups work by blueprint with execution history | **Shipped** as an additive tab: Scheduled/Queued/Running/Waiting for input, blueprint subgroups, and a History page that the ledger filters and pages by status, blueprint and text. Task detail shows the newest open item first, the Blueprint id with its resolved revision (and the catalog revision a create requested), the pinned profile and model, progress, transcript, outcome, and whether the worker stop is confirmed. Sessions stays for legacy work. | [`web/features/tasks/tasks-panel.tsx`](../../web/features/tasks/tasks-panel.tsx) |
| Task outcome reaches the conversation without model polling | **Shipped** as one native `manolo.task-update` steer into the originating Conversation, admitted by the pod's own outbox and receipted against the Pi submission; Inbox questions and reports stay one-shot notices in the next orchestrator turn. | [`taskUpdate`](../../src/worker.mjs#L660), [`pumpConversationOutcomes`](../../src/task-loop.mjs#L113), [`pendingNotices`](../../src/task-store.mjs#L1566) |
| The owner or a parent Task redirects a non-terminal Task | **Shipped.** `steer_task` writes one durable `task_steers` row (monotonic per-Task sequence, dedupe, owner-outranks-parent ordering) and the text reaches the Task at a safe boundary: an input admitted with `whenBusy: 'steer'` into its live run, or the next fresh turn (start, wake, continuation, corrective). One row has one carrier: a turn reserves what it composes, so a steer is never both delivered live and re-injected into the run it starts, and `applied` is written once. A steer cannot change tools, repository, Blueprint, model, budget or merge/deploy authority, never answers an Inbox item, and expires with a stated count if the Task ends first. | [`src/task-tools.mjs`](../../src/task-tools.mjs), [`src/task-steer.mjs`](../../src/task-steer.mjs), [`task_steers`](../../src/task-store.mjs), [tests](../../test/task-steer-pod.test.mjs) |

`npm run check` passes on this checkout: the documentation check above, the fixture relay/worker flow, the ledger unit
test, and the Chromium Tasks view test. Its `tests` step is the same `node --test` run CI makes, with the same timeout,
force-exit and browser-skip guard.
