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

test('private adult: no model for probe, no tools or history, failures bounded without retries', async t => {
  const { config, message, send } = fixture(t);
  const calls = [];
  const options = { ...config, probe:true, privateChat:true, fetchImpl:async (_,init) => {
    calls.push(JSON.parse(init.body));
    if (calls.length > 1) throw Error('private failure');
    return reply('Buenos días');
  } };
  for (const edit of [{kind:'child'}, {kind:'group'}, {probe:false}, {apiKey:'disabled-no-model-access'}])
    assert.throws(()=>homeReceiver({...options,...edit}));
  const rx = homeReceiver(options);
  t.after(rx.close);
  message.text='Buenas Manolo';
  assert.match(await send(rx), /Prueba/);
  message.text='Hola'; message.requestId='e'.repeat(64);
  assert.equal(await send(rx),'Buenos días');
  await assert.rejects(send(rx));
  message.text='next'; message.requestId='f'.repeat(64);
  assert.match(await send(rx), /try again later/);
  assert.deepEqual(calls.map(c=>c.messages.slice(1)),['Hola','next'].map(content=>[{role:'user',content}]));
  assert.ok(calls.every(c=>!c.tools && c.messages[0].content.includes('Manolo')));
});

test('family conversation history stays in the same authenticated chat and is not durable', async t => {
  const { config, message, send } = fixture(t,'group');
  const history = [];
  config.family = true;
  config.fetchImpl = async (_,init) => { history.push(JSON.parse(init.body).messages.length); return reply(); };
  const receiver = homeReceiver(config);
  await send(receiver);
  message.requestId = 'd'.repeat(64); await send(receiver);
  message.conversation = 'e'.repeat(64); message.requestId = 'f'.repeat(64); await send(receiver);
  receiver.close();
  const fresh = homeReceiver(config);
  message.requestId = '1'.repeat(64); await send(fresh); fresh.close();
  assert.deepEqual(history,[2,4,2,2]);
});
