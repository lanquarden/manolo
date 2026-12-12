# Prompt evidence

This page owns the prepared-request half of [#90](https://github.com/lanquarden/manolo/issues/90) and the two facts that
close it to the provider: what a model request was composed of, what budget it was prepared under, whether the request
was refused before a provider was asked, and whether it entered one. It stores digests, six budget numbers and attempt
facts, never prompt text. The authorized view ([#104](https://github.com/lanquarden/manolo/issues/104)), the offline
per-layer budget report ([prompt budget](../src/prompt-budget.mjs)), [host replay](../fixtures/host-replay/README.md) and
[behavioural evaluation](behavioral-evaluation.md) are separate slices and are not claimed here.

## What ships

| Piece | Where |
| --- | --- |
| Composition record, evidence links, attempt facts and each request's budget | [`src/prompt-evidence.mjs`](../src/prompt-evidence.mjs) |
| Preparation hook (`GenerationTask.beforeRequest`, installed after the cut) | [`src/worker.mjs`](../src/worker.mjs) |
| The live trim policy a link's budget is accounted against | [`src/conversation-context.mjs`](../src/conversation-context.mjs) |
| Transport adapter on the Harness `Models`, and the provider entry | [`src/model-retry.mjs`](../src/model-retry.mjs) |
| The cut's own refusal mark, asked rather than re-decided | [`src/conversation-context-extension.mjs`](../src/conversation-context-extension.mjs) |
| Behaviour tests over a real Harness and synthetic providers | [`test/prompt-evidence.test.mjs`](../test/prompt-evidence.test.mjs) |
| The fail-closed hand-off, driven with a synthetic hook API, transport and provider entry | [`test/prompt-evidence.test.mjs`](../test/prompt-evidence.test.mjs) |

The bounds are named in the [limit inventory](../scripts/limit-inventory.data.mjs) as classified limits: eight
compositions and thirty-two links per Conversation, eight attempts per generation.

## What a Conversation's document holds

`records` holds one entry per distinct composition, keyed by the digest of the replayed system prompt and the canonical
tool declarations, plus a per-layer digest of each section and each declaration so a diff names the layer that changed. A
record is content-addressed: unchanged bytes reuse it, changed bytes are a second record, and the earlier reference is
kept.

`links` names one model request: the generation (`api.taskId`), the record, the model pin the attempt was prepared under
(its own committed checkpoint, never the live agent document), the run's placed submissions, `status: prepared`, and - when
it could be accounted for - the request's `budget` (below). A link is unique on that triple, so a retry, a tool round or a
restart of the same request never mints a second identity, and its budget is never rewritten by one either.

`attempts` is the transport half, and it belongs to the attempt rather than to the link, because one generation can have
several attempts. Each entry is `{ attempt, refused?, dispatched? }` with a timestamp per fact and nothing else:

| Reading | Means | Written where |
| --- | --- | --- |
| `prepared` | The link exists: the request was composed and committed before any provider was involved | preparation hook |
| `refused` | The cut answered this attempt with its own overflow; no provider was asked | transport adapter, from the cut's mark |
| `dispatched` | The provider object's stream was entered for this attempt, so a provider was asked | provider entry |
| absent | Unknown: not observed, older than the bound, evicted with its link, or a legacy link written before this fact | nothing — absence is never a pass |

`served`, `received`, billing and "the provider read it" are not recorded at all. An HTTP response is visible only
through a per-transport hook that several supported transports do not offer, and a proxy's status is the gateway's, not
the pinned model's. Entering the provider object is the strongest fact every API this worker can be configured with
shares, and it is the one this evidence claims.

Two consequences are deliberate:

- **A forwarded request is not a dispatch.** A credential that never resolves fails between the host `Models` adapter and
  the provider object, so the attempt stays unmeasured rather than reading as sent.
- **An aborted attempt is `dispatched` and nothing more.** The terminal message is not observed here, so nothing is
  inferred from its absence — not a success, not a failure, not a retry.

## The budget a prepared request carries

[#90](https://github.com/lanquarden/manolo/issues/90) scope 3 asks for the budget of each composition as well as its
identity, so a link carries one optional `budget` object. It is six numbers and a trim target, all of them Pi's own token
estimate over the exact bytes the request carried:

| Field | Meaning |
| --- | --- |
| `window` | the pinned model's context window |
| `reserve` | the output reserve the conversation's trim policy holds back |
| `usable` | `window - reserve`: the input budget |
| `instructions` | tokens of the replayed system prompt Pi serves (the base content and every section) |
| `tools` | tokens of the canonical served tool declarations |
| `fixed` | `instructions + tools`: paid on every request and evicted by nothing |
| `history` | `usable - fixed`: the history this composition promises; negative means the fixed layers already overran it |
| `trim` | the policy that trims this conversation and the target it enforces |

`trim` is `{ policy: 'context-cut', high, low }` for a conversation the cut owns, and
`{ policy: 'pi-compaction', at, background, keepRecent }` for one it does not. `estimated: true` travels with the object:
these are `estimateTextTokens` estimates, never billed usage. `fixed` is exactly Pi's own `estimateMessageTokens()` for
the served system message, which the tests assert instead of assuming.

The policy half is **asked of the live cut installation**, not copied from the offline report: the worker binds
`installPromptEvidence(registry, { budget: contextPrune.budget })`, and a link reports the cut's marks only when its
conversation carries the cut's own `cut` mark and the pinned model is one the cut owns. A room is an ordinary
Conversation here - when its pinned model is inside 500k-1M it is marked and reports the cut's marks, exactly like a
private Conversation - while a Task execution (never marked), a Conversation outside that window, and one whose cut is
disabled or still deferred behind a running compaction keep Pi's compaction and report `DEFAULT_COMPACTION_POLICY`'s
target, which is the policy they are actually trimmed by. The measurement half is taken from the post-cut request the hook
was handed, so the numbers describe what that request carried rather than what a fixture would have carried.

A budget is a function of the composition, the attempt's pinned model and that policy only: no attempt number, no clock,
no live agent document. A retry therefore reuses the link and its budget, and a model rewritten under the request cannot
move the numbers (a test proves the pin). The field is **absent rather than zero** when it cannot be derived - a catalog
with no window, a reserve that leaves no usable input, or a producer installed without the policy - so a reader treats
absence as `unmeasured`, exactly like a missing link. A budget names no layer and stores no text; attributing an overspend
to a layer stays the offline report's job, and a reader that needs the layer goes there. The object is a fixed shape, so
the document's existing bounds - eight compositions and thirty-two links per Conversation - bound it too; it adds no new
limit to the inventory.

## How a fact stays attached to its attempt

Hook A commits the composition, then leaves one **ticket** for the transport; the adapter takes the ticket for the
request it is about to forward, re-computes the composition and compares the pinned provider and model, and deletes it as
it takes it; the provider entry receives that same ticket on the request's own `options` and re-checks the composition
once more before naming the attempt.

The design exists because the obvious binding is unsafe. Pi reuses one leading message object across every request in a
Conversation, so keying evidence on message identity would be last-writer-wins; two identical requests in flight, a
retry, a compaction and a shared leading message would all be confusable. So:

- the hand-off is **owned by one installation**: each `installPromptEvidence()` call has its own state, so a second
  installation in the same process — another harness, another pod — can neither take nor overwrite its ticket. A leading
  object shared across installations therefore carries no fact from one harness to another;
- nothing is looked up by content or by message identity at the provider, and the A-to-adapter channel is one-shot and
  deleted on take, bound to the request's own composition and pin;
- a request that does not match — a rewrite by a hook installed after the preparation hook, another conversation's
  request, a compaction with its own system prompt — takes no ticket and records nothing;
- the provider entry writes nothing unless the ticket it was handed matches the request it is entering;
- a fact only ever folds into an **existing** link of its own generation, composition and provider/model, and only when
  exactly one matches. A stale commit therefore cannot create a record or resurrect an evicted one, a fact whose link is
  gone leaves no claim, and two links an observation cannot tell apart are ambiguous and are not written at all.

The document holds digests, budget numbers, attempt numbers and timestamps: no prompt or section text, no tool name or
description, no workspace path, no provider payload or error message, no credential.

### The fail-closed rule for one leading object

The pod never interleaves two preparations on one leading message: a preparation is followed by that request's transport
before the next attempt is prepared, so the slot is empty when the next attempt writes. A duplicate — a live ticket still
present when another preparation writes — means two attempts share one leading object, and the transport cannot tell
which preparation a take belongs to. It cannot be told from the composition either, which can be identical: an attempt
whose dispatch is still in flight and a retry that has not been sent are the same bytes and the same pin.

So a duplicate **poisons the leading object for its lifetime**. The live ticket is dropped, no later preparation writes
one, and no take names a fact: every attempt bound to that object reads `unmeasured` until the Conversation composes a
different leading message. Naming the second attempt for the first attempt's dispatch would be a false claim of exactly
the kind this evidence exists to prevent, so the ambiguity is recorded as nothing at all.

Copying or replacing the leading message is deliberately not an option: `src/conversation-context-extension.mjs` keys its
refusal mark on that object's identity (`refuses()`, `rejectionOf()`), so a copy would remove the mark and turn a refused
preflight into a request that is actually sent. The hand-off observes; it never rewrites a request.

The rule is proven with a synthetic hook API, transport and provider entry in `test/prompt-evidence.test.mjs` — the pod
cannot produce the interleaving on purpose — and the same file keeps the real integration honest: a retry names both of
its attempts on one link, and a tool round names one attempt per generation.

## Reading it

A missing link is `unmeasured`. A link with no attempts was prepared and then not observed, which is not the same as a
provider that was never asked: only `refused` says a provider was not asked. `dispatched` with no further fact is a
normal, honest record of an attempt whose terminal outcome belongs to the turn's own execution, not to this evidence. A
link with no `budget` was prepared without a derivable budget, which is not the same as a budget of zero: the trim target
is read as unmeasured, and `history` is never inferred from its absence.
