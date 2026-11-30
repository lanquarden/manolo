---
name: manolo-self-update
description: Workspace UI updates for Manolo. Use when developing a workspace UI change, checking a PR preview, or handing a merged change to the Pepijn operator.
---

# Manolo workspace UI updates

1. Read `docs/workspace-updates.md` in the Manolo checkout for the preview and operator workflow. Develop the change in a separate checkout, run the relevant tests (including browser tests for UI changes), and open a PR for owner review. Report the PR and test results. Use unsigned PR artifacts only with the localhost fixture server from a trusted checkout.
2. After merge, verify the full merged SHA on upstream `main` and report it with the workspace job result. Hand the owner `bash tools/preview-ui <full-merged-sha>` with the SHA filled in. If the job is pending or failed, say the signed artifact is not ready. An incompatible backend needs a normal rollout first; the owner can retry against the new baseline.
3. Stop at handoff. The owner approves the PR and runs the operator command on the workstation. PR approval, deployment edits, operator commands, and release promotion require separate explicit authority; this skill grants none.

**Owner setup:** If the agent does not discover this repo skill, import it at `.agents/skills/manolo-self-update/SKILL.md` in **Capabilities → Global context**, review, and save. See `docs/global-context.md` for editor behavior and `docs/workspace-updates.md` for the import command.
