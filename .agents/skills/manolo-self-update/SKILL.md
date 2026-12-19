---
name: manolo-self-update
description: Workspace UI updates for Manolo. Use when developing a workspace UI change, checking a PR preview, switching or checking the signed Next workspace on the development worker, or preparing an operator handoff.
---

# Manolo workspace UI updates

The procedure, commands, and field names are in `docs/workspace-updates.md` in the Manolo checkout. Read it before acting. This skill only records where an agent's authority ends.

1. **Develop in a separate checkout.** Run the relevant tests (including browser tests for UI changes) and open a PR for owner review. Report the PR and the results. Use unsigned PR artifacts only with the localhost fixture server from a trusted checkout.
2. **Historical preflight is read-only.** CI no longer publishes signed Next artifacts. For an already-produced historical bundle only, take the artifact's recorded full SHA as input; find its successful historical **Next workspace artifact (signed)** job and unexpired `workspace-next-<sha>` artifact; check the `next-v2` format and both revisions. Compare `.manifest.backend` with the intended development worker's `manolo-update ui status`. A pending or failed historical job, or a backend mismatch, means report both revisions and stop. Current development uses the unsigned PR preview and local packaging described in `docs/workspace-updates.md`.
3. **No implicit activation.** This skill grants no authority. Activate only after a successful historical preflight, exact backend match, and the owner's explicit request for activation on the intended development worker, and only if that worker supports it (workspace signing configured, update launcher reachable). Feed the exact downloaded bytes to `manolo-update ui activate <sha>` and let the supervisor verify signatures and compatibility. The historical `tools/preview-ui <full-historical-sha>` helper also activates; never hand it off as a preflight or without those same conditions. Never put cluster credentials on a worker.
4. **Verify or hand off.** Read `manolo-update ui status` for the active revision and bundle ID, and check the worker process is unchanged; then reload `/` and smoke-test, or roll back explicitly. If an activation was interrupted or its result is unknown, do not repeat it: read the status first and report.
5. **UI only.** No deployment, Helm, route, worker image, relay restart, merge, tag, release, or Global-context edit without its own explicit request. A normal image rollout serves its bundled Next workspace at `/` with no artifact activation, so a change that needs a different backend is an operator rollout, not a hot update.

**Owner setup:** If the agent does not discover this repo skill, import it at `.agents/skills/manolo-self-update/SKILL.md` in **Capabilities → Global context**, review, and save. See `docs/global-context.md` for editor behavior and `docs/workspace-updates.md` for the import command. Without a Manolo checkout the runbook is not local, so hand off instead of improvising.
