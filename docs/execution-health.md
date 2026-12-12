# Execution health

This page owns the repetition slice of [#96](https://github.com/lanquarden/manolo/issues/96): a read-only diagnostic over
the Pi operations and outcomes a worker already retained. It reports a **candidate** when one execution repeats the same
normalized operation and outcome consecutively. It sends nothing, cancels nothing, holds nothing and changes no admission,
inference, dispatch or capacity behaviour. The stall detector, the classifier precedence and the recovery ladder are
separate slices and are not claimed here.

## What ships

| Piece | Where |
| --- | --- |
| Pure detector, normalization and candidate identity | [`src/execution-health.mjs`](../src/execution-health.mjs) |
| Read-only local diagnostic and replay command | [`scripts/execution-health.mjs`](../scripts/execution-health.mjs) |
| Behaviour tests over real retained Pi entries | [`test/execution-health.test.mjs`](../test/execution-health.test.mjs) |

The thresholds are named in the [limit inventory](../scripts/limit-inventory.mjs) as explicit, classified bounds. There is
no worker wiring, no route, no migration and no state file.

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

- a tool call with no retained result while later entries exist;
- a tool result with no retained call;
- an unreadable record, tool block or duplicate entry ID;
- a Pi fork (whose parent's entries this reader does not follow) or an execution with no conversation record in the store.

An observed streak is still reported, because the completed operations are real; the report does not claim it is final,
complete or the first occurrence. A pending call at the very end is not an incomplete history; it simply has no outcome yet.
An empty report is never evidence of health.

`executionHealthReport` refuses duplicate execution IDs. Two records for one execution would duplicate every candidate
identity while looking like two independent observations.

## Run it

```sh
node scripts/execution-health.mjs --db /data/harness.sqlite
node scripts/execution-health.mjs --db /data/harness.sqlite --json
node scripts/execution-health.mjs --db /data/harness.sqlite --conversation 3
```

The default output is the human summary; `--json` is the full report; `--conversation` restricts to one Pi conversation
ID and may be repeated. A conversation filter with no retained entries is a source error, not an empty clean report. The
command exits `0` when the evidence was read, whether or not it found a candidate, and `1` only for a source or usage
error. A candidate does not fail a pipeline and cannot be delivered by this process. The text line shortens the candidate
ID to 12 characters for reading; `--json` carries the full 64-character ID a caller uses for dedupe.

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

## Candidate and delivered

| Claim | Status |
| --- | --- |
| An observed streak of 3 identical failed pairs, or 10 identical successful pairs, in one execution | **Delivered** as one candidate in the local report |
| A stable candidate ID for a caller to dedupe a replay or restart | **Delivered** |
| A wake, notice, Inbox item or message | **Not delivered.** There is no sender in this slice |
| Cancellation, a Task hold, a retry or a new execution slot | **Not delivered.** The diagnostic has no side effects |
| Task health, last progress, attempts, failure class or permitted recovery actions (#104) | **Not delivered here** |
| A change to slot, inference, admission or dispatch behaviour | **None** |

A candidate is a diagnostic observation. It is not consent, not a decision and not an instruction to stop anything.

## Thresholds

| Constant | Value | Classification |
| --- | --- | --- |
| `REPEAT_FAILURE_THRESHOLD` | 3 | `discretionary`, `repetition-threshold` |
| `REPEAT_SUCCESS_THRESHOLD` | 10 | `discretionary`, `repetition-threshold` |

Both are recorded in [`scripts/limit-inventory.data.mjs`](../scripts/limit-inventory.data.mjs) as explicit includes, because
their names carry no magnitude word, and both are classified there with an owner, rationale and way out. Changing either is
a reviewed edit to the constant and to the gate in the behaviour test; the command accepts no threshold argument, so a
report cannot be silenced by passing a different number.

## Evidence limits

- The fingerprints are one-way and content-based, not semantic. A loop whose result text varies, or whose arguments differ
  only in a volatile field, will not be flagged.
- Only one worker store at a time is read. There is no cross-store or global repetition count.
- This is not the model-failure classifier and does not classify quota, capacity, auth, refusal or overflow. Those remain
  in [`src/model-retry.mjs`](../src/model-retry.mjs) and its tests.
- The report proves an observed repetition in the retained evidence. It does not prove why the operation repeated, whether
  the execution is stuck, or that a person should interrupt it.

## Verify

```sh
node --test --test-force-exit test/execution-health.test.mjs
```

The tests drive a real Pi Durable Harness on a real SQLite store and then read it back through this diagnostic. They gate:
two failures not crossing and the third producing one candidate; nine successes not crossing and the tenth producing one;
`alpha/beta/alpha/alpha` resetting and two conversations not merging; replay and a real restart keeping one candidate ID
while a later streak gets a new one; a retained result removed from a copy being reported as incomplete rather than as
a clean or final streak; a forked conversation being labelled incomplete; and the pure detector's own guards for a
declared-partial history, an orphan result and a duplicate entry ID. Synthetic reader regressions cover malformed assistant
and result content (no operation, no empty outcome, no complete streak), duplicate execution IDs, a targeted read that
must not parse an unrelated corrupt entry or conversation, the `locked` and `schema` source errors, the bounded busy wait,
and the absence of paths and parser snippets from errors and reports. They also assert that the JSON and text reports carry
no argument or result text and that a second read-only pass leaves the store and its directory unchanged.
