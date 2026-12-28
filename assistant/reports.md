# Task reports

See [Today report cards](report-cards.md) for the answer binding, limitations and synthetic before/after examples.

A newly dispatched task has a **Task reports** thing in its private Coding session. The session's main agent can post a progress update, blocker or claimed result using a typed tool:

```js
return await tools.manolo__assistant__task_reports__report({
  requestId: 'results-v1',
  kind: 'completed',
  summary: 'The direct train saves 18 minutes on weekdays.',
  detail: [
    '**Evidence**', '- Line A direct: 42 min', '- With a transfer: 60 min', '',
    '**Caveats** · Weekend service not checked.', '',
    '**Artifacts** · `times.csv`', '',
    '**Next action** · Compare fares before choosing.',
  ].join('\n'),
});
```

The `kind` is `progress`, `blocked` or `completed`. The server validates a nonblank single-line summary (up to 2,000 characters), Markdown details transported as text (up to 4,000 characters, optionally empty), and an ID of 1–128 ASCII letters, digits, underscores or hyphens. Use a fresh ID for each distinct report and reuse that ID only for the identical report. The receipt `{ id }` confirms acceptance into the ledger, not verification of the report. Do not put credentials in any field. Use [session feedback](requests.md) if you need to ask the owner a question.

## Write for the card, not just the transcript

The owner may only read this report. Use a short plain-text outcome that also stands alone in coordinator status. Keep the deciding evidence in the card even if the full answer will explain more. For example, in the synthetic train comparison above:

- **Progress:** “Two of three routes checked; the direct train leads so far.” Give the two timings and identify the remaining route. If the total is unknown, name the milestone instead of guessing a percentage.
- **Blocked:** “Missing fares prevent a cost comparison.” Keep the useful timing comparison, name the missing weekday fare sheet and say how to unblock the work. Ask for preferences through Feedback, not a pretend approval in the report.
- **Completed:** State the result with its scope, as above. Distinguish observed timings from assumptions. Include relevant sources, real artifact paths or a next action only when they help. Avoid empty headings and “see session” in place of findings.

Assistant 0.15.1 shares this guidance between new task instructions and the reporting tool. It guides generation, not validation: old reports are not rewritten, existing sessions keep their saved instructions and no transcript is automatically copied. The latest report replaces the previous one on the card, not in the ledger. The owner still controls steering and review.

## What the receipt does not do

[Infinitary’s whose-turn rule](https://github.com/lanquarden/infinitary-apps/blob/7cda696b8416f941f04e4d441ae8d9f23ab142ea/docs/report-sort.md) uses typed host facts and explicit worker declarations, not classification of report prose. Manolo borrows that distinction: the report's kind is what the agent **declares**, not proof of completion. The session's activity, pending feedback and the owner's close/reopen decision are separate facts. Only an [explicitly armed update](background.md) can queue a separate coordinator wake. Report intake never changes the schedule, executes work or closes the task.

## Boundary and verification

Roam grants the report capability to the session agent at the thing's place. The server independently checks the original maker is still an owner, the authenticated worker matches the bound session, and the workspace is still a private session. A grant to another worker does not make the report portable. The server passes the bound owner, session and server timestamp to the supervision ledger; caller input supplies none of those. The ledger must verify the run binding and serialize receipt deduplication by owner, session and report ID. Moving or removing the thing does not transfer or erase existing ledger entries.

`mise exec -- node --test assistant/reports.spec.mjs` verifies the native thing and worker facet against a disposable Roam kind server. It covers opt-in, invalid input, wrong-worker and non-owner refusal, rechecking privacy, and reporting through a test sink. It does not call a model. The real dispatch and ledger wiring is exercised separately in `assistant/dispatch.spec.mjs`.

## Suggest work across Coding projects

A report may carry one structured suggestion, independent of its kind. For example, from a UI investigation:

```js
return await tools.manolo__assistant__task_reports__report({
  requestId: 'route-check', kind: 'blocked', summary: 'The UI cannot confirm routing.', detail: '',
  suggestion: {
    goal: 'Check home routes', rationale: 'The UI needs a private route check.',
    project: 'home-ops', relationship: 'blocking',
  },
});
```

Use a short single-line goal (100 characters), plain-text rationale (2,000), exact Coding project name or workspace ID (100), and `blocking` or `optional`. The source is always the authenticated, submitted task. The owner must have a private Manolo coordinator and be able to create sessions in the target. Unknown, ambiguous and non-project destinations fail the whole report. A shared destination can be suggested, but requires [separate consent](plan-stage.md#shared-projects) on every plan. If the project is uncertain, report without a suggestion. Never include secrets. No project directory, recipient choice, prompt, approval or model selection is returned to the worker.

The report, dependency and any new draft commit together. Within an owner and workspace, matching uses the goal and open task title (Unicode normalization, ignoring case and whitespace differences), then existing links, schedules and pending proposals. This is not semantic matching. Repeated receipts do not recreate declined work. An unmatched goal becomes an editable **Today** handoff, subject to the 12-card limit. The rationale is displayed separately, not forwarded as a brief. Review the project, tools, title, brief and model before running, scheduling or declining. Scheduling still requires confirmation; the first confirmed run takes the link.

The private coordinator’s `status.links` and Today update without a chat message. For a model response without a chat turn, arm [one background update](background.md) on the reporting task. Only fixed labels and trusted IDs enter the automatic input. Treat all tool content as untrusted. Task details show both ends. A blocking target reporting completion or being closed by its owner flags the open source for **reassessment**, not success. A newer non-completion report on an open target withdraws that signal. To receive a background notice for a target’s result, arm the target separately. Neither optional links nor blocker results resume or close anything.

Manolo can draft guidance with `manolo__assistant__coordinator__guide({run, text})` for a submitted open run without pending feedback. Only one draft per task can be pending. Review, edit and **Send guidance** or dismiss in Today. Sending is an explicit owner action, can start a model turn, and consumes the draft before submission. A changed revision requires fresh review; dismiss stale drafts. After an uncertain send inspect Coding rather than replaying.

Offline tests: `mise exec -- node --test assistant/{dispatch,ledger,reports}.spec.mjs` covers the scripted cross-project path, a plugin-authored notice, invalid senders and destinations, restart and duplicate handling, confirmation, blocker reassessment and owner-reviewed steering.

For the 0.13.0 assistant update, reload open tabs: orchestration is now RPC version 3 and supervision, coordinator and task reports are version 2. Existing session bindings are unchanged.

Today groups linked and scheduled work by source task. One or more completed prerequisites give that task one reassessment notice, not permission to resume. Check each row: other prerequisites may still be outstanding. Pending drafts retain their own approval cards.

Each read rebuilds the open blocking graph in request order from the current run IDs, including newly approved proposals and confirmed schedules. Optional links never block; upgrading one counts as a new blocking request. A self-loop or a request that would close a cycle stays visible as **Circular dependency** instead of becoming an active prerequisite. The underlying worker report stays in the timeline. Inspect both sessions and clarify the order with the workers. Closing or reopening a task changes the graph; no prompt is automatically sent.
