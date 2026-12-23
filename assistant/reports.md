# Task reports

A newly dispatched task has a **Task reports** thing in its private Coding session. The session's main agent can post a progress update, blocker or claimed result using a typed tool:

```js
return await tools.manolo__assistant__task_reports__report({
  requestId: 'results-v1',
  kind: 'completed',
  summary: 'Compared three options and recorded the trade-offs.',
  detail: 'Findings are in the task transcript. The estimates still need the owner’s review.',
});
```

The `kind` is `progress`, `blocked` or `completed`. The server validates a nonblank single-line summary (up to 2,000 characters), plain-text details (up to 4,000 characters, optionally empty), and an ID of 1–128 ASCII letters, digits, underscores or hyphens. Use a fresh ID for each distinct report and reuse that ID only for the identical report. The receipt `{ id }` confirms acceptance into the ledger, not verification of the report. Do not put credentials in any field. Use [session feedback](requests.md) if you need to ask the owner a question.

## What the receipt does not do

[Infinitary’s whose-turn rule](https://github.com/lanquarden/infinitary-apps/blob/7cda696b8416f941f04e4d441ae8d9f23ab142ea/docs/report-sort.md) uses typed host facts and explicit worker declarations, not classification of report prose. Manolo borrows that distinction: the report's kind is what the agent **declares**, not proof of completion. The session's activity, pending feedback and the owner's close/reopen decision are separate facts. Only an [explicitly armed update](background.md) can queue a separate coordinator wake. Report intake never changes the schedule, executes work or closes the task.

## Boundary and verification

Roam grants the report capability to the session agent at the thing's place. The server independently checks the original maker is still an owner, the authenticated worker matches the bound session, and the workspace is still a private session. A grant to another worker does not make the report portable. The server passes the bound owner, session and server timestamp to the supervision ledger; caller input supplies none of those. The ledger must verify the run binding and serialize receipt deduplication by owner, session and report ID. Moving or removing the thing does not transfer or erase existing ledger entries.

`mise exec -- node --test assistant/reports.spec.mjs` verifies the native thing and worker facet against a disposable Roam kind server. It covers opt-in, invalid input, wrong-worker and non-owner refusal, rechecking privacy, and reporting through a test sink. It does not call a model. The real dispatch and ledger wiring is exercised separately in `assistant/dispatch.spec.mjs`.
