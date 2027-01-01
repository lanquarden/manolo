# Guarded Lead rolling — offline candidate only

**Not installed. Do not enable in a home.** This selectively ports `c94b1ae` to Roam, Durable and pi-ai 1.12.0, Kurowire 0.18.0 and managed 0.16.1. The managed artifact excludes both modules. There is no catalog, settings, stock provider, deployment or runtime change.

## Local verification

Use a disposable checkout with a short path (Unix socket limits). Never substitute real data, credentials or a remote endpoint.

```sh
mise exec -- npm ci --ignore-scripts
mise exec -- node --test test/lead-window/projection.test.mjs test/lead-context-contract.test.mjs
mise exec -- timeout 125 node --import @earendil-works/pi-roam/v1/testing/register test/lead-window/run.mjs
mise exec -- node scripts/check-docs.mjs
```

[The integration test](../test/lead-window/run.mjs) copies the [test provider worker](../test/lead-window/worker.ts) and guard into private temporary storage, injects faults in that copy, starts a loopback listener and measures serialized requests. Expect injected extension errors. The test deliberately bypasses the gate once to prove an uncaught preparation exception alone can expose a retired prefix. No real prompts or model calls.

Compare the first **eight successful turns each** for two fresh operators with the same model, tools, synthetic inputs and replies. The unselected twin uses stock admission. Stop before stock auto-compaction. Compare actual HTTP body bytes and separately the sum of per-request `ceil(UTF8(JSON({messages,tools}))/4)` estimates. Neither is billed tokens, latency or a real tokenizer. Never include refusals in savings. Separate fresh twins test a throwing before-request hook and a 540,000-byte original instruction: stock transmits an ordinary request for each, guarded sends none. A later short prompt cannot displace an oversized original. Stock may also compact; the guarded path must not.

## Review boundaries

- [Projection](../assistant/kurowire/managed/lead-window.ts) uses the [context contract](lead-context-contract.md) watermarks and native Durable run starts. Recompute usable = context window minus positive model max output. At or above floor(50% usable), remove the shortest completed-run prefix reaching floor(10% usable), or all completed runs if necessary. Charge protected content too. Estimate the UTF-8 JSON message array divided by four, rounded up. Commit the maximal safe cut even on overflow, but never send above usable. The suffix cannot move backwards. There is no summary, reset, deletion, transcript edit or copied message store. Native history remains searchable in the same session; full context is still read each attempt.
- Preserve all system contributions (including section patches), original and latest ordinary person inputs, current run including steers, every other submitted input including question answers and late returns, and assignment rounds with paired results. Pins are **conservative**: retain even delivered work, not just one latest assignment. They are historical evidence, never authority or an exhaustive obligation ledger. Intermediate ordinary requests are not all retained. Never infer approval or reassign work from a missing return. The test holds two real worker responses through cuts, releases the newer first, cuts again and releases the older, then restarts and checks both. It does not restart workers mid-task.
- [Admission and provider gate](../assistant/kurowire/managed/lead-guard.ts): no binding means stock. Only trusted worker construction may supply a fixed `MD`, `Home Ops` or `Personal Brand` binding to exact project, grid, operator session, provider thing, model and loopback endpoint. These are fixture scopes, not proof of home identity. Never derive them from names, browser data, text or tool replies. Check live operator desk and root, decline compaction, commit cursor before minting a one-use signal/model/limits/message permit. Both provider stream methods consume it. The tested OpenAI Completions adapter awaits `onPayload`; reject changed or oversized parameters. Failed guard preparation never authorizes a request, even if cancellation rejects or times out. Threshold selection precedes projection; decline permits generation, declined provider overflow ends in `model_error`.
- Rollback in the trial: quiesce the worker and restart with the **same binding** in `paused` mode. This denies dispatch and retains the cursor. Resume only by restoring `rolling` with the same guard; verify history and outstanding work, never replay the prompt. Removing the binding is **not** safe rollback: it can expose full history. End the disposable trial rather than resuming unguarded.

## Production blockers

Roam's `plugins/providers/contract.worker.ts` registers request code by kind, not middleware. `plugins/providers/held-provider.ts` can route a different API to another stream. The experiment requires one exclusive, fixed provider and a fresh root. Do not shadow a stock kind. Production needs an independently enforced enrollment and rollback policy and a final veto across all routes, including provider switches, custom APIs, cache refresh, typed and deferred requests. A swallowed error in another extension is not observable by this guard. No real authentication, revision binding, output-cap enforcement, redirect safety or tokenizer proof here.

Block migration, forks, heads/edits, concurrent writers, interrupted commits, in-flight compaction and changing roles until tested. The cursor is not an authoritative task store. A failed hook before recording inputs can leave gaps; no automatic recovery or completeness claim. Unbounded assignment, instruction and return pins can permanently exhaust the budget. Reconciliation, bounded retention with verified retrieval, and owner-controlled recovery are required before rollout.

## Disposable signed provider rehearsal

**Not a staging or safety gate.** Independent review of `91d1923` found enrollment drift across restart and a delayed return after preparation failure. This narrower exercise holds enrollment fixed and does not resolve or cover either finding. Re-run it against a follow-up checkout with the same guard interface; it packages the files in that checkout, not a stored copy.

After the dependency install above, run from a short checkout path:

```sh
mise exec -- node --import @earendil-works/pi-roam/v1/testing/register test/lead-window/signed.mjs
```

The [driver](../test/lead-window/signed.mjs) signs **only** a one-off `manolo.guardtrial` 0.0.1 fixture with an in-memory key and synthetic commit. Its [worker](../test/lead-window/signed-worker.ts) registers the guard on a dedicated test provider with a fixed loopback listener. The stock CLI applies this plugin in an empty home. The installer checks loaded version and bytes. A separate disposable Roam test server then loads the installed provider directory alongside the ordinary unsigned grid test dependency. Neither the production catalog nor its subscriptions participate. There is no registry, promotion, updater policy or home identity test.

Expect rejection of a changed signed manifest and a substituted worker even after rehashing its file. Eight fresh synthetic turns must retire `RUN002`. The same signed enrollment fields with mode `paused` must yield zero requests on the next turn. After another restart in `rolling`, a new turn must retain `RUN001` without `RUN002`. This is a mode change, **not** release rollback. It does not test missing/old enrollment recovery, malicious replacement of local files, redirects or alternative providers. Do not remove the binding or replay a withheld prompt.
