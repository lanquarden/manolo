# GitHub operating policy

This is the trusted policy the worker puts in a Task's instructions, and the validation this service applies to a
structured remote. It is not shell enforcement: the pod has `git` and may have GitHub credentials, so a shell command
can do what the shell can do. The policy binds the model's instructions and the remotes the service itself accepts.

## Accounts and destinations

- `lanquarden` (personal) and `manolo-mistalibio` (agent) are **owned** accounts.
- Issues and pull requests to an owned account are allowed by default.
- A third-party destination needs the owner's explicit request. An owned fork as the source is not that permission.
- Forking a third-party repository and pushing scoped Task branches to a configured owned fork is allowed, whatever the
  upstream owner.

## Task handoff

A Blueprint repository may configure a `handoff` remote. It must be a local operator path or a GitHub remote owned by
`lanquarden` or `manolo-mistalibio`; another GitHub owner fails startup. A Task pushes its own `task/<task id>` branch
to that remote. `finish` verifies the branch and exact commit read-only.

Never push to `main`, merge, or deploy unless the owner asks for that step. Merge stays a separate decision, and the
only standing ask is the [merge exception](#merging-a-tasks-own-pull-request) below; nothing else in this service merges.

## Merging a Task's own pull request

The owner's standing instruction adds exactly one merge permission, and it is instruction text in the policy above, not
an action the app performs. A **standalone implementation Task** whose repository is `lanquarden/manolo` may
squash-merge **its own** pull request into `lanquarden/manolo:main`, and only when every gate is checked against what
the child reads live from GitHub:

- the pull request is that Task's, from its handed-off `task/<task id>` branch, and the live head still equals the
  handed-off commit;
- it is non-draft and mergeable with no conflict;
- required **Tests** and every check that applies to the change are green — a missing, pending, or failed check is not
  green, while a job skipped because an expected event does not run it is fine;
- if `main` moved since handoff, the child integrates it and re-verifies before merging.

The merge itself is head-pinned (`gh pr merge --squash --match-head-commit <commit>`), never with an admin override,
and never with branch deletion: the read-only `finish` handoff check must still find the Task branch at that exact
commit. A failed gate, a refused merge, or an uncertain outcome is reported with the branch left in place; an
interrupted write is not retried. An explicit per-Task stop-at-PR, a pending separate review, requested changes, a
draft, a conflict, another active hold, or a permission that disallows merging take precedence. The exception covers no
other repository, deployment, direct push to `main`, release promotion, or review Task, and it never authorises
merging someone else's work.

There is no auto-merge service, no CI watcher, and no GitHub credential broker behind this. `finish` still records
structural evidence only: it neither merges nor verifies the merge.

## Structural finish refusals

A refused `finish` is answered with one [`src/refusals.mjs`](../../src/refusals.mjs) contract, the same shape every converted
Task-tool boundary uses: the stable code, the rule responsible, the measured shape of what was sent, what already passed,
and the moves that remain. It is returned as the result's one error diagnostic - `refusalResult`, the same producer path as
the post-yield denial - so the model reads the contract once and the owner's authorized Task detail can show the same
facts. The code is one this boundary already records, so a caller matching `pull_request_required`, `dirty_worktree`,
`ignored_worktree_files`, `handoff_required`, `handoff_missing`, `handoff_mismatch` or `workspace_check_failed` keeps
matching. A code outside that fixed set is masked to `workspace_check_failed` rather than echoed. The execution still
records the same `finishRejected` code and the ledger still records `finish_rejected`; a refusal is never an accepted
finish.

| Boundary | Rule | Faults | Measured | Move |
| --- | --- | --- | --- | --- |
| Required pull request | `finish.pull_request` | `pull_request_url_required`, `pull_request_url_shape`, `pull_request_commit_required`, `pull_request_commit_mismatch`, `pull_request_destination_mismatch`, `commit_missing`, and `pull_request_evidence_invalid` for a fault this build does not name | the URL's shape (`string` or `missing`) and length, never its text | retry with `pullRequestUrl` citing an existing pull request the Task may point at; no action when no commit exists. The refusal never asks for a pull request to be created or re-opened |
| Workspace and handoff evidence | `finish.evidence` | the check's own fixed code (`dirty_worktree`, `ignored_worktree_files`, `handoff_required`, `handoff_missing`, `handoff_mismatch`, a Git failure) | that code as `observed.evidence` | retry after repairing the workspace |

The validator's and the Git check's own sentences are not forwarded. A pull-request URL can name another owner's
repository, and a check sentence can name a worktree file, the handoff URL or a local operator path; those are exactly
what a refusal must not echo. The accepted canonical URL, exact commit and configured destination are unchanged:
`validatePullRequestEvidence` still decides them, and a refusal never suggests a destination, repository, merge or any
other authority. Retrying with the URL of an existing, permitted pull request is the only move the pull-request refusal
offers; it neither creates one nor re-opens one.

## Where it is enforced

| Place | Enforcement |
| --- | --- |
| Worker Task instructions | The trusted policy text is prepended to every Task child. |
| Blueprint load | A non-owned GitHub `handoff` remote is rejected. |
| Task Git | Only `task/<task id>` is created, checked, and handed off; the finish check is read-only, and its refusal names the check code rather than a worktree file, handoff URL or operator path. |
| Shell | Not enforceable here. The model is told the policy; the shell is not a sandbox. |
| Merging a Task's own pull request | Instruction-level only: no app code merges, watches CI, or verifies the merge live. |

A structured issue/PR tool is not shipped. `validateGitHubDestination` encodes the owned/third-party rule for when one
is added.
