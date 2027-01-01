# Lead context contract (offline experiment)

**Do not enable trimming through stock request hooks.** Even on the latest published release examined, automatic compaction can start before message replacement. An ordinary hook exception can still result in dispatch. This experiment makes no change to Roam, Kurowire, session settings, models or running homes.

Run `mise exec -- node --test test/lead-context-contract.test.mjs` (also in the `controls` gate). [SyntheticHost](../test/lead-context-contract.mjs) receives invented run records with explicit weights. A callback records a would-be request, **not** a provider call. SQLite holds only disposable synthetic fixtures. Neither the host nor the tests import Roam.

## What the simulation demonstrates

- A trusted host identifies an opted-in long-lived operator by home, grid, session, current main conversation and generation. No name or message grants eligibility. Nonmatches return `stock` before budget checks or writes; the simulation does not run stock generation. State belongs to the home/session/conversation, not to the current model or grid role. Interleaved fixtures cannot share a cursor.
- An attempt uses its resolved context window minus the positive output ceiling if below the window, otherwise a configured positive reserve (default 16,384). Unusable budgets fail without capture. Recompute both marks on every attempt: floor of usable input times `high` (0.50) and `low` (0.10), with `0 < low < high <= 1`. The historical policy covered 500k–1M windows only (see `git show 4c54478^:src/conversation-context.mjs`). This experiment deliberately tests any usable window on explicitly bound Leads, including tiny fixtures. Deployment eligibility and an enforceable fallback output cap remain product/host decisions.
- At or above high, remove the shortest prefix of completed runs that leaves a contiguous suffix at or below low, or all completed runs if necessary. Preserve all synthetic system contributions in order, and the entire current run including steers and paired tool interactions. The host supplies settled runs; never infer boundaries from message roles alone. A protected request above low but within usable input is captured. Above usable, commit the maximal safe cut and report `overflow`, without capture, summary or retry. Invalid evidence aborts preparation, not a fallback send.
- Only the first-kept run number advances. Settled rows remain intact; search scans all stored user/assistant messages in that stream, not just the suffix. Reopening the fixture file and changing models cannot resurrect history. The tests do **not** prove crash recovery of live inputs, token accuracy, native search permissions, request replay, concurrent writer safety in Roam, or prompt/tool equivalence on a real provider.
- Recovery pointers (at most 16 synthetic positive IDs) are charged against the budget. `reference` is a test-only untrusted data type, not a provider role. No raw answers, approval payloads, commands or grants are carried. In a real host, query authoritative task and question stores under current access, show bounded references and an explicit continuation for additional items, and recheck identity, exact action, scope, expiry and revocation at execution. See [linked work](../assistant/kurowire/managed/notifications.ts) and [decision checks](../assistant/kurowire/managed/decision-server.ts). A pointer, historical message, reply or notice never authorizes action or replay. No universal approval ledger is assumed. Do not copy production history into a second database.

## Release check and integration proposal

Public npm metadata for [Roam](https://registry.npmjs.org/@earendil-works%2fpi-roam/latest) and [Durable](https://registry.npmjs.org/@earendil-works%2fpi-durable/latest) reported **1.12.0** at inspection. Compared the pinned 1.11.0 sources with the integrity-checked public 1.12.0 tarballs ([Roam](https://registry.npmjs.org/@earendil-works/pi-roam/-/pi-roam-1.12.0.tgz), [Durable](https://registry.npmjs.org/@earendil-works/pi-durable/-/pi-durable-1.12.0.tgz)); no upgrade. Roam 1.12.0 `docs/harness.md:224`, `docs/target-api.md:1582,3097,3784` document Durable hooks and per-conversation compaction settings. Durable 1.12.0 `README.md:764-786` and `dist/harness/types.d.ts:1080-1098,1263` describe attempt replacement and compaction hooks. Neither provides the required joint decision.

Relevant source locations in both packages (Durable paths relative to `dist/harness/`):

1. `generation.js:84-119,361-370`: after planning the system/tool entry, **before** threshold selection at line 91, request a host preparation decision for the selected conversation only. Supply pinned model and effective output settings, rendered contributions including the plan, stable run boundaries, current run first entry, head and cutoff. Read current ownership and fence in-flight summaries before activation.
2. Validate and atomically commit the monotonic retained-start decision with the request checkpoint, or reject stale evidence and prepare afresh. Preserve positional system patches, tool declarations and settled call/result ordering. On pinned Durable see `context.js:115-146,192-216` and `prompt.js:48-64`; a head without a later system entry changes baseline planning. Retain the native full transcript and search boundary (Roam `plugins/context/history-tools.ts:201`). Save refusal as an explicit terminal outcome. Do not guess missing boundaries.
3. `generation.js:139-157,662-684`: enforce the decision through dispatch and overflow classification, suppressing automatic background, blocking and overflow summaries for this attempt only. `beforeRequest` is too late; `compaction.js:69-101` can decline only after selection. `scheduler.js:2588-2600` reports and skips ordinary hook failures. Check the final effective request including later transformations and provider overhead. An estimate is not a guaranteed provider limit. On interruption use native recovery, never resubmit a user prompt to recreate state.
4. Roam `plugins/harness/runtime.ts:479-482` owns `Harness.open` and model selection. The supported session harness is useful for inspection, not a pre-dispatch veto. Changing `setCompaction` alone risks inherited choices in forks and children (pinned `plugins/harness/contract.worker.ts:176-193`). Preserve unrelated conversations, manual operations and workers; handle an explicit handoff/reset or ownership transition separately.

**Prefer a supported upstream preparation decision** with unchanged, retained-start and terminal-refusal outcomes. A maintained host adapter would have to own the same ordering, isolation and recovery guarantees, track every pinned release, and pass differential tests; wrapping a provider alone is insufficient. Neither approach is installed here. Before adoption use disposable real-harness scripted models to inspect actual received messages, test threshold-crossing jumps and concurrent compactions, interrupt/reopen at each commit boundary, check history access, demotion and forks, and compare token estimates with measured usage without logging prompts.

For an opt-in witness of the retained projection on a **different, pinned fork
worker**, see the [local RequestPolicy fixture](../test/lead-fork/README.md).
It tests synthetic authority, not admission or dispatch in stock Roam. It does
not change the rollout decision above.

## Offline comparison: native output caps vs. 50/10 replacement

This is a **historical, opt-in** experiment, not a benchmark of the current
root locks. It does not activate trimming, change live settings, or depend on a
live model. The current root pins Roam 1.12.0 / Kurowire 0.18.0; the benchmark
requires Roam and Durable 1.11.0 / Kurowire 0.16.1 and has not been ported. Do not downgrade or reuse dependencies in your main checkout.

To reproduce, use a disposable Linux checkout, a short sticky `/dev/shm`, the
locally available Git objects below, and a pre-provisioned `mise` toolchain and
npm cache for the historical lock. From a trusted local Manolo repository:

```sh
set -eu
export GIT_NO_LAZY_FETCH=1 GIT_NO_REPLACE_OBJECTS=1
repo=$(git rev-parse --show-toplevel)
study=74027d5ec5a27a56d41dbbbba7d6fec2d86e9d8d
fixture=de7f18a716d248fea69dc48575ee416953c2a8a9
git -C "$repo" cat-file -e "$study^{commit}"
git -C "$repo" cat-file -e "$fixture^{commit}"
trial=$(mktemp -d /tmp/lead-budget-study.XXXXXX)
git init -q "$trial"
git -C "$trial" -c protocol.allow=never -c protocol.file.allow=always fetch --no-tags "$repo" "$study" "$fixture"
git -C "$trial" checkout --detach "$study"
cd "$trial"
test "$(git rev-parse HEAD)" = "$study"
mise exec -- npm ci --offline --ignore-scripts --no-audit --no-fund
mise exec -- node --test test/lead-native-budgets/*.mjs
mise exec -- node test/lead-native-budgets/run.mjs verify
```

This copies both commits from the local repository without merging #298 or
contacting a remote. The topic checkout supplies its own exact root lockfile
and toolchain pins. Stop if the objects, tools or cached packages are missing.
`verify` checks the Git objects and transformation anchors only; it does not
load the historical runtime or run the benchmark. For an explicitly requested
synthetic replay only, from that same checkout after the checks above:

```sh
mise exec -- node test/lead-native-budgets/run.mjs matched
mise exec -- node test/lead-native-budgets/run.mjs stress
```

The [launcher](../test/lead-native-budgets/run.mjs) does nothing without an explicit
mode during test discovery. With a valid mode it verifies the full commit and
both exact blob IDs for #298 and aborts if the objects are missing (including in a
shallow checkout). It does not fetch. The [adapter](../test/lead-native-budgets/transform.mjs)
checks the exact source anchors and works on disposable copies only. The original
50/10 worker logic is unchanged. The trial uses disposable Roam 1.11.0 / Kurowire
0.16.1 sessions, a synthetic Git repository, direct stock coding tools and the
loopback provider adapter. Only tuned Lead sessions receive a native coding
tools override: 8 KiB / 250 lines versus stock 50 KiB / 2,000 lines. The owner
reads back the override (locked device policy may prevent nearer overrides); the trial checks effective tool declarations and actual
read/bash results, not just configuration. The same-grid nonoperator sibling
and a separate nonoperator named Lead keep stock limits and do not enter the
replacement hook. This is not a general permission, fork or egress test.

One run of the [matched workload](../test/lead-native-budgets/workload.mjs) gave
these estimated input totals (rounded to thousands; lower is less input):

| Arm | Matched 21-turn core, incl. summaries | All-in, incl. summaries, retry and recovery | Recovery tool rounds | Placed heads |
| --- | ---: | ---: | ---: | ---: |
| Stock | 1,211k | 1,536k | 0 | 2 |
| Native output caps only | 1,211k | 1,794k | 4 | 2 |
| 50/10 only | 749k | 976k | 0 | 0 |
| Combined | 749k | 1,342k | 4 | 0 |

The 21-turn core repeats the same inputs with a restart after turn 10. It makes
no coding tool calls, so it is a negative control for output caps. The full
workload adds a long file read, two local Git diffs with nonzero exits and a
scripted retryable error. Under tighter caps the driver followed two continuation
hints to reach the file ending. Both diffs retained the tail and exit code but
omitted the **same** early marker already seen in the initial file read. The
scripted policy forced a line-one lookup after each omission, not recovery of
two new errors. These repeated lookups were not necessary to learn the marker.
All four extra rounds (eight generation requests per tuned arm) count in the
table. The difference measures this policy, not unavoidable recovery cost.
These are native direct-tool limits, not a hard Code Mode cap, and not a result
about tools other than `read` and `bash`.

The loopback counts every generation and summary attempt, full request bytes,
and `ceil(bytes(JSON({messages, tools}))/4)` as the input proxy. It also reports
shared serialized prefix bytes against the previous same-model request of each
kind in the same arm. That is a cache-eligibility proxy, not a provider hit,
pricing or tokenizer claim. Current instructions, ordinary current-turn markers
and paired tool IDs are checked. Separately, worker-side history search with an
explicit bound and an exact entry read find an old marker; owner search and read
prove owner access separately. Observer entry polls on workers are bounded and
reported separately from model requests; this does not exercise model-driven
delegation or polling. Arm totals exclude the standalone isolation and fallback
probes. After both observers send distinct markers, the driver resumes the
combined Lead and checks all request messages, including any summaries, for
either marker. That extra request is outside the matched totals. Repeated identical assistant text yielded no mapping fault in the short
probe; no deduplication changed the worker's behavior. A scripted overflow did
cause blocking native fallback and bring two trimmed run markers back. The
separate tool stress (540,000 bytes of filler plus boundary markers) lost the current-user marker while keeping the
tool pair. Neither experiment gives the hook dispatch authority. **Keep it off.**
