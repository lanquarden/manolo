import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import test from 'node:test';
import {
  MAX_NAMESPACE_BYTES, MAX_RESPONSE_BYTES, MeminiConfigError, MeminiError,
  createMeminiClient, readMeminiConfig,
} from '../src/memini-client.mjs';

// Everything here is a loopback HTTP server built for one assertion: what the client sends, what it accepts, and what it
// refuses to leak. No real Memini is contacted and no memory is written anywhere.

const KEY = 'memini-key-2f8c1d4e9a7b';
const ORIGIN = 'https://memini.example';

async function serve(handler) {
  const server = http.createServer((req, res) => {
    res.on('error', () => {});
    Promise.resolve(handler(req, res)).catch(() => res.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    async close() {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

const bodyOf = async req => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
};

const rejectWith = async promise => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail('expected the call to reject');
};

const throwWith = fn => {
  try {
    fn();
  } catch (error) {
    return error;
  }
  assert.fail('expected the call to throw');
};

const json = (res, status, value) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
};

test('an absent env pair means no Memini, and a half or malformed pair fails at load without echoing a value', () => {
  assert.equal(readMeminiConfig({}), undefined);
  assert.equal(readMeminiConfig({ MEMINI_BASE_URL: '   ', MEMINI_API_KEY: '' }), undefined);
  assert.equal(readMeminiConfig({ MEMINI_BASE_URL: undefined, MEMINI_API_KEY: undefined }), undefined);

  assert.deepEqual(
    readMeminiConfig({ MEMINI_BASE_URL: 'https://memini.example/', MEMINI_API_KEY: KEY }),
    { baseUrl: ORIGIN, apiKey: KEY },
    'the base URL is canonicalised to its origin',
  );
  assert.deepEqual(
    readMeminiConfig({ MEMINI_BASE_URL: 'http://127.0.0.1:8080', MEMINI_API_KEY: KEY }),
    { baseUrl: 'http://127.0.0.1:8080', apiKey: KEY },
    'plaintext HTTP is allowed - a loopback or in-cluster Memini is an ordinary deployment',
  );

  for (const env of [{ MEMINI_API_KEY: KEY }, { MEMINI_BASE_URL: ORIGIN }]) {
    const error = throwWith(() => readMeminiConfig(env));
    assert.ok(error instanceof MeminiConfigError);
    assert.match(error.message, /both MEMINI_BASE_URL and MEMINI_API_KEY/);
    assert.doesNotMatch(`${error.message} ${error.stack}`, new RegExp(KEY));
  }

  // Credentials, a path prefix, a query or a fragment would each change what the client joins `/v1/...` onto, and a
  // non-HTTP scheme is not a Memini origin at all.
  for (const baseUrl of [
    'memini.example', 'ftp://memini.example', 'https://user:pass@memini.example',
    'https://memini.example/api', 'https://memini.example/?token=1', 'https://memini.example/#frag',
  ]) {
    const error = throwWith(() => readMeminiConfig({ MEMINI_BASE_URL: baseUrl, MEMINI_API_KEY: KEY }));
    assert.ok(error instanceof MeminiConfigError);
    assert.doesNotMatch(error.message, /memini\.example/, 'the rejected value is not repeated back');
  }

  // The key is a header value, so whitespace and non-ASCII are refused rather than trimmed into something else.
  for (const apiKey of ['has space', 'line\nbreak', 'tab\tkey', 'café', '']) {
    const error = throwWith(() => readMeminiConfig({ MEMINI_BASE_URL: ORIGIN, MEMINI_API_KEY: apiKey }));
    assert.ok(error instanceof MeminiConfigError);
    assert.match(error.message, /MEMINI_API_KEY/);
    assert.doesNotMatch(`${error.message} ${error.stack}`, /line\nbreak|tab\tkey|café/);
  }
});

test('search is a bearer-authenticated POST whose caller body is sent as JSON under the namespace header', async t => {
  const seen = [];
  const server = await serve(async (req, res) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers, body: await bodyOf(req) });
    json(res, 200, { results: [{ memory: { content: 'the deploy is a Flux bump' } }] });
  });
  t.after(() => server.close());

  const client = createMeminiClient({ baseUrl: server.origin, apiKey: KEY });
  const body = { query: 'how is a deploy shipped', reinforce: false, tiers: ['semantic'], limit: 3 };
  const result = await client.search('manolo/tasks', body);

  assert.deepEqual(result, { results: [{ memory: { content: 'the deploy is a Flux bump' } }] });
  assert.equal(seen.length, 1);
  const [request] = seen;
  assert.equal(request.method, 'POST');
  assert.equal(request.url, '/v1/search');
  assert.equal(request.headers.authorization, `Bearer ${KEY}`);
  assert.equal(request.headers['x-memini-namespace'], 'manolo/tasks');
  assert.match(request.headers['content-type'], /^application\/json/);
  assert.deepEqual(JSON.parse(request.body), body, 'the caller body passes through untouched');
});

test('briefing is a header-scoped GET: the caller body becomes documented query parameters and no request body', async t => {
  const seen = [];
  const server = await serve(async (req, res) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers, body: await bodyOf(req) });
    json(res, 200, { namespace: 'manolo', facts: [], procedures: [], recent: [], pinned: [] });
  });
  t.after(() => server.close());

  const client = createMeminiClient({ baseUrl: server.origin, apiKey: KEY });
  await client.briefing('manolo', {
    scope: 'project',
    format: 'concise',
    per_section: 3,
    per_section_recent: 0,
    max_tokens: 1200,
    namespaces: ['manolo', 'manolo/tasks/*'],
    children: undefined,
  });
  // No body at all is the other supported spelling, and it must not append a bare "?".
  await client.briefing('manolo');

  assert.equal(seen.length, 2);
  const [first, second] = seen;
  assert.equal(first.method, 'GET');
  assert.equal(first.body, '', 'the GET endpoint takes no body');
  assert.equal(first.headers['content-type'], undefined);
  assert.equal(first.headers.authorization, `Bearer ${KEY}`);
  assert.equal(first.headers['x-memini-namespace'], 'manolo');

  const url = new URL(first.url, server.origin);
  assert.equal(url.pathname, '/v1/namespaces/briefing', 'the namespace is never in the path');
  assert.deepEqual([...url.searchParams.entries()], [
    ['scope', 'project'],
    ['format', 'concise'],
    ['per_section', '3'],
    ['per_section_recent', '0'],
    ['max_tokens', '1200'],
    // `namespaces` is repeatable: one entry per namespace, never joined into a single value.
    ['namespaces', 'manolo'],
    ['namespaces', 'manolo/tasks/*'],
  ]);
  assert.equal(second.url, '/v1/namespaces/briefing');
});

test('remember maps to POST /v1/memories and treats the value-gate drop as an answer, not an error', async t => {
  const seen = [];
  const server = await serve(async (req, res) => {
    const body = JSON.parse(await bodyOf(req));
    seen.push({ method: req.method, url: req.url, body });
    if (body.content === 'low signal') return json(res, 200, { stored: false, reason: 'low_signal', tier: 'working' });
    json(res, 201, { id: 'mem_1', namespace: 'manolo', tier: 'semantic', content: body.content });
  });
  t.after(() => server.close());

  const client = createMeminiClient({ baseUrl: server.origin, apiKey: KEY });
  const stored = await client.remember('manolo', { content: 'deploys go through Flux', tier: 'semantic' });
  const dropped = await client.remember('manolo', { content: 'low signal' });

  assert.equal(stored.id, 'mem_1');
  assert.equal(dropped.stored, false);
  assert.deepEqual(seen.map(request => request.url), ['/v1/memories', '/v1/memories']);
  assert.deepEqual(seen[0].body, { content: 'deploys go through Flux', tier: 'semantic' });
  assert.equal(seen[0].method, 'POST');
});

test('an upstream failure is a status-only Memini error that quotes neither the body nor the credential', async t => {
  const upstream = 'the upstream explanation that must not escape';
  const server = await serve((req, res) => json(res, 401, { error: upstream }));
  t.after(() => server.close());

  const client = createMeminiClient({ baseUrl: server.origin, apiKey: KEY });
  const error = await rejectWith(client.search('manolo', { query: 'anything' }));

  assert.ok(error instanceof MeminiError);
  assert.equal(error.status, 401);
  assert.equal(error.message, 'Memini request failed');
  assert.equal(error.cause, undefined);
  assert.doesNotMatch(`${error.message} ${error.stack}`, new RegExp(upstream));
  assert.doesNotMatch(error.stack, new RegExp(KEY));
});

test('a 2xx body that is not JSON and a refused connection both fail generically', async t => {
  const broken = await serve((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"results": [');
  });
  t.after(() => broken.close());

  const client = createMeminiClient({ baseUrl: broken.origin, apiKey: KEY });
  const invalid = await rejectWith(client.search('manolo', { query: 'x' }));
  assert.ok(invalid instanceof MeminiError);
  assert.equal(invalid.status, 200);

  const gone = await serve(() => {});
  const origin = gone.origin;
  await gone.close();
  const unreachable = await rejectWith(createMeminiClient({ baseUrl: origin, apiKey: KEY }).briefing('manolo'));
  assert.ok(unreachable instanceof MeminiError);
  assert.equal(unreachable.status, undefined, 'no HTTP status was ever received');
  assert.doesNotMatch(`${unreachable.message} ${unreachable.stack}`, /127\.0\.0\.1/);
});

test('a redirect is refused, so the bearer token cannot be walked to a host the config never named', async t => {
  let followed = 0;
  const target = await serve((req, res) => {
    followed += 1;
    json(res, 200, { results: [] });
  });
  t.after(() => target.close());
  const redirector = await serve((req, res) => {
    res.writeHead(302, { location: `${target.origin}/v1/search` });
    res.end();
  });
  t.after(() => redirector.close());

  const client = createMeminiClient({ baseUrl: redirector.origin, apiKey: KEY });
  const error = await rejectWith(client.search('manolo', { query: 'x' }));

  assert.ok(error instanceof MeminiError);
  assert.equal(error.status, 302);
  assert.equal(followed, 0, 'the redirect target was never contacted');
});

test('a streamed response is bounded before it is parsed', async t => {
  const server = await serve(async (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    const chunk = Buffer.alloc(256 * 1024, 0x20);
    const total = MAX_RESPONSE_BYTES + 1024 * 1024;
    let sent = 0;
    // A self-limiting source: even a client that read forever cannot hang the test server.
    const stream = Readable.from(async function* () {
      while (sent < total) {
        sent += chunk.length;
        yield chunk;
      }
    }());
    await pipeline(stream, res).catch(() => {});
  });
  t.after(() => server.close());

  const client = createMeminiClient({ baseUrl: server.origin, apiKey: KEY });
  const error = await rejectWith(client.briefing('manolo'));
  assert.ok(error instanceof MeminiError);
  assert.equal(error.message, 'Memini request failed');
});

test('the timeout bounds headers and body, not each step', async t => {
  const stalled = await serve((req, res) => {
    // Headers of a valid response, then nothing: a body that never completes must not outlive the deadline.
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"namespace":"manolo","facts":[');
  });
  t.after(() => stalled.close());
  const client = createMeminiClient({ baseUrl: stalled.origin, apiKey: KEY }, { timeoutMs: 50 });

  const started = Date.now();
  const bodyError = await rejectWith(client.briefing('manolo'));
  assert.ok(bodyError instanceof MeminiError);
  assert.ok(Date.now() - started < 2000, 'the body read was aborted on the same deadline as the headers');

  const silent = await serve(() => {});
  t.after(() => silent.close());
  const silentClient = createMeminiClient({ baseUrl: silent.origin, apiKey: KEY }, { timeoutMs: 50 });
  const headerError = await rejectWith(silentClient.search('manolo', { query: 'x' }));
  assert.ok(headerError instanceof MeminiError);
  assert.equal(headerError.status, undefined);
});

test('a malformed call is refused before it reaches the network', async t => {
  let requests = 0;
  const server = await serve((req, res) => {
    requests += 1;
    json(res, 200, {});
  });
  t.after(() => server.close());
  const client = createMeminiClient({ baseUrl: server.origin, apiKey: KEY });

  for (const call of [
    () => client.search('manolo', {}),
    () => client.search('manolo', { query: '   ' }),
    () => client.search('manolo', 'query=not-an-object'),
    () => client.remember('manolo', { summary: 'no content' }),
    () => client.briefing('manolo', { namespace: 'somewhere/else' }),
    () => client.briefing('manolo', { namespaces: 'manolo' }),
    () => client.briefing('manolo', { scope: { nested: true } }),
    () => client.briefing('manolo', null),
    // CR/LF would split the namespace header; a non-ASCII namespace cannot round-trip.
    () => client.search('manolo\r\nAuthorization: Bearer other', { query: 'x' }),
    () => client.briefing('manolo/é'),
    () => client.briefing('x'.repeat(MAX_NAMESPACE_BYTES + 1)),
    () => client.briefing(''),
  ]) {
    const error = await rejectWith(call());
    assert.ok(error instanceof MeminiError);
    assert.equal(error.status, undefined, 'nothing was received because nothing was sent');
  }
  assert.equal(requests, 0);
});

test('the client never logs and never needs a console', async t => {
  const server = await serve((req, res) => json(res, res.req.url === '/v1/search' ? 200 : 500, { results: [] }));
  t.after(() => server.close());
  const client = createMeminiClient({ baseUrl: server.origin, apiKey: KEY });
  const calls = [];
  const originals = ['log', 'info', 'warn', 'error', 'debug'].map(name => [name, console[name]]);
  for (const [name] of originals) console[name] = (...args) => calls.push([name, args]);
  t.after(() => {
    for (const [name, original] of originals) console[name] = original;
  });

  assert.deepEqual(await client.search('manolo', { query: 'x' }), { results: [] });
  await rejectWith(client.remember('manolo', { content: 'captured' }));
  assert.deepEqual(calls, []);
});

test('a client with a hand-built config is held to the same rules as the env path', () => {
  for (const config of [
    {}, { baseUrl: 'https://memini.example/api', apiKey: KEY },
    { baseUrl: ORIGIN, apiKey: ` ${KEY}` }, { baseUrl: ORIGIN, apiKey: '' },
  ]) {
    const error = throwWith(() => createMeminiClient(config));
    assert.ok(error instanceof MeminiConfigError);
    assert.doesNotMatch(`${error.message} ${error.stack}`, new RegExp(KEY));
  }
  const badTimeout = throwWith(() => createMeminiClient({ baseUrl: ORIGIN, apiKey: KEY }, { timeoutMs: 0 }));
  assert.ok(badTimeout instanceof MeminiConfigError);
  const badFetch = throwWith(() => createMeminiClient({ baseUrl: ORIGIN, apiKey: KEY }, { fetchImpl: 'fetch' }));
  assert.ok(badFetch instanceof MeminiConfigError);
});
