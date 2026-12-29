import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { smoke } from './model-smoke.mjs';

const baseUrl = 'http://model-proxy.ai.svc.cluster.local:8317/v1';
const model = 'opencode-go/deepseek-v4.1-flash';
const args = ['--live', '--scoped-nonproduction', model];
const reply = { model, choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }] };

function fixture({ tty = false, key = 'fixture-only\n', respond = () => Response.json(reply) } = {}) {
  const calls = [];
  const stdin = Readable.from([Buffer.from(key)]);
  stdin.isTTY = tty;
  const run = argv => smoke(argv, {
    stdin,
    async transport(url, init) {
      calls.push({ url, ...init });
      return respond();
    },
  });
  return { run, stdin, calls };
}

test('one bounded synthetic request, no raw output', async () => {
  const { run, stdin, calls } = fixture();
  assert.equal(await run(args), 'PASS');
  assert.ok(stdin.readableEnded);
  assert.equal(calls.length, 1);
  const [request] = calls;
  assert.equal(request.url, `${baseUrl}/chat/completions`);
  assert.equal(request.method, 'POST');
  assert.equal(request.redirect, 'error');
  assert.ok(request.signal instanceof AbortSignal);
  assert.equal(request.headers.authorization, 'Bearer fixture-only');
  assert.deepEqual(JSON.parse(request.body), {
    model, stream: false, max_completion_tokens: 64,
    messages: [{ role: 'user', content: 'Reply with exactly OK.' }],
  });
});

test('requires explicit opt-in and one exact model before reading stdin', async () => {
  const { run, stdin, calls } = fixture();
  for (const argv of [[], [model], ['--live', model], args.slice(1), [...args, 'extra'],
    ...['*', 'opencode-go/jev-1.16', 'gpt-6-luna', model + ' '].map(id => [...args.slice(0, 2), id])]) {
    assert.equal(await run(argv), 'REFUSED');
  }
  assert.equal(stdin.readableDidRead, false);
  assert.deepEqual(calls, []);
});

test('no terminal or invalid credentials', async () => {
  for (const options of [{ tty: true }, ...['', ' \n', 'bad\nheader', 'x'.repeat(4097)].map(key => ({ key }))]) {
    const { run, calls } = fixture(options);
    assert.equal(await run(args), 'REFUSED');
    assert.deepEqual(calls, []);
  }
});

test('no retry or disclosure for errors, redirects, invalid or oversized responses', async () => {
  for (const respond of [
    () => { throw Error('fixture-only'); },
    () => Response.redirect('https://example.invalid'),
    () => new Response('fixture-only', { status: 429 }),
    () => new Response('fixture-only'),
    () => Response.json({ model, choices: [] }),
    () => Response.json({ model, choices: [{ ...reply.choices[0], finish_reason: 'length' }] }),
    () => Response.json({ model, choices: [{ ...reply.choices[0], message: { role: 'assistant', content: 'fixture-only' } }] }),
    () => Response.json({ ...reply, model: 'upgraded' }),
    () => Response.json({ ...reply, padding: 'x'.repeat(16384) }),
  ]) {
    const { run, calls } = fixture({ respond });
    assert.equal(await run(args), 'FAIL');
    assert.equal(calls.length, 1);
  }
});

test('deadline aborts an unanswered request without fallback', async t => {
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  const stdin = Readable.from([Buffer.from('fixture-only')]);
  let requests = 0;
  const result = await smoke(args, {
    stdin,
    transport: async (_, { signal }) => {
      requests++;
      deadline.abort(new DOMException('Injected timeout', 'TimeoutError'));
      signal.throwIfAborted();
      return Response.json(reply);
    },
  });
  assert.equal(result, 'FAIL');
  assert.equal(requests, 1);
  assert.deepEqual(timeout.mock.calls.map(c => c.arguments), [[15000]]);
});
