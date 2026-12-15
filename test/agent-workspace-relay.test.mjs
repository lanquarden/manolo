import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { RELAY_ENV } from '../fixtures/admission.mjs';

// The relay's half of the delegated owner-workspace API: one reserved browser prefix, `/api/agent-workspace/`, that maps a
// canonical `/v2/<segments>` read onto the worker's `/v2/owner-workspace/<segments>` namespace. The relay knows no route and
// no parameter name, so a test cannot assert a schema here - it asserts the translation, the credential, the bounds and the
// status semantics. Each pod below is synthetic: nothing starts a real worker or touches a real ledger.
//
// The claims are the delegation's claims:
//   - a read the relay has never heard of arrives at the worker's namespace with the same segments and the same query
//     meaning, answered by the worker's own object - which is what makes a new worker route need no relay release;
//   - the read is made by the relay's own agent credential with the owner the relay established, and no header, cookie or
//     identity of the browser's request is carried across;
//   - the answer is a single JSON object, and a list, a malformed body or one over 1 MiB is a 503 the browser's parser never
//     sees; a worker's own 404 for a route it does not have stays a 404;
//   - an unknown version, a non-canonical segment, too many or too long segments, an over-long query and every non-GET
//     method are refused here, before a worker is addressed at all;
//   - a worker refusal about the relay's credential surfaces as unavailable, never as a browser sign-in;
//   - the legacy named routes (`/api/workspace/counts`, `/api/tasks`) keep answering exactly as before.

const relayPath = fileURLToPath(new URL('../src/relay.mjs', import.meta.url));
const PASSWORD = 'p'.repeat(32);
const OTHER_PASSWORD = 'q'.repeat(32);
const PRIMARY_TOKEN = 't'.repeat(32);
const SECONDARY_TOKEN = 'u'.repeat(32);
const basic = (user, password) => ({ authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` });
const OWNER = basic('owner', PASSWORD);
const OTHER = basic('other', OTHER_PASSWORD);

const COUNTS_BODY = { tasks: { running: 1, paused: 2 }, inbox: { questions: 3, reports: 4 }, delegated: 'COUNTS-MARKER' };
const TASKS_BODY = { active: [], history: [], historyCursor: '9', blueprints: ['house'], delegated: 'TASKS-MARKER' };
// A route the pod owns and the relay has never heard of; the pod marks its answer so a test can see it is the pod's.
const WORKER_MARKER = 'WORKER-MARKER';

// A pod: it holds no state beyond what `mode` and the two retained payloads say, records every request it is given, and
// answers a delegated read by echoing the path and query it received. `mode` is read per request so one spawned relay can
// watch a pod go from healthy to refusing and back.
function pod({ owner, counts = COUNTS_BODY, tasks = TASKS_BODY }) {
  const seen = [];
  const state = { mode: 'ok', counts, tasks };
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const send = (payload, code = 200) => {
      const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
      res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
      res.end(text);
    };
    if (url.pathname === '/healthz') return send({ status: 'ok', component: 'worker', protocol: 2 });
    seen.push({
      method: req.method,
      path: url.pathname,
      search: url.search,
      owner: req.headers['x-manolo-owner'],
      authorization: req.headers.authorization,
      headers: req.headers,
    });
    if (state.delay) {
      state.started.resolve();
      return state.delay.then(() => send({ branch: WORKER_MARKER }));
    }
    if (state.mode === 'unauthorised') return send({ error: 'unauthorised' }, 401);
    if (state.mode === 'forbidden') return send({ error: 'forbidden' }, 403);
    if (state.mode === 'missing') return send({ error: 'not_found' }, 404);
    if (state.mode === 'broken') return send({ error: 'boom' }, 500);
    if (state.mode === 'bad-request') return send({ error: 'bad_query' }, 400);
    if (state.mode === 'redirect') {
      res.writeHead(302, { location: '/v2/owner-workspace/counts' });
      return res.end();
    }
    if (state.mode === 'list') return send([{ marker: 'a-list' }]);
    if (state.mode === 'malformed') return send('{"tasks":');
    // A body over the relay's 1 MiB cap, and one that is large but legal: the cap is proven from both sides.
    if (state.mode === 'huge') return send(JSON.stringify({ marker: 'x'.repeat(1_200_000) }));
    if (state.mode === 'large') return send(JSON.stringify({ marker: 'x'.repeat(600_000) }));
    // The retained routes answer the shapes the relay's legacy projections read, marker included so a projection is visible.
    if (url.pathname === '/v1/workspace/counts') return send(state.counts);
    if (url.pathname === '/v1/tasks') return send(state.tasks);
    // One route under the worker's own namespace that the pod does not have, so "reach the worker and be its 404" is
    // distinguishable from "never forwarded".
    if (url.pathname === '/v2/owner-workspace/absent/route') return send({ error: 'not_found' }, 404);
    // Everything else in the namespace is the pod's to answer: it echoes what it received and adds nothing else.
    if (url.pathname.startsWith('/v2/owner-workspace/')) {
      return send({ route: url.pathname, query: url.search, delegated: WORKER_MARKER });
    }
    return send({ error: 'not_found' }, 404);
  });
  return {
    server, seen, state,
    // The delegated namespace only, so a probe, a legacy read or a route that never arrived cannot satisfy an assertion.
    delegated: () => seen.filter(entry => entry.path.startsWith('/v2/owner-workspace/')),
    owner,
  };
}

async function startPod(t, options) {
  const fixture = pod(options);
  fixture.server.listen(0, '127.0.0.1');
  await once(fixture.server, 'listening');
  t.after(() => { fixture.server.closeAllConnections(); fixture.server.close(); });
  return { ...fixture, url: `http://127.0.0.1:${fixture.server.address().port}` };
}

async function startRelay(t, { primary, secondary, agents = ['primary', 'secondary'] }) {
  const dataDir = await mkdtemp(join(tmpdir(), 'manolo-agent-workspace-relay-'));
  const config = join(dataDir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: {
      primary: { url: primary.url, tokenEnv: 'PRIMARY_TOKEN' },
      secondary: { url: secondary.url, tokenEnv: 'SECONDARY_TOKEN' },
    },
    owners: {
      owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' },
      other: { agent: 'secondary', passwordEnv: 'OTHER_PASSWORD' },
    },
    routes: [], inbox: [],
  }));
  const child = spawn(process.execPath, [relayPath], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, ...RELAY_ENV, MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: dataDir,
      MANOLO_DEMO: '1', MANOLO_COOKIE_SECURE: '0', MANOLO_WORK_SESSION_AGENT: agents.join(','),
      PRIMARY_TOKEN, SECONDARY_TOKEN, OWNER_PASSWORD: PASSWORD, OTHER_PASSWORD, PORT: '0', MANOLO_INTERNAL_PORT: '0',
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
    if (port) return { base: `http://127.0.0.1:${port}`, logs: () => logs };
    await sleep(25);
  }
  assert.fail(`Relay did not listen: ${logs}`);
}

// `auth: null` is an anonymous request; an omitted auth key is the signed-in owner, so the default cannot swallow it.
async function read(base, path, { auth = OWNER, method = 'GET', headers = {} } = {}) {
  const answer = await fetch(new URL(path, base), {
    method, headers: { ...(auth ?? {}), ...headers }, redirect: 'manual', signal: AbortSignal.timeout(10_000),
  });
  const text = await answer.text();
  let body;
  try { body = text === '' ? undefined : JSON.parse(text); } catch { body = text; }
  return { status: answer.status, body, headers: answer.headers };
}

const jsonObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

test('logging out during a delegated branch read withholds the private transcript', { timeout: 15_000 }, async t => {
  const primary = await startPod(t, { owner: 'owner' });
  const secondary = await startPod(t, { owner: 'other' });
  const { base } = await startRelay(t, { primary, secondary });
  const login = await fetch(base + '/login', {
    method: 'POST', redirect: 'manual', body: new URLSearchParams({ username: 'owner', password: PASSWORD }),
  });
  assert.equal(login.status, 303);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const gate = Promise.withResolvers();
  primary.state.started = Promise.withResolvers();
  primary.state.delay = gate.promise;
  const pending = fetch(base + '/api/agent-workspace/v2/branches/5', { headers: { cookie } });
  try {
    await primary.state.started.promise;
    const logout = await fetch(base + '/logout', { method: 'POST', headers: { cookie, 'x-manolo-request': '1' } });
    assert.equal(logout.status, 200);
  } finally { gate.resolve(); }
  const answer = await pending;
  assert.equal(answer.status, 401);
  assert.ok(!(await answer.text()).includes(WORKER_MARKER));
});

test('a delegated read reaches the owner’s worker as the relay, answers its object, and leaves the legacy routes alone', {
  timeout: 60_000,
}, async t => {
  const primary = await startPod(t, { owner: 'owner' });
  const secondary = await startPod(t, { owner: 'other' });
  const { base } = await startRelay(t, { primary, secondary });

  // 1. The browser's own headers are noise, and none of them is carried across. It names another owner in the very header the
  // relay asserts, so an inherited value would be visible here rather than inferred.
  const counts = await read(base, '/api/agent-workspace/v2/counts', {
    headers: {
      cookie: 'manolo_session=forged', 'x-manolo-owner': 'other', 'x-manolo-admission': 'forged',
      'x-manolo-approval': 'forged', 'content-type': 'text/plain; charset=utf-8', accept: 'text/html',
    },
  });
  assert.equal(counts.status, 200);
  assert.deepEqual(counts.body, { route: '/v2/owner-workspace/counts', query: '', delegated: WORKER_MARKER },
    'the worker’s own object is the answer');
  assert.deepEqual(primary.delegated().map(entry => [entry.method, entry.path, entry.search, entry.owner]),
    [['GET', '/v2/owner-workspace/counts', '', 'owner']]);
  const first = primary.delegated()[0];
  assert.equal(first.authorization, `Bearer ${PRIMARY_TOKEN}`, 'the read is authenticated as the owning agent, not as the browser');
  assert.equal(first.headers.cookie, undefined, 'no browser cookie is forwarded');
  assert.equal(first.headers['x-manolo-admission'], undefined, 'no browser admission is forwarded');
  assert.equal(first.headers['x-manolo-approval'], undefined, 'no browser approval is forwarded');
  assert.notEqual(first.headers['content-type'], 'text/plain; charset=utf-8', 'no browser content type is forwarded');
  assert.equal(primary.seen.length, 1, 'one browser read is one worker read');

  // 2. The other owner's read goes to that owner's own worker, with that worker's token and that owner asserted.
  const otherCounts = await read(base, '/api/agent-workspace/v2/counts', { auth: OTHER });
  assert.equal(otherCounts.status, 200);
  assert.equal(secondary.delegated()[0].authorization, `Bearer ${SECONDARY_TOKEN}`);
  assert.equal(secondary.delegated()[0].owner, 'other');

  // 3. The legacy named routes are unchanged: same pod, but the relay's own projection is still what answers, so the marker
  // is dropped and the shape is the one the workspace has always read.
  const legacyCounts = await read(base, '/api/workspace/counts');
  assert.equal(legacyCounts.status, 200);
  assert.deepEqual(legacyCounts.body, { tasks: { running: 1, paused: 2 }, inbox: { questions: 3, reports: 4 } });
  const legacyTasks = await read(base, '/api/tasks');
  assert.equal(legacyTasks.status, 200);
  assert.deepEqual(legacyTasks.body, { active: [], history: [], historyCursor: '9', blueprints: ['house'] });

  // 4. The prefix is behind the same owner check as every other API read: no session, no delegation.
  assert.equal((await read(base, '/api/agent-workspace/v2/counts', { auth: null })).status, 401);
  assert.deepEqual(primary.delegated().map(entry => entry.path),
    ['/v2/owner-workspace/counts'],
    'the anonymous read was refused before a worker was addressed');
});

test('a canonical read the relay has never heard of is translated as-is and answered by the worker', {
  timeout: 60_000,
}, async t => {
  const primary = await startPod(t, { owner: 'owner' });
  const secondary = await startPod(t, { owner: 'other' });
  const { base } = await startRelay(t, { primary, secondary });

  // 1. A two-segment route with a query of its own: the segments are carried over unchanged and the parameters keep their
  // meaning - order, repeats, empty values and encoded spaces - through the relay's canonical serialization.
  const query = '?since=2024-01-01&limit=20&tag=a+b&tag=c&text=hello%20world&flag=';
  const read1 = await read(base, `/api/agent-workspace/v2/history/page-2${query}`);
  assert.equal(read1.status, 200);
  assert.equal(read1.body.route, '/v2/owner-workspace/history/page-2');
  assert.equal(read1.body.query, '?since=2024-01-01&limit=20&tag=a+b&tag=c&text=hello+world&flag=');
  assert.equal(read1.body.delegated, WORKER_MARKER);
  const reached = primary.delegated()[0];
  assert.equal(reached.path, '/v2/owner-workspace/history/page-2');
  assert.equal(reached.search, '?since=2024-01-01&limit=20&tag=a+b&tag=c&text=hello+world&flag=');
  const forwarded = new URLSearchParams(reached.search);
  assert.deepEqual(forwarded.getAll('tag'), ['a b', 'c'], 'repeated parameters keep their values and their order');
  assert.equal(forwarded.get('text'), 'hello world');
  assert.equal(forwarded.get('flag'), '', 'an empty value stays an empty value');
  assert.equal(forwarded.get('since'), '2024-01-01');

  // 2. The relay has no filter vocabulary of its own: a parameter it has never seen, and a value it would once have refused,
  // are both the worker's to interpret.
  const unknown = await read(base, '/api/agent-workspace/v2/tasks?status=bogus&unknown=1&limit=1000');
  assert.equal(unknown.status, 200, 'an unknown filter is not the relay’s refusal');
  assert.equal(primary.delegated()[1].search, '?status=bogus&unknown=1&limit=1000');

  // 3. The depth and segment-length bounds are the fixed ones, and a read at those bounds still reaches the worker.
  const deep = `/${'a'.repeat(32)}/b/c/d`;
  const deepRead = await read(base, `/api/agent-workspace/v2${deep}`);
  assert.equal(deepRead.status, 200);
  assert.equal(deepRead.body.route, `/v2/owner-workspace${deep}`);

  // 4. A route the worker does not have is the worker's 404, and it is still the worker that said so.
  const absent = await read(base, '/api/agent-workspace/v2/absent/route');
  assert.equal(absent.status, 404);
  assert.deepEqual(primary.delegated().map(entry => entry.path), [
    '/v2/owner-workspace/history/page-2',
    '/v2/owner-workspace/tasks',
    `/v2/owner-workspace${deep}`,
    '/v2/owner-workspace/absent/route',
  ], 'the canonical unknown route was forwarded, and only its worker answered 404');
});

test('a malformed namespace, an unsupported version or any other method never reaches a worker', {
  timeout: 60_000,
}, async t => {
  const primary = await startPod(t, { owner: 'owner' });
  const secondary = await startPod(t, { owner: 'other' });
  const { base } = await startRelay(t, { primary, secondary });

  const refused = [
    '/api/agent-workspace',
    '/api/agent-workspace/',
    '/api/agent-workspace/v2',
    '/api/agent-workspace/v2/',
    // The version this build does not speak, in both directions: the one it moved off (v1) and the one it never had (v3).
    '/api/agent-workspace/v1/counts',
    '/api/agent-workspace/v3/counts',
    '/api/agent-workspace/v2.1/counts',
    '/api/agent-workspace/V1/counts',
    '/api/agent-workspace/v2/Counts',
    '/api/agent-workspace/v2/counts/',
    '/api/agent-workspace/v2//counts',
    '/api/agent-workspace/v2/%2e%2e/counts',
    '/api/agent-workspace/v2/counts%2f..%2ftasks',
    '/api/agent-workspace/v2/counts.x',
    '/api/agent-workspace/v2/counts_x',
    '/api/agent-workspace/v2/-counts',
    `/api/agent-workspace/v2/${'a'.repeat(33)}`,
    '/api/agent-workspace/v2/a/b/c/d/e',
    '/api/agent-workspace/v2/a/b/c/d/e/f',
  ];
  for (const path of refused) {
    const answer = await read(base, path);
    assert.equal(answer.status, 404, `${path} must be 404`);
    assert.equal(jsonObject(answer.body), true, `${path} answers JSON, never another surface's page`);
  }
  // A mutation has no route at all here, with or without the workspace's own mutation header. An unknown name stays a 404
  // whatever the method: only a read that exists is a method refusal.
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) {
    const answer = await read(base, '/api/agent-workspace/v2/counts', { method });
    assert.equal(answer.status, 405, `${method} must be refused`);
    assert.equal(answer.headers.get('allow'), 'GET');
  }
  // The relay cannot know which names the worker serves, so the method rule is the namespace's: every canonical read is
  // GET-only, and a non-GET never becomes a forwarding decision at all.
  assert.equal((await read(base, '/api/agent-workspace/v2/turns', { method: 'POST' })).status, 405);
  assert.equal((await read(base, '/api/agent-workspace/v2/tasks', {
    method: 'POST', headers: { 'x-manolo-request': '1' },
  })).status, 405, 'the mutation header does not open a read that is GET-only');
  assert.equal(primary.delegated().length, 0, 'no refused path reached the worker');
  assert.equal(secondary.delegated().length, 0);

  // The same prefix still answers a valid read, so the refusals above refused the path rather than the surface.
  assert.equal((await read(base, '/api/agent-workspace/v2/counts')).status, 200);
  assert.equal(primary.delegated().length, 1);
});

test('the delegated query is bounded, canonicalized, and cannot carry a header or a path of its own', {
  timeout: 60_000,
}, async t => {
  const primary = await startPod(t, { owner: 'owner' });
  const secondary = await startPod(t, { owner: 'other' });
  const { base } = await startRelay(t, { primary, secondary });

  // 1. The raw query is bounded at 2048 characters: one over is refused here and never forwarded.
  const longest = `?t=${'a'.repeat(2045)}`;
  assert.equal(longest.length, 2048);
  assert.equal((await read(base, `/api/agent-workspace/v2/tasks${longest}`)).status, 200);
  assert.equal(primary.delegated()[0].search.length, 2048, 'the bound is the length, and the bound itself is allowed');
  assert.equal((await read(base, `/api/agent-workspace/v2/tasks${longest}a`)).status, 414,
    'one character over the bound is refused');
  assert.equal(primary.delegated().length, 1, 'the over-long query was never forwarded');

  // 2. A lone `?` is no query, and a valueless key keeps its empty value.
  assert.equal((await read(base, '/api/agent-workspace/v2/tasks?')).body.query, '');
  assert.equal((await read(base, '/api/agent-workspace/v2/tasks?flag')).body.query, '?flag=');

  // 3. A CRLF in a parameter stays a parameter value: the canonical encoding is what the worker receives, and no header is
  // born from browser input.
  const injected = await read(base, '/api/agent-workspace/v2/tasks?a=1%0d%0aX-Evil:%201');
  assert.equal(injected.status, 200);
  assert.equal(injected.body.query, '?a=1%0D%0AX-Evil%3A+1');
  const last = primary.delegated().at(-1);
  assert.equal(last.headers['x-evil'], undefined, 'no header is synthesized from a parameter');
  assert.equal(last.path, '/v2/owner-workspace/tasks', 'no parameter can change the forwarded path');
  assert.equal(new URLSearchParams(last.search).get('a'), '1\r\nX-Evil: 1');
});

test('a worker refusal is an outage here, never a browser sign-in', { timeout: 60_000 }, async t => {
  const primary = await startPod(t, { owner: 'owner' });
  const secondary = await startPod(t, { owner: 'other' });
  const { base } = await startRelay(t, { primary, secondary });
  const counts = () => read(base, '/api/agent-workspace/v2/counts');

  // The relay's own credential or owner assertion being refused is this process's problem: the browser is signed in and must
  // not be sent back to /login, so neither the status nor a challenge header is forwarded.
  for (const mode of ['unauthorised', 'forbidden']) {
    primary.state.mode = mode;
    const answer = await counts();
    assert.equal(answer.status, 503, `${mode} from a worker is unavailable, not the browser's 401/403`);
    assert.equal(answer.headers.get('www-authenticate'), null);
    assert.deepEqual(answer.body, { error: 'Service unavailable' });
  }
  // A query the worker refuses is the caller's answer, exactly as the legacy read answered it: the relay validates the
  // envelope, but the filter vocabulary belongs to the worker.
  primary.state.mode = 'bad-request';
  assert.equal((await counts()).status, 400);
  // A route the worker does not have is its 404, an outage is unavailable, and a content type this route does not have a
  // contract with is unavailable too.
  for (const [mode, status] of [['missing', 404], ['broken', 503], ['redirect', 503], ['malformed', 503]]) {
    primary.state.mode = mode;
    assert.equal((await counts()).status, status, `${mode} must answer ${status}`);
  }
  // JSON, but not an object: the workspace would be the first to interpret it, so the relay refuses it instead.
  primary.state.mode = 'list';
  const list = await counts();
  assert.equal(list.status, 503);
  assert.equal(list.body.error, 'Service unavailable');

  // And a healthy pod still answers, so the refusals above are the modes and not a broken surface.
  primary.state.mode = 'ok';
  assert.equal((await counts()).body.delegated, WORKER_MARKER);
});

test('every delegated read shares one 1 MiB cap', { timeout: 60_000 }, async t => {
  const primary = await startPod(t, { owner: 'owner' });
  const secondary = await startPod(t, { owner: 'other' });
  const { base } = await startRelay(t, { primary, secondary });

  // A body over the cap never becomes a body here: the read is what refuses it, whatever the route.
  primary.state.mode = 'huge';
  for (const path of ['/api/agent-workspace/v2/counts', '/api/agent-workspace/v2/history/page-2']) {
    assert.equal((await read(base, path)).status, 503, `${path} over the cap is refused`);
  }
  // A large but legal answer is still an answer: the cap is the legacy 1 MiB, not one of the relay's smaller defaults.
  primary.state.mode = 'large';
  assert.equal((await read(base, '/api/agent-workspace/v2/counts')).status, 200);
  assert.equal((await read(base, '/api/agent-workspace/v2/history/page-2')).status, 200);
});

test('an agent that hosts no work sessions has no delegated surface', { timeout: 60_000 }, async t => {
  const primary = await startPod(t, { owner: 'owner' });
  const secondary = await startPod(t, { owner: 'other' });
  const { base } = await startRelay(t, { primary, secondary, agents: ['primary'] });
  assert.equal((await read(base, '/api/agent-workspace/v2/counts', { auth: OTHER })).status, 404,
    'the other owner’s agent hosts no work sessions, so the read does not exist for it');
  assert.equal((await read(base, '/api/agent-workspace/v2/history/page-2', { auth: OTHER })).status, 404);
  assert.equal(secondary.delegated().length, 0, 'and its worker was never asked');
  // The agent that does host them still answers, so the 404 above is the policy and not the prefix.
  assert.equal((await read(base, '/api/agent-workspace/v2/counts')).status, 200);
});
