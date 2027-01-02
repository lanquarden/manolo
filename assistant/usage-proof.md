# Usage · optional 0.1.5 candidate

In a disposable test installation only, open `/?app=manolo.usage.report` while signed in as the owner. The page shows an owner-only aggregate of the **last seven inclusive UTC days** and a **Refresh** button for a new snapshot. There is no background collection, scheduler, daemon, unattended collector or automatic model selection. Archived workspaces remain unavailable even to the owner.

## Interactive seven-day report

The optional component exposes the no-argument owner-only `Report` remote (`manolo.usage` remote `export`, method `report`). It reuses the signed-owner owner/access discovery and bounded accounting-only reader, and returns `{ json, html }` on success. The page parses the sanitized aggregate JSON only; it ignores `html` and renders React text/nodes without inserting server HTML, so labels cannot inject markup.

The view displays the exact seven-day UTC window and generated time; answered-call and known-token totals; component-recorded versus total-only residual tokens; unmetered calls; earliest supplied record versus reporting start; visible/read/missing/incompatible/unreadable session coverage; excluded outside-window, invalid/future, error, aborted, deferred, other non-final and duplicate-replay counts; field-gap counters; and grouped tables by model, project, agent where recorded, and UTC day. Provider-billed USD is shown only when provider-billed totals exist and is kept separate from catalogue estimates, which are explicitly marked **not spend**. Unknown is shown as Unknown, not zero.

No raw session, workspace, entry or provider response identifier, prompt-derived title, prompt text, transcript content, tool argument or credential is included. Safe display labels are shown as recorded; when only raw project or agent identifiers exist (attribution prefixes such as `Kurowire:agent:`/`Kurowire:grid:`, prefixed raw IDs or UUID/hex shapes), the report assigns deterministic report-local ordinal labels in that snapshot (`Project 1`, `Agent 1`, …) so distinct recorded groups stay separate without emitting the IDs. Genuine missing values remain `Unattributed`/`Unknown`. Literal safe labels are reserved before ordinal aliases are allocated: a real project or agent named `Project 1`/`Agent 1` stays distinct from a raw-ID alias (aliases skip taken names), and literal safe `Unknown`/`Unattributed` labels receive a distinct `(label)` display rather than merging with the reserved special buckets.

### Accounting rules

- The existing signed-in owner selection supplies current visible project and session workspaces and their live `SelectionAccess`/`SessionAccess`/owner answers. A move reassigns history; a rename does not split it. Missing project joins go to Unattributed. No guessed task/turn mapping.
- Roam 1.12.0 / Durable stores each model result in a `pi.assistant` entry (`model[0]`) and also accumulates `pi.usage`. The latter lacks daily boundaries. Session summaries, task reports, tool usage, compaction summaries, provider proxy and synthetic cost trials are not additional sources. A read-only bounded SQLite projection of visible `workers/<session>/store.sqlite` → `pi.harness.durable:entries` selects only model metadata and accounting fields. No content, session names or response IDs are returned. No caller-supplied path, session or home; no worker starts or model calls.
- Every physical entry belongs to one conversation and includes subagents once in that session; inherited transcripts and parent rollups are never added. Count successful final results (`stop`, `length`, `toolUse`) at request start in ms. Deduplicate provider response IDs per session within the snapshot, latest final wins. Without one, physical entries are the only identity. Requests are answered model calls, not user turns, retries or all network attempts; errors, aborted/deferred attempts and missing records can still incur charges.
- pi-ai input is uncached. Add output, cache read and cache write once; reasoning and long-retention writes are subsets. Prefer a reported total when components disagree. All-zero/missing token reports are unmetered; zero cache values can also be provider defaults. Only `cost.totalFromProvider === true` means provider-billed USD; other positive totals are catalogue estimates. A zero estimate is indistinguishable from missing prices. Never extrapolate or sum estimates into billed spend.
- Coverage is always partial: visible local sessions only. The reader distinguishes genuinely missing worker stores (`missing`), invalid SQLite or incompatible/missing schema (`incompatible`), and unreadable filesystem/SQLite failures (`unreadable`); authorization or bounded-reader limit failures refuse the whole report rather than producing partial coverage. Archived, deleted, remote, inaccessible or incompatible stores and non-session activity may be absent. Counters cover the reader's bounded 90-day accounting slice, not an unlimited store inventory; empty stores need not mean zero spend. This is not an invoice or proof of delivery, acceptance or outcome.

The shipped component serves no legacy `Dashboard.usage` RPC, row selection payload, snapshot schema or query/attempt/task helpers. `Report.report` is its only remote method and aggregate output is the only externally accessible Usage result.

## Optional signed artifact and activation

The production publisher (`updates/scripts/publish.mjs`) appends the explicit [Usage artifact](usage-proof/artifact.mjs) descriptor to the signed catalog alongside the ordinary components and Kurowire. **Catalog presence does not install or activate Usage.** `select(manifest, {})` excludes it; default grants are unchanged, and neither Home nor assistant/Kurowire permissions authorize a report.

The 0.1.5 artifact allowlist contains 13 plugin files: the Usage view, interactive report renderer, aggregate RPC/access/reader and CSS. It contains no legacy `Dashboard` RPC or row payload, no snapshot/query/attempt/task modules, no scheduler, daemon or unattended collector, and no collector authority.

Activation requires the Stage A host prerequisites (runtime marker/protocol and controller/install/release prerequisites) and the signed selector `manolo.usage: ["usage-read-v1"]`, which translates to the artifact's exact `usage-read` capability. The controller rejects extra scopes and `manolo.assistant` coexistence. The exact interactive call from a live signed owner session is:

```js
const exporter = await ownerClient.get(Report, {}, ctx);
const result = await exporter.report(ctx); // { json, html } or { failure }
```

A failed report may return only `{ failure }`: `directory_limit` (bounded visible workspace selection), `scan_budget` (bounded accounting reader), `busy` (another read is running or draining), `deadline` (timed out with scope still verified), or `other` (report failed with scope still verified). The UI maps these to static messages. Admission still requires a signed owner, and access is rechecked before a category is returned. Denied, revoked, or uncertain requests get no category. No partial totals, counts, identifiers, paths, or raw errors accompany a diagnosis. Refresh starts a new read using the same limits and guards.

The Usage page uses the authenticated `Report` hold and the same owner/sign-in/session guards; loss of owner access clears the view and any diagnosis. A real signed channel must publish this approved artifact; no publication, policy edit, install or schedule occurs in this candidate.

## Home operator activation and recovery (interactive only)

These steps assume the separately reviewed Stage A runtime/controller is present and a signed release catalog containing the approved `manolo.usage` 0.1.5 descriptor is available. **Do not add the selector before that catalog/release exists**: Stage A host support alone does not publish, download or install Usage, and a policy naming a component absent from the signed release fails selection. Do not change any other component's grant or pin other than the explicit Usage selector step below.

1. **Pin the active verified release first.** With the current active release healthy, use a pinned policy at that exact active release digest and leave `manolo.usage` absent from `grants`; apply/confirm status matches the pin. The catalog may already advertise Usage, but without the selector it stays uninstalled and Home/Kurowire bytes are unchanged.
2. **Preflight only.** Run `manolo-update usage-check` with that pin. Require `ok: true`, `action: "add"`, `selector: "usage-read-v1"`, `candidate.digest` equal to the pinned digest, and candidate versions showing only the expected existing components plus `manolo.usage` 0.1.5. If action, digest or versions differ, stop; a preview is not permission.
3. **Add on a running home.** After separate approval, add exactly `manolo.usage: ["usage-read-v1"]` to the pinned policy. Run `manolo-update check` then `apply` (or let the controller's normal timer apply). Require the active receipt digest to remain the pin, expected components including unchanged Kurowire 0.16.4 and Usage 0.1.5, successful health probes, and owner browser access at `/?app=manolo.usage.report`. Usage has no background collector.
4. **Failed addition recovery.** If apply fails, or health/policy rechecks fail, **revert the selector to the previous baseline policy (without `manolo.usage`) while keeping the same pin before restarting the home**. Do not restart with the failed selector still enabled and do not hand-edit installed files or receipts. Verify the controller has restored/reported the baseline selection and healthy components; investigate, and retry only after separate approval.
5. **Removal is cold and pinned only.** While Usage is installed, a running controller refuses policy removal (`Usage still active: stop the home before changing policy; restart pinned`). Stop the entire home process, retain the pinned digest, remove only `manolo.usage` from grants, then start the home pinned. Startup removes Usage before plugin discovery and verifies retained bytes, health and policy before committing the smaller receipt. Never hot-remove the selector, manually reinsert old plugin files, or replay interrupted removal backwards. After it commits, normal channel updates may resume.

Classification: production Usage artifact changes (`assistant/usage-proof/**`) and catalog changes (`updates/scripts/publish.mjs`) are capability-canary inputs; host-only Stage A files select the home image without a capability release, and docs/Usage specs without those paths do not trigger one.

## Verification

From a checkout with the Stage B changes (and local Stage A host overlays where needed for signed packaging tests):

- `node --import @earendil-works/pi-roam/v1/testing/register --test assistant/usage-report.spec.mjs assistant/usage-proof.browser.mjs` exercises the 0.1.5 production artifact descriptor/select behavior, authorized and denied `Report.report`, raw-ID sanitization, both bounded failure categories and recovery, and sign-out while a failed read is settling.
- `node --import @earendil-works/pi-roam/v1/testing/register --test assistant/usage-*.spec.mjs` runs the existing reader, authorization, attribution, attempt, task and query specs.
- `node --test updates/usage-install.test.mjs` is the Stage A host-only signed controller/install test; it does not depend on this document's browser fixture.

The reader keeps one slot per plugin instance from before discovery through final authorization and reader exit, no queue or cached snapshots. Oversized directory windows, >100,000 raw entries, >128 MiB entry records or a 15-second deadline fail the whole report. The reader uses connection-local SQLite limits, no mmap and bounded page cache; optional Today/grid/attempt evidence may become unknown. Revalidate before any Roam upgrade. No publication or deployment is configured by these tests.
