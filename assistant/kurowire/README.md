# Manolo

This standalone replacement build is for **new disposable homes**. It uses the same Manolo app ID and Orbit renderer but includes no Manolo scheduler, task database, worker tools or dispatcher. Kurowire 0.16.1 is the only orchestration engine. Never overlay this pair on a live installation or point it at existing tasks.

## Local example

From the repository root with the documented [trial tools](../../docs/roam-results.md):

```sh
mise exec -- npm ci --include=dev --ignore-scripts
mise exec -- npm run build:kurowire -- .check/fresh-pair
mise exec -- npm run test:kurowire
```

The build refuses any existing output directory. Both Kurowire and the bundler are pinned development dependencies, not runtime image dependencies. The test assembles a separate disposable pair, starts stock Roam and opens Today in Chromium. Two private grids share one Orbit: a Lead linked to an Analyst, and a separate personal Assistant. A third grid in a shared project is excluded. Choose Lead, ask for a letter count and answer the Analyst's punctuation question on Today. The test checks a frozen grid, duplicate refusal, one completed delegated task and one Orbit after reload. Only scripted models and a temporary owner are used.

Today lists accessible grids in private Coding projects administered by the signed-in home owner. Open a grid to manage links, roles, sectors and schedules. Messages go to the explicitly selected session, not a second coordinator. The registered Kurowire question form handles answers. A question is not an approval to use external services. Do not retry an uncertain submission without checking the transcript.

The single Orbit groups activity, not individuals. Questions take precedence over busy work. Active includes open assignments and running background work, not only live model calls. Sector blockers and reviews are counted separately from agents. Closed questions and superseded reports are ignored. Counts are rebuilt from live Roam holds. No browser task ledger is persisted.

## Cutover boundary

The existing signed release path still targets the previous assistant. It cannot ship the nested Kurowire package with its current flat file allowlist. Do not bypass it. A production migration needs reviewed packaging, health checks, action-specific approval enforcement, channel and service routing, and reconciliation of outstanding tasks and receipts without re-submission. Never run both dispatchers or import active sessions into sectors. A grid can change a session's folder and messaging. No production migration is part of this test.
