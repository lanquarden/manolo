# Fresh topic workers — disposable comparison

This [offline test](../test/fresh-topic/native.mjs) asks whether unrelated subjects need one long-running worker. It does **not** change a role, home, policy or scheduler. Using stock Roam 1.12.0 testServer and testHarness with agent-thing settings, a scripted main conversation invokes the native subagent tools through Code Mode. The provider is in-process faux; no inference, external observation or messaging service.

Each arm has one private synthetic session. Three invented investigations and three unrelated research subjects use identical per-topic inputs, 64 rows each, and matched scripted replies. Baseline spawns one fresh conversation per role and sends later tasks to it. Treatment spawns a distinct conversation per subject, always with context fresh and an explicit empty tools array. No history is copied, modified or deleted. The role and fixed instructions are supplied again and checked in the exact task received. This does not infer a role from a display name.

- The main conversation retains Code Mode. Workers have no workspace location, no declared tools, no Code Mode section and no prior supervisor marker. A separate forced Code Mode attempt returns a tool error. There are no external grants or credentials in the fixture; an empty tool list is **not** an independent OS or principal boundary. Check worker requests for prior topic markers and report IDs: previous same-role subjects appear in baseline, never in fresh.
- The [private index](../test/fresh-topic/reports.mjs) reserves an opaque reference before dispatch, binds once to the registered conversation, and settles only from the matching native input and following assistant entry. The test scans fewer than 100 entries per conversation in the same session, returning only matching entry IDs. It reopens SQLite and the real session worker, finds pending references, reconciles in reverse order twice, then checks old reports and revocation. A separate no-wait native spawn holds the first reply until the second completes; the index reopens while pending, then the worker restarts after late delivery. No prompt is replayed. A crash before binding leaves an unresolved reservation, not permission to retry. This does not test a worker crash during generation, global search or live access controls.
- Reports contain only reportId, status (observed/incomplete), scanned, failures, gaps, evidence (opaque UUIDs) and nextAction (review-evidence/review-coverage/no-action). As in the 516ec79f scoped-request fixture, gaps require incomplete and review-coverage. Otherwise status is observed and the action is review-evidence for failures, no-action for none. This bounded fixture requires one distinct evidence ID per reported failure (at most 32); it does not represent a larger total using truncated evidence. A random reportId remains mandatory with empty evidence. The index's verify(owner, copy) checks current synthetic owner authorization and all fields, returning the frozen canonical report or null. Neither report nor evidence identifiers authorize access. No evidence contents are resolved here. The faux outputs are controlled fixtures; validation at indexing is not a guard against arbitrary native answers reaching main.

The trusted driver calls `reserve(actor, session, topic, task)` before dispatch with the entire task and a unique topic line. It stores a digest, not a second transcript. After registration, `await bind(actor, ref, conversation, harness)` pins the single exact main-authored input entry. Both search and settlement recheck its ID and full task, including role and instructions. A marker alone is not a match. Only synchronous literal true from the trusted owner check authorizes access, including after native reads; promises never authorize, even when fulfilled. These checks assume a trusted harness and fixture-authored dispatch, not a general verifier of worker provenance.

## Reproduction on Linux

Run in the checkout with the pinned Node version. Discovery stays inert; only compare launches [the isolated child](../test/fresh-topic/run.mjs).

~~~sh
mise exec -- npm ci --ignore-scripts --no-audit
mise exec -- node --test test/fresh-topic/*.mjs
mise exec -- node test/fresh-topic/run.mjs compare
mise exec -- node scripts/check-docs.mjs
~~~

Optional tokenizer setup only: install a public package in a fresh temporary directory, never in the checkout. The comparison itself stays offline. Remove the temporary directory after use.

~~~sh
tok=$(mktemp -d /tmp/fttok.XXXXXX)
npm_bin=$(mise exec -- which npm)
(cd "$tok" && env -i HOME="$tok" PATH="$(dirname "$npm_bin"):/usr/bin:/bin" "$npm_bin" install --prefix "$tok" --ignore-scripts --no-audit --no-fund --no-update-notifier --registry=https://registry.npmjs.org/ --userconfig=/dev/null --globalconfig="$tok/empty" js-tiktoken@1.0.21)
TOKENIZER="$tok" mise exec -- node test/fresh-topic/run.mjs compare
~~~

## One measured run

| Scope | Requests per arm | Baseline tokens | Fresh tokens | Baseline bytes | Fresh bytes |
| --- | ---: | ---: | ---: | ---: | ---: |
| Workers | 6 | 10,801 | 5,658 | 34,190 | 18,756 |
| Supervisor | 12 | 63,976 | 64,386 | 200,451 | 201,933 |
| Total | 18 | 74,777 | 70,044 | 234,641 | 220,689 |

Counts are js-tiktoken 1.0.21 **o200k_base** tokens and UTF-8 bytes of JSON.stringify(context) at each faux provider request, including system sections, tool declarations, arguments, prior results and transcript metadata. Count each call independently. These are serialized provider-input bytes, **not** HTTP traffic (no network wire exists), vendor chat framing, billing, cache usage or output tokens. UUIDs and timing vary. Without TOKENIZER only bytes are reported. The refusal and late-return probes are excluded. Worker input fell about 48%, but including supervisor overhead the reduction was about 6.3%. No inference about real workload quality or savings follows.

## Owner report retrieval rehearsal

The [Auditor report browser fixture](../test/auditor-report/README.md) adds explicit request and retrieval to a disposable copy of Today. It separates worker acknowledgment from delivery and rechecks the original signer, issuer and report binding after restart. It does not enable investigations or change shipped Kurowire.
