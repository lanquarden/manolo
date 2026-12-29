# Synthetic 1Password operation trial

**No real 1Password integration, enrollment, token, vault, network request or deployment.** The managed 0.6.0 artifact refuses both broker contracts and has no broker tools, controls, launcher or site configuration. The standalone pair is unchanged. For the disposable trial only, [the harness](check.mjs) verifies each packaged file and changes only `broker-site.ts` in its temporary copy. Never install that copy.

From a short, private checkout with the [trial prerequisites](../../docs/roam-results.md):

```sh
mise exec -- npm ci --include=dev --ignore-scripts
mise exec -- node scripts/orchestration.mjs broker brokerToday managedGrid
```

These groups also run in CI. `broker` tests the snapshot and process protocol. `brokerToday` runs scripted models, a test sign-in, stock Pi Roam 1.11.0 and Chromium. `managedGrid` checks the **unaltered** managed build rejects both contracts and hides the UI. No signing, promotion or chart change is required.

## Decision and execution

1. The test supervisor provisions one disposable owner / private project / grid / session / root main and generation. It starts a fixed child with an empty environment and two private inherited socketpairs, no listener. The broker pins the binding in SQLite, validates an independent explicitly enabled policy and matches the synthetic account version to its inventory. The server verifies the returned binding. No caller-supplied identity, URL or bearer capability is accepted. `request_status({})` asks only for `check-status` at the simulated `https://status.invalid/v1/health`. One outstanding request, at most 30 seconds from issue, wall and monotonic clocks. Clock regression observed between calls stops the broker.
2. In **Today → Synthetic status trial → Review status request**, the signed-in bound owner sees the complete immutable action, account reference, scope, request ID and absolute expiry (Unix milliseconds). **Approve status once** allows only that action. **Deny or revoke status** invalidates a pending or approved request. After a reload, even with a moved or frozen session, **Find status to revoke** retrieves the exact snapshot for cancellation without advancing review. It does not recall a committed dispatch. No question, delegation, notice, DM or message approves anything.
3. `execute_status({id})` returns a status only. The V1 server checks the worker principal and caller, live owner, exact project and grid, membership, access, main pin, freeze, archival, DM seal and notice status before submission. Review for approval and approval also require eligibility. Every owner operation requires `admitOwner`, the exact person and an active signed-in caller; a second owner cannot substitute. Freeze or loss of eligibility blocks use, not permanent revocation. Eligibility can return before expiry. Stop the trusted broker to discard all outstanding decisions if the owner loses access.
4. The broker commits the unique spent ID digest and redacted consumption audit together (`BEGIN IMMEDIATE`, synchronous FULL) **before** dispatching to the snapshot. No automatic retry. A crash loses outstanding approvals; consumed without success means uncertain, not permission to retry. The audit records sequence, time, actor class, event and unrelated trace, not arguments, ticket IDs, responses or adapter errors. It covers broker events, not calls refused earlier by Roam. The binding table contains synthetic identifiers. No tamper resistance or exactly-once external effects are claimed.

## Limits and provenance

[Worker](worker.mjs), [disabled example](policy.json) and [nine tests](broker.test.mjs) are the synthetic fixture from Home Ops #1012, `859757e867dfa09a3fd6186f395cec4359cf3c81`, `kubernetes/apps/manolo-broker/app/` (Beast `1d7481e`, worker blob `052ca1f6ee2f4e29271cb6a96161f7b3ef8222fc`). The worker's fixture task label is the pinned generation, **not** an authenticated Kurowire task. In the integration its fake multi-home inventory exists only inside the [broker child](service.mjs); the supervisor uses one binding. No secret is read. The worker's inner review is a fixed-action consistency check; the outer broker still requires separate owner review and decision.

The authenticated worker is a **session**, not proof of a model, conversation, tool, task or initiating sender. Anyone directing it can request and use an approved operation. Today is the sole provided decision UI, not cryptographic proof of a click. A client with the owner's sign-in can invoke its RPC. The trusted Roam server holds **both** channels. The shim is process-local, not protection against trusted plugins, same-UID shells, readable process memory, writable checkout or storage. The disposable ledger is not an OS security boundary. Eligibility checks and IPC admission are not a distributed transaction.

Do not connect this to real resources. That requires an independently protected approval authority and broker runtime, immutable verified code and provisioning, protected single-home credentials and ledger, process/user/filesystem/network isolation from agents and home plugins, authenticated peers and narrowly verified egress, revocation and incident review. This trial establishes none of those deployment properties.
