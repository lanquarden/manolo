# Workspace UI updates

> Historical reference: CI publication of Pi images and signed Next workspace artifacts has been retired. The PR unsigned preview, local packaging and compatibility procedures below remain; publication and activation procedures describe historical artifacts only.

The legacy Pi image includes the Next.js workspace; these procedures do not apply to stock Infinitary. After sign-in, the relay serves it directly at `/`. A new image starts with its bundled Next workspace; no artifact activation is needed to serve it.

CI no longer publishes Pi images or signed workspace bundles. Current review uses the unsigned PR preview; local packaging remains available below. The signed-format compatibility and activation material is historical guidance for artifacts already produced. To update worker code, see [in-place worker updates](worker-updates.md).

## Review a PR offline

On a pull request, **Workspace preview (unsigned)** waits for [all four **Tests** jobs](local-development.md#run-the-built-workspace-tests) to pass, then uploads `workspace-next-preview-<Actions SHA>` containing `workspace.json`. Use the SHA of the tested Actions run (which can be a synthetic merge commit), not the PR head SHA.

From a **trusted checkout** with dependencies installed, download by Actions run ID and start the read-only fixture server:

```sh
preview=$(mktemp -d)
gh run download "$run_id" -R lanquarden/manolo -n "workspace-next-preview-$actions_sha" -D "$preview"
node tools/local-workspace-preview.mjs "$preview/workspace.json"
```

Open the printed loopback URL in a disposable browser profile with no real credentials. The preview serves only the bundle, pinned vendor assets, and empty fixtures; it does not proxy to any relay or worker. Use CI's browser tests for interactions that need a backend. The unsigned bundle is untrusted browser code and is not installable on Pepijn.

## Try the Next.js workspace locally

Build the Next export before running the loopback demo from a source checkout. From the repository root:

```sh
mise install
mise exec -- npm ci
mise exec -- npm --prefix web ci
mise exec -- npm --prefix web run lint
NEXT_TELEMETRY_DISABLED=1 mise exec -- npm --prefix web run typecheck
NEXT_TELEMETRY_DISABLED=1 mise exec -- npm --prefix web run build
MANOLO_NEXT_WORKSPACE_DIR="$PWD/web/out" mise exec -- npm run demo
```

Sign in at the printed URL with `owner` / `owner`. The relay serves the static export at `/`; no Next.js server is running. To exercise the built export in Chromium:

```sh
MANOLO_NEXT_WORKSPACE_DIR="$PWD/web/out" mise exec -- node --test test/next-workspace.test.mjs
```

This path builds and serves an unsigned local export; it is not a shared-origin preview or an installable artifact.

## Historical signed-update bootstrap

This bootstrap describes the retired publishing system and is not a current setup procedure. Historical installations enabled signed hot updates by setting `inPlaceUpdates` and `workspacePublicKey`; no current CI job supplies a new signed bundle or image. Keep the public/private key separation if reviewing an existing deployment. New development uses PR previews and local builds, not artifact activation.

## Historical signed workspace compatibility and activation

Current CI retains signed-format compatibility tests but does not publish Pi images or signed Next workspace artifacts. It has no manual dispatch trigger; do not expect **Run workflow**, a signed artifact job, or an Image job. Pull requests run four **Tests** jobs and build the unsigned workspace preview. Local Docker and Next packaging remain available. Historical runbooks and old artifacts do not imply that new artifacts can be produced.

The procedures below apply only to already-produced artifacts and historical references.

A signed artifact is a candidate, not an instruction to apply it. The procedure has three separate phases: a read-only preflight (including the backend comparison), an explicitly authorized UI-only activation, and verification or operator handoff. Being signed, green, and compatible is still not authority to activate. An activation only selects a compatible override for the Next workspace the image already serves at `/`; it changes no route, image, or Helm value, and an image rollout never needs a second step to serve its own bundled UI.

### Read-only preflight

For a historical artifact only, set `sha` to the full 40-character commit SHA recorded for that already-produced artifact. Current CI has no signed Next job, so do not expect to find or generate a new artifact. Do not resolve current `main` to select the artifact, and do not substitute a PR head, an Actions merge commit, a tag, or a branch name.

```sh
sha=<full-historical-artifact-sha>
gh api "repos/lanquarden/manolo/actions/workflows/ci.yaml/runs?branch=main&head_sha=$sha&per_page=100" |
  jq -r --arg sha "$sha" '.workflow_runs[] | select(.head_sha == $sha and
    .head_branch == "main" and .event == "workflow_dispatch") | .id'
gh run view <run-id> -R lanquarden/manolo --json jobs \
  --jq '.jobs[] | select(.name == "Next workspace artifact (signed)") | [.status, .conclusion] | @tsv'
```

Use the `workflow_dispatch` run whose `headSha` is that full SHA and
whose **Next workspace artifact (signed)** job is `completed` / `success`. Judge
the job, not the run: the signing and Image jobs are independent, so another failing job does not disqualify a successful Next artifact. A pending
or failed Next job means the signed bundle is not ready; say so and stop.
`tools/preview-ui` is a historical activation helper, not a read-only preflight: it activates at the end and does not read the worker's backend. Use it only after this preflight succeeds, the backend comparison matches, and the owner explicitly authorizes activation on the intended worker. Without all three conditions, stop before the helper; current PR preview and local builds are not activation substitutes.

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

### What the backend fingerprint covers

`manifest.backend` is a SHA-256 over the worker's non-UI code and its
dependencies: the relay and worker entrypoints, the wire protocol, every store
and migration under `src/`, `src/owner-workspace-contract.mjs`, and
`package.json` plus `package-lock.json`. One path is deliberately outside it:
`src/owner-workspace.mjs`, the implementation of the delegated owner-workspace
read module. Its routes, field shapes and version live in the contract file, so:

- an implementation-only change in `src/owner-workspace.mjs` keeps the
  fingerprint, so an already signed artifact stays compatible and selected;
- a change to a route, a field, a cap, a default, a meaning or
  `OWNER_WORKSPACE_VERSION` belongs in `src/owner-workspace-contract.mjs`
  and moves the fingerprint, so a UI cannot silently depend on a shape the
  worker does not serve. That holds for an additive change inside one version
  too: the artifact, the worker and the UI are always named by one exact value,
  never by a compatible-looking pair.

That is also the UI author's obligation, and it is the one obligation this
split creates. Do not use a new route or field until the contract that declares
it is in the worker whose fingerprint the artifact names; until then, handle the
field's absence, or keep the field inside the version the consumer pins. A new
route, method or query parameter is never UI-only. A change to a fixed relay
route needs a relay rollout; additions behind a delegated boundary do not change
that boundary. For example, [workspace stream topics](workspace-events.md#the-wire)
can change in the worker without a relay release, but still change the worker
fingerprint when the backend changes. The signed artifact names the backend the worker reports.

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

  If no [manual Image job](worker-updates.md#bootstrap-once) published a
  digest for this commit, say so.

Stopping means: no activation, no route change, and no unsigned bundle as a workaround. A mismatch is a statement about the pair, not a fault
in the artifact, and the fingerprint no longer moves for implementation-only
changes in `src/owner-workspace.mjs`:

- **The worker is behind.** The target commit needs a worker that reports the
  artifact's fingerprint. That is a normal rollout on the verified digest, or,
  on a development worker whose staging policy permits the commit, an [in-place
  worker update](worker-updates.md).
- **The worker is ahead.** Usually the contract was bumped after the artifact
  was signed. Use an artifact at a revision whose contract the worker reports;
  do not point an older UI at the new routes.

Whichever it is, supply the matching worker first, then re-run this read-only
preflight against the new baseline: the worker's `backend` is read from the
process now running, so a comparison taken before the move is not evidence. A
matching fingerprint is still not authority to activate.

A checked example: a worker on `128118f` reported backend `9a1058d9…`, while the
signed Next artifact for `5255642` required backend `e05c15d0…`. The correct
outcome was to report both revisions and stop before activation.

### Activate only with explicit authority

Choose the path from where you are, never from convenience:

- **Local, UI only.** The agent runs inside the intended development worker,
  the owner explicitly asked for this activation, and the worker supports it:
  `ui status` answers with a `backend` instead of an error, which means
  workspace signing and the update launcher are configured.
- **Operator workstation.** Every other case. Only after the historical preflight succeeds, the backend matches, and the owner explicitly authorizes activation, the operator may run `bash tools/preview-ui <full-historical-sha>` from a workstation. Otherwise stop without giving an activation command. Do not copy a kubeconfig, cluster credentials, or a GitHub token into a worker to avoid the handoff.

Local activation feeds the exact downloaded bytes to the worker:

```sh
manolo-update ui activate "$sha" < "$dir/workspace.json"
```

The workstation form is the same activation through `kubectl`:

```sh
kubectl -n manolo exec -i deploy/manolo-pepijn -c worker -- manolo-update ui activate "$sha" < "$dir/workspace.json"
```

After the historical preflight, exact backend match, and explicit activation authority, `bash tools/preview-ui "$sha"` downloads and checks the envelope, then runs this command. The supervisor verifies the exact signed bytes and refuses a wrong signature, altered bytes, or a backend mismatch.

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
and restart count should also be unchanged. Reload `/` on the shared origin and
send a small chat turn; a turn started before the switch should still finish on
the workspace it began on. Verify by reloading the same URL (`/`).

If `/` does not serve the selected bundle after a compatible activation, check
`ui status` and the relay log, then roll back and stop: usually the relay is
older than the worker and needs its own rollout, or it refused the selection.
Do not substitute an unsigned bundle.

To revert, run `manolo-update ui rollback` (or the `kubectl exec` form) and
reload. Rollback swaps the active and previous selection, or returns to the
image-bundled Next workspace at `/` when there is no previous one; it is not a
worker-code rollback.

If an activation was interrupted, its reply was lost, or you cannot tell
whether it applied, do not repeat it. Read `ui status` first and report what it
shows; repeat only after that read confirms the selection is unchanged and the
action is still authorized.

## Promote after testing

This describes historical releases only. No current CI job publishes an **Image** digest. A `v*` tag can label a commit, but neither a tag nor a GitHub Release publishes or deploys an image or activates a UI artifact. For new UI work, use the unsigned PR preview or local packaging.

If publishing a tested hot override as a release attachment, save the signed Next `workspace.json` before the Actions download expires. Before promotion, compare `jq -r '.manifest.revision' workspace.json` to the release tag's commit and `jq -r '.manifest.bundleId' workspace.json` to the tested selection recorded from Pepijn's `manolo-update ui status`. Upload the **same file** from the operator workstation (`gh release upload "$tag" workspace.json -R lanquarden/manolo`), without rebuilding or re-signing it. The bundled UI needs no release attachment.

## Give the agent the handoff skill

The repo includes [`manolo-self-update`](../.agents/skills/manolo-self-update/SKILL.md). It defers to this page and sets the agent's boundaries: read-only preflight, no implicit activation, and operator handoff when there is no supported local path. An agent working in a Manolo checkout discovers it as a repository skill. If it does not discover it, sign in as its owner and import it through [**Capabilities → Global context**](global-context.md). From a checkout that contains the skill, generate the single-file import:

```sh
jq -n --rawfile skill .agents/skills/manolo-self-update/SKILL.md \
  '{files: {".agents/skills/manolo-self-update/SKILL.md": $skill}}'
```

Paste the output into **Import JSON**, select **Import into draft**, review the draft, and **Save changes**. Start a new private turn to pick it up. Keep the repo as the source of the skill and this page as the source of the procedure. An agent with no Manolo checkout cannot read this page, so it should hand off rather than improvise.
