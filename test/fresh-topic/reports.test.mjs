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

const tag = 'TOPIC_Researcher_1_END';
const task = ['Researcher', 'Use invented data.', tag].join('\n');
function fixture() {
  const input = { id: 8, conversationId: 2, kind: 'pi.harness.input',
    data: { author: { kind: 'conversation', conversation: '1', name: 'main', main: true } },
    model: [{ role: 'user', content: [
      { type: 'text', text: '<sender kind="conversation" conversation="1" name="main"/>' },
      { type: 'text', text: task },
    ] }] };
  const answer = { id: 11, conversationId: 2, kind: 'pi.assistant', model: [{ role: 'assistant',
    stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify(report) }] }] };
  const items = [input, answer];
  const h = { session: 'fixture', harness: async () => ({ durable: {
    conversation: async () => ({ entries: async () => ({ items: structuredClone(items) }) }),
  } }) };
  return { h, items, input };
}

test('closed status, evidence count and action agree for all four coverage combinations', () => {
  for (const gaps of [true, false]) for (const failures of [0, 1]) {
    const valid = { ...report, scanned: 3, gaps, failures, status: gaps ? 'incomplete' : 'observed',
      evidence: failures ? [randomUUID()] : [],
      nextAction: gaps ? 'review-coverage' : failures ? 'review-evidence' : 'no-action' };
    assert.deepEqual(validateReport(valid), valid);
    for (const nextAction of ['no-action', 'review-coverage', 'review-evidence']) {
      if (nextAction !== valid.nextAction) assert.throws(() => validateReport({ ...valid, nextAction }));
    }
    assert.throws(() => validateReport({ ...valid, failures: 1 - failures }));
    assert.throws(() => validateReport({ ...valid, gaps: !gaps }));
  }
  let accessed = false;
  const evidence = [randomUUID()];
  Object.defineProperty(evidence, 0, { get() { accessed = true; return randomUUID(); } });
  assert.throws(() => validateReport({ ...report, scanned: 1, failures: 1, evidence }));
  assert.throws(() => validateReport(new Proxy(report, { get() { accessed = true; } })));
  assert.equal(accessed, false);
});

test('exact task, sender, native conversation and pinned input survive rechecks', async t => {
  const { h, input, items } = fixture();
  const db = openReports(':memory:', actor => actor === 'owner');
  t.after(() => db.close());
  assert.throws(() => db.reserve('owner', h.session, tag, task + '\nTOPIC_Researcher_2_END'));
  const ref = db.reserve('owner', h.session, tag, task);
  assert.throws(() => db.reserve('owner', h.session, tag, task));
  assert.equal(db.verify('owner', report), null);
  await assert.rejects(db.bind('other', ref, '2', h));
  await assert.rejects(db.bind('owner', ref, '1', h));
  for (const alter of [
    e => { e.model[0].content[1].text = task.replace('Researcher', 'Investigator'); },
    e => { e.model[0].content[1].text += '\nTOPIC_Researcher_2_END'; },
    e => { e.data.author.kind = 'person'; }, e => { e.conversationId = 3; },
    e => { e.model[0].role = 'assistant'; }, e => { e.model[0].content.push({ type: 'text', text: tag }); },
  ]) {
    items[0] = structuredClone(input);
    alter(items[0]);
    await assert.rejects(db.bind('owner', ref, '2', h));
  }
  items[0] = input;
  items.push({ ...input, id: 10 });
  await assert.rejects(db.bind('owner', ref, '2', h));
  items.pop();
  await db.bind('owner', ref, '2', h);
  await assert.rejects(db.bind('owner', ref, '2', h));
  input.id++;
  await assert.rejects(db.search('owner', ref, h));
  await assert.rejects(db.reconcile('owner', ref, h));
  assert.equal(db.read('owner', ref), null);
  input.id--;
  await db.reconcile('owner', ref, h);
  assert.deepEqual(db.verify('owner', report), report);
});

test('every operation requires literal true, even after awaits; rejected proofs are consumed', async t => {
  const { h } = fixture();
  let proof = () => true;
  const db = openReports(':memory:', () => proof());
  t.after(() => db.close());
  const ref = db.reserve('owner', h.session, tag, task);
  const bind = () => db.bind('owner', ref, '2', h);
  const reconcile = () => db.reconcile('owner', ref, h);
  const search = () => db.search('owner', ref, h);
  function revokeDuringCall() {
    let first = true;
    proof = () => { if (!first) return Promise.reject(Error('revoked')); first = false; return true; };
  }
  revokeDuringCall();
  await assert.rejects(bind(), /unavailable/);
  proof = () => true;
  await bind();
  for (const operation of [reconcile, search]) {
    revokeDuringCall();
    await assert.rejects(operation(), /unavailable/);
  }
  proof = () => true;
  assert.equal(db.read('owner', ref), null);
  await reconcile();
  for (const bad of [() => 1, () => ({}), () => 'true', () => false, () => { throw Error('no'); },
    async () => true, async () => false, async () => { throw Error('denied'); }]) {
    proof = bad;
    assert.throws(() => db.reserve('owner', h.session, 'other', 'other'), /unavailable/);
    assert.throws(() => db.pending('owner', h.session), /unavailable/);
    assert.throws(() => db.read('owner', ref), /unavailable/);
    assert.equal(db.verify('owner', report), null);
    for (const operation of [bind, reconcile, search]) await assert.rejects(operation(), /unavailable/);
  }
  await new Promise(resolve => setImmediate(resolve));
});
