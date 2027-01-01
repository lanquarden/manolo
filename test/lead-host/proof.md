# Disposable Lead host proof

[Launcher](run.mjs) · [patch](patch.mjs) · [host gate](gate.mjs) · [synthetic cases](cases.txt) · [projection evidence](../lead-window/recovery.md) · [independent witness](../lead-window/independent-host.md)

From the checkout with installed pinned dependencies:

```sh
mise exec -- node --test test/lead-host/host.test.mjs test/lead-window/{projection,recovery}.test.mjs
mise exec -- node test/lead-host/run.mjs proof
mise exec -- node test/lead-window/independent-host.mjs candidate
```

This is not a stock extension or a rollout path. The launcher copies the installed packages into a private disposable directory. `patch(tmp)` requires that copy and checks exact SHA-256 values and unique replacement sites for the built Roam 1.12.0 worker (including Durable), pi-ai Models chunk, held provider and cache warming plugin. No change to the original installation, lockfile, release artifact or server settings. The launcher reuses the synthetic grid and receiver in the existing Lead trial; it injects a smaller estimate only for the oversized delivered-return case. It does not compact or edit native history. Bare launcher discovery is inert.

## Integration

After `patch(tmp)`, copy [authority.mjs](authority.mjs) into `tmp`. Inside the isolated driver before starting any session worker, call `initialize({identity,stock,temp,ownerId})` once. The trusted synthetic roster supplies the target binding without mode, explicit non-target session IDs, event directory and owner ID. A separate disposable enrollment store supplies `prepare(session,'1')` and one-use `dispatch(permit,route,start)`. Only the server fixture initializes, enrolls or withdraws. The worker host bootstrap opens the same local authority for preparation and dispatch. This is **not** an RPC service, production identity source or security boundary against arbitrary plugin code. The live record is synthetic; the guard separately checks the actual held grid, operator and workspace. An absent enrollment implementation is a hard setup failure, not permission to fall back. Stock classification does not depend on opening a target database.

The host takes the session from worker startup. Only numeric Durable conversation `1` maps to enrollment `'1'`. Target or unknown workers suppress threshold and overflow compaction and decline compaction selection and resumed summarization. Generation requires a fresh decision for each request attempt before hooks and an exact projection seal afterwards. A hook fault invalidates the attempt even when Durable reports and continues. The Models and held-provider checks require a registered held route, the same signal, model, provider, transcript and guarded request code. Warm scheduling and refresh are disabled for non-stock sessions. The probe also tries an unsolicited one-token completion with a fresh signal, not a timed real cache refresh. Non-simple, deferred and typed routes are refused for non-stock workers. Only the pinned loopback OpenAI completions path can proceed. Transport disables internal retries, rejects payload changes and redirects, consumes the attempt, rechecks live state and recovery under the enrollment dispatch callback and starts fetch synchronously. A Durable retry needs another permit. The trial observes serialized requests at the loopback receiver, not just hook returns.

## Recovery and limits

[Evidence](evidence.mjs) collects completed starts from post-commit native run-end notes; missed notes cannot grant retirement. No automatic supersession or assignment settlement source exists. Those lists stay empty. A refused entry needs a fresh raw person submission, exact `sessions:<owner>:` namespace and request ID, a separate one-shot direct synthetic task record from the authenticated submitter, matching session, conversation and generation, no previous run/turn or retry, and a local overflow veto *before* dispatch plus its committed task/first denial. A provider returning the same error text, a hook crash, a question answer, an agent return, or an unmarked oversized input is insufficient. Reopening a restored pending record cannot reuse its exclusively created request digest file. A lost rejection note cannot authorize a skip. The cursor verifies cumulative receipts; scope and evidence revision are checked immediately before cursor mutation and inside dispatch. Rejected originals remain native entries; there is no automated resubmission.

This proof assumes a private, trusted, single-writer fixture with one worker per session and immutable roster. It does not protect against coordinated filesystem rollback, malicious code in the same process, direct sockets or independent HTTP clients, a different server process's providers, or a stale external replica. It does not prove UI visibility, crash atomicity across native and sidecar stores, provider delivery, distributed withdrawal, or bounded history storage. Never infer deployment readiness from these tests.
