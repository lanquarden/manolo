import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conversationPlanExtension } from '../src/conversation-plan.mjs';
import { LiveDoc, UserEntry } from '@earendil-works/pi-durable';
import { turnService } from '../src/worker.mjs';

test('a proposal requires its own live tool slot and one exact placed user submission', async () => {
  const turn = { workSessions: true, isRoom: false, conversationId: 11, submissionId: 22, sessionId: 'private' };
  const submission = { id: 22, requestId: 'origin', type: 'input', status: 'placed', conversationId: 11, entry: 33 };
  const user = { kind: UserEntry.kind, id: 33, conversationId: 11 };
  const grant = { allowedBlueprints: ['impl'], maxTasks: 3, board: 'private/plan' };
  const writes = [];
  const [tool] = conversationPlanExtension({
    grant, Turns: 'turns',
    policyFor: placed => {
      assert.deepEqual(placed, turn);
      return { offerInput: (origin, request) => ({ origin, request }) };
    },
    ledger: { offerPlan: input => writes.push(input) },
  }).tools;
  const propose = ({ slot = 'tool', inputs = [22], input = submission, entry = user, record = turn } = {}) =>
    tool.execute({ tasks: [{ key: 'one', blueprint: 'impl', assignment: 'Test' }] }, {
      taskId: 'tool', conversationId: 11,
      commit: run => run({
        doc: kind => kind === LiveDoc ? { tools: [{ taskId: slot }], run: { inputs } } : record,
        submission: id => ({ ...input, id }),
        entry: () => entry,
      }),
    });
  for (const change of [
    { slot: 'another' }, { inputs: [] }, { inputs: [22, 23] },
    { input: { ...submission, status: 'done' } }, { record: { ...turn, submissionId: 23 } },
    { record: { ...turn, conversationId: 12 } }, { entry: { ...user, kind: 'pi.assistant' } },
    { entry: { ...user, conversationId: 12 } }, { entry: { ...user, id: 34 } },
  ]) assert.equal((await propose(change)).isError, true);
  assert.equal(writes.length, 0);
  assert.equal((await propose()).isError, false);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].origin, 'origin');
});

// A real worker exercises a healthy turn. Here isolate mappings that cannot arise through normal admission.
test('private preview requires the exact placed user input, not just a stored Conversation id', async () => {
  const turn = { workSessions: true, isRoom: false, conversationId: 11, submissionId: 22 };
  const input = { id: 22, requestId: 'origin', type: 'input', status: 'placed', conversationId: 11, entry: 33 };
  const user = { kind: UserEntry.kind, id: 33, conversationId: 11 };
  const read = (submission, entry = user) => turnService({
    snapshot: async () => turn,
    commit: run => run({
      submission: id => { assert.equal(id, 22); return submission; },
      entry: (kind, id) => { assert.equal(kind, UserEntry); assert.equal(id, 33); return entry; },
    }),
  }).planPlacement('origin');
  for (const status of ['placed', 'done']) assert.deepEqual(await read({ ...input, status }), turn);
  assert.equal(await read(undefined), undefined);
  for (const change of [
    { id: 23 }, { requestId: 'later' }, { type: 'steer' }, { status: 'queued' }, { status: 'unanswered' },
    { conversationId: 12 }, { entry: undefined },
  ]) assert.equal(await read({ ...input, ...change }), undefined, JSON.stringify(change));
  for (const change of [{ kind: 'pi.assistant' }, { conversationId: 12 }, { id: 34 }]) {
    assert.equal(await read(input, { ...user, ...change }), undefined, JSON.stringify(change));
  }
});
