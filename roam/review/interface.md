# E3 review pipeline interface

Input is a disposable Git worktree with an implementation commit on top of a fixed base,
normally the implementation E1 produced. E3 never writes the target worktree and never
pushes, fetches a remote, or runs in the home shell.

Invocation (Node 26 path used by this checkout):

```sh
roam/node_modules/node-linux-x64/bin/node roam/review/pipeline.mjs \
  --target <target.json> --output <evidence-dir>
```

`target.json` is the E1 target handoff (paths are local absolute paths, use the JSON types shown):

```json
{
  "taskId": "e1-task",
  "worktree": "/absolute/path/to/disposable/worktree",
  "base": "<40 or 64 hex base commit>",
  "commit": "<40 or 64 hex implementation commit; omit to bind clean HEAD>",
  "validate": ["<command>", "<arg>", "..."],
  "review": { "requiredPaths": ["src/file"], "forbiddenPaths": ["..."] },
  "access": { "granted": "yes" },
  "cancelled": "no"
}
```

`access.granted` must explicitly be `"yes"` or `true`. Atomically replace the target file to revoke
access, cancel or mark execution lost. E3 rereads controls before validation, review and draft publication;
an unreadable file or changed task/worktree/base/commit blocks progression. Only omission of `commit`
selects clean HEAD; an invalid supplied commit blocks. `validate` must be a nonempty command array.
It runs once in bubblewrap against a disposable writable copy of the exact commit, without network
or home access. `review` may supply deterministic required
or forbidden repo-relative path rules; the reviewer always checks exact commit and base,
the non-empty diff, and diff hygiene in a separate read-only bubblewrap context. For an
E1 result carrying `{workspace,session,machine,folder,base}`, supply the E1 worktree path
and commit in this descriptor (E1's fixture output is the target, not another authority).

Steps are deterministic and make zero model calls: target clean/exact bind -> validation ->
independent review -> local draft. A passing review (`go` or `go_with_nits`) writes
`draft.md` and `draft.json` and publishes `evidence.json` atomically with exactly seven
string values: `{taskId, commit, base, verdict, checks, draft, nextAllowedAction}`. `verdict` is
`go|go_with_nits|no_go|unstated`; `checks` is `name:status` entries joined by `;`;
`draft` is `draft.md` on success and `""` when progression is blocked. Failures still
publish trusted `evidence.json` (and `inbox.json` with `verdict`, failing checks and
`nextAllowedAction`) but never write a draft. The output directory also holds
`result.json` (`modelCalls: 0`, `authority.merge/deploy: false`) and, when review ran,
`review.json` with the independently inspected base/commit, diff hash, files and
`readOnly: true`; `validation.log` records the sandboxed validation output. Exit status is
0 when a local draft is produced, 1 when the gate blocks progression (evidence is still
published), and 2 for malformed invocation. Home displays the same next action as the Inbox. Success means `human_review_local_draft` only;
no approval authorizes merge or deployment.

Run the reproducible positive, negative and concurrency proof:

```sh
roam/node_modules/node-linux-x64/bin/node roam/review/proof.mjs
```
