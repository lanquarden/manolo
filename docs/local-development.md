# Legacy local demo and tests

The Pi Durable demo and tests are retained for offline development of this checkout. For the primary deployment target, see [stock Infinitary](deployment.md); this demo does not connect to it.

## Run the offline demo

From the repository root:

```sh
mise install
mise exec -- npm ci
mise exec -- npm --prefix web ci
NEXT_TELEMETRY_DISABLED=1 mise exec -- npm --prefix web run build
mise exec -- npm run demo
```

Open the printed URL and sign in as `owner` / `owner` (primary) or
`tester` / `tester` (canary). Sign out to switch accounts, or use separate
browser profiles to keep both open. Send a chat message to see the fixture
worker answer. Press Ctrl+C to stop the demo and remove its temporary state.

If npm reports an unsupported Node version, a system install may be taking
precedence. Prefix the `mise exec` commands with `MISE_ACTIVATE_AGGRESSIVE=1`
to put mise's toolchain first on `PATH`.

The demo starts a real relay and two Pi Durable workers with a deterministic
fixture model. It listens only on loopback and makes no model-provider or
Telegram requests. It uses `MANOLO_DEMO=1` for short passwords and disables
the `Secure` cookie attribute for plain HTTP on loopback. Do not expose the demo on a shared network.

## Package Next for standalone private chat

The [loopback Infinitary launcher](infinitary-worker.md#launch-local-browser-chat)
reads the image-style `workspace/bundled-next.json`. Use the export bundled
in a matching official Manolo image, or package it from a fresh trusted
checkout of the same Manolo revision. With Node 24, from that checkout:

```sh
npm ci
npm --prefix web ci
mkdir -p workspace
NEXT_TELEMETRY_DISABLED=1 node tools/build-bundled-next.mjs build web workspace/bundled-next.json "$(git rev-parse HEAD)"
```

The build writes `web/out`; do not run it alongside another build in the
same checkout. This packages a local UI for the standalone loopback origin.
It does not activate a signed workspace and is not the offline demo. Never
serve an unsigned preview or this standalone export on a shared origin.

## Run tests

```sh
mise exec -- npm run check
```

`npm run check` is the one list, and the
[CI workflow](../.github/workflows/ci.yaml) runs the same command. It covers
the documentation index (`scripts/check-docs.mjs`), the whole suite, and the
Next.js workspace's lint, typecheck and static export. `--list` prints the
steps, `--only docs,tests` runs a subset, and `--strict` - what CI uses - fails
a step that was skipped for a missing prerequisite. A failing step does not
cancel the rest, so one run reports every failure it can reach.

`npm test` runs the suite alone, which is what to use while iterating on one
test file. The `budget` step runs
[`scripts/check-prompt-budget.mjs`](../scripts/check-prompt-budget.mjs),
which reports the prompt budget of every composition offline; run it with `--json`
to read the numbers while changing a prompt. [`mise.toml`](../mise.toml) pins Node 24 and the Chrome headless
shell the workspace tests drive. `mise exec` puts both on the path and sets
`CHROMIUM_BIN`; without Chrome those cases skip, which `npm run check`
reports and CI treats as a failure. Integration tests use a local fake Telegram API and restart real
processes against their SQLite stores.

## Run the built workspace tests

The strict suite runs before it builds the web export. On pull requests three other **Tests** jobs
each build a demo export and exercise it in Chromium. `workspace` covers navigation, Tasks, Inbox and
the generated plan report. `freshness` and `evidence` measure real idle windows and response times on
separate runners. The unsigned preview waits for all four jobs.

To reproduce the browser jobs locally after `npm run check`, run them one at a time:

```sh
mise exec -- npm --prefix pilots/board ci
mise exec -- npm --prefix pilots/board run admission
mise exec -- npm --prefix pilots/board run dispatch:joined
mise exec -- npm --prefix pilots/board run dispatch:hold
MANOLO_TEST_BOARD_HOLD=1 timeout -k 5s 60s mise exec -- node --test --test-name-pattern='on real Board' test/board-dispatch.test.mjs
MANOLO_NEXT_WORKSPACE_DIR="$PWD/web/out" mise exec -- npm --prefix pilots/board run dispatch
MANOLO_NEXT_WORKSPACE_DIR="$PWD/web/out" mise exec -- npm --prefix pilots/board run inspection
MANOLO_NEXT_WORKSPACE_DIR="$PWD/web/out" mise exec -- npm --prefix pilots/board run e2e
evidence=$(mktemp -d)
mise exec -- npm --prefix pilots/board run plans -- --evidence "$evidence/plans.md"
MANOLO_PLAN_EVIDENCE_FILE="$evidence/plans.md" mise exec -- node scripts/check-workspace.mjs workspace
mise exec -- node scripts/check-workspace.mjs freshness
mise exec -- node scripts/check-workspace.mjs evidence
```

The [browser runner](../scripts/check-workspace.mjs) sets `MANOLO_NEXT_WORKSPACE_DIR` to `web/out`.
Unlike the default suite, these jobs fail on any skipped test. The `workspace` job then builds a
SHA-namespaced export for the packaging, bundled workspace and signed activation tests.

The [CI workflow](../.github/workflows/ci.yaml) runs the check list on PRs
before building and uploading the unsigned workspace preview. CI no longer publishes legacy images or signed workspace
artifacts and has no manual dispatch trigger. Docker and Next packaging remain available locally; pushes to `main` and
tags do not publish artifacts.
