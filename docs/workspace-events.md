# Workspace freshness (event-driven Task/Inbox updates)

The workspace's Task list, Task detail, Inbox and sidebar counts used to be kept current by polling: counts every ten
seconds, the Tasks list every four while active work existed, and the Inbox only when it was opened or after a local
action. A change committed by something else - the scheduler claiming a Task, a child parking an item, another tab
answering a question - could therefore stay invisible for far longer than a person expects, and nothing in the browser
could tell "nothing changed" from "this tab cannot hear about it".

This slice replaces that with one authenticated stream of **invalidations** plus the reads the workspace already had. A
frame says *which topic moved*; the tab then takes the authoritative JSON read it already knows how to take. The stream
never carries content - no Task title, note body, prompt, transcript, owner, agent or ID - and a tab that misses frames
takes a fresh baseline instead of replaying them.

## What publishes, and what does not

A **revision** is a per-owner, per-topic counter (`workspace_revisions(scope, topic, revision, updated_at)`) written in the
**same SQLite transaction** as the visible change it describes. Listeners are told only after `COMMIT`, so a rollback, a
refused mutation or a no-op replay publishes nothing, and a crash between commit and notification loses the announcement
but never the number: the next `ready` reports the committed vector.

| Store | Publishes (`scope` = owner) | Stays silent |
| --- | --- | --- |
| Task ledger (`src/task-store.mjs`) | `tasks`: create (root and child), claim, admission (and the `inbox` topic when it stamps an answer delivered), a block whose reason changed or a withdrawal, a park (with `inbox`), progress, accepted finish, settle (with `inbox` when it stamps deliveries), a response (with `inbox`), a lost execution, cancel | lease renewal, a repeated block reason, admission windows, deferred intents, abort retries, notice classification/stamping/claims, asset pruning, migrations and **every read** |
| Chat questions (`src/inbox-store.mjs`) | `questions`: a question opening, a receipt (answer/decline), and the continuation admission | the drain's `pending`/`retry` bookkeeping |
| Relay notes (`src/relay-store.mjs`) | `notes`: a note inserted for a recipient agent | a replayed note, the queue and conversation tables |

The vocabulary is coarse on purpose. A topic names a projection family, never a row, so a frame cannot leak an ID and the
browser cannot name one. The ledger's `task_events` FIFO (`src/task-wait.mjs`) is a different record with a different job;
this feed is not an audit log and nothing here changes scheduler order, authority, retries or notice policy.

## The wire

```
browser ── GET /api/workspace/events ──► relay ── GET /v1/workspace/events ──► worker
                (owner-authenticated)              (agent token + asserted owner)
```

Frames are Server-Sent Events with one `data:` line of JSON, and the whole schema is in `src/workspace-events-contract.mjs`:

```json
{"v":1,"type":"ready","epoch":"<opaque>","revisions":{"tasks":3,"inbox":1,"questions":0,"notes":2}}
{"v":1,"type":"dirty","topics":["tasks"],"revisions":{"tasks":4,"inbox":1,"questions":0,"notes":2}}
{"v":1,"type":"reset","reason":"rotate"}
{"v":1,"type":"ping"}
```

- **Path.** The browser route is outside `/api/agent-workspace/v2`: that prefix forwards bounded JSON GETs (1 MiB, 8 s) and
  cannot stream. The worker route is internal; only the relay calls it, with its own credential and the owner it asserted.
- **Epoch.** Minted when the process that owns the revisions starts. A cursor from another epoch is a `reset`, which makes
  a restart or a scope change a fresh baseline rather than a silent gap.
- **Fan-out.** The relay keeps **one upstream per owner+agent** and fans out to at most **4** browser subscribers for it
  (**32** per relay; the worker caps itself at 4 per owner and 32 in total). The last subscriber leaving aborts the
  upstream, so a disconnected browser frees the worker socket.
- **Planned close.** About one heartbeat every 10 s, and a rotation that ends the stream within 55 s so a cookie that was
  revoked while the request was open is re-checked (the relay also re-reads its session on every heartbeat). The tab
  re-authenticates by reconnecting; nothing trusts an open request forever.
- **Bounded.** One pending coalesced vector per subscriber (at most one dirty frame per 100 ms per scope), frames under
  2 KiB, and a reader that falls behind is retired with `reset` instead of buffered. Every dirty frame carries the whole
  vector, so a tab that missed one still converges.
- **Refusals.** Capacity is `429` with `retry-after`, never a 5xx (which reads as an outage) and never a 401 (which reads
  as a sign-in problem). A relay without the route answers `404`, a skewed worker `503`: all three are degradation.

## The browser

One coordinator per tab, in `web/features/workspace/events.ts`, created by the shell:

- `connecting → live` on the first `ready`. While `live`, **no** routine Tasks list, Task detail, Inbox or counts read is
  scheduled: a commit produces a frame, and the frame produces at most one batch of reads per 250 ms.
- `dirty` topics go to the readers that render them: the sidebar counts, the Tasks list and its selected detail, the Inbox
  panel (a retained panel is marked, not polled - a hidden panel still re-reads when its topic moves).
- `reset`, a reconnect, a foreground or an `online` event is **one** catch-up read of what the tab shows, then a reattach.
- Without a stream - missing, refused, disconnected - the tab degrades to the bounded fallback: **5 s** Tasks, **10 s**
  Inbox and counts while it is visible, **nothing** while it is hidden, with an attempt ladder that starts at 1 s and backs
  off (with jitter) to 60 s. A tab that has never been live does not re-read on each failed attempt; the fallback cadence is
  what keeps it current. A verified healthy stream stops the fallback again.
- The selected **running** Task's live tool output is still the 1 s `?live=1` read. It is not part of this slice: the Pi
  activity bridge that would replace it needs its own measured adapter.

Receipts keep three records apart. A POST receipt says the answer, review or decline was **recorded** (and, for a Task,
that its transaction queued the continuation). **Queued** is that receipt's effect or the latest authoritative state, never
a claim that execution started. Only the ledger's own `deliveredAt` says the answer reached the running child; before it,
the Task detail says **"Resuming — delivery not confirmed."** An unknown mutation outcome is verified with a GET and never
replayed, and a Chat-origin answer never says a Task was queued.

## Fallback and compatibility

- **Old relay, old worker, skewed worker.** The workspace treats a missing stream as degradation, never as an empty
  workspace: counts stay "unknown" rather than zero, the Inbox keeps reporting unavailable separately from empty, and the
  manual Refresh stays.
- **No new dependency.** The feed needs no broker, no WebSocket and no new package; it is one HTTP GET and one SQLite table
  per store.
- **If a gateway cannot carry SSE.** The same data model works as a bounded long-poll of the same vector on the same
  authenticated GET. That is the documented fallback if an intermediary buffers or times out the stream; it is not
  implemented in this slice, because the gateway has not been measured (below).

## Rollout

New revision code in `src/task-store.mjs`, `src/inbox-store.mjs` and `src/relay-store.mjs`, new routes in `src/worker.mjs`
and `src/relay.mjs`, and the new contract module are **all guard paths in `tools/worker-releases.mjs` and inside the
backend fingerprint** (`src/workspace-artifact.mjs`). A revision-feed change therefore cannot be staged in place:

1. Build and roll out **one image** carrying worker, relay and the bundled Next workspace at the same commit.
2. Verify the relay's route answers (a `ready` frame) and the workspace's sidebar counts, Tasks and Inbox render from it.
3. Only then consider a UI-only activation for a later UI change, with the read-only preflight re-run against the running
   process.

A partial rollout of this slice is safe but not useful: the browser on the previous UI has no stream client, and the new UI
against an old relay degrades to its polling fallback.

### Before any deployment: gateway checks (not run in this Task)

The relay sits behind an Envoy HTTPRoute with an OIDC SecurityPolicy. Git and CI do not prove what that gateway does to a
long-lived response, so a deployment should first verify, against a loopback or an authorized staging gateway:

- **flush** - response headers and the first `ready` frame reach the client promptly, and a `dirty` frame arrives without
  buffering;
- **idle** - a heartbeat every 10 s keeps the connection alive for longer than any configured idle timeout;
- **disconnect** - closing the browser aborts the relay's upstream request (the worker sees its subscription end);
- **auth at reconnect** - the rotation's reconnect is re-authenticated, and a revoked cookie ends the stream instead of
  continuing to deliver frames;
- **drain** - a relay restart or worker update closes streams with `reset`/`503` rather than holding the listener open.

None of that was run for this change: this Task used loopback fixtures and a local headless browser only, and made no
change to home-ops, staging or any deployment.
