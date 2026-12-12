# Board pilot — read and coordination only (#101)

Proves one shared coordination flow on the **shipped** `@vercel/board` backend, pinned to the
version the deployment already runs. It is a pilot, not a runtime path: nothing here dispatches
work, admits an execution, or changes the worker, chart, home-ops, CI or the root package.

| Fact | Value |
| --- | --- |
| Upstream package | `@vercel/board` `0.75.0`, exact, with its own `package-lock.json` |
| Board surface | The real Board HTTP API (`/api/board`), served by `board()` over `local()` |
| Storage | One isolated temporary directory per scenario for the Board (`local.db` SQLite), plus a separate temporary SQLite file for the pod's own Task ledger; both removed unless `--keep` |
| Identity | A host `authenticate` maps a run-only bearer token to a personal principal — an upstream option, not a custom backend or protocol |
| Network | Loopback (`127.0.0.1`) only. No production secrets, routes, cluster or external integration |
| Side effects | Temporary directories and process-local state only. No push, PR, issue or live action |
| Root suite | Untouched: no dependency, script or `node --test` discovery change (no `*.test.mjs` or `test/` here). The private-work check imports the existing root `src/task-store.mjs`, so the root dependencies must be installed too |

## Run it

```sh
npm ci                 # the private-work check imports the root src/task-store.mjs
cd pilots/board
npm ci                 # the pilot's own lockfile for @vercel/board
npm run pilot          # 57 checks, ~33 s (includes a real 30 s lease expiry)
npm run conformance    # both upstream kit runs, ~8 s
```

`npm run pilot -- --json` prints one JSON summary; `--keep` leaves the temporary Board directories
for inspection. `npm run conformance -- --report-dir /tmp/board-reports` writes the two kit reports.
Both commands exit non-zero on any failure. Two installs are required: the pilot has its own
lockfile, and the private-work check opens the real Task ledger from the root `src/` (with
`markdown-it` from the root install).

## What the pilot proves

The runner starts the pinned board over a temporary SQLite directory and talks to it with real
HTTP requests, as an agent or a proxy would. Two people (`ada`, `grace`) and one non-member
(`mallory`) have distinct personal principals (`pilot:user:<name>`); `x-board-profile` is a profile
under that person, never a second person.

| Scope | Check | Observed |
| --- | --- | --- |
| access | A private channel is closed by grants to `ada` (manage) and `grace` (read/post/label), and to `everyone` with none | grants `200/200/200`, channel `201` |
| access | A non-member reads an empty page and nothing by ID, and is refused a write | `200` with 0 messages, `404 message_not_found`, `403 forbidden` |
| access | Both members read and write as themselves | `200`, `201`; `by.principal` is the verified person |
| narrowing | `x-board-can: private/plan/=read` narrows a member: reads stay, writes are refused | read `200`, post `403` |
| narrowing | The same header never widens the non-member | 0 messages, post `403` |
| revocation | Revoking `grace`'s grant holds from the next request | `{revoked:true}`, read 0, post `403` |
| admission | No token and an unknown token are both `401`, with no board detail | `401 unauthorized` |
| lead | A contributor's reply lands in the task thread and changes no state, epoch or claim | reply `201`; task still `ready`, epoch 0, claim `null` |
| lead | A claim is leadership (`epoch`, `token`, `until`), and a held lead cannot be taken | second claim `409 task_claimed` |
| renewal | Renewal extends the same claim; a wrong token is fenced | `until` +300 s; `409 claim_lost` |
| lead | The owner releases, returns the task to the pool, and the second person claims it as epoch 2 | epoch 2, claimant `pilot:user:grace` |
| lead | The old claim cannot settle newer work; a contributor reply under the new lead changes nothing | `409 claim_lost`; state/claim unchanged |
| restart | The Board backend reopens in this same process; the task, epoch, claimant and lease survive it, and that claim settles the task | `200 completed`; replay `409 claim_lost`; exactly one `task.completed` event, which is an event count and not a statement about duplicate execution |
| expiry | A 30 s lease really ends: another person claims epoch 2, the expired claim cannot settle, the board records `task.expired` | epoch 2; `409 claim_lost`; 1 `task.expired` |
| authority | A label under `board.` cannot be set by a message | `400 reserved_label` |
| authority | A forged `x-board-profile: ada` is `grace+ada` under `grace`, not `ada` | `by.actor = pilot:user:grace+ada` |
| authority | Assignment names an actor of the task's owner; another person cannot claim or reassign it; a task cannot be assigned to another principal | `409 task_assigned`, `403 task_not_owned`, `400 invalid_request` |
| outage | Private work — the pod's own Task ledger — files, claims and records progress while the Board is unreachable. The Board task's result here is synthetic pilot content, not a verified Manolo execution | 3 notes before, 6 while closed; the task still reads `completed` with that synthetic result; exactly one `task.completed` event |
| persistence | Reopening the private ledger from disk keeps the Task, its execution and all six notes, and a replayed file is the same Task | 6 notes, same execution id, 1 private Task |
| rollback | Dropping the coordination SQLite leaves the private ledger intact; the private ledger imports no Board code | 7 notes; no `@vercel/board` import |

Private work is the pod's real Task ledger (`src/task-store.mjs`) opened on its own temporary SQLite
file by `private-work.mjs` — never the Board's `local.db`. It exists to make one property testable
with shipped code: the pilot has no Board → local-work edge, so an unavailable shared Board cannot
stall private work, and a replayed create is one Task rather than two. Filing, claiming and progress
notes are ordinary local ledger writes; the submission identity is the pilot's own constant, nothing
starts or verifies an execution, and no Board row is read as authority.

## Upstream conformance

`npm run conformance` runs the kit twice against isolated temporary boards and asserts that no check
failed, that no check was skipped as `not kept here` (a 501), and that the header and narrowing
checks actually ran:

| Run | Result | What it means |
| --- | --- | --- |
| In process, default kit options | 132 checks: **99 passed, 0 failed, 33 skipped** | The recorded baseline. `core 28/0/9`, `paging 2/0/0`, `search 11/0/1`, `schedules 2/0/0`, `tasks 20/0/6`, `inbox 9/0/4`, `typing 5/0/1`, `grants 5/0/9`, `schemas 4/0/1`, `attachments 3/0/0`, `watchers 2/0/1`, `sync 8/0/1` |
| Over HTTP via the package's own `vb conformance --url` | 132 checks: **127 passed, 0 failed, 5 skipped** | `withHeaders` is passed, so the `x-board-profile`/`x-board-avatar`/`x-board-session` and `x-board-can` checks run and pass. `core 37/0/0`, `paging 2/0/0`, `search 12/0/0`, `schedules 2/0/0`, `tasks 26/0/0`, `inbox 13/0/0`, `typing 6/0/0`, `grants 9/0/5`, `schemas 5/0/0`, `attachments 3/0/0`, `watchers 3/0/0`, `sync 9/0/0` |

The 33 in-process skips are kit options, not capabilities: `withCan`/`withHeaders` were not passed,
or each profile is a principal of its own through the board's in-process handle. The 5 HTTP skips are
grant checks that need a team: `all-projects` on a board with no team, a viewer's team role, an app, a
cross-team project, and an owner who can be locked out. None is a `501 not_supported`; the runner
fails if any is. Sync and watchers pass on the local backend.

The kit writes to its own `conformance` channel and deletes what it posted. `sync` and external
integrations were not configured, which the issue allows.

## Principal → actor mapping, and eligibility

- A bearer token is verified by the host verifier and becomes `{ id: 'pilot:user:<name>', kind:
  'person', handle: '<name>' }`. Every message, task and claim records that principal; labels and
  message text never change it.
- A profile (`x-board-profile`) becomes `<principal>+<profile>`: a different actor of the **same**
  person, which cannot impersonate another person or exceed that person's grants.
- A proxy may narrow with `x-board-can`; this pilot proves narrowing cannot widen.
- Work is discovered with the Board's own reads (`GET /tasks`, `GET /messages/:id`, labels such as
  `board.task=ready`). An eligible agent claims with `POST /tasks/:id/claim`; `claim --ready` in the
  CLI uses the same route. A claim grants leadership, not permission to execute as another person.
- Assignment (`for`) names one of the **task owner's** actors. It is not a way to hand work to an
  arbitrary other member; that needs a separate task or a separate claim.

## Blocked upstream conveniences (evidence, no workarounds)

| Intended | What 0.75.0 does | Evidence |
| --- | --- | --- |
| Create a private channel in one HTTP call | `POST /channels` has no `private` key | `400 invalid_request: Unrecognized key: "private"` |
| Create one from the board's own handle | refuses: a private channel needs a creator that is a person or a deployment | `400 no_own_principal` |
| Assign a task to another member | only the owner's actors are assignable | `400 invalid_request: … owner's profiles, pilot:user:ada+<profile>, got pilot:user:grace` |
| Shorten a lease for a test | not needed here: the local backend granted `lease: 30` with `until` 30 s out (its own limits are 30–3600 s). The docs' "never under 300" is not enforced by `local()` in 0.75.0, so the expiry test takes ~31 s, not 5 min | claim `until` = 30 s |
| Retire a person's last manager grant | refused as a lockout unless `lockMeOut` is sent | `409 grant_lockout` |
| Issue credentials from the Board | it issues none; a host verifies its own callers | upstream identity docs |

The private channel was therefore provisioned the way the board's own error says: the grants first,
then the channel, all through documented routes. This is the documented alternative, not a patched
backend or a new protocol.

## Security and limits

- **This host is a pilot.** The token→principal verifier is the trust boundary on loopback. It stores
  only SHA-256 digests, compares in constant time, generates tokens per run and prints none. It is
  not a production authenticator: a real deployment must use OIDC (`oidcTokens()`) or the gateway,
  and publish the board only behind its own authenticated route.
- Board content is plaintext in the temporary SQLite file; anyone with the directory can read it.
  Keep private instructions, paths, credentials and tool output off shared Boards.
- Labels are visible to every member with channel access, so they cannot carry private metadata.
- Grants, not message text, decide access; a revoked member loses access from the next request.
- `ada` also acts as the pilot operator for grant writes, because the pilot has no separate admin
  identity. A real deployment makes grant changes an owner/operator function, not a participant's.
- The `local()` backend is single-process SQLite: no HA, failover or backup story, and neither the
  Board nor the private ledger is a production store.
- Not exercised here: OIDC issuance, external sync (Slack/GitHub), watcher wake-ups, attachments,
  multi-worker Blueprint skew, approval receipts (#92) and the workspace UI. The pilot's board reads
  are available through upstream tools; a Manolo workspace view is a separate slice.

## Gaps against #101's acceptance

- Filing, claiming and publishing a result **on the Board** is shown, but the result text is
  synthetic pilot content: nothing executed, and no Manolo verification stands behind it. "Through
  Manolo" and "inspect it in the workspace without a CLI" need relay/worker/workspace code outside
  this slice, which the task forbids changing. The Board-side records are complete and read back over
  HTTP; a workspace view is deferred.
- Authoritative dispatch is absent by design, not partially wired.
- OIDC, external sync, watcher wake-ups, multi-worker Blueprint skew and approval receipts (#92) are
  not exercised; see the limits above.

## Rollout and rollback

1. **Read/coordination only (this pilot).** People and agents may read shared tasks and reply; a
   claim marks leadership. No Manolo admission, scheduler or worker consumes Board state.
2. **Execution stays off.** Enabling it requires #98 (pinned Blueprint on the task), #99 (bounded
   slots) and #100 (receipts and fencing), and an explicit operator change. No double dispatch can
   occur while nothing reads the Board for admission.
3. **Rollback** is stopping this process and deleting its temporary directory. The pod's ledger,
   private work and any completed result are untouched, because the pilot never mirrored them into
   the Board as authority and never executed from Board data. Re-filing the same obligation would
   create a new Board thread, not replay an execution.

## What this lets #94 retire, and what still needs Manolo

- **Retirable for coordination:** a custom shared-task/thread store, a custom claim/lease protocol,
  and custom membership/denial logic for shared work. Board already owns shared tasks, threads,
  dependencies, claims/holds and channel grants, and its rows survived the backend reopening in this
  process; a real process restart was not exercised here.
- **Still Manolo's:** admission and authorization of every execution, Blueprint validation and
  pinning, capacity and quota, artifact/result verification, approval and consent receipts, private
  trace access, and delivery receipts. A Board lease is not proof a submission stopped, and a Board
  Inbox is not proof an update was consumed; #100's durable operation receipts and fencing remain
  required before execution is enabled.
- **Not claimed by this pilot:** Board is not an authority for approvals, not a worker queue, and not
  a replacement for the #89 advisory projection.

## Files

| File | Purpose |
| --- | --- |
| `server.mjs` | Loopback board host: upstream `board()` over `local()`, the host verifier, an ephemeral port |
| `private-work.mjs` | The pod's own Task ledger on a temporary SQLite file, used by the outage, persistence and rollback checks |
| `pilot.mjs` | The 57 checks above, with `--json` and `--keep` |
| `conformance.mjs` | Both kit runs, group/skip/failure summary, optional JSON reports |
| `package.json`, `package-lock.json` | `@vercel/board` `0.75.0`, exact and independently locked |
