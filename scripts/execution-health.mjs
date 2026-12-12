#!/usr/bin/env node
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { executionHealthReport } from '../src/execution-health.mjs';

// #96, the repetition slice, as a local diagnostic over a worker's real retained Pi store. It opens the SQLite file
// read-only, reads the `entries` table the worker itself writes, and hands the decoded records to
// `src/execution-health.mjs`. There is no other state: no ledger table, no cache file, no migration, no recovery, no
// provider or tool call, and no wake. Run it against a copy or a live pod's volume; a read-only connection takes one
// snapshot and cannot commit anything.
//
// The table name is Pi Durable's default. The worker opens its store with no prefix (`openNodeSqliteStorage(join(cfg.dataDir,
// 'harness.sqlite'))` in `src/worker.mjs`), so this reader names the same default rather than accepting a prefix it could not
// verify. A store that does not hold that table fails with a source error, not an empty report.

export class ExecutionEvidenceError extends Error {
  constructor(message, code = 'evidence') {
    super(message);
    this.name = 'ExecutionEvidenceError';
    this.code = code;
  }
}

export const ENTRIES_TABLE = 'entries';
// A bounded wait for a writer that is checkpointing or briefly holding the file. The reader never waits forever, and a
// timeout is reported as locked rather than mistaken for a missing table.
export const READ_BUSY_TIMEOUT_MS = 2_000;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const BUSY_ERRCODES = new Set([5, 6]); // SQLITE_BUSY, SQLITE_LOCKED
const SCHEMA_ERRCODES = new Set([1, 11, 24, 26]); // SQL logic error, corrupt, format, not a database

// SQLite's own message may name a file or quote a malformed record. It is used only to choose a public classification and is
// never copied into an error, a report or a log line.
function isBusy(error) {
  return BUSY_ERRCODES.has(error?.errcode) ||
    /database (?:table )?is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(String(error?.message ?? ''));
}

function isWrongSchema(error) {
  return SCHEMA_ERRCODES.has(error?.errcode) ||
    /no such table|no such column|not a database|file is encrypted|malformed/i.test(String(error?.message ?? ''));
}

function storeFailure(error, phase) {
  if (isBusy(error)) {
    return new ExecutionEvidenceError('the Pi Durable store is locked by another process; retry after it settles', 'locked');
  }
  if (phase === 'open') return new ExecutionEvidenceError('cannot open the Pi Durable store read-only', 'open');
  if (isWrongSchema(error)) {
    return new ExecutionEvidenceError('the file is not a readable Pi Durable store (entries and conversations are required)', 'schema');
  }
  return new ExecutionEvidenceError('could not read the Pi Durable store', 'read');
}

// Read every retained entry, grouped by the conversation that is the execution. Entry IDs are Pi's durable commit order,
// so sorting by them is the execution order; no wall clock is consulted and no status is inferred from a lease. Both tables
// are filtered in SQL before any record is validated, so an unrelated corrupt conversation or entry cannot fail a targeted
// read. One transaction spans both selects, so a writer that commits between them cannot produce a mixed snapshot.
export function readRetainedExecutions(dbPath, { conversations = [] } = {}) {
  if (typeof dbPath !== 'string' || dbPath === '') throw new ExecutionEvidenceError('a Pi Durable store path is required');
  const filter = new Set(conversations);
  if ([...filter].some(id => !Number.isSafeInteger(id) || id <= 0)) {
    throw new ExecutionEvidenceError('conversation filters must be positive integer IDs');
  }
  const filterValues = [...filter].sort((left, right) => left - right);
  const placeholders = filterValues.map(() => '?').join(', ');
  const entryFilter = filterValues.length > 0 ? ` WHERE conversation_id IN (${placeholders})` : '';
  const conversationFilter = filterValues.length > 0 ? ` WHERE id IN (${placeholders})` : '';
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: READ_BUSY_TIMEOUT_MS });
  } catch (error) {
    throw storeFailure(error, 'open');
  }
  let rows;
  let conversationRows;
  let failure;
  try {
    db.exec('BEGIN');
    rows = db.prepare(
      `SELECT id, conversation_id, record FROM ${ENTRIES_TABLE}${entryFilter} ORDER BY conversation_id ASC, id ASC`,
    ).all(...filterValues);
    conversationRows = db.prepare(`SELECT id, record FROM conversations${conversationFilter}`).all(...filterValues);
    db.exec('COMMIT');
  } catch (error) {
    failure = error;
    try { db.exec('ROLLBACK'); } catch { /* no transaction to roll back */ }
  } finally {
    try { db.close(); } catch { /* the read already failed or the connection is gone */ }
  }
  if (failure) throw storeFailure(failure, 'read');

  const conversationRecords = new Map();
  for (const row of conversationRows) {
    const conversationId = Number(row.id);
    let record;
    try {
      record = JSON.parse(row.record);
    } catch {
      // No parser snippet: V8 quotes the beginning of the malformed input in its message.
      throw new ExecutionEvidenceError(`conversation row ${String(row.id)} is not readable JSON`, 'format');
    }
    if (!isObject(record)) throw new ExecutionEvidenceError(`conversation row ${String(row.id)} is not a Pi conversation object`, 'format');
    conversationRecords.set(conversationId, record);
  }

  const grouped = new Map();
  for (const row of rows) {
    const conversationId = Number(row.conversation_id);
    if (!Number.isSafeInteger(conversationId) || conversationId <= 0) {
      throw new ExecutionEvidenceError(`entry row ${String(row.id)} has no positive conversation ID`, 'format');
    }
    if (filter.size > 0 && !filter.has(conversationId)) continue;
    let record;
    try {
      record = JSON.parse(row.record);
    } catch {
      // No parser snippet: V8 quotes the beginning of the malformed input in its message.
      throw new ExecutionEvidenceError(`entry row ${String(row.id)} is not readable JSON`, 'format');
    }
    if (!isObject(record)) throw new ExecutionEvidenceError(`entry row ${String(row.id)} is not a Pi entry object`, 'format');
    if (!Number.isSafeInteger(record.id)) throw new ExecutionEvidenceError(`entry row ${String(row.id)} carries no entry ID`, 'format');
    if (record.id !== Number(row.id)) {
      throw new ExecutionEvidenceError(`entry row ${String(row.id)} carries a different entry ID (${record.id})`, 'format');
    }
    if (record.conversationId !== undefined && record.conversationId !== conversationId) {
      throw new ExecutionEvidenceError(`entry row ${String(row.id)} names a different conversation`, 'format');
    }
    if (!grouped.has(conversationId)) grouped.set(conversationId, []);
    grouped.get(conversationId).push(record);
  }

  if (filter.size > 0) {
    // A filter that matches nothing is not a clean report: it is usually a wrong ID, and saying "no candidates" would read as
    // evidence about a conversation that was never read.
    for (const conversationId of filter) {
      if (!grouped.has(conversationId)) {
        throw new ExecutionEvidenceError(`conversation ${conversationId} has no retained entries`);
      }
    }
  }

  return [...grouped.entries()]
    .sort(([left], [right]) => left - right)
    .map(([conversationId, entries]) => {
      const execution = { id: `conversation:${conversationId}`, conversationId, entries };
      const record = conversationRecords.get(conversationId);
      if (!record) {
        // A missing conversation row is not a clean execution: the store does not say whether this is the whole history.
        return { ...execution, complete: false, reason: 'the store has no conversation record for this execution' };
      }
      if (record.parent !== undefined) {
        // Pi forks inherit a parent's entries; this reader reads one conversation's own rows. Manolo does not fork today, but
        // a forked store must not be reported as if the child's rows were the whole execution.
        return { ...execution, complete: false, reason: 'this conversation is a Pi fork; the reader does not follow its parent history' };
      }
      return execution;
    });
}

export function renderReport(report) {
  const lines = [];
  lines.push('Execution health: repetition diagnostic (read-only; no wake, cancellation or hold)');
  lines.push('source: Pi Durable store (read-only)');
  const { summary } = report;
  lines.push(`${summary.executions} execution(s), ${summary.entries} retained entries, ${summary.operations} completed operations, ` +
    `${summary.candidates} candidate(s), ${summary.incompleteExecutions} execution(s) with incomplete history`);
  for (const execution of report.executions) {
    const interesting = execution.candidates.length > 0 || !execution.history.complete;
    if (!interesting) continue;
    const pending = execution.pendingCalls > 0 ? `, ${execution.pendingCalls} pending call(s)` : '';
    lines.push(`  ${execution.executionId}: ${execution.entries} entries, ${execution.operations} operations${pending}, ` +
      `history ${execution.history.complete ? 'complete' : `INCOMPLETE (${execution.history.reason})`}`);
    for (const candidate of execution.candidates) {
      const id = candidate.id.slice(0, 12);
      lines.push(`    candidate ${id}  ${candidate.operation.tool}  ${candidate.outcome.status}  ` +
        `streak ${candidate.streak.length}/${candidate.streak.threshold}  entries ${candidate.evidence.firstObservedEntryId}..${candidate.evidence.crossingEntryId}`);
      lines.push(`      operation sha256:${candidate.operation.arguments}  outcome sha256:${candidate.outcome.result}`);
      if (candidate.history === 'incomplete') lines.push(`      history incomplete: ${candidate.historyReason}`);
    }
  }
  if (report.candidates.length > 0) {
    lines.push('A candidate is an observed repetition. It was not sent, it cancelled nothing and it holds no slot.');
  } else {
    lines.push('No repetition candidate was observed. That is not proof of health: see the history line and the thresholds in docs/execution-health.md.');
  }
  return lines.join('\n');
}

const USAGE = [
  'Usage: node scripts/execution-health.mjs --db <path> [--json] [--conversation <id>]...',
  '',
  '  --db <path>           the worker\'s harness.sqlite, opened read-only',
  '  --conversation <id>   restrict to one Pi conversation ID; repeat for more',
  '  --json                machine-readable report (the default is the human summary)',
  '',
  'Reads the retained Pi entries and reports repetition candidates. It writes no row, ledger or',
  'state file, sends no wake, cancels nothing and changes no admission, inference, dispatch or',
  'slot behaviour.',
].join('\n');

function parseArgs(argv) {
  const options = { db: undefined, json: false, conversations: [], help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--help' || argument === '-h') { options.help = true; continue; }
    if (argument === '--json') { options.json = true; continue; }
    if (argument === '--db') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new ExecutionEvidenceError('--db needs a path');
      options.db = value;
      index += 1;
      continue;
    }
    if (argument === '--conversation') {
      const value = argv[index + 1];
      if (!value || !/^[1-9][0-9]*$/.test(value)) throw new ExecutionEvidenceError('--conversation needs a positive integer ID');
      options.conversations.push(Number(value));
      index += 1;
      continue;
    }
    throw new ExecutionEvidenceError('unknown argument; see --help');
  }
  return options;
}

export function run(argv) {
  const options = parseArgs(argv);
  if (options.help) return { code: 0, output: USAGE };
  if (!options.db) throw new ExecutionEvidenceError('--db is required');
  const executions = readRetainedExecutions(options.db, { conversations: options.conversations });
  const report = { ...executionHealthReport(executions), source: { readOnly: true } };
  if (options.json) return { code: 0, output: JSON.stringify(report, null, 2) };
  return { code: 0, output: renderReport(report) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const result = run(process.argv.slice(2));
    if (result.output) process.stdout.write(`${result.output}\n`);
    process.exitCode = result.code;
  } catch (error) {
    process.stderr.write(`execution-health: ${error.message}\n`);
    process.exitCode = 1;
  }
}
