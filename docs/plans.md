# Declarative plans, Board batch compiler, and outcome gates (#95)

This page documents the shipped pure validator/compiler contract in [`src/plan-declaration.mjs`](../src/plan-declaration.mjs) and the isolated `#97` 5-implementation benchmark in [`pilots/board/plan-pilot.mjs`](../pilots/board/plan-pilot.mjs).

> **Scope and non-claims:** Production worker runtime plan dispatch, `src/worker.mjs` / `src/relay.mjs` integration, shared Board dispatch, and the `#104` workspace plan view are **not** shipped in this slice and remain deferred. Nothing in `src/plan-declaration.mjs` touches SQLite, the network, or worker admission, and nothing grants merge or deploy authority.

## What ships in this slice

| Piece | Where | Verified by |
| --- | --- | --- |
| Pure plan validator, `#98` pin resolver, deterministic Board batch compiler, and outcome gates | [`src/plan-declaration.mjs`](../src/plan-declaration.mjs) | [`test/plan-declaration.test.mjs`](../test/plan-declaration.test.mjs) |
| Named plan limits (`MAX_PLAN_TASKS`, `MAX_PLAN_NEEDS`, `MAX_PLAN_ASSIGNMENT`, `MAX_PLAN_IDEMPOTENCY_KEY`) | [`scripts/limit-inventory.data.mjs`](../scripts/limit-inventory.data.mjs) | [`test/limit-inventory.test.mjs`](../test/limit-inventory.test.mjs) |
| Isolated Board pilot & `#97` 5-implementation benchmark (`npm --prefix pilots/board run plans`) | [`pilots/board/plan-pilot.mjs`](../pilots/board/plan-pilot.mjs) | Loopback `@vercel/board` `0.75.0`, `openTaskStore` (`maxRunningTasks: 2`), Pi Durable `fauxProvider` |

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
- `no_go` and `unstated` review verdicts block `integration` with **1** deterministic scoped exception despite `@vercel/board` marking `integration` `ready`, while corrected work at new commits triggers fresh reviews and then releases `integration` (still with zero merge/deploy authority);
- Missing handoff, moved branch tip, wrong repository, replayed review dedupe, and failed prerequisites on the real Board all fail closed cleanly.

## Not yet shipped

- Worker runtime integration (`src/worker.mjs`, `src/task-loop.mjs`, `src/relay.mjs`, Helm chart configuration) and shared Board dispatch remain disabled and untouched.
- Workspace `#104` plan graph / dependency inspection UI is deferred to its own slice.
