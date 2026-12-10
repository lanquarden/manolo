import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openTaskStore } from '../src/task-store.mjs';
import {
  assertQueryOnly, classifyFailure, extract, extractOn, openReadOnly, parseOptions, readSnapshot, renderMarkdown, writeOutputs,
} from '../tools/reflection-extract.mjs';

// The extractor reads a Task ledger and writes a dataset. These tests prove the four properties a reader has to be able to
// rely on before using it on a real ledger: it never modifies the database, it is deterministic, it cannot emit text from
// a row, and it says what it could not compute instead of guessing. The fixture is built from the repository's own
// `openTaskStore`, so the columns under test are the columns the worker writes.

const TOOL = new URL('../tools/reflection-extract.mjs', import.meta.url).pathname;
const T0 = Date.parse('2026-12-01T00:00:00.000Z');
const at = seconds => new Date(T0 + seconds * 1000).toISOString();
const OLD = '2026-11-01T00:00:00.000Z';

// Every one of these must be absent from every artifact and from the process output. They stand in for the text a real
// row carries: a prompt, a finish summary, an Inbox body, a model transcript, a tool payload and a credential.
const SECRET = 'sk-live-SENTINEL-0f9c8b7a6d5e4c3b2a19';
const marker = name => `SENTINEL_${name}_9f3a1c`;
const MARKERS = [
  'TITLE', 'INPUT', 'SUMMARY', 'OUTCOME', 'FAILURE', 'FAILURE_OTHER', 'BLOCKED', 'ABORT', 'BLUEPRINT', 'PROFILE',
  'REVIEW', 'HANDOFF', 'CONTEXT', 'PROGRESS', 'INBOX_TITLE', 'INBOX_BODY', 'INBOX_PREVIEW', 'INBOX_RESPONSE',
  'TURN_INPUT', 'TURN_OUTPUT', 'TURN_PI', 'TURN_TOOLS', 'EVENT_TEXT', 'QUERY',
].map(marker);
const LEAKS = [...MARKERS, SECRET, 'prompt in a fixture', 'token=SENTINEL'];

const handoff = (pullRequest, review) => JSON.stringify({
  commit: 'c0ffee1c0ffee1c0ffee1c0ffee1c0ffee1c0ffe',
  base: 'fbb387cc652a48f707960d9504f2afa68b7ad341',
  branch: 'task/fixture',
  handoff: 'https://example.invalid/example/repository.git',
  ...(pullRequest === undefined ? {} : { pullRequest: { url: `https://example.invalid/example/repository/pull/${pullRequest}`, number: pullRequest } }),
  ...(review === undefined ? {} : { review: { sourceTaskId: review } }),
  note: `${marker('HANDOFF')} https://example.invalid/leak?token=${marker('QUERY')}`,
});
const review = source => JSON.stringify({
  sourceTaskId: source,
  commit: 'c0ffee1c0ffee1c0ffee1c0ffee1c0ffee1c0ffe',
  baseSha: 'fbb387cc652a48f707960d9504f2afa68b7ad341',
  branch: 'task/fixture',
  handoff: 'https://example.invalid/example/repository.git',
  note: marker('REVIEW'),
});

// id, status, created, end, parent, PR requirement, failure text, progress notes, tokens, inbox, waits.
const TASKS = [
  {
    id: '01700000000000000000000000000001', blueprint: 'repository', profile: 'strong-profile', status: 'done',
    created: at(0), updated: at(600), finished: at(600), requiresPr: true, handoff: handoff(12),
    notes: [`halfway ${marker('PROGRESS')}`, 'second note'], tokens: { input: 1000, output: 100 },
    inbox: [{ kind: 'report', status: 'answered', created: at(0), responded: at(300), title: marker('INBOX_TITLE'), body: marker('INBOX_BODY'), preview: marker('INBOX_PREVIEW'), response: marker('INBOX_RESPONSE') }],
    waits: [{ state: 'woken', wakeSeq: 5, created: at(10), updated: at(130) }],
    events: ['outcome'],
  },
  {
    id: '01700000000000000000000000000002', blueprint: 'repository', profile: 'strong-profile', status: 'done',
    created: at(100), updated: at(200), finished: at(200), parentSession: 'session-1',
    notes: ['child note'], tokens: { input: 2000, output: 200 },
    inbox: [{ kind: 'question', status: 'answered', created: at(100), responded: at(220), title: marker('INBOX_TITLE'), body: marker('INBOX_BODY'), preview: marker('INBOX_PREVIEW'), response: marker('INBOX_RESPONSE') }],
    events: ['outcome'],
  },
  {
    id: '01700000000000000000000000000003', blueprint: 'repository', profile: 'strong-profile', status: 'failed',
    created: at(150), updated: at(250), parentSession: 'session-1', requiresPr: true,
    failure: `Model request failed: insufficient_quota ${marker('FAILURE')} ${SECRET}`,
    tokens: { input: 500, output: 50 },
    waits: [{ state: 'waiting', wakeSeq: null, created: at(160), updated: at(250) }],
  },
  {
    id: '01700000000000000000000000000004', blueprint: 'general', profile: 'review-profile', status: 'failed',
    created: at(200), updated: at(260), failure: `the run vanished ${marker('FAILURE_OTHER')} prompt in a fixture`,
    notes: ['one note'], blocked: true, events: ['blocked'],
  },
  {
    id: '01700000000000000000000000000005', blueprint: 'general', profile: 'strong-profile', status: 'cancelled',
    created: at(250), stopped: at(300), abortPending: true, tokens: { input: 100, output: 10 },
    inbox: [{ kind: 'report', status: 'declined', created: at(250), responded: at(1000), title: marker('INBOX_TITLE'), body: marker('INBOX_BODY'), preview: marker('INBOX_PREVIEW'), response: marker('INBOX_RESPONSE') }],
    events: ['outcome'],
  },
  {
    id: '01700000000000000000000000000006', blueprint: 'general', profile: 'strong-profile', status: 'done',
    created: at(300), updated: at(3300), finished: at(3300), tokens: { input: 90000, output: 500 }, events: ['outcome'],
  },
  {
    id: '01700000000000000000000000000007', blueprint: 'general', profile: 'strong-profile', status: 'done',
    created: OLD, updated: OLD, finished: OLD, tokens: { input: 700, output: 70 }, notes: ['old note'],
  },
  {
    id: '01700000000000000000000000000008', blueprint: 'review', profile: 'review-profile', status: 'done',
    created: at(400), updated: at(450), finished: at(450), handoff: handoff(undefined, '01700000000000000000000000000001'),
    review: review('01700000000000000000000000000001'), tokens: { input: 300, output: 30 }, events: ['outcome'],
  },
  {
    id: '01700000000000000000000000000009', blueprint: 'review', profile: 'review-profile', status: 'failed',
    created: at(500), updated: at(550), failure: `review found problems and said no-go ${marker('FAILURE')}`,
    review: review('01700000000000000000000000000001'), tokens: { input: 400, output: 40 },
  },
];

const COLUMNS = {
  scope: 'scope', owner: 'owner-principal', agent: 'agent',
  title: `Title ${marker('TITLE')}`, input: `Prompt ${marker('INPUT')} prompt in a fixture`,
  blueprint_revision: 'revision-1', blueprint_snapshot: `Instructions ${marker('BLUEPRINT')}`,
  finish_summary: `Summary ${marker('SUMMARY')}`, outcome: `outcome ${marker('OUTCOME')}`,
  context: marker('CONTEXT'), execution_id: 'execution-1', admitted_submission_id: 'submission-1',
};

// The `turns` table is created by `openTurnStore`, which sets WAL. A WAL database would leave `-wal`/`-shm` sidecars
// beside the fixture, so the fixture declares the same shape on its own and stays a plain rollback-journal file.
const TURNS = `CREATE TABLE IF NOT EXISTS turns (
  id TEXT PRIMARY KEY NOT NULL, client_id TEXT NOT NULL, owner TEXT NOT NULL, agent TEXT NOT NULL,
  session_id TEXT NOT NULL, input TEXT NOT NULL, created_at TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('submit','wait','done','failed')), output TEXT, tools TEXT,
  next_at INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, pi_turn TEXT NOT NULL DEFAULT '',
  images TEXT, usage TEXT)`;

function insertTask(db, task) {
  const row = {
    ...COLUMNS,
    id: task.id,
    origin_turn_id: `turn-${task.id}`,
    blueprint_id: task.blueprint ?? null,
    profile_snapshot: JSON.stringify({ id: task.profile, model: 'vendor/model-x', provider: 'vendor', thinkingLevel: 'high', description: marker('PROFILE') }),
    status: task.status,
    created_at: task.created,
    updated_at: task.updated ?? task.created,
    finish_accepted_at: task.finished ?? null,
    stop_confirmed_at: task.stopped ?? null,
    requires_pr: task.requiresPr ? 1 : 0,
    abort_pending: task.abortPending ? 1 : 0,
    abort_reason: task.abortPending ? marker('ABORT') : null,
    blocked_reason: task.blocked ? marker('BLOCKED') : null,
    failure: task.failure ?? null,
    handoff_evidence: task.handoff ?? null,
    review_snapshot: task.review ?? null,
    parent_session_id: task.parentSession ?? null,
    task_session_id: task.session ?? `session-${task.id.slice(-1)}`,
  };
  db.prepare(`INSERT INTO task_ledger (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`)
    .run(...Object.values(row));
  const turnId = row.origin_turn_id;
  db.prepare(`INSERT INTO turns (id, client_id, owner, agent, session_id, input, created_at, state, output, tools, pi_turn, images, usage)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(turnId, 'client-1', 'owner-principal', 'agent', row.task_session_id,
      `turn prompt ${marker('TURN_INPUT')}`, task.created, 'done', `turn output ${marker('TURN_OUTPUT')}`,
      JSON.stringify([{ name: 'bash', arguments: marker('TURN_TOOLS') }]), `transcript ${marker('TURN_PI')}`, '[]',
      task.tokens ? JSON.stringify(task.tokens) : null);
  (task.notes ?? []).forEach((note, index) => db.prepare('INSERT INTO task_progress (task_id, execution_id, note, created_at) VALUES (?, ?, ?, ?)')
    .run(task.id, 'execution-1', note, at(index)));
  for (const item of task.inbox ?? []) {
    db.prepare('INSERT INTO task_inbox_items (id, task_id, kind, title, status, response, responded_at, delivered_at, created_at, body, preview) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(`item-${task.id.slice(-1)}-${item.kind}`, task.id, item.kind, item.title, item.status, item.response,
        item.responded, item.created, item.created, item.body, item.preview);
  }
  for (const wait of task.waits ?? []) {
    db.prepare('INSERT INTO task_child_waits (task_id, execution_id, submission_id, wait_key, state, wake_seq, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(task.id, 'execution-1', 'submission-1', 'wait-key', wait.state, wait.wakeSeq, wait.created, wait.updated);
  }
  for (const kind of task.events ?? []) {
    db.prepare('INSERT INTO task_events (task_id, scope, kind, text, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(task.id, 'scope', kind, marker('EVENT_TEXT'), task.created);
  }
}

// A fixture ledger with the repository's own schema, one old Task for the window, one parent with two children, one
// review that was repeated, and a text marker in every column this tool must never emit.
function buildFixture(directory, name = 'ledger.sqlite') {
  const path = join(directory, name);
  const store = openTaskStore(new DatabaseSync(path));
  store.db.exec(TURNS);
  // The live ledger carries a preview column the repository schema does not declare yet. The fixture adds it so the
  // privacy assertion covers a column this tool must still exclude.
  store.db.exec('ALTER TABLE task_inbox_items ADD COLUMN preview TEXT');
  for (const task of TASKS) insertTask(store.db, task);
  store.db.close();
  return path;
}

const sha256 = path => createHash('sha256').update(readFileSync(path)).digest('hex');

// GFM's table rule, which is what a reader's renderer applies: a `|` delimits a cell unless an odd number of backslashes
// precedes it, so `a\|b` is one cell and `a\\|b` - an escaped backslash and then a delimiter - is two. Counting the cells of
// a rendered row against its header is the assertion an escaping bug cannot pass: the raw text looks escaped either way.
function tableCells(line) {
  const cells = [];
  let current = '';
  let backslashes = 0;
  for (const char of line) {
    if (char === '\\') {
      backslashes += 1;
      current += char;
      continue;
    }
    if (char === '|' && backslashes % 2 === 0) {
      cells.push(current);
      current = '';
      backslashes = 0;
      continue;
    }
    backslashes = 0;
    current += char;
  }
  cells.push(current);
  // The line opens and closes with a delimiter, so the first and last fragments sit outside the row.
  return cells.slice(1, -1).map(cell => cell.trim());
}

// The inverse of the escaping these tests assert: every backslash escape inside a cell is one literal character.
const unescapeCell = text => text.replace(/\\(.)/g, '$1');

function workspace(t) {
  const directory = mkdtempSync(join(tmpdir(), 'reflection-extract-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function run(args) {
  return spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8' });
}

const stripGenerated = text => text.replace(/("generated_at": ")[^"]+(")/g, '$1STAMP$2').replace(/(Generated by `reflection-extract` at `)[^`]+(`)/, '$1STAMP$2');
const serialized = dataset => `${JSON.stringify(dataset, null, 2)}${renderMarkdown(dataset)}`;
const byId = dataset => new Map(dataset.tasks.map(task => [task.id, task]));

test('a failure string is reduced to a bounded category, never carried through', () => {
  assert.equal(classifyFailure('Model request failed: insufficient_quota for this account'), 'quota_exhausted');
  assert.equal(classifyFailure('a bare 429 arrived from the provider'), 'quota_exhausted');
  assert.equal(classifyFailure('the execution ended without calling its finish'), 'missing_finish');
  assert.equal(classifyFailure('permission denied: invalid api key'), 'missing_credential');
  assert.equal(classifyFailure('the stream timed out after 30 s'), 'timeout');
  assert.equal(classifyFailure('upstream returned bad gateway'), 'provider_error');
  assert.equal(classifyFailure('review said no-go on the patch'), 'review_no_go');
  assert.equal(classifyFailure('the gate was not satisfied'), 'gate_failed');
  assert.equal(classifyFailure('the request needs clarification before work'), 'ambiguous_scope');
  // The ported rule for `tool_error` is any tool phrase AND both `error` and `fail`, as its own published rule says.
  assert.equal(classifyFailure('tool error: the tool call failed'), 'tool_error');
  // Unknown text and empty text are different: an unknown failure is `other`, no failure is `null`.
  assert.equal(classifyFailure('the run vanished without a trace'), 'other');
  assert.equal(classifyFailure(''), null);
  assert.equal(classifyFailure(null), null);
});

test('a Task, its children and its evidence are aggregated from columns only', t => {
  const directory = workspace(t);
  const db = buildFixture(directory);
  const dataset = extract({ db, generatedAt: 'fixed' });
  const tasks = byId(dataset);

  // With no --since there is no window start: every row is inside a window that ends at the newest created_at.
  assert.deepEqual([dataset.window.since, dataset.window.until], [null, at(500)]);
  assert.deepEqual([dataset.truncation.truncated, dataset.truncation.tasks_emitted, dataset.truncation.tasks_in_window], [false, 9, 9]);
  assert.equal(dataset.corpus_totals.tasks_before_window, 0);
  assert.deepEqual(dataset.corpus_totals.tasks_by_status, { cancelled: 1, done: 5, failed: 3 });
  assert.deepEqual(dataset.corpus_totals.tasks_by_failure_category, { other: 1, quota_exhausted: 1, review_no_go: 1 });

  const root = tasks.get(TASKS[0].id);
  assert.deepEqual([root.duration_s, root.duration_basis, root.attempts, root.turn_count], [600, 'finish_accepted_at', 0, 1]);
  // Lengths only: 32 + 11 characters, and the text itself is asserted absent below.
  assert.deepEqual(root.progress, { notes: 2, chars_total: 43, chars_median: 21.5, chars_min: 11, chars_max: 32 });
  assert.deepEqual(root.inbox.by_kind, { report: 1 });
  assert.deepEqual(root.inbox.response_latency_s, { n: 1, median: 300, min: 300, max: 300 });
  assert.deepEqual([root.handoff.has_pull_request, root.handoff.pull_request_number, root.pr.opened, root.pr.required], [true, 12, true, true]);
  assert.deepEqual(root.tokens, { input: 1000, output: 100, total: 1100, basis: 'origin_turn', non_disjoint: true, turn_state: 'done' });
  assert.deepEqual(root.child_waits, { count: 1, by_state: { woken: 1 }, woken: 1, wake_latency_s: { n: 1, median: 120, max: 120 } });

  const failed = tasks.get(TASKS[2].id);
  assert.deepEqual([failed.status, failed.failure_category, failed.outcome_class], ['failed', 'quota_exhausted', 'failed:quota_exhausted']);
  assert.deepEqual([failed.handoff.has_pull_request, failed.pr.required, failed.pr.opened], [false, true, false]);
  const other = tasks.get(TASKS[3].id);
  assert.deepEqual([other.failure_category, other.outcome_class], ['other', 'failed:other']);
  const cancelled = tasks.get(TASKS[4].id);
  assert.deepEqual([cancelled.aborted, cancelled.duration_basis, cancelled.duration_s], [true, 'stop_confirmed_at', 50]);

  // One level of the tree in each direction.
  assert.deepEqual(dataset.hierarchy.child_status, { done: 1, failed: 1 });
  assert.deepEqual([dataset.hierarchy.parent_tasks, dataset.hierarchy.child_tasks, dataset.hierarchy.tasks_with_parent], [1, 2, 2]);
  assert.deepEqual(dataset.hierarchy.parents[0].child_status, { done: 1, failed: 1 });

  // The smells the columns support, and the ones they cannot.
  const smell = kind => dataset.smells.find(entry => entry.kind === kind);
  assert.deepEqual([smell('handoff_gap').window_count, smell('handoff_gap').severity], [1, 'medium']);
  assert.deepEqual([smell('fanout_failure').window_count, smell('fanout_failure').severity], [1, 'high']);
  assert.deepEqual([smell('wait_stall').window_count, smell('wait_stall').severity], [1, 'medium']);
  assert.deepEqual([smell('abort_debt').window_count, smell('abort_debt').severity], [1, 'high']);
  assert.deepEqual([smell('finish_missing').window_count], [0]);
  assert.deepEqual([smell('review_pingpong').window_count, smell('review_pingpong').evidence.review_edges], [1, 2]);
  // `provider_failure` is the provider-category subset of the three failed Tasks; the `no-go` and the unclassifiable
  // failure belong to other categories and stay in the failure rollup.
  assert.deepEqual([smell('provider_failure').window_count, smell('provider_failure').severity], [1, 'high']);
  assert.deepEqual(smell('provider_failure').evidence.by_category, { quota_exhausted: 1 });
  assert.deepEqual([smell('provider_failure').evidence.failed_tasks_in_window, smell('provider_failure').evidence.failed_tasks_outside_provider_categories], [3, 2]);
  for (const kind of ['finish_churn', 'tool_loop', 'tool_error', 'duplicate_work', 'handoff_missing', 'duplicate_child', 'context_gap']) {
    assert.deepEqual([smell(kind).computed, smell(kind).window_count, typeof smell(kind).not_computable], [false, null, 'string'], kind);
  }
  assert.equal(dataset.smells.length, 21, 'every kind in the catalogue is emitted exactly once');
  assert.equal(new Set(dataset.smells.map(entry => entry.kind)).size, dataset.smells.length);

  // The rollups are over the same Tasks.
  assert.equal(dataset.rollups.by_blueprint.reduce((total, row) => total + row.tasks, 0), 9);
  assert.deepEqual(dataset.rollups.by_blueprint.map(row => row.key), ['general', 'repository', 'review']);
  assert.equal(dataset.percentiles.task_duration_s.n, 9);
  assert.equal(dataset.percentiles.tokens_per_task_input.sum, 1000 + 2000 + 500 + 100 + 90000 + 700 + 300 + 400);
});

test('two runs over the same bytes produce the same bytes apart from generated_at', t => {
  const directory = workspace(t);
  const db = buildFixture(directory);
  const first = extract({ db, generatedAt: '2026-12-09T00:00:00Z' });
  const second = extract({ db, generatedAt: '2026-12-09T00:00:00Z' });
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.equal(renderMarkdown(first), renderMarkdown(second));

  const left = join(directory, 'left');
  const right = join(directory, 'right');
  assert.equal(run(['--db', db, '--out', left]).status, 0);
  assert.equal(run(['--db', db, '--out', right]).status, 0);
  for (const file of ['dataset.json', 'summary.md']) {
    assert.equal(stripGenerated(readFileSync(join(left, file), 'utf8')), stripGenerated(readFileSync(join(right, file), 'utf8')), file);
  }
  assert.notEqual(readFileSync(join(left, 'dataset.json'), 'utf8'), readFileSync(join(right, 'dataset.json'), 'utf8'));
});

test('the database is opened read-only, refused if it is not, and left byte-identical', t => {
  const directory = workspace(t);
  const db = buildFixture(directory);
  const before = sha256(db);
  const listing = readdirSync(directory).sort();

  const result = run(['--db', db, '--out', join(directory, 'out')]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(sha256(db), before, 'the input file is unchanged');
  assert.deepEqual(readdirSync(directory).sort(), [...listing, 'out'].sort(), 'no -wal or -shm sidecar was created');

  // A write through the tool's own handle fails, which is the property the run above rests on.
  const handle = openReadOnly(db);
  t.after(() => handle.close());
  assert.throws(() => handle.exec('CREATE TABLE probe (value TEXT)'), /readonly/i);
  assert.equal(Number(handle.prepare('PRAGMA query_only').get().query_only), 1);

  // A connection that is not pinned is refused rather than used: this is the guard, not the flag it checks.
  const writable = new DatabaseSync(db);
  t.after(() => writable.close());
  assert.throws(() => assertQueryOnly(writable), /not read-only/);

  // A missing database is refused and never created.
  const absent = join(directory, 'absent.sqlite');
  assert.throws(() => openReadOnly(absent), /no such database file/);
  assert.equal(existsSync(absent), false);
  const refused = run(['--db', absent, '--out', join(directory, 'never')]);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /no such database file/);
  assert.equal(existsSync(join(directory, 'never')), false);
  assert.equal(sha256(db), before);

  // A ledger whose name carries URI syntax opens: the path is percent-encoded before it becomes a `file:` URI, which used to
  // cut `ledger #1?.sqlite` at the `#` and refuse a file that was right there.
  const awkwardDirectory = workspace(t);
  const awkward = buildFixture(awkwardDirectory, 'ledger #1?.sqlite');
  const awkwardRun = run(['--db', awkward, '--out', join(awkwardDirectory, 'out')]);
  assert.equal(awkwardRun.status, 0, awkwardRun.stderr);
  assert.equal(JSON.parse(readFileSync(join(awkwardDirectory, 'out', 'dataset.json'), 'utf8')).corpus_totals.tasks_emitted, TASKS.length);
});

test('no text from any row reaches an artifact or the output', t => {
  const directory = workspace(t);
  const db = buildFixture(directory);
  const dataset = extract({ db, generatedAt: 'fixed' });
  const markdown = renderMarkdown(dataset);
  const json = JSON.stringify(dataset);
  const stdout = run(['--db', db, '--out', '-', '--format', 'json']);
  assert.equal(stdout.status, 0, stdout.stderr);
  const artifacts = [json, markdown, stdout.stdout, stdout.stderr].join('\n');
  for (const leak of LEAKS) assert.equal(artifacts.includes(leak), false, `leaked ${leak}`);

  // The bounded category survives while its text does not.
  assert.equal(byId(dataset).get(TASKS[2].id).failure_category, 'quota_exhausted');
  assert.equal(artifacts.includes('insufficient_quota'), true, 'the rule pattern is published, the row text is not');

  // No identifier that joins to a raw transcript, a session or a principal, and no free-text key.
  const keys = new Map();
  const walk = value => {
    if (Array.isArray(value)) return value.forEach(walk);
    if (!value || typeof value !== 'object') return undefined;
    for (const [key, inner] of Object.entries(value)) {
      keys.set(key, typeof inner);
      walk(inner);
    }
    return undefined;
  };
  // `column_inventory` names the excluded columns and `failure_category_rules` publishes the patterns; both are a
  // closed vocabulary, not row data, so the structural walk skips them.
  for (const [section, value] of Object.entries(dataset)) {
    if (section !== 'column_inventory' && section !== 'failure_category_rules') walk(value);
  }
  for (const key of ['origin_turn_id', 'parent_session_id', 'task_session_id', 'owner', 'agent', 'title', 'finish_summary', 'response', 'body', 'preview', 'blocked_reason', 'context', 'pi_turn', 'tools', 'receipt']) {
    assert.equal(keys.has(key), false, `unexpected key ${key}`);
  }
  // `input`/`output` are token counts here, never text: a count or a null, nothing else.
  for (const key of ['input', 'output', 'total']) {
    assert.equal(dataset.tasks.every(task => task.tokens[key] === null || typeof task.tokens[key] === 'number'), true, key);
  }
  assert.equal(typeof dataset.smells.find(entry => !entry.computed).not_computable, 'string');
});

test('an absent optional table leaves its fields null, an absent required table is refused', t => {
  const directory = workspace(t);
  const db = buildFixture(directory);
  const writable = new DatabaseSync(db);
  writable.exec('DROP TABLE task_child_waits');
  writable.close();

  const out = join(directory, 'out');
  const result = run(['--db', db, '--out', out]);
  assert.equal(result.status, 0, result.stderr);
  const dataset = JSON.parse(readFileSync(join(out, 'dataset.json'), 'utf8'));
  assert.deepEqual(dataset.column_inventory.task_child_waits, { table_present: false, rows: 0, empty_columns: [], not_scanned_columns: [], constant_columns: [], sparse_columns: [], varying_columns: [], bounded_columns: {}, columns_not_emitted: {} });
  assert.equal(dataset.tasks.every(task => task.child_waits.count === 0), true);
  const waitStall = dataset.smells.find(entry => entry.kind === 'wait_stall');
  assert.deepEqual([waitStall.computed, waitStall.window_count, typeof waitStall.not_computable], [false, null, 'string']);

  const required = join(directory, 'no-ledger.sqlite');
  copyFileSync(db, required);
  const broken = new DatabaseSync(required);
  broken.exec('DROP TABLE task_ledger');
  broken.close();
  const refused = run(['--db', required, '--out', join(directory, 'never')]);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /task_ledger is absent/);
  assert.equal(existsSync(join(directory, 'never')), false);
});

test('an empty column is reported as empty rather than read as zero', t => {
  const directory = workspace(t);
  const db = buildFixture(directory);
  const writable = new DatabaseSync(db);
  writable.exec('UPDATE turns SET usage = NULL');
  writable.close();

  const dataset = extract({ db, generatedAt: 'fixed' });
  assert.equal(dataset.column_inventory.turns.empty_columns.includes('usage'), true);
  assert.deepEqual([dataset.corpus_totals.tasks_with_tokens, dataset.percentiles.tokens_per_task_input.n, dataset.percentiles.tokens_per_task_input.p50], [0, 0, null]);
  assert.equal(dataset.tasks.every(task => task.tokens.total === null), true);
  assert.equal(dataset.sample_limits.capabilities.turns, true);

  // An empty table is not an absent one: it is present, with zero rows.
  const empty = new DatabaseSync(db);
  empty.exec('DELETE FROM task_progress');
  empty.close();
  const second = extract({ db, generatedAt: 'fixed' });
  assert.deepEqual([second.column_inventory.task_progress.table_present, second.column_inventory.task_progress.rows], [true, 0]);
  assert.deepEqual(second.column_inventory.task_progress.empty_columns, ['seq', 'task_id', 'execution_id', 'note', 'created_at']);
  assert.equal(second.percentiles.progress_notes_per_task.sum, 0);
});

test('a cap and a window both report what they left out', t => {
  const directory = workspace(t);
  const db = buildFixture(directory);

  const capped = run(['--db', db, '--out', join(directory, 'capped'), '--max-tasks', '3']);
  assert.equal(capped.status, 0, capped.stderr);
  const cappedDataset = JSON.parse(readFileSync(join(directory, 'capped', 'dataset.json'), 'utf8'));
  assert.deepEqual(
    [cappedDataset.truncation.truncated, cappedDataset.truncation.tasks_emitted, cappedDataset.truncation.tasks_dropped_by_cap, cappedDataset.truncation.tasks_in_window],
    [true, 3, 6, 9],
  );
  // The cap keeps the newest Tasks, and every aggregate is over exactly those.
  assert.deepEqual(cappedDataset.tasks.map(task => task.created_at), [at(300), at(400), at(500)]);
  assert.equal(cappedDataset.corpus_totals.tasks_emitted, 3);
  assert.equal(cappedDataset.rollups.by_blueprint.reduce((total, row) => total + row.tasks, 0), 3);

  const windowed = run(['--db', db, '--out', join(directory, 'windowed'), '--since', '2026-11-15T00:00:00Z']);
  assert.equal(windowed.status, 0, windowed.stderr);
  const windowedDataset = JSON.parse(readFileSync(join(directory, 'windowed', 'dataset.json'), 'utf8'));
  assert.deepEqual([windowedDataset.window.since, windowedDataset.truncation.tasks_before_window, windowedDataset.truncation.tasks_emitted], ['2026-11-15T00:00:00.000Z', 1, 8]);
  assert.equal(windowedDataset.truncation.truncated, true);

  // A relative window resolves against the ledger's newest created_at, not the wall clock.
  const days = run(['--db', db, '--out', join(directory, 'days'), '--window-days', '1']);
  assert.equal(days.status, 0, days.stderr);
  const daysDataset = JSON.parse(readFileSync(join(directory, 'days', 'dataset.json'), 'utf8'));
  assert.deepEqual([daysDataset.window.since, daysDataset.window.until, daysDataset.window.window_days], ['2026-11-30T00:08:20.000Z', at(500), 1]);
  assert.equal(daysDataset.truncation.truncated, true);
});

test('the CLI refuses a bad request, writes only what it was asked for, and streams JSON on demand', t => {
  const directory = workspace(t);
  const db = buildFixture(directory);

  const usage = (args) => {
    const result = run(args);
    assert.equal(result.status, 1, `${args.join(' ')}: ${result.stderr}`);
    assert.match(result.stderr, /^reflection-extract: /);
    return result;
  };
  usage(['--db', db, '--format', 'xml']);
  usage(['--db', db, '--max-tasks', '0']);
  usage(['--db', db, '--since', 'yesterday']);
  usage(['--db', db, '--since', '7', '--window-days', '7']);
  usage(['--db', db, '--out', '-', '--format', 'both']);
  usage(['--db', db, '--bogus']);
  assert.equal(run(['--help']).status, 0);

  const markdown = join(directory, 'markdown');
  const md = run(['--db', db, '--out', markdown, '--format', 'md']);
  assert.equal(md.status, 0, md.stderr);
  assert.deepEqual(readdirSync(markdown), ['summary.md']);
  assert.match(readFileSync(join(markdown, 'summary.md'), 'utf8'), /# Reflection dataset/);

  const streamed = run(['--db', db, '--out', '-', '--format', 'json']);
  assert.equal(streamed.status, 0, streamed.stderr);
  assert.equal(JSON.parse(streamed.stdout).corpus_totals.tasks_emitted, 9);

  // `--out` may never resolve to the database it is reading.
  const same = run(['--db', db, '--out', db]);
  assert.equal(same.status, 2);
  assert.match(same.stderr, /resolves to the database/);
});

test('the option parser states its own defaults', () => {
  assert.deepEqual(parseOptions(['--db', 'ledger.sqlite']), {
    help: false, db: 'ledger.sqlite', out: 'reflection-out', format: 'both', maxTasks: 2000, since: null, windowDays: null,
  });
  assert.equal(parseOptions(['--db', 'x', '--since', '3d']).windowDays, 3);
  assert.equal(parseOptions(['--db', 'x', '--since', '2026-12-01T00:00:00Z']).since, '2026-12-01T00:00:00.000Z');
  assert.equal(parseOptions(['--help']).help, true);
});

test('an artifact path that resolves to the ledger is refused before anything is written', t => {
  const directory = workspace(t);
  // The database is named `dataset.json`, which is what the artifact is called: comparing the --out directory with the
  // database path never caught it, and the run replaced the ledger with JSON and exited 0.
  const db = buildFixture(directory, 'dataset.json');
  const before = sha256(db);
  const listing = readdirSync(directory).sort();

  const refused = run(['--db', db, '--out', directory]);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /resolves to the database being read/);
  assert.equal(sha256(db), before, 'the ledger is still the ledger');
  assert.deepEqual(readdirSync(directory).sort(), listing, 'no artifact was written beside it');

  // The same for the other artifact name (`--format md` writes only summary.md).
  const other = join(workspace(t), 'summary.md');
  const mdDb = buildFixture(join(other, '..'), 'summary.md');
  const mdBefore = sha256(mdDb);
  const mdRefused = run(['--db', mdDb, '--out', join(other, '..'), '--format', 'md']);
  assert.equal(mdRefused.status, 2);
  assert.match(mdRefused.stderr, /resolves to the database being read/);
  assert.equal(sha256(mdDb), mdBefore);
});

test('an artifact is written from a unique, exclusive, owner-only temporary that failure cleans up', t => {
  const directory = workspace(t);
  const db = buildFixture(directory);
  const out = join(directory, 'out');
  mkdirSync(out);
  // A leftover from another run, and a name that looks like this tool's temporary: neither is opened, reused or removed.
  writeFileSync(join(out, 'dataset.json.tmp'), 'stale');
  writeFileSync(join(out, '.reflection-extract-tmp.dataset.json.decoy'), 'decoy');

  const result = run(['--db', db, '--out', out]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(out, 'dataset.json.tmp'), 'utf8'), 'stale');
  assert.equal(readFileSync(join(out, '.reflection-extract-tmp.dataset.json.decoy'), 'utf8'), 'decoy');
  assert.deepEqual(readdirSync(out).sort(), ['.reflection-extract-tmp.dataset.json.decoy', 'dataset.json', 'dataset.json.tmp', 'summary.md']);
  for (const file of ['dataset.json', 'summary.md']) assert.equal(statSync(join(out, file)).mode & 0o777, 0o600, `${file} is owner-only`);

  // A write that cannot land leaves what was there and no temporary of its own: the rename onto a directory fails.
  const blocked = join(directory, 'blocked');
  mkdirSync(join(blocked, 'summary.md'), { recursive: true });
  const failed = run(['--db', db, '--out', blocked]);
  assert.equal(failed.status, 2);
  assert.deepEqual(readdirSync(blocked).sort(), ['dataset.json', 'summary.md']);
  assert.deepEqual(readdirSync(join(blocked, 'summary.md')), [], 'the failed target is untouched');
});

test('a Task with a 140,000-row history is cut at the read limit, not at the stack', t => {
  const directory = workspace(t);
  const db = buildFixture(directory);
  const writable = new DatabaseSync(db);
  writable.exec('BEGIN');
  const note = writable.prepare('INSERT INTO task_progress (task_id, execution_id, note, created_at) VALUES (?, ?, ?, ?)');
  // One Task with 140,000 progress notes: the earlier read collected them into an array and spread that array into another,
  // which is a RangeError well below this size, with `--max-tasks 1` and the cap saying nothing about it. The notes go on
  // the newest Task, which is the one the cap keeps.
  const busiest = TASKS.reduce((newest, task) => (task.created > newest.created ? task : newest), TASKS[0]).id;
  for (let index = 0; index < 140_000; index += 1) note.run(busiest, 'execution-1', `note ${index}`, at(0));
  writable.exec('COMMIT');
  writable.close();

  const result = run(['--db', db, '--out', join(directory, 'out'), '--max-tasks', '1']);
  assert.equal(result.status, 0, result.stderr);
  const dataset = JSON.parse(readFileSync(join(directory, 'out', 'dataset.json'), 'utf8'));
  assert.equal(dataset.tasks.length, 1);
  // The read stopped at the stated limit and the artifact says so, instead of reporting a total it did not read.
  assert.equal(dataset.tasks[0].progress.notes, dataset.truncation.read_limits.rows_per_table);
  assert.equal(dataset.truncation.reads.task_progress.rows, dataset.truncation.read_limits.rows_per_table);
  assert.equal(dataset.truncation.reads.task_progress.truncated, true);
  assert.equal(dataset.truncation.truncated, true);
  assert.equal(dataset.truncation.reads.task_inbox_items.truncated, false);

  // The cap itself is bounded: "read the whole ledger into memory" is not a request this CLI accepts.
  const tooMany = run(['--db', db, '--out', join(directory, 'never'), '--max-tasks', '20001']);
  assert.equal(tooMany.status, 1);
  assert.match(tooMany.stderr, /--max-tasks may be at most/);
  assert.equal(existsSync(join(directory, 'never')), false);
});

test('an excluded column is counted for emptiness and never value-scanned', t => {
  const directory = workspace(t);
  const db = buildFixture(directory);
  const dataset = extract({ db, generatedAt: 'fixed' });
  const turns = dataset.column_inventory.turns;
  // The transcript columns carry the largest values in a real ledger. They are reported by presence only: no distinct count,
  // so no value is read to classify them.
  for (const column of ['input', 'output', 'tools', 'pi_turn']) {
    assert.equal(turns.not_scanned_columns.includes(column), true, column);
    assert.equal(turns.varying_columns.includes(column), false, column);
    assert.equal(turns.constant_columns.includes(column), false, column);
  }
  // A column this tool does read keeps its classification.
  assert.equal(turns.varying_columns.includes('created_at'), true);
  assert.equal(turns.not_scanned_columns.includes('created_at'), false);
});

test('a structured field outside the ledger schema is dropped, never rendered', t => {
  const directory = workspace(t);
  const db = buildFixture(directory);
  const writable = new DatabaseSync(db);
  // The values a JSON column can hold although the ledger never writes them. The first one used to abort the run with
  // `Cannot convert object to primitive value`; the rest reached the artifact as a pull request, a profile id and a review
  // edge that do not exist.
  const set = (column, table, value, id) => writable.prepare(`UPDATE ${table} SET ${column} = ? WHERE id = ?`).run(value, id);
  set('handoff_evidence', 'task_ledger', '{"pullRequest":{"url":{"toString":null,"valueOf":null}}}', TASKS[1].id);
  set('handoff_evidence', 'task_ledger', JSON.stringify({ commit: 'c0ffee', pullRequest: { url: 42 } }), TASKS[2].id);
  set('profile_snapshot', 'task_ledger', JSON.stringify({ id: 'pro|file\nX', model: 'vendor/model-x' }), TASKS[3].id);
  set('profile_snapshot', 'task_ledger', JSON.stringify({ id: 'p'.repeat(100_000), model: 'vendor/model-x' }), TASKS[5].id);
  set('review_snapshot', 'task_ledger', JSON.stringify({ sourceTaskId: 'bad|id' }), TASKS[8].id);
  set('usage', 'turns', JSON.stringify({ input: 1e300, output: 1 }), `turn-${TASKS[0].id}`);
  writable.close();

  const out = join(directory, 'out');
  const result = run(['--db', db, '--out', out]);
  assert.equal(result.status, 0, result.stderr);
  const dataset = JSON.parse(readFileSync(join(out, 'dataset.json'), 'utf8'));
  const tasks = byId(dataset);
  assert.deepEqual([tasks.get(TASKS[1].id).handoff.has_pull_request, tasks.get(TASKS[2].id).handoff.has_pull_request], [false, false]);
  assert.deepEqual([tasks.get(TASKS[3].id).profile, tasks.get(TASKS[5].id).profile], [null, null]);
  assert.equal(tasks.get(TASKS[8].id).handoff.review_source_task_id, null);
  assert.equal(tasks.get(TASKS[0].id).tokens.input, null, 'a token count the ledger could not have written is null, not 1e300');
  assert.deepEqual(dataset.corpus_totals.tasks_by_profile, { none: 2, 'review-profile': 2, 'strong-profile': 5 });
  // The one review edge that is a Task id survives.
  assert.equal(dataset.smells.find(entry => entry.kind === 'review_pingpong').evidence.review_edges, 1);

  // The renderer escapes what it interpolates anyway: a value that reaches a dataset cannot open a table cell or start a
  // line of its own.
  const poisoned = {
    ...dataset,
    source: { ...dataset.source, file: 'ledger|name.sqlite' },
    rollups: { ...dataset.rollups, by_profile: [{ ...dataset.rollups.by_profile[0], key: 'a|b\nc' }, ...dataset.rollups.by_profile.slice(1)] },
  };
  const rendered = renderMarkdown(poisoned);
  const lines = rendered.split('\n');
  const header = lines.find(line => line.startsWith('| key | tasks |'));
  const escaped = lines.filter(line => line.includes('a\\|b'));
  assert.equal(escaped.length, 1, 'the value is one escaped cell');
  const columns = line => line.replaceAll('\\|', '').split('|').length;
  assert.equal(columns(escaped[0]), columns(header), 'and it cannot add a column');
  assert.equal(lines.some(line => line.trim() === 'c'), false, 'the newline became a space, not a row');
  assert.equal(rendered.includes('ledger\\|name.sqlite'), true);
});

test('a turn shared by a parent and its children is counted once, and a share uses one population', t => {
  const directory = workspace(t);
  const db = buildFixture(directory);
  const writable = new DatabaseSync(db);
  // `src/task-store.mjs` gives a child its creator's origin turn, so one 1,000-token turn is the origin of the parent and of
  // both children. Summing the per-Task attribution reported 3,000 tokens for it.
  writable.prepare('UPDATE task_ledger SET origin_turn_id = ? WHERE id IN (?, ?, ?)').run(`turn-${TASKS[0].id}`, TASKS[0].id, TASKS[1].id, TASKS[2].id);
  writable.prepare('UPDATE turns SET usage = ? WHERE id = ?').run(JSON.stringify({ input: 1000, output: 100 }), `turn-${TASKS[0].id}`);
  // The parent is the newest row, so `--max-tasks 1` emits it and drops its children.
  writable.prepare('UPDATE task_ledger SET created_at = ? WHERE id = ?').run(at(5000), TASKS[0].id);
  writable.close();

  const dataset = extract({ db, generatedAt: 'fixed' });
  const perTask = dataset.tasks.reduce((total, task) => total + (task.tokens.input ?? 0), 0);
  // The per-Task attribution is not disjoint and is labelled as such; the corpus total is over distinct turns.
  assert.equal(perTask, 1000 * 3 + 100 + 90_000 + 700 + 300 + 400);
  assert.equal(dataset.corpus_totals.tokens_input_total, 1000 + 100 + 90_000 + 700 + 300 + 400);
  assert.equal(dataset.corpus_totals.origin_turns_with_usage, 6);
  const repository = dataset.rollups.by_blueprint.find(row => row.key === 'repository');
  assert.deepEqual([repository.tokens_input_total, repository.origin_turns_with_usage, repository.tokens_available_tasks], [1000, 1, 3]);

  // A child has no execution cost of its own in the ledger: the turn it inherits is its creator's.
  assert.equal(dataset.hierarchy.child_execution_tokens, null);
  assert.equal(typeof dataset.hierarchy.child_execution_tokens_unavailable, 'string');
  const share = dataset.smells.find(entry => entry.kind === 'child_cost_share');
  assert.deepEqual(share.not_computable_parts.map(part => part.part), ['child_execution_tokens']);
  assert.equal(share.evidence.child_token_share <= 1, true);

  // At `--max-tasks 1` the children are outside the emitted population: they contributed 2,000 of child tokens against a
  // 1,000-token denominator, a share of 2.
  const capped = extract({ db, generatedAt: 'fixed', maxTasks: 1 });
  assert.deepEqual(capped.tasks.map(task => task.id), [TASKS[0].id]);
  const cappedShare = capped.smells.find(entry => entry.kind === 'child_cost_share');
  assert.deepEqual(cappedShare.evidence, {
    child_input_tokens: 0, task_input_tokens: 1000, child_token_share: 0, child_tasks_emitted: 0, child_tasks: 2, unsampled_children: 2,
  });
  assert.deepEqual([capped.hierarchy.child_tasks, capped.hierarchy.child_tasks_emitted, capped.hierarchy.child_token_share], [2, 0, 0]);
});

test('every read of a run comes from one read-only transaction', t => {
  const directory = workspace(t);
  const handle = openReadOnly(buildFixture(directory));
  t.after(() => handle.close());

  // The point is not that the helper exists but that extraction's own reads sit inside it: a handle that records what the
  // run executes shows one BEGIN before the first read and one COMMIT after the last.
  const calls = [];
  const recording = {
    exec: statement => {
      calls.push(statement);
      return handle.exec(statement);
    },
    prepare: (...args) => handle.prepare(...args),
  };
  const dataset = extractOn(recording, { file: 'ledger.sqlite', since: null, windowDays: null, maxTasks: 2000, generatedAt: 'fixed' });
  assert.equal(dataset.corpus_totals.tasks_emitted, TASKS.length);
  assert.equal(calls[0], 'BEGIN');
  assert.equal(calls.at(-1), 'COMMIT');
  assert.equal(calls.filter(statement => statement === 'BEGIN').length, 1);
  assert.equal(calls.filter(statement => statement === 'COMMIT').length, 1);

  // The snapshot is real: while it is open a second connection cannot commit a write, so no read inside it can see a row
  // that arrived after the first one.
  const db = buildFixture(join(workspace(t)), 'snapshot.sqlite');
  const reader = openReadOnly(db);
  t.after(() => reader.close());
  const writer = new DatabaseSync(db);
  t.after(() => writer.close());
  const insert = () => writer.prepare('INSERT INTO task_events (task_id, scope, kind, text, created_at) VALUES (?, ?, ?, ?, ?)').run(TASKS[0].id, 'scope', 'probe', 'text', at(0));
  insert();
  const before = reader.prepare('SELECT count(*) AS rows FROM task_events').get().rows;
  let inside = null;
  readSnapshot(reader, () => {
    inside = reader.prepare('SELECT count(*) AS rows FROM task_events').get().rows;
    assert.throws(insert, /locked/i, 'a write from another connection cannot land inside the snapshot');
    return 'value';
  });
  assert.equal(inside, before);
  insert();
  assert.equal(reader.prepare('SELECT count(*) AS rows FROM task_events').get().rows, before + 1, 'the write lands once the transaction is over');

  // A failure inside the transaction rolls back and is the error the caller sees.
  assert.throws(() => readSnapshot(reader, () => {
    throw new Error('boom');
  }), /boom/);
  insert();
  assert.equal(reader.prepare('SELECT count(*) AS rows FROM task_events').get().rows, before + 2);
});

test('provider_failure counts provider categories, not every failure', t => {
  const directory = workspace(t);
  const db = buildFixture(directory);
  const writable = new DatabaseSync(db);
  // The three failed Tasks in the fixture are now `missing_finish`, `other` and `review_no_go`: none of them is a provider
  // incident, and the earlier detector reported all three as one.
  writable.prepare('UPDATE task_ledger SET failure = ? WHERE id = ?').run('the execution ended without calling its finish', TASKS[2].id);
  writable.close();

  const dataset = extract({ db, generatedAt: 'fixed' });
  const smell = dataset.smells.find(entry => entry.kind === 'provider_failure');
  assert.deepEqual([smell.window_count, smell.severity, smell.tasks.length], [0, 'none', 0]);
  assert.deepEqual(smell.evidence.by_category, {});
  assert.deepEqual([smell.evidence.failed_tasks_in_window, smell.evidence.failed_tasks_outside_provider_categories], [3, 3]);
  // Nothing is lost: every category is still in the corpus total and the failure rollup.
  assert.deepEqual(dataset.corpus_totals.tasks_by_failure_category, { missing_finish: 1, other: 1, review_no_go: 1 });
  assert.deepEqual(dataset.rollups.by_failure_category.map(row => row.key).filter(key => key !== null).sort(), ['missing_finish', 'other', 'review_no_go']);

  // A provider category is counted, and only that Task.
  const writableAgain = new DatabaseSync(db);
  writableAgain.prepare('UPDATE task_ledger SET failure = ? WHERE id = ?').run('Model request failed: insufficient_quota', TASKS[3].id);
  writableAgain.close();
  const second = extract({ db, generatedAt: 'fixed' });
  const provider = second.smells.find(entry => entry.kind === 'provider_failure');
  assert.deepEqual([provider.window_count, provider.severity], [1, 'high']);
  assert.deepEqual(provider.tasks.map(entry => entry.task), [TASKS[3].id]);
  assert.deepEqual(provider.evidence.by_category, { quota_exhausted: 1 });
  assert.deepEqual([provider.evidence.failed_tasks_in_window, provider.evidence.failed_tasks_outside_provider_categories], [3, 2]);
  assert.equal(provider.basis.includes('by_failure_category'), true);
});

test('a backslash before a pipe cannot add a table cell', t => {
  const directory = workspace(t);
  const db = buildFixture(directory);
  const writable = new DatabaseSync(db);
  // `blueprint_id` becomes a `by_blueprint` rollup key and then a table cell. `a\|b` used to render as `a\\|b`: an escaped
  // backslash followed by a delimiter, which is one cell too many under a header that has one column less.
  writable.prepare('UPDATE task_ledger SET blueprint_id = ? WHERE id = ?').run('a\\|b', TASKS[0].id);
  writable.close();

  const out = join(directory, 'out');
  const result = run(['--db', db, '--out', out]);
  assert.equal(result.status, 0, result.stderr);
  const lines = readFileSync(join(out, 'summary.md'), 'utf8').split('\n');
  const header = lines.find(line => line.startsWith('| key | tasks |'));
  assert.ok(header, 'the blueprint rollup table is rendered');
  const rows = lines.filter(line => line.includes('a\\'));
  assert.equal(rows.length, 1, 'the value is one row');
  assert.equal(tableCells(rows[0]).length, tableCells(header).length, 'the row has the same number of cells as the header');
  // And it still says what it meant: the literal value, not a two-backslash one.
  assert.equal(tableCells(rows[0]).some(value => unescapeCell(value) === 'a\\|b'), true);
  // The code-span side of the same rule: a column name carrying a backslash and a pipe stays inside its span and its cell.
  const inert = { ...JSON.parse(readFileSync(join(out, 'dataset.json'), 'utf8')) };
  inert.column_inventory = {
    ...inert.column_inventory,
    task_progress: { ...inert.column_inventory.task_progress, empty_columns: ['a\\|b'] },
  };
  const rendered = readFileSync(join(out, 'summary.md'), 'utf8').split('\n');
  assert.equal(rendered.some(line => tableCells(line).length > 0 && line.includes('a\\')), true, 'the real row is a table row');
  assert.equal(renderMarkdown(inert).includes('`a\\\\\\|b`'), true, 'a code span escapes the backslash and the pipe');
});

test('a status or a column name from the ledger cannot start a line of summary.md', t => {
  const directory = workspace(t);
  const db = buildFixture(directory);
  const writable = new DatabaseSync(db);
  // A ledger written by another version carries a column this schema does not declare. The inventory names every column of
  // every table it reads, and that name went into summary.md raw, so a heading arrived in the middle of a bullet list.
  const injected = 'extra\n\n# Injected heading\n';
  // The name is quoted for SQL as written: JSON.stringify would escape the newlines into two characters each.
  writable.exec(`ALTER TABLE task_progress ADD COLUMN "${injected.replaceAll('"', '""')}" TEXT`);
  writable.close();
  const out = join(directory, 'out');
  const result = run(['--db', db, '--out', out]);
  assert.equal(result.status, 0, result.stderr);
  const markdown = readFileSync(join(out, 'summary.md'), 'utf8');
  assert.equal(/^#+ Injected/m.test(markdown), false, 'no heading, and no line, came out of a column name');
  assert.equal(markdown.includes("extra'# Injected heading'"), true, 'the name is reported on one line, inside its code span');

  // The two `key=count` lines: a status, an outcome class and a child status were joined raw, so a newline in one of them
  // started a line of its own.
  const dataset = JSON.parse(readFileSync(join(out, 'dataset.json'), 'utf8'));
  const poisoned = {
    ...dataset,
    corpus_totals: {
      ...dataset.corpus_totals,
      tasks_by_status: { done: 8, 'failed\n\n# Injected status\n': 1 },
      tasks_by_outcome_class: { 'cancelled\r\n# Injected outcome': 1 },
    },
    hierarchy: { ...dataset.hierarchy, child_status: { 'running\n# Injected child': 2 } },
  };
  const rendered = renderMarkdown(poisoned);
  assert.equal(/^#+ Injected/m.test(rendered), false, 'a status cannot open a heading either');
  assert.equal(rendered.includes('done=8'), true);
  assert.equal(rendered.includes('failed # Injected status =1'), true);
  assert.equal(rendered.includes('cancelled # Injected outcome=1'), true);
  assert.equal(rendered.includes('running # Injected child=2'), true);
});

test('an --out that is a symlink to the ledger directory is refused, and the rename is re-checked', t => {
  const directory = workspace(t);
  const real = join(directory, 'real');
  mkdirSync(real);
  // The ledger is called `dataset.json` and `--out` is a link to the directory it lives in. `resolve()` compared the two
  // lexically, so the run wrote the artifact over the ledger it had just read and exited 0 with a new sha256.
  const db = buildFixture(real, 'dataset.json');
  const before = sha256(db);
  const link = join(directory, 'link');
  symlinkSync(real, link);

  const refused = run(['--db', db, '--out', link]);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /resolves to the database being read/);
  assert.equal(sha256(db), before, 'the ledger is still the ledger');
  assert.deepEqual(readdirSync(real).sort(), ['dataset.json'], 'no artifact was written through the link');

  // The same comparison guards `--out` naming the ledger itself, directly or through a link to the file.
  const linkedFile = join(directory, 'linked-ledger.sqlite');
  symlinkSync(join(real, 'dataset.json'), linkedFile);
  const direct = run(['--db', linkedFile, '--out', real]);
  assert.equal(direct.status, 2);
  assert.match(direct.stderr, /resolves to the database being read/);
  assert.equal(sha256(db), before);

  // A destination that only becomes the ledger after the preflight is caught again before the rename: the temporary is
  // removed and nothing is left in the directory.
  const out = join(directory, 'out');
  mkdirSync(out);
  const dataset = extract({ db, generatedAt: 'fixed' });
  assert.throws(() => writeOutputs(dataset, out, 'both', () => {
    throw new Error('destination changed after the preflight');
  }), /destination changed after the preflight/);
  assert.deepEqual(readdirSync(out), [], 'a refused rename leaves no temporary and no artifact');
});

test('the usage column is classified from a bounded sample, not a full value scan', t => {
  const directory = workspace(t);
  const db = buildFixture(directory);
  const writable = new DatabaseSync(db);
  // The `turns` table carries a token blob per row: `count(DISTINCT usage)` over the whole table read every one of them
  // (2.6 s on 6 000 x 32 KiB rows) to answer a question about one column of the inventory.
  writable.exec('BEGIN');
  const insert = writable.prepare(`INSERT INTO turns (id, client_id, owner, agent, session_id, input, created_at, state, output, tools, pi_turn, images, usage)
                                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (let index = 0; index < 1200; index += 1) {
    insert.run(`bulk-${index}`, 'client-1', 'owner-principal', 'agent', 'session-bulk', `turn prompt ${marker('TURN_INPUT')}`,
      at(0), 'done', `turn output ${marker('TURN_OUTPUT')}`, '[]', `transcript ${marker('TURN_PI')}`, '[]',
      JSON.stringify({ input: index, output: 1, pad: 'x'.repeat(8 * 1024) }));
  }
  writable.exec('COMMIT');
  writable.close();

  // A handle that records the SQL, so the test shows there is no unbounded value scan and not only that the number is small.
  const handle = openReadOnly(db);
  t.after(() => handle.close());
  const statements = [];
  const recording = { exec: statement => handle.exec(statement), prepare: (...args) => (statements.push(args[0]), handle.prepare(...args)) };
  const dataset = extractOn(recording, { file: db, since: null, windowDays: null, maxTasks: 2000, generatedAt: 'fixed' });

  assert.equal(statements.some(statement => /count\(DISTINCT "usage"\)/.test(statement)), false, 'no distinct count over the whole column');
  const valueScans = statements.filter(statement => /SELECT "usage" AS value/.test(statement));
  assert.equal(valueScans.length, 1, 'one statement reads the column for its classification');
  assert.match(valueScans[0], /LIMIT 500/);

  const turns = dataset.column_inventory.turns;
  const sample = turns.bounded_columns.usage;
  assert.deepEqual([sample.rows_scanned, sample.truncated], [500, true]);
  assert.equal(sample.rows, turns.rows, 'the report states the table it sampled from');
  assert.equal(sample.truncated, sample.nonnull > sample.rows_scanned, 'the cut is reported against the values that exist, not against the table');
  assert.equal(sample.nonnull > 1200 && sample.nonnull <= sample.rows, true);
  assert.equal(sample.rows > 1200, true);
  assert.equal(sample.distinct_in_sample >= 1 && sample.distinct_in_sample <= 500, true);
  assert.equal(sample.chars_scanned > 3 * 1024 * 1024, true, 'the sample is the bytes it read, not a row count');
  // A sample is not a classification of the table, so it is neither constant nor varying.
  assert.deepEqual([turns.varying_columns.includes('usage'), turns.constant_columns.includes('usage'), turns.not_scanned_columns.includes('usage')], [false, false, false]);
  // A column with small values keeps its full distinct count.
  assert.equal(turns.varying_columns.includes('created_at'), true);
});
