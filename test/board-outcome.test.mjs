import assert from 'node:assert/strict';
import test from 'node:test';
import { basic } from '../fixtures/workspace-freshness.mjs';
import { outcomeFixture, sharedRelay, secret } from '../fixtures/shared-board.mjs';

const path = '/api/shared/team/tasks';
async function setup(t, enabled = true) {
  const { verification, facts, result } = outcomeFixture();
  const { state, base, logs } = await sharedRelay(t, { verification: enabled ? verification : undefined });
  const row = state.rows[0];
  row.task.result = result();
  const read = async (suffix = '/2', status = 200) => {
    const response = await fetch(base + path + suffix, { headers: basic });
    const text = await response.text();
    assert.equal(response.status, status);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    for (const needle of [secret, 'pilot:user:', 'private/plan', 'manolo.outcome', verification.instance,
      'a'.repeat(64), verification.publishers[0].publicKey]) {
      assert.ok(!text.includes(needle) && !logs().includes(needle));
    }
    const value = JSON.parse(text);
    return value.task ?? value.tasks?.[0];
  };
  return { state, facts, result, read, row };
}

test('a configured signer, not a mutable label or unsigned report, supplies the same closed evidence on both reads', async t => {
  const { facts, read, row, state, result } = await setup(t);
  row.labels['manolo.blueprint'] = 'review';
  const expected = { id: '2', epoch: 1, blueprint: 'review', state: 'completed', outcome: null,
    lead: null, assigned: 'ada', verified: facts };
  assert.deepEqual(await read('?blueprint=review&state=completed'), expected);
  assert.deepEqual(await read(), expected);
  for (const outcome of ['changes_requested', 'approved', 'rejected']) {
    row.task.result = result({ outcome });
    assert.deepEqual((await read()).verified, { ...facts, outcome });
  }
  assert.equal(state.requests.length, 10);
  state.status = 403;
  assert.equal(await read('', 403), undefined);
  assert.equal(await read('/2', 403), undefined);
});

test('trust is opt-in; a signature alone does not grant discovery or expose an unverified result', async t => {
  const { read } = await setup(t, false);
  assert.equal((await read()).outcome, null);
  assert.equal((await read('')).verified, undefined);
});

test('a proof cannot move across Board instances, handles, channels, attempts, or actors', async t => {
  const { result, read, row } = await setup(t);
  for (const scope of [{ instance: '0'.repeat(64) }, { board: 'elsewhere' }, { channel: 'private/other' },
    { id: '3' }, { epoch: 2 }, { assigned: 'pilot:user:grace' }]) {
    row.task.result = result({}, scope);
    assert.equal((await read()).verified, undefined);
  }
  const task = { ...row.task, result: result() };
  for (const patch of [{ for: null }, { for: 'pilot:user:grace' }, { claim: {} }, { epoch: 0 }, { state: 'canceled' }]) {
    row.task = { ...task, ...patch };
    assert.equal((await read('')).verified, undefined);
  }
});

test('wrong signer, unsupported encoding, changed evidence and even signed off-policy public aliases are suppressed', async t => {
  const { result, read, row } = await setup(t);
  const valid = result();
  const parts = valid.split(':');
  const suffix = valid.at(-1);
  const alternate = { A: 'B', Q: 'R', g: 'h', w: 'x' }[suffix]; // same bytes, noncanonical padding bits
  for (const value of [outcomeFixture().result(), valid + ':extra', valid + '=', valid.replace('v1', 'v2'),
    valid.slice(0, -1) + alternate, valid.replace('passed', 'approved'), valid.replace('d'.repeat(64), 'c'.repeat(64)),
    valid.replace('a'.repeat(64), 'b'.repeat(64)), valid.replace(parts.at(-1), 'A'.repeat(86)),
    result({ agent: 'other' }), result({ actor: 'other' }), result({ profile: 'review' }),
    result({ model: 'foreign' }), result({ blueprint: 'review' }), secret.repeat(50)]) {
    row.task.result = value;
    const card = await read();
    assert.equal(card.verified, undefined);
    assert.equal(card.outcome, null);
  }
});
