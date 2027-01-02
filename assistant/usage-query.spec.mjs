import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareUsage, dimensions, queryUsage } from './usage-proof/usage-query.ts';

const baseline = { start: '2024-02-28', end: '2024-02-29' };
const current = { start: '2024-03-01', end: '2024-03-02' };
const all = { start: baseline.start, end: current.end, groupBy: 'workspace' };
const zero = {
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, tokens: 0, requests: 0,
  reported: 0, estimated: 0, billed: 0, estimates: 0, bills: 0, partialCache: 0,
};
function row(day, workspace, fields) {
  return Object.freeze({ ...zero, requests: 1, project: 'Same', session: 's', model: 'p / alias',
    provider: 'p', requested: 'alias', day, workspace, ...fields });
}
const rows = Object.freeze([
  row(baseline.start, 'a', { input: 10, output: 6, reasoning: 4, cacheRead: 8, cacheWrite: 2,
    tokens: 26, billed: 0.25, bills: 1, served: 'real', reported: 1, task: 't' }),
  row(baseline.end, 'b', { tokens: 17, partialCache: 1, estimated: 0.5, estimates: 1, served: '' }),
  row(baseline.end, '', { input: 2, tokens: 2 }),
  row(current.start, 'a', { input: 7, tokens: 7, task: 't' }),
  row(current.end, 'c', { output: 1, tokens: 1, task: 't' }),
  row(current.end, '', {}),
  row('2024-03-03', 'outside', { tokens: 999 }),
]);
const snapshot = Object.freeze({ rows });

test('independent ledger: every grouping partitions recorded counts and retains the total-only residual', () => {
  // 36 itemized tokens plus a separate 17-token total-only record. Reasoning is part of output.
  const expected = { input: 19, output: 7, cacheRead: 8, cacheWrite: 2, tokens: 53, requests: 6,
    reported: 1, estimated: 0.5, billed: 0.25, estimates: 1, bills: 1, partialCache: 1 };
  for (const groupBy of dimensions) {
    const result = queryUsage(snapshot, { ...all, groupBy });
    assert.deepEqual(result.rows, rows.slice(0, 6));
    const members = result.groups.flatMap(g => g.rows);
    assert.equal(members.length, 6);
    for (const r of result.rows) assert.equal(members.filter(member => member === r).length, 1);
    for (const [key, count] of Object.entries(expected)) {
      assert.equal(result.totals[key], count, key);
      assert.equal(result.groups.reduce((n, g) => n + g.counts[key], 0), count, `${groupBy}: ${key}`);
    }
  }
  const { groups } = queryUsage(snapshot, all);
  assert.deepEqual(groups.map(g => [g.value, g.counts.tokens]), [['a', 33], ['b', 17], ['Unknown', 2], ['c', 1]]);
  assert.equal(groups[1].counts.input, 0);
  assert.equal(groups[1].counts.output, 0);
});

test('all dimensions use their own keys; missing evidence never falls back to a model or project name', () => {
  const keys = 'workspace session provider requested served effort requestedEffort initiative grid sector agent task assignment assignmentSource trigger activity deliverable outcome'.split(' ');
  assert.deepEqual(dimensions, keys);
  const values = Object.fromEntries(keys.map(key => [key, `id:${key}`]));
  const marked = row(current.end, '', values);
  for (const groupBy of keys) {
    const result = queryUsage({ rows: [...rows, marked] }, { ...all, groupBy, filters: { [groupBy]: values[groupBy] } });
    assert.deepEqual(result.groups.map(g => g.value), [values[groupBy]]);
    assert.deepEqual(result.rows, [marked]);
  }
  const filtered = filters => queryUsage(snapshot, { ...all, groupBy: 'served', filters });
  assert.deepEqual(filtered({ served: 'Unknown' }).rows, rows.slice(1, 6));
  assert.deepEqual(filtered({ requested: 'alias', workspace: 'a', task: 't', served: 'Unknown' }).rows, [rows[3]]);
  const absent = filtered({ workspace: 'Same' });
  assert.deepEqual(absent.rows, []);
  assert.deepEqual(absent.groups, []);
  assert.equal(absent.totals.tokens, 0);
});

test('comparison separates unknown and unmatched groups in both windows without claims', () => {
  const selection = { groupBy: 'workspace', filters: { provider: 'p' } };
  const result = compareUsage(snapshot, { baseline, current, ...selection });
  const before = queryUsage(snapshot, { ...baseline, ...selection });
  const after = queryUsage(snapshot, { ...current, ...selection });
  assert.deepEqual(result, {
    baseline: before, current: after,
    matched: [{ value: 'a', baseline: before.groups[0].counts, current: after.groups[0].counts }],
    baselineOnly: before.groups.slice(1), currentOnly: after.groups.slice(1),
  });
  assert.deepEqual(result.baselineOnly.map(g => g.value), ['b', 'Unknown']);
  assert.deepEqual(result.currentOnly.map(g => g.value), ['c', 'Unknown']);
  assert.equal(result.baseline.totals.tokens, 45);
  assert.equal(result.current.totals.tokens, 8);
  const filtered = compareUsage(snapshot, { baseline, current, ...selection, filters: { task: 't' } });
  assert.equal(filtered.baseline.totals.requests, 1);
  assert.equal(filtered.current.totals.requests, 2);
});

test('invalid dates, selectors and comparison windows fail even on empty snapshots', () => {
  const empty = { rows: [] };
  for (const start of ['2023-02-29', '2024-02-30', '2024-2-28', '2024-02-28T00:00Z', '2024-03-03', null]) {
    assert.throws(() => queryUsage(empty, { ...all, start }), RangeError);
  }
  for (const filters of [null, [], 'x', { project: 'a' }, { task: 3 }, { constructor: 'a' }, { ['__proto__']: 'x' }]) {
    assert.throws(() => queryUsage(empty, { ...all, filters }), TypeError);
  }
  assert.throws(() => queryUsage(empty, { ...all, groupBy: 'tokens' }), TypeError);
  for (const range of [baseline, { start: baseline.end, end: current.start }, { ...current, end: current.start }]) {
    assert.throws(() => compareUsage(empty, { baseline, current: range, groupBy: 'agent' }), RangeError);
  }
});

test('assignment and source do not borrow task or trigger identities', () => {
  const item = row(current.start, 'a', { task: 't', trigger: 'manual' });
  for (const groupBy of ['assignment', 'assignmentSource']) {
    assert.equal(queryUsage({ rows: [item] }, { ...all, groupBy }).groups[0].value, 'Unknown');
  }
});

test('model and effort groups and filters require one shared known provider per matched pair', () => {
  for (const key of ['served', 'requested', 'effort', 'requestedEffort']) {
    const period = (day, providers) => providers.map(provider => row(day, 'a', { provider, [key]: 'same' }));
    for (const selection of [{ groupBy: key }, { groupBy: 'workspace', filters: { [key]: 'same' } }]) {
      const compare = (a, b) => compareUsage({ rows: [...period(baseline.start, a), ...period(current.end, b)] },
        { baseline, current, ...selection });
      assert.equal(compare(['p', 'p'], ['p']).matched.length, 1);
      for (const [a, b] of [
        [['p'], ['q']], [[undefined], [' ']], [['Unknown'], ['Unknown']], [['p', 'q'], ['p']],
        [['p'], ['p', undefined]], [['p', 'q'], ['p', 'q']],
      ]) {
        const result = compare(a, b);
        assert.deepEqual(result.matched, []);
        assert.deepEqual(result.baselineOnly, result.baseline.groups);
        assert.deepEqual(result.currentOnly, result.current.groups);
      }
    }
  }
});

test('evidence counts explicit reports, not rows, and keeps reasoning out of token arithmetic', () => {
  const data = { rows: [
    row(current.start, 'a', { requests: 4, output: 8, tokens: 8, reasoning: 5, reasoningReports: 2,
      elapsedMs: 150, elapsedReports: 3 }),
    row(current.end, 'a', { reasoning: 0, reasoningReports: 1, elapsedMs: 0, elapsedReports: 1 }),
    rows[1],
  ] };
  const result = queryUsage(data, all);
  assert.deepEqual(result.evidence, { reasoning: 5, reasoningReports: 3, elapsedMs: 150, elapsedReports: 4, residualTokens: 17 });
  assert.equal(result.totals.tokens, 25);
  assert.equal(result.totals.requests, 6);
  const filtered = queryUsage(data, { ...all, filters: { workspace: 'a' } });
  assert.deepEqual(filtered.evidence, { ...result.evidence, residualTokens: 0 });
  assert.deepEqual(result.groups.find(g => g.value === 'a').evidence, filtered.evidence);
  assert.equal(queryUsage(snapshot, all).evidence.residualTokens, 17);
});

test('every explicit Unknown filter preserves breakdowns but prevents a matched cohort', () => {
  for (const key of dimensions) {
    const groupBy = key === 'workspace' ? 'session' : 'workspace';
    const data = { rows: [baseline.start, current.start].flatMap(day => [
      row(day, 'a', { [key]: undefined, tokens: 3 }),
      row(day, 'a', { [key]: 'known', tokens: 7 }),
    ]) };
    const compare = filters => compareUsage(data, { baseline, current, groupBy, filters });
    for (const value of ['Unknown', '  ']) {
      const result = compare({ [key]: value });
      assert.deepEqual(result.matched, [], key);
      assert.deepEqual(result.baselineOnly, result.baseline.groups);
      assert.deepEqual(result.currentOnly, result.current.groups);
      for (const period of [result.baseline, result.current]) {
        assert.equal(period.groups.length, 1);
        assert.equal(period.totals.tokens, 3);
      }
    }
    assert.equal(compare({ [key]: 'known' }).matched.length, 1, key);
    assert.equal(compare({}).matched[0].current.tokens, 10, key);
  }
});

test('a known model and provider cannot make an unknown task filter match', () => {
  const data = { rows: [baseline.start, current.start].map(day => row(day, 'a', { task: 'Unknown' })) };
  const filters = { provider: 'p', requested: 'alias' };
  const compare = filters => compareUsage(data, { baseline, current, groupBy: 'workspace', filters });
  assert.equal(compare(filters).matched.length, 1);
  const mixed = compare({ ...filters, task: 'Unknown' });
  assert.deepEqual(mixed.matched, []);
  assert.equal(mixed.baselineOnly[0].counts.requests, 1);
  assert.equal(mixed.currentOnly[0].counts.requests, 1);
});
