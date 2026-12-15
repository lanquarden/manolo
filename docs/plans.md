# Declarative plans, Board batch compiler, and outcome gates (#95)

This page documents the shipped pure validator/compiler contract in [`src/plan-declaration.mjs`](../src/plan-declaration.mjs), the isolated `#97` 5-implementation benchmark and `#99` capacity-admission run in [`pilots/board/plan-pilot.mjs`](../pilots/board/plan-pilot.mjs), and its opt-in read-only evidence snapshot in [`pilots/board/plan-evidence.mjs`](../pilots/board/plan-evidence.mjs).

> **Scope and non-claims:** Shared Board dispatch, Helm chart changes, and a conversational `file_plan` agent tool remain **not** shipped in this slice. Local worker plan filing (`filePlan` in `src/task-store.mjs`), deterministic edge/binding/condition progression (`reconcilePlanSteps` in `src/task-store.mjs` and `src/task-loop.mjs`), authorized worker/relay read projections (`GET /v1/tasks/:id`, `/v2/owner-workspace/tasks/:id`, `GET /api/tasks/:id`), and `#104` live Plan & `#98` Blueprint inspection in the web workspace are shipped and verified by tests; nothing grants merge or deploy authority.

## What ships in this slice

| Piece | Where | Verified by |
| --- | --- | --- |
| Pure plan validator, `#98` pin resolver, deterministic Board batch compiler, outcome gates, and bounded read validator | [`src/plan-declaration.mjs`](../src/plan-declaration.mjs) | [`test/plan-declaration.test.mjs`](../test/plan-declaration.test.mjs) |
| Local worker declarative plan ledger (`task_plans`, `task_plan_steps`), idempotent `filePlan`, deterministic `reconcilePlanSteps` (0 supervisory model calls), and scheduler reconciliation | [`src/task-store.mjs`](../src/task-store.mjs), [`src/task-loop.mjs`](../src/task-loop.mjs) | [`test/plan-runtime.test.mjs`](../test/plan-runtime.test.mjs) |
| [Owner proposal, review and explicit decision](#owner-api-for-private-offers) | [`src/relay.mjs`](../src/relay.mjs), [`src/plan-offer-view.mjs`](../src/plan-offer-view.mjs), [`src/worker.mjs`](../src/worker.mjs) | [`test/relay-worker-plan-offers.test.mjs`](../test/relay-worker-plan-offers.test.mjs), [`test/plan-offer-view.test.mjs`](../test/plan-offer-view.test.mjs) |
| Authorized owner-scoped plan read projections (`GET /v1/tasks/:id`, `/v2/owner-workspace/tasks/:id`, `GET /api/tasks/:id`) and `#104` Plan view + `#98` Capabilities link | [`src/owner-workspace.mjs`](../src/owner-workspace.mjs), [`src/relay.mjs`](../src/relay.mjs), [`web/features/tasks/plan-view.tsx`](../web/features/tasks/plan-view.tsx), [`web/features/tasks/task-detail.tsx`](../web/features/tasks/task-detail.tsx), [`web/features/tasks/task-meta.tsx`](../web/features/tasks/task-meta.tsx), [`web/app/capabilities-target.ts`](../web/app/capabilities-target.ts) | [`test/plan-runtime.test.mjs`](../test/plan-runtime.test.mjs), [`test/task-plan-browser.test.mjs`](../test/task-plan-browser.test.mjs) |
| Named plan limits (`MAX_PLAN_TASKS`, `MAX_PLAN_NEEDS`, `MAX_PLAN_ASSIGNMENT`, `MAX_PLAN_IDEMPOTENCY_KEY`) | [`scripts/limit-inventory.data.mjs`](../scripts/limit-inventory.data.mjs) | [`test/limit-inventory.test.mjs`](../test/limit-inventory.test.mjs) |
| Pure plan declaration digest (the exact legacy receipt bytes), the `plan.file` filing digest and the shared execution preparation used by `filePlan` | [`src/plan-declaration.mjs`](../src/plan-declaration.mjs) | [`test/plan-filing-digest.test.mjs`](../test/plan-filing-digest.test.mjs) |
| Isolated Board pilot & `#97` benchmark + `#99` capacity admission (`npm --prefix pilots/board run plans`) | [`pilots/board/plan-pilot.mjs`](../pilots/board/plan-pilot.mjs) | Loopback `@vercel/board` `0.75.0`, `openTaskStore` (`maxRunningTasks: 2`), Pi Durable `fauxProvider` |
| Opt-in read-only evidence snapshot (`npm --prefix pilots/board run plans -- --evidence PATH`) | [`pilots/board/plan-evidence.mjs`](../pilots/board/plan-evidence.mjs) | [`test/board-plan-evidence.test.mjs`](../test/board-plan-evidence.test.mjs) |

## Declarative plan v1 contract

A Manolo plan declaration has the shape:

```json
{
  "board": "private/plan",
  "idempotencyKey": "plan-97-benchmark-1",
  "tasks": [
    { "key": "impl-1", "blueprint": "impl", "assignment": "Implement slice 1", "for": "pilot:user:ada+impl" },
    { "key": "review-1", "blueprint": "review", "assignment": "Review slice 1", "needs": ["impl-1"], "inputs": { "reviewOf": "impl-1.handoff" } },
    { "key": "integration", "blueprint": "integrate", "assignment": "Integrate verified slices", "needs": ["review-1"], "requires": { "review-1.verdict": ["go", "go_with_nits"] } }
  ]
}
```

`validatePlanDeclaration(plan, options)` enforces every invariant **before** any Board write:

- **Authorization and consent:** Requires a trusted Blueprint catalog, explicit Board access (`access.authorized === true`, `canPost !== false`, `canLabel !== false`, matching `board`, and trusted `principal` when an identity allowlist is supplied), and explicit plan consent (`consent.granted === true`, matching `board`, optional `consent.maxTasks`). Missing or denied access/consent fails closed.
- **Bounds:** `MAX_PLAN_TASKS = 100` (and optional `policy.maxTasks <= 100`), `MAX_PLAN_NEEDS = 20` per entry, `MAX_PLAN_ASSIGNMENT = 4000` characters per step assignment, and `MAX_PLAN_IDEMPOTENCY_KEY = 128` characters. Oversized plans (`>100`) are refused with `plan_too_large` before compiling anything.
- **Blueprint `#98` pinning:** `resolveCatalogPin` validates every step's `blueprint` and `catalogRevision` against the trusted catalog, resolves its model profile, rejects credential-shaped model IDs or untrusted identities, and pins `{ blueprint, catalogRevision, revision, model }` without leaking private instructions, tools, workspace paths, or secrets into Board payloads.
- **Same-Board acyclic `needs[]`:** Every dependency must name a declared task key in the same plan with no duplicates, no self-edges, and no cycles (checked via Kahn topological sort).
- **Typed `inputs` allowlist:** Only allowlisted bindings (`reviewOf`) are accepted. `reviewOf` must take `"<key>.handoff"` where `<key>` is listed in the step's `needs[]`, never a private workspace path or mutable branch reference.
- **Typed `requires` allowlist:** Only `"<depKey>.verdict"` conditions where `<depKey>` is in `needs[]` are accepted, checked against a non-empty subset of `REVIEW_VERDICTS` (`go`, `go_with_nits`, `no_go`). `unstated` and unrecognised condition keys or values fail closed at validation time.

## Batch compilation and idempotency

`compilePlanBatch(plan, options)` compiles a valid declaration into **one** atomic `@vercel/board` `POST /tasks/batch` payload with:

- `batch.id`: deterministic key derived from `(board, idempotencyKey)` (qualified as `key:<principal>:<hex32>` when `access.principal` is supplied);
- `batch.request`: 64-hex SHA-256 `payloadDigest` over the canonical compiled batch and pinned step metadata;
- `batch.tasks[]`: per-entry `key`, sanitized assignment `text` (optionally embedding the `#98` `manolo.assignment@1` block), `manolo.blueprint` / `manolo.plan_key` labels, `needs: [{ key }]`, and optional `for` actor.

`verifyBatchReplay(compiled, recorded)` and `compilePlanBatch(..., { recordedBatches })` guarantee that:

- Replaying the same `idempotencyKey` with an **identical** `payloadDigest` after a lost acknowledgement replays cleanly to the same Board batch without creating duplicate tasks;
- Reusing the same `idempotencyKey` with a **changed** payload fails closed with `idempotency_payload_mismatch` (`409`) locally and `409 duplicate_id` on `@vercel/board`.

## Plan filing is root-only

`filePlan` files a plan from a Conversation, never from a Task. Both refusals happen inside the filing transaction, before
the idempotency read and before any write, so a refused filing stores no plan, step or Task row and spends no
`(scope, idempotencyKey)`:

- a supplied `parentExecution` is refused with `409 plan_parent_not_root` — `filePlan` verifies no execution fence, so it
  accepts no parent execution to trust;
- a `parentSessionId` that names a session bound to a Task row — running, stale or settled — is refused with the same code.
  That is the `create` parent fence and the fan-out cap this path would otherwise bypass; a Task's own Pi session is not a
  Conversation.

A Conversation's session is still recorded on every step as its `parent_session_id`, and an identical replay from that
same parent answers the same receipt. The lineage gate is asked **before** the payload comparison, so a replay from
another parent — a different Conversation, or none at all — is refused with `409 idempotency_parent_mismatch` even when
the declaration changed, and the refusal names only the key the caller already supplied: no plan id and no digest of a
plan that parent did not file. The plan must record exactly one parent session; a plan whose steps were removed matches
nobody, including the parent that filed it, rather than matching an empty set.

The plan header also records the `owner` and `agent` the filing named, and that identity gate is asked next — still
**before** the payload comparison and still disclosing only the key. A caller that names the same scope, key and
Conversation but another owner or agent is refused with `409 idempotency_identity_mismatch`: it receives no plan id, no
step task id and no digest of a plan that identity did not file, and a changed payload is no way to ask for one. The
comparison is exact against the stored values — no alias, default or fallback is resolved on replay, so a caller must
supply the same `owner` and `agent` the first filing recorded, including when the first filing took them from
`options.access.principal` or the declaration. A scope is a key, not proof of the identity inside it. Replaying from the
parent **and** identity that did file the plan keeps the answer a payload mismatch always gave
(`409 idempotency_payload_mismatch` with the plan id and both digests).

The declaration hash covers the version, board, channel, idempotency key and the steps — not `originTurnId` and not the
parent session, and identity is not the turn. A same-parent, same-identity replay therefore still answers when the origin
turn differs, and the plan keeps the origin turn recorded by the first filing, while a different parent is refused by the
lineage gate and a different owner or agent by the identity gate, rather than by the hash.
[`test/plan-runtime.test.mjs`](../test/plan-runtime.test.mjs) exercises the real store: refused filings leave 0 plan, step
and Task rows, the normal retry then files and replays from the Conversation, a changed payload from another parent or
another owner/agent carries no plan id, step task id or digest, a same-identity replay across turns still answers, and a
settled Task's session stays refused.

## Plan filing digest preparation

Two pure exports in [`src/plan-declaration.mjs`](../src/plan-declaration.mjs) prepare an exact private approval for plan
filing. Neither digest is an approval. The existing trusted `filePlan` entry point does not
take, mint, verify or spend one. `planDeclarationDigest(validated)` is the declaration hash `filePlan` has recorded since
the local plan runtime shipped, extracted from `src/task-store.mjs` byte for byte: not domain-separated, no version
wrapper, version/board/channel/idempotency key and the steps only. A receipt written before the extraction and one
computed now compare equal, so a legacy ledger's idempotent replay stays a replay.

`planFilingDigest({ declaration, options, scope, parentSessionId, originTurnId, owner, agent, offerId })` takes the
**raw** declaration and the worker's trusted filing options, re-runs `validatePlanDeclaration` itself, and returns
`{ ok: true, digest, declarationDigest }` or a refusal. It never accepts a prevalidated object or a caller's claim about
execution. It is domain-separated (`manolo.plan.filing`), versioned and carries the `plan.file` action, and binds:

- the legacy declaration digest above, so an approval cannot move to another declaration;
- the exact owner, agent, Conversation session, origin turn, trusted scope and immutable offer/question id the worker
  would file with. Each is required, and the owner/agent/session/turn must equal what the trusted options resolve - a
  disagreement is `invalid_filing_binding` or `filing_identity_mismatch`, not a second valid answer;
- the resolved execution for every step, through the same `preparePlanFiling` / `resolvePlanFilingExecution` pair
  `filePlan` now uses: the sealed Blueprint snapshot *and* its sealed revision, the catalog pin's `catalogRevision` and
  its resolved `revision` (two different algorithms, both bound), the `manolo.assignment@1` block with its digest, the
  model profile snapshot, and the expected review repository;
- the finish policy and the global context revision the resolution was given (`null` when absent).

`filePlan` still stores only the legacy declaration hash. It validates the declaration against the catalog before
checking for replay. On a new filing it uses the same `resolvePlanFilingExecution` helper as the proposed digest to
resolve the sealed snapshot, profile and repository. A replay skips this second resolution. The separate decision path below
recomputes the filing digest against current trusted inputs before creating work.

The checks reject a duplicate task key, an unknown declaration field, a nested
`plan` that contradicts the top-level envelope, a pin whose revisions disagree with its step, an assignment block whose
agent/actor/assignment no longer matches the step even after its digest is recomputed, and lossy values in the
resolved signing payload (such as an explicit `undefined`, a hole, `-0`, `NaN` or a non-plain object). The strict
encoder applies only to this payload; `canonical` and `digestOf` still produce the legacy receipt bytes.

One boundary remains: `filePlan` still accepts caller-supplied `blueprintSnapshots`, and the digest binds the *sealed
snapshot they produce*, not the catalog content they replace. An approval over those inputs therefore
approves the exact substituted execution - which is the intended binding, not a promise that the snapshot came from the
trusted catalog. `validated.order` is derived from the steps and their `needs`, and the steps array order is bound.

[`test/plan-filing-digest.test.mjs`](../test/plan-filing-digest.test.mjs) proves the extracted bytes against a fixed
pre-extraction digest and a real ledger receipt, fixes the proposed digest's canonical form, and files real ledgers to
show a substituted snapshot, a changed catalog repository, a changed finish policy and a changed global context revision
each move the proposed digest while the legacy declaration hash does not. It also reproduces inconsistent pins,
identities and assignment blocks, duplicate keys and lossy values as refusals, and runs a real Ed25519
`mintApproval`/`verifyApproval` roundtrip for `plan.file` that refuses a changed owner, agent, action, scope, origin
turn, session, offer, declaration, snapshot or finish policy. Signing and verifying write no ledger row, and the shipped
`filePlan` still succeeds with no approval at all.

## Private decisions

The Task store has no decision authority by default. A trusted host must configure `planAuthority` when opening
the store. It pairs an admission verifier and its relay `owner` and `agent` with the declaration's `planOwner` and
`planAgent`. The offer binds both pairs. The approved plan and its Tasks use the verified relay owner and worker
agent, just like other root Tasks. A Board actor is not a worker identity. The access principal must be the mapped plan agent and
any named policy grantor must be the mapped plan owner. Never derive the mapping, catalog, access or consent limits
from a model request. The existing access and consent checks are policy prerequisites, not evidence of a human decision.

- `offerPlan` records the declaration for one Conversation. Its filing digest is the immutable revision.
  Reusing the offer ID for different work fails. An offer creates no Task.
- `decidePlan` checks the stored declaration against current trusted options and verifies a signature for the
  configured identity and exact digest. `plan.file` approves; `plan.decline` cannot file work. A decline leaves a
  receipt only. Neither discussion nor an Inbox answer can substitute for the signature.
- Approval writes the decision receipt, plan, steps and Tasks in one immediate SQLite transaction. A failed
  receipt write rolls everything back. A valid retry returns the original result, a conflicting answer fails,
  and a pre-existing plan cannot be adopted as the result of a new approval.

See [decision lifecycle tests](../test/plan-decisions.test.mjs) and
[authority refusals](../test/plan-decision-authority.test.mjs). The [worker decision endpoint](#worker-offers-and-owner-review)
uses this transaction for both first decisions and retries.

### Private filing policy

[`createPrivatePlanPolicy`](../src/private-plan-policy.mjs) builds inputs for one browser owner, one worker
and one mapped assignment principal. The host supplies the stored turn key, not a client turn ID. For each
offer and decision, the adapter checks that key against the turn store, derives the private scope and checks
the Pi turn's placement. The Pi Conversation ID, not the scope hash, is the parent session. Rooms and turns
without work sessions cannot file. The stored key must match the Pi turn, so legacy aliases are refused.
An owner can answer after the turn finishes, but a newer turn cannot take its place.

The host must supply a current local grant, active Blueprint catalog and global context revision. A grant names
the exact identities, the `private/plan` board, posting and labelling permissions, a Task limit and an explicit
Blueprint list. Only ordinary Task Blueprints are eligible. The adapter fixes the channel, assignment principal
and finish requirement. The declaration cannot supply its own actor, snapshots or policy. A grant permits
offering work, not executing it: the separate signed decision is still required.

[Policy tests](../test/private-plan-policy.test.mjs) exercise this boundary with the real turn and Task stores.
Neither a Board mirror nor a Conversation message supplies a grant.

### Worker preview (read only)

The worker has no preview route by default. To enable it, set `MANOLO_PRIVATE_PLAN_GRANT` to a JSON object
like this and restart the worker. Use an existing browser owner from `MANOLO_OWNERS`, the worker's
`MANOLO_AGENT_ID`, and the corresponding assignment principal. The example is not a default grant.

```json
{
  "owner": "ada", "agent": "primary", "planAgent": "local:user:ada",
  "board": "private/plan", "canPost": true, "canLabel": true,
  "maxTasks": 3, "allowedBlueprints": ["implementation", "review"]
}
```

The grant is limited to 4 KiB. Use the exact fields above, a Task limit between 1 and 100 and a nonempty
list of distinct Blueprint IDs. [Invalid configuration](../test/private-plan-grant.test.mjs) stops startup.
Remove the variable and restart to disable proposals, preview, storage, review and decisions. This does not erase receipts or cancel filed work.

The internal worker endpoint `POST /v1/turns/:clientId/plan-preview` requires the worker bearer and the
configured browser owner assertion. Send JSON containing only `offerId` and `declaration` (256 KiB maximum).
The worker looks up the owner's stored turn and [checks its Pi submission and user entry](../test/plan-placement.test.mjs) in the original
Conversation. A placed or completed input can be previewed; a queued input cannot. Each request uses the
active catalog, filtered by available model profiles, and the active global context revision.

The [response](../test/worker-private-plan-preview.test.mjs) contains only `offerId` and the filing `digest`.
It reserves no ID, stores no offer, starts no Task and authorizes nothing. The relay does not expose this
endpoint. Never sign a digest supplied by a client or use a preview as a substitute for an immutable offer.

### Propose from a Conversation

With the [worker grant](#worker-preview-read-only) and [work sessions](work-sessions.md#enable-and-try-a-work-session)
enabled, the granted web Conversation can call `propose_plan`. For example:

```json
{"tasks":[
  {"key":"change","blueprint":"implementation","assignment":"Implement the scoped fix"},
  {"key":"check","blueprint":"review","assignment":"Review the fix","needs":["change"],"inputs":{"reviewOf":"change.handoff"}}
]}
```

The only argument is `tasks`. Each step takes a key, Blueprint and assignment, and optionally `needs`,
`inputs.reviewOf` and `requires` as in the [declaration](#declarative-plan-v1-contract). The worker supplies
the board, identity, scope and keys. One scoped turn has one immutable proposal slot: the same resolved
proposal replays; a change needs a new turn. A new turn does not cancel an earlier offer.

The tool [checks its live Pi tool slot and placed user entry](../test/plan-placement.test.mjs), then uses
the [same policy](#private-filing-policy) and local ledger as the owner API. It calls `offerPlan` **inside
the worker**. There is no model-facing signer or unsigned HTTP route. The owner API below still requires
a separate relay signature for every remote save. Neither path files Tasks.

On a completed turn, the worker looks up the scoped offer in the ledger. Chat builds the
[review link](workspace.md#review-a-private-plan) from this ID and the original turn, never from chat
text or tool output. The link survives a reload while the turn is in Chat history. A failed or unanswered
turn cannot be reviewed. Only the authenticated owner's explicit decision can file the proposal.
See the [real tool and restart tests](../test/relay-worker-plan-offers.test.mjs) and
[Chat-to-Tasks browser test](../test/plan-offer-browser.test.mjs).

### Worker offers and owner review

The same grant, worker bearer, browser owner and original turn checks apply to these internal routes.
Use an offer ID of 1–128 ASCII letters, digits, underscores or hyphens.

- `POST /v1/turns/:clientId/plan-offers` takes the same JSON as preview, plus an Ed25519
  `x-manolo-approval` for **`plan.offer`**. The worker recomputes the digest before checking the
  signature, even on retry. Saving the same offer returns the same `{offerId, digest}`. A different
  proposal cannot replace it. The signature permits storing that offer only, never filing work.
- `GET /v1/turns/:clientId/plan-offers/:offerId` returns the stored offer's digest and a review of its
  normalized steps, assignments, dependencies, input bindings, conditions, Blueprint revisions, tools
  and models. It omits raw instructions, repository paths, approval tokens and internal policy.
  Another turn cannot retrieve the offer. If current permissions or execution pins no longer match,
  the worker refuses review rather than silently showing different work under the original digest.
- `POST /v1/turns/:clientId/plan-offers/:offerId/decision` takes the decision body below and requires
  a separate `x-manolo-approval` for the matching action, owner, agent and digest. The worker checks
  the original turn and current grant, then the ledger revalidates the stored declaration and pins
  before accepting a decision or replaying a receipt. A different turn or Conversation gets 404.

[Ledger tests](../test/signed-plan-offers.test.mjs) cover action separation and scoped review.
[Worker tests](../test/worker-private-plan-preview.test.mjs) use a fixture signer. Neither preview,
storage nor review creates a Task.

### Owner API for private offers

The relay serves these routes to authenticated browser owners on agents with work sessions enabled.
The worker must also have the [private grant](#worker-preview-read-only). The relay chooses the worker
and owner from the authenticated session, not from headers or fields supplied with the proposal.

1. `POST /api/turns/:clientId/plan-offers` with `Content-Type: application/json` and `X-Manolo-Request: 1`.
   Send exactly `{offerId, declaration}` (256 KiB maximum). Use the same ID and body after a lost response.
   The relay asks the worker to preview that proposal, signs **only** `plan.offer` over the resulting digest,
   and sends the identical proposal to the worker. The worker must return the same ID and digest. The owner
   gets `{offerId, digest}`, not the signature. Changing the work requires a new offer ID.
2. `GET /api/turns/:clientId/plan-offers/:offerId` to review the saved proposal on its original turn.
   The relay checks the worker response against the review schema before returning it. No query parameters
   are accepted. If the worker refuses review because the pins changed, prepare a new proposal instead.
3. To answer, `POST /api/turns/:clientId/plan-offers/:offerId/decision` with the same headers as step 1.
   Send exactly `{"digest":"<digest from step 2>","decision":"approve"}` or use `"decline"` (1 KiB maximum).
   The relay reads the current review from the same worker. It signs that worker's digest only if it
   matches the reviewed revision and the response does not contradict a recorded decision. Approval
   signs `plan.file`; decline signs `plan.decline`. Chat text and a saved proposal never count as consent.

Success returns `{offerId, digest, decision, planId}`. Approval files local Tasks once; decline returns
`planId: null` and creates no work. After a lost acknowledgement retry the identical request, even after
a restart. A retry still requires the original turn, an active grant and unchanged execution pins.
The first accepted decision wins. A conflicting answer or changed revision returns 409.
Do not automatically retry with a different digest. No route returns a standalone signature.

For a saved offer, open the [workspace review](workspace.md#review-a-private-plan) with the original
`clientId` and `offerId`. The link selects a read only. The dialog submits the digest from the displayed
review, never from the address, and checks that the receipt matches. An uncertain outcome or conflict
requires another read before the owner can answer again. See the [browser proof](../test/plan-offer-browser.test.mjs).

[Relay boundary tests](../test/relay-plan-offers.test.mjs) cover the signature and response checks.
[End-to-end tests](../test/relay-worker-plan-offers.test.mjs) drive both services through races, restart,
grant removal and changed Blueprint pins.

## Deterministic runtime gates (zero model turns)

Three pure evaluators advance plan edges and enforce immutable bindings without invoking a supervisory or orchestrator model:

1. **`evaluateDependencies(plan, taskStates)`** — Enforces success-only same-Board edges. Only `done` / `completed` releases a prerequisite; `failed`, `cancelled`, pending, or cross-Board states block downstream progression with explicit reasons (`prerequisite_failed`, `prerequisite_cancelled`, `prerequisite_pending`, `cross_board_dependency`).
2. **`materializeReviewBinding({ sourceKey, handoff, expectedRepository, existingReviews, observedBranchTip })`** — Verifies an immutable `{ repository, base, commit }` handoff. Fails closed on missing handoff (`handoff_missing`), private workspace path fields (`unsafe_handoff_field`), mutable branch tips (`invalid_handoff_commit`, `branch_tip_moved`), wrong repository (`repository_mismatch`), or duplicate `(sourceKey, commit)` replay (`duplicate_review_replay`). Allows a fresh review when corrected work produces a new commit, or when earlier attempts only `failed` / `cancelled`.
3. **`evaluateOutcomeConditions(step, upstreamOutcomes)`** — Evaluates closed `<depKey>.verdict` gates for downstream integration steps. Fails closed on `no_go`, `unstated`, missing, or unknown verdicts, emitting **one** deterministic scoped exception descriptor (`kind: 'scoped_outcome_exception'`, `releaseIntegration: false`, `grantsMergeAuthority: false`, `grantsDeployAuthority: false`). Even when all conditions pass and `released: true`, `authority` remains `{ merge: false, deploy: false }`.

## Isolated `#97` 5-implementation benchmark

[`pilots/board/plan-pilot.mjs`](../pilots/board/plan-pilot.mjs) runs against real `@vercel/board` `0.75.0` over loopback HTTP, real `openTaskStore` (`maxRunningTasks: 2`), and real `@earendil-works/pi-durable` (`Harness` + `fauxProvider`) to prove:

- Invalid or unauthorized plans create **0** Board tasks;
- Lost batch acknowledgement replays identically without duplicates, while mutated payloads under the same key are refused;
- A single 11-task `#97` plan (`impl-1..5`, `review-1..5`, `integration`) runs with `#99` bounded concurrency (`maxObservedRunning === 2` against `maxRunningTasks: 2`, leaving 3 queued roots with `waiting.reason === 'capacity'`) and **0 supervisory model calls** (`supervisoryModelCalls === 0`);
- An authorized 6-entry plan with one failed prerequisite files atomically on the real Board, but only the 4 released roots become local rows: the blocked dependent never materializes an execution. Four independent connections racing 12 claims each admit exactly **2**; a cold reopen on the same SQLite file keeps the same 2 reservations and admits **0**; while full the gate issues **0** Board claims; one confirmed release then admits exactly one more (Board claim and local claim, back to 2 of 2), for **3** ledger execution identities rather than one per entry. No Pi submission is placed for these claims, so the run proves admission, not dispatch;
- `no_go` and `unstated` review verdicts block `integration` with **1** deterministic scoped exception despite `@vercel/board` marking `integration` `ready`, while corrected work at new commits triggers fresh reviews and then releases `integration` (still with zero merge/deploy authority);
- Missing handoff, moved branch tip, wrong repository, replayed review dedupe, and failed prerequisites on the real Board all fail closed cleanly.

### Isolated `#97` before-vs-after benchmark on `#101` path (`npm --prefix pilots/board run benchmark97`)

The [benchmark method and results](../pilots/board/README.md#coordination-benchmark) compare two scripted workloads on real ledgers. The parent uses one of two slots while waiting; the plan uses both for workers. Both serve a Conversation turn while full. The 28 versus 0 coordination calls count scripted provider invocations, not production cost.

A negative review leaves the original integration blocked. A separate three-step remediation plan runs a correction, review and integration. Settlement releases the next eligible step; an explicit `reconcilePlanSteps` immediately afterwards releases nothing further.

This remains an **isolated pilot proof only**: shared Board dispatch remains disabled in production, and candidate legacy paths listed in [Board migration: candidates for deletion](board-migration.md#candidates-for-deletion-and-their-gates) are not deleted by this slice.

## Read-only evidence snapshot (#95/#104 pilot slice)

`npm --prefix pilots/board run plans -- --evidence "$(mktemp -d)/manolo-97-plan.md"` writes one Markdown snapshot of
the observations that run actually made. It is opt-in, it is the only file the pilot produces, it must name a path that
does not exist yet, and nothing in the worker, relay, scheduler, Board projection, web workspace or Helm chart reads it.

The page is rendered by [`pilots/board/plan-evidence.mjs`](../pilots/board/plan-evidence.mjs) from the real compiled plan
and the real evaluator returns, not from the request that produced them:

- every one of the 11 steps with its Blueprint, its `needs[]` edges, its required `<key>.verdict` conditions, and the
  Board state observed for it at the end of the run;
- three real `evaluateDependencies` results: before the run (5 ready, 6 waiting on `prerequisite_pending`), after the five
  implementations (5 reviews ready, `integration` waiting), and the negative failed-prerequisite case;
- seven accepted bindings with their exact repository, base commit, commit and recorded verdict: the five first-round
  reviews (`review-1`..`review-5`, including the `no_go` and `unstated` the gate blocked on) and both re-reviews of
  corrected commits (`review-3-r2`, `review-5-r2`), each named by its own review key so a correction is never read as a
  rerun of the old commit; and the five refusals (`handoff_missing`, `invalid_handoff_base`, `branch_tip_moved`,
  `repository_mismatch`, `duplicate_review_replay`);
- both real `evaluateOutcomeConditions` results for `integration`: the blocked gate with its blocking keys (`review-3`,
  `review-5`), scoped exception id and per-condition observed verdicts (`no_go`, `unstated`), and the released gate after
  remediation - each reporting its own `authority: { merge: false, deploy: false }`.

Where the run made no observation, the page says `not observed in this run` rather than filling it in.

Three properties are enforced by the helper, not by convention:

- **Redacted by construction.** The helper writes its own prose and validates every interpolated value against a closed
  shape: plan keys, Blueprint names, verdict names, evaluator reason codes, 40-hex commits, `owner/name` repositories,
  and the evaluator's own `plan-exc:` id. Assignment text, Blueprint instructions, tool names, labels, workspace paths
  and transcripts are never accepted as inputs, so there is no free text to redact. An observation that does not fit its
  shape is a refusal that writes nothing, and the refusal names a code, never the offending value.
- **Bounded and Inbox-report-shaped.** The Markdown is capped at 16 KiB of UTF-8, the same `MAX_INBOX_BODY_BYTES` limit
  [`src/inbox-body.mjs`](../src/inbox-body.mjs) enforces for a `post_inbox` body, and it contains no images, links or raw
  HTML. [`test/board-plan-evidence.test.mjs`](../test/board-plan-evidence.test.mjs) asserts that the real
  `normaliseInboxBody` gate accepts the rendered snapshot unchanged, so an owner can post it as an Inbox `report` body;
  nothing in this slice posts it.
- **Read-only, and not authority.** The file is created exclusively (`wx`) with mode `0444`, set through the open
  handle: a path that already exists - a regular file, a directory or a symlink - is refused with `evidence_path_exists`
  and nothing is unlinked or overwritten, so every run takes a fresh path. The page opens with
  `# Pilot snapshot: #97 declarative plan` and closes with its non-claims, and it dispatches no Task, admits no
  execution, approves no review, answers no Inbox item, and grants no merge or deploy authority. No generated snapshot
  is committed.

## Verify

```sh
node --test test/board-plan-evidence.test.mjs
# the browser proof, against a built export and a snapshot this pilot generated
npm --prefix web run build
CHROMIUM_BIN=/usr/bin/chromium MANOLO_NEXT_WORKSPACE_DIR="$PWD/web/out" \
  MANOLO_PLAN_EVIDENCE_FILE=/path/to/manolo-97-plan.md \
  node --test test/plan-evidence-browser.test.mjs
```

The first command is part of `npm test`. The browser proof is opt-in twice over: it skips without the built export and
without the generated file, and it reads that file's exact bytes rather than regenerating it. The snapshot reaches the
page through the shipped Inbox Markdown profile, so the proof also covers bracketed inline code such as
``[`go`, `go_with_nits`]`` drawing as text rather than failing the parse.

## Not yet shipped

- Shared Board dispatch (`@vercel/board` multi-worker routing), Helm chart configuration for shared Boards, and a conversational `file_plan` agent tool remain unshipped.
- The evidence snapshot is produced on request only: nothing schedules it, posts it as an Inbox item, or commits it.
- Creating a private offer still requires the owner API. No model tool creates or answers an offer.
