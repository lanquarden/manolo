# Roam cost gateway interface (C1)

`roam/cost/` is the trusted, loopback-only inference gateway and cost ledger for the Roam trial.
It implements operator policy tiers, durable SQLite reservations and metering, and an in-process
**synthetic metered provider**. It never reads real provider keys and never proxies an arbitrary
upstream URL.

## Start it

```js
import { startGateway } from './roam/cost/gateway.mjs';

const gateway = await startGateway({
  dbFile: '/tmp/roam-cost.sqlite', // durable; `:memory:` only for throwaway tests
  policy: { /* operator policy, below */ },
  adminToken: 'trusted-local-admin-secret', // enables /admin/v1/*; never give to a worker/model
  synthetic: { chunkDelayMs: 0, cacheReadTokens: 0, cacheWriteTokens: 0, omitUsageModels: [] },
  // Optional initial trusted bindings (same as admin API):
  // tasks: [{ task, person, project, ceilingUsd, parentTask? }],
  // credentials: [{ token, person, project, task, allowedTiers? }],
});

gateway.url;    // http://127.0.0.1:<port>/v1  -> OpenAI-compatible baseUrl
gateway.origin; // http://127.0.0.1:<port>
gateway.report(); // synchronous cost report object (safe to await); no content
await gateway.close();
```

`startGateway` binds loopback only. `url` is the OpenAI base URL for stock Roam/Pi; `origin` is
for admin calls in the same process. `report` is a function returning the durable report.

## Operator policy

```js
{
  allowedProviders: ['synthetic'],
  reservationTtlMs: 60000,             // optional; stale in-flight rows settle conservatively
  defaultRunCeilingUsd: 0.25,          // optional default for task creation without ceilingUsd
  maxRunCeilingUsd: 5,                 // optional upper bound on a run ceiling
  tiers: {
    simple: {
      provider: 'synthetic',
      model: 'synthetic-simple-v1',
      maxInputTokens: 8192,
      maxOutputTokens: 256,
      inputPerMillion: 10,             // USD per million tokens; all rates are operator-set
      outputPerMillion: 20,
      cacheReadPerMillion: 2,          // optional; defaults to inputPerMillion
      cacheWritePerMillion: 12,        // optional; defaults to inputPerMillion
      available: true                  // optional; false => 503 model_unavailable
    },
    normal: { ... },
    hard: { ... },
    'on-demand': { ... }               // omitted/disabled => unavailable; never auto-selected
  }
}
```

Only `provider: "synthetic"` is accepted today. Tier entries map to a model, limits and prices
only; unknown tier fields (including reasoning/tool/permission settings) are rejected so tier
choice cannot change tools, reasoning or authority. A tier without input/output prices is
allowed in policy but is refused at request time as `unpriced_model` (and recorded unpriced).

Exposed model aliases are fixed: `manolo-simple`, `manolo-normal`, `manolo-hard`,
`manolo-on-demand`. Unknown aliases are refused; there is no automatic retry, fallback or
upgrade, and no request substitution on failure.

## Trusted attribution (server-side only)

Attribution comes from the gateway credential in `Authorization: Bearer <token>`. The gateway
ignores client claims such as `x-manolo-person`, `x-manolo-*` headers, body `user`, `metadata`,
or a URL/person ID. Provision credentials from trusted server-side code (the Manolo home plugin
or an operator), never from a model turn.

All `/admin/v1/*` calls require header `x-admin-token: <adminToken>` (not the provider Bearer):

- `POST /admin/v1/tasks` `{ task, person, project, ceilingUsd, parentTask? }`
  Creates/ensures a task or run root. A child task inherits its parent's root and ceiling;
  changing an existing task's owner/root/ceiling returns `409 task_conflict`.
- `POST /admin/v1/credentials` `{ person, project, task, allowedTiers?, token? }`
  Task must exist and match person/project. If `token` is omitted one is generated and returned
  **once**. `allowedTiers` defaults to `["simple","normal","hard"]`; include `"on-demand"` only
  when the trusted UI/server should offer it. Returns `{ credentialId, token?, person, project,
  task, rootTask, allowedTiers }`.
- `POST /admin/v1/credentials/:id/revoke` disables a credential immediately.
- `POST /admin/v1/on-demand-grants` `{ person, project, task, evidence, ttlMs? }`
  Records an explicit human request for one on-demand step; `evidence` is an opaque UI/decision
  reference. Returns `{ grantId, expiresAt }`. A grant is single-use and bound to the exact
  person/project/task/root. Only trusted code that observed the human request may call this.
- `GET /admin/v1/report` returns the report JSON.

## OpenAI-compatible endpoints (stock Roam/Pi)

- `GET /v1/models` (Bearer) lists available aliases allowed for the credential.
- `POST /v1/chat/completions` (Bearer) accepts standard chat completions JSON. Supports
  `stream: true` SSE chunks (including a final usage chunk) and non-streaming responses.
  `max_tokens` / `max_completion_tokens` are bounded by the tier's `maxOutputTokens`.
  Tools, tool choice, reasoning effort and other request fields are passed to the synthetic
  provider unchanged; tier selection touches only the model and billing. The endpoint was
  checked against stock `@earendil-works/pi-ai@1.11.0` `openai-completions` streaming (SSE
  text deltas, final usage chunk and reasoning pass-through).

Stock Roam `models.json` entry (one per personal home; keep the gateway credential only here,
never the admin token). Set each model's `maxTokens` to the tier's `maxOutputTokens` and give a
large `contextWindow`: Pi clamps `maxTokens` to 1 when its context safety margin leaves no room:

```jsonc
{
  "providers": {
    "manolo-cost": {
      "baseUrl": "http://127.0.0.1:PORT/v1",
      "api": "openai-completions",
      "apiKey": "<gateway credential token>",
      "models": [
        { "id": "manolo-simple", "name": "Manolo Simple", "contextWindow": 128000, "maxTokens": 256 },
        { "id": "manolo-normal", "name": "Manolo Normal", "contextWindow": 128000, "maxTokens": 256 },
        { "id": "manolo-hard", "name": "Manolo Hard", "contextWindow": 128000, "maxTokens": 256 },
        { "id": "manolo-on-demand", "name": "Manolo On demand", "contextWindow": 128000, "maxTokens": 256 }
      ]
    }
  }
}
```

## Accounting semantics

- Before inference the gateway checks policy, credential/tier, availability, pricing, context
  and token bounds, on-demand grant (if any), and the root task's remaining ceiling in a single
  SQLite `BEGIN IMMEDIATE` transaction. It reserves the worst-case cost (full input at the
  highest applicable input/cache rate + `maxOutputTokens` at the output rate). Concurrent
  gateways sharing the same DB file cannot reserve the same remaining budget.
- A run ceiling covers its root task and all child tasks (spend and active reservations roll
  up). Requests that cannot reserve are refused with no provider call: `402 budget_exhausted`,
  `402 unpriced_model`, `503 model_unavailable`, `403 tier_not_allowed`,
  `403 on_demand_requires_human_request`, `400 context_exceeded` / `max_tokens_exceeded`.
- Known usage is settled at actual token counts. Sum uncached input, cache reads and cache writes
  at their respective rates before rounding up once to whole micro-USD. Round output up separately,
  as in the reservation. The highest-rate bound for actual usage also caps floating-point drift. Missing
  usage (`usageStatus: "missing"`), invalid usage (`usageStatus: "invalid"`),
  aborted/interrupted responses (`usageStatus: "missing"`) and stale reservations are charged
  the full reserved amount and marked `unpriced`; unknown usage is never free. After settlement
  any unused reservation is released.
- The report includes request IDs, routing reasons, tier/provider/model selection, token and
  cache usage, statuses, refusals, unpriced calls, and spend totals by person, Project, and
  task (including child work via `includingChildren`). Prompt/response content is never stored
  in the DB or included in the report. Shape:

  ```js
  {
    generatedAt, policy,
    totals: {
      requests, active, completed, interrupted, failed, refused, released,
      unpricedCalls, usageMissing, spentUsd, reservedUsd, committedUsd,
      inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens,
    },
    byPerson: { [person]: totalsShape },
    byProject: { [project]: totalsShape },
    byTask: {
      [task]: {
        task, parentTask, rootTask, person, project,
        direct: totalsShape, includingChildren: totalsShape,
        // root tasks also: ceilingUsd, committedUsd, remainingUsd
      },
    },
    calls: [{
      requestId, credentialId, person, project, task, rootTask, tier,
      requestedModel, provider, providerModel, routingReason, status,
      inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens,
      usageStatus, unpriced, reservedUsd, costUsd, errorCode,
      createdAt, settledAt, latencyMs, stream, grantId,
    }],
  }
  ```

## Run the focused tests

```bash
roam/node_modules/node-linux-x64/bin/node --test roam/cost/gateway.test.mjs
```
