import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { endpoint } from './transport.mjs';

const cfg = { home: 'a', kind: 'child', key: randomBytes(32), revision: 'v1' };
const message = { kind: 'child', conversation: 'a'.repeat(64), requestId: 'b'.repeat(64), sender: 'c'.repeat(64), text: 'hello' };
const handlers = { permitted: () => true, claim: () => true, answer: async () => 'ok' };

test('enforce endpoint, role, revision, freshness and replay boundaries', async () => {
  const client = endpoint(cfg), home = endpoint(cfg);
  let request, calls = 0;
  const receiver = { ...handlers, claim: () => ++calls === 1 };
  const result = await client.send(message, req => { request = req; return home.receive(req, receiver); });
  assert.equal(result, 'ok');
  await assert.rejects(home.receive(request, receiver));
  for (const change of [{ home: 'b' }, { kind: 'group' }, { revision: 'v2' }, { key: randomBytes(32) }, { now: () => Date.now()+60000 }]) {
    await assert.rejects(endpoint({ ...cfg, ...change }).receive(request, handlers));
  }
  await assert.rejects(home.receive({ ...request, body: request.body + ' ' }, handlers));
  await assert.rejects(home.receive(request, { ...handlers, permitted: () => false }));
});
test('deny release on revocation and reject a different request’s reply', async () => {
  const peer = endpoint(cfg);
  let permitted = true, previous;
  await assert.rejects(peer.send(message, req => peer.receive(req, { ...handlers, permitted: () => permitted,
    answer: async () => { permitted = false; return 'stale'; } })));
  await peer.send(message, async req => previous = await peer.receive(req, handlers));
  await assert.rejects(peer.send({ ...message, text: 'different' }, async () => previous));
});
