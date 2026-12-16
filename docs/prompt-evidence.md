# Prompt evidence

This page owns the prepared-request half of [#90](https://github.com/lanquarden/manolo/issues/90) and the two facts that
close it to the provider: what a model request was composed of, what budget it was prepared under, whether the request
was refused before a provider was asked, and whether it entered one. It stores digests, budget estimates and attempt
facts, never prompt text. The authorized view ([#104](https://github.com/lanquarden/manolo/issues/104)) is described below. The offline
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
| The authorized, redacted execution view: matching, layers, diffs, pins, attempt readings, the budget allowlist and evaluation allowlist | [`src/prompt-evidence-view.mjs`](../src/prompt-evidence-view.mjs) |
| Recorded evaluation store and strict composition/model matching (`behavioral` and `host-replay`) | [`src/eval-evidence.mjs`](../src/eval-evidence.mjs) |
| The Chat turn's on-demand Evidence disclosure, its fail-closed states and the parsed reading | [`web/features/chat/turn-evidence.tsx`](../web/features/chat/turn-evidence.tsx), [`web/features/chat/evidence.ts`](../web/features/chat/evidence.ts) |
| The disclosure over the built export: no read before the open, the row's own turn ID, refusal and revocation, desktop and phone | [`test/turn-evidence-browser.test.mjs`](../test/turn-evidence-browser.test.mjs) |
| The view over a real worker: bearer auth, owner isolation, legacy, and a real Task and Conversation turn | [`test/prompt-evidence-view.test.mjs`](../test/prompt-evidence-view.test.mjs) |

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

### The authorized view (#104)

A detail surface reads one execution's evidence as an `evidence` field on the read it already makes — the Task execution
detail (`GET /v1/tasks/:id?details=1`, and the Task detail itself) and a Conversation turn's own detail
(`GET /api/turns/:id?evidence=1` → `GET /v1/turns/:id?evidence=1`). Ordinary polls omit it. There is no second transcript store and no separate route, and the authorization is the existing
one: the relay asserts the owner, the worker derives that owner's scope, and the evidence is read through
[`src/prompt-evidence-view.mjs`](../src/prompt-evidence-view.mjs) only after the Task or turn was authorized.

Two surfaces read it today. The Task detail's Execution pane renders it from the detail it already has. In Chat, a
finished Conversation turn carries a closed **Evidence** disclosure
([`web/features/chat/turn-evidence.tsx`](../web/features/chat/turn-evidence.tsx)) that makes this one read only when the
owner opens it, for the exact turn ID the row holds - never an ID inferred from a neighbouring message, and never a poll.
The facts are the same ones the Task detail draws, because it is the same parser and the same body component; closing the
disclosure drops the reading and reopening asks again, so a revoked session or a refused read shows its reason instead of
a stale pane.

Two gates decide whether that disclosure exists and what it may keep, because a disclosure that outlives either fact is a
private reading nobody stands behind:

- **A confirmed, settled turn, and nothing else.** The turn must have settled, and the relay must have answered for it -
an admission, a history row or a poll, not a row this screen settled by itself. The `failed` row a status-check 404 leaves
is a turn the relay has no record of; it offers no disclosure, because the only answer such a read could get is a refusal.
- **Hidden means dropped, not kept.** The shell retains a visited panel behind another tab and the document itself can be
switched away from, so the disclosure is told which panel is on screen (`visible`, the same prop the Tasks and Inbox panels
take) and asks the browser whether the document is visible. Hiding either one closes it, aborts a read in flight and discards
the reading; showing it again reads nothing until the owner opens it, and that open is a new authorized answer.

The projection is strict about *which* requests it shows. A link is included only when the run it was prepared in carried a
placed submission this execution names — for a Task, the submissions proven to belong to the execution the ledger is
driving: the one Pi admitted for it, the ledger's own fence for the same execution, and the ones its execution record
retained as superseded inside that same execution (below); for a turn, the submission the turn was admitted under — so
another run of the same conversation, another turn, another owner's Task, a room's other principals and the shared Board
are excluded by construction. The Task binding is checked rather than assumed: the retained execution must name the Task's
own immutable conversation and the current `execution_id`, or the reading is `not_current`. The same binding gates the other
three views of that one execution read - the transcript, its health projection and a transcript image - so a retained
`TaskExecution` document that does not name the bound session and the execution the ledger is driving publishes none of
them. A document with no matching link
is `not_recorded`, and on a terminal execution that reading is also marked `legacy`: an execution from before this evidence
existed and one whose document rolled out of its bound read the same way, and neither is an empty list that a surface could
show as "there was nothing to send".

A correction or a continuation is still the same execution. A corrective turn, the continuation of a blocked execution and a
child-outcome wake each replace that execution's `submissionId` while keeping its `execution_id`, and the requests the run
really made would otherwise lose their link the moment the run was corrected — the evidence document still holds them, and
the detail would show only the newest turn. So the commit that replaces the identity also appends the identity it replaces to
a bounded `evidenceSubmissions` list on the execution's own record, and the Task read treats those as submissions this
execution proves. Three limits are the contract rather than a validation:

- **Only this execution's history.** The list is written from the identity the record already carried — never from a request,
a turn or a link — and it carries the `execution_id` it belongs to. A list that does not name the exact execution the ledger
is driving is a previous execution's proof and is ignored, and the admission is still authorized by the current submission
and the ledger's fence alone; retaining a prior identity only adds evidence the execution already made, never access.
- **Bounded by the evidence document.** The list keeps the most recent `links` submissions (thirty-two, `PROMPT_EVIDENCE_BOUNDS`)
because a request older than that capacity has no link left to show: it adds no bound of its own to the inventory.
- **Never on the wire.** The retained identities live on the durable execution record, which no route projects; the evidence
document still carries no submission id, and neither does the detail that renders it. A cleared fence (the admission window
before a replacement is placed) and a worker restart both leave the list readable, so a Task does not appear to have never
asked for the work it was corrected on.

`requests` is one entry per model request (oldest first, bounded by the same thirty-two-link bound), each carrying its
composition, the model pin it was prepared under, `status: 'prepared'`, `reading`/`attempts` over the closed vocabulary
`dispatched`, `refused` and `unknown` (absence is `unknown`, never a pass), and — when it differs from the request before it
in this execution — a `diff`. The transition belongs to the request and not to the composition: a sequence A → B → A is
three requests and two transitions, and deduplicating compositions would lose the return to A. `compositions` holds one
entry per distinct composition this execution used (at most eight) with the prompt and tool fingerprints, the base-layer
digest and the per-section and per-declaration digests, and no timestamp of its own: the durable record's `at` is
conversation-wide, and the only clock on the wire is the request's. Every field is picked explicitly and clipped, a
model-pin string carrying control characters or a bidi override is dropped rather than rendered, the whole document is
bounded at 64 KiB on both sides of the wire, and the relay re-runs the same `boundedPromptEvidence` allowlist on what the
worker sent — beside a transcript that may already use most of its 1 MiB answer cap.

The runtime budget (#90's producer) is carried per request as `requests[i].budget` and is projected through that same
allowlist, including a re-check of its own arithmetic (`usable = window - reserve`, `fixed = instructions + tools`,
`history = usable - fixed`); a negative `history` is an overrun and is forwarded as one. A request with no budget is
unmeasured, never zero. Which trim policy a conversation reports is the producer's reading of the live installation — a
conversation the cut owns reports `context-cut`, including an eligible room, and one it does not own reports Pi's own
compaction target — and this view never re-derives it from the model, the audience or the conversation kind.

When an operator has recorded reviewed evaluation summaries (`eval-evidence.json` in `MANOLO_DATA_DIR`, or
`MANOLO_EVAL_EVIDENCE_PATH`), [`src/eval-evidence.mjs`](../src/eval-evidence.mjs) matches them fail-closed to an
`available` execution view's active request (`requests.at(-1)`):

- **Exact composition and surface.** Both `prompt.sha256` (hashed over the rendered `GenerationTask` system message,
  including `<instructions>\n...\n</instructions>` and any extension sections) and `tools.sha256` must match on the
  corresponding surface (`task` for a Task execution, `conversation` for a Conversation turn). Executions with different
  rendered prompts — such as per-Task dynamic `workspaceText`, per-turn `turnGuidance` additions, or `replay-host`
  stubbed configurations — do not match a baseline composition and fail closed to **Unmeasured**.
- **Exact model pin for behavioural runs.** A `behavioral` entry must also match the active request's pinned `provider`,
  `modelId`, and thinking level (defaulting unset thinking level to `off`, matching Pi Durable). A `host-replay` entry
  never carries a `model` claim and is never relabelled as `behavioral`; when both match, `behavioral` is preferred.
- **Fail-closed on absence or drift.** A missing, unreadable, oversized, or corrupted store, or any composition or model
  drift, omits `evaluation` so `#104` renders **Unmeasured** rather than guessing or carrying forward stale results.
- **Closed wire allowlist.** `boundedEvaluation` inside `boundedPromptEvidence` permits only `type` in
  `{ 'behavioral', 'host-replay' }`, `status` in `{ 'pass', 'fail', 'unmeasured' }`, positive integer `scenarios`,
  epoch-millisecond `at`, and bounded control/bidi-free strings for `baseline`, `detail`, and (for `behavioral` only)
  `model`. Raw prompts, assistant answers, and recordings never enter the store or the wire view.

The [quick branch reader](workspace.md#inspect-quick-branches) shows published fork transcripts, not prompt
evidence. The originating turn's evidence belongs to that turn,
not to the fork.

### Inspect a shadow pilot snapshot (#105)

The [pilot writer](../pilots/shadow/evidence.mjs) is separate from the #104 execution view. Given a `live-synthetic`
report, `renderEvidence(report)` returns Markdown and `await writeEvidence(path, report)` creates a new owner-readable
file (`0400`). Choose a fresh path in a private directory. Neither function calls a model, posts an Inbox item or links
observations to a production Task, turn or evaluation. The decision remains **no-go**.

The report describes synthetic inputs to live DeepSeek (`deepseek-v4.1-flash` via `opencode-go`). Read the served
fingerprint as the observer's composition digest, not a receipt from the provider. Each numbered scenario shows the
caller's allowed options, label, observed outcome, value, reason, latency, tokens and catalog USD estimate, not an
invoice. Missing usage or cost reads `unknown`. The per-caller counts come from the rows, not supplied totals. A
`default` label scores keeping the default as correct; the comparison uses the suggestion only for an answered row.

The writer requires all 24 distinct scenarios within the Inbox's 16 KiB limit. It cross-checks locked labels,
caller options, composition digests, token counts and the pinned tariff. This checks consistency, not authenticity:
a local file cannot prove that inference happened. It rejects malformed observations
before opening the file and never copies prompts, provider text, error messages or arbitrary metadata.

To check inspection offline, run `MANOLO_NEXT_WORKSPACE_DIR="$PWD/web/out" node --test test/shadow-evidence.test.mjs`
with a [built workspace and Chromium](local-development.md). The [test](../test/shadow-evidence.test.mjs) fabricates
observations by default. To inspect the [live pilot](../pilots/shadow/README.md#live-shadow-trials) instead, set
`MANOLO_SHADOW_REPORT_FILE` to its local 24-row JSON report for that command. The test revalidates the rows, writes a
temporary Markdown snapshot and seeds those exact bytes as an answered report on a fixture worker.
It checks that the owner can read the rendered report without decision controls and another principal cannot read it.
This tests inspection, not live quality or billing.
