import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { endpoint } from './transport.mjs';
import { homeReceiver } from './home.mjs';

function fixture(t, kind = 'adult') {
  const dir = mkdtempSync(join(tmpdir(), 'home-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = { kind, home: 'test', revision: 'v1', key: randomBytes(32), path: join(dir, 'claims.db'),
    apiKey: randomBytes(16).toString('hex'), model: 'synthetic', baseUrl: 'http://proxy.invalid/v1/',
    permitted: (role, rev) => role === kind && rev === 'v1' };
  const message = { kind, text: 'hello', requestId: 'a'.repeat(64), sender: 'b'.repeat(64), conversation: 'c'.repeat(64) };
  const send = receiver => endpoint(config).send(message, receiver.receive);
  return { config, message, send };
}
const reply = (content = 'answer', extra = {}) => Response.json({ metadata: 'private', choices: [
  { finish_reason: 'stop', message: { role: 'assistant', content, ...extra } },
] });

for (const kind of ['adult', 'child', 'group']) test(`${kind}: only current text goes to proxy; duplicate survives restart`, async t => {
  const { config, message, send } = fixture(t, kind);
  const calls = [];
  config.fetchImpl = async (url, init) => { calls.push({ url, init }); return reply(); };
  const home = homeReceiver(config);
  try {
    assert.equal(await send(home), 'answer');
    message.text = 'next';
    message.requestId = 'd'.repeat(64);
    assert.equal(await send(home), 'answer');
  } finally { home.close(); }
  const reopened = homeReceiver(config);
  try { await assert.rejects(send(reopened)); } finally { reopened.close(); }
  assert.equal(calls.length, 2);
  const { url, init } = calls[1];
  assert.equal(url, 'http://proxy.invalid/v1/chat/completions');
  assert.equal(init.redirect, 'error');
  assert.equal(init.headers.authorization, `Bearer ${config.apiKey}`);
  const body = JSON.parse(init.body);
  assert.deepEqual(body, { model: config.model, max_tokens: 512, stream: false, messages: [
    { role: 'system', content: body.messages[0].content }, { role: 'user', content: 'next' },
  ] });
  assert.doesNotMatch(init.body, /hello|[abc]{64}/);
  if (kind !== 'adult') assert.match(body.messages[0].content, /child-safe/);
});

test('deny absent or nonliteral policy, then suppress revoked answer without replay', async t => {
  const { config, send } = fixture(t, 'child');
  let calls = 0, allowed = true;
  config.fetchImpl = async () => { calls++; allowed = false; return reply(); };
  for (const permitted of [undefined, () => 1, () => Promise.resolve(true), () => allowed]) {
    const home = homeReceiver({ ...config, permitted });
    try { await assert.rejects(send(home)); } finally { home.close(); }
  }
  allowed = true;
  const home = homeReceiver(config);
  try { await assert.rejects(send(home)); } finally { home.close(); }
  assert.equal(calls, 1);
});

test('proxy failures are opaque, bounded and never retried', async t => {
  const { config, send, message } = fixture(t);
  let calls = 0;
  for (const response of [() => { throw Error('private'); }, () => new Response('private', { status: 500 }),
    () => reply('x'.repeat(4097)), () => reply('ok', { tool_calls: [{}] }), () => reply('ok', { padding: 'x'.repeat(70000) }),
    () => reply(['not text']), () => reply(' ')]) {
    message.requestId = randomBytes(32).toString('hex');
    const before = calls;
    const home = homeReceiver({ ...config, fetchImpl: async () => { calls++; return response(); } });
    try {
      await assert.rejects(send(home), /^Error: Rejected bridge exchange$/);
      await assert.rejects(send(home));
      assert.equal(calls, before + 1);
    } finally { home.close(); }
  }
});

test('private probe rechecks exact input and adult role without using a model', async t => {
  for (const kind of ['adult','child','group']) {
    const { config, message, send } = fixture(t, kind);
    let calls = 0;
    const rx = homeReceiver({ ...config, probe:true, fetchImpl:async () => { calls++; throw Error(); } });
    t.after(rx.close);
    await assert.rejects(send(rx));
    message.requestId = 'd'.repeat(64);
    message.text = 'Buenas Manolo';
    if (kind === 'adult') assert.match(await send(rx), /Prueba/);
    else await assert.rejects(send(rx));
    await assert.rejects(send(rx));
    assert.equal(calls, 0);
  }
});
