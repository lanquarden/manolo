# In-place development worker updates

Use this for a dedicated Manolo development worker with its own PVC. An update replaces the **worker process** inside the running container; it does not replace the pod, browser sidecar, relay, or any other worker. There is a brief interruption at the switch. Helm, Kubernetes credentials, a registry push, and a fresh image pull are not needed for each compatible change.

## Bootstrap once

1. From a clean checkout of the reviewed upstream `main` commit containing the launcher, build and publish the normal image with `--build-arg MANOLO_BUILD_REVISION="$(git rev-parse HEAD)"`. The revision must describe the content you actually built. Verify the published image digest as for an ordinary rollout.

   `.github/workflows/ci.yaml` runs the tests on every pull request. On a commit that lands on `main` it also builds and publishes `sha-<commit>`, failing the run if `/app/tools/build-revision` inside the image does not read back as that commit, then signs the workspace bundle the commit serves. The approval arrives as an artifact named `workspace-<bundle id>.sig`, and the digest appears in the run summary and on its own `digest:` log line. The workspace tests run against the Chrome that the workflow installs, and a run in which they skip fails instead of passing with nothing rendered.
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

## Update the signed-in workspace without rolling pods

The workspace files in `src/web/` follow the active worker revision when worker-hosted UI is enabled. The relay still owns the public URL, login, owner routing, authorization, and messaging. The login page and pinned third-party browser dependencies stay on the relay image.

1. **Bootstrap once:** create a dedicated Ed25519 workspace signing key on the operator workstation. Keep its private half off cluster and out of the repo, CI logs, and agent workspace. To create a new key and print the Helm value:

   ```sh
   key=/path/to/new/workspace-ui.pem
   (umask 077; test ! -e "$key" && openssl genpkey -algorithm ED25519 -out "$key")
   node --input-type=module -e 'import {createPublicKey} from "node:crypto"; import {readFileSync} from "node:fs"; console.log(createPublicKey(readFileSync(process.argv[1])).export({format:"jwk"}).x)' "$key"
   ```

   Roll the relay and workers that have browser owners from the same verified image, with Helm `workspacePublicKey` set to that public value and `inPlaceUpdates: true` on the development worker. Setting the key enables the worker-hosted UI; unset it to serve the baked UI directly from the relay. Wait for both workloads to be ready before testing the workspace. Never reuse the relay admission key.
2. **For UI changes**, stage the reviewed upstream SHA as above. In a checkout with that commit, sign the exact UI bytes and pass only the detached approval into the normal activation:

   ```sh
   approval=$(node tools/sign-workspace.mjs "$sha" "$key") &&
     printf '%s\n' "$approval" |
       kubectl -n manolo exec -i deploy/manolo-pepijn -c worker -- manolo-update activate "$sha" --ui-approval-stdin
   ```

   Activation refuses a changed, unapproved bundle before draining. Unchanged UI bytes reuse their existing approval; baked bytes need no signature. The relay independently verifies the returned bytes before serving any HTML or JS on the owner origin. During a switch, reload a temporarily unavailable workspace; the relay does not serve unverified assets.
3. **Verify:** reload the workspace, check the UI change and a smoke turn, then compare the worker pod UID and relay rollout before/after. `manolo-update rollback` restores the previous approved bundle along with the worker code; `rollback image` restores the baked one. An already open page won't update on its own.

A worker cannot authorize new browser code. It can still withhold the UI or replay previously approved bytes; verifying the bundle is not an availability guarantee or a rollback lock. If the signing key is lost or suspected exposed, replace it and the pinned public key with a normal rollout; do not place the private half on the worker to automate approvals.

## When to use a normal rollout instead

- Stage checks commit ancestry and rejects changes to image/dependency manifests, deployment files, launcher code, the protocol file, stores, and relay entrypoint/config/sign-in files and the workspace wire/verification code. This is a guardrail, not proof of compatibility. Use a normal rollout for changes that need a relay update, a new workspace asset filename, a data migration (including Pi task or document formats), different dependencies, image tooling, or runtime configuration. The health check is a startup check, not a substitute for the PR tests or a smoke turn.
- A new image built from a different commit starts in its own release directory, not on the old image's overlay. To disable the path entirely, remove `inPlaceUpdates` or set it to `false` and do a normal rollout. Old staged trees are kept under `/data/.manolo-update/<imageRevision>/`; they cost disk space but don't affect another image's selection.
- Staging and activation are separate operator steps, **not a security boundary**. The development worker has the same Unix identity as the launcher and can write to the update directory and use its local socket. Treat its PVC and credentials as belonging to the development worker; never grant it upstream merge or cluster access for this workflow.
