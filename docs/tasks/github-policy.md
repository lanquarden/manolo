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

## Where it is enforced

| Place | Enforcement |
| --- | --- |
| Worker Task instructions | The trusted policy text is prepended to every Task child. |
| Blueprint load | A non-owned GitHub `handoff` remote is rejected. |
| Task Git | Only `task/<task id>` is created, checked, and handed off; the finish check is read-only. |
| Shell | Not enforceable here. The model is told the policy; the shell is not a sandbox. |
| Merging a Task's own pull request | Instruction-level only: no app code merges, watches CI, or verifies the merge live. |

A structured issue/PR tool is not shipped. `validateGitHubDestination` encodes the owned/third-party rule for when one
is added.
