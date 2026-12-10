import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { RELAY_ENV } from '../fixtures/admission.mjs';

// The relay's half of the Blueprint bundle API: it authenticates the owner, forwards the five actions to that owner's own
// worker with the relay's credential and owner assertion, and validates the projection before the browser sees it. The pod
// here is synthetic - nothing starts a real worker - so what is asserted is the translation, the write guard and the caps.

const relayPath = fileURLToPath(new URL('../src/relay.mjs', import.meta.url));
const PASSWORD = 'p'.repeat(32);
const TOKEN = 't'.repeat(32);
const basic = (user, password) => ({ authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` });
const OWNER = basic('owner', PASSWORD);
const MANIFEST = JSON.stringify({ version: 1, blueprints: { general: {
  description: 'Generic Task', role: 'task', files: ['IDENTITY.md'], tools: ['finish', 'post_inbox', 'report_progress'],
} } });

const projection = (overrides = {}) => ({
  source: 'local', revision: 'a'.repeat(64), previous: null, origin: 'published', via: 'import', createdAt: '2024-01-01T00:00:00.000Z',
  changed: false, files: { 'manifest.json': MANIFEST, 'IDENTITY.md': 'You are a Task agent.\n' },
  blueprints: [{ id: 'general', role: 'task', description: 'Generic Task', tools: ['finish'], files: [{ path: 'IDENTITY.md', bytes: 26 }], available: true }],
  profiles: [], repositories: [], revisions: [{ revision: 'a'.repeat(64), origin: 'published', via: 'import', active: true }],
  warnings: [], ...overrides,
});

function pod() {
  const seen = [];
  const state = { mode: 'ok' };
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const send = (payload, code = 200) => {
      const text = JSON.stringify(payload);
      res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
      res.end(text);
    };
    if (url.pathname === '/healthz') return send({ status: 'ok', component: 'worker', protocol: 2 });
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      seen.push({
        method: req.method, path: url.pathname, owner: req.headers['x-manolo-owner'],
        authorization: req.headers.authorization, body: Buffer.concat(chunks).toString('utf8'),
      });
      if (state.mode === 'unauthorised') return send({ error: 'unauthorised' }, 401);
      if (state.mode === 'stale') return send({ error: 'Blueprint bundle changed. Load the latest revision before saving.' }, 409);
      // A projection this build does not have: an unknown source, a non-hex revision and a bundle path outside the bundle.
      if (state.mode === 'skewed') return send(projection({ source: 'elsewhere' }));
      if (state.mode === 'bad-files') return send(projection({ files: { 'manifest.json': MANIFEST, '../escape.md': 'x' } }));
      if (state.mode === 'no-manifest') return send(projection({ files: { 'IDENTITY.md': 'x' } }));
      if (url.pathname === '/v1/blueprints/revisions') return send({ revisions: projection().revisions });
      if (url.pathname === '/v1/blueprints' || url.pathname === '/v1/blueprints/import' || url.pathname === '/v1/blueprints/rollback') {
        return send(state.mode === 'gitops' && url.pathname === '/v1/blueprints' ? projection({ source: 'gitops', revision: null, files: {} }) : projection());
      }
      return send({ error: 'not_found' }, 404);
    });
  });
  return { server, seen, state };
}

async function start(t) {
  const fixture = pod();
  fixture.server.listen(0, '127.0.0.1');
  await once(fixture.server, 'listening');
  t.after(() => { fixture.server.closeAllConnections(); fixture.server.close(); });
  const dataDir = await mkdtemp(join(tmpdir(), 'manolo-blueprint-relay-'));
  const config = join(dataDir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: { primary: { url: `http://127.0.0.1:${fixture.server.address().port}`, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } }, routes: [], inbox: [],
  }));
  const child = spawn(process.execPath, [relayPath], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, ...RELAY_ENV, MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: dataDir,
      MANOLO_DEMO: '1', MANOLO_COOKIE_SECURE: '0', MANOLO_WORK_SESSION_AGENT: 'primary',
      PRIMARY_TOKEN: TOKEN, OWNER_PASSWORD: PASSWORD, PORT: '0', MANOLO_INTERNAL_PORT: '0',
    },
  });
  t.after(async () => {
    child.kill('SIGKILL');
    await once(child, 'close');
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  let logs = '';
  child.stdout.on('data', chunk => { logs += chunk; });
  child.stderr.on('data', chunk => { logs += chunk; });
  for (let attempt = 0; attempt < 400; attempt++) {
    assert.equal(child.exitCode, null, logs);
    const port = /web listening on .*:(\d+)/.exec(logs)?.[1];
    if (port) return { base: `http://127.0.0.1:${port}`, fixture };
    await sleep(25);
  }
  assert.fail(`Relay did not listen: ${logs}`);
}

async function call(base, path, { method = 'GET', body, headers = {} } = {}) {
  const answer = await fetch(new URL(path, base), {
    method,
    headers: { ...OWNER, ...(body !== undefined && { 'content-type': 'application/json' }), ...headers },
    ...(body !== undefined && { body: JSON.stringify(body) }),
    redirect: 'manual', signal: AbortSignal.timeout(10_000),
  });
  const text = await answer.text();
  let parsed;
  try { parsed = text === '' ? undefined : JSON.parse(text); } catch { parsed = text; }
  return { status: answer.status, body: parsed };
}

test('the relay forwards every owner Blueprint action to that owner\'s worker and validates what comes back', { timeout: 60_000 }, async t => {
  const { base, fixture } = await start(t);

  // A read is the relay's own credential with the owner the relay established, and the projection passes through.
  const first = await call(base, '/api/blueprints');
  assert.equal(first.status, 200);
  assert.deepEqual([first.body.source, first.body.revision, first.body.via], ['local', 'a'.repeat(64), 'import']);
  assert.deepEqual(Object.keys(first.body.files).sort(), ['IDENTITY.md', 'manifest.json']);
  assert.equal(first.body.blueprints[0].id, 'general');
  assert.deepEqual(fixture.seen.at(-1), { method: 'GET', path: '/v1/blueprints', owner: 'owner', authorization: `Bearer ${TOKEN}`, body: '' });

  // The retained revisions are their own small read.
  const revisions = await call(base, '/api/blueprints/revisions');
  assert.equal(revisions.status, 200);
  assert.deepEqual(revisions.body.revisions.map(row => [row.revision, row.active]), [['a'.repeat(64), true]]);

  // A write needs the relay's own mutation guard, and then arrives with the body the browser sent.
  assert.equal((await call(base, '/api/blueprints', { method: 'PUT', body: { revision: null, files: {} } })).status, 403);
  const published = await call(base, '/api/blueprints', {
    method: 'PUT', headers: { 'x-manolo-request': '1' }, body: { revision: null, files: { 'manifest.json': MANIFEST } },
  });
  assert.equal(published.status, 200);
  assert.equal(JSON.parse(fixture.seen.at(-1).body).revision, null);
  assert.equal(fixture.seen.at(-1).method, 'PUT');

  for (const [route, action] of [['import', 'import'], ['rollback', 'rollback']]) {
    assert.equal((await call(base, `/api/blueprints/${route}`, { method: 'POST', body: {} })).status, 403);
    const answer = await call(base, `/api/blueprints/${route}`, {
      method: 'POST', headers: { 'x-manolo-request': '1' }, body: { revision: 'a'.repeat(64) },
    });
    assert.equal(answer.status, 200, action);
    assert.deepEqual([fixture.seen.at(-1).path, fixture.seen.at(-1).method], [`/v1/blueprints/${route}`, 'POST']);
  }

  // A worker's own refusal is the caller's answer; a worker that refuses this relay's credential is an outage, never a
  // sign-in page over a session that is valid.
  fixture.state.mode = 'stale';
  assert.equal((await call(base, '/api/blueprints', { method: 'PUT', headers: { 'x-manolo-request': '1' }, body: {} })).status, 409);
  fixture.state.mode = 'unauthorised';
  assert.equal((await call(base, '/api/blueprints')).status, 503);
  // A projection this build does not recognise, or a bundle whose files could never have been published, is a skew.
  fixture.state.mode = 'skewed';
  assert.equal((await call(base, '/api/blueprints')).status, 503);
  fixture.state.mode = 'bad-files';
  assert.equal((await call(base, '/api/blueprints')).status, 503);
  fixture.state.mode = 'no-manifest';
  assert.equal((await call(base, '/api/blueprints')).status, 503);
  // Before an import there is nothing to edit, and the empty bundle is a legal answer rather than a skew.
  fixture.state.mode = 'gitops';
  const gitops = await call(base, '/api/blueprints');
  assert.deepEqual([gitops.status, gitops.body.source, gitops.body.revision], [200, 'gitops', null]);

  // Authentication, methods and routes: a signed-out caller gets 401, a method a route does not have gets 404, and a route
  // this build does not have is a 404 that never reaches the worker.
  const anonymous = await fetch(new URL('/api/blueprints', base), { signal: AbortSignal.timeout(10_000) });
  assert.equal(anonymous.status, 401);
  assert.equal((await call(base, '/api/blueprints', { method: 'POST', body: {} })).status, 404);
  assert.equal((await call(base, '/api/blueprints/import')).status, 404);
  assert.equal((await call(base, '/api/blueprints/nowhere')).status, 404);
  assert.ok(!fixture.seen.some(entry => entry.path.includes('nowhere')));
});
