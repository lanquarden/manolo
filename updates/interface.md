# U1 plugin updates: integration interface

This is the offline trial. For the home supervisor, CLI and signed OCI artifacts, use [Capability releases](../docs/capabilities.md).

This directory is a standalone, offline-verifiable implementation of U1. It uses one base shopping fixture plus
version deltas, generates release bundles and a registry in a temporary directory, and applies updates only through
stock Roam 1.11.0 plugin controls.

## Layout

```text
fixture/shopping/       one base shopping plugin (contract API v1, storage schema v1)
scripts/build-releases.mjs
                        materializes 1.0.0, 2.0.0, 2.1.0 (runtime regression),
                        2.2.0-broken and 3.0.0-incompatible and their registry
updater/registry.mjs    canonical artifact/file hashes, dependency closure, compatibility
updater/homes.mjs       fixed `pi-roam` controls, atomic active-source swap, stock read-back
updater/service.mjs     restricted owner-bound HTTP updater (loopback only)
operator-plugin/        `manolo.updates` Roam owner UI (desktop/phone)
harness/run.sh, proof.mjs
                        offline real stock homes + canary verification
```

## Build release artifacts (no committed duplicate trees)

```bash
ROAM_NODE=$(readlink -f node_modules/node-linux-x64/bin/node)
$ROAM_NODE updates/scripts/build-releases.mjs --out /tmp/manolo-releases
```

This writes `/tmp/manolo-releases/releases/<id>/` and `/tmp/manolo-releases/release-registry.json`. The registry records
each artifact digest, every file hash, the pinned `@earendil-works/pi-roam` host version `1.11.0` plus bundled-file
closure, API/storage versions, capabilities, diffs, tests and rollback version. The fixture has no external runtime
npm dependencies; the host and all bundled files are hash-pinned. Re-run this command after editing a fixture or delta.

## Run the updater

Write a config naming operator-owned release paths, state, and one or more homes:

```json
{
  "releasesDir": "/tmp/manolo-releases/releases",
  "registryPath": "/tmp/manolo-releases/release-registry.json",
  "stateDir": "/tmp/manolo-updater-state",
  "roam": {
    "node": "/path/to/node",
    "cli": "/path/to/@earendil-works/pi-roam/dist/pi-roam.js",
    "version": "1.11.0"
  },
  "pluginName": "manolo.household",
  "supported": { "apiVersions": [1], "storageVersions": [1] },
  "homes": {
    "canary": {
      "piDir": "/srv/pi/canary/pi",
      "activeSourceDir": "/srv/pi/canary/active/shopping",
      "token": "<random canary token>",
      "role": "canary"
    },
    "validation": {
      "piDir": "/srv/pi/validation/pi",
      "activeSourceDir": "/srv/pi/validation/active/shopping",
      "token": "<random validation token>",
      "role": "validation"
    }
  }
}
```

```bash
ROAM_NODE=$(readlink -f node_modules/node-linux-x64/bin/node)
$ROAM_NODE updates/updater/service.mjs --config /path/to/updater.json --port 0
```

- `activeSourceDir` is a fixed folder source path that stock `pi-roam plugin install <activeSourceDir> --yes` added
  once. The updater atomically swaps its contents from an immutable release directory and calls stock `pi-roam apply`;
  it never runs arbitrary shell, edits Roam tables, or accepts a source/path from a request. It invokes only the fixed
  `pi-roam` binary with `plugin install`, `apply`, `plugin list` and `plugin sources`.
- `POST /validate {releaseId}` verifies artifact/closure/compatibility, stages on the disposable `validation` home and
  requires stock `apply` to reach `state: loaded` with the requested manifest version. Broken builds fail there while
  the old web bundle remains running.
- `POST /approve {releaseId, artifactDigest, targetHome}` is bound to the bearer token's home and accepts only exact
  registered digests, compatible releases and passed validation. It returns a one-use approval id.
- `POST /apply {approvalId}` re-verifies the artifact from disk before touching the home, applies, and records both
  requested and stock-observed running versions. A changed artifact is refused before activation. On failure it
  restores the previous active source and attempts a stock re-apply of the previous version.
- `POST /rollback {releaseId, artifactDigest, targetHome}` accepts only the recorded rollback target with exact digest
  and target, stages/applies it and verifies the running version.
- `GET /status` returns release cards, running/last-good/rollback versions, pending approval and receipts.
- All endpoints require a home token. A request naming another home is refused (`403`); missing/unknown tokens get
  `401`. State and approval records persist in `stateDir/state.json` (mode `0600`).

## Install the operator UI

Copy `operator-plugin/` into the canary home's own plugin folder, for example
`<piDir>/plugins/manolo-updates/`, and write its updater binding file:

```json
{ "url": "http://127.0.0.1:<updater-port>", "home": "canary", "token": "<random canary token>" }
```

Point the canary server at it with `MANOLO_UPDATER_FILE=/path/to/updater.json` (defaults to `/pilot-updater.json`).
The operator server facet uses `admitOwner`, so Roam owner admission is required; it only proxies to the restricted
updater. Open `/?app=manolo.updates.dashboard` on desktop or phone. The dashboard shows target home, running/last-good
and rollback versions, release diff, capabilities, tests, validation lines, required restart, approval/apply controls,
rollback, and receipts.

The shopping plugin reads its household-service credential from `MANOLO_MEMBER_FILE` (default
`/pilot-member.json`: `{ "url": "...", "token": "..." }`). The household service is the pilot's existing service; this
directory only updates the Roam plugin.

## Verify

Prerequisites: Linux x64, `bwrap`, `chrome-headless-shell` (or `CHROMIUM_BIN`), and a fresh checkout with only
`node_modules` containing the pinned `@earendil-works/pi-roam` 1.11.0, `node-linux-x64` and `playwright-core`.

```bash
bash updates/harness/run.sh
```

The harness runs offline in bubblewrap with three disposable real stock Roam 1.11.0 homes (validation, canary, pinned)
and the pilot household service. It verifies release cards, changed-artifact refusal, validation on a disposable home,
2.0.0 canary apply with an already-open page and new phone session preserving list state, pinned home staying 1.0.0,
broken build keeping last-good code, runtime-regression 2.1.0 activation and phone rollback to 2.0.0, incompatible
storage migration refusal, owner/target binding, and recorded requested/running versions. It prints nine `PASS` lines.

## Boundaries and tradeoffs

- Plugin-only changes hot-apply live; no base-image rebuild or pod edit is used, and no restart was needed in the
  pinned 1.11.0 flow. Stock reports "restart needed" only for base changes, which this updater does not manage.
- The updater's post-apply verification uses stock controls (loaded state and running manifest version), not a full
  browser assertion; a runtime regression can therefore activate and is recovered by the owner's rollback, as the
  harness demonstrates. Validation is only as strong as the disposable-home apply/load check and metadata checks.
- Rollback uses the recorded previous good release; it is not a schema downgrade mechanism. Incompatible storage
  migrations are refused before activation and are out of scope for automatic rollback.
- The operator plugin is trusted server code in the canary home; it has no arbitrary shell or path input. Keep the
  updater token and release store operator-owned and do not expose the updater directly to browsers.
- The offline harness uses one shared network namespace inside bubblewrap with separate disposable home directories
  and loopback ports; it is not a production isolation or deployment test.
