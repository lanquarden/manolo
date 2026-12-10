# Reflection dataset

`tools/reflection-extract.mjs` reads a Task ledger **read-only** and writes one deterministic dataset of what the Tasks in
a window cost and how they ended: per-Task aggregates, corpus totals and percentiles, rollups by
blueprint/profile/status/failure category, the parent/child hierarchy, and a catalogue of orchestration smells. A smell
whose detector would need transcript rows is emitted as `window_count: null` with a `not_computable` reason instead of a
guess.

It calls no model, writes no Task, and changes no ledger row. It is the first stage of the reflection loop: a later,
cheaper analysis can read this artifact instead of the ledger.

```text
node tools/reflection-extract.mjs --db /data/harness.sqlite --out /tmp/reflection --since 7
node tools/reflection-extract.mjs --db /data/harness.sqlite --out - --format json | jq '.smells[] | select(.severity=="high")'
node tools/reflection-extract.mjs --db /data/harness.sqlite --out /tmp/reflection --window-days 30 --max-tasks 500
```

## Command line

```text
node tools/reflection-extract.mjs --db PATH [--since <days|ISO>] [--window-days N] [--out DIR]
                                  [--format json|md|both] [--max-tasks N]
```

| flag | meaning |
| --- | --- |
| `--db PATH` | The ledger to read. Opened `mode=ro` with `readOnly: true` and pinned with `PRAGMA query_only = 1`. A missing file is refused, never created. |
| `--since VALUE` | Window start, inclusive. An ISO 8601 timestamp, or a number of days back (`7`, `7d`) from the window end. |
| `--window-days N` | The same bound in days back. Giving it with `--since` is a usage error. |
| `--out DIR` | Where `dataset.json` / `summary.md` go (default `reflection-out`), or `-` for JSON on stdout (then `--format` must be `json`). |
| `--format VALUE` | `json`, `md` or `both` (default). |
| `--max-tasks N` | Most Task rows to read and emit (default 2000, hard maximum 20 000). |

Exit codes: `0` success (including an empty window), `1` usage or input error (including a `--max-tasks` above the hard
maximum and a window beyond 36 525 days), `2` refused — no database, an absent `task_ledger`, an artifact path that
resolves to the database or one of its `-wal`/`-shm` sidecars, an unwritable directory. Errors are one line on stderr
prefixed `reflection-extract:` and never carry a row value.

## What bounds the run

- **The window.** `--since`/`--window-days` bound the start; the **end is the newest `created_at` in the ledger, never the
  wall clock**, which is what makes two runs over the same database bytes comparable.
- **The cap.** `--max-tasks` bounds the Task rows read, newest first, and is itself bounded (max 20 000). Aggregates,
  percentiles, rollups and smells are computed over exactly the rows reported, so every number can be re-derived from
  `tasks[]`.
- **The rows that hang off a Task.** The cap says nothing about how many progress notes, Inbox items, waits, events or
  children one Task owns, so every child read is hard-bounded per table: 20 000 rows and 8 MiB of text read as a size
  (`length(note)`, a `turns.usage` blob), applied with SQL `LIMIT` before anything is materialized and accumulated one row
  at a time. `truncation.read_limits` states both bounds and `truncation.reads` reports, per table, the rows read and
  whether the read stopped early — a cut read is reported, never silently reported as a total.
- **The column inventory.** Presence (`count(column)`) reads no value. A distinct count over a small column is exact; one
  over `turns.usage`, a token blob per row, is taken over a bounded sample of 500 rows in storage order, because the exact
  count reads every blob in the database (2.6 s for 6 000 × 32 KiB). `column_inventory.turns.bounded_columns.usage` states
  `rows_scanned`, `chars_scanned`, `rows`, `nonnull`, `truncated` and `distinct_in_sample`, so a sampled classification is never
  mistaken for a statement about the whole table.
- **`truncation`** says what was left out: `tasks_in_window`, `tasks_emitted`, `tasks_dropped_by_cap`,
  `tasks_before_window`, `reads`, and `truncated: true` when a bound dropped a Task or a read stopped early.
- **The window end and the counts.** Every read of a run — the window, the counts, the Task rows, the child rows and the
  column inventory — happens inside one read-only transaction, so the artifact describes one state of the ledger even
  while it is live.
- One level of the tree is read in each direction (the parent of an emitted Task, the children of an emitted Task) because
  the orchestration smells need it. Nothing deeper is read.

## Files

| file | content |
| --- | --- |
| `dataset.json` | Everything below. Stable key order, arrays sorted by a stated key. |
| `summary.md` | The same numbers as Markdown: window, corpus size, smells ranked by severity with their first three Task ids, distributions, rollups, hierarchy, sample limits. |

Each artifact is written atomically: a temporary named for this run (pid plus random bytes), created exclusively
(`O_EXCL`) and owner-only (0600), then renamed onto the final name; a failed write removes its temporary. The two
artifacts are replaced individually, not as one atomic pair — a run that dies between them leaves a `dataset.json` from
this run and a `summary.md` from the previous one. Both final paths are checked against the ledger being read (and its
`-wal`/`-shm` sidecars) before the directory is created or a byte is written, and each artifact is checked again after its
temporary is written and before the rename that makes it final. The comparison is on the **physical** path — the realpath
of the nearest existing ancestor plus the names below it — so an `--out` that is a symlink to the ledger's directory is
refused like the directory itself. `generated_at` is the only wall-clock value
in either file; two runs over the same database bytes are byte-identical apart from it.

## Top-level fields

| field | content |
| --- | --- |
| `schema_version`, `generator` | Format version and the percentile method, so a consumer can tell which numbers it is reading. |
| `window` | `since`, `until`, `window_days`. |
| `truncation` | `truncated`, `max_tasks`, `tasks_in_ledger`, `tasks_in_window`, `tasks_emitted`, `tasks_dropped_by_cap`, `tasks_before_window`, `cap_keeps`, `read_limits{rows_per_table, chars_per_table, max_tasks}`, `reads{<table>: {rows, chars, truncated}}`. |
| `source` | `file` (basename only) and how it was opened. |
| `failure_category_rules` | The bounded failure mapping: the closed `categories` set, the `fallback`, `rules_in_order[{category, any_of_patterns, all_of_patterns}]`, `matching`. |
| `table_row_counts` | Row count of every table in the database. Bounded work, no row values. |
| `corpus_totals` | Counts: statuses, blueprints, profiles, outcome classes, failure categories, Tasks with progress/Inbox/children/waits/handoff/PR/tokens, and the tokens, notes, Inbox items, waits and events totals. Token totals are sums over **distinct origin turns** (`origin_turns_with_usage` says how many); the per-Task token figures are attribution, not cost. |
| `percentiles` | `n, min, p50, p90, p99, max, mean, sum` for task duration, attempts, turns per Task, tokens per Task (in/out/total), progress notes per Task, progress note characters, Inbox response latency and child-wait latency. |
| `rollups` | `by_blueprint`, `by_profile`, `by_status`, `by_failure_category`; each row has `tasks`, `by_status`, `failed`, `cancelled`, `failure_share`, duration p50/p90, token totals over the group's distinct origin turns (`origin_turns_with_usage`), notes median, Tasks with a PR and Tasks with an Inbox item. |
| `hierarchy` | `tasks_with_parent`, `unresolved_parent_sessions`, `parent_tasks`, `child_tasks`, `child_tasks_emitted`, `child_status`, `child_input_tokens`, `task_input_tokens`, `child_token_share`, `child_execution_tokens` (always `null`), `child_execution_tokens_unavailable` (why), `basis`, and one row per parent (`children`, `child_status`, `spawn_gaps_s`, `children_open_after_parent_terminal`). |
| `smells` | The catalogue below. |
| `column_inventory` | Per table read: `table_present`, `rows`, `empty_columns`, `not_scanned_columns`, `constant_columns`, `sparse_columns`, `varying_columns`, `bounded_columns` (`rows_scanned`, `chars_scanned`, `rows`, `nonnull`, `truncated`, `distinct_in_sample`), `columns_not_emitted`. |
| `sample_limits` | Fixed text for the basis of each statistic and a `capabilities` map of which optional tables were present. |
| `tasks` | One object per emitted Task. |

## `tasks[]`

`id`, `blueprint`, `blueprint_revision`, `profile`, `profile_model`, `status`, `created_at`, `finished_at`, `duration_s`,
`duration_basis`, `attempts`, `turn_count`, `outcome_class`, `failure_category`, `aborted`,
`progress{notes, chars_total, chars_median, chars_min, chars_max}`,
`inbox{total, by_kind, by_status, by_kind_status[{kind, status, count, latency_s_median}], response_latency_s{n, median, min, max}}`,
`child_waits{count, by_state, woken, wake_latency_s{n, median, max}}`,
`handoff{present, has_commit, has_base, has_branch, branch_has_task_prefix, has_handoff_remote, has_pull_request, pull_request_number, has_review, review_source_task_id}`,
`pr{required, opened}`, `tokens{input, output, total, basis, non_disjoint, turn_state}`, `events{count, by_kind}`.

`finished_at` is `finish_accepted_at`, else `stop_confirmed_at` for a terminal Task, else `updated_at` — `duration_basis`
names which. `tokens` is the usage of the Task's **origin turn**: one turn may own several Tasks, so per-Task token sums
are not disjoint and must not be added across Tasks.

## Smells

Each object: `kind`, `computed`, `severity`, `window_count`, `count_basis`, `window_share`, `task_role`, `detector`,
`basis`, `tasks[{task, metrics}]`, `tasks_truncated`, `evidence`, `not_computable`. `window_share` divides
`window_count` by the emitted Task count; `count_basis` says what the count counts (`tasks`, `parents`, `children`).
A not-computable smell carries `window_count: null` and a `not_computable` reason; one that is only partly measurable
also carries `not_computable_parts`.

| kind | computed from | severity rule |
| --- | --- | --- |
| `finish_churn` | not computable: needs `finish` tool results (`isError`, arguments) from the transcript | — |
| `tool_loop` | not computable: needs repeated tool arguments, a transcript fact | — |
| `tool_error` | not computable: needs per-tool `isError` counts, a transcript fact | — |
| `provider_failure` | failed Tasks whose failure category is a provider category (`quota_exhausted`, `missing_credential`, `timeout`, `provider_error`); other categories stay in the `by_failure_category` rollup and in `corpus_totals` | high at ≥ 10 % of window Tasks |
| `handoff_gap` | `requires_pr = 1` with no `pullRequest` in the handoff evidence | high at ≥ 3 Tasks |
| `stall` | a `done` Task with no progress note and a duration above the p90 of done durations | high at ≥ 10 |
| `expensive_failure` | failed/cancelled Tasks in the top decile of input tokens, and the share of input tokens in that work | high at ≥ 20 % of window input tokens |
| `duplicate_work` | not computable: needs the Task title, which is not read even to hash | — |
| `finish_missing` | a failed Task whose failure maps to `missing_finish` | high at ≥ 1 |
| `wait_stall` | a child wait never woken, or a wake latency above 1 h | medium |
| `abort_debt` | `abort_pending`/`stop_pending` on a terminal Task | high at ≥ 1 |
| `fanout_failure` | a parent with ≥ 3 failed children, or a child failure share ≥ 20 % | high for every affected parent |
| `serialized_fanout` | a parent with ≥ 5 children whose median gap between child creations exceeds 10 min | high for every such parent |
| `coordination_latency` | a parent with ≥ 3 gaps over 30 min between child creations | high at ≥ 3 affected parents |
| `review_pingpong` | a Task reviewed ≥ 2 times, and the share of reviews that failed | high at ≥ 3 repeated sources or ≥ 25 % failure |
| `review_attrition` | a blueprint with ≥ 4 Tasks and a failed share ≥ 25 % | high for every such blueprint |
| `handoff_missing` | not computable: keys on which blueprints expect a handoff, which is not a column; `handoff_gap` and `orphan_child` cover the column-visible halves | — |
| `orphan_child` | a child still queued/running/waiting after its parent reached a terminal state | high at ≥ 1 |
| `duplicate_child` | not computable: needs child titles | — |
| `context_gap` | not computable: needs each child's first tool call | — |
| `child_cost_share` | input tokens of the origin turns of the emitted children ÷ input tokens of the origin turns of the emitted Tasks, each turn counted once (a metric, `metric: true`). It is origin-turn attribution, not child execution cost: a child inherits its creator's turn, so `not_computable_parts` carries `child_execution_tokens` | info |

`serialized_fanout` and `coordination_latency` measure the gap between the children's own `created_at` rows — the moment
the ledger records the child. A design that reads the parent's `create_task` entries would measure the parent side of the
same gap; that needs transcript rows, so the child row is the basis and `basis` says so.

## Privacy

The extractor selects an allowlist of columns and nothing else. It never selects a Task input, a turn input or output, a
finish summary, a blocked or abort reason, an Inbox title/body/preview/response, a prompt or a model transcript.

- Text is read in exactly three ways: `length(note)` for progress notes, a presence flag (`abort_reason IS NOT NULL`), and
  the failure string, which is classified in memory.
- **A failure is reduced to a bounded category** by the ordered rule table published in
  `dataset.json.failure_category_rules` and matched case-insensitively, first match wins, else `other`. The raw string is
  never written, logged or returned. An unknown failure is `other`; no failure is `null`.
- Handoff and review evidence are JSON documents: they are reduced to presence booleans, a pull-request **number**, a
  review's `sourceTaskId` and the branch's `task/` prefix. URLs, commits and base shas are never copied.
- A structured field is read as the ledger's own shape or not at all, with the repository's own patterns rather than a
  second set: a pull request needs a string `http(s)` URL; a profile id must be a Blueprint-style id
  (`/^[a-z][a-z0-9-]{0,31}$/`, as `src/work-blueprints.mjs` validates it); a model must be that file's model identifier;
  a review's `sourceTaskId` must be a Task id (`/^[0-9a-f]{32}$/`, `newId()`); a token count must be a non-negative safe
  integer. Anything else is `null`, so a value that is not an id cannot become one.
- `summary.md` escapes what it interpolates: a control character or newline becomes a space, and a `|` becomes `\|`, in a
  table cell and in a code span alike, so no value can add a column or start a line. The backslash is escaped **before** the
  pipe (GFM delimits a cell at a `|` preceded by an even number of backslashes), so a value `a\|b` renders as one cell
  reading `a\|b` instead of two. That covers every data-derived value the renderer interpolates, including the `Status:`,
  `Outcome classes:` and `Child status:` lines and every table and column name in the inventory.
- Identifiers that join to a raw transcript, a session or a principal are used but not emitted: `origin_turn_id`,
  `parent_session_id` (resolved to a parent Task id), `task_session_id`, `owner`, `agent`, `scope`.
- Every excluded column is listed per table in `column_inventory.*.columns_not_emitted`, so the artifact states its own
  omissions.
- `column_inventory` counts presence (`count(column)`, no value read) for every column and distinct values only for the
  allowlisted ones: an excluded column is never value-scanned, and it is reported in `not_scanned_columns` rather than
  classified as constant or varying. A large allowed column (`turns.usage`) is counted over a bounded sample and reported in
  `bounded_columns` instead of being classified.
- `summary.md` interpolates numbers, enum ids, table and column names, and Task ids only, all of them escaped as above.

Treat a `dataset.json` as internal operational data anyway: it carries Task ids and counts from a live ledger.

## Read-only and reproducibility

- The database is opened `file:…?mode=ro` with `readOnly: true` (the path percent-encoded, so a ledger named `ledger #1?.sqlite`
  opens), then pinned with `PRAGMA query_only = 1`. A write through the handle fails; the file's bytes and mtime are
  unchanged. A connection that is not pinned is refused rather than used.
- Every read of a run happens inside one read-only transaction (`BEGIN` … `COMMIT`), which is a snapshot in WAL and a shared
  lock in rollback-journal mode: separate autocommit reads could count the window's Tasks before a concurrent insert and
  return that Task's row afterwards, which is how `tasks_dropped_by_cap` goes negative.
- A read-only handle on a WAL database may need a writable directory for the existing `-wal`/`-shm` sidecars. Copy the
  database (with its sidecars) into a writable directory first if the source directory is read-only.
- Determinism: no wall clock except `generated_at`, no randomness, no locale; arrays are sorted by a stated key, maps are
  built in code order, SQL ordering is never relied on. Percentiles use linear interpolation at position `(n-1)*q` on the
  sorted sample; durations round to three decimals.
- The ledger is live: row counts move between runs. Two runs over the same database bytes are byte-identical apart from
  `generated_at`; this is asserted in `tools/reflection-extract.test.mjs`.

## Known limits

- `attempts` is 0 on every row this ledger writes, so a retry count is unavailable.
- `turn_count` is 1 by construction: a Task has exactly one origin turn and there is no per-task turn history.
- Turn duration is not stored, so it is not reported.
- `turns.usage` is absent for some turns; those Tasks report `tokens: null` rather than 0.
- Merge and deploy outcome is not recorded in the ledger, so it is not reported.
- The cap bounds the analysed set, not only the rows printed: aggregates over a capped run describe the newest Tasks in
  the window. `truncation` always says how many were dropped, and `--since` is the flag that widens the description.
- A read that stops at the row or byte limit (`truncation.reads`) describes the rows it read, not the whole table: the
  progress, Inbox, wait, event, usage and tree numbers of a Task with an unusually long history are that subset.
- A turn's tokens are counted once per artifact total, but a per-Task figure is attribution: a parent and the children of
  its turn each carry the same turn's usage, so `percentiles.tokens_per_task_*` sums are not cost.
- A `parent_session_id` that names a chat Conversation instead of a Task resolves to no parent; it is counted in
  `hierarchy.unresolved_parent_sessions`, never guessed at.

## Not in scope

- No scheduler, cron, trigger or `create_task` change, and nothing that creates, resumes or cancels a Task.
- No automatic profile switching or model routing: the tool reads profiles and never acts on them.
- No transcript or free-text rendering, and no redaction surface: nothing that could print a row's text is implemented
  here.
- No analysis model, no recommendations, no automatic Inbox report and no auto-created Task: the artifacts are read by a
  person or by a later Task the owner starts.
- Not implemented (a later slice): an integrity digest and `--check`, `--previous` deltas, `--link`, `--min-severity`,
  `--max-bytes`, `--until`, `--copy-to`, and the stage-2 transcript resolver.
- A per-generation failure class (transient / quota / permanent) is not derived: that classification lives in
  `src/model-retry.mjs`, and this tool imports `node:` builtins only.
