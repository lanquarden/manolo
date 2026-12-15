import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { outcomeBytes, outcomeLocator, outcomeNote } from '../src/board-outcome.mjs';
import { inspectBoard } from '../src/shared-board.mjs';

const channel = 'private/plan';
const board = 'team';
const path = '/api/shared/team/tasks';
const url = 'https://board.invalid';
const principal = 'pilot:user:ada';
const assigned = principal + '+impl';
const agent = 'personal';
const taskId = 'c'.repeat(32);

function fixture(t) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pin = { agent, actor: 'ada_impl', blueprint: 'impl', model: 'fixture-deep', profile: 'standard',
    revision: 'a'.repeat(64), catalogRevision: 'b'.repeat(64), outcome: 'passed' };
  const instance = 'e'.repeat(64);
  const scope = { instance, board, channel, id: '18', epoch: 1, assigned, input: 'Approved input' };
  const note = outcomeNote(pin, 'f'.repeat(64), 'manolo.outcome.v2');
  const result = note + ':' + sign(null, outcomeBytes(scope, note), privateKey).toString('base64url');
  const publisher = { identity: assigned, agent, key: publicKey, allowed: new Set(['impl:standard:fixture-deep']) };
  const grant = { url, channel, board, principal, token: 'reader', blueprints: ['impl'],
    actors: new Map([[assigned, pin.actor]]), verification: { instance, publishers: new Map([[pin.actor, publisher]]) } };
  const message = { id: scope.id, channel, thread: 'private-key', re: null, deleted: false, text: scope.input,
    task: { for: assigned, owner: principal, state: 'completed', claim: null, epoch: 1, needs: [], result } };
  t.mock.method(globalThis, 'fetch', async address => {
    if (address.endsWith('/me')) return Response.json({ principal: grant.principal, actor: grant.principal,
      profile: null, kind: 'person', can: { [channel]: ['read'] } });
    return Response.json(address.includes('/tasks?') ? { tasks: [{ message }] } : { message, replies: [] });
  });
  const calls = [];
  const options = { agent, lookup: async locator => { calls.push(locator); return { locator, taskId }; } };
  const read = (address = path + '/18') => inspectBoard(new Map([[board, grant]]), address, '', options);
  return { calls, grant, message, options, pin, read, result };
}

test('link only the signed-in publisher on a verified detail; never look up a list, contributor or edited root', async t => {
  const f = fixture(t);
  const { tasks } = await f.read(path);
  assert.deepEqual(tasks[0].verified, f.pin);
  const expected = { board, task: tasks[0] };
  assert.deepEqual(await f.read(path + '/18/thread'), { ...expected, replies: [] });
  f.grant.principal = 'pilot:user:grace';
  assert.deepEqual(await f.read(), expected);
  f.grant.principal = principal;
  f.options.agent = 'unrelated';
  assert.deepEqual(await f.read(), expected);
  f.options.agent = agent;
  f.message.text += ' edited';
  assert.equal((await f.read()).task.verified, undefined);
  f.message.text = 'Approved input';
  assert.deepEqual(f.calls, []);
  assert.deepEqual(await f.read(), { ...expected, ownerTaskId: taskId });
  assert.deepEqual(f.calls, [outcomeLocator(url, f.result)]);
});

test('missing, malformed or stale receipt cannot inject a link or suppress the public outcome', async t => {
  const f = fixture(t);
  for (const patch of [{ taskId: '../private' }, { taskId: [taskId] }, { locator: 'a'.repeat(64) }, { url }]) {
    f.options.lookup = async locator => ({ locator, taskId, ...patch });
    const detail = await f.read();
    assert.equal(detail.ownerTaskId, undefined);
    assert.deepEqual(detail.task.verified, f.pin);
  }
  f.options.lookup = async () => { throw new Error('offline'); };
  const detail = await f.read();
  assert.equal(detail.ownerTaskId, undefined);
  assert.deepEqual(detail.task.verified, f.pin);
});
