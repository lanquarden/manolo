# Conversation context cut

[Back to the project overview](../README.md) · [Documentation](README.md)

A Conversation on a large-window model keeps its whole transcript. When that transcript approaches the model's window,
Manolo evicts the *oldest complete runs* from the active context instead of summarising history into a synthetic turn.
The [glossary](../GLOSSARY.md#language) calls this a **Context cut**.

The cut is not compaction: it never writes a summary, never rewrites a retained turn, and never deletes anything. It is
one durable `head` entry - the same mechanism Pi itself uses to start a context at a point in the transcript - so the
transcript, the Inbox preview, the owner-scoped turn lookup, and the token ledger keep every turn, while what the model is
sent from then on starts at the retained run.

## The policy

- **Owned models**: a model whose context window is 500k-1M tokens inclusive. The range is the product decision, not
  operator configuration: a mark tuned for a 500k window must never quietly start cutting a 200k one. A smaller window
  keeps Pi's own behaviour and its own compaction policy.
- **Usable input**: the model's window minus its own output ceiling (`maxTokens`). A catalog entry that advertises its
  whole window as output (or more) cannot be a reserve at all, so such a model takes `MANOLO_CONTEXT_PRUNE_RESERVE_TOKENS`
  instead - reading it as "no usable input" would silently drop the Conversation into Pi's summarizing compaction, which
  is a different product decision.
- **Marks**: `high` = 50% and `low` = 10% of the usable input, both configurable.
- **At a request**: below `high` the provider receives exactly Pi's rendered context. At or above `high`, the oldest
  complete runs are evicted until the request is at or below `low`, or until no eligible run is left. Between cuts
  nothing is rewritten, and an evicted run is never put back.

### One cut, committed once

The `beforeRequest` hook of Pi's generation task measures the committed context and, above the mark, commits one
`pi.system` entry whose `head` is the first entry of the oldest retained run and whose `model` carries the system
messages the dropped runs contributed. The attempt then sends the context Pi derives from that marker.

That is what makes the cut monotonic. A restart, a retry, a wider mark, an operator reload, or a model switch below the
range derives the same active context from the committed `head`; there is no second decision to disagree with the first,
so an evicted run cannot come back and the same cut cannot be applied twice.

The marker is a real `pi.system` entry, so Pi's own prompt planner keeps taking its minimal-patch path: the carried
sections and tool declarations replay to exactly what was in force, and a later Blueprint or tool change is the one patch
Pi would write anyway.

The cut therefore rewrites no prompt. Pi only patches minimally when its range holds a `pi.system` entry *after* the head
marker, and the marker is itself the head, so the cut commits one zero-contribution `pi.system` entry (`model: []`)
directly after it. Without it the next `prepare` would write Pi's complete baseline over the marker's carried messages and
that request would carry different system messages from the one at the cut; with it, the request at the cut and the
request after it are byte for byte the same, and only a deliberate Blueprint or tool change writes a patch.

### What always survives

- Every `system` message: the fixed AGENTS/identity instructions, the Conversation Blueprint, the global-context skills
  section, and every tool declaration in force. They ride on the marker, in their original order, so a dropped tool
  declaration never changes the request's tool list.
- The whole current run: its first entry (`pi.live.run.first`), every tool call and tool result, and every steered or
  queued input admitted while it runs. A cut only starts at the first entry of a *completed* run, proven from the pod's
  own settled submissions - every input of one run settles with that run's answer, so the lowest entry among the
  submissions sharing an answer is where the run started. It never lands inside a round or between a call and its
  result, a continuation an `onYield` decision appends (no submission, so never a boundary) stays with its run, a run
  that failed or was aborted (settled `unanswered`) is left behind by the next completed run's start rather than guessed
  at, and a run that started with a machine entry of another kind is a boundary like any other.
- A shared room's instructions. Rooms are Conversations and follow the same policy: the cut can only forget, never
  inject, which is strictly weaker than letting a summarizer rewrite shared history.

### Not in scope

- Task executions, including Orchestrator Tasks. A Task-owned conversation copies its owner's `pi.agent` document but
  never the mark this policy uses, so a Task on the same 1M model keeps Pi's behaviour.
- Work-session children: they are created and configured by their own owner, never admitted through the Conversation turn
  service.
- Any model outside 500k-1M. Switching a Conversation down to a smaller model unmarks it in the same commit, and Pi's
  ordinary compaction policy applies again. The cut already committed stays applied - it is part of the conversation's
  own history - and no new pruning happens for the smaller model.
- The scope transition itself. A summarizing compaction the smaller model started may still be running when the owner
  switches up: it passed `beforeCompact` while the conversation was unmarked, so declining cannot stop it. Enabling the
  cut therefore waits for it - the admission reads `pi.live.compactions` in its own commit, and Pi creates a compaction in
  a commit of the same conversation, which the session serialises with it, so the fence is exact - and the conversation
  keeps Pi's own behaviour for that one turn. The cut is enabled by the next admission once nothing is compacting, and
  Pi's compaction is never switched off globally.

## Hard overflow

If even the maximal cut cannot bring the request under the usable input, nothing protected is dropped to make it fit and
the request is **never sent**. The maximal cut is committed, and the attempt is handed the smallest honest request marked
for this installation; the `Models` adapter the Harness runs on (`contextPruning.wrapModels()`, passed only to
`Harness.open`) recognises the mark and answers that one request with Pi's own context-overflow assistant error instead of
forwarding it, whichever request entry point (`streamSimple`, `stream`, `completeSimple`) the attempt reaches it by. A
provider that would clamp the input, truncate it, or accept it silently therefore never sees it. Pi classifies the error
as an overflow (its message starts `Context window exceeded`), and an overflow is never retried: with compaction
switched off for an owned Conversation, no compaction task can make the next request fit either.

The owner sees a failed turn, every entry stays in history, and the fact that the request did not fit is recorded on the
conversation's mark (`context.overflow` in the settings route) and in the failed turn's own error text, instead of being
left for a failed turn to explain. The attempt's own preparation also carries the refusal ([prompt
evidence](prompt-evidence.md)), which reads this mark through `refuses()` and is never a second authority for it.

Pi Durable 1.6.1 gives a hook no way to fail its task before the provider is called: `beforeRequest` may only replace the
messages of the attempt, and an ordinary throw is reported against the extension and the request is sent as Pi rendered
it (`hooks.each` in `harness/scheduler.js`, `GenerationHooks.beforeRequest` in `harness/types.d.ts`). The mark is what
turns a replacement into a refusal without a fork: the generation task spreads the array it was given
(`streamResponse()`), so the array's identity is lost and every message's identity is kept, and the adapter only ever
answers a message this installation marked.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `MANOLO_CONTEXT_PRUNE` | `on` | `off` disables the cut; requests are sent as Pi rendered them. |
| `MANOLO_CONTEXT_PRUNE_HIGH` | `0.5` | High-water mark, as a fraction of the usable input. |
| `MANOLO_CONTEXT_PRUNE_LOW` | `0.1` | Low-water mark of the same usable input. |
| `MANOLO_CONTEXT_PRUNE_RESERVE_TOKENS` | `16384` | Output reserve for a model whose catalog entry has no usable output ceiling. |

A value that cannot be honoured (`low` not below `high`, a fraction outside 0-1) refuses to start the worker rather than
silently keeping a different policy.

## Reporting

The `settings` route reports, for the model the conversation actually pinned:

- `context.tokens` - Pi's estimate of the committed *active* context, which already carries every committed cut;
- `context.request` - the projected size of the next request under the same marks;
- `context.high` / `context.low` - the marks in tokens;
- `context.cut` - the kind of cut the next request would make, when it would make one;
- `context.overflow` - `true` when the last request even the maximal cut could not fit;
- `context.compacting` - `true` while a summarizing compaction is running, which is why the cut is not enabled yet.

## The prompt budget report

A request's window is fixed by the model, so the prompt can only spend it: the instructions section and the tool
declarations are paid for on every request, and the remainder is the history the conversation can promise. `scripts/check-prompt-budget.mjs`
measures that split for each composition the product serves - a private Conversation, a room, a Task child - and is a step
of `npm run check` (`node scripts/check-prompt-budget.mjs --json` prints the same report as JSON).

It runs offline. The instructions come from the production composition functions and the declarations from a real Pi
registry - a real `Harness` resolves each composition exactly as the worker configures it - but nothing is dispatched, the
storage is in memory, and the fixture provider throws if a stream is ever reached. A CI run therefore makes no provider
call and creates no Inbox item. Every number is an `estimateTextTokens` estimate over the section and declaration bytes Pi
would serve, never billed usage.

The runtime counterpart lives with the request evidence: each prepared-request link carries the same six facts (window,
reserve, instructions, tools, promised history, trim target) measured on the request that was actually sent, with the trim
target taken from the live cut's own configured marks. See [prompt evidence](prompt-evidence.md#the-budget-a-prepared-request-carries);
this report stays the per-layer, offline check.

Per composition the report names the model window, the output reserve and where it came from, the usable input, the
instructions and tools with per-layer token counts, the history the composition leaves promised against the floor its
reviewed ceiling allows, and the trim target the policy would act on. Two policies are reported, because they are two
shipped behaviours: the cut above measures the Conversation marks (50%/10% of usable), while a Task execution and any
Conversation outside 500k-1M keep Pi's compaction (`reserveTokens`, `backgroundTokens`, `keepRecentTokens`).

Codemode is opt-in and adds a prompt section and tool of its own, which these compositions do not install: a worker
serving codemode carries a section the report does not count, and it says so rather than estimating it.

A composition fails the check when it spends more than the ceiling reviewed for it, when its fixed layers alone exceed the
cut's low-water mark - they are carried by the cut's own marker and can never be evicted, so no cut could reach the target -
or when there is no catalog window to derive a budget from. Each failure names the layers, largest first, that together
account for the excess. The fixtures and their reviewed ceilings live in [`fixtures/prompt-budget/compositions.mjs`](../fixtures/prompt-budget/compositions.mjs).

## Where it lives

- [`src/conversation-context.mjs`](../src/conversation-context.mjs) — the pure policy: eligibility, the marks, the run
  boundaries a cut may start at, and the decision for one request.
- [`src/conversation-context-extension.mjs`](../src/conversation-context-extension.mjs) — the `pi.generation`
  `beforeRequest` hook that commits the cut and sends the context it derives, the `pi.compaction` `beforeCompact` hook
  that declines a summary for an owned conversation, the host `Models` adapter that refuses a request even the maximal
  cut could not fit, and the admission seam that marks the conversation and switches Pi's compaction off for it.
- [`src/model-usage.mjs`](../src/model-usage.mjs) — the active context and the projected next request.
- [`src/worker.mjs`](../src/worker.mjs) — the turn admission calls that seam in the admission's own commit, and the
  `settings` route reports the marks, the projection, and the overflow record.
