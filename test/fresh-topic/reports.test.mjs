import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openReports, validateReport } from './reports.mjs';

const report = { reportId: randomUUID(), status: 'incomplete', gaps: true, scanned: 0,
  failures: 0, evidence: [], nextAction: 'review-coverage' };

test('closed report: empty evidence still needs an ID; gaps never claim observed coverage', () => {
  const checked = validateReport(report);
  assert.deepEqual(checked, report);
  assert.ok(Object.isFrozen(checked) && Object.isFrozen(checked.evidence));
  for (const patch of [{ reportId: undefined }, { reportId: 'ref' }, { status: 'observed' },
    { evidence: ['name'] }, { scanned: -1 }, { scanned: 1.5 }, { failures: 1 }, { gaps: 1 },
    { identity: 'other' }, { grant: true }, { nextAction: 'send' }, { note: 'text' }]) {
    assert.throws(() => validateReport({ ...report, ...patch }));
  }
});

test('reservation is not proof: only bound owner sees pending, no duplicate or replacement', () => {
  const owner = Symbol('owner'), other = Symbol('other');
  const db = openReports(':memory:', (actor, session) => actor === owner && session === 'fixture');
  try {
    const ref = db.reserve(owner, 'fixture', 'a');
    assert.throws(() => db.reserve(owner, 'elsewhere', 'a'));
    assert.throws(() => db.reserve(owner, 'fixture', 'a'));
    assert.throws(() => db.bind(other, ref, '2'));
    assert.throws(() => db.bind(owner, ref, '1'));
    db.bind(owner, ref, '2');
    assert.throws(() => db.bind(owner, ref, '3'));
    assert.equal(db.read(owner, ref), null);
    assert.equal(db.verify(owner, report), null);
    assert.equal(db.verify(owner, { ...report, reportId: ref }), null);
    assert.throws(() => db.read(other, ref));
  } finally { db.close(); }
});
