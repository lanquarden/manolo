# In-place development worker updates

Use this for a dedicated Manolo development worker with its own PVC. An update replaces the **worker process** inside the running container; it does not replace the pod, browser sidecar, relay, or any other worker. There is a brief interruption at the switch. Helm, Kubernetes credentials, a registry push, and a fresh image pull are not needed for each compatible change.

For a UI-only update from a CI artifact, use [Workspace UI updates](workspace-updates.md) instead. That path does not switch the worker process.

## Bootstrap once

1. Use the CI **Image** job's published digest for the reviewed upstream `main` commit containing the launcher. On pushes to `main`, CI can skip the image build when its image-input check finds no relevant changes. A release tag pushed as `v*` (for example `v1.2.0`) always builds the full image, including the bundled Next workspace; use a manual **Run workflow** to force another build. For a local build, pass `--build-arg MANOLO_BUILD_REVISION="$(git rev-parse HEAD)"` from a clean checkout. Verify the digest and its baked revision before rolling out.
2. Set that digest on the development worker and set `agents.<id>.inPlaceUpdates: true` in Helm. Leave this off elsewhere. The paired runtime worker cannot opt in. Roll out the chart normally once; no new Secrets, RBAC or mounts are needed.
3. Verify `manolo-update status` shows `active: "image"`, the expected `imageRevision`, and `busy: false`.

## Develop → review → activate

1. Have Manolo develop and test in a separate checkout in its workspace, then open a PR. Review and merge as usual. Use the resulting **full upstream `main` SHA**, not the PR head or a moving branch name.
2. Ask Manolo to run `manolo-update stage <sha>` and report the SHA. Staging fetches public upstream `main` without GitHub credentials, extracts `src/` into a side-by-side tree on the PVC, and uses the image's dependencies. It doesn't run candidate code, build an image, or restart anything.
3. After Manolo's staging turn has answered, run from your workstation (substitute your worker name and reviewed SHA):

   ```sh
   kubectl -n manolo exec deploy/manolo-canary -c worker -- manolo-update activate <sha>
   kubectl -n manolo exec deploy/manolo-canary -c worker -- manolo-update status
   ```

   Activate from **outside** a Manolo turn: running it synchronously in that turn would make the drain wait for its own caller. During draining, new writes get `503 worker_updating`; poll existing work or retry new work after the switch. If work hasn't drained after 45 seconds, the launcher abandons the switch and resumes admission on the same process. There is no force option.
4. Confirm `active` matches the SHA and send a smoke turn. A candidate that fails startup/health checks is not left running; the launcher tries the last healthy code and then the image. `manolo-update rollback` selects the previous revision; `manolo-update rollback image` selects the baked worker. Both drain first. These commands replace **code only** and never rewind SQLite or the workspace.

## Owner-workspace compatibility across worker updates

The UI the relay serves and the worker that answers it are matched by the worker's backend fingerprint, not by the staged revision. That fingerprint covers the relay/worker wire, the runtime, every store and migration, both root dependency manifests and `src/owner-workspace-contract.mjs`. `src/owner-workspace.mjs` - the implementation of the delegated owner-workspace read module - is the one path outside it, which changes what an in-place update can carry:

- **An implementation-only change in `src/owner-workspace.mjs`** stages and activates here without a relay rollout, a pod roll, or a new signed UI. The fingerprint is identical, so a selected UI bundle stays selected and compatible, and an operator can roll the UI separately with [workspace UI updates](workspace-updates.md).
- **A contract change in `src/owner-workspace-contract.mjs`** moves the fingerprint. A worker-plus-UI pairing is enough only if the change can stage under the guard rules and the relay still accepts and forwards the same browser requests. Use a signed UI artifact whose `manifest.backend` names the new fingerprint.
- **The workspace freshness feed needs a normal rollout.** The scoped revision tables live in the Task ledger, the question store and the relay's own note log; the worker's `/v1/workspace/events` and the relay's `/api/workspace/events` are new routes in `src/worker.mjs` and `src/relay.mjs`; and the frame contract is `src/workspace-events-contract.mjs`. Every one of those is a guard path and inside the backend fingerprint, so worker, relay and the bundled workspace ship as one matching image (`docs/workspace-events.md`). Staging this change in place would leave the browser on the previous stream route, which the workspace treats as degraded rather than broken - bounded polling - but the feed itself only exists after the rollout.
- **A change to the relay's fixed routes or accepted versions** needs a normal rollout. The Inbox switch to `/api/agent-workspace/v2/...` changes the relay and ledger together, so ship the worker, relay, and bundled workspace as a matching image. Finish or cancel Tasks still waiting on an old-format Inbox item before that rollout; the old mockup format and tool arguments are no longer supported.

The architecture part happens once. The fingerprint rule lives in `src/workspace-artifact.mjs`, which is a guard path, so the slice that introduced it needs a normal rollout. After that baseline, compatible worker implementations stage and activate without another architecture change.

Guard paths still apply, so this is not a general in-place path: the wire and verification code, the protocol, the relay and worker entrypoints, the stores and both dependency manifests remain rollout-only. A route shape that needs a different dependency or a store migration is therefore a rollout, not a worker-plus-UI pairing.

Before any UI activation that follows a worker move, re-run the [read-only workspace preflight](workspace-updates.md#read-only-preflight): the worker's `backend` is read from the process now running, and the comparison is only valid against that process. Being compatible, signed and green is still not authority to activate.

## Legacy: approve workspace assets when activating worker code

This backwards-compatibility flow covers `activate <sha> --ui-approval-stdin`: a detached signature for the staged worker's legacy UI supplied as part of a worker process switch. It does not consume the CI `workspace.json` used for a UI-only update or override the production image's bundled Next workspace.

When serving the legacy renderer with worker-hosted UI enabled, the workspace files in `src/web/` follow the active worker revision. The relay still owns the public URL, login, owner routing, authorization, and messaging. The login page and pinned third-party browser dependencies stay on the relay image.

1. **Key setup for legacy local signing:** if there is no trusted workspace key configured, create a dedicated Ed25519 workspace signing key on the operator workstation. Keep its private half off cluster and out of the repo, CI logs, and agent workspace. To create a new key and print the Helm value:

   ```sh
   key=/path/to/new/workspace-ui.pem
   (umask 077; test ! -e "$key" && openssl genpkey -algorithm ED25519 -out "$key")
   node --input-type=module -e 'import {createPublicKey} from "node:crypto"; import {readFileSync} from "node:fs"; console.log(createPublicKey(readFileSync(process.argv[1])).export({format:"jwk"}).x)' "$key"
   ```

   Roll the relay and workers that have browser owners from the same verified image, with Helm `workspacePublicKey` set to that public value and `inPlaceUpdates: true` on the development worker. For deployments serving the legacy renderer, setting the key enables worker-hosted legacy UI; without it the relay serves its own legacy assets. Wait for both workloads to be ready before testing the workspace. Never reuse the relay admission key.
2. **When the staged worker changes the UI**, stage the reviewed upstream SHA as above. Use the signer corresponding to the pinned public key. If that is the operator's local key, sign the exact UI bytes in a checkout with that commit and pass only the detached approval into the normal activation:

   ```sh
   approval=$(node tools/sign-workspace.mjs "$sha" "$key") &&
     printf '%s\n' "$approval" |
       kubectl -n manolo exec -i deploy/manolo-pepijn -c worker -- manolo-update activate "$sha" --ui-approval-stdin
   ```

   Activation refuses a changed, unapproved bundle before draining. Unchanged UI bytes reuse their existing approval; baked bytes need no signature. The relay independently verifies the returned bytes before serving any HTML or JS on the owner origin. During a switch, reload a temporarily unavailable workspace; the relay does not serve unverified assets.
3. **Verify on a legacy-renderer deployment:** reload the workspace, check the UI change and a smoke turn, then compare the worker pod UID and relay rollout before/after. `manolo-update rollback` restores the previous approved legacy bundle along with the worker code; `rollback image` restores the image worker and its legacy bundle. An already open page won't update on its own.

A worker cannot authorize new browser code. It can still withhold the UI or replay previously approved bytes; verifying the bundle is not an availability guarantee or a rollback lock. If the signing key is lost or suspected exposed, replace it and the pinned public key with a normal rollout; do not place the private half on the worker to automate approvals.

## When to use a normal rollout instead

- Stage checks commit ancestry and rejects changes to image/dependency manifests, deployment files, launcher code, the protocol file, stores, and relay entrypoint/config/sign-in files and the workspace wire/verification code. This is a guardrail, not proof of compatibility. Use a normal rollout for changes that need a relay update, a new workspace asset filename, a data migration (including Pi task or document formats), different dependencies, image tooling, or runtime configuration. The health check is a startup check, not a substitute for the PR tests or a smoke turn.
- The delegated read module `src/owner-workspace.mjs` and its contract `src/owner-workspace-contract.mjs` are not guard paths, so both can be staged. The module's implementation does not move the UI fingerprint; the contract does, so a contract change also needs a signed UI artifact naming the new fingerprint and a re-run of the workspace preflight. Neither substitutes for the normal rollout when the change also touches a guard path.
- A new image built from a different commit starts in its own release directory, not on the old image's overlay. To disable the path entirely, remove `inPlaceUpdates` or set it to `false` and do a normal rollout. Old staged trees are kept under `/data/.manolo-update/<imageRevision>/`; they cost disk space but don't affect another image's selection.
- Staging and activation are separate operator steps, **not a security boundary**. The development worker has the same Unix identity as the launcher and can write to the update directory and use its local socket. Treat its PVC and credentials as belonging to the development worker; never grant it upstream merge or cluster access for this workflow.
