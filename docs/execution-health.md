# Execution health

This page owns two read-only diagnostic slices of [#96](https://github.com/lanquarden/manolo/issues/96) — a **repetition**
diagnostic over the Pi operations and outcomes a worker already retained, and a **timing** diagnostic over the durations Pi
itself measured — together with the **bounded failure recovery and durable hold** slice (#96 Slice B) and its
[#104](https://github.com/lanquarden/manolo/issues/104) health projection. Neither diagnostic writes a scheduler decision on its
own; bounded failure recovery acts strictly on terminal/error settlements of a Task submission (`provider_refusal`,
`unexpected_stop`, `context_overflow`), releases execution capacity (`#99`) on durable hold, and exposes active hold
state, failure class and permitted owner actions (`release_hold`, `cancel`) on the single authorized #104 read.

- [Repetition](#what-it-reads-and-what-that-evidence-is) reports one candidate when one execution repeats the same
  normalized operation and outcome consecutively.
- [Timing](#timing) separates uninterrupted inference from legitimate overlapping tools, reports a pending tool and the
  whole turn against explicit bounds, and reports `unknown` when Pi retained no trustworthy measurement. A lease is never an
  input.

## What ships

| Piece | Where |
| --- | --- |
| Repetition detector, normalization and candidate identity | [`src/execution-health.mjs`](../src/execution-health.mjs) |
| Timing projection, clocks and findings | [`src/execution-health.mjs`](../src/execution-health.mjs) |
| Read-only local diagnostic and replay command | [`scripts/execution-health.mjs`](../scripts/execution-health.mjs) |
| The bounded projection the Task detail renders | [`src/execution-health-view.mjs`](../src/execution-health-view.mjs) |
| The Task detail's own health panel | [`web/features/tasks/execution-health.tsx`](../web/features/tasks/execution-health.tsx) |
| Bounded failure recovery, durable holds without slots, and release-hold routes | [`src/task-tools.mjs`](../src/task-tools.mjs), [`src/task-store.mjs`](../src/task-store.mjs), [`src/worker.mjs`](../src/worker.mjs), [`src/relay.mjs`](../src/relay.mjs) |
| Repetition behaviour tests over real retained Pi entries | [`test/execution-health.test.mjs`](../test/execution-health.test.mjs) |
| Timing behaviour tests over synthetic shapes and a real retained store | [`test/execution-timing.test.mjs`](../test/execution-timing.test.mjs) |
| Projection, page and raw-content tests over real retained entries | [`test/execution-health-view.test.mjs`](../test/execution-health-view.test.mjs) |
| Bounded recovery, durable holds, slot release and #104 route tests | [`test/task-hold-recovery.test.mjs`](../test/task-hold-recovery.test.mjs) |

The thresholds are named in the [limit inventory](../scripts/limit-inventory.mjs) as explicit, classified bounds. There is
no separate route, migration or state file: the Task detail already holds the owner-authorized execution read, and the
health projection is computed over the same retained page.

## What it reads, and what that evidence is

A worker's Pi Durable store (`harness.sqlite`) retains every committed entry. The reader opens that file **read-only** and
reads the default `entries` table, in durable entry ID order, which is the order Pi committed the outcomes. It uses two
kinds of retained record:

- an assistant entry whose content holds a `toolCall` block: the tool name, its arguments and the call ID;
- a tool-result entry whose model message carries `toolCallId`, `isError` and the result content, plus any structured
  diagnostics the harness persisted.

The unit is one **Pi conversation**, reported as `conversation:<id>`. A web Conversation is one execution; a Task child is
its own conversation and therefore its own execution. Grouping is by conversation, never by store or by a global count.

When `--conversation` is given, both the `entries` and `conversations` tables are filtered in SQL before any record is
validated, so an unrelated corrupt record cannot fail a targeted read. The two selects run inside one read transaction, so
a writer that commits between them cannot produce a mixed snapshot: the report describes one retained point in time.

There is no second writable ledger: the detector is a pure function of the entries, its candidate IDs are derived from Pi's
own entry IDs, and the command writes no row, receipt or cache. SQLite may create its own read-only `-shm` and `-wal` side
files when the store is in WAL mode; the store's rows and bytes are not modified.

## Normalization

An operation is the tool name plus a SHA-256 of its arguments serialized with object keys sorted at every depth. An outcome
is a SHA-256 of the result's error flag, its content blocks and its structured diagnostics. Timing (`durationMs`), the
timestamp and the per-call tool-call ID are excluded because they differ between otherwise identical operations.

Identical therefore means **byte-identical retained content**, not semantic equivalence. Two `read` calls that return the
same file are a repetition; the same shell command whose output changes every run is not, even though the command is
identical. That is deliberately conservative: the diagnostic would rather miss a loop than call progress a loop. A result
whose text changes breaks the streak.

Malformed content is never normalized into an empty outcome. An assistant message whose content is not a block array, a
result whose content is not a block array, a block that is not an object, a tool call the harness could not parse
(`argumentsError`) and malformed structured diagnostics all count as unreadable evidence: they contribute no operation, and
the execution and every candidate from it are labelled `incomplete`. This is what stops three materially different errors
from collapsing into one "empty" solved outcome and producing a false streak.

The call and its result must also agree on the tool. A result that names a different `toolName` than the call it answers is
a contradiction, not an outcome: it is unreadable, it is not paired with that call and it contributes no operation, so a
`write` result cannot stand in for a `read` one inside a streak. A result that carries no `toolName` (a legacy record, or a
fixture that predates the field) claims nothing and is still paired on its `toolCallId` alone.

Only the tool name and the fingerprints reach the report. Arguments, result text, diagnostics, file paths, Inbox bodies and
workspace content are never printed, stored or written by the diagnostic. The report also does not echo the store path, and
a malformed record is reported by row number only: SQLite's and the JSON parser's own messages are not copied, because they
can quote the record or name a file.

## Streaks and candidates

Operations are consumed in entry order. A streak is a run of consecutive completed operations with the same normalized
operation and outcome; any other completed operation resets it. A non-operation entry, such as a model answer or a
compaction record, changes neither the call nor the result, so it does not reset the streak. A call with no result is
pending (a parked or running execution) and is not an outcome.

One candidate is emitted at the threshold:

- **failed:** `REPEAT_FAILURE_THRESHOLD = 3` identical failed operation+outcome pairs;
- **successful:** `REPEAT_SUCCESS_THRESHOLD = 10` identical successful pairs.

Twenty identical attempts still produce one candidate for that streak. The candidate is emitted exactly when the streak
reaches the threshold; continuing the same streak does not emit another one. A later streak of the same pair is a separate
crossing and produces a second candidate.

A candidate's ID is SHA-256 over the execution ID, the normalized pair and the **result entry where the streak crossed the
threshold**. Replaying the same retained evidence, or restarting the worker and reading the same evidence again, produces
the same ID. Dedupe is therefore a comparison on that ID; the diagnostic keeps no seen-set, because that would be the second
ledger this slice exists to avoid. A different crossing entry yields a different ID.

Each candidate also names `evidence.firstObservedEntryId` and `evidence.crossingEntryId`: the first result entry of the
observed streak and the result entry that reached the threshold. They describe the retained observation, not a claim that
the first one was the execution's first occurrence.

If the evidence cannot support a complete sequence, the execution and every candidate from it are labelled `incomplete`:

- a tool call with no retained result while a later round exists (a later assistant response, user message or context
  reset);
- a tool result with no retained call;
- an unreadable record, tool block or duplicate entry ID;
- a Pi fork (whose parent's entries this reader does not follow) or an execution with no conversation record in the store.

An observed streak is still reported, because the completed operations are real; the report does not claim it is final,
complete or the first occurrence. A pending call at the very end is not an incomplete history; it simply has no outcome yet.
Neither is a call whose only newer entries are results for sibling calls in the same round: parallel tool use commits those
results after the assistant entry that issued every call, and that is not later progress. Only a later round proves the
unresolved call missing. An empty report is never evidence of health.

`executionHealthReport` refuses duplicate execution IDs. Two records for one execution would duplicate every candidate
identity while looking like two independent observations.

## Timing

The timing projection reads the same entries in the same read-only snapshot and answers a different question: where did the
elapsed time go? It keeps three clocks apart, because collapsing them is what makes a legitimate long tool look like a stuck
execution.

### The signals Pi retained

Only two measurements are used, and both are Pi's own:

- an assistant message's `timestamp` is when the request started, and its `durationMs` is the response time measured with a
  monotonic clock;
- a tool result's `timestamp` is when the result was created, and its `durationMs` is the tool's runtime, also measured with
  a monotonic clock.

A turn starts at a `pi.user` entry's message timestamp. A compaction summary also carries a user message, but it continues
the turn it belongs to, so it is not a new turn boundary. Nothing is derived from entry IDs, the time of the read, the gap
between one commit and the next, or a lease. An absent, malformed, fractional or out-of-range measurement is `unknown`; it is
never rounded, clamped or replaced with an invented timestamp.

### Inference, tools and the turn

**Inference** is one uninterrupted assistant request. The report carries the request count, how many have a measured
duration, the total, the longest request and its entry ID. A request at or above `SLOW_INFERENCE_MS` (10 minutes) produces
one `slow-inference` finding. Parallel tools do not pause, extend or reset this clock: they run after the response ended and
are not part of that request. A long wall time made of many short requests is not a slow request.

**Tools** are completed call/result pairs. The report carries the completed count, how many have a measured runtime, the sum
of runtimes, the union of their measured intervals (`wall`), their overlap, and the longest call. An interval is
`[timestamp - durationMs, timestamp]`, so two tools that genuinely ran in parallel show `overlapMs` and a wall time shorter
than the sum. That is a **legitimate overlap**, not a stall and not inference. A completed call with no measured runtime is
counted in `unknown` and excluded from the sum and the union; a long completed call is just a long call, and raises no
finding of its own.

**A pending tool** is a call with no retained result. Its only trustworthy start is the assistant response's measured end
(the call cannot have been issued earlier), so that instant is reported as `startedAt`. The wait is measured only against an
explicit `--as-of` observation time:

- with no observation time, `waitingMs` is `null` and the status is `unknown`;
- if the response retained no measured duration, or the observation time precedes the call start, the status is `unknown`
  with the reason recorded;
- otherwise the wait is the observation time minus the response end, and a wait at or above `HUNG_TOOL_MS` (one hour) is a
  `hung-tool` finding.

One hour is deliberately larger than the worker's own 1800 s bash ceiling, so a legitimate long command cannot cross it; a
call still outstanding after an hour is worth a person's attention. The wait includes any scheduling delay between the
response and the tool's first instruction, so it is an upper bound on runtime and a lower bound on how long the execution has
been waiting. It is a diagnostic, never a cancellation.

A sibling's result does not end the round. When one assistant response issues several calls, Pi commits results after that
assistant entry; a result for the fast call therefore cannot make the slow call missing. The unresolved call stays pending,
and with an explicit observation time it can become the hung-tool finding that would otherwise disappear. Only a later round
- an assistant response, a user message or a context reset - proves the round ended and the missing result is a gap in the
history instead.

**Impossible intervals are not evidence.** Two committed timestamps can contradict each other: a result cannot be created
before the response that issued its call ended, and a measured runtime cannot begin before that call was issued. Such a pair
keeps its outcome and is still counted as completed, but its timing is reported as a contradiction and excluded from the
wall, overlap and longest readings. A would-be overlap between a contradicted interval and a valid one is therefore not
claimed. With no issue time to check against, only an interval before the epoch is treated as impossible. This is
conservative on purpose: a timing diagnostic would rather report no overlap than invent one from clocks that disagree.

**The turn** runs from its `pi.user` message to its last committed evidence (an assistant response end or a result). A closed
turn does not grow with idle time: a short turn from hours ago stays short. A turn is open when a call is pending or the
latest assistant response still has `stopReason: "toolUse"`. An open turn is measured to the explicit `--as-of` instant; with
no such instant its elapsed time is reported only to its last committed evidence, and the backstop is `unknown` unless that
observed time already crosses it. `WHOLE_TURN_BACKSTOP_MS` (two hours) is the loose outer bound: four legitimate 30-minute
commands cross the turn backstop while none of them crosses the tool bound or the inference bound.

### A lease is not a clock

The projection accepts retained entries and an optional observation time, and nothing else that can move. It has no lease
parameter, and `leaseInput: false` is in every report. A renewal committed between two entries is an unknown kind and
contributes no measurement; an execution record that carries a lease field is read through the same field-less projection.
A renewal therefore cannot reset the turn clock, extend the inference clock or advance a pending wait, and an expired lease
cannot create work, because this process performs no work at all. Replaying the same evidence yields the same report.

### Findings and what they are not

A timing report carries `findings` of three kinds: `slow-inference`, `hung-tool` and `whole-turn-backstop`. Each carries the
threshold, the measured evidence and whether the execution's history was complete. Findings have no durable candidate ID and
no delivered state: they are recomputed from the retained evidence on every read, and no row, receipt or wake records them.
That is the same boundary as the repetition slice: an observation is not consent, a decision or an instruction to stop.

A timing finding is reported `incomplete` whenever the same history is incomplete for a repetition: a missing result after
a later round, an orphan result, an unreadable record or a forked conversation. A pending call at the very end is not
incomplete; it is the case the hung-tool observation exists for. Neither is a call left pending while only sibling results
have been committed.

## Run it

```sh
node scripts/execution-health.mjs --db /data/harness.sqlite
node scripts/execution-health.mjs --db /data/harness.sqlite --json
node scripts/execution-health.mjs --db /data/harness.sqlite --conversation 3
node scripts/execution-health.mjs --db /data/harness.sqlite --timing --as-of 2026-01-02T03:04:05Z
node scripts/execution-health.mjs --db /data/harness.sqlite --timing --json
```

The default output is the repetition summary; `--json` is the full report; `--conversation` restricts to one Pi conversation
ID and may be repeated. `--timing` selects the timing report instead, and `--as-of` supplies its observation time as a UTC
ISO 8601 instant. `--as-of` is rejected without `--timing`, and there is no implicit "now": a pending call or an open turn
without an explicit instant is reported as unknown. A conversation filter with no retained entries is a source error, not an
empty clean report. Both modes exit `0` when the evidence was read, whether or not they found a candidate or a finding, and
`1` only for a source or usage error; neither can fail a pipeline or deliver a notice. The repetition text shortens the
candidate ID to 12 characters for reading; `--json` carries the full 64-character ID a caller uses for dedupe. Timing text
prints every execution's inference, tool and turn lines; timing findings have no ID to shorten.

The source must be a Pi Durable store using the default table names. A prefixed store is refused with a source error instead
of being read with a guessed table name. For a stable point-in-time snapshot, stop the worker or run the diagnostic against
a copy of the file. The reader waits at most `READ_BUSY_TIMEOUT_MS` (2 s) for a writer that is briefly holding the file; a
timeout is reported as `locked`, not as a missing table. That constant belongs to the local script, not to `src`, so the
named-limit inventory does not classify it.

A source error carries a code and a fixed message, never the store path or a quoted row:

| Code | Meaning |
| --- | --- |
| `locked` | another process holds a lock past the bounded wait; retry after it settles |
| `schema` | the file is not a readable Pi Durable store (missing `entries`/`conversations` tables, corrupt or not a database) |
| `format` | a record in the selected range is not a readable Pi object; the message names the row, not its content |
| `open` | the file cannot be opened read-only |
| `read` | another read failure, reported without SQLite's own text |

A report looks like this (fingerprints shortened for reading):

```text
Execution health: repetition diagnostic (read-only; no wake, cancellation or hold)
source: Pi Durable store (read-only)
1 execution(s), 9 retained entries, 3 completed operations, 1 candidate(s), 0 execution(s) with incomplete history
  conversation:3: 9 entries, 3 operations, history complete
    candidate 4f2a49b7c1d0  probe  failed  streak 3/3  entries 16..20
      operation sha256:2f0c...  outcome sha256:9b41...
A candidate is an observed repetition. It was not sent, it cancelled nothing and it holds no slot.
```

## The Task detail's health projection

The Task detail's Execution pane already reads one owner-authorized execution through `GET /api/tasks/{id}?details=1`.
That read now also projects the retained page through [`src/execution-health-view.mjs`](../src/execution-health-view.mjs),
so #104's health drill-down needs no second transcript, route or store scan. The list route does not compute health.

The projection is deliberately narrower than the diagnostic reports:

- **Scoped.** It runs on the conversation the Task's own admission recorded, and the ledger has to agree before the page is
  read at all: the retained execution must name the Task's immutable bound session and the execution the ledger is driving,
  or the read is refused (`not_current` beside it, `unavailable` for the health half) instead of projecting a previous
  execution's retention. An entry whose `conversationId` is a different conversation is excluded from detection and from the
  transcript rows projected beside it - a fork or a wiring mistake cannot lend its tool name, its arguments, its wait or its
  hung finding to this execution - and the read is marked partial with `foreign-execution` rather than reading as a complete
  history.
- **Bounded.** The detail page is 200 retained entries; when `page.next` exists, the history is incomplete with
  `page-truncated`. Candidates, pending calls and findings are each capped (5), and the total travels beside the list.
- **Allowlisted.** No arguments, result text, diagnostics, paths, prompts or conversation ID cross the wire. A candidate
  carries its tool name, outcome status, streak, threshold and two retained entry IDs; a pending call carries its tool and
  measured wait; an incomplete history carries codes (`declared-partial`, `missing-results`, `orphan-results`,
  `unreadable`, `page-truncated`, `foreign-execution`), not prose. The tool name is the one free-form string, so it goes
  through the worker's own secret redactor before it is bounded - the same redactor the transcript row beside it uses, so a
  name the transcript hides cannot survive in the panel drawn next to it.
- **Zero controls when unheld; explicit owner actions only when held.** When no durable hold is active, the pane renders
  facts only with zero interactive controls, no wake, retry or new slot. When the ledger holds a Task (`status = 'waiting'`
  and `hold_code` set, with `slot_held = 0`), the projection includes `hold` (`code`, `reason`, `at`, `failureClass`,
  `attempts`, `epoch`) and `permittedActions` (`['release_hold', 'cancel']`) for the authorized owner, and renders **Release hold**
  (`POST /api/tasks/:id/release-hold`) and **Cancel task** (`POST /api/tasks/:id/cancel`).
  Send `{"holdEpoch":0}` for the first hold, using the exact `hold.epoch` displayed for that Task on
  every release. Missing or older generations return 409 while held. Refresh and review the new reason,
  never auto-retry against a newer generation. Older clients sending an empty body must upgrade;
  the new workspace hides Release when an older worker supplies no epoch. Drain or pause release actions
  during a mixed-version rollout: only an upgraded worker enforces this check.
- **Honest about absence.** A worker that predates the field, or a relay that drops a projection that does not validate,
  leaves `health` absent; the worker's own projection failure is `unavailable`. Neither is drawn as "no finding". A turn
  whose own `pi.user` message is not on the page - a long turn truncated at the page bound is the usual way - is
  `open: null`, drawn as an unknown state together with an unmeasured length, never as a closed turn. A retained instant
  outside what a `Date` can represent is unknown too, rather than a value the pane's own formatter throws on. A normal
  execution with no crossing says "No repetition candidate observed over this evidence. That is not proof of health."

The relay validates and re-bounds the field before forwarding it; a malformed health projection (or a malformed `hold` or
`permittedActions`) is dropped while the transcript it rode in on still answers. The relay applies the same instant bound
the projection does, so a worker that predates it cannot hand the browser a timestamp its own renderer fails on. When
unheld, the pane states only the supported evidence and says no hold is active; when held, it displays the hold reason,
failure class, attempt count and permitted recovery actions. The browser path is covered by
[`test/task-execution-health-browser.test.mjs`](../test/task-execution-health-browser.test.mjs), the relay's gate by
[`test/execution-health-relay.test.mjs`](../test/execution-health-relay.test.mjs), and bounded recovery plus
`release-hold` by [`test/task-hold-recovery.test.mjs`](../test/task-hold-recovery.test.mjs).

## Candidate and delivered

| Claim | Status |
| --- | --- |
| An observed streak of 3 identical failed pairs, or 10 identical successful pairs, in one execution | **Delivered** as one candidate in the local report |
| A stable candidate ID for a caller to dedupe a replay or restart | **Delivered** |
| Measured per-request inference, per-tool runtime and overlap, and the whole-turn window | **Delivered** as readings in the timing report |
| A `slow-inference`, `hung-tool` or `whole-turn-backstop` observation | **Delivered** as a finding when the measured value crosses its threshold |
| An explicit `unknown` for a pending wait or turn length with no trustworthy measurement | **Delivered** with the reason and no invented timestamp |
| A wake, notice, Inbox item or message | **Not delivered.** There is no sender in either slice |
| Cancellation, a Task hold, a retry or a new execution slot | **Not delivered.** Both diagnostics have no side effects |
| A lease input, a lease clock or a lease-driven duplicate | **None.** Neither report reads a lease |
| Task health, history, last progress, model requests, tools, pending calls, repetition streak and timing findings (#104) | **Delivered** as the Task detail's bounded health projection over the supported evidence |
| Failure class, durable holds without `#99` slots, and permitted recovery actions (`release_hold`, `cancel`) (#96/#104) | **Delivered** for bounded failure recovery (`repeated_refusal_hold`, `unexpected_stop_hold`, `context_overflow_hold`); omitted when unheld |
| Automatic hold/abort directly from repetition or timing diagnostics | **Not delivered.** Diagnostics remain pure evidence without side effects |
| Shared Board `execution-hold` recovery, `#99` admission gate, and closed `operatorChoices` (#96/#100) | **Isolated pilot only** (`npm --prefix pilots/board run hold`, [`pilots/board/README.md`](../pilots/board/README.md#shared-hold-recovery-and-99-admission-gate-96--100-isolated)); not wired into the worker runtime |
| Quick-branch confirmed-hang cancellation & report + undelivered-notice monitoring (#96/#102) | **Isolated pilot only** (`node pilots/fork/pilot.mjs`, [`pilots/fork/README.md`](../pilots/fork/README.md#quick-branch-confirmed-hang-cancellation-and-undelivered-notice-non-escalation-96-isolated)): cancels one hung branch while a healthy sibling keeps running, reports once, and measures that an undelivered notice stays uncounted. The shipped [Web second opinion](workspace.md#inspect-quick-branches) has only a tool-free time budget and targeted abort, not these reports or escalation |
| An attempt count, a lease input, a Board hold or a Board disclosure on the health read | **None.** The projection carries the streak's identical attempts and no lease, Board or slot fact |
| A change to slot, inference, admission or dispatch behaviour | **None** |

A candidate or a finding is a diagnostic observation. It is not consent, not a decision and not an instruction to stop
anything.

## Thresholds

| Constant | Value | Classification |
| --- | --- | --- |
| `REPEAT_FAILURE_THRESHOLD` | 3 | `discretionary`, `repetition-threshold` |
| `REPEAT_SUCCESS_THRESHOLD` | 10 | `discretionary`, `repetition-threshold` |
| `SLOW_INFERENCE_MS` | 10 minutes | `discretionary`, `timing-threshold` |
| `HUNG_TOOL_MS` | 1 hour | `discretionary`, `timing-threshold` |
| `WHOLE_TURN_BACKSTOP_MS` | 2 hours | `discretionary`, `timing-threshold` |

All five are recorded in [`scripts/limit-inventory.data.mjs`](../scripts/limit-inventory.data.mjs) as explicit includes,
because their names carry no magnitude word, and all are classified there with an owner, rationale and way out. Changing one
is a reviewed edit to the constant and to its gate in the behaviour test; neither command accepts a threshold argument, so a
report cannot be silenced by passing a different number.

## Evidence limits

- The fingerprints are one-way and content-based, not semantic. A loop whose result text varies, or whose arguments differ
  only in a volatile field, will not be flagged.
- Only one worker store at a time is read. There is no cross-store or global repetition count.
- Timing is only as complete as Pi's retained measurements. A legacy assistant response without `durationMs` contributes no
  inference duration, and a pending call whose response has no measured end has an unknown wait. The report counts these as
  `unknown` rather than reconstructing them.
- Tool overlap is claimed only between intervals with both a measured runtime and a result timestamp. A tool with an unknown
  runtime is excluded from `totalMs`, `wallMs` and `overlapMs`, so those are readings over what Pi retained. A tool whose own
  timestamps contradict each other is counted in `contradictions` and excluded from the confident readings even when its
  duration was measured.
- A pending call stays pending across sibling results in its own round. It becomes a missing-result gap only when a later
  assistant response, user message or context reset proves the round ended.
- The pending-call start is the response end, not the tool's first instruction. The wait therefore includes scheduling delay
  and is not a claim about the tool's own runtime.
- An open turn without an explicit `--as-of` is measured only to its last committed evidence; no read clock is substituted.
  A closed turn never grows with idle time.
- This is not the model-failure classifier and does not classify quota, capacity, auth, refusal or overflow. Those remain
  in [`src/model-retry.mjs`](../src/model-retry.mjs) and its tests.
- The report proves an observed repetition or a measured duration in the retained evidence. It does not prove why a
  repetition happened, that a pending tool is stuck, or that a person should interrupt it.

## Verify

```sh
node --test --test-force-exit test/execution-health.test.mjs
node --test --test-force-exit test/execution-timing.test.mjs
node --test --test-force-exit test/execution-health-view.test.mjs
node --test --test-force-exit test/execution-health-relay.test.mjs
node --test --test-force-exit test/task-hold-recovery.test.mjs
node --test --test-force-exit test/task-execution-read-binding.test.mjs
node --test --test-force-exit test/limit-inventory.test.mjs
# browser path, against a built export
MANOLO_NEXT_WORKSPACE_DIR=web/out node --test --test-force-exit test/task-execution-health-browser.test.mjs
```

The repetition tests drive a real Pi Durable Harness on a real SQLite store and then read it back through this diagnostic.
They gate: two failures not crossing and the third producing one candidate; nine successes not crossing and the tenth
producing one; `alpha/beta/alpha/alpha` resetting and two conversations not merging; replay and a real restart keeping one
candidate ID while a later streak gets a new one; a retained result removed from a copy being reported as incomplete rather
than as a clean or final streak; a forked conversation being labelled incomplete; and the pure detector's own guards for a
declared-partial history, an orphan result and a duplicate entry ID. Synthetic reader regressions cover malformed assistant
and result content (no operation, no empty outcome, no complete streak), duplicate execution IDs, a targeted read that must
not parse an unrelated corrupt entry or conversation, the `locked` and `schema` source errors, the bounded busy wait, and the
absence of paths and parser snippets from errors and reports. They also assert that the JSON and text reports carry no
argument or result text and that a second read-only pass leaves the store and its directory unchanged.

The view tests gate the detail projection: a real Harness's three identical failures become one candidate over the same
descending page the Task detail reads; a truncated page and a foreign-conversation entry are labelled incomplete rather than
dropped or merged; a pending call is unknown without an observation time and hung only against an explicit one; an empty page
is `unavailable`; a malformed record is incomplete; the candidate cap travels with its total; and no argument, result text,
input, path or conversation ID crosses the projection. The binding tests drive the actual Task module over a real ledger and
an in-memory Harness shape: a retained execution that names another conversation, or another execution, publishes no
transcript, no health projection, no image and no evidence, and the conversation is never opened; a bound page keeps its own
rows while a foreign entry is excluded from both the transcript and the detection and the read is marked partial. The browser test opens the built workspace against the real relay and
asserts the supported evidence is text with no control, an `unavailable` projection says so, a malformed one is absent, and
the same read without the owner's session is a 401 carrying none of it.

The timing tests gate: two parallel 600 s tools reported as 1,200 s of runtime, 601 s of wall time and 599 s of overlap while
inference stays at 8 s; a request one millisecond below the inference bound not firing and the exact bound firing once; a
pending call unknown without an observation time, observed one millisecond below the tool bound and hung at the bound; a
legacy response with no measured duration staying unknown instead of deriving a start; a legitimate 30-minute command
crossing no bound while four of them cross only the whole-turn backstop; a lease renewal and a lease field leaving every
measured clock unchanged; replay yielding an identical report; and an observation time that changes a pending wait without
re-dating inference or the turn. They also gate the round boundary: a sibling result keeps the slow call pending and hung at a
later observation time, while a later assistant response, user message or context reset makes it missing instead. Contradicted
tool timestamps are excluded from overlap: an interval that begins before its own call was issued cannot create a confident
overlap. Finally they drive a real Harness with a 300 ms probe to assert Pi's measured runtime, real overlap, and the same
report after a restart, then exercise the CLI's timing mode and its `--as-of` validation.
