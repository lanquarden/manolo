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
| Task ledger (`src/task-store.mjs`) | `tasks`: create (root and child), claim, admission (and the `inbox` topic when it stamps an answer delivered), a block whose reason changed or a withdrawal, a park (with `inbox`), progress, accepted finish, settle (with `inbox` when it stamps deliveries), a response (with `inbox`), a lost execution, a discharged abort, a cancel (with `inbox` when the tombstone closed an open item, including a descendant's) | lease renewal, a repeated block reason, admission windows, deferred intents, abort retries, notice classification/stamping/claims, asset pruning, migrations and **every read** |
| Child waits (`src/task-wait.mjs`) | `tasks`: the park of an orchestrator that yielded, and the wake that returns it to `queued` | arming a wait, a replayed completion, and every read |
| Chat questions (`src/inbox-store.mjs`) | `questions`: a question opening, a receipt (answer/decline), and the continuation admission | the drain's `pending`/`retry` bookkeeping |
| Relay notes (`src/relay-store.mjs`) | `notes`: a note inserted for a recipient agent | a replayed note, the queue and conversation tables |

The rule behind the table is one line: **every mutation that changes an Inbox item moves `inbox` in the same commit that
moves whatever else it changed**. A tombstone that closes the owner's open card moves `tasks` *and* `inbox`, so the card
cannot outlive its badge by a fallback interval; a discharged abort moves `tasks` alone, because it changes the detail's
`abortPending` and nothing the Inbox shows.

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
  upstream, so a disconnected browser frees the worker socket. An upstream that ends **cleanly** - the pod hung up, a proxy
  ended the body, no `reset` frame explained it - is not left looking live: the relay ends its subscribers with
  `reset(upstream)` so they reconnect, instead of leaving a tab with no upstream behind it until its own rotation.
- **Planned close.** About one heartbeat every 10 s, and a rotation that ends the stream within 55 s so a cookie that was
  revoked while the request was open is re-checked (the relay also re-reads its session on every heartbeat). The tab
  re-authenticates by reconnecting; nothing trusts an open request forever.
- **Bounded.** One pending coalesced vector per subscriber (at most one dirty frame per 100 ms per scope), frames under
  2 KiB, and a reader that falls behind is retired with `reset` instead of buffered - the retirement frame is written even
  though the socket is already over its bound, so a slow consumer can never make the writer recurse. Every dirty frame
  carries the whole vector, so a tab that missed one still converges.
- **Refusals.** Capacity is `429` with `retry-after`, never a 5xx (which reads as an outage) and never a 401 (which reads
  as a sign-in problem). A relay without the route answers `404`, a skewed worker `503`: all three are degradation.

## The browser

One coordinator per tab, in `web/features/workspace/events.ts`, created by the shell:

- `connecting → live` on the first `ready`. While `live`, **no** routine Tasks list, Task detail, Inbox or counts read is
  scheduled: a commit produces a frame, and the frame produces at most one batch of reads per **500 ms** (with one trailing
  batch). The shell exposes the coordinator's state as `data-freshness` on the workspace root, which is what the browser
  fixture asserts against.
- **The revision vector decides, not the calendar.** The tab remembers the epoch and the vector its data corresponds to. A
  rotation (a planned close) costs **one** catch-up batch, not three: the reset itself reads nothing, the close reads once,
  and the handshake that follows reports the same vector in the same epoch, so it asks for nothing. A reset that is *not* a
  planned close - a restart, an overflow, a retired slow reader, a frame this build does not speak - discards the cursor,
  and the next handshake reads exactly once. A vector that moved while the stream was closed is read once.
- `dirty` topics go to the readers that render them: the sidebar counts, the Tasks list and its selected detail, and the
  Inbox panel. A **retained panel that is not the shown tab is marked, not read**: it issues nothing on a commit and reads
  once when the owner comes back. The rail is always on screen, so its counts still follow the commit.
- `reset`, a reconnect, a foreground or an `online` event is **one** catch-up read of what the tab shows, then a reattach.
  A stream that ends without ever having been live (a relay in front of a stopped worker answers `200` and a `reset`) reads
  **nothing** on any of its attempts and climbs the retry ladder: the attempt counter advances on every stream that was not
  a planned rotation, so twenty seconds of an unreachable worker is a handful of attempts and zero reads, not twenty of
  each.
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

## Measured, and what the numbers are

`test/workspace-freshness-browser.test.mjs` drives the built Next export against a real relay and a real worker in headless
Chrome, with one owner, one agent and a ledger the test seeds. It is opt-in
(`MANOLO_NEXT_WORKSPACE_DIR=web/out`) and synthetic throughout: no owner data, no deployment, no credential that is not
generated in the test. The last measured run on this branch:

| Target (from the design) | Measured |
| --- | --- |
| Receipt → rendered confirmation **≤ 250 ms** | **39 ms** for the words, the rail badge and the card to all follow one answer; exactly **1** answer POST |
| Committed external change → rendered UI **≤ 1 s p95, ≤ 2 s max** | **25 samples**: p50 719 ms, **p95 725 ms**, max 727 ms, across the Tasks list (10), the Inbox card for an answer (7) and for a cancel (7), and the selected detail (1) |
| Badge (rail counts) **≤ 1 s p95** | **17 samples**: p50 712 ms, p95 718 ms, max 718 ms |
| Idle steady state: **zero** routine list/count/Inbox GETs | **60 s** with `data-freshness=live` at both ends: 0 list, 0 detail, 0 counts, 0 Inbox, 0 stream GETs |
| Selected running detail **≤ 1 s** (this slice keeps the poll) | 6 reads in 6.0 s, i.e. the 1 s poll and its 60/min cap |
| Entry/re-entry of a retained panel **≤ 1 s** | a commit while the panel was hidden issued **0** reads; switching back re-read once in **4 ms** |
| Degraded **≤ 6 s** Tasks, **≤ 12 s** Inbox/badges | 2 Tasks reads and 1 counts read per 11 s; 1 Inbox read per 11 s while that panel is shown; 0 list and 0 Inbox reads while neither is |
| Fallback stops after recovery | 0 list, 0 counts, 0 Inbox reads in the 11 s after the stream came back |
| Drain | the tab kept its last data and its DOM without a reload, and retried the stream |

What the numbers depend on: a loopback worker and relay on one machine (every GET well inside 250 ms), a 500 ms batch
window, the relay's 100 ms dirty window, and a rotation kept out of the measurement windows (180 s in the fixture). The
25-sample p95 is a p95 of *this* fixture, not a promise about a phone on a slow network; the design's numbers are the
targets, and these are what one honest run of the fixture measured.

Two costs are deliberately *not* in the table: a worker restart or an overflow reads one fresh baseline (rare, and
correct), and the selected running Task's 1 s detail read is the poll this slice keeps on purpose.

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

New revision code in `src/task-store.mjs`, `src/task-wait.mjs`, `src/inbox-store.mjs` and `src/relay-store.mjs`, new routes
in `src/worker.mjs` and `src/relay.mjs`, and the new contract module are **all guard paths in
`tools/worker-releases.mjs` and inside the backend fingerprint** (`src/workspace-artifact.mjs`). A revision-feed change
therefore cannot be staged in place:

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
