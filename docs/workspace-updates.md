# Workspace UI updates

The production image includes the Next.js workspace. After sign-in, the relay serves it directly at `/`; the gateway does not need a redirect or rewrite. A new image starts with its bundled Next workspace unless a compatible signed Next override is selected. No artifact activation is needed to serve the bundled UI.

Use a signed Next artifact to try a compatible UI change in Pepijn without replacing the worker process or rolling pods. The legacy renderer and protocol remain for backwards compatibility, including source checkouts without a bundled Next export. Legacy UI selections do not override the production image's bundled Next workspace. For changes to worker code or the legacy signed-stdin approval flow, see [in-place worker updates](worker-updates.md).

## Review a PR offline

On a pull request, **Workspace preview (unsigned)** waits for **Tests** to pass, then uploads short-lived, unsigned artifacts. Use `workspace-next-preview-<Actions SHA>` for Next or `workspace-preview-<Actions SHA>` for the legacy UI. Both contain `workspace.json`. Use the SHA of the tested Actions run (which can be a synthetic merge commit), not the PR head SHA.

From a **trusted checkout** with dependencies installed, download by Actions run ID and start the read-only fixture server:

```sh
preview=$(mktemp -d)
gh run download "$run_id" -R lanquarden/manolo -n "workspace-next-preview-$actions_sha" -D "$preview"
node tools/local-workspace-preview.mjs "$preview/workspace.json"
```

Open the printed loopback URL in a disposable browser profile with no real credentials. The preview serves only the bundle, pinned vendor assets, and empty fixtures; it does not proxy to any relay or worker. Use CI's browser tests for interactions that need a backend. The unsigned bundle is untrusted browser code and is not installable on Pepijn.

## Try the Next.js workspace locally

The loopback demo from a source checkout can still serve Next at `/next-workspace/` alongside the legacy UI. From the repository root:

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
on that same origin. The relay serves the demo static export; no Next.js
server is running. To exercise the built export in Chromium:

```sh
MANOLO_NEXT_WORKSPACE_DIR="$PWD/web/out" mise exec -- node --test test/next-workspace.test.mjs
```

This path serves an unsigned local build and is not a Pepijn preview. Use
[a signed Next artifact](#apply-a-merged-ui-to-pepijn) on the shared origin.

## Bootstrap once

To enable signed hot updates, set `inPlaceUpdates` on Pepijn in Helm and set `workspacePublicKey` to the trusted Ed25519 public key (the JWK `x` value) matching the `MANOLO_WORKSPACE_SIGNING_KEY` CI secret. Roll the relay and worker on the **same verified image digest** with Next workspace support. Once both are ready on that digest, sign in and verify the bundled workspace at `/` without activating an artifact. Only the public key belongs in the workloads; keep the private signing key out of the cluster and agent workspace.

## Apply a merged UI to Pepijn

After a merge to `main`, **Next workspace artifact (signed)** signs and uploads `workspace-next-<full merged sha>` containing `workspace.json`. This job runs independently of **Image** and the legacy signing job. Require **Tests** on the PR before merging; those tests do not run again on `main`. A signed artifact is a candidate, not an instruction to apply it.

1. Use the **full merged SHA on upstream `main`**, not a PR head, an Actions PR merge SHA, a tag, or a moving ref. From a Manolo checkout on the **operator workstation** with GitHub artifact access and Kubernetes access to `manolo`, run:

   ```sh
   bash tools/preview-ui --next <full-merged-sha>
   ```

   The tool finds the successful Next workspace job for that exact SHA and applies its signed artifact to Pepijn. Keep Kubernetes credentials on the workstation; this is an operator task, not an agent or CI task.
2. Check the selection in Pepijn:

   ```sh
   kubectl -n manolo exec deploy/manolo-pepijn -c worker -- manolo-update ui status
   ```

   Reload `/` to load the selection and send a smoke-test turn. Hot activation leaves active turns running; let a turn finish before reloading if you want to keep watching it. To verify a hot switch, compare pod UIDs and restart counts before activation, after activation, and after rollback.
3. If the UI needs to be reverted, run:

   ```sh
   kubectl -n manolo exec deploy/manolo-pepijn -c worker -- manolo-update ui rollback
   ```

   Rollback restores the previous compatible Next selection, or the image-bundled Next workspace if there is none. Reload `/` to see it. This does not roll back worker code.

**Compatibility:** Override selections are scoped to the running worker's backend fingerprint. A valid signature or a green CI run does not make a bundle compatible with a different backend. Use a normal image rollout for changes that need new backend code, dependencies, API, or schema. Incompatible selections do not carry across that rollout; verify the new image's bundled Next workspace before applying any optional hot override.

## Promote after testing

The operator pushes a `v*` tag at the tested commit, waits for **Image** to publish the full image with bundled Next, and verifies its digest before rollout. The tag and GitHub Release do not deploy the image or activate a UI artifact.

If publishing a tested hot override as a release attachment, save the signed Next `workspace.json` before the Actions download expires. Before promotion, compare `jq -r '.manifest.revision' workspace.json` to the release tag's commit and `jq -r '.manifest.bundleId' workspace.json` to the tested selection recorded from Pepijn's `manolo-update ui status`. Upload the **same file** from the operator workstation (`gh release upload "$tag" workspace.json -R lanquarden/manolo`), without rebuilding or re-signing it. The bundled UI needs no release attachment.

## Give the agent the handoff skill

The repo includes [`manolo-self-update`](../.agents/skills/manolo-self-update/SKILL.md). If your agent does not discover it from its checkout, sign in as its owner and import it through [**Capabilities → Global context**](global-context.md). From a checkout that contains the skill, generate the single-file import:

```sh
jq -n --rawfile skill .agents/skills/manolo-self-update/SKILL.md \
  '{files: {".agents/skills/manolo-self-update/SKILL.md": $skill}}'
```

Paste the output into **Import JSON**, select **Import into draft**, review the draft, and **Save changes**. Start a new private turn to pick it up.
