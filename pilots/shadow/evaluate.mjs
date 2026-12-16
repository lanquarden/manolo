import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { openTaskStore } from '../../src/task-store.mjs';
import { observe } from './observer.mjs';

// Labels and canned replies are independent columns, not predictions. null label = keep default.
// The final rows deliberately inject failures; do not infer population frequencies.
const cases = [
  ['author', 'Add a CSV exporter', 'implement', 'implement'],
  ['author', 'Explain the CLI flags in the manual', 'document', 'implement'],
  ['author', 'Help with the release', null, 'abstain'],
  ['author', 'Update the import guide', 'document', 'timeout'],
  ['author', 'Fix the importer', 'implement', 'provider'],
  ['reader', 'Write an FAQ', 'document', 'document'],
  ['reader', 'Implement a feature', null, 'implement'],
  ['reader', 'What next?', null, 'abstain'],
  ['reader', 'Document installation', 'document', 'cancelled'],
  ['reader', 'Write release notes', 'document', { choice: 'document' }],
  ['reader', 'Update the handbook', 'document', null],
];

function fixture(reply) {
  const caller = new AbortController();
  const model = () => {
    if (reply === 'provider') throw new Error('private fixture error');
    if (reply === 'cancelled') caller.abort();
    if (reply === 'timeout' || reply === 'cancelled') return new Promise(() => {});
    return reply;
  };
  return { model: reply === null ? undefined : model, signal: caller.signal };
}

export async function replay(request, observer) {
  const db = new DatabaseSync(':memory:');
  try {
    const store = openTaskStore(db);
    const ack = store.create({
      owner: request.caller, agent: 'fixture', scope: 'private', originTurnId: 'turn',
      title: 'Synthetic task', input: request.input, now: 1,
      blueprint: request.blueprint, profile: request.profile,
    });
    const pending = observer && observe(ack, request, observer);
    // Never use or wait for the verdict to claim work. Compare all fields except fresh IDs.
    const { id, execution_id, ...claim } = store.claim(2);
    assert.equal(id, ack.id);
    assert.ok(execution_id);
    return { claim, evidence: await pending };
  } finally {
    db.close();
  }
}

export async function evaluate() {
  const evidence = [];
  for (const [index, [caller, input, label, reply]] of cases.entries()) {
    const request = { caller, input };
    const baseline = await replay(request);
    const { claim, evidence: row } = await replay(request, fixture(reply));
    assert.deepEqual(claim, baseline.claim);
    assert.ok(row && (label === null || row.options.includes(label)));
    assert.equal(baseline.claim.blueprint_id, null);
    evidence.push({ scenario: index + 1, label, ...row });
  }
  return { kind: 'offline-scripted', decision: 'no-go', liveQuality: 'unmeasured', byCaller: summarize(evidence), evidence };
}

export function summarize(evidence) {
  const byCaller = {};
  for (const row of evidence) {
    const { label, caller } = row;
    const stats = byCaller[caller] ??= {
      total: 0, defaultCorrect: 0, suggestionOrDefaultCorrect: 0, answeredCorrect: 0,
      answered: 0, abstained: 0, failed: 0, failures: {},
      totalLatencyMs: 0, maxLatencyMs: 0, additionalUsd: 0,
    };
    const answered = row.outcome === 'answered';
    stats.total++;
    stats[row.outcome]++;
    if (row.outcome === 'failed') stats.failures[row.reason] = (stats.failures[row.reason] ?? 0) + 1;
    stats.defaultCorrect += Number(label === null);
    stats.suggestionOrDefaultCorrect += Number((answered ? row.value : null) === label);
    stats.answeredCorrect += Number(answered && row.value === label);
    stats.totalLatencyMs += row.latencyMs;
    stats.maxLatencyMs = Math.max(stats.maxLatencyMs, row.latencyMs);
    // Unknown spend (e.g. aborted before usage arrived) is never a free call.
    if (row.additionalUsd === null) stats.additionalUsd = null;
    else if (stats.additionalUsd !== null) stats.additionalUsd += row.additionalUsd;
  }
  return byCaller;
}

if (import.meta.main) console.log(JSON.stringify(await evaluate(), null, 2));
