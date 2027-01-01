# On-demand scoped report · synthetic only

The [fixture](../test/scoped-request/fixture.mjs) models one explicit private owner request against the [Auditor investigation contract](../assistant/kurowire/auditor.md#session-investigations-0160-offline-trial). It never starts or replays an investigation. It substitutes one invented, completed metadata receipt and final page for the entire worker interaction. The [test](../test/scoped-request/request.test.mjs) checks those shapes against `AuditReceipt` and `InvestigationPage` from the pinned [declarations](../assistant/kurowire/managed/auditor.ts) in a temporary namespace, without loading the Auditor server. No transcript, excerpt, private channel, production grant, polling or messaging.

Run `mise exec -- node --import @earendil-works/pi-roam/v1/testing/register --test test/scoped-request/request.test.mjs`.

## Synthetic integration

```js
import { createFixture } from './test/scoped-request/fixture.mjs';
const f = createFixture();
const ticket = f.request(f.owner, f.scope); // explicit one-time approval
const report = f.use(f.owner, ticket);
const verified = f.verify(f.owner, structuredClone(report)); // at the receiving boundary
const item = verified && f.evidence(f.owner, verified.evidence[0]);
const history = f.history(f.owner);
f.revoke(f.owner);
```

The fixture object, owner identity and fault controls belong only to the test harness. Pass only the report to another synthetic topic. Before trusting any forwarded fields, ask the **issuing** fixture to `verify(owner, copy)`. Use only the returned deeply frozen canonical report; reject `null`. Verification is an access-history-counted read. It checks every field, including the opaque `reportId` even when there are no evidence links. Scope and report copies must be plain data, with no getters, hidden fields or proxies. A UUID is a lookup key, never permission. Resolve it through the originating fixture with a fresh owner check. Invalid or unavailable reads return `null`.

- Report: `reportId` (opaque UUID), `status` (`observed` or `incomplete`), `scanned`, `failures`, `gaps`, `evidence` (opaque UUID array), `nextAction`. Gaps always mean `review-coverage`; otherwise observed failures mean `review-evidence`, and no observed failure means `no-action` within this sample only. Neither exhaustion nor a count proves the absence of an incident. Evidence reveals only `kind` and `at`. Try `createFixture({ gaps: true, failure: false })`.
- `agent` is the named Auditor session; `operator` is the distinct investigated session. Both grids, conversation, private exclusive audience, editable access, owner role and sign-in are fixed. Only whole-range failure metadata is allowed. Standing approval is **off**. `approveStanding(owner, scope)` permits the explicit `request(owner, scope, 'standing')` variant for that same binding only; it creates no ticket itself. Each use consumes one exact ticket, even on an uncertain release. No automatic retries. Expiry at the fixed 15-minute boundary or owner revocation blocks the whole fixture, including pending requests, links and history. Any live binding change permanently retires this fixture generation, even if the old values are restored between reads. Start a fresh fixture with new owner approval; old tickets, links, history and standing approval never transfer. Nothing recalls prior output.
- Each read appends a content-free authorization before final validation. History returns prior rows only (action, synthetic time, optional request UUID), not proof of delivery. A final refusal can leave a row. At 16 rows or on write failure, refuse further releases, including history, without eviction. Revocation still works. This small in-memory log is separate from Kurowire's published consent stores. A mismatch against the harness's private expected receipt/page fails closed, not a reconstruction from an ID.

This is not durable authorization, native audience verification, clock or restart handling, a provider integration, or a proposed change to the published receipt format. The fixed sample clock and deliberate fault barriers test decision boundaries, not distributed transactions. No production endpoint imports this module.

## Native handoff and durable report rehearsal

Run `mise exec -- node test/fresh-topic/joint.mjs joint` after installing the pinned dependencies. The [joint driver](../test/fresh-topic/joint.mjs) starts an isolated child with a temporary home. It uses [fresh native workers](fresh-topic.md), a scripted provider and invented completions only. It never submits an investigation. The owner adapter consumes a one-time request and pins the returned report ID independently of the worker **before** dispatch. The task is to return that report, not to obtain evidence.

Each worker receives a fresh conversation, exact task and report, no tools or location, and no owner identity, ticket, private index reference or other topic’s report. The main conversation still sees worker answers. A private per-task in-memory index stages native results. Before committing a report to the separate SQLite projection, the host requires issuer verification and the expected report ID. A wrong but authentic empty-evidence answer must leave that reservation pending without blocking the rightful recipient. Only the issuer’s canonical object is returned on reuse. Every evidence read re-verifies the report, checks membership and asks the original issuer for the item. Unknown actors and cross-topic links cannot substitute for authorization.

The trial reopens the projection with one worker pending, finishes the other first, then restarts the session worker after late delivery. A late report after revocation stays uncommitted. Losing and restoring the owner role cannot restore access to earlier reports or evidence. No prompt is resubmitted. Report IDs and evidence links are not credentials; revocation cannot recall copies already seen.

This is not process-crash recovery: expected bindings, native staging and issuer authority remain in memory. A database alone cannot reopen access. A pending row is not permission to retry. The fixture does not test crashes during generation, concurrent writers, real authentication, transcript confidentiality from the supervisor, or tamper resistance of the host. A tool-free conversation is not a separate principal.
