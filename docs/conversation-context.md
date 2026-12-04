# Conversation context cut

[Back to the project overview](../README.md) · [Documentation](README.md)

A Conversation on a large-window model keeps its whole transcript. When that transcript approaches the model's window,
Manolo evicts the *oldest complete turns* from the model request instead of summarising history into a synthetic turn.
The [glossary](../GLOSSARY.md#language) calls this a **Context cut**.

The cut is not compaction: it never writes a summary, never rewrites a retained turn, and never deletes anything. The
transcript, the Inbox preview, the owner-scoped turn lookup, and the token ledger keep every turn; only the messages of
one model request change, and only for that request.

## The policy

- **Owned models**: a model whose context window is 500k-1M tokens inclusive. A smaller window is left exactly as it was,
  with Pi's own behaviour and its own compaction policy.
- **Usable input**: the model's window minus its own output ceiling (`maxTokens`), or minus
  `MANOLO_CONTEXT_PRUNE_RESERVE_TOKENS` when the catalog does not say. The answer and the prompt come from the same
  window, so reserving less would hand the model input it does not have.
- **Marks**: `high` = 50% and `low` = 10% of the usable input, both configurable.
- **At a request**: below `high` the provider receives exactly Pi's rendered context. At or above `high`, the oldest
  complete turns are evicted until the request is at or below `low`, or until no eligible turn is left. Between cuts
  nothing is rewritten, and an evicted turn is never put back.

### What always survives

- Every `system` message: the fixed AGENTS/identity instructions, the Conversation Blueprint, the global-context skills
  section, and every tool declaration in force. A dropped tool declaration would change the request's tool list, so the
  system messages are kept in place and in order.
- The whole current run: its first message, every tool call and tool result, and every steered message admitted while it
  runs. A cut never starts inside a round, and never at a boundary that would leave a tool result behind its call.
- A shared room's instructions. Rooms are Conversations and follow the same policy: the cut can only forget, never
  inject, which is strictly weaker than letting a summarizer rewrite shared history.

### Not in scope

- Task executions, including Orchestrator Tasks. A Task-owned conversation copies its owner's `pi.agent` document but
  never the mark this policy uses, so a Task on the same 1M model keeps Pi's behaviour.
- Work-session children: they are created and configured by their own owner, never admitted through the Conversation turn
  service.
- Any model outside 500k-1M. Switching a Conversation down to a smaller model unmarks it in the same commit, and Pi's
  ordinary compaction policy applies again.

## Hard overflow

If even maximal eviction cannot bring the request under the usable input, nothing protected is dropped to make it fit.
The smallest honest request is sent and the provider refuses it, which Pi reports as a failed turn with the provider's own
overflow message: explicit, never retried, and never converted into a summary. The owner sees the failed turn; every
entry stays in history.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `MANOLO_CONTEXT_PRUNE` | `on` | `off` disables the cut; requests are sent as Pi rendered them. |
| `MANOLO_CONTEXT_PRUNE_HIGH` | `0.5` | High-water mark, as a fraction of the usable input. |
| `MANOLO_CONTEXT_PRUNE_LOW` | `0.1` | Low-water mark of the same usable input. |
| `MANOLO_CONTEXT_PRUNE_MIN_WINDOW` | `500000` | Smallest owned context window, inclusive. |
| `MANOLO_CONTEXT_PRUNE_MAX_WINDOW` | `1000000` | Largest owned context window, inclusive. |
| `MANOLO_CONTEXT_PRUNE_RESERVE_TOKENS` | `16384` | Output reserve for a model whose catalog entry has no `maxTokens`. |

A value that cannot be honoured (`low` not below `high`, a window range that excludes itself, a fraction outside 0-1)
refuses to start the worker rather than silently keeping a different policy.

## Where it lives

- [`src/conversation-context.mjs`](../src/conversation-context.mjs) — the pure policy: eligibility, the marks, and the
  decision for one request.
- [`src/conversation-context-extension.mjs`](../src/conversation-context-extension.mjs) — the `pi.generation`
  `beforeRequest` hook that applies it, the `pi.compaction` `beforeCompact` hook that declines a summary for an owned
  conversation, and the admission seam that marks the conversation and switches Pi's compaction off for it.
- [`src/worker.mjs`](../src/worker.mjs) — the turn admission calls that seam in the admission's own commit, and the
  `settings` route reports the marks and the projected request size.

Why the request boundary and not a durable `head` entry: a hook cannot write, so a head could only be placed by a task
created at a round or run boundary, which cannot cover growth inside a run — the tool rounds that actually overflow a
large window. It would also make Pi rewrite the whole fixed prompt as a fresh baseline entry after every cut, and it would
have to point into the middle of a round to be worth anything, which is exactly where a head orphans tool results and
steered messages. The request seam cuts the rendered message list, where results are already ordered and every boundary
can be checked directly.

## Checking it

```sh
npm test -- test/conversation-context.test.mjs test/conversation-context-policy.test.mjs
```

The tests run the real pinned Pi Durable on a SQLite file with the real turn service and a scripted model, and assert the
messages the provider actually received: requests below the mark unchanged, the cut over it, the fixed prefix and tool
declarations intact, the current run whole across its tool rounds and a steered message, the same cut after a restart with
nothing reinserted, an unmarked Task-style conversation untouched, and an explicit failure for an honest overflow.
