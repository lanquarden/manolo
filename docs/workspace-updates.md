# Workspace UI updates

The production image includes the Next.js workspace. After sign-in, the relay serves it directly at `/`; the gateway does not need a redirect or rewrite. A new image starts with its bundled Next workspace unless a compatible signed Next override is selected. No artifact activation is needed to serve the bundled UI.

Use a signed Next artifact to try a compatible UI change in Pepijn without replacing the worker process or rolling pods. The legacy renderer and protocol remain for backwards compatibility, including source checkouts without a bundled Next export. Legacy UI selections do not override the production image's bundled Next workspace. Compatibility is the worker's backend fingerprint, so an implementation-only change in one delegated read module does not invalidate a UI while a changed route contract, store or dependency still does; see [what the fingerprint covers](#what-the-backend-fingerprint-covers). For changes to worker code or the legacy signed-stdin approval flow, see [in-place worker updates](worker-updates.md).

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
[the signed Next workspace](#activate-a-signed-next-workspace-on-pepijn) on the shared origin.

## Bootstrap once

To enable signed hot updates, set `inPlaceUpdates` on Pepijn in Helm and set `workspacePublicKey` to the trusted Ed25519 public key (the JWK `x` value) matching the `MANOLO_WORKSPACE_SIGNING_KEY` CI secret. Roll the relay and worker on the **same verified image digest** with Next workspace support. Once both are ready on that digest, sign in and verify the bundled workspace at `/` without activating an artifact. Only the public key belongs in the workloads; keep the private signing key out of the cluster and agent workspace.

## Activate a signed Next workspace on Pepijn

After a merge to `main`, **Next workspace artifact (signed)** signs and uploads `workspace-next-<full merged sha>` containing `workspace.json`. This job runs independently of **Image** and the legacy signing job, and it signs even when CI skips the image build for a UI-only change. Require **Tests** on the PR before merging; those tests do not run again on `main`. The override needs a relay and worker image that already understand the `next-v2` format; an older pair cannot serve it, and the worker refuses an unknown artifact format.

A signed artifact is a candidate, not an instruction to apply it. The procedure has three separate phases: a read-only preflight (including the backend comparison), an explicitly authorized UI-only activation, and verification or operator handoff. Being signed, green, and compatible is still not authority to activate. An activation only selects a compatible override for the Next workspace the image already serves at `/`; it changes no route, image, or Helm value, and an image rollout never needs a second step to serve its own bundled UI.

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
route, method or query parameter is never UI-only: the relay's fixed route table
names it, so the change needs a normal rollout rather than a worker-and-UI
pairing. The wire formats, the approval domains and the manifest signature are
unchanged: a legacy v1 and a Next v2 artifact both still name the one status
backend the worker reports.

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

Stopping means: no activation, no route change, and no legacy or unsigned
bundle as a workaround. A mismatch is a statement about the pair, not a fault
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
and restart count should also be unchanged. Reload `/` on the shared origin and
send a small chat turn; a turn started before the switch should still finish on
the workspace it began on. The production image serves the Next workspace at
`/` either way, so the reload is the verification; `/next-workspace/` is only an
alias kept for links and staged gateway rollouts, not a separate preview.

If `/` does not serve the selected bundle after a compatible activation, check
`ui status` and the relay log, then roll back and stop: usually the relay is
older than the worker and needs its own rollout, or it refused the selection.
Do not substitute the legacy or an unsigned bundle.

To revert, run `manolo-update ui rollback` (or the `kubectl exec` form) and
reload. Rollback swaps the active and previous selection, or returns to the
image-bundled Next workspace at `/` when there is no previous one; it is not a
worker-code rollback.

If an activation was interrupted, its reply was lost, or you cannot tell
whether it applied, do not repeat it. Read `ui status` first and report what it
shows; repeat only after that read confirms the selection is unchanged and the
action is still authorized.

## Promote after testing

The operator pushes a `v*` tag at the tested commit, waits for **Image** to publish the full image with bundled Next, and verifies its digest before rollout. The tag and GitHub Release do not deploy the image or activate a UI artifact.

If publishing a tested hot override as a release attachment, save the signed Next `workspace.json` before the Actions download expires. Before promotion, compare `jq -r '.manifest.revision' workspace.json` to the release tag's commit and `jq -r '.manifest.bundleId' workspace.json` to the tested selection recorded from Pepijn's `manolo-update ui status`. Upload the **same file** from the operator workstation (`gh release upload "$tag" workspace.json -R lanquarden/manolo`), without rebuilding or re-signing it. The bundled UI needs no release attachment.

## Give the agent the handoff skill

The repo includes [`manolo-self-update`](../.agents/skills/manolo-self-update/SKILL.md). It defers to this page and sets the agent's boundaries: read-only preflight, no implicit activation, and operator handoff when there is no supported local path. An agent working in a Manolo checkout discovers it as a repository skill. If it does not discover it, sign in as its owner and import it through [**Capabilities → Global context**](global-context.md). From a checkout that contains the skill, generate the single-file import:

```sh
jq -n --rawfile skill .agents/skills/manolo-self-update/SKILL.md \
  '{files: {".agents/skills/manolo-self-update/SKILL.md": $skill}}'
```

Paste the output into **Import JSON**, select **Import into draft**, review the draft, and **Save changes**. Start a new private turn to pick it up. Keep the repo as the source of the skill and this page as the source of the procedure. An agent with no Manolo checkout cannot read this page, so it should hand off rather than improvise.
