# Local demo and tests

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
the `Secure` cookie attribute for plain HTTP on loopback. Use the
[deployment guide](deployment.md) for a shared instance.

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
reports and CI treats as a failure.
Integration tests use a local fake Telegram API and restart real processes
against their SQLite stores.

The [CI workflow](../.github/workflows/ci.yaml) runs the check list on PRs
before building the unsigned workspace preview. Backend image builds run separately;
ordinary pushes to `main` skip the build when image inputs haven't changed.
