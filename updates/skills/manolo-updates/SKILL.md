---
name: manolo-updates
description: Check or refresh this home's signed Manolo updates, test a feature branch, or explain CI, canary, stable and GitOps deployment to agent pods.
---

# Manolo updates

First identify the requested scope: **test a branch**, **update this home**, or **publish to a fleet**. If unclear, ask before changing anything. A request for instructions is not permission to publish, approve, change policy, restart pods or install software. Follow repository rules. Never request signing keys, share credentials or inspect another home's data. Give the operator a plan for actions outside your authority.

## Choose the delivery path

| Change | What must ship | What actually activates it |
| --- | --- | --- |
| Plugin UI, tools or skill | Signed capability set | Running home updater selects granted components on its configured channel |
| Roam, dependencies, home startup, proxy or updater | Home image | Reviewed GitOps digest change replaces home pods |
| Login, routing, gateway-injected browser code | Gateway image | Reviewed gateway digest change, not a home update |
| Helm template or new mount | New chart version | Reviewed chart reference and values in GitOps |
| Existing per-home channel, pin or grants | Private deployment values, not a plugin build | Projected policy and next poll when updates are enabled |

Mixed change? Track each path separately. `publish` and `capabilities` both depend on `check`, **not on each other**. If the plugin needs new host support, stage compatible prerequisites first; don't assume an image deploys before an automatic canary. Check `.github/workflows/ci.yaml`, `docs/deployment.md` and `docs/capabilities.md` in the reviewed Manolo checkout for current details.

## Test a branch without publishing

1. Record branch, full commit and working-tree changes (`git status -sb`, `git rev-parse HEAD`, `git diff --stat origin/main...HEAD`). Use a clean, separate worktree for the exact revision, e.g. `git worktree add --detach ../manolo-preview <reviewed-sha>`; uncommitted changes are not included. Check existing branches and PRs before proposing new work. Never copy a branch into a running home's plugin or skill directories.
2. From that checkout use disposable identities, temporary storage and synthetic inputs. Run `mise exec -- npm ci --include=dev --ignore-scripts`, then `mise exec -- npm run check`. Report environment failures. `mise exec -- npm run check -- --ci` is narrower: only controls and question from the Roam journeys. For assistant UI also run `mise exec -- node assistant/browser.mjs` and `mise exec -- node --test assistant/clipboard.browser.mjs` where available. Confirm the destination and delivery, not just a preview. No live model or external actions.
3. For an installed-release rehearsal, build the branch's **local** home image and use the disposable registry and keys in `scripts/check-release.sh`. The release smoke test installs `manolo.home` and `manolo-updates`, not `manolo.assistant`. For example:

```sh
docker build --target home -t manolo-home:check .
docker build --target gateway -t manolo-gateway:check .
bash scripts/check-image.sh
mise exec -- bash scripts/check-release.sh
```

4. A branch push alone doesn't trigger this workflow. A PR targeting `main` runs **Manolo → check**: locked npm install, CI subset, both Docker builds, image and release smoke tests. A manual run on a branch with all publication inputs off is check-only under the reviewed workflow. Neither publishes a branch. There is no `manolo-update` branch selector. Stop here for a preview. A live branch trial requires a separately approved isolated environment, not a grant or pin bypass.

## Check or update this home

Run on **This device**, not on an SSH target. `manolo-update status` reports channel, active digest, installed versions, previous release and last outcome. `manolo-update check` validates the configured candidate without applying it. Compare the **specific component version** in both maps, not just the release SHA. A successful receipt can omit an ungranted component.

Only when explicitly asked to install the configured release on this home, run `manolo-update apply`, then `manolo-update status`. No CLI flag changes home, channel, registry or pin. If rejected, report why and stop. Never edit policy, release files or keys. Check `node /opt/manolo/node_modules/@earendil-works/pi-roam/dist/pi-roam.js --pi default plugin list` for the version and repeat with `--json` for switch, state and duplicate sources; a local copy can differ from or collide with the signed selection. Save drafts before reloading the tab. Check a fresh browser's asset version and actual behavior, or a new conversation for skill discovery. A hard refresh cannot install missing code.

## CI dispatch reference

In **Actions → Manolo → Run workflow**, select the intended ref. Set only the inputs for the approved operation. A release dispatch can affect live followers.

| Intent | Ref | `release` | `canaryDigest` | `images` | `publishChart` |
| --- | --- | --- | --- | --- | --- |
| Branch checks only | Reviewed branch | `none` | blank | `none` | false |
| Sign new canary | `main` | `canary` | blank | `none` | false |
| Promote tested set | `main` | `stable` | Full tested canary digest | `none` | false |
| Publish runtime | `main` | `none` | blank | `home`, `gateway` or `both` | false |
| Publish chart | `main` | `none` | blank | `none` | true |

For automatic publication on a push to `main`, check the workflow's `changes` step:

- `home/plugin/`, `household/plugin/`, `decisions/plugin/`, `assistant/plugin/`, `identity/admin/`, `updates/skills/` and `updates/scripts/publish.mjs` select canary, subject to the release gate.
- `Dockerfile`, `.dockerignore`, `package.json` and `package-lock.json` select both images.
- Home only: `runtime/{home,owner-name}.mjs`, `ops/proxy.mjs`, `updates/{controller,install,oci,release,request}.mjs`.
- Gateway only: `scripts/gateway-files.txt` and the exact paths it lists (including the WhatsApp modules). Other paths may run checks without triggering publication. Confirm the Dockerfile actually packages any new runtime input before requesting a rebuild.

## Publish a signed update to eligible homes

These are operator instructions, not authorization. **Before merging**, identify canary followers: a qualifying merge can update them automatically.

1. Bump each changed plugin's `plugin.json` version, or the skill's catalog version in `updates/scripts/publish.mjs`. Never reuse a published version for different bytes or metadata. Review the entire signed combination, required grants, compatibility, tests and rollback target.
2. Verify protected `main`, GHCR package permissions, `MANOLO_RELEASES_ENABLED=true`, separate `manolo-canary` and `manolo-stable` signing environments, stable reviewers and the stable environment's `MANOLO_CANARY_PUBLIC_KEY`. Check updater-enabled home images, trusted public keys, registry access and policy mounts. Do not expose secret values.
3. After reviewed merge, inspect the **push to main** run for the exact SHA. Catalog, skill and tracked plugin changes trigger `capabilities` after `check`. A green `check` with a skipped or failed publisher isn't a release. For first publication or a deliberate new canary, use **Actions → Manolo → Run workflow → main**, `release=canary`. Leave `images=none` and `publishChart=false` unless independently intended. Don't dispatch a duplicate if the push already published.
4. Copy the `canary: sha256:…` **release manifest digest** from the run summary. On an authorized disposable canary verify that digest, component versions, upgrade from existing state, loaded source and changed behavior. Stop on mismatch. A tag, commit, image digest or individual plugin digest is not the promotion input.
5. For approved fleet promotion run the same workflow on `main` with `release=stable` and `canaryDigest=<full tested sha256:…>`. Review the digest at the stable approval gate. Promotion verifies and re-signs the tested artifacts without rebuilding them. Record the **new stable release digest** and its source canary; compare stable homes against the stable digest, not the canary digest.
6. Count eligible homes by channel and grants. Stable publication reaches **stable followers only**; canaries follow canary, pinned homes stay pinned, disabled updaters do not poll. Explicit grants replace defaults. For example `manolo.assistant: [assistant]` must be present alongside other desired grants. A grant change is separate operator review, never a workaround. Allow projection and the next poll (default 300 seconds). No blanket restart or cross-home `apply`.

## Roll out runtime images or a chart

1. Inspect the main push's changed-path filters and `publish` job. Shared Docker/package inputs select both images; only listed runtime and gateway files select their respective image. For missing outputs or an intentional rebuild, dispatch on `main` with `images=home`, `gateway` or `both`; keep `release=none`. For a chart, bump `helm/manolo/Chart.yaml` to an unused version and dispatch `publishChart=true`. Chart publication isn't automatic.
2. Match the GHCR repository digests in the run summary to the reviewed SHA. In `home-ops`, prepare a separately approved change under `kubernetes/apps/ai/manolo/` to `images.home.digest` for all home pods, `images.gateway.digest` for the gateway, or the published chart reference and required values. Render the published chart and both Kustomizations per the operator guide. Publishing alone doesn't update Flux. Treat the GitOps merge as deployment; plan disruption and preserve one writer per home PVC.
3. Have the authorized operator verify Flux reconciliation, running image IDs against the intended platform digests, readiness, PVC bindings and protected HTTP/WebSocket routing using disposable test accounts. An image rollout does not replace signed capability verification.

## Evidence and recovery

Report commit, CI run and job outcomes, artifact digests, intended versus observed versions, verified count / eligible count, exceptions and next action. Use authorized aggregate metrics or owner-provided receipts; version metrics alone don't attest a digest. Mark inaccessible homes **unverified**. Keep tests, publication, activation and browser verification separate.

Stop promotion on failures. Only on explicit local rollback request, check for a previous permitted set and no pin, run `manolo-update rollback`, then verify status and behavior. Rollback consumes the slot and quarantines the displaced digest. For fleet recovery the operator can promote a known-good canary with a newer stable sequence, or revert reviewed GitOps pins for runtime changes. Never rewind channel history. Code rollback does not undo data changes or external effects.
