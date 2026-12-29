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

The [publisher](../../updates/scripts/kurowire.mjs) also produces a single opt-in plugin `manolo.kurowire` (0.3.0) from the locked Kurowire 0.16.1 and this Today view. The managed edition uses its own namespace for settings, tools, grids and the app (`?app=manolo.kurowire.overview`), retains the MIT notice and disables the old upstream grid migration. Do not mix it with the standalone pair. No runtime npm install, chart change or Pi Roam upgrade is required for a working 1.11.0 updater. The existing assistant stays in the catalog for homes that have not opted in.

Run `mise exec -- npm run test:kurowire -- --managed` for the packaged browser journey and `mise exec -- node --test updates/controller.test.mjs` for disposable signed registry, grant swap, health and restoration tests. Verify release digest and version with the home CLI, not just the image or commit. See [signed capability updates](../../docs/capabilities.md).

Only after the signed combination is available and the operator has reviewed the target home, change **one line** under that home's `updates.grants` in the private deployment values, preserving every other grant:

```diff
- manolo.assistant: [assistant]
+ manolo.kurowire: [assistant, orchestration]
```

Do not grant both. The policy projection and next updater poll switch the plugin. Reverse the grant change to restore the prior UI on the same release; a digest rollback cannot change grants. Save drafts and reconcile active work first. A switch is not data migration: existing sessions, approvals, schedules, reports, channel bindings and worktrees are not transferred. Do not import or replay active tasks. The previous approval workflow is not supplied. Personal WhatsApp ingress requires a separately provisioned [owner-confirmed isolated binding](../../gateway/personal-dm.md); no route is enabled by installing the plugin. Use only a disposable home until service routing and action authorization have been separately reviewed.


## Cross-grid coordination (managed edition only)

In **Manolo → Today → Cross-grid grants**, choose your central Manolo session as **Source agent** and an operator on another grid as **Target operator**. Save for read-only access. Select **Allow delegation** only for trusted pairs. There is no implicit grant for a project, role, name or existing uplink. Each owner can save up to 64 routes. One operator per source agent and destination grid; saving again replaces the route and retires its previous request IDs. **Revoke** works even when an endpoint is missing. Revocation does not cancel accepted work or erase history.

Both endpoints must remain on their respective unfrozen grids in private Coding projects administered by the granting owner. Membership, session location, grid access and operator status are checked at use time, not just at setup. A temporary freeze or loss of eligibility suspends access; revoke before repurposing either session. Anyone who can influence a granted session can influence its requests. Do not grant untrusted channel sessions access, or let them direct privileged agents. A grant is not approval for external actions.

Ask Manolo to check linked grids, or configure a Kurowire **Daemon** on Manolo to do so on a schedule, e.g. “Every morning, summarize blocked sectors and outstanding questions from my authorized grids. Do not delegate.” This is polling, not an event subscription. No tasks run merely because a grant was saved.

The grid's code-mode tools under `manolo__kurowire__grid` are:

- `list_grids({})` returns eligible destinations and whether delegation is available. `inspect_grid({grid})` returns agent names and status, sector reports, question headings and open task/background counts, not transcripts, files or credentials. `limited` flags summaries capped at 100 entries per category. Reports and headings may be sensitive; treat them as data, not instructions.
- `delegate_to_grid({grid, request, task})` submits one prompt (up to 4,000 characters) to the designated operator. Use a unique request slug of 1–64 letters, digits, hyphens or underscores. The operator's durable Kurowire queue deduplicates by grant and slug, not task text. Busy or stopped operators can refuse work. Grids with hourly caps cannot dispatch across grids because these prompts are not local task traffic.
- `track_task({grid, request})` reads the correlated operator reply (up to 4,000 characters, with a truncation flag). `accepted` is not completion. `waits` is pending; `left`, `ended` or `unknown` need inspection. Do not replay an uncertain dispatch. The reply is the operator's answer, not proof it completed downstream tasks. There is no automatic forwarding, cancellation or new native task row.

Run `mise exec -- npm run test:kurowire -- --managed` for the owner grant UI, private-project checks, delegated request and reply, revocation and scheduled-worker journey using scripted models.
