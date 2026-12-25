# Usage · assistant 0.15.0

Open **Manolo → Usage**. Pick 7, 30 (default) or 90 days, inclusive UTC dates or a daily bar. The ranking is by recorded tokens, not price. Select a project and expand a model or session. **Refresh** takes another snapshot. No background collection.

[Desktop preview](usage-1180.png) · [Phone preview](usage-390.png) — disposable home, synthetic provider.

## Record audit and limits

- The existing signed-in owner selection supplies session workspace IDs and their **current** project parent IDs. A move reassigns history; a rename does not split it. The owner's `mailbox.workspace` in `manolo-tasks.sqlite` marks General, not a string match. Missing project joins go to Unattributed. Task dispatch uses fresh sessions in the target project. We show session IDs instead of titles derived from prompts. No guessed task/turn mapping.
- Roam 1.11.0 / Durable stores each model result in a `pi.assistant` entry (`model[0]`) and also accumulates `pi.usage`. The latter lacks daily boundaries. Session summaries, task reports, tool usage, compaction summaries, provider proxy and synthetic cost trials are **not** additional sources. A read-only local SQLite projection of `workers/<session>/store.sqlite` → `pi.harness.durable:entries` uses only model metadata and accounting fields. No content, session names or response IDs returned. No caller-supplied path, session or home. No worker starts or model calls for this read.
- Every physical entry belongs to one conversation: include subagents in their session; never walk inherited transcripts or add parent rollups. Count successful final results (`stop`, `length`, `toolUse`) at request start in ms. Deduplicate provider response IDs per session within the snapshot, latest final wins. Without one, physical entries are the only identity. A new successful provider ID is a new answer. Requests are **answered model calls**, not user turns, retries or all network attempts. Errors, aborted/deferred attempts and missing records can still incur charges.
- pi-ai input is uncached. Add output, cache read and cache write once; reasoning and long-retention writes are subsets. Prefer a reported total when components disagree. All-zero/missing token reports are unmetered; zero cache values can also be provider defaults. Only `cost.totalFromProvider === true` means provider-billed USD; other positive totals are catalog estimates. A zero estimate is indistinguishable from missing prices. Never extrapolate or sum estimates into billed spend.
- Coverage is always partial: visible local sessions only. Archived, deleted, remote, inaccessible or incompatible stores and non-session activity may be absent. Snapshot counters cover the whole lookback (invalid timestamps cannot be dated). Unreadable stores count against coverage; empty stores need not mean zero spend. Not an invoice.

## Verification and release gates

Run `mise exec -- node --test assistant/usage.spec.mjs assistant/channels.spec.mjs assistant/clipboard.browser.mjs`. Set `USAGE_PREVIEW=1` for the browser test to regenerate both previews. It uses a local scripted endpoint, temporary home and Chromium.

Ship server and web together (Dashboard v2) through the existing signed assistant release process; reload clients. No schema migration, new grants or routing changes. Before rollout verify the pinned internal storage layout, owner access and read-only local store availability in a disposable canary. Benchmark representative histories: date filters reuse a 90-day aggregate but the on-demand read scans each session's entry table synchronously and is not a cheap indexed range query. Revalidate before any Roam upgrade. Roll back with the previous signed assistant bundle.
