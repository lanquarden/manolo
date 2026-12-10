# Board Task projection

Manolo can mirror the lifecycle of one owner's Tasks to a self-hosted Board. The
projection is **one-way, advisory and off by default**: the pod's own Task ledger
stays authoritative, the Board is never read, and no scheduler step waits on it.
A Board that is down, slow or misconfigured changes nothing about whether a Task
runs.

This is a first-phase deployment: it reports state, it does not accept work.

## What leaves the pod

One HTTP request per Task lifecycle transition:

```json
{ "taskId": "9f2c4a1b6e8d0c3f5a7b9e1d2c4f6a8b", "status": "running", "updatedAt": "2025-02-11T09:14:03.512Z" }
```

- `taskId` — the ledger's opaque Task id (1–128 ASCII letters, digits, `_`, `-`).
- `status` — `queued`, `running`, `waiting`, `done`, `failed` or `cancelled`. That
  is the ledger's whole closed set, so the projection never maps or invents one.
- `updatedAt` — the timestamp the transition was **committed** with, as canonical
  ISO 8601 UTC (`Date.toISOString()`). It is the ledger row's own time, never the
  time of the read.

Nothing else is sent: no title, Task input, progress notes, owner, scope,
Blueprint, repository or pull-request fact. The module does not read those
columns, and the payload is a fixed three-key object.

The request is `POST` to the configured endpoint with
`Authorization: Bearer <token>` and `Content-Type: application/json`. Redirects
are not followed, so the token can only reach the configured endpoint. The
receiver answers any 2xx; a duplicated event is accepted as success, which is
what makes every retry safe.

## Turn it on

Set all three variables on **one** worker:

| Variable | Meaning |
| --- | --- |
| `MANOLO_BOARD_TASK_URL` | The full endpoint, ending at `/api/manolo/v1/task-events`. HTTPS, or plain HTTP for a cluster-local host (loopback, a private address range, or a `*.svc` / `*.cluster.local` name). No query, fragment or credentials in the URL. |
| `MANOLO_BOARD_TASK_TOKEN` | The bearer token, printable ASCII without spaces. Write-only. |
| `MANOLO_BOARD_TASK_OWNER` | Exactly one owner principal, and one this worker lists in `MANOLO_OWNERS`. A comma list or a foreign owner refuses startup. |

Two of three is a configuration error, not a partial default. Unset all three
and the feature costs nothing: no tables, no triggers, no timers, no network.

The owner names the **scope**, so the projection can only ever export the Tasks
that belong to that owner on that agent. The scope is derived at startup with
the same helper every owner route uses (`sessionKey({ owner, agent })`), and the
ledger triggers that feed the projection are created for that one scope — another
owner's transitions are never recorded at all.

Optional: `MANOLO_BOARD_TASK_TICK_MS` (default `2000`) sets the drain interval.
It is a local pace, like the Task scheduler's tick; `0` runs no tick.

## How it is fed

Two SQLite triggers on `task_ledger` — one on insert, one on a status update —
copy the id, the new status and the commit's timestamp into `task_board_outbox`
inside the same transaction as the transition. A rolled-back transition leaves no
row. This is the whole seam: no mutator, scheduler pass, claim, settle or cancel
is aware of the projection, and the outbox is the only queue.

One non-overlapping loop drains it: at most 25 rows per pass, one request in
flight, a 5 s timeout per request, and a pass stopped at its first failure so a
later transition can never overtake an earlier one. Delivery is the only side
effect — a row is deleted when the receiver accepts it.

## Replay, catch-up and failure

- **First enable.** The newest 200 Tasks of that owner are queued once with the
  state they are in now (oldest first), so a Board brought up against a ledger
  with history is not blank. This is a bounded snapshot, not a reconstruction:
  transitions older than that, or that a Task has already moved past, are not
  replayed. A marker commits with the snapshot, so a restart never re-sends it.
- **Restart.** Undelivered rows live in the same SQLite file as the ledger, so a
  restart resumes the backlog exactly where it stopped; triggers are re-created
  idempotently.
- **Outage.** A failed delivery stays queued and is retried at 1 s, 2 s, 4 s …
  up to 60 s, forever. The projection never drops a transition it can express,
  because dropping one would leave the Board quietly wrong. The backlog is
  bounded by the transitions the ledger makes while the endpoint is unreachable,
  and each Task contributes one row per transition it actually made. A non-2xx
  answer — including a 401 from a wrong token — is treated like a network
  failure, so it retries at the capped interval instead of giving up.
- **Logging.** One line per outage (`Manolo Board projection delivery failed.`),
  not one per attempt; the first successful delivery re-arms it. Nothing about a
  Task, and never the token, is logged.

A row the contract cannot express — an id or status outside the grammar, or a
timestamp that does not parse — is dropped rather than retried forever, because
no retry could make it valid.

## Security notes

- `MANOLO_BOARD_TASK_TOKEN` is read once at startup and then removed from the
  worker's own environment, so MCP servers, coding tools, `git` and Task children
  do not inherit it. It is also reserved: `MANOLO_BASH_ENV` refuses to name it,
  and it is added to the worker's redaction set.
- This is not a sandbox boundary. The token is a write-only credential for one
  endpoint, and a compromised pod could still read its own config.
- The projection can be enabled on exactly one worker per owner, though two
  replicas would only produce duplicate events, which the receiver already
  accepts.

## Verify a deployment

With the three variables set, a worker logs `Manolo worker listening on <port>`
without waiting for the Board, and a Task that changes status produces one POST:

```sh
kubectl -n manolo logs deploy/manolo-primary | grep -i board
```

No line after startup means either no transitions yet or a healthy mirror. To
confirm what was sent, point `MANOLO_BOARD_TASK_URL` at a local receiver first:

```sh
node -e "require('node:http').createServer((q,s)=>{let b='';q.on('data',c=>b+=c);q.on('end',()=>{console.log(q.method,q.url,q.headers.authorization,b);s.writeHead(204).end()})}).listen(8099)"
```
