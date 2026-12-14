import assert from 'node:assert/strict';
import { test } from 'node:test';
import { UserEntry } from '@earendil-works/pi-durable';
import { turnService } from '../src/worker.mjs';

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
