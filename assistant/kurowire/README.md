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

## Managed canary build

The [publisher](../../updates/scripts/kurowire.mjs) also produces a single opt-in plugin `manolo.kurowire` (0.1.0) from the locked Kurowire 0.16.1 and this Today view. The managed edition uses its own namespace for settings, tools, grids and the app (`?app=manolo.kurowire.overview`), retains the MIT notice and disables the old upstream grid migration. Do not mix it with the standalone pair. No runtime npm install, chart change or Pi Roam upgrade is required for a working 1.11.0 updater. The existing assistant stays in the catalog for homes that have not opted in.

Run `mise exec -- npm run test:kurowire -- --managed` for the packaged browser journey and `mise exec -- node --test updates/controller.test.mjs` for disposable signed registry, grant swap, health and restoration tests. Verify release digest and version with the home CLI, not just the image or commit. See [signed capability updates](../../docs/capabilities.md).

Only after the signed combination is available and the operator has reviewed the target home, change **one line** under that home's `updates.grants` in the private deployment values, preserving every other grant:

```diff
- manolo.assistant: [assistant]
+ manolo.kurowire: [assistant, orchestration]
```

Do not grant both. The policy projection and next updater poll switch the plugin. Reverse the grant change to restore the prior UI on the same release; a digest rollback cannot change grants. Save drafts and reconcile active work first. A switch is not data migration: existing sessions, approvals, schedules, reports, channel bindings and worktrees are not transferred. Do not import or replay active tasks. Existing WhatsApp coordinator routing and the previous approval workflow are not supplied by this plugin. Use only a disposable home until service routing and action authorization have been separately reviewed.
