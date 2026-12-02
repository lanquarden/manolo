---
name: manolo-self-update
description: Workspace UI updates for Manolo. Use when developing a workspace UI change, checking a PR preview, switching or checking the signed Next.js bundle on the development worker, or preparing an operator handoff.
---

# Manolo workspace UI updates

The procedure, commands, and field names are in `docs/workspace-updates.md` in the Manolo checkout. Read it before
acting. This skill only records where an agent's authority ends.

1. **Preflight is read-only.** Resolve the exact full upstream `main` SHA, the successful `Next workspace artifact
   (signed)` job for that revision, and the unexpired `workspace-next-<sha>` artifact. Download it to a disposable
   directory and check the `next-v2` format and both revisions. Compare the artifact manifest's backend with the
   intended development worker's update status. If you cannot read that status, stop and hand off; never put cluster
   credentials on a worker.
2. **A backend mismatch ends the attempt.** Report the running worker revision and backend hash, the target revision
   and the artifact's backend hash, and the CI-published image digest for the target when one exists. Then stop: no
   activation, no route or worker-image change, and no legacy or unsigned bundle as a workaround.
3. **No implicit activation.** This skill grants no authority. Activate only when the owner explicitly asks for this
   activation on the intended development worker, and only if that worker supports it (workspace signing configured,
   update launcher reachable). Feed the exact downloaded bytes to `manolo-update ui activate <sha>` and let the
   supervisor verify signatures and compatibility. Otherwise hand the owner the workstation command and stop.
4. **Verify or hand off.** Read `manolo-update ui status` for the active revision and bundle ID, and check the worker
   process is unchanged; then reload and smoke-test, or roll back explicitly. If an activation was interrupted or its
   result is unknown, do not repeat it: read the status first and report.
5. **UI only.** No deployment, Helm, route, worker image, relay restart, merge, tag, release, or Global-context edit.
   Each needs its own explicit request.

**Developing a change.** Build and test it in a separate checkout, run the relevant tests (including browser tests for UI
changes), and open a PR. Use unsigned PR artifacts only with the localhost fixture server from a trusted checkout.

**Discovery.** An agent with a Manolo checkout finds this skill in the repo. If it is not discovered, the owner can
import it per agent through **Capabilities → Global context**: review the draft, save, then start a new private turn.
`docs/workspace-updates.md` has the import command and `docs/global-context.md` the editor behavior. Without a Manolo
checkout the runbook is not local, so hand off instead of improvising.
