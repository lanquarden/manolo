# Replay a Manolo branch

Use a trusted, disposable Linux x86-64 checkout with full history on Beast. The feedback upgrade test reads `e25bbfd547a18c2fc62bd48e9d39add41b47f82f` with `git archive`. Use the [local prerequisites](roam-results.md#run-locally), including `prlimit` from util-linux. No cluster, real channel, account, model key or home directory is required. Review a branch before running it: these are functional tests, not a sandbox for untrusted code.

```sh
# Once per checkout, after selecting the revision
mise install
mise exec -- npm ci --include=dev --ignore-scripts
mise exec -- npm ci --prefix assistant/broker/external --ignore-scripts

# One command for the whole deterministic suite
mise exec -- node scripts/orchestration.mjs
```

[CI](../.github/workflows/ci.yaml) invokes this same [runner](../scripts/orchestration.mjs) through `npm run check -- --ci`. The [trial runner](../trial.mjs) still includes assistant specs when invoked directly with `npm run roam -- controls`. During `check` they run only in orchestration. The other Roam trials, Helm, image and release checks are not part of this focused command.

The [scoped two-Lead diagnostic](initiative-collaboration.md) and its standalone server restart run separately from the grouped replay; [combined continuity](initiative-continuity.md) is its own replay row below.

## Coverage matrix

Each row is independently replayable. Rows use separate owners and homes, not one shared transcript.

| Group | What to expect | Evidence boundary |
| --- | --- | --- |
| `broker`, `brokerToday` | [External broker](../assistant/broker/README.md): isolated broker, Today approval and refusal, revocation while frozen, rejection after a private channel reservation, replay and crash tests. | Unmodified package, owner mTLS and virtual WebAuthn; synthetic loopback Connect and target only. |
| `gridChannel` | [Channel pilot](../assistant/whatsapp-grid.test.mjs): synthetic inbound routing, scope, deduplication and private agent replies. | No real messages, credentials or channel rollout. |
| `kurowire` | [Standalone browser journey](../assistant/kurowire/check.mjs): private grids, inline question, delegation, completion and reload. | Disposable project, scripted models, no managed grants. |
| `decisions` | [Managed decision inbox](../assistant/kurowire/check-decisions.mjs): two Chromium tabs, equal headings on different private projects, shared exclusion and privacy loss, draft sync, partial answers, stale and swapped writes, withdrawal, restart, skip and exact native delivery. | Scripted models; recorded-before-delivery restart state seeded in the native store with an archived session. |
| `leadNotices` | [Proactive Lead inbox](../assistant/kurowire/check-lead-notices.mjs): three unassigned Leads, opt-in and explicit revocation, manual and isolated metadata wake, exact deduplication and acknowledgment, offline recovery and unavailable-service rollback/re-enable. | Packaged offline test with scripted workers, synthetic identities and preserved test storage; no signed installer lifecycle or live activity. |
| `managedGrid` | [Packaged coordination](../assistant/kurowire/check-coordination.mjs): owner-only grants, manual vs automatic consent, pollable worker signals, a research return during parallel work, typed Lead milestones and later coordinator reads, packaged receipt snapshots for interleaved jobs, compaction and missing finals, exact marker ownership and delayed-return lineage on overlapping requests (require the pinned root answered, the exact native worker task open, tracking still waiting and the operator idle before the next admission or delayed revocation), metadata-only wake deduplication across restart, Lead-only wakeups, silence on acknowledgements, native Lead questions after restart and worker return, duplicate decision suppression, tool denial, cap, bounded FIFO across sources, queued cancellation, expiry and stop, restart with an uncertain claim, revocation and mixed-input isolation. | Scripted models and disposable storage. Legacy evidence uses the original UUID-only row format, not a live upgrade. The [packaged completion fixture](../assistant/kurowire/check-completion.mjs) also checks a real native handoff, independent reset and steer, blocked stock async spawn/send, an unlinked legacy return, and three concurrent exact receipts settling B/C/A. It injects a notice failure before admission and a lost acknowledgement after admission, restarts on both sides of settlement, and checks stable duplicate keys, identical receipts while a later ordinary send to the same subagent is pending, after its report and after restart, and no-wake reads with both pins tested against real alternate mains. Wrong route, expired and revoked tickets do not expose the answer. |
| `controls` | [Dispatch](../assistant/dispatch.spec.mjs): native private Coding, shared consent, stale approval, model catalog timeout, concurrent approval and a SQLite failure **after** submit. Even a failed receipt can mean one delivered prompt; retry must not replay it. [Queue](../assistant/queue.spec.mjs) and [board](../assistant/board.spec.mjs): cancellation, restart, duplicate and consumed proposals, owner separation. Also runs the other assistant specs and [offline proxy checks](../scripts/model-smoke.test.mjs). | Real orchestration and SQLite; scripted provider, injected deadline and stalled catalog watch. Reopening durable records does not prove active worker recovery. |
| `initiativeHome` | [Initiative home fixture](../test/initiative-home/index.mjs): durable v1 receipts, frozen input snapshots, task/evidence invariants, home-scoped owner projection and synchronous settlement witness. | Disposable SQLite plus one stock `testServer`/`testHarness` fixture; it does not prove sealed-channel admission, Kurowire delegation or an observed observation-tool result (#301–#302 gate). |
| `initiativeE2E` | [Combined continuity trial](initiative-continuity.md): verified DM, sealed ack/result, exact canonical task slug and observation tool proof, bounded owner Work discovery, Chromium reload/identity/privacy/revocation, ledger close/reopen and gateway restart. | Disposable two-home servers, scripted models and a fixture-only Work projection patched into the unpacked component; full home-server restart remains the standalone #302 trial. |
| `isolation` | Gateway and private home tests plus [two homes in Chromium](../test/entrypoint.test.mjs): account switch, cross-home refusal, reload and revocation. | Local TLS, fixture identities and keys, not live Google or ingress. |
| `plan` | [Today → Coding](../assistant/task-form.browser.mjs): retarget the proposal, stale model response, empty catalog/retry, Auto vs explicit, shared consent reset, Prepare plan → revise → review v2. No new session before approval; Approve & Build adds exactly one sent run and one session. Verify revised text and scripted reply in Coding after reload. | Includes an unrelated legacy claim; compares session identities, not just the visible count. |
| `routing` | [Default planning](../assistant/route.browser.mjs): unsaved v0 automatic private plan, persistent opt-out, steering and model override, stable MAN ID, Git drift, isolated checkout after approval, cancelled handoff on reload and rollback. | Real local Git and Roam with disposable storage; classifier and execution provider are scripted. |
| `lifecycle` | [Phone journey](../assistant/browser.mjs): feedback, same-title proposals, schedule cancellation, interrupted approval and resubmit, blocker, deduplicated updates, result, close/reopen, browser-closed supervisor wake and linked follow-up review/decline without redispatch. | Worker reports are scripted; this does not authorize or execute a second project. |
| `cards` | [Report stack](../assistant/reports.browser.mjs): arrival during editing, selection, layout, linked responses and Coding navigation. | Chromium viewports, not hardware. |
| `clipboard` | [Today and steering](../assistant/clipboard.browser.mjs): keyboard copy/paste, PNG bytes, vision gating, retry, reopened attachments, separate task guidance and a model rejection with no extra run. | Stock adapter against loopback; the rejection is HTTP 400, not a live outage. |
| `orbit` | [Status animation](../assets/brand/orbit/browser.mjs): mobile and desktop, theme, reduced motion, hidden tab and frame budget. | Demo states; the clipboard test also checks the actual task model label. |

## Reproduce, reset and collect evidence

1. Record `git rev-parse HEAD`, `git status --short`, the failed group and `.check/orchestration.json` before retrying. Each invocation replaces the summary. Check every selected group has a result. Nonzero means failure; unknown or duplicate groups exit 2.
2. Repeat only the failing group(s), for example `mise exec -- node scripts/orchestration.mjs plan lifecycle`. The runner emits status, elapsed milliseconds, numeric test counts when available and matching repository stack locations. On `managedGrid` failure, the runner also reports the last allowlisted stage and an error category, not raw error text. The coordinator fixture checks notice counts and waits for each status turn to end before acting again. Standalone browser scripts report by exit status. Do not publish raw browser logs, key material, screenshots or sign-in URLs.
3. Each group starts with private temporary HOME and TMPDIR, a minimal environment, disposable loopback services and synthetic inputs. Groups run serially, at most two Node test files concurrently. Each group has a 180 s wall deadline; processes inherit 120 CPU seconds and Node gets a 768 MiB old-space limit. These are not aggregate host memory or network limits. The runner kills the process group on interruption or timeout and removes its temporary directory. Fixtures also clean their own checkout-local scratch directories on normal exit. After a hard kill discard the disposable checkout rather than reusing leftover fixture data. Never replay a real worker request to reproduce a failure.

## Manual proxy smoke only

Skip unless an operator has **already** approved a protected nonproduction path to the [internal proxy](../helm/manolo/README.md) and a disposable credential limited to the exact model below, one request, a small server-side token/time budget and no fallback or paid upgrade. The fixed cluster service uses HTTP: only use an isolated trusted route with protected transport. Never use a home key, a production pod, an installation's mounted secret or a public port forward. The client cannot verify opaque key privileges or enforce downstream billing. Do not create access just to run this test.

From a reviewed checkout in that environment, pass the credential through a private, already-open input descriptor, not a command argument or shell variable. Do not enable tracing or debug logging.

```sh
node scripts/model-smoke.mjs --live --scoped-nonproduction opencode-go/deepseek-v4.1-flash <&3
```

The [smoke client](../scripts/model-smoke.mjs) sends only “Reply with exactly OK.” No tools, history, retries or redirects. One request, 64 completion tokens requested, 16 KiB response cap and a 15 s deadline including stdin. `PASS` (0) requires the requested model and one stopped OK reply. `FAIL` (1) includes transport, budget and response mismatches; `REFUSED` (2) means missing opt-in or invalid input. A timeout does not prove the proxy stopped generating. Never automatically retry. This tests proxy compatibility, not autonomous task quality. CI uses only injected transports.
