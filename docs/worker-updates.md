# In-place development worker updates

Use this for a dedicated legacy Pi development worker with its own PVC; it does not apply to stock Infinitary. An update replaces the **worker process** inside the running container; it does not replace the pod, browser sidecar, relay, or any other worker. There is a brief interruption at the switch. Helm, Kubernetes credentials, a registry push, and a fresh image pull are not needed for each compatible change.

For current UI review, use the unsigned PR preview and local packaging in [Workspace UI updates](workspace-updates.md). CI no longer publishes a signed UI artifact; historical activation guidance there applies only to bundles already produced. Neither path switches the worker process.

## Bootstrap once

1. This bootstrap refers to an existing development worker and the retired publishing system: CI no longer has a manual **Image** job. Pin the worker to an immutable image digest already available in its registry, and verify that digest's baked revision before an authorized rollout; do not infer a digest from a local tag or expect CI to publish one. For a local packaging check only, build with `--build-arg MANOLO_BUILD_REVISION="$(git rev-parse HEAD)"` from a clean checkout.
2. Set the already-available immutable digest on the development worker and set `agents.<id>.inPlaceUpdates: true` in Helm. Leave this off elsewhere. The paired runtime worker cannot opt in. Roll out the chart normally once; no new Secrets, RBAC or mounts are needed.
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
- **A contract change in `src/owner-workspace-contract.mjs`** moves the fingerprint. A worker-plus-UI pairing is enough only if the change can stage under the guard rules and the relay still accepts and forwards the same browser requests. Historical instructions require a signed UI artifact whose `manifest.backend` names the new fingerprint; CI no longer publishes one, so new work that needs this pairing requires a normal image rollout with the bundled UI.
- **The worker-owned freshness cutover needs a normal rollout.** Roll the relay, workers, and bundled Next workspace together. After that, a worker topic that fits the [stream envelope](workspace-events.md#the-wire) does not need a relay code change. Guard paths and the signed UI backend fingerprint still apply.
- **A change to the relay's fixed routes or accepted versions** needs a normal rollout. The Inbox switch to `/api/agent-workspace/v2/...` changes the relay and ledger together, so ship the worker, relay, and bundled workspace as a matching image. Finish or cancel Tasks still waiting on an old-format Inbox item before that rollout; the old mockup format and tool arguments are no longer supported.

The architecture part happens once. The fingerprint rule lives in `src/workspace-artifact.mjs`, which is a guard path, so the slice that introduced it needs a normal rollout. After that baseline, compatible worker implementations stage and activate without another architecture change.

Guard paths still apply, so this is not a general in-place path: the wire and verification code, the protocol, the relay and worker entrypoints, the stores and both dependency manifests remain rollout-only. A route shape that needs a different dependency or a store migration is therefore a rollout, not a worker-plus-UI pairing.

Before any UI activation that follows a worker move, re-run the [read-only workspace preflight](workspace-updates.md#read-only-preflight): the worker's `backend` is read from the process now running, and the comparison is only valid against that process. Being compatible, signed and green is still not authority to activate.

## When to use a normal rollout instead

- Stage checks commit ancestry and rejects changes to image/dependency manifests, deployment files, launcher code, the protocol file, stores, and relay entrypoint/config/sign-in files and the workspace wire/verification code. This is a guardrail, not proof of compatibility. Use a normal rollout for changes that need a relay update, a new workspace asset filename, a data migration (including Pi task or document formats), different dependencies, image tooling, or runtime configuration. The health check is a startup check, not a substitute for the PR tests or a smoke turn.
- The delegated read module `src/owner-workspace.mjs` and its contract `src/owner-workspace-contract.mjs` are not guard paths, so both can be staged. The module's implementation does not move the UI fingerprint; the contract does. Historical instructions pair a contract change with a signed UI artifact naming the new fingerprint and a re-run of the workspace preflight; since CI no longer publishes signed artifacts, new contract/UI pairings use a normal image rollout with the bundled UI. Neither substitutes for the normal rollout when the change also touches a guard path.
- A new image built from a different commit starts in its own release directory, not on the old image's overlay. To disable the path entirely, remove `inPlaceUpdates` or set it to `false` and do a normal rollout. Old staged trees are kept under `/data/.manolo-update/<imageRevision>/`; they cost disk space but don't affect another image's selection.
- Staging and activation are separate operator steps, **not a security boundary**. The development worker has the same Unix identity as the launcher and can write to the update directory and use its local socket. Treat its PVC and credentials as belonging to the development worker; never grant it upstream merge or cluster access for this workflow.
