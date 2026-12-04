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
Pi would write anyway. The first `prepare` after a cut writes Pi's complete baseline once (that baseline omits the
marker's carried messages), and every request after it is stable.

### What always survives

- Every `system` message: the fixed AGENTS/identity instructions, the Conversation Blueprint, the global-context skills
  section, and every tool declaration in force. They ride on the marker, in their original order, so a dropped tool
  declaration never changes the request's tool list.
- The whole current run: its first entry (`pi.live.run.first`), every tool call and tool result, and every steered or
  queued input admitted while it runs. A cut only starts at the first entry of a *completed* run - one preceded by an
  answer that is not a tool call - so it never lands inside a round or between a call and its result.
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

## Hard overflow

If even the maximal cut cannot bring the request under the usable input, nothing protected is dropped to make it fit. The
maximal cut is committed, the smallest honest request is sent, and the provider refuses it; Pi classifies that as context
overflow, and an overflow is never retried (with compaction switched off for an owned Conversation, no compaction task can
make the next request fit either). The owner sees a failed turn, every entry stays in history, and the fact that the
request did not fit is recorded on the conversation's mark (`context.overflow` in the settings route) instead of being
left for a failed turn to explain.

Pi Durable 1.6.1 gives a hook no way to fail its task before the provider is called: `beforeRequest` may only replace the
messages of the attempt, and an ordinary throw is reported against the extension and the request is sent as Pi rendered
it (`hooks.each` in `harness/scheduler.js`, `GenerationHooks.beforeRequest` in `harness/types.d.ts`). So the explicit
failure is Pi's own overflow classification, and the tests pin both halves of it: exactly one request for the run and a
failed turn.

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
- `context.overflow` - `true` when the last request even the maximal cut could not fit.

## Where it lives

- [`src/conversation-context.mjs`](../src/conversation-context.mjs) — the pure policy: eligibility, the marks, the run
  boundaries a cut may start at, and the decision for one request.
- [`src/conversation-context-extension.mjs`](../src/conversation-context-extension.mjs) — the `pi.generation`
  `beforeRequest` hook that commits the cut and sends the context it derives, the `pi.compaction` `beforeCompact` hook
  that declines a summary for an owned conversation, and the admission seam that marks the conversation and switches
  Pi's compaction off for it.
- [`src/model-usage.mjs`](../src/model-usage.mjs) — the active context and the projected next request.
- [`src/worker.mjs`](../src/worker.mjs) — the turn admission calls that seam in the admission's own commit, and the
  `settings` route reports the marks, the projection, and the overflow record.
