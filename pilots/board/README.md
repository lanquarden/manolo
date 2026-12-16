# Board pilot — read and coordination only (#101)

Proves one shared coordination flow on the **shipped** `@vercel/board` backend, pinned to the
version the deployment already runs. The original coordination pilot does not dispatch work.
Separate process proofs exercise the real worker in isolation; nothing here enables live dispatch.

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
npm run assignment     # #98 metadata on a real Board: 88 checks, ~1 s, pilot install only
npm run card           # #98 rendered card and filter in Chromium: 64 checks, ~2 s, pilot install + Chromium
npm run conformance    # both upstream kit runs, ~8 s
npm run recovery       # opt-in #100 slice: 79 checks, ~2 s, no root install needed
npm run filing         # opt-in #100 slice: 89 checks, ~2 s, no root install needed
npm run admission      # opt-in #100 slice C: 77 checks, ~33 s (real 30 s lease expiry + Pi Durable)
npm run plans          # opt-in #95/#97 slice D: 19 checks, ~1 s (declarative plan compiler + 5-impl benchmark)
npm run fairness       # opt-in #99 slice: 82 checks, ~1 s (two real Boards, one worker, Pi Durable)
npm run decision       # opt-in #100/#92 slice: 64 checks, ~1 s (real Board + real ledger, under `timeout`)
npm run hold           # opt-in #96/#100 slice: 25 checks, ~2 s (Board execution-hold + #99 capacity + Pi fencing)
npm run cancel         # opt-in #100 slice: 18 checks, ~1 s (cancellation-vs-finish race on real Board + ledger)
npm run dispatch       # wire checks + one assignment; optional built workspace browser pass
npm run dispatch:joined # two Boards + one worker slot, API only
npm run e2e            # opt-in #101 end-to-end two-agent pilot: ~33 s (Board + 2 pods + Chromium)
npm run benchmark97    # opt-in #97 §6 / #106 before-vs-after benchmark on #101 path: 26 checks (27 with --evidence), ~32 s (Board + Pi + Chromium)
```

Every `npm run decision` execution is wrapped in `timeout -k 5s 60s`, and its output goes to a log file,
never a pipe to `tail`: an earlier revision of the slice leaked a Board listener, finished its 23
passing checks, and then held the process alive for five hours. GNU coreutils `timeout` is a
prerequisite of that script (`timeout --version`); the other pilots inherit the same discipline from
the caller.

`npm run pilot -- --json` prints one JSON summary; `--keep` leaves the temporary Board directories
for inspection. `npm run conformance -- --report-dir /tmp/board-reports` writes the two kit reports.
`npm run plans -- --evidence "$(mktemp -d)/manolo-97-plan.md"` additionally writes the run's observations as one
read-only Markdown snapshot (see [below](#declarative-plans-and-97-5-implementation-benchmark-95-isolated));
`npm run recovery [-- --json] [-- --keep]` runs the lost-completion-acknowledgement slice described
below; `npm run filing [-- --json] [-- --keep]` runs the filing-to-linking slice; `npm run admission
[-- --json] [-- --keep]` runs the claim-to-admission, live Pi fencing, and delivery/outage slice
(imports root `src/task-store.mjs`, `src/task-update.mjs`, and `@earendil-works/pi-durable`, so root
dependencies must be installed). All are opt-in and
neither `npm run check` nor the pilot run invokes them. All commands exit
non-zero on any failure. Two installs are required for the pilot: the pilot has its own lockfile, and
the private-work check opens the real Task ledger from the root `src/` (with `markdown-it` from the
root install). `npm run recovery` and `npm run filing` need only the pilot's own install. `npm run assignment` also needs
only the pilot's install: it imports the pure metadata module and the loopback host, never the root
`src/`. It is opt-in: neither `npm run check` nor `npm run pilot` invokes it. `npm run card` needs the
pilot's install, `chromium` and the root `fixtures/workspace-chromium.mjs` (plain Node, no root npm
install); it is opt-in the same way. `npm run fairness` needs both
installs, because it opens the real Task ledger and drives real Pi Durable; it is opt-in in the same way,
and `test/board-fairness.test.mjs` proves its decision procedure without a Board, a store or a clock.
`npm run decision` also needs both installs - it imports `src/task-store.mjs` for the parked Task, its
offer and its first-wins receipt - and it is opt-in in exactly the same way. `npm run hold` also needs
both installs - it imports `src/task-store.mjs`, `src/execution-health.mjs` and `@earendil-works/pi-durable` -
and is opt-in under `timeout -k 5s 60s` in the same way. `npm run cancel` also needs both installs - it
imports `src/task-store.mjs` over the real Board - and is opt-in under `timeout -k 5s 60s` in the same
way. `npm run e2e` is the opt-in `#101` end-to-end two-agent pilot (`e2e-pilot.mjs`, under
`timeout -k 5s 90s`): it needs both installs and Chromium, and drives two separate personal pods (`ada`
and `grace`, each with its own `src/task-store.mjs` ledger and Pi Durable `Harness`), `src/authority.mjs`
Ed25519 signed admission, `cancel-finish-receipts.mjs` / `admission-receipts.mjs`, and per-principal
read-only `card-viewer.mjs` inspection in headless Chromium. Like the other pilot scripts, it is an
isolated proof only: shared Board dispatch remains disabled in production, and no `src/`, `web/`, or
Helm chart runtime path imports it. `npm run benchmark97` is the opt-in `#97` §6 / `#106` before-vs-after
five-implementation benchmark (`benchmark-97.mjs`, under `timeout -k 5s 120s`, supporting `--json`, `--keep`,
and `--evidence <fresh-path>`): it needs both installs and Chromium, and runs both a scripted persistent
Orchestrator Task workflow and the declarative plan on the `#101` shared Board path back-to-back on the
same 5-implementation + 5-review (with `no_go` remediation) + 1-integration workload. Like the other pilot
scripts, both are isolated pilot proofs only: shared Board dispatch remains disabled in production, no `src/`,
`web/`, or Helm chart runtime path imports them, and no legacy coordination paths are deleted. If `pilots/board/node_modules`
is a symlink to another checkout, remove it with `unlink` and run `npm ci` here; a shared pilot install is
not evidence about this revision.

## Contributor inspection

From the repository root, `npm --prefix pilots/board run inspection` exercises the real relay and
pinned Board with temporary personal credentials. The API pass traps worker calls, checks exact
narrowing, sibling denial, a nonmember, paging, label filtering and redaction, then revokes a
grant and stops Board. With `MANOLO_NEXT_WORKSPACE_DIR="$PWD/web/out"` set, it also opens the
built workspace in Chromium with its own fixture worker and checks the filtered list, completed
detail and denial on Refresh after real revocation. See [local checks](../../docs/local-development.md#run-the-built-workspace-tests).
This run includes blocked and waiting tasks, exposing a closed hold kind and dependency count only.

Run `MANOLO_NEXT_WORKSPACE_DIR="$PWD/web/out" npm --prefix pilots/board run e2e` to follow a
worker-signed completion into the built Shared panel. Without the export this still checks the
relay API and the separate pilot card viewer, not the Next panel. The assignment block used by
that viewer is **fixture data**. The production reader ignores it.

1. The pilot loads an independent worker catalog, seals the resolved snapshot and binds its
   revision, base, actor, Board coordinates and epoch to the signed turn and Pi request. The
   provider is deterministic, not live inference. It checks the Pi requests for the pinned
   instructions, model and provider and offers only the registered `git_commit` tool in the pin,
   not the unrelated hold tool. Lifecycle operations run directly in the harness, not as model
   tools. The public pin describes the assignment, not a fingerprint of all served tools.
2. [The issuer](public-finish.mjs) requires a settled, accepted finish on the exact local execution
   and submission, the admitted snapshot and profile, a locally permitted public tuple and a
   clean git HEAD directly above the
   admitted base. Only then does it sign `passed` with a disposable Ed25519 key. This means
   the handoff check passed, not review approval or permission to merge.
3. The bounded `manolo.outcome.v1` note carries public aliases, revisions, code, an opaque
   commitment to the local attempt and its signature, not commit IDs, submission IDs, tokens or
   a summary. It goes in the same Board completion as the outcome, not in an editable post.
   [The receipt](cancel-finish-receipts.mjs) preserves those bytes. The pilot drops the acknowledgement,
   reopens SQLite and proves the matching event and actor by read, without repeating the effect.
4. Grace reads both list and detail via the [relay](../../docs/architecture.md#optional-worker-evidence).
   An edited label and forged reply cannot change the pin. Real revocation removes it on Refresh.

The pilot issuer above stays isolated. Separately, `npm run dispatch` runs the [wire checks](transport.mjs)
and [real relay and worker](dispatch.mjs) with an ephemeral private Board and fixture model.
It verifies the [single-assignment path](../../docs/architecture.md#one-shared-assignment), including
claim token recovery (re-derived on the worker, never stored as a bearer in SQLite),
owner approval, private scheduling, signed completion, contributor inspection
and retry. It provisions no live credentials or readers.

From the repository root, `npm --prefix pilots/board run dispatch:joined` runs the same pilot with
`--joined` (also required in the PR workspace job). Two independent loopback Boards have different
tokens and instances but the same numeric root ID, channel, assignee and input. Ada reviews and
approves each on one placed turn at `/api/turns/:clientId/board-dispatch/:board/:id`. Grace cannot
approve either, and swapping the review digests must fail without a claim or a local Task.
Each fresh approval returns `queued` and a distinct Task ID. Approve six east roots before
six west roots. The fixture model holds the first submission while an interactive turn finishes,
the only background slot stays occupied and eleven roots stay ready. On the first east root,
the loopback host returns 503 after committing the claim. Kill the worker; require the same
epoch after exactly one recovery POST, without reapproving. Kill it again with Pi live and
deny east's worker requests. The slot, execution and submission must survive unchanged, even
while the interactive turn finishes. Reconnect and return 503 after committing completion:
the signed outcome must be confirmed from Board evidence without another completion POST.
Durable finish order must
alternate east/west for all twelve, FIFO within each Board. After verifying every completion,
restart the worker, retry every approval and check that only Ada's detail views link to the
exact private Tasks. No browser or live Board is needed.

`npm --prefix pilots/board run dispatch:hold` exercises a [joined stop](../../docs/architecture.md#joined-stops-and-decisions)
in the same PR job, separately from the pilot-only `hold` recovery checks. One loopback root
is filed as the assigned profile. A fixture model calls `post_inbox` in the real Pi worker.
Check the attributed epoch-one block and its commitment against the parked offer before Ada
answers through the relay. Cut worker access after unblock, kill and reopen the worker, then
replay the answer. The approval and human receipt must not change. No slot or answer delivery
is allowed before reacquisition. The same Pi submission must finish with the private answer;
Grace must see one verified epoch-two outcome, not the answer. No browser or live grants required.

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

## Lost completion acknowledgement (#100, first slice)

`npm run recovery` is an opt-in fault-injection run for **one** #100 boundary: a verified result was
committed locally, the outcome of publication was lost, and the pod has to repair without a second
effect. It is deliberately narrow. No worker, scheduler, chart, projection or workspace code calls it;
nothing here dispatches an execution, admits a submission, or reads a Board row as the authority for a
Manolo Task. The other #100 boundaries (filing → linking, claim → admission, decision → unblock →
resume, outcome → conversation delivery) are not in this slice.

| Fact | Value |
| --- | --- |
| Helper | `completion-receipts.mjs`: one durable SQLite receipt per completion operation, plus `reconcile()` |
| Receipt store | Its own temporary SQLite file — never the Board's `local.db`, never the Task ledger |
| Test | `recovery.mjs`, over the same loopback `startBoard` the pilot uses |
| Result payload | A fixed synthetic fixture, `SYNTHETIC_RESULT_BODY`. Nothing executed, and no Manolo verification stands behind it |
| Invoked by | Nothing automatic. `npm run recovery` only; not `npm run check`, not `npm run pilot` |
| Side effects | Temporary directories and caller-supplied tokens only. No production secret, route, cluster or live action |

### Two identities, and what a publication must bind

```
resultCommitment = sha256({v, submission, body})          // the exact admitted submission and result bytes
operationId      = sha256({v, board, task, epoch, result}) // the stable operation identity
```

The operation identity is scoped by exactly **(board, task, claim epoch, submission/result
commitment)**. `board` is a caller-supplied stable identifier, never the Board's URL: the pilot's board
binds a new ephemeral loopback port every time it starts, and an operation that moved with the port
could not be reconciled after a restart.

`reconcile()` is given only the claim's **public metadata** (`epoch`, `actor`, `until`); the token stays
in the caller-supplied publish closure, so no function here accepts one and a token cannot reach a
receipt row or a log line. The test proves that by scanning the receipt file, its WAL, every row and
every attempt row for the run's token, and by counting the reads and writes each case actually makes.

A publication therefore requires all of the following, and a refusal in any of them sends nothing:

- the supplied **board identity** equals the receipt's, and the authoritative read is the receipt's own
  **task id** — a read of another task can never settle this operation;
- the **receipt epoch, the lease epoch and the authoritative task epoch are all equal**: an older
  receipt with a real newer lease, and a newer receipt with a real older lease, are both refused;
- the lease names **this operation's actor**, and the authoritative claim is held by that actor;
- the lease expiry is a **string that parses to a finite future instant**, and the authoritative claim's
  own expiry is readable and in the future (`NaN` is not a date, and a minimum is not an expiry);
- a **durable CAS** reserves the one attempt first, so a concurrent or re-entrant reconcile finds it
  reserved and writes nothing.

The reservation is a **token, not a flag**. `claimPublication` writes a `publishing` marker together with
an opaque reservation token and returns it to the caller that will publish; leaving `publishing` is one
transaction that re-reads the row as it is now and requires that token. So a second reconcile cannot
settle a receipt an attempt is still writing — not on its own lease refusal, not on a Board outage, and
not on proof it read while the write was out — and it returns `publish-in-flight` instead. Every handle
opened on the same receipt file in one process shares that live-reservation registry, so two handles
behave like two calls rather than like two strangers. Only the attempt that took the reservation
releases it.

Reasons and notes are a **closed vocabulary**: a fixed template per reason, interpolating only validated
integers and the helper's own state names. A thrown message, a Board error code, a lease field or a
reader's failure is never stored, returned or logged — a thrown string can carry a secret. The store
itself refuses a reason outside the vocabulary, and the test plants `test-token-marker` in a thrown
message, a Board error code and a reader failure and finds it in none of them.

Receipt states are monotone: `prepared` and `unresolved` may enter `publishing`, `publishing` may only
conclude, and a settled receipt never moves again. `publishing` is written durably *before* the write is
sent, so a crash mid-publication is visible. A receipt left `publishing` by a crash is repaired by
reading only, and never publishes in the same call.

A publication is also only **accepted when the Board's answer names this task**: an accepted answer about
another task is `unresolved`/`publication-mismatch`, and the read that follows it must be this task's
completed result with these exact bytes, or the outcome stays `unresolved`/`accepted-unverified`. When
the write is accepted and the bytes match but the Board's completion event names **another actor** — or
several events disagree — the receipt stays `unresolved` (`attribution-conflict`, `attribution-ambiguous`)
rather than `published-unattributed`: a contradictory record is not the documented absence of one.

### Why text is not authorship

The published bytes are the fixture plus a correlation marker, `[pilot-op <operationId>]`. A marker is
copyable, so the marker alone never proves this pod wrote anything. `reconcile()` therefore asks two
questions and needs both answers for `published`:

1. Is the Board's authoritative result **at this operation's epoch** byte-identical to the commitment?
2. Does the Board's own `task.completed` event for that epoch name **this operation's actor** as the
   completer? (Upstream `0.75.0` records `payload.by`, `payload.epoch` and `payload.result` on that event.)

A matching result without a corroborating event is `published-unattributed`: the exact bytes are there,
authorship is not established, the note says so, and nothing is republished. A different epoch or
different bytes is `superseded`.

### What the run proves

Every case counts the completion POSTs that actually left the process and reads the Board's own event
stream, so "one effect" is an observation rather than a claim.

| Fault injected | Observed |
| --- | --- |
| Crash before publication: receipt committed, then the store handle and publishing process are gone | 0 completion POSTs while crashed; the receipt survives with one operation identity; a replayed `prepare` is the same operation; recovery without a live claim writes nothing and says a new claim cannot publish this operation; with the live claim exactly **1** POST, `published`, one `task.completed` whose `by.actor` is `pilot:user:ada`; further reconciles write nothing |
| Board outage at reconcile time | the Board is really unreachable; `unresolved`, **0** completion POSTs, repeatedly; the receipt keeps its commitment; after the Board restarts on the same data the operation identity is unchanged, exactly **1** POST publishes it, and the next reconcile writes nothing |
| Lost acknowledgement after commit, then a cold client restart | the POST committed (the Board reads back completed) and the reply was lost: `unresolved`, **1** POST total; a new receipt handle and a new Board client then repair it to `published` with **0** POSTs, so the case ends with one write, one completion event and one result |
| Foreign claim, different result | a second epoch settles the task: the stale lease publishes nothing locally (**0** POSTs) while the Board's own fence refuses the direct stale write with `claim_lost` and leaves the newer claim untouched; the receipt becomes `superseded` with 0 writes and this operation's bytes are absent |
| Foreign claim, byte-identical result | the new claimant completes with this operation's exact published bytes: the Board holds them and its event names `pilot:user:grace` at epoch 2, and the receipt is `superseded`, not `published`, with 0 writes — identical visible text does not become our authorship |
| Own write committed, completion event not readable | the Board holds our exact bytes at our epoch but the completion event is not visible to the reader: `published-unattributed` with the uncertainty stated and **0** further writes |
| A real newer lease against an older receipt (and the reverse) | both are refused (`lease-epoch-mismatch`), **0** POSTs, and the task stays the second person's live claim |
| Nine malformed leases: unparseable, missing and numeric expiry, expired lease, fractional/string/zero epoch, missing actor, no lease | each is refused with its own reason, **0** POSTs across all nine, and no malformed value is stored |
| Foreign board identity, no board identity, a read of another task | `board-identity-mismatch`, `board-identity-missing`, `task-identity-mismatch`; **0** completions on either task |
| Interrupted publication, then a re-entrant reconcile | the durable `publishing` marker survives a cold restart: the first reconcile repairs by read only (**0** POSTs), the next publishes once; a reconcile that arrives while an attempt is live returns `publish-in-flight` without a single read or write, and the two overlapping calls produce exactly **1** write and **1** completion |
| Monotonicity | a published receipt refuses to regress to an earlier state, and a settled receipt is not re-read or re-written |

### Deterministic guard cases

`test/board-completion-receipts.test.mjs` runs in `npm run check` and needs neither a Board nor a clock.
Every interleaving is decided by an explicit gate, so each case is the same on every run:

| Case | What it settles |
| --- | --- |
| A competitor settles a receipt an attempt is still writing | the reproduction of the duplicate: one competitor's lease refusal once cleared a live reservation and a third call sent a **second** write. Now the refusal, the competitor's Board outage and the competitor's proof are all refused (`publish-in-flight`), the durable marker and its reservation survive, and the case ends with **1** write |
| Two independent handles on one receipt file | the second handle sees the live reservation rather than a crash, cannot publish, cannot settle it through `record`, and writes nothing; after the publisher concludes it reads `settled` |
| An interrupted attempt, a century later | the marker is repaired by reading (`interrupted-publication`, **0** writes) and the next reconcile publishes once — the same answer at any `now`, because no elapsed time is treated as proof of death |
| A publication answered for another task | `publication-mismatch` and `unresolved`, never `published`; an authoritative read of another task is `accepted-unverified` |
| A completion event naming another actor, or two that disagree | `attribution-conflict` / `attribution-ambiguous` and `unresolved`; no readable attribution at all is still `published-unattributed` |
| A settle that loses the race to a settled receipt | reports the settled state instead of throwing an illegal-transition error |

Observed total for the run: **79 checks passed, 0 failed, 9 completion POSTs, 67 POSTs**. Eight of the
nine completion POSTs are effects; the ninth is the deliberately refused stale write the fence rejects.
The helper's own `posted` count is an attempt count, not a measurement — one attempt in the guard cases
threw before its closure reached the network — which is why every claim about "how many writes" here
comes from the client counter and every claim about "one effect" from the Board's event stream.

### Limitations and what this does not prove

- **The fixture is not an execution.** No Manolo admission, submission, workspace or artifact check
  stands behind `SYNTHETIC_RESULT_BODY`; a real slice has to bind a verified `finish` and its exact
  commit instead.
- **The receipt is not a second copy of Board state.** It records this pod's intent, its own attempts
  and its own conclusion. The Board keeps the task, the epoch, the result and the completer.
- **Authorship rests on the Board's event attribution.** `payload.by.actor` is the Board's record of
  the authenticated principal that completed the task. If the event stream is compacted, cut by a
  cursor or unreadable, the run reports `published-unattributed` rather than inferring authorship.
- **A lost acknowledgement is only repairable by a read.** The helper never retries a publication whose
  outcome it does not know; if the Board cannot be read at that moment, the receipt stays `unresolved`
  and the next reconcile decides. A caller that ignores `unresolved` and republishes would reintroduce
  the duplicate this slice removes, and that guard lives in the caller, not in the helper.
- **A crash does not hand back a claim token.** Recovery without a live claim fails closed, and the
  advice is deliberate: a new claim is a new epoch and cannot publish an older receipt, so the honest
  choices are to leave the Board's state as authority or to publish under the original claim through the
  explicit transfer (#54). Re-claiming and re-using the old operation is exactly the stale write this
  slice refuses.
- **Single process, two reconcilers; not two processes.** The durable marker, its reservation token and
  the store's per-file live-reservation registry coordinate reconcilers inside one process, including
  several handles on the same file. Two *processes* sharing one receipt file are still not coordinated:
  the second sees the durable marker as interrupted and repairs by reading. That repair is safe for the
  effects (it sends nothing and publishes in a later call), and it is deliberate that no expiry, timeout
  or age is treated as proof that the other writer is dead — a clock cannot fence a write.
- **The receipt file is disposable pilot state.** Its state set now includes `publishing` and its rows
  carry a publication reservation, so a file written by the previous revision must be recreated rather
  than migrated.
- **Not exercised:** a real process kill (both crash cases are a store and client restart in one
  process), renewal scheduling, Board Inbox delivery, the #89 projection, multi-worker arcs and any
  workspace view. `local()` is single-process SQLite, so "durable" here means one file on one volume.

## Filing → linking (#100, second slice)

`npm run filing` is an opt-in fault-injection run for the **filing → linking** boundary: the Board kept
a task, and the pod crashed before it recorded which task it filed. It uses the pinned Board's own
native idempotency key and its own `GET /posts/:id` read as the replay proof, and links at most one
task. It is deliberately narrow. No worker, scheduler, chart, projection or workspace code calls it;
nothing here dispatches an execution, admits a submission, claims a Board task or reads a Board row as
the authority for a Manolo Task. The other #100 boundaries (claim → admission, verified finish →
publication, decision → unblock → resume, outcome → conversation delivery) are not in this slice.

| Fact | Value |
| --- | --- |
| Helper | `filing-receipts.mjs`: one durable SQLite receipt per filing operation, plus `reconcileFiling()` |
| Receipt store | Its own temporary SQLite file — never the Board's `local.db`, never the Task ledger |
| Test | `filing-recovery.mjs`, over the same loopback `startBoard` the pilot uses |
| Result payload | Fixed synthetic fixture text. Nothing executed, and no Manolo verification stands behind it |
| Idempotency | The Board's native `id` field, in its accepted `key:<principal>:<32 hex>` shape |
| Replay proof | The Board's own `GET /posts/:id`, which answers the post that key landed or 404 |
| Invoked by | Nothing automatic. `npm run filing` only; not `npm run check`, not `npm run pilot` |
| Side effects | Temporary directories, loopback requests and caller-supplied run-only tokens only |

### Three identities, and what a link binds

```
payloadCommitment = sha256({v, channel, text, assignTo})              // the exact filing request
filingId          = sha256({v, board, obligation, principal, payloadCommitment}) // the qualified operation
idempotencyKey    = key:<principal>:<32 hex from filingId>             // the Board's native replay key
```

The operation is scoped by a stable caller-supplied **board identifier**, an **obligation**, the
**principal** that files (and owns) the task, and the exact payload. The board identifier is never the
Board's URL: the pilot binds a new ephemeral loopback port on every start, and an operation that moved
with the port could not be reconciled after a restart. The `key:` shape is the one the Board accepts
for a caller-supplied id, and the Board takes it only from the principal it names, so a foreign
principal is refused by the Board and by the receipt before either sends.

A link is written only after all of these hold:

- the supplied board identity and principal equal the receipt's, before any read or write;
- a post under the receipt's key carries the receipt's **channel**, **text** and **owner**, and the
  committed **assignment target** — a proved task with other bytes, another owner or another assignment
  is a terminal `conflict`, never a link and never a retry;
- an accepted `POST` is not its own proof: the key is read again after the write, and only the post that
  key holds can be linked. A write the key does not show is `filing-unproven`, not a link and not a
  retry, so a writer that used another key cannot link the task it created;
- the channel lists **exactly one** task with those committed bytes and owner, and it is the post the
  key names. Two such tasks are `ambiguous-evidence`; none is `evidence-missing`; a different id is
  `evidence-mismatch`. The two ids are compared as identifier strings, never by coercion;
- that latest channel entry carries the committed assignment. A reassignment after the post is
  `assignment-mismatch`; the link records the assignment the channel showed, never the earlier one;
- no other receipt on this board already linked this Board task (`duplicate-task-link`, enforced by a
  durable partial unique index as well);
- the link records the one task id and the assignment the Board showed at that moment. The Board stays
  the authority for every later change.

Reads that the Board does not answer are `unresolved`, never an absence: only the key's own `404` says
nothing was filed, while a `5xx`, a throttled or timed-out read, and a malformed body keep the receipt
repairable. The same holds for the channel read; its adapter throws on a failed or bodyless response
instead of returning an empty task list.

Evidence is read by type, not by shape coercion. A proof post or a channel entry that does not carry its
id, channel, text, owner and assignment in their committed types is **unreadable**: `proof-unreadable`
for the key read and `evidence-unreadable` for the channel read. Neither is a `conflict`, because no
commitment was actually compared, and neither is a link: `{id:'3'}` is not a post in another channel,
`[{}]` is not a channel with no task, and a channel task id `['3']` is not the proof's `'3'`. A channel
that cannot be read in full cannot exclude the one filed task, so it waits for a read like any other
unanswered one.

A durable CAS reserves the one filing attempt before a request is sent, and a reservation is a token,
not a flag, so a second reconcile cannot file over a live attempt. A `filing` marker with no live owner
is a crash: it is repaired by reading the key first. `linked` and `conflict` are terminal.

### What the run proves

| Fault | Observed |
| --- | --- |
| crash after filing | A **separate process** files and exits in the window; the receipt survives as `filing`, the Board holds one task, and the repair links it from `GET /posts/:id` with **zero** writes |
| crash before filing | The receipt is `prepared`; the first reconcile files once under the native key and links; a settled filing sends nothing |
| lost acknowledgement | The Board committed and the reply was lost: `unresolved`, no link; a cold client reads the key and links with no second write |
| changed payload | A key already used for another write, and a writer closure that sends other bytes, are both terminal `payload-mismatch` conflicts with no link |
| unproven write | A writer that sends another key leaves this receipt's key empty: `filing-unproven`, no link, and a second obligation repeating the bug cannot claim the same Board task |
| changed assignment | A task reassigned in the crash window, or between the post and the channel read, is `assignment-mismatch`: an operator resolves it, the helper does not guess and never records the older assignment |
| ambiguous evidence | Two tasks with the exact bytes and owner are `ambiguous-evidence`; a copy is visible on the Board and unlinked locally |
| unreadable evidence | A proved post with a failed or bodyless channel read stays `unresolved`; reading again links without a write |
| malformed evidence | A proof post with only an id, or with a non-string text, owner or id, is `proof-unreadable`; a channel entry that is not a task with typed fields, including a task id that would coerce onto the proof's, is `evidence-unreadable`. Both stay `unresolved` with no write, and a well-formed read links the same receipt; well-formed contradictions still conflict |
| transient reads | A `503` on the key read before a filing, or on the key read that verifies an accepted write, is `unresolved` with the write visible on the Board; the next reconcile links it with no second write |
| delayed proof | A stale `404` after a lost acknowledgement makes a second request, but the native key replays it and the post-write read links the one task the Board kept |
| outage and restart | The Board closes, both states stay unresolved with no write, then a restart on a **new port** links the filed one by proof and files the prepared one once |
| foreign principal | Another principal, no principal and a foreign board identity are refused before any read; the Board still holds no task |
| receipts | Identity, commitment, the native key's shape, one obligation per board, a changed payload refused before any request, legal transitions and a closed reason vocabulary |

### Honest upstream limits

- **The native key replays by write, not by bytes.** The pinned Board answers a repeated `POST /tasks`
  under the same key with the task the first request made, even when the second request's text differs.
  `npm run filing` asserts that behaviour directly, and the receipt's payload commitment is what fails
  closed on it. A design that trusted "same key, therefore same write" would link the wrong task.
- **A stale proof read cannot duplicate a task.** A delayed `404` under the key may let a retry send again,
  but the Board replays the native key and the post-write read verifies the one task, so the receipt links
  that task rather than a copy. The reservation is not what proves freshness; the key read after the
  write is.
- **Assignment is mutable.** The Board lets an owner reassign after filing. A reassignment in the crash
  window, or between the post and the channel read, makes the committed assignment unprovable, so this
  slice conflicts instead of linking. An operator must resolve it; there is no silent re-file and no
  automatic reclaim.
- **The fixture is not an execution.** No admission, workspace or artifact check stands behind the
  filed text. A real slice has to bind a verified local obligation and its exact payload.
- **One task per obligation page.** The "exactly one" evidence reads one page of up to 500 tasks in the
  channel. A larger channel would need paging before the same claim holds.
- **A crash is a process exit, not a power loss.** The child process exits after the Board committed,
  which is the window this slice names; the receipt file's own crash durability is `node:sqlite`'s WAL.
- **Single process, two reconcilers; not two processes.** The reservation registry coordinates handles
  in one process. A second *process* sees a durable `filing` marker as interrupted and repairs by
  reading; nothing treats age or timeout as proof that the other writer is dead.
- **The receipt file is disposable pilot state.** A file written by an earlier revision must be
  recreated rather than migrated.

## Claim → admission, live Pi fencing, and delivery reconciliation (#100, third slice)

The workspace CI job runs this separately from the root test suite. In this fixture, `ada`
and `grace` own local Tasks and Inbox offers. The qualified Board actors `pilot:user:ada`
and `pilot:user:grace` are never Manolo principals.

`npm run admission` is an opt-in fault-injection run for the remaining #100 boundaries in the isolated
pilot: **claim → admission reconciliation**, **live Pi fencing through stale Board lease & ownership
change**, and **delivery receipt reconciliation / Board outage exposure**. It drives the real pinned
`@vercel/board` `0.75.0` over loopback HTTP, the real `openTaskStore` (`src/task-store.mjs`, with
#99 `maxRunningTasks`), and real `@earendil-works/pi-durable` (`Harness`, `openNodeSqliteStorage`,
`fauxProvider`). No shared dispatch is enabled, and `src/`, `web/`, and Helm charts are untouched.

| Fact | Value |
| --- | --- |
| Helper | `admission-receipts.mjs`: durable SQLite admission & delivery receipts, `reconcileClaimAdmission()`, `reconcileLostClaim()`, `reconcileDelivery()`, `reconcileBoardOutage()` |
| Receipt store | Its own temporary SQLite file (`receipts.sqlite`) — never the Board's `local.db`, never `tasks.sqlite`, never `pi.sqlite` |
| Runner | `admission-recovery.mjs`, over loopback `startBoard`, real `openTaskStore`, and real `Harness` |
| Deterministic Pi key | `requestId = pilot-admit:<sha256(['board-admission-request', 1, boardId, boardTaskId, claimEpoch]).slice(0, 32)>` |
| Invoked by | Nothing automatic. `npm run admission` only; not `npm run check`, not `npm run pilot` |
| Side effects | Temporary directories and run-only loopback tokens only. No shared dispatch enabled, no worker runtime edits |

### Fault-injection matrix and verified guarantees

| Boundary | Fault / condition injected | Verified guarantee |
| --- | --- | --- |
| Boundary 1 | Crash after Board `POST /tasks/:id/claim`, before local `store.claim()` + `beginAdmission()` | Cold recovery binds receipt, claims once locally, admits once to Pi (`1` Task, `1` Pi input, `1` model run) |
| Boundary 1 | Crash after local `store.claim()` + `beginAdmission()`, before Pi `conversation.admit()` | Cold recovery preserves original `executionId`, admits once under deterministic `requestId`, records admission |
| Boundary 1 | Crash after Pi `conversation.admit()`, before `store.recordAdmission()` | Cold recovery reads existing Pi submission via deterministic `requestId`, settles ledger and receipt to the exact same `submissionId` with zero second runs (`reconciled-from-pi`) |
| Boundary 1 | Crash after `store.recordAdmission()`, before settling receipt | Cold recovery repairs receipt from ledger proof (`reconciled-from-ledger`) with zero new Pi calls; replays are no-ops |
| Boundary 1 | Local `#99` `maxRunningTasks=1` saturated while holding a Board claim | Board claim never bypasses `#99`: defers as `deferred-capacity` with `0` orphan Pi submissions (`waiting.reason === 'capacity'`), and admits once the local slot frees |
| Boundary 2 | Real `30 s` Board lease expiry while worker 1 (`ada`, `epoch 1`) holds a live Pi `hold` tool submission | Board emits `task.expired` and grants `epoch 2` to worker 2 (`grace`), while worker 1's Pi submission remains live (`placed`) — proving lease expiry alone never proves Pi stopped |
| Boundary 2 | Stale `epoch 1` completion/settlement after lease loss | Fenced at both boundaries: local `submissionFence` rejects `acceptFinish`/`settle` (`409`), and Board rejects `POST /complete` with `409 claim_lost` while leaving `epoch 2` intact |
| Boundary 2 | Worker 2 (`grace`, `epoch 2`) attempts to resume worker 1's parked local session | Refused explicitly (`worker-ownership-mismatch`); no cross-worker session hijack, worker 2 admits its own independent `epoch 2` execution |
| Boundary 2 | Reconnecting worker 1 reconciles and aborts stale `epoch 1` submission | Worker 1's local Task cancels and Pi submission aborts cleanly (`superseded`); worker 2's `epoch 2` Board claim and execution remain completely untouched and complete on the Board |
| Boundary 2 | Concurrent finish vs cancel race (both orders locally + `Promise.all` on real Board) | Exactly one winner settles (`done` or `cancelled`/`completed`); conflicting write is rejected `409` |
| Boundary 3 | Reading Board Inbox / message alone vs lost acknowledgement after Pi `manolo.task-update` admission | Board Inbox read alone is refused (`board-inbox-not-delivery-proof`); lost ack stays unresolved in `task_conversation_receipts`, then cold replay repairs from Pi submission proof (`updateEntries=1`, zero duplicates) |
| Boundary 3 | Board `503` and real unreachable Board during renewal/completion | Verified local outcome and `task_conversation_receipts` stay preserved without replaying completed side effects; receipt enters `unresolved` with explicit safe `operatorChoices` instead of silent infinite retries, and recovers cleanly once Board restarts |
| Security | Claim tokens and untrusted thrown error strings | Zero claim tokens or untrusted error messages reach the receipt SQLite file, WAL, attempts, or returned notes; closed reason & operator-choice vocabularies enforced |

### Explicit non-claims (Slice C)

- **Still an isolated pilot.** No worker runtime (`src/worker.mjs`, `src/task-loop.mjs`, `src/task-tools.mjs`), web UI (`web/`), or Helm chart was modified, and no shared dispatch is enabled.
- **Not a multi-process lock.** Like the earlier pilot slices, `liveReservations` coordinates concurrent reconcilers in one process; a cold restart repairs interrupted `admitting` / `delivering` rows by reading Pi and the local ledger first.
- **Not real LLM or production cluster traffic.** Model responses come from `fauxProvider`, and Board/Pod storage uses temporary loopback SQLite files removed after the run unless `--keep` is set.

## Decision → unblock → resume (#100, fourth slice; #92 authority)

`npm run decision` is an opt-in fault-injection run for **decision → unblock → resume**. It uses two real
authorities and no imitation of either: the pod's Task ledger (`src/task-store.mjs` on its own temporary
SQLite file) keeps the parked Task, the immutable offer revision, the first-wins typed response and its
`task_inbox_receipts` row, and the pinned `@vercel/board` `0.75.0` over loopback HTTP keeps the real
task, claim, hold and unblock. Nothing here dispatches work, admits an execution or changes `src/`.

| Fact | Value |
| --- | --- |
| Helper | `decision-receipts.mjs`: `openDecisionReceipts()`, `reconcile()`, `resumeOnce()`, `decisionFromItem()` |
| Identities | `decisionCommitment = sha256(canonical(ledger receipt + offer revision))`; `operationId = sha256(canonical(board, boardTask, task, item, receipt, offer))`, where `board` is a stable caller name, never the loopback URL or port |
| Receipt store | Its own temporary SQLite file - never the Board's `local.db` and never the Task ledger |
| Hold | only `kind: awaiting-decision` with exactly `pilot-offer <item> rev <offerRevision>` is ever lifted |
| Invoked by | Nothing automatic. `npm run decision` only; not `npm run check`, not `npm run pilot` |
| Side effects | Temporary directories and run-only loopback tokens only |

### What the run proves

| Fault injected | Observed |
| --- | --- |
| Two authorized responders race one offer | one ledger receipt (`grace`), the loser `409`; the responder may decide and still cannot unblock (`403 task_not_owned`); one unblock POST, one `task.unblocked` naming `pilot:user:ada` at the hold epoch, one resume, and a repeat admits nothing |
| Crash between the admitted response and the unblock | 0 unblock POSTs; the receipt survives `prepared` with one operation identity; a replayed `prepare` is the same operation; the gate stays shut; a cold retry lifts the hold exactly once |
| The Board committed the unblock and the reply was lost | `unresolved`/`unblock-outcome-unknown`, 1 POST, the Board reads back unblocked; a cold reconcile proves it **by reading** with 0 writes, then the gate admits one resume |
| Board unreachable at reconcile time | the receipt stays `prepared` and repairable with no `publish` reservation and 0 POSTs; after the same Board restarts on the same data the identity is unchanged, it publishes once and resumes once |
| Unauthorized, revoked and self-approving responders | `unauthorized_actor`, `membership_revoked`, `self_approval_forbidden`; 0 consent receipts, nothing to prepare, the hold untouched |
| A superseded offer and a stale revision | `offer_superseded`, `offer_revision_mismatch`; no consent, no unblock, the old hold still names the old offer |
| A thread reply, and two different forged operations | the reply changes nothing; an operation whose receipt the ledger never issued is `decision-receipt-missing`, and one that binds different facts from the issued receipt is `decision-receipt-mismatch` - both take no publication reservation, send 0 POSTs and admit no resume |
| An unblock with no consent, then consent afterwards | the lift predates the decision: `unblock-predates-decision`, `unresolved`, 0 POSTs, and the gate stays shut |
| A throw after every resource is open | the failure is caught and cleanup runs from `finally`: the listener reads `listening === false`, both SQLite handles refuse a query, the interval cannot tick again, and the group holds no open resource |

### Lifecycle is part of the proof

Every Board, ledger handle, receipt handle and timer the run opens is registered and closed from
`finally` - per group for the injected failure, then once more for the whole run. There is no
`process.exit`: a leak would hang the run and `timeout` reports it, so no check can pass on top of a live
resource. The `npm run decision` script itself is `timeout -k 5s 60s node decision-recovery.mjs`; run its
output into a file rather than into `tail`.

### Deterministic guard cases

`test/board-decision-receipts.test.mjs` runs in `npm run check` and needs no Board, no ledger and no
clock. It locks the two failures this slice found:

| Case | What it settles |
| --- | --- |
| The ledger projection | `status` and `response` are read from the item, and a `status` inside `item.decision` never wins; an item with no receipt projects `null` |
| A receipt the ledger never issued, versus one that disagrees | the first is `decision-receipt-missing`, the second `decision-receipt-mismatch`; neither reserves a publication, writes, or opens the gate |
| Durability and replay | a prepared receipt survives a closed handle with the same commitment, and a replayed `prepare` is the same operation while a conflicting one is `409` |
| One reservation, monotone states | a second claim is `null`, only the reservation's own token settles, and a settled receipt refuses to move |
| Lost acknowledgement | `unresolved` after the write, then `published` by reading with 0 further writes |
| A foreign unblock, and an untrusted thrown string | a lift by another actor is `unblock-foreign`; a claim token in a thrown message reaches no receipt, note or attempt row |

### Limitations and what this does not prove

- **The receipt is not a second copy of the decision.** The ledger's `task_inbox_receipts` row is the
  consent; this receipt records which exact ledger receipt and hold epoch this pod is reconciling.
- **A responder is not an owner.** Deciding an offer grants no Board management authority, so the
  unblock is the owner's action and the reconciler is always the owner.
- **Text and unblocks are not consent.** A thread reply, a schema block and an unblock can each happen
  with no decision; consent that arrives afterwards never owns an earlier lift.
- **One process, not two.** The live-reservation registry coordinates reconcilers inside one process;
  a second process sees the durable marker and repairs by reading first.
- **Not exercised:** renewal scheduling, delivery to the Conversation, the #89 projection and any
  workspace view. The receipt file is disposable pilot state and must be recreated when its schema moves.

## Shared hold recovery and `#99` admission gate (`#96` / `#100`, isolated)

`npm run hold` is an opt-in fault-injection run for **hold → release → unblock → `#99` admission gate**
under `timeout -k 5s 60s`. It drives the real pinned `@vercel/board` `0.75.0` over loopback HTTP, the real
`openTaskStore` (`src/task-store.mjs` with `#99` `maxRunningTasks`), real `executionHealthReport`
(`src/execution-health.mjs`), and real `@earendil-works/pi-durable` (`Harness`, `openNodeSqliteStorage`,
`fauxProvider`). No shared dispatch is enabled, and `src/` and `web/` are untouched.

| Fact | Value |
| --- | --- |
| Helper | `hold-receipts.mjs`: `openHoldReceipts()`, `holdReleaseOperationIdentity()`, `holdCommitment()`, `operatorChoicesFor()`, `reconcileHoldRelease()`, `admitAfterRelease()` |
| Board hold | `kind: 'execution-hold'`, `reason: pilot-exec-hold <taskId> exec <executionId> class <failureClass>`; zero local `#99` slots held while waiting |
| Receipt store | Its own temporary SQLite file (`holds.sqlite`) — never the Board's `local.db`, never `tasks.sqlite`, never `pi.sqlite` |
| Closed `operatorChoices` | `retry-reconcile`, `inspect-board-hold`, `keep-held`, `cancel-obligation`, `wait-for-capacity`, `verify-prior-execution`, `abort-prior-execution` — bound to `(operationId, holdEpoch, boardEpoch)` with zero untrusted error strings |
| Deterministic unit tests | `test/board-hold-receipts.test.mjs` (runs in `npm run check`, no Board or clock required) |
| Invoked by | Nothing automatic. `npm run hold` only; not `npm run check`, not `npm run pilot` |

### What the run proves

| Scenario | Observed |
| --- | --- |
| Confirmed stall / hold | Places one Board `execution-hold`, keeps retained Pi repetition evidence (`3/3`), releases local `#99` capacity (`slot_held = 0`), serves another Task in the freed slot, and never silently retries the held Task |
| Owner `releaseHold` + `#99` capacity gate | Owner `releaseHold` increments `hold_epoch` with `slot_held = 0`; `reconcileHoldRelease` unblocks the Board once (`proved-by-unblock`); full `#99` capacity defers cleanly (`capacity-full`) without dropping the release or double-unblocking; once a slot frees, `admitAfterRelease` admits once (`hold_admissions` PK guard) |
| Board outage + `retry-reconcile` | Real Board outage fails closed (`board-unreachable`) with zero `publish` reservations and structured `operatorChoices`, while private local Task work finishes unaffected on the same pod; Board restarts on a **new port** with the same `operationId`, and operator `retry-reconcile` recovers with 1 unblock and 1 admission |
| Stale `publishing` crash & lost ack | A crash mid-`publishing` with `task.blocked` intact cleans the stale marker and completes with 1 unblock; a lost unblock ack recovers via `proved-by-read` with 0 duplicate writes and 0 leaked secrets |
| Foreign or missing local release | Board unblock without local `releaseHold` fails closed (`hold-release-missing`) with 0 admissions; non-owner unblock gets `403 task_not_owned`; foreign-actor unblock fails closed (`unblock-foreign`) with safe `operatorChoices` and 0 admissions |
| Live Pi submission after lease expiry | Expired local lease while prior Pi submission is still live fences replacement admission (`prior-execution-live`) even after Board hold lift, and admits once only after the prior Pi submission settles |
| Injected-failure lifecycle | A throw inside `try` still closes the Board listener (`listening === false`), SQLite handles, Pi Harness, and timers in `finally`, leaving zero open event-loop resources |

## Cancellation vs finish race (`#100`, isolated)

`npm run cancel` is an opt-in fault-injection run for the **terminal outcome (`finish` vs `cancel`) -> Board publication** boundary under `timeout -k 5s 60s`. It drives the real pinned `@vercel/board` `0.75.0` over loopback HTTP and the real `openTaskStore` (`src/task-store.mjs`). No shared dispatch is enabled, and `src/` and `web/` are untouched.

| Fact | Value |
| --- | --- |
| Helper | `cancel-finish-receipts.mjs`: `openCancelFinishReceipts()`, `outcomeOperationIdentity()`, `outcomeCommitment()`, `ledgerOutcomeFromTask()`, `operatorChoicesFor()`, `reconcileOutcome()` |
| Single-winner fence | `outcome_operations` `UNIQUE(board, board_task_id, task_id, execution_id)` enforces at most one winning outcome (`finish` OR `cancel`); the opposing outcome fails closed with `409` (`outcome-conflict`) while keeping both the winner and rejected attempt visible in `outcome_attempts` |
| Commit & external-effect invariants | Verified `finish` binds exact hex `commitSha` and `baseSha` (`COMMIT_PATTERN`, never branch tips); `cancel` after an external git commit preserves `externalEffectCommitted: true`, `commitSha`, and `abortPending` without claiming the external commit was undone |
| Receipt store | Its own temporary SQLite file (`outcomes.sqlite`) — never the Board's `local.db`, never `tasks.sqlite` |
| Closed `operatorChoices` | `retry-reconcile`, `inspect-board-outcome`, `keep-ledger-outcome`, `reclaim-board-task`, `verify-external-effect` — state-aware (omitting `keep-ledger-outcome` and `reclaim-board-task` while `publishing`) with `observed_board_epoch` persisted so `store.read().operatorChoices` matches `reconcileOutcome()` |
| Deterministic unit tests | `test/board-cancel-finish-receipts.test.mjs` (runs in `npm run check`, no Board or clock required) |
| Invoked by | Nothing automatic. `npm run cancel` only; not `npm run check`, not `npm run pilot` |

### What the run proves

| Scenario | Observed |
| --- | --- |
| Finish wins race against Cancel | Two concurrent handles race `finish` (with verified `commitSha`/`baseSha`) and `cancel` against `src/task-store.mjs`; `finish` wins atomically, `cancel` is refused (`409`), `outcome_operations` locks `finish` and rejects `cancel` (`409 outcome-conflict`), Board receives 1 completion write (`0` cancel writes), and `outcome_attempts` shows both the winner and the rejected attempt |
| Cancel wins with already-committed external effect | `cancel` wins atomically on the ledger (`status: cancelled`, `abortPending: true`); late `acceptFinish` and receipt `finish` prepare fail closed (`409`); Board receives 1 cancellation write (`0` finish writes) while `externalEffectCommitted: true`, `commitSha`, and `abortPending` stay visible |
| Crash mid-`publishing` & lost ack | A crash mid-`publishing` before Board commit cleans the stale marker and publishes once (`proved-by-write`, 1 write); a lost ack after Board commit settles `outcome-publish-unknown` without leaking planted secrets and recovers via `proved-by-read` (`0` duplicate writes), rejecting competing outcomes (`409`) |
| Stale claim, Board conflict & outage `operatorChoices` | Board outage fails closed (`board-unreachable`, `0` writes) and recovers after restart on a new ephemeral port with the same `operationId`; conflicting Board terminal states (`finish` vs `canceled`, `cancel` vs `completed`) fail closed (`409 outcome-conflict-on-board`, `0` writes); lost claim (`claim-lost`) and foreign completion (`outcome-foreign`) persist `observed_board_epoch` and agree with `store.read().operatorChoices` |
| Injected-failure lifecycle | A throw inside `try` still closes the Board listener (`listening === false`), SQLite handles, and timers in `finally`, leaving zero open event-loop resources |

## Two-Board fairness (#99, isolated)

`npm run fairness` runs **one worker against two real Boards** and proves the thing #99 asks that a
single-Board pilot cannot: sustained eligible load on two shared Boards advances both, without a full
worker accumulating idle claims, without either Board taking the other's turn or the worker's own private
work, and without a claim that lost its slot leaving a runnable Task behind. It is a pilot: nothing in
`src/`, `web/` or `deploy/` imports it, it adds no scheduler and no dispatch, and every Board claim in it is
leadership of a synthetic task.

| Fact | Value |
| --- | --- |
| Helper | `board-fairness.mjs`: the capacity-first step, the durable rotation cursor, the per-attempt filings, and the unresolved-claim reconciliation. Clock-free, so `test/board-fairness.test.mjs` decides every interleaving explicitly and runs in `npm run check` |
| Runner | `fairness.mjs`, six scenarios, `--json` and `--keep` |
| Boards | two isolated `@vercel/board` `0.75.0` instances, each over `local()` on its own temporary `local.db`, loopback only |
| Worker | real `openTaskStore` (`src/task-store.mjs`) with `maxRunningTasks: 3`, and real `@earendil-works/pi-durable` (`Harness` + `fauxProvider`): every admitted execution and the interactive turn is a real durable submission |
| Capacity | **every** live reservation the store counts: Task rows with `slot_held=1` and unsettled `branch_reservations` (#155). Phase 1 fills the worker with three real branch reservations and shows the store refusing a Task claim beside them |
| Board-visible result | synthetic pilot text, posted with the claim's own epoch and token so the task really reaches `completed`; nothing was executed and no artifact was verified |
| Fairness state | `fairness.sqlite` in the pod's temporary directory - never the Board's `local.db`, never `tasks.sqlite`: rotation cursor, per-Board turns/claims/outages/releases/uncertain, one row per obligation with its attempt, the unresolved/abandoned-lead records, and the pending handback with the claim epoch it owes back (its claim token is never part of the printed snapshot) |
| Invoked by | nothing automatic. `npm run fairness` only; not `npm run check`, not `npm run pilot` |
| Side effects | temporary directories and loopback requests only. No production secret, route, cluster or live action |

### Three keys, because an obligation, an attempt and a claim are three facts

```
obligationKey = board-task:<board>:<task>           one shared obligation
attemptKey    = board-attempt:<board>:<task>:<n>    one local Task filed for one admission attempt
executionKey  = board-exec:<board>:<task>:<epoch>   one Board claim epoch
```

The board part is the caller's stable identifier, never the loopback URL: the pilot's Boards bind a new
port on every start, and a key that moved with the port could not survive the reopen. The obligation key is
epoch- and attempt-free, because "the same work" is; two Boards holding a task with the same id are two
obligations, which is why the Board is in all three keys. The attempt key is per filing because a local
Task is terminal once it is abandoned: reusing its key would replay a cancelled row, and cancelling a row
and then filing under the same key would silently make a cancelled Task runnable again. One obligation is
one *live* attempt at a time, and one admitted execution.

### The policy, in the order it is applied

1. **Capacity before anything.** A full worker returns `capacity` having read no Board, claimed nothing and
   filed nothing. Capacity is the store's own number: Task slots plus live branch reservations. This is the
   "no idle Board claims" rule as a decision, not a cleanup.
2. **The worker's own queue first.** A private or owner-filed Task is served before the rotation reaches a
   Board, so a busy shared Board cannot starve local work. An attempt the ledger has abandoned is never
   served as local work.
3. **A cancellation that failed stops admission, and it keeps the lead.** If the ledger would not cancel an
   abandoned attempt - refused, or threw - the row may still be claimable, so the policy reads no Board,
   claims nothing and **releases nothing** until it is really terminal. The handback is recorded as pending
   with the epoch it owes back, reported as `abandon-failed` and, while it is open, `blocked`.
4. **One rotation, one claim.** The step scans the joined Boards from the durable cursor, reads any
   unresolved claim from the previous turn, claims at most one Board, and skips a Board that answers
   "nothing eligible", "unreadable" or "unreachable" *inside the same step*. The cursor moves past the served
   Board, so sustained load alternates rather than draining the first one. A lost claim reply rotates too: an
   obligation whose claim is still unresolved is skipped *per obligation*, and the cursor moves past that
   Board, so one Board that keeps failing cannot take every turn.
5. **A Board claim never outlives its slot, and the local Task never outlives the lead.** If the local claim
   is refused - or a queued row that got there first takes the slot - the attempt is **cancelled in the real
   ledger first** and the Board lead is released second, and only when that cancellation is confirmed. The
   cancelled row is terminal, so no later `store.claim()` can dispatch it, and the next attempt is a new
   local Task under a new epoch. Reconciliation retries the pending handback in the same order - cancel,
   confirm, release - so the local fence always closes before the lead goes back. A release whose reply was
   lost is reported as `release-uncertain` and never counted as a release, and because the local Task is
   already terminal and the lead is already recorded as unresolved, that also closes the pending record: the
   handback is never re-sent, and admissions are never stalled behind a release the Board may have
   committed.
6. **An uncertain claim is reported, never executed and never released.** `claimTask` throwing means the
   Board may or may not have committed; the policy files nothing, executes nothing and releases nothing,
   because it has no token to name. The next turn reads the Board: an uncommitted request clears to `ready`
   and the task is claimed once; a committed one is recorded as an **abandoned lead** with its epoch, and an
   operator releases it with the token the Board granted.

### What the run observes

| Scenario | Check | Observed |
| --- | --- | --- |
| capacity, branches | Three real branch reservations fill a worker of three | `branches=3 tasks=0`; the store refuses a Task claim (`claim()` undefined); four steps return `capacity` with **0** Board reads and **0** claims; each reservation is released only by the definite non-admission of its own request, and every slot returns |
| capacity, Tasks | Three slots held by admitted executions; eight further steps | eight `capacity` refusals, **0** Board reads, **0** claims, 0 new filings; the Boards' own `claimed` tasks are exactly the three running rows (Board evidence) |
| sustained load | 16 eligible tasks, 8 per Board, capacity 3, the worker kept full | A=8 B=8 claims, `ready`/`claimed` 0 on both Boards, every task `completed` by its own Board, max observed running **3** of 3 |
| rotation | The order the Boards were served | `A,B,A,B,...` - strict alternation over 16 claims, served share difference 0 |
| keys | Filings and executions | 16 obligations, 16 distinct attempt keys, 16 distinct execution keys naming Board and epoch; replaying one attempt key returns the same local Task |
| contention | A private obligation takes the last slot between this step's Board claim and its own filing | `released/local-capacity` in ~9 ms: the attempt is `cancelled` **before** the release, the Board task reads `ready` again, the cancelled row holds no slot, and a bare `store.claim()` afterwards returns nothing; the obligation returns at epoch 2 as attempt 2 and only that attempt is admitted |
| uncertainty, before commit | `claimTask` throws with nothing committed | `claim-uncertain`, 0 filings, 0 releases; reconciliation reads `ready`; the task is then claimed once at epoch 1 |
| uncertainty, after commit | `claimTask` commits and the reply is lost | `claim-uncertain`, no local Task, no execution, 0 releases; reconciliation reports the **abandoned lead** at epoch 1; the Board really holds it; the operator release returns it to `ready`, and the task is claimed at epoch 2 |
| repeated claim failure | Board A never answers a claim, twice, while B has eligible work | two steps, both `claimed` on B in the **same step** that A failed: A is passed over, one unresolved obligation is kept (not one per turn), A records 0 claims and no local Task; once A answers it is served at epoch 1 |
| refused cancellation | The real ledger refuses to cancel the attempt that lost the slot race | `abandon-failed` with **0** releases: the Board task still reads `claimed`, the pending handback names epoch 1 and `local-capacity`, the next step is `blocked` with 0 Board reads; after the slot is freed, reconciliation cancels first and releases once, so the task reads `ready`, the release is counted once, and a second reconcile releases nothing |
| lost release reply | The cancellation finally takes, and the release commits while its reply is lost | `abandon-failed` first (epoch 2 owed back), then reconciliation cancels and releases: the Board counts the release, the ledger counts **none**, the outcome is `release-uncertain` and the lead is kept at its former epoch; the pending record closes, so the next step is not `blocked`, the committed release is never re-sent, and the task returns at the next epoch as the next attempt |
| read, then a real outage | The Board answers the eligibility read and its server is closed before the claim is sent | `claim-uncertain`, 0 filings, 0 releases, no submission; reconciling while it is still down stays `unreadable`; once it restarts on the same data the read says `ready`, the uncertainty clears without a release, and the task is claimed once at epoch 1 |
| interactive | One real turn on a separate Conversation while 3/3 slots are held | `done` in a few ms (bound 10 s), no slot, no filing, no Board read or claim |
| private work | A private Task filed while 3/3 slots are held | filed and reads `waiting.reason = capacity` in ~1 ms; claimed **first**, as `source:'local'`, the moment a slot frees |
| private work, Board down | Filing, claiming and a progress note while Board A is unreachable | all three in ~1 ms; no slot moved |
| recovery | Cold reopen of the Task ledger, Pi and the fairness state | cursor, counters, attempts and unresolved state byte-identical; the running rows keep their executions and hold both slots, so `claim()` admits nothing; the recorded execution finishes once, a stale execution is fenced; the rotation resumes at the persisted cursor |
| outage | Board A's server closed for four steps | four claims, all from B; each step bounded (~6 ms); A records four outages and **0** claims; after A restarts on the same data at a new port it is served again, and its already-filed obligations are not duplicated |

The counters are whole for the run, not per handle: Board-side claim **attempts** and **grants** (a 200)
are accumulated across every adapter, including the one a restart replaces, and the ledger's claims are
added per scenario. The run asserts `boardGrants = ledgerClaims + boardReleases` end to end, so a grant is
either admitted somewhere or released somewhere; the attempts that never became a grant are the Board that
went away, and they are reported as such rather than folded into a claim count.

Observed total: **82 checks passed, 0 failed**, `steps=61 boardGrants=43 boardClaimAttempts=44
ledgerClaims=39 boardReleases=4 uncertainGrants=1 abandonedLeads=2 maxRunning=3 branchesReserved=3`. Every
decision step in every scenario is counted, not one phase's.

### Limitations, stated rather than papered over

- **It is not a scheduler.** No timer, no lease renewal, no multi-worker arc and no cluster-wide view: one
  process drives one worker's queue, and a second worker would need its own cursor and its own copy of this
  policy. The rotation is a worker-local fact, not a shared one.
- **The branch reservations are reservations, not executions.** They are taken and released through the
  store's real API to prove the capacity number; no Pi submission is placed for them, so their release is
  the definite non-admission path and not the confirmed-terminal-submission one.
- **The late race is injected at the seam.** The runner makes another handle take the slot between the
  Board claim and the local filing; the store's own claim decides it, but the timing is scripted, not a
  real second worker. The read-then-outage case, by contrast, is a real closed server, not a mocked throw.
- **An uncertain claim can be stranded.** When the Board committed and the reply was lost, this pod has no
  token, so it can neither execute nor release that lead; it reports it and waits for its lease to expire or
  for an operator. A pending handback whose cancellation keeps failing blocks admission the same way: it is
  reported, and only a confirmed cancellation closes it.
- **A release is only as good as its reply.** The run counts a release when the Board answers 200; a release
  whose reply was lost is recorded as `release-uncertain` and an unresolved lead rather than as a success,
  and it is never re-sent. The run's operator release is exactly that path, and the autonomy the pilot does not
  claim is a re-acquisition without expiry.
- **The released path needs one more production decision.** Cancelling the local Task is the shipped
  operation, but a real worker would also want to record why an obligation was abandoned where an operator
  can see it, and to skip a Board that keeps losing races. Neither exists here.
- **The result is pilot text.** Nothing was built, run or verified; the Board's `completed` state proves
  the claim protocol, not an execution. Workspace, artifact and approval checks are other slices.
- **The Boards are single-process SQLite.** `local()` has no HA, failover or backup story, and "survives a
  reopen" here means one file on one disk, re-opened in the same process - not a restarted pod.
- **A cursor is not a promise of fairness across time.** It alternates per step; a Board whose tasks are
  all in flight legitimately gets no turn.
- **Not exercised here:** Board lease expiry and fencing (Slice C below), profile buckets and cooldowns,
  quota accounting at the proxy, Inbox delivery, the #89 projection, the workspace view, and any real model
  turn.

## Assignment metadata on a shared task (#98, isolated)

`npm run assignment` publishes a versioned assignment block on a real Board task and reads it back.
It is a separate run: 88 checks, about a second, and it needs only the pilot's own install. It does
not import the shipped Blueprint loader or Task ledger, it has no admission decision and no
runner, and no value it did not verify against a trusted allowlist reaches the Board.

| Fact | Value |
| --- | --- |
| Block | `manolo.assignment@1`, registered with `POST /schemas`; only version 1 is read |
| Fields | `version`, `agent`, `actor`, `assignment{blueprint, catalogRevision, revision}`, `model{profile, model, thinkingLevel?}` |
| Label | `manolo.blueprint=<blueprint>` on the task root; `GET /tasks?label=manolo.blueprint=<id>` filters |
| Trusted | The local pin: `resolveFixturePin()` builds the catalog revision, the resolved revision and the model from the fixture catalog, and `verifyPinnedAssignment()` is what makes it trusted - agent and actor in the public identity allowlist, Blueprint, revisions, profile and model equal to the catalog's own resolution |
| Reported | The Board block: shown with `consistent`, `divergent`, `unsupported`, `invalid`, `other-agent` or `missing`; it never becomes the pin |
| Not published | Instructions, prompts, tool names, repository/workspace paths, file hashes and credentials. The pilot recipes carry planted markers; every Board read is scanned for them. A value that is off-catalog or shaped like a credential is refused before any request is made |
| Not admitted | There is no admission decision here. Verification says a pin agrees with a trusted catalog and identity allowlist; it is not an admitted execution, and #99 capacity, #100 fencing and a runner are out of this slice |

The facts stay apart. The **lead** is the Board's own claim (`epoch`, actor, `until`), because the
Board owns claims in this pilot. The **agent** is the person, the **actor** is that person's profile
the assignment names (`ada+impl`), and the **assignment** is the Blueprint with its catalog and
resolved revisions beside the resolved **model** profile. A takeover moves the lead and leaves the
pinned assignment alone. Two Tasks under different Blueprints keep one agent identity and their own
revisions and model; the catalogs also give them different tools and workspace bindings, but only
the revisions and model are published, so the shared view proves the assignment difference, not the
tool sets.

What the run observes:

| Attempt | Observed |
| --- | --- |
| Two tasks, two Blueprint labels, one agent | both `201`, one owner; the `impl` and `review` filters each return their own task |
| Two members and one non-member | members read and filter; `mallory` lists 0, reads `404 message_not_found`, is refused a new thread `403 forbidden` |
| The published block | reads back byte-identical to the pin content, with five allowlisted top-level keys and no private marker anywhere the Board answers |
| A member edits the Blueprint label | the filter follows the label; the display reports `label divergent`; the trusted Blueprint, pin digest and verification do not move |
| A member posts a forged block with a recomputed digest | accepted by the Board, read as `divergent` on revision, model and author; the trusted facts do not move. The same pin through this pod's writer is refused `pinned_revision_unavailable` |
| A pin with only the model swapped and its digest recomputed | refused `pinned_model_mismatch` on the exact field, with the catalog's observed value (never the untrusted requested value); a swapped profile or thinking level is refused the same way |
| A credential-shaped model id, including `provider/sk-...` | refused `invalid_field` before any request; an off-catalog model id is refused `pinned_model_mismatch`, so a value the patterns never anticipated is still not published |
| Another person copies the exact block | `divergent` on `author` alone, even though every byte matches |
| A `lead`/claim field, a v1 block claiming version 2, a path field | `400 invalid_block`; no message is written |
| A v2 block from a newer worker | `manolo.assignment@2` can be registered and written; this build reports it `unsupported` and does not read it as v1 |
| A longer fence around a block | stored as text with no `blocks` |
| Refiling metadata with the same Board id | the same message, not a second report |
| Two workers with different recipes | the first worker's pin is refused `pinned_revision_unavailable` on the second; a requested old catalog revision is `blueprint_revision_mismatch`; nothing is substituted |
| A bundle or profile edited after pinning | the pinned revision is refused and the Task does not drift; a new filing pins a new revision |
| A grammar-valid identity outside the allowlist | `agent_not_trusted`, with the value not echoed; a verification with no allowlist is `identity_allowlist_missing` |
| A real Board claim and a verified pin | the claim and the pin stay separate facts, and verification returns no execution, runner or admitted flag |
| A tampered pin, a malformed requested revision | `pin_integrity_failed`, `invalid_blueprint_revision`; neither returns a pin |

Limitations, stated rather than papered over:

- **This is not the shipped loader or ledger.** `src/work-blueprints.mjs` and `src/task-store.mjs` are
  untouched and not imported; the pilot's catalog hashing, resolution and pin are fixtures that
  stand in for the pin a worker already holds, and its revision formula is the pilot's - never
  compare one to a shipped revision. Wiring anything here into a worker is #98 work after
  #99/#100, not this pilot.
- **The Board block is a member-writable report.** The Board's JSON Schema checks shape, not truth,
  and has no `pattern` keyword, so nothing stops a member writing a structurally valid block with
  arbitrary text in a string field. This pod's writer refuses every value that does not agree with
  its trusted catalog and identity allowlist, the reader refuses invalid or unsupported values, and
  neither changes the pin.
- **The digest is integrity, not provenance.** A digest over the pin's own bytes can be recomputed
  by anyone who edits them; it catches a partial or accidental edit and proves nothing about who
  wrote the pin. Trust comes only from `verifyPinnedAssignment()` matching the pin to the catalog
  and identity allowlist the pod controls, and the run proves that a swapped model with a
  recomputed digest is refused.
- **Verification is not admission.** Nothing here admits or dispatches: there is no admission
  decision, no operator switch and no runner. #99 capacity, #100 receipts and fencing, and a real
  runner are out of this slice.
- **One page, no field-level secrecy.** The report is read from the messages the Board returns for
  a thread; an old block beyond that page reads as `missing`, which is conservative but not
  complete. Every channel member sees every block, so private data must never be written, not
  merely hidden.
- **One process, one local Board.** There is no real restart, HA or second worker process; "two
  workers" is two catalogs in one run. Version 2 is registered only to prove it is refused, not as
  future support.

## Rendered card and filter (#98, isolated)

`npm run card` drives a real Chromium over `card-viewer.mjs`: one read-only page per principal that
re-reads the pinned Board with that principal's token on every load. The API run above proves the
filter query and the display fields; this run is the rendered evidence for the issue's card and
filter acceptance: what a person sees when they filter, open a card, follow its thread, or are
refused. It starts three loopback viewers (owner, contributor, non-member), one Board and one
browser, and every one is stopped by the run. No token reaches the browser, no page carries a write
route, and no process outlives the command.

| Fact | Value |
| --- | --- |
| Viewer | One `node:http` server per principal on an ephemeral `127.0.0.1` port; server-rendered HTML, no client script, no Board client dependency, no write route |
| Every read | A page load calls the Board's own `GET /tasks` or `GET /messages/:id` with that principal's token, so the Board's grants decide the answer; the browser never calls the Board (asserted from Chromium's request list) |
| Owner card | Board state and lead; requested label, assignment and Board profile; agent, Board actor, resolved Blueprint, catalog and resolved revision, inference profile, model, thinking level and verified pin; the Board report's status; requested-versus-resolved agreement |
| Contributor card | No local pin, so the validated v1 block is shown as **reported**, with its author and a check against that viewer's own catalog; it is never called resolved |
| Links | The only hrefs are the same-authorized thread and its back-link. Blueprint detail, execution and trace are rendered as text with `data-unavailable`; no URL from Board content becomes an anchor |
| Refusals | An off-catalog pin renders `pinned_revision_unavailable` with no revision, model or pin; a non-member or unknown id gets a denial page with no task text; an invalid filter is `400`; every non-GET is `405` and makes no Board request |
| Credentials | Tokens stay in the viewer process; no page HTML, URL or rendered text carries one, and no private recipe marker is rendered |

The run's 64 checks, all read from the rendered DOM except where a Board read is named:

| Scope | Observed |
| --- | --- |
| Owner | Card opens in Chromium with `claimed` state, the `ada+impl` lead at epoch 1, requested `impl` label and Board assignment, and requested Board profile `impl` shown apart from model profile `standard` |
| Owner | Agent `pilot:user:ada`, Board actor `pilot:user:ada+impl` and resolved Blueprint `impl` are three separate rows; the pinned revisions, `manolo-default` and thinking level `medium` match the fixture pin |
| Owner | The Board report is `consistent` and the pin is verified; requested and resolved Blueprint read `agree (impl)` |
| Owner | The review task keeps the same agent, with Board actor `+review`, Blueprint `review`, model profile `deep`, model `manolo-review`, and a different resolved revision |
| Contributor | Both filters render exactly one task from a real Board label read; the list renders both |
| Contributor | The card shows requested Board facts and the reported agent, actor, Blueprint, revisions, profile and model, with `agrees with this viewer’s catalog`; it is labelled reported-only and holds no pin |
| Contributor | The thread renders the root, the assignment block author and the reply; it shows reported values, not a resolved pin |
| Hostile content | A member's `<script>` text and a trace-shaped URL are rendered escaped, with no script or frame in the page and no new anchor |
| Freshness | A member relabels the task through the Board; the same viewer port follows the label on the next load, the owner card reports `differ (requested review, resolved impl)` with the pin unchanged, and restoring the label restores the filter |
| Blocks | An unsupported `manolo.assignment@2` block, an invalid `manolo.assignment@1` block (passing Board schema but failing `validateAssignmentMetadata`), and a multi-block message all return HTTP `200` on `/card/:id/thread` with fail-closed notes (`data-block-unsupported`, `data-block-invalid`) and never render unvalidated fields |
| Refusal | A pin from another catalog is refused in the rendered card (`pinned_revision_unavailable`) and no resolved row is rendered |
| Denial | The non-member's list and filter are empty; the card URL is a denial page with the Board's `message_not_found` and no task text or assignment; unauthorized (`401`), forbidden (`403`) and unreachable (`503`) list/filter reads return non-200 HTTP statuses with fail-closed bodies |
| Forgery | `/card/9999`, a traversal-shaped id and a filter carrying private text all fail closed; the private text is not echoed; an unexpected Board task id produces no `/card/<id>` href |
| Write | `POST`, `PUT`, `PATCH` and `DELETE` are all `405` and the thread's reply count is unchanged |
| Privacy | 20 page loads carried no token or private marker; every browser request was a loopback viewer `GET`; the viewer imports `node:http` and the pure metadata module only |
| Revocation | Grace reads the card, then the operator revokes her grant: the same port is denied on the next load and the filter is empty, with no cached metadata |

Why the upstream inspector is not the card: at the pinned `0.75.0`,
`dist/inspect.d.mts` exports `inspector({ board, basePath })`, and `dist/inspect.mjs` proxies every
request as that one board handle, naming a profile per request. `inspector/blocks.tsx` renders a
block as its schema and fields, and turns a string that is exactly a URL into an anchor. It is a real
UI, but it has no local pin, no requested-versus-resolved assignment and no contributor catalog
check, so it cannot render what this issue asks for; pairing it with a second assignment page would
be two UIs and two credential paths. The viewer instead reuses the shipped pilot's
`composeAssignmentDisplay()` over the same real Board.

Limitations, stated rather than papered over:

- **This is not a shipped UI, and it is not wired to the worker, relay or workspace.** No route,
  chart, root module or Next page changed, and no live worker, Task ledger, execution or trace is
  read. The pin is the pilot's fixture pin.
- **The viewer is not an authentication boundary.** One process per principal stands in for the
  relay's already-authenticated session; the loopback port is the session binding and there is no
  login. Anyone who can reach the port acts as that one principal, whose Board token the process
  holds. It is a rendering proof, not a production read model.
- **A contributor sees report, not resolution.** Without a local pin the card can only check the
  member-writable block against the viewer's catalog. That check is agreement, not provenance, and
  the Board report is not authority.
- **The viewer's authorization is the Board's.** It adds no field-level secrecy: every channel member
  who can read the thread can read the block, which is why private data must never be published.
- **Links that do not exist are documented, not faked.** Blueprint detail, execution and trace have
  no read path here, so the card says so in text; a URL in a message is never promoted to a link.
- **One Board, one browser, one process per view.** No HA, restart, second worker process or
  browser matrix; Chromium is required, and the run is opt-in and never part of `npm run check`.

## Declarative plans and `#97` 5-implementation benchmark (#95, isolated)

`npm run plans` runs `plan-pilot.mjs` against real `@vercel/board` `0.75.0` over loopback HTTP,
real `openTaskStore` (`src/task-store.mjs` with `#99` `maxRunningTasks: 2`), real
`@earendil-works/pi-durable` (`Harness`, `openNodeSqliteStorage`, `fauxProvider`), and the pure
validator/compiler in `src/plan-declaration.mjs` (see [Declarative plans](../../docs/plans.md)). No
worker runtime (`src/worker.mjs`, `src/relay.mjs`, Helm charts) is modified, and no shared dispatch
is enabled.

| Scenario | Verified |
| --- | --- |
| Pre-write validation & access | Oversized (`>100`), cyclic, unconsented, unauthorized, and non-member (`403`) plans create **0** Board tasks |
| Batch idempotency | Lost acknowledgement after `POST /tasks/batch` replays identically under the same `idempotencyKey` and `payloadDigest` (11 tasks, 0 duplicates), while changed payload under the same key is refused locally (`409 idempotency_payload_mismatch`) and by the Board (`409 duplicate_id`) |
| `#97` 5-implementation benchmark | One 11-task batch (`impl-1..5`, `review-1..5`, `integration`, with `#98` assignment blocks) runs under `maxRunningTasks: 2` (`maxObservedRunning === 2`, 3 roots reporting `#99` capacity wait) and advances every dependency, review binding, and condition edge with **0 supervisory model calls** |
| `#99` plan admission & restart | An authorized 6-entry plan (`> capacity 2`) with a failed prerequisite files all 6 tasks on the Board, but only the 4 released roots become local rows - the blocked dependent never gets an execution. Four independent connections racing 12 claims each admit exactly **2**; a cold reopen keeps the same 2 reservations and admits **0**; the full worker issues **0** Board claims; one confirmed release admits exactly one more (1 Board + 1 local claim, back to 2 of 2), for **3** ledger execution identities rather than one per entry. No Pi submission is placed for these claims: this proves admission, not dispatch |
| Outcome gate & remediation | `no_go` and `unstated` verdicts block `integration` with **1** deterministic scoped exception (`releaseIntegration: false`, zero merge/deploy authority), while corrected commits trigger fresh reviews and release `integration` (still granting zero merge/deploy authority) |
| Fail-closed bindings & failed prereq | Missing handoff, moved branch tip, wrong repository, duplicate `(sourceKey, commit)` replay, and failed prerequisite on the Board all fail closed cleanly |
| Evidence snapshot (`--evidence PATH`) | The same run's real compiled plan, three `evaluateDependencies` results, **7 accepted** review bindings (5 first-round verdicts plus both corrected re-reviews) and 5 refused ones, and both outcome gates become one bounded, redacted, read-only Markdown page that the Inbox body gate accepts; it dispatches nothing and approves nothing |

### Read-only evidence snapshot (`--evidence PATH`)

`npm run plans -- --evidence "$(mktemp -d)/manolo-97-plan.md"` writes one Markdown snapshot rendered by
`plan-evidence.mjs` from what the run observed, and from nothing else. It is opt-in: the default run
prints stdout only, no snapshot is committed, and the path must not exist yet. The page lists all 11
steps with their `needs[]` edges, required `<key>.verdict` conditions and final Board state; the
initial, post-implementation and failed-prerequisite dependency evaluations; all seven accepted
bindings (`review-1`..`review-5` with the verdict each recorded, including the `no_go` and `unstated`
that blocked integration, plus `review-3-r2` and `review-5-r2` at their corrected commits) with their
exact repository, base and commit, and each refusal's code; and both outcome gates with their
blocking keys, observed verdicts and `authority: { merge: false, deploy: false }`. An observation the
run did not make reads `not observed in this run` instead of being filled in.

The helper writes its own prose and validates every interpolated value against a closed shape - plan
keys, review keys, Blueprint names, verdict names, evaluator reason codes, 40-hex commits, `owner/name`
repositories and the evaluator's `plan-exc:` id. Assignment text, instructions, tool names, labels,
workspace paths and transcripts are never accepted as inputs, so there is no free text to redact; a
value that does not fit is a refusal that writes nothing and names only its code. The output is capped
at 16 KiB of UTF-8 (the `post_inbox` body limit) with no images, links or raw HTML. The file is created
exclusively (`wx`) with mode `0444` set through the open handle, so an existing file, directory or
symlink at that path is refused with `evidence_path_exists` and nothing is unlinked or overwritten;
each run takes a fresh path. `test/board-plan-evidence.test.mjs` proves the real `normaliseInboxBody`
gate accepts the rendered page and that a used path is refused untouched. Nothing posts it, and it
grants no dispatch, approval, merge or deploy authority.

### Coordination benchmark

`npm run benchmark97` runs `benchmark-97.mjs` (26 checks, 27 with `--evidence`; `--json`, `--keep`, `--evidence <fresh-path>`) back-to-back on the same 5-implementation + 5-review (with `rev-3` `no_go` -> corrective `impl-3b` -> `rev-3b` `go`) + 1-integration workload using real `openTaskStore` (`maxRunningTasks: 2`), real Pi Durable (`Harness` + `fauxProvider`), real git worktrees/commits, real loopback `@vercel/board` `0.75.0`, direct `src/authority.mjs` Ed25519 signed admission, `cancel-finish-receipts.mjs`, and headless Chromium (`card-viewer.mjs`).

Both arms use scripted Pi responses. The baseline drives the Task ledger directly, not the production Orchestrator tools. A fixed queue chooses the next delegation, with two provider calls per parent submission. The 28 calls describe this script, not a general estimate of cost. The driver attempts a concurrent claim to test the slot limit independently of that queue.

Only the plan arm waits for an actual 30-second lease expiry and runs Chromium. Total wall times are **not comparable**. Handoff and interactive timings below are observations from one local run, not bounds.

| Metric | Before (Legacy Orchestrator) | After (Declarative Plan on `#101`) |
| --- | --- | --- |
| Coordination-only model turns | `28` (initial submission + `13` wakes) | `0` |
| Persistent orchestrator executions | `1` | `0` |
| Handoff latency (assignment → 1st active child) | `42 ms` | `65 ms` |
| Reviewed commits integrated locally | 5 | 5 |
| Total workload executions completed | `13` | `13` (11-step plan + 3-step remediation; the original `integrate` never executed) |
| Max concurrent active workers (`maxRunningTasks: 2`) | `1/2` (`2/2` slots held: parked parent + 1 worker) | `2/2` (`2/2` slots held) |
| Interactive Conversation turn served while `2/2` busy | `true` (`4 ms`; ledger sampled `2/2` before and after the turn) | `true` (`3 ms`; same sampling, 0 Board claims taken for the turn) |
| Scoped exceptions on `no_go` verdict | `n/a (not fault-injected)` | `1` (deduplicated, `merge: false`, `deploy: false`) |
| Duplicate effects, one completion delivered twice (matched scenario) | `0` | `0` |
| Same completion delivered twice through the arm's own receipt path | 26 delivery attempts over 13 child completions, `13 -> 13` committed receipts (parent-outcome receipt, `task_parent_receipts`) | 2 delivery attempts over 1 completion, `1 -> 1` committed event (Board `task.completed`, reconciled from the local outcome receipt) |
| Board-only fault scenarios (after arm only, never compared with legacy) | `n/a (not injected)` | cold-restart duplicate Board writes `0`, stale-claim duplicate Board writes `0` |
| Lost outcomes (Board outage/restart + cold pod reopen) | `n/a (not fault-injected)` | `0` |

Both arms merge the five approved commits in isolated git worktrees. The checks verify the resulting tree and ancestry, including the corrected `impl-3b` and excluding the rejected `impl-3`. The plan arm checks the exact integration commit and base on the Board and in Chromium. No remote branch is merged.

What each arm measures:

- **Before** models a persistent parent Orchestrator: 1 execution across the initial submission and 13 wakes. Child waits park the parent while it keeps one of the two slots. At the first child's first tool call the probe reads the ledger (`slot_held=2`), attempts a second concurrent claim and records both the refusal and the `waiting.reason = 'capacity'` note the already-created `impl-2` then carries. It serves one real `pilot-chat` turn on its own Conversation while `2/2` Task slots are held, counting the model call and sampling `2/2` before and after. It runs **no** Board rescue or stale-claim fault injection, so its exception, Board-fault and lost-outcome cells are `n/a`, not `0`. It does run the matched delivery replay described below.
- **After** releases every plan edge from the ledger's own reconciliation inside the `settle` transaction (`0` model turns); the explicit `reconcilePlanSteps` call that follows reports `released: []`, which the check asserts rather than assumes. `rev-3`'s `no_go` leaves the original `integrate` permanently `blocked_condition` (the Board still projects it `ready`, which is why the projection is advisory) while the 3-step remediation plan `impl-3b -> rev-3b -> integrate-remediated` is filed, claimed and executed on the same ledger.

### The matched delivery/replay scenario (#106)

`#106` asks for duplicate effects to be compared, not assumed. Both arms therefore run **one identical scenario on the same
step**: the verified completion of `impl-1` is delivered a second time through the arm's own admission and receipt paths,
with no tool call and no model turn.

- **The ledger half is the same code in both arms.** The exact submission that produced `impl-1` is re-presented to
  `recordAdmission`, the accepted `acceptFinish` is replayed under its own operation key and under a fresh one (the
  lost-acknowledgement retry), and the `settle` is replayed the same two ways. The first two calls are answered by the
  stored receipt, the retries are refused at the terminal fence, and `recordAdmission` returns `false`. Five counters are
  read before and after each run: commits on the step's branch (`git rev-list --count`), the terminal `task_ledger` row,
  its `task_events` outcome row, and its `task_operations` finish and settle receipts. The check requires all five to be
  unchanged, the branch tip to be identical, both receipt replays to answer, and both retries to refuse.
- **The consumer half uses each arm's own delivery receipt, and the mechanisms are not claimed to be the same.** The
  legacy arm re-presents each frozen child outcome to the Orchestrator wake it already received: 13 re-deliveries, each
  answered by the `task_parent_receipts` row it already had (13 receipts, 0 second receipts), and no consumed event owed
  again. The plan arm replays
  the Board completion it published for `impl-1` through `reconcileOutcome`: 2 attempts, `0` additional writes, still
  exactly one `task.completed` event. Both counts are `1 -> 1`.
- **The Board is not a shared fault surface.** Outage, cold restart and stale-claim injection stay in the plan arm and are
  reported in their own `boardFaultScenarios` block with their own counters; the legacy arm reports `n/a` for those and
  the two are never subtracted from one another. Lost outcomes remain `n/a` in the legacy arm for the same reason.

This proves the *receipt-guarded delivery* claim for this scenario in both arms. It does not prove that every legacy
delivery path is retired, and it says nothing about a delivery whose receipt was never written in the first place.

This is an isolated pilot proof only: shared Board dispatch remains disabled in production, and candidate custom paths listed in [Board migration: candidates for deletion](../../docs/board-migration.md#candidates-for-deletion-and-their-gates) remain retained until their migration gates pass.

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
   claim marks leadership. Assignment metadata is published as a report and filtered by label; it
   never feeds admission. No Manolo admission, scheduler or worker consumes Board state. Stopping
   publication is the rollback, because every pin lives in the pod.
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
| `completion-receipts.mjs` | The #100 slice's narrow helper: durable completion receipts, stable operation identity, `reconcile()` |
| `recovery.mjs` | The opt-in lost-completion-acknowledgement fault-injection run, with `--json` and `--keep` |
| `filing-receipts.mjs` | The #100 filing slice's narrow helper: durable filing receipts, the qualified native key, `reconcileFiling()` |
| `filing-recovery.mjs` | The opt-in filing-to-linking fault-injection run, including a real separate-process crash, with `--json` and `--keep` |
| `admission-receipts.mjs` | The #100 Slice C helper: claim-to-admission receipts, deterministic Pi `requestId`, live fencing, worker-ownership enforcement, delivery & outage receipts |
| `admission-recovery.mjs` | The opt-in Slice C fault-injection run across Boundaries 1–3, with `--json` and `--keep` |
| `assignment-metadata.mjs` | The #98 report: the closed v1 block and label, the fixture pin and the catalog/identity verification, and the trusted-versus-reported display |
| `assignment.mjs` | The 88-check #98 run: real Board publishes, filters, denials, forgeries, two-worker refusals and the no-admission scan, with `--json` and `--keep` |
| `card-viewer.mjs` | The #98 rendered view: one read-only loopback page per principal, a fresh Board read per load, the card/thread/filter and the refusal pages |
| `card-browser.mjs` | The 64-check rendered run: real Chromium over three viewers, a hostile reply, relabel freshness, unsupported/invalid assignment blocks, a refused pin, denial, forgery, write refusal and revocation, with `--json` and `--keep` |
| `plan-pilot.mjs` | The opt-in Slice D (#95/#97) run plus #99 capacity admission: pure plan validation/compilation, batch idempotency, `#97` 5-implementation benchmark (`maxRunningTasks: 2`, 0 supervisory turns), a 6-entry plan admitted under racing connections and a cold reopen, outcome gates, and fail-closed bindings, with `--json`, `--keep` and `--evidence PATH` |
| `plan-evidence.mjs` | The snapshot's closed-shape renderer and exclusive read-only writer: bounded Markdown, validated values, refusal codes, and `writePlanEvidence()` |
| `board-fairness.mjs` | The #99 slice's decision procedure: the qualified keys, the durable rotation cursor and filings, and the capacity-first `createFairRotator().step()` |
| `fairness.mjs` | The opt-in #99 two-Board run: capacity before claim, sustained alternating load, private work and an interactive turn, a cold reopen, and one Board's outage, with `--json` and `--keep` |
| `test/board-fairness.test.mjs` | The decision procedure's clock-free guard cases: capacity before read (including a branch-filled worker), strict rotation, skip-on-empty/outage, local-first, cancel-before-release with no stale row, displacement, a failed or throwing cancellation keeping the lead with no release, the rotation past a Board that keeps failing, the per-obligation skip of an unresolved claim, an unconfirmed release counted as none, a lost release reply that closes the pending handback without a second release or a stall, an attempt started by another handle, both lost-reply cases, and the persisted cursor. Part of `npm run check` |
| `test/board-plan-evidence.test.mjs` | The snapshot's guard cases: every step, all 7 accepted bindings and their verdicts, the real Inbox body gate, planted markers absent, unsafe values refused with no file, `not observed` honesty, the 16 KiB cap, and the `0444` exclusive write. Part of `npm run check` |
| `test/board-completion-receipts.test.mjs` | The helper's deterministic guard cases: one write under competing settlements, two handles on one file, and the post-write checks. Part of `npm run check` |
| `hold-receipts.mjs` | The #96/#100 isolated hold-recovery helper: `openHoldReceipts()`, `reconcileHoldRelease()`, `admitAfterRelease()`, closed `operatorChoicesFor()` |
| `hold-recovery.mjs` | The opt-in #96/#100 hold-recovery fault-injection run across 7 scenarios (real Board, real ledger, real Pi Durable), with `--json` and `--keep` |
| `test/board-hold-receipts.test.mjs` | Deterministic unit suite for `hold-receipts.mjs`: identity, commitment, closed `operatorChoices`, stale `publishing` crash recovery, multi-handle isolation, `#99` capacity deferral, live-Pi fencing, and single-admission guard. Part of `npm run check` |
| `cancel-finish-receipts.mjs` | The #100 isolated cancellation-vs-finish helper: `openCancelFinishReceipts()`, `outcomeOperationIdentity()`, `outcomeCommitment()`, `reconcileOutcome()`, closed `operatorChoicesFor()` |
| `cancel-finish-recovery.mjs` | The opt-in #100 cancellation-vs-finish fault-injection run across 5 scenarios (real Board + real Task ledger), with `--json` and `--keep` |
| `test/board-cancel-finish-receipts.test.mjs` | Deterministic unit suite for `cancel-finish-receipts.mjs`: single-winner `409` enforcement both ways, visible `outcome_attempts`, external-effect visibility, commit/base validation, stale `publishing` recovery, multi-handle isolation, concurrent `Promise.all` races, and persisted `operatorChoices` alignment. Part of `npm run check` |
| `e2e-pilot.mjs` | The opt-in `#101` end-to-end two-agent pilot (`--json` and `--keep`): real Board, two separate personal pods (`openTaskStore` + Pi Durable `Harness`), `src/authority.mjs` signed admission, real git handoff commit, Chromium card/thread inspection (owner vs contributor vs denied non-member, revocation, off-catalog refusal), outage independence, lease-expiry claim loss without duplicate execution, rollback, and zero leaked event-loop resources. Isolated pilot only; shared dispatch remains off in production |
| `benchmark-97.mjs` | The opt-in `#97` §6 / `#106` before-vs-after five-implementation benchmark on the `#101` path (26 checks, 27 with `--evidence`; `--json`, `--keep`, `--evidence <fresh-path>`): runs a scripted parent and a declarative plan back-to-back over real `openTaskStore` (`maxRunningTasks: 2`), Pi Durable `Harness`, real git commits, `@vercel/board` `0.75.0`, `src/authority.mjs`, `cancel-finish-receipts.mjs`, and Chromium (`card-viewer.mjs`), measuring coordination turns, persistent orchestrator executions, handoff latency, a concurrent claim refused at `2/2` slots, a busy interactive turn in both arms, one matched completion-delivered-twice replay in both arms counted from git and durable receipts, scoped `no_go` exception gating with a 3-step remediation plan, plan-arm-only outage/restart/claim-loss faults reported apart from that replay, and candidate custom paths without deleting any code. Isolated pilot only; shared dispatch remains off in production |
| `package.json`, `package-lock.json` | `@vercel/board` `0.75.0`, exact and independently locked |
