import assert from 'node:assert/strict';
import test from 'node:test';
import { createPrivatePlanPolicy, readPrivatePlanGrant } from '../src/private-plan-policy.mjs';
import { openTurnStore } from '../src/turn-store.mjs';
import { fixture } from './helpers/plan-decision-fixture.mjs';

const owners = new Set(['owner-a', 'owner-b']);
const agent = 'primary';
const base = {
  owner: 'owner-a',
  agent,
  planAgent: 'pilot:user:ada',
  board: 'private/plan',
  canPost: true,
  canLabel: true,
  maxTasks: 3,
  allowedBlueprints: ['impl', 'review'],
};
const text = (overrides = {}) => JSON.stringify({ ...base, ...overrides });
const read = (raw = text(), opts = { owners, agent }) => readPrivatePlanGrant(raw, opts);

test('readPrivatePlanGrant is disabled for absent or empty input', () => {
  assert.equal(readPrivatePlanGrant(undefined, { owners, agent }), undefined);
  assert.equal(readPrivatePlanGrant('', { owners, agent }), undefined);
  assert.equal(readPrivatePlanGrant(undefined, {}), undefined);
  assert.equal(readPrivatePlanGrant('', {}), undefined);
});

test('readPrivatePlanGrant parses a strict grant and deep freezes it', () => {
  const grant = read();
  assert.deepEqual(grant, base);
  assert.ok(Object.isFrozen(grant));
  assert.ok(Object.isFrozen(grant.allowedBlueprints));
  assert.throws(() => { grant.owner = 'owner-b'; }, TypeError);
  assert.throws(() => { grant.allowedBlueprints.push('other'); }, TypeError);
  assert.throws(() => { grant.allowedBlueprints[0] = 'other'; }, TypeError);
});

test('readPrivatePlanGrant refuses malformed, oversized, non-exact and duplicate-member JSON', () => {
  for (const raw of [null, 42, {}, [], true]) assert.throws(() => read(raw));
  assert.throws(() => read('not json'));
  assert.throws(() => read('[]'));
  assert.throws(() => read('null'));
  assert.throws(() => read(`${text()}${' '.repeat(5000)}`));
  assert.throws(() => read(text({ extra: true })));
  const missing = JSON.stringify({ ...base, maxTasks: undefined });
  assert.throws(() => read(missing));
  assert.throws(() => read('{"owner":"owner-a","owner":"owner-b","agent":"primary",'
    + '"planAgent":"pilot:user:ada","board":"private/plan","canPost":true,"canLabel":true,'
    + '"maxTasks":3,"allowedBlueprints":["impl"]}'));
  assert.throws(() => read('{"\\u006fwner":"owner-a","owner":"owner-a","agent":"primary",'
    + '"planAgent":"pilot:user:ada","board":"private/plan","canPost":true,"canLabel":true,'
    + '"maxTasks":3,"allowedBlueprints":["impl"]}'));
});

test('readPrivatePlanGrant refuses identities outside the worker and options', () => {
  for (const owner of ['owner-c', 'device:pad', 'bad owner', 'a'.repeat(129)]) {
    assert.throws(() => read(text({ owner })), `${owner} owner`);
  }
  assert.throws(() => read(text({ agent: 'secondary' })));
  assert.throws(() => read(text(), { owners, agent: 'secondary' }));
  assert.throws(() => read(text(), { owners: ['owner-a'], agent }));
  assert.throws(() => read(text(), { owners, agent: 'bad agent' }));
  for (const planAgent of ['pilot:user', 'Pilot:user:ada', 'pilot:user:ADA', 'pilot:user:ada:extra', '']) {
    assert.throws(() => read(text({ planAgent })), `planAgent ${planAgent}`);
  }
});

test('readPrivatePlanGrant enforces board, permission and grant limits', () => {
  for (const patch of [
    { board: 'other/board' },
    { canPost: false },
    { canLabel: false },
    { canPost: 'true' },
    { canLabel: 1 },
    { maxTasks: 0 },
    { maxTasks: 101 },
    { maxTasks: 1.5 },
    { maxTasks: '3' },
    { allowedBlueprints: [] },
    { allowedBlueprints: 'impl' },
    { allowedBlueprints: ['Impl'] },
    { allowedBlueprints: ['impl', 'impl'] },
    { allowedBlueprints: Array.from({ length: 37 }, (_, i) => `b-${i}`) },
  ]) assert.throws(() => read(text(patch)), JSON.stringify(patch));
});

test('readPrivatePlanGrant errors do not echo raw grant data', () => {
  const secrets = [
    'SECRET-owner-token-7f3a',
    'SECRET-plan-agent-token-91bc',
    'SECRET-extra-value-5d2e',
  ];
  const cases = [
    `{"owner":"${secrets[0]}","agent":"primary"`,
    text({ owner: secrets[0] }),
    text({ planAgent: secrets[1] }),
    text({ [secrets[2]]: secrets[2] }),
    text({ allowedBlueprints: [secrets[2]] }),
  ];
  for (const raw of cases) {
    assert.throws(() => read(raw), err => {
      for (const secret of secrets) {
        assert.ok(!String(err).includes(secret));
        assert.ok(!String(err.stack).includes(secret));
      }
      return true;
    });
  }
});

test('readPrivatePlanGrant and the live policy share the same grant validation', t => {
  const fx = fixture();
  const turns = openTurnStore(':memory:');
  t.after(() => turns.db.close());
  const { owner, agent: mappedAgent, planAgent, admission } = fx.authority;
  const clientId = 'browser-turn-1';
  const turnKey = turns.key({ owner, agent: mappedAgent, id: clientId });
  const scope = turns.sessionKey({ owner, agent: mappedAgent });
  turns.admit({ owner, agent: mappedAgent, clientId, piTurn: turnKey, text: 'Please plan the work' });
  const catalog = structuredClone(fx.input.options.catalog);
  catalog.blueprints.impl.role = 'task';
  const grant = read(text({ owner, agent: mappedAgent, planAgent, allowedBlueprints: ['impl'] }));
  const state = {
    turn: { workSessions: true, isRoom: false, conversationId: 42, submissionId: 17, sessionId: scope },
    grant,
    catalog,
    globalContextRevision: null,
  };
  const policy = createPrivatePlanPolicy({ owner, agent: mappedAgent, planAgent, admission, turnStore: turns, current: () => state });
  policy.offerInput(turnKey, {
    offerId: 'offer-grant',
    declaration: {
      board: 'private/plan',
      channel: 'private/plan',
      idempotencyKey: 'plan-grant-1',
      tasks: [{ key: 'impl-1', blueprint: 'impl', assignment: 'Implement the approved step' }],
    },
  });
  state.grant = { ...grant, allowedBlueprints: ['impl', 'impl'] };
  assert.throws(() => policy.offerInput(turnKey, {
    offerId: 'offer-grant-duplicate',
    declaration: {
      board: 'private/plan',
      channel: 'private/plan',
      idempotencyKey: 'plan-grant-2',
      tasks: [{ key: 'impl-1', blueprint: 'impl', assignment: 'Implement the approved step' }],
    },
  }));
});
