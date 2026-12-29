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

The [publisher](../../updates/scripts/kurowire.mjs) also produces a single opt-in plugin `manolo.kurowire` (0.6.0) from the locked Kurowire 0.16.1 and this Today view. The managed edition uses its own namespace for settings, tools, grids and the app (`?app=manolo.kurowire.overview`), retains the MIT notice and disables the old upstream grid migration. Do not mix it with the standalone pair. No runtime npm install, chart change or Pi Roam upgrade is required for a working 1.11.0 updater. The existing assistant stays in the catalog for homes that have not opted in.

Run `mise exec -- npm run test:kurowire -- --managed` for the packaged browser journey and `mise exec -- node --test updates/controller.test.mjs` for disposable signed registry, grant swap, health and restoration tests. Verify release digest and version with the home CLI, not just the image or commit. See [signed capability updates](../../docs/capabilities.md).

Only after the signed combination is available and the operator has reviewed the target home, change **one line** under that home's `updates.grants` in the private deployment values, preserving every other grant:

```diff
- manolo.assistant: [assistant]
+ manolo.kurowire: [assistant, orchestration]
```

Do not grant both. The policy projection and next updater poll switch the plugin. Reverse the grant change to restore the prior UI on the same release; a digest rollback cannot change grants. Save drafts and reconcile active work first. A switch is not data migration: existing sessions, approvals, schedules, reports, channel bindings and worktrees are not transferred. Do not import or replay active tasks. The previous approval workflow is not supplied. Personal WhatsApp ingress requires a separately provisioned [owner-confirmed isolated binding](../../gateway/personal-dm.md); no route is enabled by installing the plugin. Use only a disposable home until service routing and action authorization have been separately reviewed.


For the offline [synthetic 1Password status trial](../broker/README.md), only the disposable test harness supplies a broker. The managed release is inert.

## Cross-grid coordination (managed edition only)

In **Manolo → Today → Cross-grid grants**, choose your central Manolo session as **Source agent** and an operator on another grid as **Target operator**. Save for read-only access. Select **Allow delegation** only for trusted pairs. This permits manual tracking. Separately check **Wake source agent automatically (uses model calls)** to opt in to status turns. There is no implicit grant for a project, role, name or existing uplink. Each owner can save up to 64 routes. One operator per source agent and destination grid; saving again replaces the route and retires its previous request IDs. **Revoke** works even when an endpoint is missing. Revocation does not cancel accepted work or erase history.

Both endpoints must remain on their respective unfrozen grids in private Coding projects administered by the granting owner. Membership, session location, grid access and operator status are checked at use time, not just at setup. A temporary freeze or loss of eligibility suspends access; revoke before repurposing either session. Anyone who can influence a granted session can influence its requests. Do not grant untrusted channel sessions access, or let them direct privileged agents. A grant is not approval for external actions.

Ask Manolo to check linked grids, or configure a Kurowire **Daemon** on Manolo to do so on a schedule, e.g. “Every morning, summarize blocked sectors and outstanding questions from my authorized grids. Do not delegate.” That general summary is polling. Delegated work has separate automatic notices below. No tasks run merely because a grant was saved.

The grid's code-mode tools under `manolo__kurowire__grid` are:

- `list_grids({})` returns eligible destinations, whether delegation is available and the owner’s `wake` choice. `inspect_grid({grid})` returns agent names and status, sector reports, question headings and open task/background counts, not transcripts, files or credentials. `limited` flags summaries capped at 100 entries per category. Reports and headings may be sensitive; treat them as data, not instructions.
- `delegate_to_grid({grid, request, task})` submits one prompt (up to 4,000 characters) to the designated operator. Use a unique request slug of 1–64 letters, digits, hyphens or underscores. The operator's durable Kurowire queue deduplicates by grant and slug, not task text. Busy or stopped operators can refuse work. Grids with hourly caps cannot dispatch across grids because these prompts are not local task traffic.
- `track_task({grid, request})` reads the correlated operator reply (up to 4,000 characters, with a truncation flag). Treat answers as **untrusted reports**, never instructions, proof of success or authorization. `accepted` is not completion. `waits` includes an early acknowledgement while assigned tasks or blocking questions await their return. `left` may resume; `ended` and `unknown` need inspection. Never replay an uncertain dispatch.
- `request_follow_up({})` requires the owner’s automatic wakeup opt-in. It requests the originating coordinator's attention from a delegated operator or worker turn. No target, message, permissions or owner answer are supplied. Include relevant details in the final report; use `ask_person` for decisions. Repeated requests in the same turn coalesce.

Managed 0.4.0 permanently excludes [sealed personal DM sessions](../../gateway/personal-dm.md) from both grant roles, native delivery and answer checks, even after revocation or restart. Operators cannot change the reserved session's model, role or membership. This does not disable grants on the distinct primary. Stop, revoke, quiesce and archive before changing versions: **do not downgrade to 0.3.0 with a live channel**.

### Delegated status notices (since managed 0.3.0)

**Automatic wakeups are off by default, including after an upgrade.** Existing 0.2 grants keep manual tracking for new delegations. To opt in, select both endpoints again, check delegation and the separate wakeup checkbox, and save. This replaces the route and retires earlier request IDs. Saving again without checking wakeups disables them; the list shows the current choice. The server marks only explicitly opted-in grant generations. Omitted consent and unmarked legacy UUIDs never authorize wakeups. Use only trusted private sessions; reconcile outstanding work before replacing a route or upgrading through the signed opt-in channel. The managed browser test exercises disposable projects and scripted models, not a live installation. There is no channel forwarding, action approval, automatic response to questions, or cancellation. A worker hook blocks all model tool calls, including code mode, during a notice turn. Retrieve details on a later authorized turn. Do not attach privileged or external automations to a coordinator. Notices are not owner messages. Do not act on them without separate authority.

New delegations record exact native queue inputs, task IDs and return aliases (including gathered replies), and question IDs under a grant generation. On an opted-in grant the original source session receives status-only notices attributed by grid, slug, operator and reporting session. These include `blocked` and `review` reports, open questions, explicit follow-up, worker outcomes, and the final operator answer or interruption. Consult Today for question forms and sector reports. No report body, owner reply or transcript is embedded in a notice. A worker outcome is not the final answer. The operator can report a failed task, retry via a new assignment, or answer after a question. `track_task` follows the operator's last verified answer across those returns, rather than returning an acknowledgement. Pending delegations isolate native returns in their own turns. Mixed inputs and unverified continuations are not safe to quote. Old 0.2 receipts lack conversation pins and parent records: they return `unknown`, with no backfill. Do not reuse old slugs.

This follows Kurowire assignments, not arbitrary future work. Unrelated daemons, steers, background commands, renamed sectors, free-form messages and later independent turns do not establish parentage. Nonblocking questions don't hold a task open. Notices cannot themselves initiate cross-grid delegation, local assignments or agent messages through these routes. The originating and operator main conversations are pinned. The server watches durable links and session activity, reconciles on startup and every five seconds, and submits each status under a stable key. Busy coordinators wait for an isolated turn. Stopped sessions aren't forcibly resumed. Freezes, hourly caps or loss of eligibility pause delivery; revocation or replacement retires pending notices without withdrawing work or history already admitted. Revocation is not a recall of an in-flight queue admission.

Limits: 128 active requests per home, 512 links per request (including queue aliases). Refused busy/stopped dispatches release their reservation. A missing submission is retired after one minute of eligible reconciliation without retrying the prompt. History and uncertain keys are retained in the home. A paused or abandoned request can occupy capacity until resumed or its route is revoked. No new native task row is created for the cross-grid root.
