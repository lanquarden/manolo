import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { controls, openBroker, receipt, unavailable } from './fixture.mjs';
import { provision } from './ledger.mjs';

const sample = { status: 200, type: 'application/json', body: JSON.stringify({
  entity_id: 'binary_sensor.example', state: 'on', attributes: { friendly_name: 'PRIVATE-RESPONSE-CANARY' },
}) };

function trial(t) {
  const dir = mkdtempSync(join(tmpdir(), 'broker-owner-')), path = join(dir, 'retained.sqlite');
  const witness = provision(path), authority = controls();
  const a = Symbol(), b = Symbol(), ownerA = Symbol(), ownerB = Symbol();
  authority.requester(a, ['a']); authority.requester(b, ['b']);
  authority.owner(ownerA, 'owner-a'); authority.owner(ownerB, 'owner-b');
  authority.policy('a', 1); authority.policy('b', 1);
  const counts = [0, 0, 0];
  function sql(statement) {
    const db = new DatabaseSync(path, { readOnly: true });
    try { return db.prepare(statement).all().map(row => ({ ...row })); } finally { db.close(); }
  }
  const stages = () => sql('SELECT stage FROM requests ORDER BY trace').map(x => x.stage);
  const mock = {
    response: sample,
    async pause() {},
    openSecret() {
      assert.ok(stages().includes('consumed'));
      assert.ok(sql("SELECT seq FROM audit WHERE actor = 'owner' AND disposition = 'consumed'").length);
      counts[0]++;
    },
    async readItem(expected) { counts[1]++; return expected; },
    async readState(target) {
      assert.ok(stages().includes('dispatched'));
      assert.deepEqual(target, { authority: 'state.invalid', peer: 'synthetic-state-peer', method: 'GET', path: '/api/states/binary_sensor.example' });
      counts[2]++;
      return this.response;
    },
  };
  const open = () => openBroker(path, witness, authority, mock);
  const broker = open();
  t.after(() => { broker.stop(); rmSync(dir, { recursive: true, force: true }); });
  const propose = (key = a, body = '{}', operation = 'ha-state-v1') => broker.propose(key, operation, body);
  const attest = (review, key = ownerA) => authority.assert(key, review.review, review.challenge);
  const issue = () => { propose(); return broker.review(ownerA, 'a'); };
  return { a, b, ownerA, ownerB, path, witness, authority, mock, counts, sql, stages, open, broker, propose, attest, issue };
}

test('no caller-controlled scope, payload, protocol or correlated response', async (t) => {
  const f = trial(t), { a, b, ownerA, ownerB, authority, broker, propose, stages, counts } = f;
  const ambiguous = Symbol(); authority.requester(ambiguous, ['a', 'b']);
  for (const key of [ambiguous, Symbol(), 'a', ownerA]) assert.equal(propose(key), receipt);
  for (const body of [null, 0, {}, [], '{}{}', '{}\u2028', '\ufeff{}', '{'.padEnd(64) + '}',
    '[]', 'null', '{"__proto__":{}}', '{"home":"b"}', '{"operation":"write"}', '{"entity":"other"}',
    '{"owner":"owner-b"}', '{"callback":"fake.invalid"}', '{"task":"private"}', '{"text":"free"}']) {
    assert.equal(propose(a, body), receipt);
  }
  for (const op of ['check-status', 'status-v1', 'ha-state-v2', 'execute', 'status', 'result']) assert.equal(propose(a, '{}', op), receipt);
  authority.policy('a', 1, { enabled: false }); assert.equal(propose(), receipt);
  assert.deepEqual(stages(), []);
  authority.policy('a', 1);
  assert.equal(propose(a, ' \n{\t}\r'), receipt);
  assert.equal(broker.review(ownerB, 'a'), unavailable);
  assert.equal(broker.review(a, 'a'), unavailable);
  broker.revoke(b, 'a'); broker.revoke(ownerB, 'a');
  assert.equal(await broker.confirm(a, 'a', Symbol()), unavailable);
  assert.deepEqual(stages(), ['pending']);
  assert.deepEqual(counts, [0, 0, 0]);
  assert.equal(broker.execute, undefined);
  assert.equal(broker.result, undefined);
});

test('independent exact owner review, swapped proofs, replacement, races, one durable read', async (t) => {
  const { b, ownerA, ownerB, broker, attest, propose, counts, issue, stages } = trial(t);
  const replaced = issue(), review = broker.review(ownerA, 'a');
  const display = JSON.parse(review.review);
  assert.deepEqual(display, {
    protocol: 'ha-state-v1', audience: 'owner-a', requester: 'a', home: 'home-a', untrustedProposal: true,
    operation: 'read-state', target: { authority: 'state.invalid', peer: 'synthetic-state-peer', method: 'GET', path: '/api/states/binary_sensor.example' },
    item: { authority: 'item.invalid', peer: 'synthetic-item-peer', account: 'example-account', version: 1 },
    inventory: 1, secretAccess: true, output: 'on/off', revision: 1, generation: 1, trace: 1, expires: 130,
  });
  assert.ok((await Promise.all(Array.from({ length: 10 }, async () => propose()))).every(answer => answer === receipt));
  propose(b);
  const other = broker.review(ownerB, 'b');
  for (const proof of [attest(replaced), attest(review, ownerB), attest(other, ownerB), Symbol(),
    attest({ ...review, review: review.review.replace('home-a', 'home-b') })]) {
    assert.equal(await broker.confirm(ownerA, 'a', proof), unavailable);
  }
  assert.deepEqual(counts, [0, 0, 0]);
  const proof = attest(review);
  assert.deepEqual(await Promise.all([
    broker.confirm(ownerA, 'a', proof), broker.confirm(ownerA, 'a', proof), broker.confirm(ownerA, 'a', attest(review)),
  ]), [{ state: 'on' }, unavailable, unavailable]);
  assert.deepEqual(counts, [1, 1, 1]);
  assert.equal(propose(), receipt);
  assert.equal(broker.review(ownerA, 'a'), unavailable);
  assert.equal(broker.review(ownerB, 'a'), unavailable);
  assert.deepEqual(stages(), ['settled', 'pending']);
});

for (const [boundary, expected] of [
  ['before-secret', [0, 0, 0]], ['before-item', [1, 0, 0]],
  ['before-dispatch', [1, 1, 0]], ['before-release', [1, 1, 1]],
]) {
  for (const change of ['revoke', 'disable', 'rotate', 'remove-owner', 'expire']) {
    test(`${change} at ${boundary} leaves prior effects only and no result`, async (t) => {
      const { mock, broker, issue, counts, ownerA, ownerB, authority, attest, propose, stages } = trial(t);
      mock.pause = async (label) => {
        if (label !== boundary) return;
        assert.equal(propose(), receipt);
        assert.equal(broker.review(ownerB, 'a'), unavailable);
        switch (change) {
          case 'revoke': broker.revoke(ownerA, 'a'); break;
          case 'disable': authority.policy('a', 1, { enabled: false }); break;
          case 'rotate': authority.policy('a', 2); break;
          case 'remove-owner': authority.removeOwner(ownerA); break;
          case 'expire': authority.advance(30); break;
        }
      };
      const proof = attest(issue());
      assert.equal(await broker.confirm(ownerA, 'a', proof), unavailable);
      assert.deepEqual(counts, expected);
      assert.deepEqual(stages(), ['withheld']);
      assert.equal(await broker.confirm(ownerA, 'a', proof), unavailable);
      assert.equal(propose(), receipt);
      assert.equal(broker.review(ownerA, 'a'), unavailable);
    });
  }
}

test('exact owner denial is terminal; forged denials cannot revoke and confirm replay never reads', async (t) => {
  const f = trial(t);
  const review = f.issue();
  const forged = [
    [f.ownerB, 'a', f.authority.assert(f.ownerB, review.review, review.challenge, 'deny')],
    [f.ownerA, 'a', f.authority.assert(f.ownerA, review.review.replace('home-a', 'home-b'), review.challenge, 'deny')],
    [f.ownerA, 'a', f.authority.assert(f.ownerA, review.review, Symbol(), 'deny')],
    [f.ownerA, 'a', f.authority.assert(f.ownerA, review.review, review.challenge, 'reject')],
    [f.ownerA, 'b', f.authority.assert(f.ownerA, review.review, review.challenge, 'deny')],
  ];
  for (const [key, scope, proof] of forged) {
    assert.equal(await f.broker.confirm(key, scope, proof), unavailable);
    assert.deepEqual(f.stages(), ['pending']);
    assert.deepEqual(f.counts, [0, 0, 0]);
  }
  assert.deepEqual(f.sql('SELECT actor, disposition FROM audit ORDER BY seq'), [
    { actor: 'proposer', disposition: 'pending' },
  ]);
  const beforeRestart = f.authority.assert(f.ownerA, review.review, review.challenge, 'confirm');
  const afterRestart = f.authority.assert(f.ownerA, review.review, review.challenge, 'confirm');
  const denial = f.authority.assert(f.ownerA, review.review, review.challenge, 'deny');
  assert.equal(await f.broker.confirm(f.ownerA, 'a', denial), unavailable);
  assert.deepEqual(f.stages(), ['revoked']);
  assert.deepEqual(f.sql('SELECT actor, disposition FROM audit ORDER BY seq'), [
    { actor: 'proposer', disposition: 'pending' },
    { actor: 'owner', disposition: 'revoked' },
  ]);
  assert.deepEqual(f.counts, [0, 0, 0]);
  assert.equal(f.broker.review(f.ownerA, 'a'), unavailable);
  // Replaying the already-minted confirmation proof before restart reads nothing.
  assert.equal(await f.broker.confirm(f.ownerA, 'a', beforeRestart), unavailable);
  assert.deepEqual(f.counts, [0, 0, 0]);
  f.broker.stop();
  const next = f.open();
  t.after(() => next.stop());
  assert.deepEqual(f.stages(), ['revoked']);
  assert.deepEqual(f.counts, [0, 0, 0]);
  assert.equal(next.propose(f.a, 'ha-state-v1', '{}'), receipt);
  assert.equal(next.review(f.ownerA, 'a'), unavailable);
  // Replaying a minted confirmation proof and a fresh proof for the old
  // challenge after restart still reads and dispatches nothing under unchanged policy.
  assert.equal(await next.confirm(f.ownerA, 'a', afterRestart), unavailable);
  assert.equal(await next.confirm(f.ownerA, 'a', f.authority.assert(f.ownerA,
    review.review, review.challenge, 'confirm')), unavailable);
  assert.deepEqual(f.counts, [0, 0, 0]);
});

test('deny, pending revoke, same-generation revision change and expiry reject unspent approval', async (t) => {
  const { authority, broker, issue, ownerA, propose, counts, stages, attest } = trial(t);
  const first = issue();
  const deny = authority.assert(ownerA, first.review, first.challenge, 'deny');
  assert.equal(await broker.confirm(ownerA, 'a', deny), unavailable);
  authority.policy('a', 1, { revision: 2 });
  assert.equal(broker.review(ownerA, 'a'), unavailable);
  assert.equal(await broker.confirm(ownerA, 'a', attest(first)), unavailable);
  broker.revoke(ownerA, 'a');
  assert.deepEqual(stages(), ['revoked']);
  authority.policy('a', 2);
  assert.equal(propose(), receipt); // Rate limit across generations until the previous window expires.
  assert.deepEqual(stages(), ['revoked']);
  authority.advance(30);
  const second = issue();
  authority.advance(30);
  assert.equal(await broker.confirm(ownerA, 'a', attest(second)), unavailable);
  assert.deepEqual(stages(), ['revoked', 'pending']);
  assert.deepEqual(counts, [0, 0, 0]);
});

for (const [label, response, expected] of [
  ['off', { ...sample, body: sample.body.replace('"on"', '"off"') }, { state: 'off' }],
  ['wrong entity', { ...sample, body: sample.body.replace('example', 'incorrect') }],
  ['unknown', { ...sample, body: sample.body.replace('"on"', '"unknown"') }],
  ['unavailable', { ...sample, body: sample.body.replace('"on"', '"unavailable"') }],
  ['missing', { ...sample, body: sample.body.replace('"state":"on",', '') }],
  ['non-string', { ...sample, body: sample.body.replace('"on"', 'true') }],
  ['oversized', { ...sample, body: sample.body + ' '.repeat(1024) }],
  ['malformed', { ...sample, body: sample.body.slice(0, -1) }],
  ['duplicate decoded key', { ...sample, body: sample.body.replace('"state":', '"st\\u0061te":"off","state":') }],
  ['duplicate nested key', { ...sample, body: sample.body.replace('"friendly_name":', '"friendly_name":"again","friendly_name":') }],
  ['redirect', { ...sample, status: 302 }], ['wrong media type', { ...sample, type: 'text/html' }],
]) {
  test(`fixed provider result: ${label}, no sensitive result persisted or shared`, async (t) => {
    const { mock, broker, issue, counts, ownerA, ownerB, path, sql, attest, propose } = trial(t);
    mock.response = response;
    assert.deepEqual(await broker.confirm(ownerA, 'a', attest(issue())), expected ?? unavailable);
    assert.deepEqual(counts, [1, 1, 1]);
    assert.equal(propose(), receipt);
    for (const viewer of [ownerA, ownerB]) assert.equal(broker.review(viewer, 'a'), unavailable);
    assert.deepEqual(sql('SELECT * FROM requests'), [{ trace: 1, scope: 'a', generation: 1, expires: 130,
      stage: expected ? 'settled' : 'withheld', revoked: 0 }]);
    assert.deepEqual(sql('SELECT actor, disposition FROM audit ORDER BY seq'), [
      { actor: 'proposer', disposition: 'pending' }, { actor: 'owner', disposition: 'consumed' },
      { actor: 'broker', disposition: 'dispatched' }, { actor: 'broker', disposition: expected ? 'settled' : 'withheld' },
    ]);
    const bytes = readFileSync(path);
    for (const value of ['PRIVATE-RESPONSE-CANARY', 'binary_sensor.example', 'example-account', 'state.invalid', 'owner-a', 'home-a']) {
      assert.equal(bytes.includes(value), false);
    }
  });
}

test('unexpected item/version cannot dispatch', async (t) => {
  const { mock, counts, broker, issue, attest, ownerA, stages } = trial(t);
  mock.readItem = async (item) => { counts[1]++; return { ...item, version: 2 }; };
  assert.equal(await broker.confirm(ownerA, 'a', attest(issue())), unavailable);
  assert.deepEqual(counts, [1, 1, 0]);
  assert.deepEqual(stages(), ['withheld']);
});

test('restart retires unused approvals; a second writer or stale confirmation cannot act', async (t) => {
  const { open, broker, issue, counts, ownerA, attest, a, stages } = trial(t);
  const proof = attest(issue());
  assert.throws(open, /continuity unavailable/);
  broker.stop();
  const next = open(); t.after(() => next.stop());
  assert.deepEqual(stages(), ['retired']);
  assert.equal(next.propose(a, 'ha-state-v1', '{}'), receipt);
  assert.equal(next.review(ownerA, 'a'), unavailable);
  assert.equal(await next.confirm(ownerA, 'a', proof), unavailable);
  assert.deepEqual(counts, [0, 0, 0]);
});

for (const [boundary, oldStage, expected] of [
  ['before-secret', 'consumed', [0, 0, 0]], ['before-item', 'consumed', [1, 0, 0]],
  ['before-dispatch', 'consumed', [1, 1, 0]], ['before-release', 'dispatched', [1, 1, 1]],
]) {
  test(`writer interrupted at ${boundary}: restart records unknown and stops all new work`, async (t) => {
    const { mock, broker, issue, counts, ownerA, ownerB, a, b, authority, attest, open, stages } = trial(t);
    let entered, resume;
    const paused = new Promise(resolve => { entered = resolve; });
    const hold = new Promise(resolve => { resume = resolve; });
    mock.pause = async (label) => { if (label === boundary) { entered(); await hold; } };
    const proof = attest(issue());
    const confirmation = broker.confirm(ownerA, 'a', proof);
    await paused;
    assert.deepEqual(stages(), [oldStage]);
    broker.stop();
    const next = open(); t.after(() => next.stop());
    resume();
    assert.equal(await confirmation, unavailable);
    assert.deepEqual(stages(), ['unknown']);
    authority.policy('a', 2); authority.advance(31);
    for (const [key, owner, scope] of [[a, ownerA, 'a'], [b, ownerB, 'b']]) {
      assert.equal(next.propose(key, 'ha-state-v1', '{}'), receipt);
      assert.equal(next.review(owner, scope), unavailable);
    }
    assert.equal(await next.confirm(ownerA, 'a', proof), unavailable);
    assert.deepEqual(counts, expected);
  });
}

test('lost confirmation response is never persisted, re-read or resendable on reopen', async (t) => {
  const { broker, issue, ownerA, attest, counts, a, open, stages } = trial(t);
  const proof = attest(issue());
  await broker.confirm(ownerA, 'a', proof); // Intentionally drop the response after local settlement.
  broker.stop();
  const next = open(); t.after(() => next.stop());
  assert.deepEqual(stages(), ['settled']);
  assert.equal(next.propose(a, 'ha-state-v1', '{}'), receipt);
  assert.equal(next.review(ownerA, 'a'), unavailable);
  assert.equal(await next.confirm(ownerA, 'a', proof), unavailable);
  assert.deepEqual(counts, [1, 1, 1]);
});

for (const [label, boundary, expected] of [
  ['consume', null, [0, 0, 0]], ['dispatch', 'before-dispatch', [1, 1, 0]], ['settlement', 'before-release', [1, 1, 1]],
]) {
  test(`SQL commit without witness acknowledgement at ${label} stops; restart does not repair`, async (t) => {
    const { broker, issue, ownerA, attest, witness, mock, open, path, propose, counts } = trial(t);
    const proof = attest(issue());
    if (!boundary) witness.failNextPublish = true;
    mock.pause = async (phase) => { if (phase === boundary) witness.failNextPublish = true; };
    assert.equal(await broker.confirm(ownerA, 'a', proof), unavailable);
    assert.equal(propose(), receipt);
    const after = readFileSync(path);
    assert.throws(open, /continuity unavailable/);
    assert.deepEqual(readFileSync(path), after);
    assert.deepEqual(counts, expected);
  });
}

for (const fault of ['missing', 'old snapshot', 'unknown format', 'witness unavailable']) {
  test(`${fault} at restart refuses without bootstrap or rollback`, async (t) => {
    const { broker, open, path, counts, issue, witness } = trial(t);
    const old = readFileSync(path);
    issue();
    broker.stop();
    if (fault === 'missing') unlinkSync(path);
    if (fault === 'old snapshot') writeFileSync(path, old);
    if (fault === 'witness unavailable') witness.available = false;
    if (fault === 'unknown format') {
      const db = new DatabaseSync(path);
      try { db.exec('PRAGMA user_version=9'); } finally { db.close(); }
    }
    const after = fault === 'missing' ? undefined : readFileSync(path);
    assert.throws(open, /history absent|history format refused|continuity unavailable/);
    if (after) assert.deepEqual(readFileSync(path), after);
    else assert.throws(() => readFileSync(path), { code: 'ENOENT' });
    assert.deepEqual(counts, [0, 0, 0]);
  });
}

test('duplicate proposal preserves active review and proposer receipts match across owner outcomes', async (t) => {
  const first = trial(t);
  const review = first.issue();
  for (let i = 0; i < 5; i++) assert.equal(first.propose(), receipt);
  // The original review and challenge remain valid across duplicate proposals.
  assert.deepEqual(await first.broker.confirm(first.ownerA, 'a', first.attest(review)), { state: 'on' });
  assert.equal(first.propose(), receipt); // settled outcome receipt unchanged
  assert.deepEqual(Object.keys(receipt), ['status']);
  assert.equal(Object.isFrozen(receipt), true);

  for (const outcome of ['deny', 'revoke', 'expire', 'disable', 'ambiguous', 'invalid']) {
    const f = trial(t);
    if (outcome === 'ambiguous') {
      const amb = Symbol();
      f.authority.requester(amb, ['a', 'b']);
      assert.equal(f.propose(amb), receipt);
    } else if (outcome === 'invalid') {
      assert.equal(f.propose(f.a, '{"home":"b"}'), receipt);
    } else if (outcome === 'disable') {
      f.authority.policy('a', 1, { enabled: false });
      assert.equal(f.propose(), receipt);
    } else if (outcome === 'deny') {
      const pending = f.issue();
      assert.equal(f.propose(), receipt);
      assert.equal(await f.broker.confirm(f.ownerA, 'a',
        f.authority.assert(f.ownerA, pending.review, pending.challenge, 'deny')), unavailable);
      assert.equal(f.propose(), receipt);
    } else if (outcome === 'revoke') {
      f.issue();
      f.broker.revoke(f.ownerA, 'a');
      assert.equal(f.propose(), receipt);
    } else if (outcome === 'expire') {
      f.issue();
      f.authority.advance(30);
      assert.equal(f.propose(), receipt);
    }
  }
});

test('revocation after settlement cannot recall or persist the bit or admit another owner', async (t) => {
  const f = trial(t);
  assert.deepEqual(await f.broker.confirm(f.ownerA, 'a', f.attest(f.issue())), { state: 'on' });
  const before = [...f.counts];
  f.broker.revoke(f.ownerA, 'a');
  f.broker.revoke(f.ownerB, 'a');
  assert.deepEqual(f.counts, before);
  assert.deepEqual(f.stages(), ['settled']);
  assert.equal(f.broker.review(f.ownerA, 'a'), unavailable);
  assert.equal(f.broker.review(f.ownerB, 'a'), unavailable);
  assert.equal(await f.broker.confirm(f.ownerA, 'a', Symbol()), unavailable);
  assert.equal(f.propose(), receipt);
  f.broker.stop();
  const next = f.open();
  t.after(() => next.stop());
  assert.equal(next.review(f.ownerA, 'a'), unavailable);
  assert.equal(next.review(f.ownerB, 'a'), unavailable);
  assert.equal(await next.confirm(f.ownerA, 'a', Symbol()), unavailable);
  assert.deepEqual(f.counts, before);
});

test('witness loss alone while running stops at the next fence and blocks restart work', async (t) => {
  const f = trial(t);
  f.mock.pause = async (phase) => {
    if (phase === 'before-release') f.witness.available = false;
  };
  assert.equal(await f.broker.confirm(f.ownerA, 'a', f.attest(f.issue())), unavailable);
  assert.deepEqual(f.counts, [1, 1, 1]);
  assert.equal(f.propose(), receipt);
  assert.equal(f.broker.review(f.ownerA, 'a'), unavailable);
  assert.throws(f.open, /continuity unavailable/);
  f.witness.available = true;
  const next = f.open();
  t.after(() => next.stop());
  assert.deepEqual(f.stages(), ['unknown']);
  assert.equal(next.propose(f.a, 'ha-state-v1', '{}'), receipt);
  assert.equal(next.review(f.ownerA, 'a'), unavailable);
  assert.equal(await next.confirm(f.ownerA, 'a', Symbol()), unavailable);
  assert.deepEqual(f.counts, [1, 1, 1]);
});

test('in-place history replacement while running stops at the next fence', async (t) => {
  const f = trial(t);
  f.mock.pause = async (phase) => {
    if (phase !== 'before-item') return;
    const copy = readFileSync(f.path);
    unlinkSync(f.path);
    writeFileSync(f.path, copy, { mode: 0o600 });
  };
  assert.equal(await f.broker.confirm(f.ownerA, 'a', f.attest(f.issue())), unavailable);
  assert.deepEqual(f.counts, [1, 0, 0]);
  assert.equal(f.propose(), receipt);
  assert.equal(f.broker.review(f.ownerA, 'a'), unavailable);
});

test('witness loss or history removal while running stops at the next fence', async (t) => {
  const { broker, path, open, issue, ownerA, attest, mock, counts, witness } = trial(t);
  mock.pause = async (phase) => { if (phase === 'before-item') { witness.available = false; unlinkSync(path); } };
  assert.equal(await broker.confirm(ownerA, 'a', attest(issue())), unavailable);
  assert.deepEqual(counts, [1, 0, 0]);
  assert.throws(open, /continuity unavailable/);
  witness.available = true;
  assert.throws(open, /history absent/);
});

test('rollback after ambiguous commit cannot resurrect the last acknowledged state', async (t) => {
  const { broker, issue, ownerA, attest, witness, open, path, counts } = trial(t);
  const proof = attest(issue());
  const pending = readFileSync(path);
  witness.failNextPublish = true;
  assert.equal(await broker.confirm(ownerA, 'a', proof), unavailable);
  writeFileSync(path, pending);
  assert.throws(open, /continuity unavailable/);
  assert.deepEqual(readFileSync(path), pending);
  assert.deepEqual(counts, [0, 0, 0]);
});

test('re-enrollment of the same owner name does not authorize an old confirmation response', async (t) => {
  const { broker, authority, issue, ownerA, attest, mock, counts, stages } = trial(t);
  mock.pause = async (label) => {
    if (label === 'before-release') authority.owner(ownerA, 'owner-a');
  };
  assert.equal(await broker.confirm(ownerA, 'a', attest(issue())), unavailable);
  assert.deepEqual(counts, [1, 1, 1]);
  assert.deepEqual(stages(), ['withheld']);
});
