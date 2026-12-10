#!/usr/bin/env node
// Stage 1 of the reflection loop: a deterministic, read-only extractor over the Task ledger.
//
// It answers "what did the Tasks in this window cost, how did they end, and where did the orchestration hurt" from
// structural columns only - ids, enums, timestamps, counts, lengths and token usage. It never reads a Task's input, a
// turn's input or output, a finish summary, an Inbox body, a preview or a prompt, and a free-text failure is reduced to
// a bounded category id before anything is written. `docs/tasks/reflection.md` lists the emitted fields, the privacy
// allowlist, the smell catalogue and every limit.
//
// Three properties the code is organised around:
//
// - Read-only. The database is opened `mode=ro` with `readOnly: true`, then pinned with `PRAGMA query_only = 1`, and the
//   open refuses a connection that is not pinned, so a write cannot happen even if one were attempted by mistake. Every
//   read of a run happens inside one read-only transaction, so the artifact describes one state of a live ledger. The
//   write step refuses a destination whose physical path - realpath of the directory plus the artifact's name - is the
//   ledger it just read, before anything is written and again before each rename, and writes through a unique, exclusive,
//   owner-only temporary.
// - Bounded. `--since`/`--window-days` bound the window and `--max-tasks` bounds the Task rows read; every number in the
//   artifact is computed over exactly the Tasks it reports, so `truncation` says how much was left out rather than
//   hiding a larger denominator. The rows that hang off a Task are bounded by `READ_LIMITS` per table, and a read cut by
//   a limit is reported in `truncation.reads`. Nothing is read uncapped.
// - Deterministic. No wall clock (the window end is the newest `created_at` in the ledger), no randomness, no locale:
//   every array is sorted by a stated key, every map is built in code order, and the only non-reproducible field is
//   `generated_at`.
//
// A smell whose detector needs transcript rows (tool names, tool arguments, per-generation stop reasons) is emitted with
// `window_count: null` and a `not_computable` reason instead of a guess: this tool reads ledger columns only.
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

const NAME = 'reflection-extract';
const SCHEMA_VERSION = 1;
const DEFAULT_MAX_TASKS = 2000;
const MAX_SMELL_TASKS = 100;
const MAX_PARAM_CHUNK = 500;
const DAY_MS = 86_400_000;

// Hard bounds, so that `--max-tasks` is not the only thing standing between a live ledger and this process's memory. The
// cap bounds Task rows, not the rows that hang off them: one busy Task can own a hundred thousand progress notes, and the
// turns table can hold a large usage blob per Task. Each read stops at the row limit and, where it reads text as a size,
// at the character limit, and `truncation.reads` reports the table it stopped on instead of a stack limit or an OOM.
const MAX_MAX_TASKS = 20_000;
const READ_LIMITS = { max_rows: 20_000, max_chars: 8 * 1024 * 1024 };
// A window that reaches further back than this is a typo, not a request: the ledger starts in 2026.
const MAX_WINDOW_DAYS = 36_525;

// The shapes the ledger itself writes, so a structured column cannot smuggle a free-text value into the artifact. These
// mirror the repository's own definitions rather than inventing a second one: `TASK_ID` is what `src/task-git.mjs` and
// `src/owner-workspace.mjs` test a Task id against (`newId()`: 16 random bytes as hex), `PROFILE_ID` is `BLUEPRINT_ID` in
// `src/work-blueprints.mjs`, `MODEL_ID` is the model identifier that file validates, and a token count is a safe
// non-negative integer.
const TASK_ID = /^[0-9a-f]{32}$/;
const PROFILE_ID = /^[a-z][a-z0-9-]{0,31}$/;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const PR_URL = /^https?:\/\/[^\s]{1,2048}$/;
const PULL_NUMBER = /\/pull\/([0-9]{1,12})(?:[^0-9]|$)/;

// The two artifacts, by format, and what a refusal has to be checked against: the ledger this run reads, and the two
// SQLite sidecars that belong to it. A final path that resolves to any of them is refused before anything is written - the
// database is opened read-only, and the write step is the only writer in this program.
const ARTIFACTS = { json: 'dataset.json', md: 'summary.md' };
const DB_SIDECARS = ['', '-wal', '-shm'];
const TEMP_HINT = 'reflection-extract-tmp';
const TASK_ENDED = ['done', 'failed', 'cancelled'];
const OPEN_STATUSES = ['queued', 'running', 'waiting'];
const SEVERITY_ORDER = ['high', 'medium', 'low', 'info', 'none'];

// The tables this tool reads. `task_ledger` is required; the rest only enrich a Task, so an absent one leaves its fields
// null with a reason instead of failing the run.
const REQUIRED_TABLES = ['task_ledger'];
const OPTIONAL_TABLES = ['task_progress', 'task_inbox_items', 'task_child_waits', 'turns', 'task_events'];
const READ_TABLES = [...REQUIRED_TABLES, ...OPTIONAL_TABLES];

// Failure classification. Ordered: the first matching rule wins, and only the rule id is ever emitted. The raw failure
// string never leaves this process, so a provider message, a URL or a credential cannot reach an artifact.
const FAILURE_RULES = [
  ['missing_finish', ['without calling its finish', 'missing[ _]finish'], []],
  ['quota_exhausted', ['insufficient_quota', '\\bquota\\b', 'rate[ _]?limit', 'too many requests', '\\b429\\b', 'overloaded'], []],
  ['missing_credential', ['api[ _]key', 'unauthorized', 'invalid[ _]key', '\\b401\\b', '\\b403\\b', 'credential', 'permission denied', 'not configured'], []],
  ['timeout', ['tim(e|ed)\\s?out', 'deadline exceeded', 'etimedout'], []],
  ['provider_error', ['model provider error', 'provider error', 'upstream', 'bad gateway', '\\b50[0-9]\\b'], []],
  ['review_no_go', ['no[- ]go', 'changes requested', 'requested changes', 'review[^\\n]{0,40}(reject|fail)'], []],
  ['gate_failed', ['\\bgate\\b', 'gate[_ ]failed'], []],
  ['ambiguous_scope', ['ambiguous', 'scope (is )?unclear', 'needs clarification', 'clarif(y|ication)'], []],
  ['tool_error', ['tool[_ ]error', 'tool (call )?(fail|error)', '\\btool\\b'], ['error', 'fail']],
];
const FAILURE_FALLBACK = 'other';
const FAILURE_CATEGORIES = [...FAILURE_RULES.map(([id]) => id), FAILURE_FALLBACK];
// The categories a provider caused, and therefore the only ones the `provider_failure` smell counts.
const PROVIDER_FAILURE_CATEGORIES = ['quota_exhausted', 'missing_credential', 'timeout', 'provider_error'];
const COMPILED_RULES = FAILURE_RULES.map(([id, anyOf, allOf]) => [
  id,
  anyOf.map(pattern => new RegExp(pattern, 'i')),
  allOf.map(pattern => new RegExp(pattern, 'i')),
]);

// Columns that are deliberately never selected, or selected only to be reduced, per table. This map is what
// `column_inventory.*.columns_not_emitted` reports, so the artifact states its own exclusions.
const NOT_EMITTED = {
  task_ledger: {
    title: 'task text',
    input: 'task prompt',
    finish_summary: 'free text',
    outcome: 'free text',
    failure: 'free text, reduced to `failure_category`',
    blocked_reason: 'free text',
    abort_reason: 'free text, read as a presence flag only',
    blueprint_snapshot: 'instruction document',
    profile_snapshot: 'document, read for `id` and `model` only',
    review_snapshot: 'review document, read for `sourceTaskId` presence only',
    handoff_evidence: 'JSON, reduced to presence flags and a pull-request number',
    context: 'free text',
    scope: 'owner scope identifier',
    owner: 'principal identifier',
    agent: 'principal identifier',
    origin_turn_id: 'raw-turn join key, used and not emitted',
    task_session_id: 'session identifier, used to resolve the parent Task and not emitted',
    parent_session_id: 'session identifier, resolved to a parent Task id and not emitted',
    admitted_submission_id: 'internal receipt',
    execution_id: 'internal receipt',
    claim_at: 'scheduler lease, not a reflection input',
    claim_expires: 'scheduler lease, not a reflection input',
  },
  task_progress: { note: 'free text, read as `length(note)` only', execution_id: 'internal receipt' },
  task_inbox_items: {
    title: 'free text', body: 'free text', preview: 'free text', response: 'free text',
    delivered_at: 'unused; latency uses `responded_at`',
  },
  task_child_waits: { execution_id: 'internal receipt', submission_id: 'internal receipt', wait_key: 'internal receipt' },
  turns: {
    input: 'turn prompt', output: 'turn output', tools: 'tool-call payload', pi_turn: 'model transcript',
    images: 'payload', client_id: 'client identifier', owner: 'principal identifier', agent: 'principal identifier',
    session_id: 'session identifier',
  },
  task_events: { text: 'free text', submission_id: 'internal receipt', turn_id: 'raw-turn join key', scope: 'owner scope identifier' },
};

const USAGE = `Usage: node tools/reflection-extract.mjs --db PATH [--since <days|ISO>] [--window-days N] [--out DIR]
                                  [--format json|md|both] [--max-tasks N]

  --db PATH          Task ledger to read. Opened read-only; never written.
  --since VALUE      Window start, inclusive: an ISO 8601 timestamp, or a number of days back from the window end
                     ("7", "7d").
  --window-days N    Same bound as --since, expressed in days back.
  --out DIR          Directory for dataset.json / summary.md, or "-" for JSON on stdout (--format must then be json).
  --format VALUE     json, md, or both (default: both).
  --max-tasks N      Most Task rows to read and emit (default: ${DEFAULT_MAX_TASKS}).

The window end is the newest created_at in the ledger, never the wall clock, so two runs over the same database bytes
produce the same bytes apart from generated_at. Every number in the artifact is computed over the emitted Tasks;
truncation reports what a window or a cap left out.`;

// Exit codes: 1 is a usage or input error, 2 a refusal (nothing read, nothing written, nothing created).
class Refusal extends Error {
  constructor(message, exitCode = 2) {
    super(message);
    this.exitCode = exitCode;
  }
}

const round = (value, places = 3) => {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
};
const round1 = value => round(value, 1);
const sum = values => values.reduce((total, value) => total + value, 0);
const sortedKeys = map => Object.fromEntries(Object.keys(map).sort().map(key => [key, map[key]]));
const median = values => {
  const list = [...values].sort((a, b) => a - b);
  if (!list.length) return null;
  const middle = Math.floor(list.length / 2);
  return round(list.length % 2 ? list[middle] : (list[middle - 1] + list[middle]) / 2);
};
// Linear interpolation on the sorted sample at position (n-1)*q: the prototype's method, stated in the doc so a reader
// can reproduce a percentile from the rows it rests on.
const percentile = (values, q) => {
  const list = [...values].sort((a, b) => a - b);
  if (!list.length) return null;
  if (list.length === 1) return round(list[0]);
  const position = (list.length - 1) * q;
  const low = Math.floor(position);
  const high = Math.ceil(position);
  if (low === high) return round(list[low]);
  return round(list[low] + (list[high] - list[low]) * (position - low));
};
const stats = values => {
  const list = values.filter(value => value !== null && value !== undefined && Number.isFinite(value));
  const out = { n: list.length, min: null, p50: null, p90: null, p99: null, max: null, mean: null, sum: null };
  if (!list.length) return out;
  out.min = round(lowest(list));
  out.p50 = percentile(list, 0.5);
  out.p90 = percentile(list, 0.9);
  out.p99 = percentile(list, 0.99);
  out.max = round(highest(list));
  out.mean = round(sum(list) / list.length);
  out.sum = round(sum(list));
  return out;
};
const share = (part, whole) => (whole ? round(part / whole) : null);
// Not a spread: a percentile list can be as long as the cap allows, and a spread of it is a stack limit waiting to fire.
const lowest = values => values.reduce((low, value) => (value < low ? value : low), values[0]);
const highest = values => values.reduce((high, value) => (value > high ? value : high), values[0]);

// ---------------------------------------------------------------------------------------------------------------
// Time. The ledger writes ISO 8601 UTC with milliseconds; every comparison here normalises to that shape so a bound
// without milliseconds cannot sort past a stored value in the same second.
// ---------------------------------------------------------------------------------------------------------------
function normalizeIso(value) {
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return null;
  return new Date(parsed).toISOString();
}
function secondsBetween(from, to) {
  if (!from || !to) return null;
  const start = Date.parse(from);
  const end = Date.parse(to);
  if (Number.isNaN(start) || Number.isNaN(end)) return null;
  return round((end - start) / 1000);
}

// ---------------------------------------------------------------------------------------------------------------
// The read-only connection. Both the file mode (`mode=ro`) and the connection pin (`query_only`) are required: the pin is
// what makes an accidental write fail locally, and the mode is what keeps the file itself untouched.
// ---------------------------------------------------------------------------------------------------------------
export function assertQueryOnly(db, label = 'database') {
  let flag;
  try {
    flag = db.prepare('PRAGMA query_only').get()?.query_only;
  } catch {
    flag = undefined;
  }
  if (Number(flag) !== 1) {
    throw new Refusal(`${NAME}: refusing ${label}: the connection is not read-only (PRAGMA query_only is ${JSON.stringify(flag ?? null)})`);
  }
}

export function openReadOnly(path) {
  const file = resolve(path);
  if (!existsSync(file)) throw new Refusal(`${NAME}: refusing ${file}: no such database file (nothing is created)`);
  if (!statSync(file).isFile()) throw new Refusal(`${NAME}: refusing ${file}: not a regular file`);
  let db;
  try {
    // The path is percent-encoded segment by segment: a ledger whose name carries `#`, `?` or `%` is otherwise parsed as a
    // URI query and the open fails on a file that is right there.
    db = new DatabaseSync(`file:${file.split('/').map(encodeURIComponent).join('/')}?mode=ro`, { readOnly: true });
  } catch (error) {
    throw new Refusal(`${NAME}: refusing ${file}: ${error.message}`);
  }
  try {
    db.exec('PRAGMA query_only = 1');
    assertQueryOnly(db, file);
  } catch (error) {
    db.close();
    throw error instanceof Refusal ? error : new Refusal(`${NAME}: refusing ${file}: ${error.message}`);
  }
  return db;
}

// One read-only transaction around every read a run makes. Separate autocommit reads can count the Tasks in the window
// before a concurrent insert and return that Task's row afterwards, which is how `tasks_dropped_by_cap` goes negative and
// how one artifact can hold two different states of the ledger. In WAL a read transaction is a snapshot; on a
// rollback-journal file it holds a shared lock for the same reason. `BEGIN` is a transaction statement, not a write, so a
// connection pinned with `PRAGMA query_only = 1` accepts it.
export function readSnapshot(db, run) {
  db.exec('BEGIN');
  try {
    const result = run();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch { /* the transaction is gone already; the original error is the one that matters */ }
    throw error;
  }
}

const tableExists = (db, table) => Boolean(db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name=?").get(table));
const quoteId = name => `"${String(name).replaceAll('"', '""')}"`;

// Every count here is `count(*)` over the whole table: bounded work, no row values.
function tableRowCounts(db) {
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(row => row.name);
  return Object.fromEntries(names.map(name => [name, db.prepare(`SELECT count(*) AS rows FROM ${quoteId(name)}`).get().rows]));
}

// A `count(DISTINCT column)` reads every value in the table: cheap for a status, not for `turns.usage`, which is a token
// blob per row - one real ledger spent 2.6 s scanning 6 000 x 32 KiB of them. A column listed here is classified from a
// bounded sample of its first rows in storage order instead of the whole table, and `bounded_columns` reports the sample
// it used, so a reader can tell a sampled classification from a full one. The row cap is deliberately smaller than
// `READ_LIMITS.max_rows`: 500 is a few tens of megabytes even if every sampled blob is 32 KiB.
const BOUNDED_SCAN = { turns: { usage: 500 } };

// The bounded distinct count: one `LIMIT`ed page, never the whole column, and the sample it took is what it returns.
function boundedDistinct(db, table, column, limit, rows, present) {
  const sample = db.prepare(`SELECT ${quoteId(column)} AS value FROM ${quoteId(table)} WHERE ${quoteId(column)} IS NOT NULL LIMIT ${limit}`).all();
  const distinct = new Set();
  let chars = 0;
  for (const row of sample) {
    const text = typeof row.value === 'string' ? row.value : String(row.value ?? '');
    distinct.add(text);
    chars += text.length;
  }
  return { rows_scanned: sample.length, chars_scanned: chars, rows, nonnull: present, truncated: present > sample.length, distinct_in_sample: distinct.size };
}

// Which columns carry anything at all, so a reader can tell "0" from "the column is empty" and "always 1" from "we
// measured it". Only tables this tool reads are inventoried.
//
// Two scans per table: `count(column)` for every column, which reads no value, and `count(DISTINCT column)` only for the
// allowlisted columns. A distinct count over an excluded column is exactly the full value scan this tool promises not to
// do - on a real ledger the transcript columns are the largest in the database - so an excluded column is reported by its
// non-null count alone, in `not_scanned_columns`, and never classified as constant or varying. A large allowed column is
// counted over a bounded sample (`BOUNDED_SCAN`) and reported in `bounded_columns`, never as a claim about the table.
function columnInventory(db) {
  const inventory = {};
  for (const table of READ_TABLES) {
    if (!tableExists(db, table)) {
      inventory[table] = { table_present: false, rows: 0, empty_columns: [], not_scanned_columns: [], constant_columns: [], sparse_columns: [], varying_columns: [], bounded_columns: {}, columns_not_emitted: {} };
      continue;
    }
    const columns = db.prepare(`PRAGMA table_info(${quoteId(table)})`).all().map(column => column.name);
    const excluded = NOT_EMITTED[table] ?? {};
    const bounded = BOUNDED_SCAN[table] ?? {};
    const rows = db.prepare(`SELECT count(*) AS rows FROM ${quoteId(table)}`).get().rows;
    const nonnull = columns.length
      ? db.prepare(`SELECT ${columns.map((column, index) => `count(${quoteId(column)}) AS c${index}`).join(', ')} FROM ${quoteId(table)}`).get()
      : {};
    // A bounded column with no value at all is empty, which the presence count already answers: no sample is read for it.
    const sampled = {};
    for (const [column, limit] of Object.entries(bounded)) {
      const index = columns.indexOf(column);
      const present = Number(nonnull[`c${index}`] ?? 0);
      if (index >= 0 && present > 0) sampled[column] = boundedDistinct(db, table, column, limit, rows, present);
    }
    const scanned = columns.map((column, index) => [column, index]).filter(([column]) => !(column in excluded) && !(column in sampled));
    const distinct = scanned.length
      ? db.prepare(`SELECT ${scanned.map(([, index]) => `count(DISTINCT ${quoteId(columns[index])}) AS d${index}`).join(', ')} FROM ${quoteId(table)}`).get()
      : {};
    const empty = [];
    const notScanned = [];
    const constant = [];
    const varying = [];
    const sparse = [];
    for (const [index, column] of columns.entries()) {
      const present = Number(nonnull[`c${index}`] ?? 0);
      if (present === 0) {
        empty.push(column);
        continue;
      }
      const isSparse = rows && present * 2 <= rows;
      if (column in excluded) {
        notScanned.push(column);
        continue;
      }
      // A sampled column is classified from its sample and reported in `bounded_columns`: it is neither constant nor
      // varying as a statement about the table.
      if (column in sampled) continue;
      const values = Number(distinct[`d${index}`] ?? 0);
      if (values <= 1) constant.push(column);
      else {
        varying.push(column);
        if (isSparse) sparse.push({ column, nonnull: present, rows, pct_nonnull: round1((100 * present) / rows) });
      }
    }
    inventory[table] = {
      table_present: true,
      rows,
      empty_columns: empty,
      not_scanned_columns: notScanned,
      constant_columns: constant,
      sparse_columns: sparse,
      varying_columns: varying,
      bounded_columns: sortedKeys(sampled),
      columns_not_emitted: Object.fromEntries(
        Object.entries(excluded).filter(([column]) => columns.includes(column)).sort(([a], [b]) => a.localeCompare(b)),
      ),
    };
  }
  return inventory;
}

// What a child read may materialize, per table. `LIMIT` bounds the result before it is materialized, `chars` bounds the
// text a read of sizes pulls through (one `length(note)` per progress row, one usage blob per turn), and the page is
// appended one row at a time because `rows.push(...page)` is a stack limit waiting for a Task with a long history.
const createBudget = (limits = READ_LIMITS) => ({ limits, tables: {} });
const budgetFor = (budget, table) => budget.tables[table] ?? (budget.tables[table] = { table, rows: 0, chars: 0, truncated: false });

function readRows(db, budget, table, sql, ids, charsOf = () => 0) {
  const entry = budgetFor(budget, table);
  const rows = [];
  for (let index = 0; index < ids.length; index += MAX_PARAM_CHUNK) {
    if (entry.truncated) break;
    const chunk = ids.slice(index, index + MAX_PARAM_CHUNK);
    if (!chunk.length) continue;
    const remaining = budget.limits.max_rows - entry.rows;
    if (remaining <= 0) {
      entry.truncated = true;
      break;
    }
    const page = db.prepare(`${sql} LIMIT ${remaining}`.replaceAll('?ids', chunk.map(() => '?').join(','))).all(...chunk);
    for (const row of page) {
      const chars = Number(charsOf(row)) || 0;
      if (entry.rows >= budget.limits.max_rows || entry.chars + chars > budget.limits.max_chars) {
        entry.truncated = true;
        break;
      }
      rows.push(row);
      entry.rows += 1;
      entry.chars += chars;
    }
    // A page that filled the row budget exactly may have been cut at the limit rather than at the end of the table, so it is
    // reported as truncated: the artifact never claims completeness it cannot show.
    if (page.length === remaining) entry.truncated = true;
  }
  return rows;
}

// What a run read from each child table and whether it stopped early. This is the report `truncation` carries, so a reader
// can tell a short table from a cut read.
const readReport = budget => Object.fromEntries(
  Object.values(budget.tables)
    .sort((a, b) => (a.table < b.table ? -1 : a.table > b.table ? 1 : 0))
    .map(entry => [entry.table, { rows: entry.rows, chars: entry.chars, truncated: entry.truncated }]),
);

// ---------------------------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------------------------
const DAYS = /^(\d+(?:\.\d+)?)d?$/;

export function parseOptions(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        db: { type: 'string' },
        since: { type: 'string' },
        'window-days': { type: 'string' },
        out: { type: 'string' },
        format: { type: 'string', default: 'both' },
        'max-tasks': { type: 'string' },
        help: { type: 'boolean', default: false },
      },
    }).values;
  } catch (error) {
    throw new Refusal(`${NAME}: ${error.message}\n\n${USAGE}`, 1);
  }
  if (parsed.help) return { help: true };
  if (!parsed.db) throw new Refusal(`${NAME}: --db is required\n\n${USAGE}`, 1);
  const format = parsed.format.toLowerCase();
  if (!['json', 'md', 'both'].includes(format)) throw new Refusal(`${NAME}: --format must be json, md or both\n\n${USAGE}`, 1);
  let maxTasks = DEFAULT_MAX_TASKS;
  if (parsed['max-tasks'] !== undefined) {
    if (!/^\d+$/.test(parsed['max-tasks']) || Number(parsed['max-tasks']) < 1) {
      throw new Refusal(`${NAME}: --max-tasks must be a positive integer\n\n${USAGE}`, 1);
    }
    maxTasks = Number(parsed['max-tasks']);
  }
  // The cap is also a limit on this process: at some point "read the whole ledger" is not a request to hold it in memory.
  if (maxTasks > MAX_MAX_TASKS) {
    throw new Refusal(`${NAME}: --max-tasks may be at most ${MAX_MAX_TASKS}\n\n${USAGE}`, 1);
  }
  if (parsed.since !== undefined && parsed['window-days'] !== undefined) {
    throw new Refusal(`${NAME}: --since and --window-days bound the same window; give one\n\n${USAGE}`, 1);
  }
  let windowDays = null;
  let since = null;
  if (parsed['window-days'] !== undefined) {
    if (!DAYS.test(parsed['window-days'])) throw new Refusal(`${NAME}: --window-days must be a number of days\n\n${USAGE}`, 1);
    windowDays = Number(DAYS.exec(parsed['window-days'])[1]);
  } else if (parsed.since !== undefined) {
    const days = DAYS.exec(parsed.since);
    if (days) windowDays = Number(days[1]);
    else {
      since = normalizeIso(parsed.since);
      if (!since) throw new Refusal(`${NAME}: --since must be an ISO 8601 timestamp or a number of days\n\n${USAGE}`, 1);
    }
  }
  // A day count far beyond the ledger's own age is a typo, and `Date` answers one with a RangeError inside the read: bound it
  // here, where it is a usage error that names the flag.
  if (windowDays !== null && !(Number.isFinite(windowDays) && windowDays >= 0 && windowDays <= MAX_WINDOW_DAYS)) {
    throw new Refusal(`${NAME}: the window must be 0..${MAX_WINDOW_DAYS} days back\n\n${USAGE}`, 1);
  }
  const out = parsed.out ?? 'reflection-out';
  if (out === '-' && format !== 'json') throw new Refusal(`${NAME}: --out - writes JSON to stdout, so --format must be json\n\n${USAGE}`, 1);
  return { help: false, db: parsed.db, out, format, maxTasks, since, windowDays };
}

function resolveWindow(db, { since, windowDays }) {
  if (windowDays !== null && !(Number.isFinite(windowDays) && windowDays >= 0 && windowDays <= MAX_WINDOW_DAYS)) {
    throw new Refusal(`${NAME}: the window must be 0..${MAX_WINDOW_DAYS} days back`);
  }
  const newest = db.prepare('SELECT max(created_at) AS until FROM task_ledger').get()?.until ?? null;
  const until = typeof newest === 'string' ? normalizeIso(newest) : null;
  if (windowDays !== null) {
    if (!until) return { since: null, until: null, window_days: windowDays };
    return { since: new Date(Date.parse(until) - windowDays * DAY_MS).toISOString(), until, window_days: windowDays };
  }
  return { since: since ? normalizeIso(since) : null, until, window_days: null };
}

// ---------------------------------------------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------------------------------------------
export function classifyFailure(text) {
  if (!text) return null;
  for (const [id, anyOf, allOf] of COMPILED_RULES) {
    if (anyOf.some(pattern => pattern.test(text)) && allOf.every(pattern => pattern.test(text))) return id;
  }
  return FAILURE_FALLBACK;
}

function readProgress(db, ids, budget) {
  // `length(note)` is the only thing read from a note; the text itself is never selected. What it costs the budget is the
  // length, because computing it is what makes SQLite read the note.
  const rows = readRows(db, budget, 'task_progress', 'SELECT task_id, length(note) AS chars FROM task_progress WHERE task_id IN (?ids) ORDER BY task_id, seq', ids, row => row.chars);
  const byTask = new Map();
  for (const row of rows) {
    if (!byTask.has(row.task_id)) byTask.set(row.task_id, []);
    byTask.get(row.task_id).push(row.chars ?? 0);
  }
  return byTask;
}

function readInbox(db, ids, budget) {
  const rows = readRows(db, budget, 'task_inbox_items', 'SELECT task_id, kind, status, created_at, responded_at FROM task_inbox_items WHERE task_id IN (?ids) ORDER BY task_id, created_at, id', ids);
  const byTask = new Map();
  for (const row of rows) {
    if (!byTask.has(row.task_id)) byTask.set(row.task_id, []);
    byTask.get(row.task_id).push({ kind: row.kind, status: row.status, latency_s: secondsBetween(row.created_at, row.responded_at) });
  }
  return byTask;
}

function readWaits(db, ids, budget) {
  const rows = readRows(db, budget, 'task_child_waits', 'SELECT task_id, state, wake_seq, created_at, updated_at FROM task_child_waits WHERE task_id IN (?ids) ORDER BY task_id', ids);
  const byTask = new Map();
  for (const row of rows) {
    if (!byTask.has(row.task_id)) byTask.set(row.task_id, []);
    byTask.get(row.task_id).push({
      state: row.state,
      woken: row.wake_seq === null || row.wake_seq === undefined ? 0 : 1,
      latency_s: secondsBetween(row.created_at, row.updated_at),
    });
  }
  return byTask;
}

function readEvents(db, ids, budget) {
  const rows = readRows(db, budget, 'task_events', 'SELECT task_id, kind, count(*) AS events FROM task_events WHERE task_id IN (?ids) GROUP BY task_id, kind ORDER BY task_id, kind', ids);
  const byTask = new Map();
  for (const row of rows) {
    if (!byTask.has(row.task_id)) byTask.set(row.task_id, new Map());
    byTask.get(row.task_id).set(row.kind, row.events);
  }
  return byTask;
}

function readTurnUsage(db, turnIds, budget) {
  const usage = new Map();
  if (!tableExists(db, 'turns')) return usage;
  const ids = [...new Set(turnIds.filter(Boolean))];
  // The usage blob is the largest allowlisted value read from `turns`; its length is what it costs the budget. The model
  // transcript beside it is never selected.
  const rows = readRows(db, budget, 'turns', 'SELECT id, state, usage FROM turns WHERE id IN (?ids) ORDER BY id', ids, row => (typeof row.usage === 'string' ? row.usage.length : 0));
  for (const row of rows) {
    let input = null;
    let output = null;
    if (row.usage) {
      try {
        const parsed = JSON.parse(row.usage);
        if (parsed && typeof parsed === 'object') {
          // A count the ledger could not have written (negative, fractional, beyond a safe integer) is a null, not a number
          // that would end up in a percentile and a token total.
          input = Number.isSafeInteger(parsed.input) && parsed.input >= 0 ? parsed.input : null;
          output = Number.isSafeInteger(parsed.output) && parsed.output >= 0 ? parsed.output : null;
        }
      } catch { /* a usage blob this tool cannot read is a null, never a guess */ }
    }
    usage.set(row.id, {
      input,
      output,
      total: input !== null && output !== null ? input + output : null,
      turn_state: row.state ?? null,
    });
  }
  return usage;
}

// The parent/child edges that exist in the ledger: a child names its parent by session, and the parent Task carries that
// session. A parent_session_id that names a chat Conversation instead of a Task resolves to nothing and is counted, not
// dropped.
function readTree(db, ids, budget) {
  const children = readRows(
    db,
    budget,
    'task_ledger (children of emitted)',
    `SELECT p.id AS parent_id, c.id AS child_id, c.status, c.created_at, c.origin_turn_id
       FROM task_ledger p JOIN task_ledger c ON c.parent_session_id = p.task_session_id
      WHERE p.id IN (?ids)
      ORDER BY p.id, c.created_at, c.id`,
    ids,
  );
  const parents = readRows(
    db,
    budget,
    'task_ledger (parent of emitted)',
    `SELECT c.id AS child_id, p.id AS parent_id, p.status AS parent_status,
            (c.parent_session_id IS NOT NULL) AS has_parent_session
       FROM task_ledger c LEFT JOIN task_ledger p ON p.task_session_id = c.parent_session_id
      WHERE c.id IN (?ids)
      ORDER BY c.id`,
    ids,
  );
  const childrenByParent = new Map();
  for (const row of children) {
    if (!childrenByParent.has(row.parent_id)) childrenByParent.set(row.parent_id, []);
    childrenByParent.get(row.parent_id).push(row);
  }
  const parentByChild = new Map();
  for (const row of parents) if (row.parent_id) parentByChild.set(row.child_id, row.parent_id);
  return { childrenByParent, parentByChild, children, parents };
}

export function extract({ db: file, since = null, windowDays = null, maxTasks = DEFAULT_MAX_TASKS, generatedAt = new Date().toISOString() }) {
  const db = openReadOnly(file);
  try {
    return extractOn(db, { file, since, windowDays, maxTasks, generatedAt });
  } finally {
    db.close();
  }
}

// The reads of one run: every statement below runs inside a single read-only transaction, so the counts, the rows and the
// inventory all describe one state of the ledger. Exported for the test that proves the transaction wraps every read.
export function extractOn(db, { file, since, windowDays, maxTasks, generatedAt }) {
  return readSnapshot(db, () => extractInTransaction(db, { file, since, windowDays, maxTasks, generatedAt }));
}

function extractInTransaction(db, { file, since, windowDays, maxTasks, generatedAt }) {
  if (!Number.isInteger(maxTasks) || maxTasks < 1 || maxTasks > MAX_MAX_TASKS) {
    throw new Refusal(`${NAME}: refusing ${file}: --max-tasks may be 1..${MAX_MAX_TASKS} (read ${maxTasks})`);
  }
  for (const table of REQUIRED_TABLES) {
    if (!tableExists(db, table)) throw new Refusal(`${NAME}: refusing ${file}: required table ${table} is absent`);
  }
  // An absent optional table is not an error: the fields it would have filled stay null, and a smell that needs it says
  // so. `column_inventory.*.table_present` records which were there.

  const window = resolveWindow(db, { since, windowDays });
  const where = [];
  const params = [];
  if (window.since) {
    where.push('created_at >= ?');
    params.push(window.since);
  }
  if (window.until) {
    where.push('created_at <= ?');
    params.push(window.until);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const inWindow = db.prepare(`SELECT count(*) AS tasks FROM task_ledger ${clause}`).get(...params).tasks;
  const beforeWindow = window.since
    ? db.prepare('SELECT count(*) AS tasks FROM task_ledger WHERE created_at < ?').get(window.since).tasks
    : 0;

  // Newest first for the cap, then ascending for the artifact: a cap keeps the most recent Tasks, which is the window a
  // reader is asking about, and the emitted order is stable regardless.
  const rows = db.prepare(
    `SELECT id, blueprint_id, blueprint_revision, profile_snapshot, status, created_at, updated_at,
            finish_accepted_at, stop_confirmed_at, attempts, failure,
            (abort_reason IS NOT NULL AND length(abort_reason) > 0) AS has_abort_reason,
            abort_pending, stop_pending, handoff_evidence, review_snapshot, requires_pr,
            parent_session_id, task_session_id, origin_turn_id
       FROM task_ledger ${clause}
      ORDER BY created_at DESC, id DESC
      LIMIT ?`,
  ).all(...params, maxTasks);
  rows.sort((a, b) => (a.created_at === b.created_at ? (a.id < b.id ? -1 : 1) : (a.created_at < b.created_at ? -1 : 1)));
  const ids = rows.map(row => row.id);
  const emitted = rows.length;

  const budget = createBudget();
  const progress = tableExists(db, 'task_progress') ? readProgress(db, ids, budget) : new Map();
  const inbox = tableExists(db, 'task_inbox_items') ? readInbox(db, ids, budget) : new Map();
  const waits = tableExists(db, 'task_child_waits') ? readWaits(db, ids, budget) : new Map();
  const events = tableExists(db, 'task_events') ? readEvents(db, ids, budget) : new Map();
  const tree = readTree(db, ids, budget);
  const usage = readTurnUsage(db, [...rows.map(row => row.origin_turn_id), ...tree.children.map(child => child.origin_turn_id)], budget);

  const tasks = [];
  // Per-Task working values (flags, note lengths, raw latencies, tree edges). They stay in this map so that nothing the
  // artifact does not declare can reach `tasks[]`.
  const internals = new Map();
  for (const row of rows) {
    const { task, internals: own } = buildTask(row, { progress, inbox, waits, events, usage });
    tasks.push(task);
    internals.set(task.id, own);
  }
  for (const [childId, parentId] of tree.parentByChild) {
    if (internals.has(childId)) internals.get(childId).parent = parentId;
  }
  for (const [parentId, children] of tree.childrenByParent) {
    if (internals.has(parentId)) internals.get(parentId).children = children.length;
  }

  const counts = tableRowCounts(db);
  const capabilities = Object.fromEntries(OPTIONAL_TABLES.map(table => [table, tableExists(db, table)]));
  const reads = readReport(budget);
  const corpusTotals = corpus(tasks, internals, { emitted, inWindow, beforeWindow });
  const rollups = buildRollups(tasks, internals);
  const hierarchy = buildHierarchy({ tasks, tree, internals, usage });
  const smells = detectSmells({ tasks, tree, internals, usage, rollups, hierarchy, capabilities });
  const inventory = columnInventory(db);
  const readsTruncated = Object.values(reads).some(entry => entry.truncated);

  return {
    schema_version: SCHEMA_VERSION,
    generator: { name: NAME, version: 1, percentile_method: 'linear interpolation at position (n-1)*q on the sorted sample' },
    generated_at: generatedAt,
    window,
    truncation: {
      truncated: emitted < inWindow || beforeWindow > 0 || readsTruncated,
      max_tasks: maxTasks,
      tasks_in_ledger: counts.task_ledger ?? null,
      tasks_in_window: inWindow,
      tasks_emitted: emitted,
      tasks_dropped_by_cap: inWindow - emitted,
      tasks_before_window: beforeWindow,
      cap_keeps: 'the newest Tasks, then emitted in (created_at, id) ascending order',
      read_limits: { rows_per_table: READ_LIMITS.max_rows, chars_per_table: READ_LIMITS.max_chars, max_tasks: MAX_MAX_TASKS },
      // What the child reads actually got, per table: a `truncated: true` entry is a table this run stopped reading early,
      // so the fields that come from it describe the rows that were read and not the whole table.
      reads,
    },
    source: { file: basename(file), access: 'sqlite mode=ro, readOnly: true, PRAGMA query_only = 1' },
    failure_category_rules: {
      categories: FAILURE_CATEGORIES,
      fallback: FAILURE_FALLBACK,
      rules_in_order: FAILURE_RULES.map(([id, anyOf, allOf]) => ({ category: id, any_of_patterns: anyOf, all_of_patterns: allOf })),
      matching: 'case-insensitive regex, first matching rule wins; the raw failure string is never emitted',
    },
    table_row_counts: counts,
    corpus_totals: corpusTotals,
    percentiles: buildPercentiles(tasks, internals),
    rollups,
    hierarchy,
    smells,
    column_inventory: inventory,
    sample_limits: sampleLimits({ inventory, corpusTotals }),
    tasks,
  };
}

function buildTask(row, { progress, inbox, waits, events, usage }) {
  let profile = null;
  let profileModel = null;
  if (row.profile_snapshot) {
    try {
      const snapshot = JSON.parse(row.profile_snapshot);
      if (snapshot && typeof snapshot === 'object') {
        // The snapshot is a JSON document, so its fields are untyped until they are checked: an id that is an object, a
        // sentence or a page of text is not a profile id the ledger could have written, and it would otherwise reach a
        // rollup key and the Markdown table as row data.
        profile = ledgerId(snapshot.id, PROFILE_ID);
        profileModel = ledgerId(snapshot.model, MODEL_ID);
      }
    } catch { /* an unreadable snapshot leaves the profile null */ }
  }

  const ended = TASK_ENDED.includes(row.status);
  let finishedAt = null;
  let durationBasis = null;
  if (row.finish_accepted_at) {
    finishedAt = row.finish_accepted_at;
    durationBasis = 'finish_accepted_at';
  } else if (ended && row.stop_confirmed_at) {
    finishedAt = row.stop_confirmed_at;
    durationBasis = 'stop_confirmed_at';
  } else if (ended) {
    finishedAt = row.updated_at;
    durationBasis = 'updated_at';
  }

  const noteChars = progress.get(row.id) ?? [];
  const items = inbox.get(row.id) ?? [];
  const byKind = {};
  const byStatus = {};
  for (const item of items) {
    byKind[item.kind] = (byKind[item.kind] ?? 0) + 1;
    byStatus[item.status] = (byStatus[item.status] ?? 0) + 1;
  }
  const latencies = items.map(item => item.latency_s).filter(value => value !== null);
  const kindStatus = [...new Set(items.map(item => `${item.kind}\u0000${item.status}`))].sort().map(key => {
    const [kind, status] = key.split('\u0000');
    const matching = items.filter(item => item.kind === kind && item.status === status);
    return {
      kind,
      status,
      count: matching.length,
      latency_s_median: median(matching.map(item => item.latency_s).filter(value => value !== null)),
    };
  });

  const waitRows = waits.get(row.id) ?? [];
  const waitStates = {};
  for (const wait of waitRows) waitStates[wait.state] = (waitStates[wait.state] ?? 0) + 1;
  const wakeLatencies = waitRows.map(wait => wait.latency_s).filter(value => value !== null);

  const handoff = handoffFlags(row.handoff_evidence);
  const reviewSourceId = reviewSource(row.review_snapshot);
  if (reviewSourceId) {
    handoff.has_review = true;
    handoff.review_source_task_id = reviewSourceId;
  }

  const eventKinds = events.get(row.id) ?? new Map();
  const eventCount = sum([...eventKinds.values()]);
  const tokens = usage.get(row.origin_turn_id);
  const failureCategory = classifyFailure(row.failure);
  const abortReasonFlag = Number(row.has_abort_reason) === 1;
  const abortPending = Number(row.abort_pending) === 1;
  const stopPending = Number(row.stop_pending) === 1;

  const task = {
    id: row.id,
    blueprint: row.blueprint_id ?? null,
    blueprint_revision: row.blueprint_revision ?? null,
    profile,
    profile_model: profileModel,
    status: row.status,
    created_at: row.created_at,
    finished_at: finishedAt,
    duration_s: secondsBetween(row.created_at, finishedAt),
    duration_basis: durationBasis,
    attempts: row.attempts ?? null,
    turn_count: row.origin_turn_id ? 1 : 0,
    outcome_class: row.status === 'failed' ? `failed:${failureCategory ?? 'unclassified'}` : row.status,
    failure_category: failureCategory,
    aborted: abortReasonFlag || row.status === 'cancelled',
    progress: {
      notes: noteChars.length,
      chars_total: noteChars.length ? sum(noteChars) : 0,
      chars_median: median(noteChars),
      chars_min: noteChars.length ? lowest(noteChars) : null,
      chars_max: noteChars.length ? highest(noteChars) : null,
    },
    inbox: {
      total: items.length,
      by_kind: sortedKeys(byKind),
      by_status: sortedKeys(byStatus),
      by_kind_status: kindStatus,
      response_latency_s: latencies.length
        ? { n: latencies.length, median: median(latencies), min: round(lowest(latencies)), max: round(highest(latencies)) }
        : { n: 0, median: null, min: null, max: null },
    },
    child_waits: {
      count: waitRows.length,
      by_state: sortedKeys(waitStates),
      woken: sum(waitRows.map(wait => wait.woken)),
      wake_latency_s: wakeLatencies.length
        ? { n: wakeLatencies.length, median: median(wakeLatencies), max: round(highest(wakeLatencies)) }
        : { n: 0, median: null, max: null },
    },
    handoff,
    pr: { required: Number(row.requires_pr) === 1, opened: handoff.has_pull_request },
    tokens: {
      input: tokens?.input ?? null,
      output: tokens?.output ?? null,
      total: tokens?.total ?? null,
      basis: 'origin_turn',
      non_disjoint: true,
      turn_state: tokens?.turn_state ?? null,
    },
    events: { count: eventCount, by_kind: sortedKeys(Object.fromEntries(eventKinds)) },
  };

  // Working values the smell detectors need and the artifact does not declare: the scheduler flags, the raw note
  // lengths and latencies behind the per-Task medians, the origin turn the token totals are deduplicated by, and the tree
  // edges filled in once the tree is read.
  return {
    task,
    internals: {
      flags: { abort_pending: abortPending, stop_pending: stopPending, has_abort_reason: abortReasonFlag },
      noteChars,
      inboxLatencies: latencies,
      wakeLatencies,
      originTurn: row.origin_turn_id ?? null,
      parent: null,
      children: 0,
    },
  };
}

function handoffFlags(raw) {
  const handoff = {
    present: false,
    has_commit: false,
    has_base: false,
    has_branch: false,
    branch_has_task_prefix: false,
    has_handoff_remote: false,
    has_pull_request: false,
    pull_request_number: null,
    has_review: false,
    review_source_task_id: null,
  };
  if (!raw) return handoff;
  let evidence;
  try {
    evidence = JSON.parse(raw);
  } catch {
    return handoff;
  }
  if (!evidence || typeof evidence !== 'object') return handoff;
  handoff.present = true;
  handoff.has_commit = Boolean(evidence.commit);
  handoff.has_base = Boolean(evidence.base);
  handoff.has_branch = Boolean(evidence.branch);
  handoff.branch_has_task_prefix = typeof evidence.branch === 'string' && evidence.branch.startsWith('task/');
  handoff.has_handoff_remote = Boolean(evidence.handoff);
  const pull = evidence.pullRequest;
  // A string URL, in the ledger's own shape, is the only thing that is a pull request: `String()` on whatever the document
  // holds threw on an object without a primitive value, and a number or an object there was recorded as an opened PR.
  if (pull && typeof pull === 'object' && typeof pull.url === 'string' && PR_URL.test(pull.url)) {
    handoff.has_pull_request = true;
    const number = PULL_NUMBER.exec(pull.url);
    if (number) handoff.pull_request_number = Number(number[1]);
  }
  const review = evidence.review;
  if (review && typeof review === 'object') {
    handoff.has_review = true;
    handoff.review_source_task_id = ledgerId(review.sourceTaskId, TASK_ID);
  }
  return handoff;
}

// A structured field is taken only if it is a string in the shape the ledger writes; anything else is `null`, so a value
// that is not an id cannot become one in the artifact.
function ledgerId(value, shape) {
  return typeof value === 'string' && value.length <= 128 && shape.test(value) ? value : null;
}
// A review edge recorded on the task_ledger row rather than in the handoff evidence (the row a review Task writes).
function reviewSource(raw) {
  if (!raw) return null;
  try {
    const snapshot = JSON.parse(raw);
    return snapshot && typeof snapshot === 'object' ? ledgerId(snapshot.sourceTaskId, TASK_ID) : null;
  } catch {
    return null;
  }
}

// Usage is recorded on the origin turn, and a Task one Task created inherits its creator's origin turn - `src/task-store.mjs`
// makes that a ledger fact. Summing the per-Task attribution therefore counts one turn once per Task it spawned: a parent
// and the two children of its single 100-token turn sum to 300. A corpus total is instead a sum over distinct origin turns,
// so it measures the work and not the number of Tasks that inherited it.
function turnTotals(tasks, internals, field) {
  const seen = new Set();
  let total = 0;
  let turns = 0;
  for (const task of tasks) {
    const turn = internals.get(task.id)?.originTurn ?? null;
    if (!turn || seen.has(turn)) continue;
    seen.add(turn);
    const value = task.tokens[field];
    if (value === null || value === undefined) continue;
    total += value;
    turns += 1;
  }
  return { total, turns };
}

function corpus(tasks, internals, { emitted, inWindow, beforeWindow }) {
  const status = {};
  const blueprint = {};
  const profile = {};
  const outcome = {};
  const failures = {};
  for (const task of tasks) {
    status[task.status] = (status[task.status] ?? 0) + 1;
    blueprint[task.blueprint ?? 'none'] = (blueprint[task.blueprint ?? 'none'] ?? 0) + 1;
    profile[task.profile ?? 'none'] = (profile[task.profile ?? 'none'] ?? 0) + 1;
    outcome[task.outcome_class] = (outcome[task.outcome_class] ?? 0) + 1;
    if (task.failure_category) failures[task.failure_category] = (failures[task.failure_category] ?? 0) + 1;
  }
  const count = predicate => tasks.filter(predicate).length;
  const input = turnTotals(tasks, internals, 'input');
  const output = turnTotals(tasks, internals, 'output');
  return {
    tasks_emitted: emitted,
    tasks_in_window: inWindow,
    tasks_before_window: beforeWindow,
    tasks_by_status: sortedKeys(status),
    tasks_by_blueprint: sortedKeys(blueprint),
    tasks_by_profile: sortedKeys(profile),
    tasks_by_outcome_class: sortedKeys(outcome),
    tasks_by_failure_category: sortedKeys(failures),
    tasks_done: status.done ?? 0,
    tasks_failed: status.failed ?? 0,
    tasks_cancelled: status.cancelled ?? 0,
    tasks_open: count(task => OPEN_STATUSES.includes(task.status)),
    tasks_with_progress: count(task => task.progress.notes > 0),
    tasks_with_inbox: count(task => task.inbox.total > 0),
    tasks_with_child_waits: count(task => task.child_waits.count > 0),
    tasks_with_children: tasks.filter(task => internals.get(task.id).children > 0).length,
    tasks_with_parent: tasks.filter(task => Boolean(internals.get(task.id).parent)).length,
    tasks_with_handoff_evidence: count(task => task.handoff.present),
    tasks_with_branch: count(task => task.handoff.has_branch),
    tasks_with_pull_request: count(task => task.handoff.has_pull_request),
    tasks_with_review_snapshot: count(task => task.handoff.has_review),
    tasks_requiring_pr: count(task => task.pr.required),
    tasks_requiring_pr_without_pr: count(task => task.pr.required && !task.pr.opened),
    tasks_with_tokens: count(task => task.tokens.total !== null),
    attempts_total: sum(tasks.map(task => task.attempts ?? 0)),
    progress_notes_total: sum(tasks.map(task => task.progress.notes)),
    progress_chars_total: sum(tasks.map(task => task.progress.chars_total)),
    inbox_items_total: sum(tasks.map(task => task.inbox.total)),
    tasks_with_inbox_response_latency: count(task => task.inbox.response_latency_s.n > 0),
    child_waits_total: sum(tasks.map(task => task.child_waits.count)),
    child_waits_woken: sum(tasks.map(task => task.child_waits.woken)),
    events_total: sum(tasks.map(task => task.events.count)),
    // Token totals are per distinct origin turn, not per Task: see `turnTotals`.
    origin_turns_with_usage: Math.max(input.turns, output.turns),
    tokens_input_total: input.total,
    tokens_output_total: output.total,
  };
}

function buildPercentiles(tasks, internals) {
  const flat = key => tasks.flatMap(task => internals.get(task.id)[key]);
  return {
    task_duration_s: stats(tasks.map(task => task.duration_s)),
    attempts_per_task: stats(tasks.map(task => task.attempts)),
    turns_per_task: stats(tasks.map(task => task.turn_count)),
    tokens_per_task_total: stats(tasks.map(task => task.tokens.total)),
    tokens_per_task_input: stats(tasks.map(task => task.tokens.input)),
    tokens_per_task_output: stats(tasks.map(task => task.tokens.output)),
    progress_notes_per_task: stats(tasks.map(task => task.progress.notes)),
    progress_note_chars: stats(flat('noteChars')),
    inbox_response_latency_s: stats(flat('inboxLatencies')),
    child_wait_latency_s: stats(flat('wakeLatencies')),
  };
}

function buildRollups(tasks, internals) {
  const group = keyOf => {
    const groups = new Map();
    for (const task of tasks) {
      const key = keyOf(task);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(task);
    }
    return [...groups.entries()]
      .sort(([a], [b]) => (a === b ? 0 : a === null ? 1 : b === null ? -1 : a < b ? -1 : 1))
      .map(([key, group]) => {
        const status = {};
        for (const task of group) status[task.status] = (status[task.status] ?? 0) + 1;
        const durations = group.map(task => task.duration_s).filter(value => value !== null);
        // A group's token total is a sum over the distinct origin turns of its Tasks, the way the corpus total is: a turn
        // two Tasks in the group inherited is counted once, and a turn shared across two groups is counted in each.
        const input = turnTotals(group, internals, 'input');
        const output = turnTotals(group, internals, 'output');
        return {
          key,
          tasks: group.length,
          by_status: sortedKeys(status),
          failed: status.failed ?? 0,
          cancelled: status.cancelled ?? 0,
          failure_share: share(status.failed ?? 0, group.length),
          duration_s: { n: durations.length, p50: percentile(durations, 0.5), p90: percentile(durations, 0.9) },
          tokens_input_total: input.total,
          tokens_output_total: output.total,
          origin_turns_with_usage: Math.max(input.turns, output.turns),
          tokens_available_tasks: group.filter(task => task.tokens.total !== null).length,
          progress_notes_median: median(group.map(task => task.progress.notes)),
          tasks_with_pull_request: group.filter(task => task.handoff.has_pull_request).length,
          tasks_with_inbox: group.filter(task => task.inbox.total > 0).length,
        };
      });
  };
  return {
    by_blueprint: group(task => task.blueprint),
    by_profile: group(task => task.profile),
    by_status: group(task => task.status),
    by_failure_category: group(task => task.failure_category),
  };
}

// One level of the tree in each direction: the parent of an emitted Task, and the children of an emitted Task. Going
// deeper would rest on rows outside the cap, which this artifact never does.
function buildHierarchy({ tasks, tree, internals, usage }) {
  const parents = [];
  for (const task of tasks) {
    const children = tree.childrenByParent.get(task.id) ?? [];
    if (!children.length) continue;
    const childStatus = {};
    for (const child of children) childStatus[child.status] = (childStatus[child.status] ?? 0) + 1;
    const created = children.map(child => Date.parse(child.created_at)).filter(value => !Number.isNaN(value));
    const gaps = created.slice(1).map((value, index) => round((value - created[index]) / 1000));
    const durations = gaps.length ? [lowest(gaps), percentile(gaps, 0.5), percentile(gaps, 0.9), highest(gaps)] : [];
    parents.push({
      task: task.id,
      blueprint: task.blueprint,
      status: task.status,
      children: children.length,
      child_status: sortedKeys(childStatus),
      spawn_gaps_s: { n: gaps.length, p50: gaps.length ? durations[1] : null, p90: gaps.length ? durations[2] : null, max: gaps.length ? durations[3] : null },
      children_open_after_parent_terminal: TASK_ENDED.includes(task.status)
        ? children.filter(child => OPEN_STATUSES.includes(child.status)).length
        : null,
    });
  }
  const childStatus = {};
  for (const child of tree.children) childStatus[child.status] = (childStatus[child.status] ?? 0) + 1;
  // Both sides of the cost share are the emitted population. Counting every child of an emitted parent against the input
  // of the emitted Tasks alone made the share a ratio of two different sets - at `--max-tasks 1` a parent whose children
  // were dropped by the cap produced a share above 1. The child figure is therefore the input of the origin turns that
  // belong to both sets, which is what makes the share a share. And a child inherits its creator's origin turn, so what it
  // "costs" here is that turn's usage attributed to it, not its own execution: `child_execution_tokens` stays null.
  const emittedChildren = tree.children.filter(child => internals.has(child.child_id));
  const emittedTaskTurns = new Set(tasks.map(task => internals.get(task.id).originTurn).filter(Boolean));
  const childTurns = [...new Set(emittedChildren.map(child => child.origin_turn_id).filter(Boolean))].filter(turn => emittedTaskTurns.has(turn));
  const childInput = sum(childTurns.map(turn => usage.get(turn)?.input ?? 0));
  const taskInput = turnTotals(tasks, internals, 'input').total;
  // A parent_session_id that names a chat Conversation instead of a Task: it is counted, never dropped, and never
  // guessed at.
  const unresolved = tree.parents.filter(row => Number(row.has_parent_session) === 1 && !row.parent_id).length;
  return {
    tasks_with_parent: tasks.filter(task => internals.get(task.id).parent).length,
    unresolved_parent_sessions: unresolved,
    parent_tasks: parents.length,
    child_tasks: tree.children.length,
    child_tasks_emitted: emittedChildren.length,
    child_status: sortedKeys(childStatus),
    child_input_tokens: childInput,
    task_input_tokens: taskInput,
    child_token_share: share(childInput, taskInput),
    child_execution_tokens: null,
    child_execution_tokens_unavailable: 'a child created by another Task inherits that Task\'s origin turn, so the child has no usage of its own in the ledger; the child figure here is the origin turn\'s tokens attributed to the child',
    basis: 'parent_session_id -> task_ledger.task_session_id, one level; a parent_session_id that names a chat Conversation resolves to no Task and is counted in unresolved_parent_sessions; the cost share is over emitted Tasks and emitted children only, each turn counted once',
    parents,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The smell catalogue. Each kind is one object: `window_count` plus the tasks it rests on when the ledger columns can
// answer it, or `window_count: null` with `not_computable` when the detector needs transcript rows this tool never reads.
// `docs/tasks/reflection.md#smells` is the reader-facing catalogue.
// ---------------------------------------------------------------------------------------------------------------
const notComputable = (kind, reason) => ({
  kind,
  computed: false,
  severity: null,
  window_count: null,
  count_basis: null,
  window_share: null,
  task_role: null,
  detector: null,
  basis: null,
  tasks: null,
  evidence: null,
  not_computable: reason,
});

const computed = (kind, { severity, count, countBasis = 'tasks', taskRole = 'subject', detector, basis, tasks = [], evidence = null, unavailable = null }) => ({
  kind,
  computed: true,
  severity: count > 0 ? severity : 'none',
  window_count: count,
  count_basis: countBasis,
  window_share: null, // filled by the caller, which knows the window denominator
  task_role: taskRole,
  detector,
  basis,
  tasks: tasks.slice(0, MAX_SMELL_TASKS).map(({ task, metrics }) => ({ task, metrics })),
  tasks_truncated: tasks.length > MAX_SMELL_TASKS,
  evidence,
  not_computable: null,
  ...(unavailable ? { not_computable_parts: unavailable } : {}),
});

const TRANSCRIPT_TOOLS = 'the detector needs per-task tool-result rows (tool name, isError, argument hash) from the transcript; the allowlisted ledger columns carry no tool-call rows, and turns.tools is excluded as a payload';

export function detectSmells({ tasks, tree, internals, usage, rollups, hierarchy, capabilities = {} }) {
  const windowTasks = tasks.length;
  const ended = task => TASK_ENDED.includes(task.status);
  const smells = [];
  const push = smell => {
    if (smell.computed) smell.window_share = share(smell.window_count, windowTasks);
    smells.push(smell);
  };

  // -- finish_churn: needs the finish tool's refusals, which live in the transcript.
  push(notComputable('finish_churn', TRANSCRIPT_TOOLS));

  // -- tool_loop: needs the same rows plus an argument hash.
  push(notComputable('tool_loop', TRANSCRIPT_TOOLS));

  // -- tool_error: an error rate per tool is a transcript fact.
  push(notComputable('tool_error', TRANSCRIPT_TOOLS));

  // -- provider_failure: provider-side incidents only. A failure category says what kind of failure it was, and
  // `missing_finish`, `review_no_go`, `gate_failed`, `ambiguous_scope`, `tool_error` and `other` are failures of the Task or
  // of its review, not provider incidents: counting every failed Task here reported one Task that never called finish as one
  // provider incident. Those failures stay in `corpus_totals.tasks_by_failure_category` and in the `by_failure_category`
  // rollup, so nothing is lost by keeping this smell to its own categories.
  const providerFailures = tasks.filter(task => task.status === 'failed' && PROVIDER_FAILURE_CATEGORIES.includes(task.failure_category));
  const failed = tasks.filter(task => task.status === 'failed');
  const providerShare = share(providerFailures.length, windowTasks);
  push(computed('provider_failure', {
    severity: (providerShare ?? 0) >= 0.1 ? 'high' : 'medium',
    count: providerFailures.length,
    detector: `failed Tasks whose failure category is a provider category (${PROVIDER_FAILURE_CATEGORIES.join(', ')}); high at >= 10% of window Tasks`,
    basis: 'task_ledger.status and the failure category derived from task_ledger.failure (a Task-level count: per-generation stop reasons are not a ledger column); every other failure category is outside this smell and stays in the by_failure_category rollup',
    tasks: providerFailures.map(task => ({ task: task.id, metrics: { failure_category: task.failure_category, duration_s: task.duration_s, tokens_input: task.tokens.input } })),
    evidence: {
      provider_failure_share: providerShare,
      provider_categories: PROVIDER_FAILURE_CATEGORIES,
      by_category: sortedKeys(providerFailures.reduce((map, task) => ({ ...map, [task.failure_category]: (map[task.failure_category] ?? 0) + 1 }), {})),
      failed_tasks_in_window: failed.length,
      failed_tasks_outside_provider_categories: failed.length - providerFailures.length,
    },
    unavailable: [{ part: 'generation_stop_reason', reason: '`turns.pi_turn` holds the model transcript and is excluded; a per-generation failure class is unavailable' }],
  }));

  // -- handoff_gap: PR required and none opened.
  const gap = tasks.filter(task => task.pr.required && !task.pr.opened);
  push(computed('handoff_gap', {
    severity: gap.length >= 3 ? 'high' : 'medium',
    count: gap.length,
    detector: 'task_ledger.requires_pr = 1 with no pullRequest in handoff_evidence; high at >= 3 Tasks',
    basis: 'task_ledger.requires_pr and handoff_evidence (presence of a pull-request URL and its number only)',
    tasks: gap.map(task => ({ task: task.id, metrics: { status: task.status, blueprint: task.blueprint, has_commit: task.handoff.has_commit, has_branch: task.handoff.has_branch } })),
    evidence: { tasks_requiring_pr: tasks.filter(task => task.pr.required).length, tasks_requiring_pr_without_pr: gap.length },
  }));

  // -- stall: the half that needs no transcript is a `done` Task with no progress note and a long duration.
  const doneDurations = tasks.filter(task => task.status === 'done' && task.duration_s !== null).map(task => task.duration_s);
  const doneP90 = percentile(doneDurations, 0.9);
  const stalled = doneP90 === null ? [] : tasks.filter(task => task.status === 'done' && task.progress.notes === 0 && task.duration_s !== null && task.duration_s > doneP90);
  push(computed('stall', {
    severity: stalled.length >= 10 ? 'high' : 'medium',
    count: stalled.length,
    detector: 'a `done` Task with zero progress notes and a duration above the p90 of done durations; high at >= 10',
    basis: 'task_ledger.status, task_progress lengths and the derived duration',
    tasks: stalled.map(task => ({ task: task.id, metrics: { duration_s: task.duration_s, blueprint: task.blueprint } })),
    evidence: { done_p90_duration_s: doneP90 },
    unavailable: [{ part: 'transcript_entry_gap', reason: 'the longest gap between consecutive transcript entries is a transcript measurement; entry rows are not read' }],
  }));

  // -- expensive_failure: failed or cancelled work in the top decile of input tokens.
  const withTokens = tasks.filter(task => task.tokens.input !== null);
  const inputP90 = percentile(withTokens.map(task => task.tokens.input), 0.9);
  const expensiveSet = inputP90 === null ? [] : withTokens.filter(task => task.tokens.input >= inputP90 && task.tokens.input > 0);
  const expensiveFailed = expensiveSet.filter(task => task.status === 'failed' || task.status === 'cancelled');
  const failedTokens = sum(tasks.filter(task => task.status === 'failed' || task.status === 'cancelled').map(task => task.tokens.input ?? 0));
  const allTokens = sum(withTokens.map(task => task.tokens.input));
  const failedTokenShare = share(failedTokens, allTokens);
  push(computed('expensive_failure', {
    severity: (failedTokenShare ?? 0) >= 0.2 ? 'high' : expensiveFailed.length ? 'medium' : 'none',
    count: expensiveFailed.length,
    detector: 'failed or cancelled Tasks in the top decile of origin-turn input tokens; high when >= 20% of the window input tokens are in failed or cancelled work',
    basis: 'tasks[].tokens (origin-turn usage; non-disjoint when one turn fanned out several Tasks)',
    tasks: expensiveFailed.map(task => ({ task: task.id, metrics: { status: task.status, failure_category: task.failure_category, tokens_input: task.tokens.input } })),
    evidence: { failed_or_cancelled_input_tokens: failedTokens, window_input_tokens: allTokens, failed_input_share: failedTokenShare, top_decile_threshold: inputP90 },
  }));

  // -- duplicate_work: needs the Task title, which the allowlist excludes even as a hash.
  push(notComputable('duplicate_work', 'the detector normalises `task_ledger.title` and hashes it; this tool does not select task text, not even to hash it'));

  // -- finish_missing: a failed Task whose failure reads as a Task that never called finish.
  const missingFinish = tasks.filter(task => task.failure_category === 'missing_finish');
  push(computed('finish_missing', {
    severity: 'high',
    count: missingFinish.length,
    detector: 'a failed Task whose failure maps to the `missing_finish` category; high at >= 1',
    basis: 'task_ledger.status and the failure category (the corrective-turn message is matched in memory and never emitted)',
    tasks: missingFinish.map(task => ({ task: task.id, metrics: { duration_s: task.duration_s, tokens_input: task.tokens.input, has_handoff: task.handoff.present } })),
  }));

  // -- wait_stall: a child wait that never woke, or woke after an hour.
  const waitStalls = tasks.filter(task => task.child_waits.count > 0
    && (task.child_waits.woken < task.child_waits.count || (task.child_waits.wake_latency_s.max ?? 0) > 3600));
  if (capabilities.task_child_waits === false) push(notComputable('wait_stall', 'the table task_child_waits is absent from this database, so a wait cannot be measured — zero rows read is not zero waits'));
  else push(computed('wait_stall', {
    severity: 'medium',
    count: waitStalls.length,
    detector: 'a Task with a task_child_waits row that was never woken, or whose wake latency exceeds 1 h',
    basis: 'task_child_waits.state, wake_seq presence and created_at -> updated_at',
    tasks: waitStalls.map(task => ({ task: task.id, metrics: { waits: task.child_waits.count, woken: task.child_waits.woken, wake_latency_max_s: task.child_waits.wake_latency_s.max } })),
  }));

  // -- abort_debt: a terminal Task that still owes an abort or a stop.
  const abortDebt = tasks.filter(task => ended(task) && (internals.get(task.id).flags.abort_pending || internals.get(task.id).flags.stop_pending));
  push(computed('abort_debt', {
    severity: 'high',
    count: abortDebt.length,
    detector: 'abort_pending = 1 or stop_pending = 1 on a terminal Task; high at >= 1',
    basis: 'task_ledger.abort_pending and task_ledger.stop_pending',
    tasks: abortDebt.map(task => ({ task: task.id, metrics: { status: task.status, abort_pending: internals.get(task.id).flags.abort_pending ? 1 : 0, stop_pending: internals.get(task.id).flags.stop_pending ? 1 : 0 } })),
  }));

  // -- fanout_failure: a parent whose children fail.
  const fanout = [];
  for (const parent of hierarchy.parents) {
    const children = tree.childrenByParent.get(parent.task) ?? [];
    const failedChildren = children.filter(child => child.status === 'failed').length;
    const childShare = share(failedChildren, children.length) ?? 0;
    if (failedChildren >= 3 || (failedChildren > 0 && childShare >= 0.2)) {
      fanout.push({ task: parent.task, metrics: { children: children.length, failed_children: failedChildren, child_failure_share: round(childShare) } });
    }
  }
  push(computed('fanout_failure', {
    severity: 'high',
    count: fanout.length,
    countBasis: 'parents',
    taskRole: 'parent',
    detector: 'a parent Task with >= 3 failed children, or a child failure share >= 20%; high for every affected parent',
    basis: 'child task_ledger.status resolved through parent_session_id -> task_session_id',
    tasks: fanout,
    evidence: { child_tasks: hierarchy.child_tasks, child_status: hierarchy.child_status },
  }));

  // -- serialized_fanout: a parent that delegated one child at a time.
  const longGaps = [];
  for (const parent of hierarchy.parents) {
    const children = tree.childrenByParent.get(parent.task) ?? [];
    if (children.length < 2) continue;
    const created = children.map(child => Date.parse(child.created_at)).filter(value => !Number.isNaN(value)).sort((a, b) => a - b);
    const gaps = created.slice(1).map((value, index) => (value - created[index]) / 1000);
    if (!gaps.length) continue;
    const mid = percentile(gaps, 0.5) ?? 0;
    if (mid > 600 && children.length >= 5) {
      longGaps.push({ task: parent.task, metrics: { children: children.length, gap_median_s: round(mid), gaps_over_10m: gaps.filter(gap => gap > 600).length } });
    }
  }
  push(computed('serialized_fanout', {
    severity: 'high',
    count: longGaps.length,
    countBasis: 'parents',
    taskRole: 'parent',
    detector: 'a parent with >= 5 children whose median gap between child creations exceeds 10 min; high for every such parent',
    basis: 'task_ledger.created_at of the children (the row that records the child). The design measures the parent\'s create_task entries, which are transcript rows this tool does not read',
    tasks: longGaps,
  }));

  // -- coordination_latency: the same gaps, counted the other way.
  const coordination = [];
  for (const parent of hierarchy.parents) {
    const children = tree.childrenByParent.get(parent.task) ?? [];
    if (children.length < 2) continue;
    const created = children.map(child => Date.parse(child.created_at)).filter(value => !Number.isNaN(value)).sort((a, b) => a - b);
    const gaps = created.slice(1).map((value, index) => (value - created[index]) / 1000);
    const long = gaps.filter(gap => gap > 1800);
    if (long.length >= 3) coordination.push({ task: parent.task, metrics: { children: children.length, gaps_over_30m: long.length, gap_max_s: round(highest(gaps)) } });
  }
  push(computed('coordination_latency', {
    severity: coordination.length >= 3 ? 'high' : 'medium',
    count: coordination.length,
    countBasis: 'parents',
    taskRole: 'parent',
    detector: 'a parent with >= 3 gaps over 30 min between child creations; high at >= 3 affected parents',
    basis: 'task_ledger.created_at of the children, as for serialized_fanout',
    tasks: coordination,
    evidence: { affected_parents: coordination.length },
  }));

  // -- review_pingpong: the same Task reviewed more than once, or reviews that fail.
  const reviewsBySource = new Map();
  let reviewEdges = 0;
  let reviewFailures = 0;
  for (const task of tasks) {
    const source = task.handoff.review_source_task_id;
    if (!source) continue;
    reviewEdges += 1;
    if (task.status === 'failed') reviewFailures += 1;
    if (!reviewsBySource.has(source)) reviewsBySource.set(source, { reviews: 0, failed: 0 });
    const entry = reviewsBySource.get(source);
    entry.reviews += 1;
    if (task.status === 'failed') entry.failed += 1;
  }
  const repeated = [...reviewsBySource.entries()].filter(([, entry]) => entry.reviews >= 2).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const reviewFailureShare = share(reviewFailures, reviewEdges);
  push(computed('review_pingpong', {
    severity: repeated.length >= 3 || (reviewFailureShare ?? 0) >= 0.25 ? 'high' : repeated.length || reviewFailures ? 'medium' : 'none',
    count: repeated.length,
    countBasis: 'tasks',
    taskRole: 'reviewed',
    detector: 'a Task reviewed >= 2 times, or >= 25% of reviews failed; high at >= 3 repeated sources or >= 25% review failure',
    basis: 'handoff_evidence.review.sourceTaskId and review_snapshot.sourceTaskId (Task ids only); reviews of Tasks outside this window still count as a review of that source',
    tasks: repeated.map(([source, entry]) => ({ task: source, metrics: { reviews: entry.reviews, failed: entry.failed } })),
    evidence: { review_edges: reviewEdges, reviewed_sources: reviewsBySource.size, repeated_sources: repeated.length, review_failures: reviewFailures, review_failure_share: reviewFailureShare },
  }));

  // -- review_attrition: a blueprint whose failures cross a quarter.
  const attritionRows = rollups.by_blueprint.filter(row => row.key !== null && row.tasks >= 4 && (row.failure_share ?? 0) >= 0.25);
  const attritionTasks = tasks.filter(task => attritionRows.some(row => row.key === task.blueprint) && task.status === 'failed');
  push(computed('review_attrition', {
    severity: 'high',
    count: attritionTasks.length,
    detector: 'a blueprint with >= 4 Tasks in the window and a failed share >= 25%; high for every such blueprint',
    basis: 'the by_blueprint rollup (task_ledger.status); profile attrition is the same number read from the by_profile rollup',
    tasks: attritionTasks.map(task => ({ task: task.id, metrics: { blueprint: task.blueprint, profile: task.profile, failure_category: task.failure_category } })),
    evidence: { blueprints: attritionRows.map(row => ({ blueprint: row.key, tasks: row.tasks, failed: row.failed, failure_share: row.failure_share })) },
  }));

  // -- handoff_missing: the design keys half of it on which blueprints expect a handoff, which is not a column.
  push(notComputable('handoff_missing', 'the detector keys on which blueprints expect a handoff (a blueprint allowlist that is not a ledger column); its two column-visible halves are reported as handoff_gap (PR required, none opened) and orphan_child (a child still open after its parent finished)'));

  // -- orphan_child: a child still open after its parent reached a terminal state.
  const orphans = [];
  for (const parent of hierarchy.parents) {
    if (!TASK_ENDED.includes(parent.status)) continue;
    for (const child of tree.childrenByParent.get(parent.task) ?? []) {
      if (OPEN_STATUSES.includes(child.status)) orphans.push({ task: child.child_id, metrics: { parent_task_id: parent.task, status: child.status } });
    }
  }
  push(computed('orphan_child', {
    severity: 'high',
    count: orphans.length,
    countBasis: 'children',
    taskRole: 'child',
    detector: 'a child still queued, running or waiting after its parent reached a terminal state; high at >= 1',
    basis: 'child task_ledger.status against the parent Task resolved through parent_session_id',
    tasks: orphans,
  }));

  // -- duplicate_child: two children with the same normalised title.
  push(notComputable('duplicate_child', 'the detector normalises child titles and hashes them; this tool does not select task text, not even to hash it'));

  // -- context_gap: a child whose first tool call was post_inbox.
  push(notComputable('context_gap', 'the detector reads the first tool call of each child from the transcript; no ledger column records a child\'s tool calls'));

  // -- child_cost_share: a metric, not a fault. Its two sides are the same population - emitted children over emitted
  // Tasks - and each origin turn is counted once, because a child inherits its creator's turn (see `buildHierarchy`).
  push({
    ...computed('child_cost_share', {
      severity: 'info',
      count: hierarchy.child_tasks_emitted,
      countBasis: 'children',
      taskRole: 'child',
      detector: 'input tokens of the origin turns of the emitted children, divided by the input tokens of the origin turns of the emitted Tasks',
      basis: 'origin-turn usage of the children of the emitted parents that are themselves emitted (a turn two Tasks inherited is counted once; not child execution cost)',
      tasks: tree.children.filter(child => internals.has(child.child_id)).map(child => ({ task: child.child_id, metrics: { parent_task_id: child.parent_id, status: child.status } })),
      evidence: {
        child_input_tokens: hierarchy.child_input_tokens,
        task_input_tokens: hierarchy.task_input_tokens,
        child_token_share: hierarchy.child_token_share,
        child_tasks_emitted: hierarchy.child_tasks_emitted,
        child_tasks: hierarchy.child_tasks,
        unsampled_children: hierarchy.child_tasks - hierarchy.child_tasks_emitted,
      },
      unavailable: [{ part: 'child_execution_tokens', reason: hierarchy.child_execution_tokens_unavailable }],
    }),
    metric: true,
  });

  return smells.sort((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0));
}

function sampleLimits({ inventory, corpusTotals }) {
  return {
    window_end_basis: 'max(task_ledger.created_at); never the wall clock',
    duration_basis_order: ['finish_accepted_at', 'stop_confirmed_at', 'updated_at'],
    turn_count_basis: 'task_ledger.origin_turn_id: one origin turn per Task and no per-task turn history, so turn_count is 1 by construction',
    tokens_basis: 'turns.usage of the Task origin turn; when one turn fanned out several Tasks the same usage is attributed to each, so per-task sums are not disjoint',
    attempts_basis: 'task_ledger.attempts; the column is 0 on every row this ledger writes, so a retry count is unavailable',
    progress_basis: 'task_progress: note count and length(note) only',
    inbox_latency_basis: 'responded_at - created_at for items with both',
    child_wait_basis: 'task_child_waits: state, wake_seq presence, created_at -> updated_at',
    smell_inputs: 'ledger columns and child rows resolved through parent_session_id; no transcript rows, so a detector that needs them reports not_computable',
    smell_share_denominator: 'tasks_in_window (tasks_emitted after a cap)',
    capabilities: {
      task_progress: inventory.task_progress?.table_present ?? false,
      task_inbox_items: inventory.task_inbox_items?.table_present ?? false,
      task_child_waits: inventory.task_child_waits?.table_present ?? false,
      turns: inventory.turns?.table_present ?? false,
      task_events: inventory.task_events?.table_present ?? false,
    },
    tasks_with_tokens: corpusTotals.tasks_with_tokens,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------------------------------------------
// Every interpolated value is a number, an enum id, a table or column name, or a Task id. Most of them come from a column
// this tool wrote itself, but a few - a status, a blueprint id, a column name, a profile id, a review's Task id, the
// source file name - came out of a row, a database schema or a path, so at render time they are still data: a control
// character or a newline becomes a space, and a `|` is escaped, so no value can open a table cell it was not given or
// start a line of its own.
//
// The backslash is escaped *before* the pipe, and that order is the whole point: GFM delimits a cell at a `|` preceded by
// an even number of backslashes (a `|` is escaped only by an odd run), so escaping the pipe alone turned a value `a\|b`
// into `a\\|b` - one cell too many - and a name carrying a `\` could add a column to every row it appeared in.
const escapeBackslashes = text => text.replaceAll('\\', '\\\\');
const escapeCell = value => escapeBackslashes(String(value).replace(/[\u0000-\u001f\u007f]+/g, ' ')).replaceAll('|', '\\|');
const cell = value => (value === null || value === undefined ? '-' : escapeCell(value));
// A code span: the same rule (a `|` still ends a table cell inside a code span, so it is escaped there too, and a
// backslash before it is doubled with it), and a backtick becomes an apostrophe instead of closing the span.
const code = value => `\`${escapeBackslashes(String(value).replace(/[`\u0000-\u001f\u007f]+/g, "'")).replaceAll('|', '\\|')}\``;
// A `key=value` map rendered as one line (a status map, a child-status map). Both sides are row data, so both go through
// `cell()`: a status or a column name carrying a newline used to start a line of its own - and a `#` there opened a
// heading - because these maps were joined raw.
const pairs = map => Object.entries(map).map(([key, value]) => `${cell(key)}=${cell(value)}`).join(', ') || '-';

export function renderMarkdown(dataset) {
  const lines = [];
  const add = line => lines.push(line);
  const c = dataset.corpus_totals;
  const window = dataset.window;

  add('# Reflection dataset');
  add('');
  add(`Generated by \`${NAME}\` at \`${cell(dataset.generated_at)}\` from ${code(dataset.source.file)} (read-only).`);
  add('');
  add('Structural and aggregate data only: no Task input, turn input or output, finish summary, Inbox body, preview, prompt or failure string is included. A failure is reduced to a bounded category id before it is written.');
  add('');
  add('## Window and truncation');
  add('');
  add('| field | value |');
  add('|---|---|');
  add(`| since | ${cell(window.since)} |`);
  add(`| until | ${cell(window.until)} |`);
  add(`| window_days | ${cell(window.window_days)} |`);
  add(`| tasks_in_window | ${c.tasks_in_window} |`);
  add(`| tasks_emitted | ${c.tasks_emitted} |`);
  add(`| tasks_dropped_by_cap | ${dataset.truncation.tasks_dropped_by_cap} |`);
  add(`| tasks_before_window | ${c.tasks_before_window} |`);
  add(`| truncated | ${dataset.truncation.truncated} |`);
  add('');
  add('Every number below is computed over the emitted Tasks. The window end is the newest `created_at` in the ledger, never the wall clock.');
  add('');
  add('## Corpus size');
  add('');
  add('| metric | value |');
  add('|---|---|');
  for (const key of ['tasks_emitted', 'tasks_done', 'tasks_failed', 'tasks_cancelled', 'tasks_open', 'tasks_with_progress', 'tasks_with_inbox', 'tasks_with_children', 'tasks_with_parent', 'tasks_with_child_waits', 'tasks_with_handoff_evidence', 'tasks_with_branch', 'tasks_with_pull_request', 'tasks_with_review_snapshot', 'tasks_requiring_pr', 'tasks_requiring_pr_without_pr', 'tasks_with_tokens', 'progress_notes_total', 'inbox_items_total', 'child_waits_total', 'child_waits_woken', 'tokens_input_total', 'tokens_output_total']) {
    add(`| ${key} | ${cell(c[key])} |`);
  }
  add('');
  add(`Status: ${pairs(c.tasks_by_status)}`);
  add('');
  add(`Outcome classes: ${pairs(c.tasks_by_outcome_class)}`);
  add('');

  add('## Smells');
  add('');
  add('| kind | severity | count | basis of count |');
  add('|---|---|---|---|');
  for (const smell of dataset.smells) {
    add(`| ${smell.kind} | ${cell(smell.severity)} | ${smell.computed ? smell.window_count : 'not computable'} | ${cell(smell.count_basis)} |`);
  }
  add('');
  for (const severity of SEVERITY_ORDER) {
    const ranked = dataset.smells.filter(smell => smell.computed && smell.severity === severity && smell.window_count > 0);
    if (!ranked.length) continue;
    add(`### ${severity}`);
    add('');
    for (const smell of ranked) {
      const top = (smell.tasks ?? []).slice(0, 3).map(entry => code(entry.task)).join(', ');
      const unit = smell.window_count === 1 ? smell.count_basis.replace(/s$/, '') : smell.count_basis;
      add(`- **${smell.kind}** (${smell.window_count} ${unit})${top ? `: ${top}` : ''}`);
    }
    add('');
  }
  const unavailable = dataset.smells.filter(smell => !smell.computed);
  if (unavailable.length) {
    add('### Not computable from the ledger columns');
    add('');
    for (const smell of unavailable) add(`- **${smell.kind}**: ${smell.not_computable}`);
    add('');
  }

  add('## Distributions');
  add('');
  add('| metric | n | min | p50 | p90 | p99 | max | mean |');
  add('|---|---|---|---|---|---|---|---|');
  for (const [key, value] of Object.entries(dataset.percentiles)) {
    add(`| ${key} | ${value.n} | ${cell(value.min)} | ${cell(value.p50)} | ${cell(value.p90)} | ${cell(value.p99)} | ${cell(value.max)} | ${cell(value.mean)} |`);
  }
  add('');

  for (const [section, title] of [['by_blueprint', 'blueprint'], ['by_profile', 'profile'], ['by_status', 'status'], ['by_failure_category', 'failure category']]) {
    add(`## Rollup by ${title}`);
    add('');
    add('| key | tasks | failed | cancelled | p50 duration (s) | p90 duration (s) | notes p50 | tokens in | tokens out | with PR |');
    add('|---|---|---|---|---|---|---|---|---|---|');
    for (const row of dataset.rollups[section]) {
      add(`| ${cell(row.key)} | ${row.tasks} | ${row.failed} | ${row.cancelled} | ${cell(row.duration_s.p50)} | ${cell(row.duration_s.p90)} | ${cell(row.progress_notes_median)} | ${row.tokens_input_total} | ${row.tokens_output_total} | ${row.tasks_with_pull_request} |`);
    }
    add('');
  }

  add('## Hierarchy');
  add('');
  add('| field | value |');
  add('|---|---|');
  for (const key of ['tasks_with_parent', 'unresolved_parent_sessions', 'parent_tasks', 'child_tasks', 'child_input_tokens', 'child_token_share']) {
    add(`| ${key} | ${cell(dataset.hierarchy[key])} |`);
  }
  add('');
  add(`Child status: ${pairs(dataset.hierarchy.child_status)}`);
  add('');

  add('## Sample limits');
  add('');
  add(`- Window end: ${dataset.sample_limits.window_end_basis}.`);
  add(`- Duration: first of ${dataset.sample_limits.duration_basis_order.join(', ')}.`);
  add(`- Turn count: ${dataset.sample_limits.turn_count_basis}.`);
  add(`- Tokens: ${dataset.sample_limits.tokens_basis}.`);
  add(`- Attempts: ${dataset.sample_limits.attempts_basis}.`);
  add(`- Progress: ${dataset.sample_limits.progress_basis}.`);
  add(`- Inbox latency: ${dataset.sample_limits.inbox_latency_basis}.`);
  add(`- Child waits: ${dataset.sample_limits.child_wait_basis}.`);
  add(`- Smell inputs: ${dataset.sample_limits.smell_inputs}.`);
  add(`- Smell share denominator: ${dataset.sample_limits.smell_share_denominator}.`);
  add('');
  add('### Columns that are empty, constant or sparse');
  add('');
  for (const [table, entry] of Object.entries(dataset.column_inventory)) {
    if (!entry.table_present) {
      add(`- **${code(table)}**: table absent (its fields are null, and a smell that needs it says so)`);
      continue;
    }
    add(`- **${code(table)}** (${entry.rows} rows): empty = ${entry.empty_columns.map(name => code(name)).join(', ') || 'none'}; constant = ${entry.constant_columns.map(name => code(name)).join(', ') || 'none'}${entry.sparse_columns.length ? `; sparse = ${entry.sparse_columns.map(row => `${code(row.column)} ${row.nonnull}/${row.rows}`).join(', ')}` : ''}${Object.keys(entry.bounded_columns ?? {}).length ? `; sampled = ${Object.entries(entry.bounded_columns).map(([column, sample]) => `${code(column)} ${sample.rows_scanned}/${sample.nonnull} values`).join(', ')}` : ''}`);
  }
  add('');
  add('### Reproducibility');
  add('');
  add(`- The database is opened \`mode=ro\` with \`readOnly: true\` and pinned with \`PRAGMA query_only = 1\`; the connection refuses a write and the file is never modified.`);
  add(`- ${dataset.generator.percentile_method}.`);
  add('- Every array is sorted by a stated key and every map is built in code order; the only wall-clock value is `generated_at`.');
  add('- Privacy: columns are allowlisted; text is read only as `length()`, as a category input, or as a presence flag. See `column_inventory.*.columns_not_emitted`.');
  add('');
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------------------------------------------
// The final paths this run would write, so they can be checked against the ledger before anything is written or created.
function artifactPaths(outDir, format) {
  const paths = [];
  if (format === 'json' || format === 'both') paths.push(join(outDir, ARTIFACTS.json));
  if (format === 'md' || format === 'both') paths.push(join(outDir, ARTIFACTS.md));
  return paths;
}

// A destination that resolves to the ledger being read, or to one of its sidecars, is refused: the ledger is opened
// read-only, and writing `dataset.json` over a database that happens to be called `dataset.json` would replace the input
// with the artifact. The check is on the final paths, not the directory - the directory matching the database was the only
// case an earlier check caught, and it is the case that cannot happen.
//
// The comparison is on the physical path, not the lexical one: `resolve()` does not follow a symlink, so a ledger at
// `real/dataset.json` with `--out` pointing at a link to `real` passed the check and the run replaced the ledger it had
// just read (exit 0, a new sha256).
function physicalPath(path) {
  const absolute = resolve(path);
  const missing = [];
  let current = absolute;
  for (;;) {
    try {
      // The nearest ancestor that exists decides the directory the path really lives in; the names below it do not exist
      // yet and cannot be links.
      return join(realpathSync(current), ...[...missing].reverse());
    } catch {
      missing.push(basename(current));
      const parent = dirname(current);
      if (parent === current) return absolute;
      current = parent;
    }
  }
}

function assertWritableTargets(paths, dbPath) {
  const guarded = [...DB_SIDECARS.map(suffix => `${dbPath}${suffix}`), dbPath].map(physicalPath);
  for (const path of paths) {
    if (guarded.includes(physicalPath(path))) {
      throw new Refusal(`${NAME}: refusing ${path}: it resolves to the database being read (or one of its sidecars)`);
    }
  }
}

// One artifact, atomically and exclusively: a name unique to this write (pid plus random bytes), created with `wx` so an
// existing file - a leftover from an interrupted run, or another process's temporary - is never opened or reused, and mode
// 0600 so the intermediate is owner-only like the artifact it becomes. A failure removes the temporary, so a crashed run
// leaves the two artifacts as they were and no debris beside them.
//
// `recheck` runs after the bytes are written and immediately before the rename: the preflight compared the paths as they
// were, and a directory link swapped in between would otherwise land the artifact on the ledger.
function writeAtomic(path, contents, recheck) {
  const temporary = join(dirname(path), `.${TEMP_HINT}.${basename(path)}.${process.pid}.${randomBytes(8).toString('hex')}`);
  let handle;
  try {
    handle = openSync(temporary, 'wx', 0o600);
    writeFileSync(handle, contents);
    closeSync(handle);
    handle = undefined;
    recheck?.(path);
    renameSync(temporary, path);
  } catch (error) {
    if (handle !== undefined) {
      try {
        closeSync(handle);
      } catch { /* the write already failed; the cleanup below is best effort */ }
    }
    rmSync(temporary, { force: true });
    throw error;
  }
}

export function writeOutputs(dataset, outDir, format, recheck) {
  const body = {
    [ARTIFACTS.json]: () => `${JSON.stringify(dataset, null, 2)}\n`,
    [ARTIFACTS.md]: () => renderMarkdown(dataset),
  };
  const written = [];
  for (const path of artifactPaths(outDir, format)) {
    writeAtomic(path, body[basename(path)](), recheck);
    written.push(path);
  }
  return written;
}

export async function main(argv, io = { stdout: process.stdout, stderr: process.stderr }) {
  try {
    const options = parseOptions(argv);
    if (options.help) {
      io.stdout.write(`${USAGE}\n`);
      return 0;
    }
    const dataset = extract({
      db: options.db,
      since: options.since,
      windowDays: options.windowDays,
      maxTasks: options.maxTasks,
    });
    if (options.out === '-') {
      io.stdout.write(`${JSON.stringify(dataset, null, 2)}\n`);
    } else {
      const directory = resolve(options.out);
      if (DB_SIDECARS.some(suffix => physicalPath(directory) === physicalPath(`${options.db}${suffix}`))) {
        throw new Refusal(`${NAME}: refusing ${directory}: --out resolves to the database`);
      }
      // Both final destinations are checked against the database before the directory is created or a byte is written, and
      // each one is checked again after its temporary is written and before the rename that makes it final.
      const guard = path => assertWritableTargets([path], options.db);
      assertWritableTargets(artifactPaths(directory, options.format), options.db);
      let written;
      try {
        mkdirSync(directory, { recursive: true });
        written = writeOutputs(dataset, directory, options.format, guard);
      } catch (error) {
        throw error instanceof Refusal ? error : new Refusal(`${NAME}: refusing ${directory}: ${error.message}`);
      }
      for (const path of written) io.stdout.write(`wrote ${path}\n`);
      io.stdout.write(`tasks=${dataset.corpus_totals.tasks_emitted} window=${dataset.corpus_totals.tasks_in_window} truncated=${dataset.truncation.truncated}\n`);
    }
    return 0;
  } catch (error) {
    // One line on stderr, naming the problem and never a row value.
    io.stderr.write(`${error instanceof Refusal ? error.message : `${NAME}: ${error.message}`}\n`);
    return error instanceof Refusal ? error.exitCode : 1;
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
