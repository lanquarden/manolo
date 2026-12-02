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
[the signed Next workspace](#check-and-activate-the-signed-next-workspace-on-pepijn) on the shared origin.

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

## Check and activate the signed Next workspace on Pepijn

The separate **Next workspace artifact (signed)** job publishes
`workspace-next-<full merged sha>` without blocking the legacy signing job. It
needs a relay and worker image that already understand the Next format; an
older pair cannot serve the preview, and the worker refuses an unknown artifact
format. Leave `/` on the legacy workspace and open `/next-workspace/` for the
preview.

A signed artifact is a candidate, not an instruction to apply it. The procedure
has three separate phases: a read-only preflight (including the backend
comparison), an explicitly authorized UI-only activation, and verification or
operator handoff. Being signed, green, and compatible is still not authority to
activate.

### Read-only preflight

Resolve the full upstream `main` SHA and find the signed Next job for exactly
that revision. Do not substitute a PR head, an Actions merge commit, a tag, or
a branch name.

```sh
sha=$(gh api repos/lanquarden/manolo/commits/main --jq .sha)
gh api "repos/lanquarden/manolo/actions/workflows/ci.yaml/runs?branch=main&head_sha=$sha&per_page=100" |
  jq -r --arg sha "$sha" '.workflow_runs[] | select(.head_sha == $sha and
    .head_branch == "main" and (.event == "push" or .event == "workflow_dispatch")) | .id'
gh run view <run-id> -R lanquarden/manolo --json jobs \
  --jq '.jobs[] | select(.name == "Next workspace artifact (signed)") | [.status, .conclusion] | @tsv'
```

Use the `push` (or `workflow_dispatch`) run whose `headSha` is that full SHA and
whose **Next workspace artifact (signed)** job is `completed` / `success`. Judge
the job, not the run: the Next, legacy, and Image jobs are independent, so
another failing job does not disqualify a successful Next artifact. A pending
or failed Next job means the signed bundle is not ready; say so and stop.
`tools/preview-ui` repeats the SHA, job, download, and envelope checks, but it
also activates at the end and never reads the worker's backend, so it is not a
substitute for this preflight.

Download the unexpired artifact to a disposable directory:

```sh
dir=$(mktemp -d)
gh api "repos/lanquarden/manolo/actions/runs/<run-id>/artifacts" \
  --jq ".artifacts[] | select(.name == \"workspace-next-$sha\") | [.expired, .created_at] | @tsv"
gh run download <run-id> -R lanquarden/manolo -n "workspace-next-$sha" -D "$dir"
```

If the artifact is expired, missing, or comes from another revision's job, stop.
Do not rebuild, re-sign, or substitute a preview or older bundle.

Validate the envelope and the revisions before anything can use it:

```sh
jq -es --arg sha "$sha" '
  def hex: type == "string" and test("^[0-9a-f]{64}$");
  def signed: type == "string" and test("^[A-Za-z0-9_-]{86}$");
  length == 1 and (.[0] | .format == "next-v2" and .manifest.format == "next-v2" and
    .revision == $sha and .manifest.revision == $sha and
    (.manifest.backend | hex) and (.manifest.bundleId | hex) and
    (.assets | type == "object" and length > 0) and
    (.approval | signed) and (.signature | signed))
' "$dir/workspace.json"
jq -r '.manifest.backend, .manifest.bundleId' "$dir/workspace.json"
```

This rejects a legacy, malformed, or other-revision bundle. It is a shape and
revision check, not the signature check: the worker's supervisor verifies the
signatures, the bundle bytes, and backend compatibility when it activates.

### Compare the backend

Read the running worker's status. From a workstation with Kubernetes access:

```sh
kubectl -n manolo exec deploy/manolo-pepijn -c worker -- manolo-update ui status
kubectl -n manolo exec deploy/manolo-pepijn -c worker -- manolo-update status
```

Inside the intended development worker, the same commands work without
`kubectl`: `manolo-update ui status` and `manolo-update status`.

`backend` is the running worker's non-UI backend; `active` is the selected
bundle manifest, or `bundled` when none is selected. The artifact's
`.manifest.backend` must equal the worker's `backend` exactly. A valid
signature, a green CI run, or an earlier successful activation does not
override this check.

If the hashes differ, stop and report:

- the running worker revision (`manolo-update status`: `active` when it names a
  staged commit, otherwise `imageRevision`) and its backend hash;
- the target `main` revision and the artifact's backend hash;
- the exact image digest CI published for the target commit, if it published
  one. In the same `ci.yaml` run, the Image job prints it:

  ```sh
  gh run view <run-id> -R lanquarden/manolo --log |
    grep -o 'ghcr.io/lanquarden/manolo@sha256:[0-9a-f]\{64\}' | tail -1
  ```

  If CI [skipped the image build](worker-updates.md#bootstrap-once) for this
  commit, say that no digest was published.

Stopping means: no activation, no route or worker-image change, and no legacy
or unsigned bundle as a workaround. A backend change needs a normal rollout
first; retry the same merged SHA against the new baseline.

A checked example: a worker on `128118f` reported backend `9a1058d9…`, while the
signed Next artifact for `5255642` required backend `e05c15d0…`. The correct
outcome was to report both revisions and stop before activation.

### Activate only with explicit authority

Choose the path from where you are, never from convenience:

- **Local, UI only.** The agent runs inside the intended development worker,
  the owner explicitly asked for this activation, and the worker supports it:
  `ui status` answers with a `backend` instead of an error, which means
  workspace signing and the update launcher are configured.
- **Operator workstation.** Every other case. Give the owner the full SHA and
  `bash tools/preview-ui --next <full-merged-sha>` to run on the workstation,
  and stop there. Do not copy a kubeconfig, cluster credentials, or a GitHub
  token into a worker to avoid the handoff.

Local activation feeds the exact downloaded bytes to the worker:

```sh
manolo-update ui activate "$sha" < "$dir/workspace.json"
```

The workstation form is the same activation through `kubectl`:

```sh
kubectl -n manolo exec -i deploy/manolo-pepijn -c worker -- manolo-update ui activate "$sha" < "$dir/workspace.json"
```

`bash tools/preview-ui --next "$sha"` does the download and envelope checks and
then runs this command for you; it does not compare the backend first, so run
the comparison above before using it. Do not rebuild, re-sign, edit, or
re-download the artifact: the signed bytes are what the supervisor verifies.
`tools/sign-workspace.mjs` belongs to the
[legacy worker-code path](worker-updates.md#legacy-approve-workspace-assets-when-activating-worker-code),
not this one. The supervisor rejects a wrong signature, altered bytes, or a
backend mismatch; its refusal is the answer, not something to work around.

UI activation is local and UI only. It selects the bundle without draining a
turn or restarting the worker, relay, or pod, and it changes no route, image, or
Helm value.

### Verify, reload, or roll back

```sh
manolo-update ui status
manolo-update status
```

Check that `active.revision` is the full SHA and `active.bundleId` matches the
artifact's `.manifest.bundleId`; `previous` should be the prior selection or
`bundled`. `manolo-update status` must show the same `pid` and the same
`active`/`imageRevision` as before the switch. On the workstation, the pod UID
and restart count should also be unchanged. Open `/next-workspace/` on the
shared origin, reload, and send a small chat turn; a turn started on the legacy
workspace before the switch should still finish.

If `/next-workspace/` does not serve the selected bundle after a compatible
activation, roll back and stop: usually the relay is older than the worker and
needs its own rollout. Do not substitute the legacy or an unsigned bundle.

To revert, run `manolo-update ui rollback` (or the `kubectl exec` form) and
reload. Rollback swaps the active and previous selection, or returns to the
bundled workspace when there is no previous one; it is not a worker-code
rollback. If the previous selection was legacy, new visits to
`/next-workspace/` no longer open the Next preview.

If an activation was interrupted, its reply was lost, or you cannot tell
whether it applied, do not repeat it. Read `ui status` first and report what it
shows; repeat only after that read confirms the selection is unchanged and the
action is still authorized.

## Promote after testing

For a release, push a `v*` tag at the tested commit and wait for CI to publish the full image and report its digest. Keep the tested SHA and signed artifact before the Actions download expires. On the workstation, compare `jq -r '.manifest.revision' workspace.json` to the release tag's commit. Compare `jq -r '.manifest.bundleId' workspace.json` to Pepijn's `ui status`. Upload the **same file** to the intended GitHub Release (`gh release upload "$tag" workspace.json -R lanquarden/manolo`); do not rebuild or re-sign it. Merging does not create a release, and neither a merge nor a release automatically updates a worker.

## Give the agent the handoff skill

The repo includes [`manolo-self-update`](../.agents/skills/manolo-self-update/SKILL.md). It defers to this page and sets the agent's boundaries: read-only preflight, no implicit activation, and operator handoff when there is no supported local path. An agent working in a Manolo checkout discovers it as a repository skill. If it does not, the owner imports it **per agent**: sign in to that agent, open [**Capabilities → Global context**](global-context.md), and paste the single-file import generated from a checkout that contains the skill:

```sh
jq -n --rawfile skill .agents/skills/manolo-self-update/SKILL.md \
  '{files: {".agents/skills/manolo-self-update/SKILL.md": $skill}}'
```

Select **Import into draft**, review the draft, and **Save changes**; a new private turn picks it up. Keep the repo as the source of the skill and this page as the source of the procedure, and review both. Do not copy cluster credentials into an agent or worker to make the local path work; without one, the agent hands off. An agent with no Manolo checkout cannot read this page, so it should hand off rather than improvise.
