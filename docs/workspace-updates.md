# Workspace UI updates

Use this path to try a workspace UI change in Pepijn without replacing the worker process or rolling pods. For changes to worker code, see [in-place worker updates](worker-updates.md), including the legacy signed-stdin approval used when activating worker code and its UI together.

## Review a PR offline

On a pull request, the workspace preview job waits for **Tests** to pass, then uploads a short-lived, **unsigned** artifact named `workspace-preview-<Actions SHA>` containing `workspace.json`. For the Next.js preview, download `workspace-next-preview-<Actions SHA>` instead. Use the SHA of the tested Actions run (which can be a synthetic merge commit), not the PR head SHA.

From a **trusted checkout** with dependencies installed, download by Actions run ID and start the read-only fixture server:

```sh
preview=$(mktemp -d)
gh run download "$run_id" -R lanquarden/manolo -n "workspace-preview-$actions_sha" -D "$preview"
node tools/local-workspace-preview.mjs "$preview/workspace.json"
```

Open the printed loopback URL in a disposable browser profile with no real credentials. The preview serves only the bundle, pinned vendor assets, and empty fixtures; it does not proxy to any relay or worker. Use CI's browser tests for interactions that need a backend. The unsigned bundle is untrusted browser code and is not installable on Pepijn.

## Try the Next.js workspace spike locally

To build and run the alternate Next.js screen with local fixture workers, use
the loopback demo. From the repository root:

```sh
mise install
mise exec -- npm ci
mise exec -- npm --prefix web ci
mise exec -- npm --prefix web run lint
NEXT_TELEMETRY_DISABLED=1 mise exec -- npm --prefix web run typecheck
NEXT_TELEMETRY_DISABLED=1 mise exec -- npm --prefix web run build
MANOLO_NEXT_WORKSPACE_DIR="$PWD/web/out" mise exec -- npm run demo
```

Sign in at the printed URL with `owner` / `owner`, then open `/next-workspace/`
on that same origin. The relay serves the production static export; no Next.js
server is running. To exercise the built export in Chromium:

```sh
MANOLO_NEXT_WORKSPACE_DIR="$PWD/web/out" mise exec -- node --test test/next-workspace.test.mjs
```

This path serves an unsigned local build and is not a Pepijn preview. Use
[the signed Next.js preview](#preview-nextjs-on-pepijn) on the shared origin.

## Bootstrap once

Enable `inPlaceUpdates` on Pepijn in Helm and roll the relay and worker with the **same verified image digest** containing workspace update support. Set Helm `workspacePublicKey` to the trusted Ed25519 public key (the JWK `x` value) matching the main workspace job's `MANOLO_WORKSPACE_SIGNING_KEY` secret. Check that both workloads are ready on that digest with the intended key and that the baked workspace loads. Only the public key belongs in the workloads; keep the signing key out of the cluster and agent workspace.

## Apply a merged UI to Pepijn

After a merge to `main`, the **Workspace artifact (signed)** job signs and uploads `workspace-<full merged sha>`, also containing `workspace.json`. Tests run on the PR, not again on `main`. Signing runs even when CI [skips the image build](worker-updates.md#bootstrap-once) for a UI-only change. Require the **Tests** check before merging to `main`, and use PRs for all changes. A signed artifact is a candidate, not an instruction to apply it.

1. Use the **full merged SHA on upstream `main`**, not a PR head, an Actions PR merge SHA, a tag, or a moving ref. From a Manolo checkout on the **operator workstation** with GitHub artifact access and Kubernetes access to `manolo`, run:

   ```sh
   bash tools/preview-ui <full-merged-sha>
   ```

   The tool finds the successful workspace job for that exact SHA and applies its signed artifact to Pepijn. Keep Kubernetes credentials on the workstation; this is not an agent or CI task.
2. Check the selection in Pepijn:

   ```sh
   kubectl -n manolo exec deploy/manolo-pepijn -c worker -- manolo-update ui status
   ```

   An active turn is left untouched. Reload the browser manually to load the selection; let any active turn finish before reloading if you want to keep watching it. Smoke-test the change on Pepijn before considering promotion.
3. If the UI needs to be reverted, run the following and reload again:

   ```sh
   kubectl -n manolo exec deploy/manolo-pepijn -c worker -- manolo-update ui rollback
   ```

   UI rollback swaps the active and previous UI, or returns to the running worker revision's bundled UI when there is no previous preview. It is not a worker-code rollback.

**Compatibility is conservative:** the artifact must match the running worker's non-UI backend and dependencies exactly. A valid signature or a green CI run does not override this check. For a change that needs a different backend, dependency set, API, or schema, use the normal image rollout first. After the compatible baseline is running, retry the same merged SHA.

## Preview Next.js on Pepijn

The separate **Next workspace artifact (signed)** job publishes
`workspace-next-<full merged sha>` without blocking the legacy signing job.
The first preview needs a compatible
relay and worker rollout with Next artifact support; it does not work on an
older image. Leave `/` on the legacy workspace. From the operator workstation:

```sh
bash tools/preview-ui --next <full-merged-sha>
```

Open `/next-workspace/` on the same origin and send a small chat turn. To prove
this was a hot switch, compare pod UIDs and restart counts before activation,
after activation, and after `manolo-update ui rollback`. Verify that a turn
started on the legacy workspace before the switch still finishes; rollback
restores the previous selection and leaves the worker running. If the previous
selection was legacy, new visits to `/next-workspace/` no longer open the Next
preview. A reload is required to see the selected UI.

## Promote after testing

For a release, push a `v*` tag at the tested commit and wait for CI to publish the full image and report its digest. Keep the tested SHA and signed artifact before the Actions download expires. On the workstation, compare `jq -r '.manifest.revision' workspace.json` to the release tag's commit. Compare `jq -r '.manifest.bundleId' workspace.json` to Pepijn's `ui status`. Upload the **same file** to the intended GitHub Release (`gh release upload "$tag" workspace.json -R lanquarden/manolo`); do not rebuild or re-sign it. Merging does not create a release, and neither a merge nor a release automatically updates a worker.

## Give the agent the handoff skill

The repo includes [`manolo-self-update`](../.agents/skills/manolo-self-update/SKILL.md). If your agent does not discover it from its checkout, sign in as its owner and import it through [**Capabilities → Global context**](global-context.md). From a checkout that contains the skill, generate the single-file import:

```sh
jq -n --rawfile skill .agents/skills/manolo-self-update/SKILL.md \
  '{files: {".agents/skills/manolo-self-update/SKILL.md": $skill}}'
```

Paste the output into **Import JSON**, select **Import into draft**, review the draft, and **Save changes**. Start a new private turn to pick it up.
