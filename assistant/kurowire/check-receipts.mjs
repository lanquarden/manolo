import assert from 'node:assert/strict';
import { join } from 'node:path';
import { AssistantEntry, CompactionEntry, UserEntry } from '@earendil-works/pi-roam/v1';
import { inputDraft } from '@earendil-works/pi-roam/v1/harness';

// Exercise the packaged worker and server readers over deterministic Durable
// snapshots. The companion managedGrid trial restarts the actual server.
export async function checkReceipts(dir) {
  const { standOf } = await import(join(dir, 'stands.ts'));
  const { progress } = await import(join(dir, 'notifications.ts'));
  const { jobInput } = await import(join(dir, 'trace-links.ts'));
  const { GrantStore } = await import(join(dir, 'coordination-store.ts'));
  const { KurowireStore } = await import(join(dir, 'store.ts'));
  const { Queue } = await import(join(dir, 'queue-contract.ts'));
  const operator = 'lead', destination = 'main', generation = 'wake-v1.fixture';
  const trace = (id) => {
    const request = `manolo:grid:${generation}:${id}`;
    const link = (kind, input, parent) => ({ kind, input, parent, session: operator, id });
    const links = [link('root', request, ''), link('job', jobInput(id), request)];
    return { request, operator, destination, generation, agent: 'source', graph: { links } };
  };
  const a = trace('a'), b = trace('b');
  const entries = [], submissions = {};
  const user = (text) => [{ role: 'user', content: [{ type: 'text', text }] }];
  const append = (entry) => entries.push({ ...entry, id: entries.length + 1, conversationId: destination });
  function turn(requestId, text, middle = []) {
    const author = { kind: 'plugin', plugin: 'manolo.kurowire', name: 'Kurowire' };
    const entry = append({ ...inputDraft(author, requestId, []).entry, model: user(requestId) });
    middle.forEach(append);
    const sub = { type: 'input', requestId, conversationId: destination, entry };
    if (text === null) submissions[requestId] = { ...sub, status: 'unanswered', reason: 'aborted' };
    else {
      const model = [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] }];
      submissions[requestId] = { ...sub, status: 'done', answer: append({ kind: AssistantEntry.kind, model }) };
    }
  }
  async function read(trace) {
    const snapshot = structuredClone({ entries, submissions, trace });
    const tx = {
      submissionByRequest: async (_, key) => snapshot.submissions[key],
      entry: async (...args) => snapshot.entries[args.at(-1) - 1],
      scanEntries: async ({ minEntryId, maxEntryId }, limit) => ({
        items: snapshot.entries.filter(({ id }) => id >= minEntryId && id <= (maxEntryId ?? Infinity)).slice(0, limit),
      }),
      scanTasks: async ({ conversationId, kind }) => {
        assert.equal(conversationId, destination);
        assert.equal(kind, 'pi.subagents.reporter');
        return { items: [] };
      },
    };
    const services = new Map([
      [GrantStore, { requireOrdinary: async () => null }], [KurowireStore, {}],
      [Queue, { stands: async ({ requests, main }) => {
        assert.equal(main, destination);
        const rows = [];
        for (const request of requests) {
          const stand = await standOf(tx, main, request, true);
          if (stand) rows.push({ request, stand });
        }
        return rows;
      } }],
    ]);
    return progress(snapshot.trace, { get: (service) => services.get(service) });
  }
  turn(a.request, '  ');
  turn(b.request, 'B started');
  turn(jobInput('b'), 'B final');
  assert.equal((await read(a)).receipt.state, 'waits');
  assert.equal((await read(b)).receipt.answer, 'B final');
  const summary = { kind: CompactionEntry.kind, head: 5, data: { reason: 'overflow' }, model: user('B final') };
  turn(jobInput('a'), 'A final', [summary]);
  turn('unrelated', 'Other final');
  assert.equal((await read(b)).receipt.answer, 'B final');
  const { receipt } = await read(a);
  assert.equal(receipt.state, 'answered');
  assert.equal(receipt.answer, 'A final');
  const complete = (item, id) => item.graph.links.push({
    kind: 'lead-v1-complete', session: operator, input: jobInput(id), parent: jobInput(id), id: '',
  });
  const visible = trace('visible');
  turn(visible.request, 'Started');
  turn(jobInput('visible'), ' '.repeat(3999) + 'xy');
  complete(visible, 'visible');
  const projected = await read(visible);
  assert.equal(projected.receipt.answer, ' '.repeat(3999) + 'x');
  assert.equal(projected.receipt.truncated, true);
  assert.equal(projected.events.size, 1);
  for (const [id, text, middle] of [
    ['mixed', 'Not ours', [summary, { kind: UserEntry.kind, model: user('steer') }]],
    ['unverified', 'Not ours', [{ ...summary, head: undefined }]],
    ['authored', 'Not ours', [{ ...summary, data: { harness: 'drawn', author: { kind: 'person', person: 'owner' }, drawn: {} } }]],
    ['failed', null, []],
    ['blank', '  ', []],
    ['hidden', ' '.repeat(4000) + 'x', []],
  ]) {
    const item = trace(id);
    turn(item.request, 'Earlier acknowledgement');
    turn(jobInput(id), text, middle);
    complete(item, id);
    turn(`after-${id}`, 'Not a fallback');
    const { receipt, events } = await read(item);
    assert.equal(receipt.state, 'ended', id);
    assert.equal(receipt.answer, '');
    assert.equal(events.size, 0);
  }
  console.log('PASS interleaved Lead jobs, compacted return, mixed input and no-answer isolation');
}
