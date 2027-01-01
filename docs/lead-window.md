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

Compare **eight successful turns per operator** on each of two matched workloads. The owner-heavy control puts 30,000 bytes of padding in each owner request, as in the earlier trial. Expect negligible savings now: owner constraints cannot be safely distinguished from disposable padding. The assistant-heavy control instead puts the padding in scripted answers to short requests. Both twins use the same model, tools, synthetic inputs and replies within each comparison. Do not compare totals across workloads. The unselected twin uses stock admission. Stop before stock auto-compaction. Compare actual HTTP body bytes and separately the sum of per-request `ceil(UTF8(JSON({messages,tools}))/4)` estimates. Neither is billed tokens, latency or a real tokenizer. Never include refusals in savings. Separate fresh twins test a throwing before-request hook and a 540,000-byte original instruction: stock transmits an ordinary request for each, guarded sends none. A later short prompt cannot displace an oversized original. Stock may also compact; the guarded path must not.

## Review boundaries

- [Projection](../assistant/kurowire/managed/lead-window.ts) uses the [context contract](lead-context-contract.md) watermarks and native Durable run starts. Recompute usable = context window minus positive model max output. At or above floor(50% usable), remove the shortest completed-run prefix reaching floor(10% usable), or all completed runs if necessary. Charge protected content too. Estimate the UTF-8 JSON message array divided by four, rounded up. Commit the maximal safe cut even on overflow, but never send above usable. The suffix cannot move backwards. There is no summary, reset, deletion, transcript edit or copied message store. Native history remains searchable in the same session; full context is still read each attempt.
- Preserve all system contributions (including section patches), every owner input and steer, the current run, all question answers and late returns, and assignment rounds with paired results. Pins are **conservative**: retain even delivered work, not just one latest assignment. They are historical evidence, never authority or an exhaustive obligation ledger. No supersession mechanism is assumed. The projection checks all native user contributions and harness-authored input entries on each attempt, irrespective of request ID. Missing, empty, nontext-only or wrong-role input pins deny preparation. A missed run boundary is conservatively included in the preceding known interval; an assignment there protects the whole interval. Prior history before the first known run is refused on fresh enrollment. Never infer approval or reassign work from a missing return. The test holds two real worker responses through cuts, injects an uncaught preparation error on the newer return, verifies no Lead send and recovery on the next turn, cuts again and releases the older, then restarts and checks both. It does not restart workers mid-task.
- [Admission and provider gate](../assistant/kurowire/managed/lead-guard.ts): the trial creates an independent, write-once enrollment file before any test turn. It contains exact identity tombstones or explicit stock status per session. Enrolled, missing and unknown records never default to stock. Missing settings, rebinding to another operator or scope, and a mismatched endpoint deny dispatch across restart, including when guard preparation throws. The file is a trusted fixture, **not** tamper-resistant storage. Only trusted worker construction may supply a fixed `MD`, `Home Ops` or `Personal Brand` binding to exact project, grid, operator session, provider thing, model and loopback endpoint. These are fixture scopes, not proof of home identity. Never derive them from names, browser data, text or tool replies. Check live operator desk and root, decline compaction, commit cursor before minting a one-use signal/model/limits/message permit. Both provider stream methods consume it. The tested OpenAI Completions adapter awaits `onPayload`; reject changed or oversized parameters. Failed guard preparation never authorizes a request, even if cancellation rejects or times out. Threshold selection precedes projection; decline permits generation, declined provider overflow ends in `model_error`.
- Rollback in the trial: quiesce the worker and restart with the **same binding** in `paused` mode. This denies dispatch and retains the cursor. Resume only by restoring `rolling` with the same guard; verify history and outstanding work, never replay the prompt. Removing the binding leaves an enrolled session denied. Removing the gate or replacing the trusted inventory can expose full history. End the disposable trial rather than resuming unguarded.

## Production blockers

Roam's `plugins/providers/contract.worker.ts` registers request code by kind, not middleware. `plugins/providers/held-provider.ts` can route a different API to another stream. Both synthetic provider kinds share one final stream gate. A fresh stock twin proves the alternate works. The enrolled session switches to the alternate and sends nothing even on an uncaught preparation fault; only the primary route can consume a permit successfully. This experiment requires exclusive control of the two loopback routes and a fresh root. An independently registered third kind need not pass the gate. Do not shadow a stock kind. Production needs an independently enforced enrollment and rollback policy and a final veto across all routes, including provider switches, custom APIs, cache refresh, typed and deferred requests. A swallowed error in another extension is not observable by this guard. No real authentication, revision binding, output-cap enforcement, redirect safety or tokenizer proof here.

Block migration, forks, heads/edits, concurrent writers, interrupted commits, in-flight compaction and changing roles until tested. The cursor is not an authoritative task store. Recovery covers retained native entries, not missing records, deleted history, or tasks never delivered to this conversation. Unbounded assignment, instruction and return pins can permanently exhaust the budget. Reconciliation, bounded retention with verified retrieval, and owner-controlled recovery are required before rollout.

## Disposable signed provider rehearsal

**Not a staging or safety gate.** Independent review of `91d1923` found enrollment drift across restart and a delayed return after preparation failure. This exercise tests restart settings against a separate signed inventory. The broader loopback trial above covers the delayed return. Re-run it against a follow-up checkout with the same guard interface; it packages the files in that checkout, not a stored copy.

After the dependency install above, run from a short checkout path:

```sh
mise exec -- node --import @earendil-works/pi-roam/v1/testing/register test/lead-window/signed.mjs
```

The [driver](../test/lead-window/signed.mjs) signs **only** a one-off `manolo.guardtrial` 0.0.1 fixture with an in-memory key and synthetic commit. Its [worker](../test/lead-window/signed-worker.ts) registers the guard on a dedicated test provider with a fixed loopback listener. The stock CLI applies this plugin in an empty home. The installer checks loaded version and bytes. A separate disposable Roam test server then loads the installed provider directory alongside the ordinary unsigned grid test dependency. Neither the production catalog nor its subscriptions participate. There is no registry, promotion, updater policy or home identity test.

Expect rejection of a changed signed manifest and a substituted worker even after rehashing its file. The driver writes an independent, signed inventory once before the first turn. Eight fresh synthetic turns must retire assistant output `PAST002`, not the owner input `RUN002`. Restart with each of four signed settings: missing binding, wrong scope, wrong session and `paused`. Each must abort a new turn without dispatch. After another restart in `rolling`, a new turn must retain `RUN001` and `RUN002` without `PAST002`. This is a mode change, **not** release rollback. It does not test replay of old settings, malicious replacement of local files, redirects or alternative providers. Do not remove the guard or replay a withheld prompt.

## Offline negative readiness check

From the repository root after the install above:

```sh
mise exec -- node test/lead-window/readiness.mjs
```

The [check](../test/lead-window/readiness.mjs) emits one JSON object. **Exit 2, `status: "blocked"`, `ready: false`** means it reproduced all three blockers. Exit 1 (`unverified`) means a probe failed or its expected behavior changed. Missing output, timeout, other exit codes and unknown schemas are also refusals. There is no passing or enabling path. Run the loopback part directly for diagnostics:

```sh
mise exec -- timeout 125 node --import @earendil-works/pi-roam/v1/testing/register test/lead-window/run.mjs --negative
```

- This separate negative mode registers the alternate provider outside the wrapper, using the same fixed loopback transport. It sees `PAST002` before a cut, verifies its absence after the cut, then observes the injected hook failure, independent dispatch and retired output in the HTTP body. It does **not** disable the primary gate. A successful diagnostic run demonstrates a leak, not safe coverage. Require a host-wide veto or independently enforced exclusive routing.
- After restoring the primary selection, the fixture removes only its disposable enrollment file and restarts. The enrolled session stays denied, but the previously working stock twin also loses service. Require stock isolation without an enrolled fallback to stock.
- The projection probe accumulates 300-character owner inputs under a 1,000-unit estimated input budget. Twelve fit; the thirteenth and a short follow-up overflow. These are synthetic estimates, not billed tokens. Require bounded recovery with verified retrieval, not silent removal of obligations.

These are rolling-context blockers, not an upgrade acceptance test or a deployment decision. The probes do not cover every provider, real homes, interrupted writes or production recovery.

## Controlled host and recovery experiments

**Real use remains blocked.** Keep these results separate from the negative readiness check. That check runs checkout code, not a reconstruction of a historical build.

**Offline results at `8838babc1492d93848f3e1ed31e0108433bab4b9`.** Both independent candidate reruns passed, including primary-route recovery. One run emitted a teardown warning. The controlled host matrix passed with 72 synthetic loopback requests, and 38 focused tests passed. The projection uses estimated input weights, not exact provider token counts or billing measurements.

- [Independent host witness](../test/lead-window/independent-host.md): the pinned negative control uses the unpatched host and reads two rolling modules with `git show` from `90febb3bf2324e93d60acabb6ffe68cb72f75d24`. That commit is an ancestor of the tested candidate and must be available locally. A shallow checkout or squash merge may omit the object. If it is unavailable, the baseline is unverified; do not substitute current files. A successful baseline reproduces retired history on the independent loopback route.
- [Disposable enrollment and withdrawal](lead-enrollment.md): candidate mode uses the checkout’s modules, a patched host and initialized synthetic enrollment. The final reruns supersede the earlier primary recovery failure for this fixture only. Provisional-roster results do not prove enrollment.
- [Controlled host proof](../test/lead-host/proof.md): the veto depends on a disposable, hash-checked copy of the specific 1.12.0 host and a separate enrollment implementation. A stock hook or signed worker alone cannot enforce it. Missing enrollment or mismatched host bytes block the proof; do not substitute a permissive roster. Even a passing run covers only the modeled routes and synthetic, single-writer authority.
- [Recovery contract](../test/lead-window/recovery.md): retiring obligations requires scoped, current evidence. A projection test does not establish a trusted source of completion, supersession or definitive refusal. With insufficient evidence retain the pins and refuse over-budget dispatch; do not replay the input.

Production remains unsafe without trusted live authority, rollback protection and a dispatch fence covering routes outside the controlled host. These trials do not activate rolling or authorize a host modification, enrollment or release.

**Release impact:** the [CI path classifier](../.github/workflows/ci.yaml) selects Canary (`canary=true`) for the changes under `assistant/kurowire/managed/` even though the experimental modules are excluded from the managed artifact. A qualifying push to main can trigger publication when releases are enabled. Exclusion from the package is not a publication safeguard.
