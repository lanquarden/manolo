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

A topic names a projection family, never a row. The worker registers its topic names and the workspace chooses which ones
it reads; neither accepts an owner, route, or subscription selector in a frame. The relay owns only the `notes` topic.
The ledger's `task_events` FIFO (`src/task-wait.mjs`) is a separate record for waking Orchestrators, not this feed.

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
- **Worker-owned topics.** The relay validates the envelope, merges its own `notes`, and fans out without knowing the
  worker's topic registry. Names are short ASCII labels; revisions are nonnegative safe integers. The worker has up to
  15 topics, with one slot reserved for relay `notes`, inside the 2 KiB wire bound. A workspace ignores a valid topic it
  has no reader for, while still comparing the revisions it understands. The worker's topic set is stable within its feed epoch.
- **Epoch.** Minted when the process that owns the revisions starts. A cursor from another epoch is a `reset`, which makes
  a restart or a scope change a fresh baseline rather than a silent gap. The epoch a **relay** reports covers both
  generations a frame there is minted from: `relayEpoch(workerEpoch, noteEpoch)` in the contract module hashes the worker's
  feed epoch together with the relay's own note-feed epoch (64 hex characters, opaque to the browser, compared only). The
  vector a relay writes is the worker's revisions merged with *its own* `notes` revision, and the two live in different
  databases, so a relay that restarted onto the same worker - or a second replica with its own note table - would otherwise
  report the epoch and the numbers a tab already covered while the notes behind them are different notes. It is asserted in
  `test/workspace-freshness-relay.test.mjs` with two relays over one worker and the same note count: the numbers are equal,
  the epoch is not.
- **Fan-out.** The relay keeps **one upstream per owner+agent** and fans out to at most **4** browser subscribers for it
  (**32** per relay; the worker caps itself at 4 per owner and 32 in total). The last subscriber leaving aborts the
  upstream, so a disconnected browser frees the worker socket. An upstream that ends **cleanly** - the pod hung up, a proxy
  ended the body, no `reset` frame explained it - is not left looking live: the relay ends its subscribers with
  `reset(upstream)` so they reconnect, instead of leaving a tab with no upstream behind it until its own rotation.
- **Planned close.** About one heartbeat every 10 s, and a rotation that ends the stream within 55 s so a cookie that was
  revoked while the request was open is re-checked (the relay also re-reads its session on every heartbeat). The tab
  re-authenticates by reconnecting; nothing trusts an open request forever.
- **An upstream has to prove it is alive.** Two watchdogs on the relay, both ending the same way (`reset(upstream)`, then the
  browser's own backoff): a worker that has not written its `ready` inside 1.5 s is *stalled*, and a worker that has written
  nothing - no frame, no heartbeat - for three heartbeats is *silent*. Neither becomes a `ready` for the tab. This is the
  difference between a degraded tab and an empty one: a handshake over a worker that never answered would have carried a
  zero vector, told every tab "nothing has ever changed", and switched the bounded fallback off.
  The browser holds the same line from its own side: a handshake that has not arrived in 8 s and a stream that has said
  nothing for 40 s both end the attempt and degrade the tab. `ready` therefore always means a worker said so, and `live`
  always means something is still arriving.
- **Bounded.** One pending coalesced vector per **scope**, frames under 2 KiB, a reader that falls behind retired with
  `reset` instead of buffered (the retirement frame is written even though the socket is already over its bound, so a slow
  consumer can never make the writer recurse), and **at most four dirty frames a second per scope measured on the wire**.
  That last number is a *wire* budget and it is shared: `src/workspace-events-stream.mjs` keeps one pending topic set and
  one window per scope, a flush fans out the latest vector, and the window is the design's
  `250 ms` **times the number of subscribers** - so one tab flushes four times a second, two tabs twice a second, four tabs
  once a second, and the frames that reach the wire in a second stay four between them whatever the fan-out is. A window
  per subscriber would have been four a second *each*: sixteen frames a second on the wire for four tabs, and the same
  multiplication of the reads those frames provoke.
  The trade-off is real and deliberate: **more tabs on one scope means each tab hears about a commit later** - up to one
  widened window - because a fixed four frames a second now has to be shared between them. One tab (the case the ≤ 1 s
  target is measured against) flushes every 250 ms; four tabs flush every second, so a commit on a four-tab scope can reach
  a tab about 750 ms later than it would on a single-tab one, on top of the browser's own 500 ms batch. The owner chose the
  wire budget over per-tab freshness; this paragraph is what that choice costs.
  The worker's internal hop coalesces per tick rather than adding a second window of its own - two 250 ms windows in front
  of the browser's 500 ms batch would be a full second of budget before a read leaves - and it is why the measured
  commit-to-render p95 below is in the hundreds of milliseconds rather than something a target cannot hold. Every dirty
  frame carries the whole vector, so a tab that missed one still converges.
- **Refusals.** Capacity is `429` with `retry-after`, never a 5xx (which reads as an outage) and never a 401 (which reads
  as a sign-in problem). A relay without the route answers `404`, a skewed worker `503`: all three are degradation - the tab
  keeps its data and polls. A **`403`** is different: the relay answered and refused *this session* the stream, which no
  retry fixes. It is latched in `web/lib/workspace-api.ts` for the life of the page (`streamDenied`), the coordinator stops
  asking (the latch is one of the two things its `expired` check reads), and the scoped views are **cleared** rather than
  left on screen behind a refusal: the panels render as nothing read yet, the badges render as unknown, and the workspace
  shows the sign-in prompt. An ended sign-in clears the same way - `data-freshness` is what a test asserts, and neither
  latch is ever un-latched without a reload.
- **A drain is not a shutdown.** A supervised worker stays up while it drains, so a feed left attached would keep a tab
  `live` over a process that has stopped serving. Entering the drain therefore ends every open feed with `reset('drain')`
  and the route refuses new subscriptions with `503` + `retry-after: 5` (`worker_updating`) until the drain lets go - the
  same shape every other paused write already answers, which the relay turns into a degraded tab and a reconnect. Asserted
  end to end against a real supervised worker in `test/workspace-freshness-route.test.mjs`.

## The browser

One coordinator per tab, in `web/features/workspace/events.ts`, created by the shell:

- `connecting → live` once the handshake **and** the read it asks for have both been applied. A `ready` frame says what the
  tab is *owed*, not what it holds, so `live` is published only when the tab's own applied coverage equals the vector the
  stream just reported (see `current()` in `events.ts`). A handshake whose baseline read failed leaves the tab **degraded** -
  current within one fallback interval - and the baseline itself joins the owed ladder, so it is retried in a second rather
  than waiting up to a minute for the stream's next rotation. While `live`, **no** routine Tasks list, Task detail, Inbox or
  counts read is scheduled: a commit produces a frame, and the frame produces at most one batch of reads per **500 ms** (with
  one trailing batch). The one read the calendar can earn is a time a visible row names and the ledger will not write again
  when it passes: a waiting note's `waiting.retryAt`, and a scheduled row's `notBefore`, whose arrival is when the row
  stops being scheduled and the note it then sits behind appears. The Tasks panel arms one timer for the earliest such
  instant and reads once then. It is not a poll - no timer exists while no visible row names a time, and a time that moved
  is a commit that arrives as a frame. The shell exposes the coordinator's state as `data-freshness` on the workspace
  root, which is what the browser fixture asserts against.
- **The revision vector decides, not the calendar.** The tab remembers the epoch and the vector its data *applied*, and it
  records that vector only when the readers report their read was **applied** - a failed read is not coverage. Coverage is
  kept **per topic, per epoch, and monotone**: a read raised no topic's covered revision in an epoch this tab has left, a
  late read can never erase what a newer one earned, and an applied *batch* covers the vector it was dispatched against just
  as a baseline does. So a rotation (a planned close) costs **no read at all** - the reset reads nothing, the close reads
  nothing, and the handshake that follows reports the same vector in the same epoch - and neither does the rotation after a
  batch that has been applied. A vector that moved while the stream was closed is read once, by that handshake; a reset that
  is *not* a planned close - a restart, an overflow, a retired slow reader, a frame this build does not speak - discards the
  cursor and the next handshake reads once.
- **What moved is the difference, not the flags.** A `dirty` frame names topics, but the sender's flags are a *hint* from the
  process that coalesced the commit: a publisher that bumped `tasks` and announced `inbox` (a shape a local probe produced)
  would, if the reader trusted the flags, fold the new `tasks` revision into its cursor unread and never ask again for the
  life of the page. So the reader diffs the frame's vector against the one it holds and delivers **the union** of that
  difference and the flags: a sender that under-names a topic costs one extra read and can never cost a missed change. A
  vector that is not an extension of the one the tab holds - any number went **backwards**, which is a relay that lost its
  note table, a scope renumbered, or a copy of the database from before - is a **discontinuity**: the difference means
  nothing, so every topic is read and the cursor is discarded for the handshake that follows. Both cases are asserted in
  `test/web-workspace-events.test.mjs`.
- **A read that did not land is owed, per topic and per revision.** The cursor moves when the frame arrives, but a *read* is
  what covers it, and the readers answer whether their read was applied. A batch whose readers say no (a 5xx, an aborted
  request, a tab that could not reach the pod) is re-dispatched on a bounded ladder - 1 s, 2 s, 4 s, doubling to the
  degraded Inbox cadence of 10 s - because no later frame will mention a change the cursor has already passed. The debt is
  the **revision** the read was dispatched against, so an applied read settles exactly what it covers: a baseline that lands
  after a newer commit arrived settles the older part and leaves the newer one owed, and a batch that landed is never
  retried. Hiding the tab drops what is owed, because the foreground catch-up is the read that takes it. Nothing here
  retries a POST: what is owed is a GET. Asserted with a fake clock, including the late-baseline and covered-batch cases.
- `dirty` topics go to the readers that render them: the sidebar counts, the Tasks list and its selected detail, and the
  Inbox panel. The selected detail has exactly **one** reader: the list read re-reads it when it answers, so a commit, a
  receipt and a cancellation are each one list GET and one detail GET, never two of either - the Tasks detail's own
  `onSettled` and the cancel path both go through the list read for the same reason. A detail payload this build cannot
  **parse** is a failed read, not an applied one: it is what `applyDetail` returns `false` for, so the coordinator does not
  record a detail it never rendered as covered. A **retained panel that is not the shown tab is marked, not read**: it
  issues nothing on a commit and reads once when the owner comes back. A panel that was never marked and loses the stream
  under it is marked at that moment, because the fallback only polls the panel on screen. Hiding a pane cancels what that
  pane had in flight, and a hidden pane issues no read at all - neither its list, nor its detail, nor an expanded Inbox
  card's **body**, nor the counts, and not the batch that was already coalesced when the tab was hidden.
- **A pane is not a page, and the page is asked too.** The owner's tab selection survives a switch away from the window, so
  every routine read asks the document as well: the Tasks list and its detail, the retained Inbox panel, the sidebar's
  counts, an expanded Inbox card's body, and the expanded **Details** transcript - which kept its own 4 s read gated on the
  pane alone, and is the third place a review found reading behind a hidden document. Hiding either one aborts what is in
  flight and disarms the timer; showing the document again is the coordinator's foreground catch-up (plus the transcript's
  own read, because it is the one reader that is not part of the vector). The Inbox panel's **mount** read and the Tasks
  pane's **mount and filter** read are gated the same way: a panel that mounts behind another tab or behind a hidden
  document dispatches nothing, and its entry read is the one that takes it.
- **A session that is over reads nothing.** The Tasks pane's mount and filter read asks the sign-in latch and the stream's
  `403` latch before it dispatches, so a latched refusal never becomes a Tasks GET behind the empty view the shell renders:
  the effect that re-runs when `ended` flips is the one that used to issue it.
- **The counts are a reader like any other, and a receipt is a record.** `refresh()` on the sidebar's count reader answers
  whether it published an answer, and the coordinator records a vector as covered only when it did - a badge that never
  updated is a count the vector does not cover. A caller that arrives while a read is on the wire waits for it and shares
  the **one** read taken after it, so the answer it records is newer than its own request and two tabs of the same owner
  still cost one request. The Inbox panel asks for a counts read only when its **open-item signature** changed (open
  questions, open reports, and whether the pod reports each list at all): a `notes`-only invalidation re-reads the Inbox and
  costs no counts GET, where it used to cost one on every read.
- The rail is always on screen, so its counts still follow the commit - and it reads nothing while the document is hidden.
- **An omission is not a closure.** `/api/inbox` clips its item list, so an authoritative answer can legitimately leave out an
  open item. A re-read therefore retires a draft, a disclosure choice or a review note only for a card the answer itself
  reports closed (or for the item a receipt just resolved) - never for one it simply did not mention. The draft is keyed by
  the item it belongs to, so one that survives an omission can never be shown against another item.
- `reset`, a reconnect, a foreground or an `online` event is **one** catch-up read of what the tab shows, then a reattach.
  A stream that ends without ever having been live (a relay in front of a stopped worker answers `200` and a `reset`) reads
  **nothing** on any of its attempts and climbs the retry ladder: twenty simulated seconds of a stopped worker is exactly
  **five** attempts (t = 0, 1, 3, 7 and 15 s, doubling from 1 s with no jitter), each one a `200` carrying one `reset`, and
  **zero** baseline reads. That number is asserted against the browser's own parser in
  `test/workspace-freshness-relay.test.mjs`, which is what makes it a measurement rather than an inference.
- Without a stream - missing, refused, disconnected - the tab degrades to the bounded fallback: **5 s** Tasks, **10 s**
  Inbox and counts while it is visible, **nothing** while it is hidden, with an attempt ladder that starts at 1 s and backs
  off (with jitter) to 60 s. A tab that has never been live does not re-read on each failed attempt; the fallback cadence is
  what keeps it current. A verified healthy stream stops the fallback again.
- The selected **running** Task's live tool output is still the 1 s `?live=1` read. It is not part of this slice: the Pi
  activity bridge that would replace it needs its own measured adapter.

A response's **lock** spans its verification. `TaskItemForm` keeps its own guard and the caller's shared per-item
`pending` flag set until an authoritative read has **landed**, not until the POST returns and not merely until a GET was
dispatched: the caller's verification answers whether its read was applied, and a read that failed, that the pane refused
because it is not on screen, or that a newer read overtook says nothing about whether the item is still open. On that
answer the form keeps the lock and retries the read on a bounded backoff (0.5 s, 1 s, 2 s, then 4 s, about twenty seconds)
while the form is mounted; every retry is the caller's own read, which issues nothing behind a hidden pane or an ended
session. A locked form whose reads never landed stays locked and says so, because a second submit racing the GET that
decides the item is the failure this lock exists to prevent. That one read is the verification and the confirmation (there
is no second one), and it is the same read the form's four-state story is told from.

Receipts keep three records apart. A POST receipt says the answer, review or decline was **recorded** (and, for a Task,
that its transaction queued the continuation). **Queued** is that receipt's effect or the latest authoritative state, never
a claim that execution started. Only the ledger's own `deliveredAt` says the answer reached the running child; before it,
the Task detail says **"Resuming — delivery not confirmed."** An unknown mutation outcome is verified with a GET and never
replayed, and a Chat-origin answer never says a Task was queued.

## Measured, and what the numbers are

`test/workspace-freshness-browser.test.mjs` drives the built Next export against a real relay and a real worker in headless
Chrome, with one owner, one agent and a ledger the test seeds. It is opt-in
(`MANOLO_NEXT_WORKSPACE_DIR=web/out`) and synthetic throughout: no owner data, no deployment, no credential that is not
generated in the test. It prints the whole sample set as a diagnostic, so these numbers can be checked rather than believed.

What each number **covers**, because the difference matters:

- *committed external change → rendered DOM* is measured from the moment the mutating `POST` **completed** to the moment the
  rendered element the owner would see actually held the new state. The commit happens inside that POST, so this is an upper
  bound of commit-to-render, and it includes the relay's coalescing window, the browser's batch window, the JSON read and the
  render. It is **wall clock** on a loopback fixture: repeatable in shape, not a deterministic quantity.
- *receipt → confirmation* is measured twice, separately: the page's own `POST` round trip (click → response end, from the
  browser's `PerformanceResourceTiming`), and then response end → the rendered words "recorded". The second is the leg the
  ≤250 ms target is about. Also wall clock.
- *idle*, *degraded* and *read counts* are counts of requests the browser actually made, classified by route. Those are
  deterministic properties of the code, not timings.
- The rotation cost, the retry ladder, the four-frames-a-second cap, the watchdogs and every store-level rule are asserted
  **deterministically** (fake clocks, injected streams, direct stores) in `test/web-workspace-events.test.mjs`,
  `test/workspace-freshness-relay.test.mjs`, `test/workspace-freshness-stream.test.mjs` and
  `test/workspace-freshness-revisions.test.mjs` - no browser, no sleep, no wall clock.

The last measured run on this branch's head (loopback worker and relay on one machine, every GET well inside 250 ms,
headless Chrome against the built export). Two files produce it: the measurement test for what each number covers and the
evidence test for what exactly happened. Everything below was re-run at this head after the round-5 fixes (the wire budget,
`live` as applied coverage, the baseline retry, the one detail reader, the notes-only counts gate, the body gate, the
verification lock and the drain refusal): every read count in the table is a count of requests the browser really made at
this head, and every timing is that run's own sample set.

| Target (from the design) | Measured | What the number covers |
| --- | --- | --- |
| Receipt → rendered confirmation **≤ 250 ms** | **31 ms** from the answer `POST` completing to the words "Answer recorded"; the round trip itself was **16 ms**; the rail badge and the card both followed in **60 ms** and **47 ms** measured from the click (so they include the round trip) | wall clock, response end → rendered words |
| Committed external change → rendered UI **≤ 1 s p95, ≤ 2 s max** | **25 samples**: p50 **772 ms**, **p95 778 ms**, max **778 ms** - Tasks list (10: p50 774, max 778), Inbox card for an answer (7: p50 770, max 773) and for a cancel (7: p50 773, max 778), selected detail (1: 28 ms) | wall clock, POST completion → rendered DOM, **one tab** (see the four-tab row) |
| Badge (rail counts) **≤ 1 s p95** | **17 samples**: p50 766 ms, p95 **773 ms**, max 773 ms | wall clock, POST completion → rendered badge |
| Idle steady state: **zero** routine list/count/Inbox GETs | **60 s** with `data-freshness=live` asserted at both ends: 0 list, 0 detail, 0 counts, 0 Inbox, 0 stream GETs, 0 of any other class | counted requests |
| **Four tabs on one scope**: at most **4 dirty frames/s on the wire**, shared | **12 dirty frames across four real SSE streams in a 3 s commit window = 4.0/s on the wire**, 3 per tab (150 commits were published); budget for the whole observation, 40 | real relay, real loopback upstream, four real streaming GETs, wall clock; measured in `test/workspace-freshness-relay.test.mjs`, not in a browser |
| A **hidden but running** page issues **nothing of any class** | **15.1 s** window: 0 list, 0 detail, 0 counts, 0 Inbox, 0 stream, 0 `other` - and an interval counter proving the page was still running (15 ticks) | counted requests, plus a page-side timer |
| An **expanded Details pane** on a hidden but running page issues **nothing** | visible: **6** transcript reads; hidden for **13.0 s**: 0 of every class, 13 ticks; shown again: **1** transcript read | counted requests, plus a page-side timer |
| An **expanded Inbox card's body** on a hidden but running page issues **nothing** | the card is left open, the body has been read once while on screen, and **8 s hidden is 0 requests of every class** | counted requests |
| Showing it again re-arms | the stream reattached (**1** stream GET), **1** Tasks list read and 3 counts reads of the catch-up; `live` again **33 ms** after the visible transition and the change it could not hear about rendered **31 ms** after it | counted requests; wall clock |
| A **`notes`-only commit** costs no counts GET | a peer agent's real note through the relay's own `/v1/inbox`: **1** Inbox read, **0** counts, 0 of every other class, and the note rendered | counted requests |
| One **authoritative read per receipt** | the Tasks detail's own form, on a tab whose stream is blocked so no batch can be mistaken for the receipt: **1** list GET and **1** detail GET, **1** POST - it was 2 detail GETs before this round | counted requests |
| Selected running detail **≤ 1 s** (this slice keeps the poll) | 11 reads in 12.0 s: a mean interval of **1 091 ms**, inside the design's 60/min cap | counted requests over a window |
| Entry/re-entry of a retained panel **≤ 1 s** | a commit while the panel was hidden issued **0** reads; switching back re-read once in **3 ms** | counted requests; wall clock for the entry |
| Degraded **≤ 6 s** Tasks, **≤ 12 s** Inbox/badges | 2 Tasks reads, 1 counts read and 1 Inbox read per 11 s while those panels are shown; 0 list and 0 Inbox reads while neither is, with the rail's counts at 1 per 11 s - and the same cadence on an **empty** workspace (2 / 1 / 1 per 11 s; panes hidden: 0 list, 0 Inbox, 1 counts) | counted requests |
| Fallback stops after recovery | 0 list, 0 counts, 0 Inbox reads in the 15 s after the stream came back (one reattach attempt) | counted requests |
| Drain | the tab kept its last data and its DOM without a reload, degraded, and reattached; a **supervised worker** drain ends an open feed with `reset('drain')` and refuses new ones with `503` until it resumes | counted requests; a real worker over its own IPC channel |
| One POST per receipt, both item kinds, both surfaces | **1** answer POST from the Inbox, **1** decline POST from the Inbox, **1** answer POST from the Tasks detail's own form - each button clicked **twice in the same tick** | counted requests; the ledger's item status is asserted beside it |

Two costs are deliberately *not* in the table: a worker restart or an overflow reads one fresh baseline (rare, and
correct: the evidence file restarts the worker on the same port and asserts one catch-up read, a new epoch and every piece
of owner state preserved), and the selected running Task's 1 s detail read is the poll this slice keeps on purpose. A
rotation costs nothing when the vector did not move and one batch when it did - both proven deterministically, and neither
is inside the 60 s idle window (the fixture's rotation is 180 s).

### Evidence beyond timings

`test/workspace-freshness-evidence.test.mjs` drives the same fixture and answers "what exactly happened", at the browser
level, because a timing can be right for the wrong reason:

| Claim | How it is proven |
| --- | --- |
| A **hidden but running** page reads nothing, and re-arms on show | The headless shell cannot switch tabs, and `frozen` alone would prove nothing (a frozen page cannot run a timer). The test freezes and then activates the page - Chrome then reports `document.visibilityState === 'hidden'` while the page runs, which a live interval counter proves - counts **every** request class over 15 s, then shows the page with the browser's own visible transition and asserts one catch-up read, a reattached stream and the missed change rendered |
| A read in flight when a receipt lands cannot reopen the card | The Inbox read is paused at the **response** stage and its body is read out of the browser first: the test asserts that body still lists the item (the list is open items only, so that body would render the card), and that the authority's own list no longer holds it after the answer. Then the page answers while it is held - with **every** newer Inbox read held too, so no later answer can mask the stale one - and the snapshot is released. The panel is watched **continuously** for 4 s (a `MutationObserver` plus a 25 ms sample) and the card is on screen for **0** of those samples (it was 163 when the guard was removed - see below). One POST left the page though the button was clicked twice |
| The two hidden-read tests fail without their gates | Both were checked against the pre-fix code at this head, locally: with the Details pane gated on its pane alone, the hidden-window count is **2** transcript reads and the test fails; with the receipt's ordering guard and its following read removed, the reopen test fails with the card on screen in **163** samples of the window. Restored, both pass with **0** |
| Chat questions and Task reports, both directions | A Chat question answered ("Answer recorded. Chat continues in that conversation.") and declined ("Decline recorded."), a Task report answered ("Answer recorded. The Task is queued to resume.") and declined ("Decline recorded. The Task is queued to continue.") - each one POST, each confirmed against the authority's own record (a Chat answer owes a continuation; a decline owes none) |
| The receipt's words are not the ledger's stage | The same run reads the Task's detail after the receipt: **"Queued to resume once a worker claims it."**, and the ledger has stamped no `deliveredAt`. The two later rungs (claimed without delivery, and the `deliveredAt` stamp) need a live child this fixture does not have; they are asserted deterministically against `deliveryCue` in `test/web-workspace-records.test.mjs` |
| A **lost receipt** mutates once and is never replayed | The POST reaches the worker and is applied, then its **response** is failed. The page says the outcome is unknown and names the check, then takes a GET; exactly **one** POST left the page, the ledger holds one answer with the typed text, and the verifying read closed the card. A Chat question's unknown outcome holds its controls shut the same way |
| Drafts, focus, filter, selection and scroll survive | A dirty refresh keeps the draft's text and the focus in it; a filter and the list's scroll position survive a commit; a selected detail stays selected; and after a **worker restart** (new epoch, observed as an outage first) the selection, the filter and the draft are all still there after one catch-up read |
| The hub's caps are refusals | Nine real workers, nine owners, thirty-two real SSE streams: the relay serves exactly 32, refuses the 33rd with `429` and a `retry-after`, refuses a fifth tab of one owner, and accepts a new tab in a freed slot |
| A revoked cookie ends exactly its own stream | A real form sign-in, then `POST /logout` with the session cookie: that stream is ended with `reset('revoked')` and nothing after it; the other agent's stream is not told anything, before or after |
| Another agent's commits never arrive | Two workers, two owners: a commit in the primary agent's ledger reaches the primary stream as `tasks` and the secondary stream stays silent for the whole window |
| A **`notes`-only** commit costs one Inbox read and no counts read | A peer agent's note is written through the relay's own `/v1/inbox` on its internal listener, with its own agent credential, so the only revision that moves is `notes`. The note renders, the window contains exactly **1** Inbox GET and **0** counts GETs, and the same window with the card open records **0** requests of any class while the page is hidden |
| One **detail GET per receipt**, from the Tasks detail's own form | The stream is blocked so no batch can be mistaken for the receipt, and the window opens just after a fallback tick so the next one is a full interval away: **1** POST, **1** list GET, **1** detail GET - two detail GETs before this round, which is the duplicate the review measured |

### What this run does *not* cover

- **One machine, loopback, synthetic.** The fixture's relay and worker are in-process neighbours; a phone on a slow network
  adds the round trip to every number above. The design's numbers are the targets; these are what one honest run of the
  fixture measured.
- **No gateway.** Nothing here went through Envoy, an OIDC policy or any intermediary that could buffer or time out the
  stream. The watchdogs are what a buffering proxy now produces (a degraded tab, not a silent one); they are not a
  substitute for the staging checks below.
- **No owner data, no deployment, no live browser session.** The Chrome is headless, the ledger is seeded by the test, and
  every credential in it is generated by the test.
- **A freeze, then an activate, is how this browser reports a hidden page.** A real tab switch is the same state to the page
  (`document.visibilityState` plus `visibilitychange`), but a suspended tab - Chrome's own battery saver freezing a
  background tab - stops timers altogether, and that case is not measured here.
- **Every hidden-read gate is measured in a browser now.** The whole page is hidden in one test and every request class is
  counted, which covers the Tasks list, its mount and filter read, the retained Inbox panel and the sidebar counts
  together; the expanded Details pane has its own test because it is the one reader with a timer of its own; and an expanded
  Inbox card's **body** has one too, because it was gated on the disclosure alone. The Inbox panel's **mount** read is
  covered by the same all-classes count (the panel is mounted again behind a hidden document in the fixture's reload paths)
  rather than by a test of its own.
- **The four-tab number is measured over sockets, not over a browser.** A browser's frames are not observable through the
  DevTools protocol, so the wire budget is counted on four real SSE responses from a real relay; the browser-facing numbers
  above are the single-tab ones. What that leaves unmeasured is the *cross-tab* latency: on a four-tab scope each tab is told
  about a commit up to a second later (the widened window), so the ≤ 1 s p95 in the table is a one-tab claim and a
  four-tab scope would not meet it. That is the documented trade-off, not a number this run hides.
- **The latched `403` is asserted at the API level, not as a browser claim.** `test/workspace-freshness-route.test.mjs`
  proves the relay's refusal; the Tasks pane's mount and filter read now asks the latch before dispatching, and the
  "no hidden reads" counts cover the same effect, but nothing in this run latches a real 403 and then counts Tasks GETs.
- **The verification lock's dead end is stated, not measured.** If the caller's authoritative reads never land - the pod is
  unreachable for the whole retry ladder - the form stays locked and says so; the way out is a reload, and no test drives a
  page through twenty seconds of failing reads to watch it stay shut.
- **The browser tests in this Task ran on one pod without a system Chrome.** This checkout's head was measured with
  `chrome-headless-shell` plus Debian's runtime libraries unpacked into a private directory (no system install, no root):
  the same binary CI installs through `mise`, on the same fixture. CI remains the authority for the matrix.
- **The claimed and delivered rungs of the delivery ladder are unit-level.** A fixture has no Pi child to claim a queued
  Task or to be delivered an answer to, and a resume row written into a running pod's ledger is reconciled away by the pod's
  own recovery, so the browser cannot render those two stages honestly.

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

Roll out the worker-owned stream and Next-only UI together. The relay, worker and workspace should all be on the new
baseline before a worker adds its first new topic. Reload old tabs to pick up the Next workspace.

After that, adding a worker topic inside the wire bounds does not require relay code or a new relay image. Change the worker
registry and its publisher, then add a workspace reader that handles both subscription and an authoritative initial read.
A workspace using a new topic must allow for an older feed that never reports it. This is topic compatibility, not a bypass
of the worker protocol gate or the [signed UI backend check](workspace-updates.md#compare-the-backend). Deploy backend
changes normally. The production relay still serves the bundled UI by default, so make a matching UI available through the
normal rollout or the authorized signed UI procedure; the wire change alone does not change how UI files are shipped.

The relay is still in the request path for the stream and the reads. A relay outage is not covered by this compatibility
change; fallback polling requires a reachable relay.

### Gateway checks

The relay sits behind an Envoy HTTPRoute with an OIDC SecurityPolicy. Git and CI do not prove what that gateway does to a
long-lived response, so a deployment should first verify, against a loopback or an authorized staging gateway:

- **flush** - response headers and the first `ready` frame reach the client promptly, and a `dirty` frame arrives without
  buffering (a gateway that buffers shows up as the browser's 8 s handshake watchdog firing: a degraded tab, not a silent
  one);
- **idle** - a heartbeat every 10 s keeps the connection alive for longer than any configured idle timeout;
- **disconnect** - closing the browser aborts the relay's upstream request (the worker sees its subscription end);
- **auth at reconnect** - the rotation's reconnect is re-authenticated, and a revoked cookie ends the stream instead of
  continuing to deliver frames;
- **drain** - a relay restart or worker update closes streams with `reset`/`503` rather than holding the listener open;
- **fallback** - a stream the gateway refuses (a challenge page, a 502, a buffered 200) leaves the workspace on its bounded
  polling cadence with its data intact, rather than on an empty view.

These are deployment checks; loopback tests establish protocol and browser behavior but do not replace them.
