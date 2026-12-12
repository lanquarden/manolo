import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { RELAY_ENV } from '../fixtures/admission.mjs';
import { pngBytes } from '../fixtures/preview-assets.mjs';
import { workspaceChromium } from '../fixtures/workspace-chromium.mjs';
import { createNextWorkspace } from '../src/relay-next-workspace.mjs';
import { openRelayStore } from '../src/relay-store.mjs';

// The Next surface is the workspace: an unsigned local export (`next build` with `output: 'export'` and
// `basePath: '/next-workspace'`) served from the relay's own disk at `/`, behind the existing owner auth. These tests split
// in three: the directory and route contract, which runs everywhere against a synthetic export; the real relay's routing
// and headers around that export, which also runs everywhere; and browser checks against an actual built export, which are
// opt-in on MANOLO_NEXT_WORKSPACE_DIR because building one needs the Next toolchain.

const relayPath = fileURLToPath(new URL('../src/relay.mjs', import.meta.url));
const chromium = process.env.CHROMIUM_BIN ?? 'chromium';
const missingChromium = spawnSync(chromium, ['--version']).error?.code === 'ENOENT';
const builtDir = process.env.MANOLO_NEXT_WORKSPACE_DIR;
const PASSWORD = 'p'.repeat(32);

// The inline bootstrap Next emits per page; it is exactly what `script-src` has to name by hash.
const BOOTSTRAP = 'self.__next_f=self.__next_f||[];self.__next_f.push([1,"fixture"])';
const sha256 = text => createHash('sha256').update(text, 'utf8').digest('base64');

function page({ myInline = BOOTSTRAP, extraInline = '', head = '', body = '' } = {}) {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Next workspace</title>' +
    '<link rel="stylesheet" href="/next-workspace/_next/static/css/app.css">' + head + '</head><body>' +
    '<div id="root"></div>' +
    `<script>${myInline}</script>${extraInline}` +
    '<script src="/next-workspace/_next/static/chunks/main-fixture.js" defer></script>' +
    body + '</body></html>';
}

async function exportDir(t, { html = page(), files = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-next-workspace-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const contents = {
    'index.html': html,
    '_next/static/chunks/main-fixture.js': 'document.documentElement.dataset.fixture="loaded";',
    '_next/static/css/app.css': 'body{color:#eee}',
    ...files,
  };
  for (const [name, value] of Object.entries(contents)) {
    if (value === undefined) continue;
    const path = join(dir, name);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, value);
  }
  return dir;
}

// A response object with just what `serve` uses. The handler never writes a body on HEAD, and a status plus headers are
// the whole contract the relay's own `serve` wrapper needs from it.
function capture() {
  const reply = { status: undefined, headers: {}, body: undefined, writeHead(status, headers = {}) { reply.status = status; Object.assign(reply.headers, headers); }, end(body) { reply.body = body; } };
  return reply;
}

const get = (workspace, path, method = 'GET') => {
  const res = capture();
  workspace.serve({ method }, res, path, '');
  return res;
};

test('the experiment refuses to exist outside the explicit demo posture', async t => {
  const dir = await exportDir(t);
  assert.throws(() => createNextWorkspace({ dir, demo: false, loopback: true }), /MANOLO_DEMO=1 and a loopback web listener/);
  assert.throws(() => createNextWorkspace({ dir, demo: true, loopback: false }), /MANOLO_DEMO=1 and a loopback web listener/);
  assert.throws(() => createNextWorkspace({ dir, demo: false, loopback: false }), /MANOLO_DEMO=1 and a loopback web listener/);
  // The relay itself must refuse the variable, not merely ignore it: an operator who sets it on a real relay has to see
  // an error rather than an unsigned page on the owner origin.
  const child = spawn(process.execPath, [relayPath], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: { PATH: process.env.PATH, MANOLO_NEXT_WORKSPACE_DIR: dir }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', chunk => { logs += chunk; });
  child.stderr.on('data', chunk => { logs += chunk; });
  const [code] = await once(child, 'close');
  assert.equal(code, 1, logs);
  assert.match(logs, /MANOLO_DEMO=1 and a loopback web listener/);
});

test('the export manifest is the allowlist: index.html plus typed _next/static assets', async t => {
  // An untyped or unrelated file in the build is never served, and never becomes a route.
  const dir = await exportDir(t, { files: { '_next/static/chunks/main-fixture.js.map': '{}', 'notes.txt': 'local' } });
  const workspace = createNextWorkspace({ dir, demo: true, loopback: true });
  assert.equal(workspace.assetCount, 2);
  assert.equal(get(workspace, '/').status, 200);
  assert.equal(get(workspace, '/next-workspace/_next/static/chunks/main-fixture.js').status, 200);
  assert.equal(get(workspace, '/next-workspace/_next/static/css/app.css').status, 200);
  assert.equal(get(workspace, '/next-workspace/_next/static/chunks/main-fixture.js.map').status, 404);
  assert.equal(get(workspace, '/next-workspace/notes.txt').status, 404);
  // The demo page alias is retired. Only the static namespace the export was built against is still a namespace, because
  // those are the URLs its own page references.
  assert.equal(get(workspace, '/next-workspace/').status, 404);
  assert.equal(get(workspace, '/next-workspace').status, 404);
});

test('an export that does not match the basePath contract fails at startup', async t => {
  // The two realistic build mistakes. Both would otherwise be a blank page, so both refuse to load at all.
  const noBasePath = await exportDir(t, {
    html: '<!doctype html><html><body><script src="/_next/static/chunks/main-fixture.js"></script></body></html>',
  });
  assert.throws(() => createNextWorkspace({ dir: noBasePath, demo: true, loopback: true }), /basePath is not \/next-workspace/);
  const missingAsset = await exportDir(t, {
    html: page().replace('chunks/main-fixture.js', 'chunks/gone.js'),
  });
  assert.throws(() => createNextWorkspace({ dir: missingAsset, demo: true, loopback: true }), /which this export does not contain/);
  const noIndex = await mkdtemp(join(tmpdir(), 'manolo-next-empty-'));
  t.after(() => rm(noIndex, { recursive: true, force: true }));
  assert.throws(() => createNextWorkspace({ dir: noIndex, demo: true, loopback: true }), /has no index\.html/);
});

test('a build that needs inline handlers or a javascript: URL is refused, not served inert', async t => {
  const handler = await exportDir(t, { html: page({ body: '<button onclick="go()">Go</button>' }) });
  assert.throws(() => createNextWorkspace({ dir: handler, demo: true, loopback: true }), /inline handler or a javascript: URL/);
  const javascriptUrl = await exportDir(t, { html: page({ body: '<a href="javascript:go()">Go</a>' }) });
  assert.throws(() => createNextWorkspace({ dir: javascriptUrl, demo: true, loopback: true }), /inline handler or a javascript: URL/);
});

test('script-src carries the exact inline hashes and nothing weaker', async t => {
  const dir = await exportDir(t);
  const workspace = createNextWorkspace({ dir, demo: true, loopback: true });
  assert.equal(workspace.inlineScripts, 1);
  // The legacy shell's directives, except `script-src`, which names this page's bootstrap by hash and keeps `'self'`.
  assert.equal(workspace.csp, "default-src 'none'; script-src 'self' 'sha256-" + sha256(BOOTSTRAP) + "'; " +
    "style-src 'self'; img-src 'self'; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; " +
    "base-uri 'none'; form-action 'none'");
  assert.doesNotMatch(workspace.csp, /unsafe-inline|unsafe-eval|unsafe-hashes|\*/);
  // Only hashable script content is pinned, and only executable script types count.
  const data = await exportDir(t, {
    files: {},
    html: page({ extraInline: '<script type="application/ld+json">{"@context":"x"}</script>' }),
  });
  assert.equal(createNextWorkspace({ dir: data, demo: true, loopback: true }).inlineScripts, 1);
  // A different bootstrap is a different hash: nothing carries over between pages or builds.
  const other = await exportDir(t, { html: page({ myInline: `${BOOTSTRAP};self.changed=1` }) });
  assert.notEqual(createNextWorkspace({ dir: other, demo: true, loopback: true }).csp, workspace.csp);
  const crlf = await exportDir(t, { html: page({ myInline: `${BOOTSTRAP}\r\n;self.changed=1\r` }) });
  const normalized = await exportDir(t, { html: page({ myInline: `${BOOTSTRAP}\n;self.changed=1\n` }) });
  assert.equal(createNextWorkspace({ dir: crlf, demo: true, loopback: true }).csp,
    createNextWorkspace({ dir: normalized, demo: true, loopback: true }).csp);
});

test('route keys never resolve outside the manifest', async t => {
  const dir = await exportDir(t);
  const workspace = createNextWorkspace({ dir, demo: true, loopback: true });
  // A file that appears in the build directory after startup is unreachable: the routes read the manifest, not the disk.
  await writeFile(join(dir, '_next/static/chunks/late.js'), 'self.late=1;');
  for (const path of [
    '/next-workspace/_next/static/chunks/late.js',
    '/next-workspace/_next/static/../index.html',
    '/next-workspace/_next/static/../static/chunks/main-fixture.js',
    '/next-workspace/_next/static/chunks/../../../../index.html',
    '/next-workspace/%2e%2e/index.html',
    '/next-workspace/_next/static/chunks/%6dain-fixture.js',
    '/next-workspace/_next/static/chunks/main-fixture.js/',
    '/next-workspace/_next/static//chunks/main-fixture.js',
    '/next-workspace/_next/static/chunks/main-fixture.js\x00.html',
  ]) {
    const reply = get(workspace, path);
    assert.equal(reply.status, 404, `${path} must not resolve`);
    assert.ok(!String(reply.body).includes('document.documentElement'), `${path} must not return asset bytes`);
  }
  // A method the page never needs is refused on every route it could have reached.
  assert.equal(get(workspace, '/', 'POST').status, 405);
  assert.equal(get(workspace, '/next-workspace/_next/static/chunks/main-fixture.js', 'PUT').status, 405);
  assert.equal(get(workspace, '/', 'HEAD').status, 200);
  assert.equal(get(workspace, '/', 'HEAD').body, undefined);
});

test('a symlinked or oversized build artifact is refused', async t => {
  const outside = await mkdtemp(join(tmpdir(), 'manolo-next-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, 'secret.js'), 'private');
  const linked = await exportDir(t);
  await symlink(join(outside, 'secret.js'), join(linked, '_next/static/chunks/link.js'));
  assert.throws(() => createNextWorkspace({ dir: linked, demo: true, loopback: true }), /contains a symlink/);
  // The page itself is also a build artifact, not a link to one.
  const symlinkedIndex = await exportDir(t);
  await rm(join(symlinkedIndex, 'index.html'));
  await writeFile(join(outside, 'index.html'), page());
  await symlink(join(outside, 'index.html'), join(symlinkedIndex, 'index.html'));
  assert.throws(() => createNextWorkspace({ dir: symlinkedIndex, demo: true, loopback: true }), /symlinked index\.html/);
  const oversized = await exportDir(t, { files: { '_next/static/chunks/big.js': 'x'.repeat(4 * 1024 * 1024 + 1) } });
  assert.throws(() => createNextWorkspace({ dir: oversized, demo: true, loopback: true }), /larger than 4194304 bytes/);
  const crowded = await exportDir(t);
  for (let index = 0; index < 512; index++) {
    await writeFile(join(crowded, `_next/static/chunks/extra-${index}.js`), 'x');
  }
  assert.throws(() => createNextWorkspace({ dir: crowded, demo: true, loopback: true }), /more than 512 assets/);
});

// The relay answers /api/session itself. The test can supply worker routes when it exercises a browser panel.
async function startRelay(t, { dir, workerRoute, relayEnv, seed }) {
  const dataDir = await mkdtemp(join(tmpdir(), 'manolo-next-relay-'));
  const agent = createServer(workerRoute ?? ((req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"not_found"}');
  })).listen(0, '127.0.0.1');
  await once(agent, 'listening');
  t.after(() => { agent.closeAllConnections(); agent.close(); });
  const config = join(dataDir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: { primary: { url: `http://127.0.0.1:${agent.address().port}`, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } }, routes: [], inbox: [],
  }));
  // The test may seed the relay's own queue and inbox before it starts, exactly as a relay that had already run would hold.
  if (seed) await seed(dataDir);
  const child = spawn(process.execPath, [relayPath], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, ...RELAY_ENV, MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: dataDir,
      MANOLO_DEMO: '1', MANOLO_COOKIE_SECURE: '0', MANOLO_NEXT_WORKSPACE_DIR: dir,
      PRIMARY_TOKEN: 't'.repeat(32), OWNER_PASSWORD: PASSWORD, PORT: '0', MANOLO_INTERNAL_PORT: '0', ...relayEnv,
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
  for (let attempt = 0; attempt < 200; attempt++) {
    assert.equal(child.exitCode, null, logs);
    const port = /web listening on .*:(\d+)/.exec(logs)?.[1];
    if (port) return { base: `http://127.0.0.1:${port}`, logs: () => logs };
    await sleep(25);
  }
  assert.fail(`Relay did not listen: ${logs}`);
}

// Routing rows a relay would already hold: a Telegram DM with two admitted turns, one shared-room turn, and one peer
// note. Their bodies were scrubbed when the jobs became terminal, which is the point - the transcript in the browser test
// comes from the worker's turn store, joined to these rows by the turn key and the sender principal.
async function seedConversations(dataDir) {
  const store = openRelayStore(join(dataDir, 'relay.sqlite'));
  store.bindBot('123456');
  store.ingest([
    { updateId: 1, envelope: { transport: 'telegram', kind: 'private', userId: '101', chatId: '101', text: 'An older question' } },
    { updateId: 2, envelope: { transport: 'telegram', kind: 'private', userId: '101', chatId: '101', text: 'Latest DM question' } },
    { updateId: 3, envelope: { transport: 'telegram', kind: 'room', userId: '202', chatId: '-1001', messageId: 703,
      text: 'Room question', mentionedText: 'Room question' } },
  ], new Map([['["telegram","101","101"]', 'primary']]), '123456',
  new Map([['-1001', { agent: 'primary', wake: 'all', members: new Set(['101', '202']) }]]));
  for (const [updateId, turnId, at] of [[1, 'dm-old', '2026-01-01T00:00:00.000Z'], [2, 'dm-new', '2026-01-02T00:00:00.000Z'], [3, 'room-1', '2026-01-03T00:00:00.000Z']]) {
    store.db.prepare('UPDATE telegram_jobs SET turn_id=?, created_at=? WHERE update_id=?').run(turnId, at, updateId);
    store.advance('telegram', { update_id: updateId }, 'sent');
  }
  store.inbox('secondary', 'primary', 'Peer note from the other agent', 'seed-note');
  store.db.close();
}

const authorization = `Basic ${Buffer.from(`owner:${PASSWORD}`).toString('base64')}`;

// `fetch` and `new URL` both collapse `..` segments client-side, which would test the client and not the relay. This sends
// the request line exactly as written, the way `curl --path-as-is` does.
function rawGet(base, path, headers = {}) {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const request = httpRequest({ hostname, port, path, method: 'GET', headers }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    request.on('error', reject);
    request.end();
  });
}

test('the real relay serves the workspace at / only after owner auth, and retires the demo page alias', { timeout: 30_000 }, async t => {
  const dir = await exportDir(t);
  const { base } = await startRelay(t, { dir });
  // `auth: null` is an anonymous request; an omitted key is the signed-in owner, so the default cannot swallow it.
  const on = (path, { method = 'GET', accept, auth = authorization } = {}) => fetch(new URL(path, base), {
    method, redirect: 'manual', headers: { ...(auth && { authorization: auth }), ...(accept && { accept }) },
  });

  // Unchanged: an unauthenticated navigation still gets the sign-in page, and the API shape is the machine-readable 401.
  assert.equal((await on('/', { auth: null })).status, 401);
  const login = await on('/', { accept: 'text/html', auth: null });
  assert.equal(login.status, 303);
  assert.equal(login.headers.get('location'), '/login');

  // The relay's half of the sign-in boundary, which is what the workspace's clients rely on: an expired session is a 401
  // with a JSON body on every API path, and never a redirect. A `Location` here would be something `/api/*` could follow
  // into; the only redirect the Next clients can meet on these paths is an authenticating gateway's in front of the relay,
  // which `web/lib/workspace-api.ts` answers as an ended sign-in (and `web/lib/workspace-api.test.mjs` models).
  for (const [apiPath, method, accept] of [
    ['/api/session', 'GET', 'application/json'],
    ['/api/tasks?status=active', 'GET', 'application/json'],
    ['/api/turns', 'POST', 'application/json'],
    // A browser that announces a document navigation still gets the JSON refusal on an API path.
    ['/api/turns', 'GET', 'text/html'],
  ]) {
    const refused = await on(apiPath, { method, auth: null, accept });
    assert.equal(refused.status, 401, `${method} ${apiPath}`);
    assert.equal(refused.headers.get('location'), null, `${method} ${apiPath} is never a redirect`);
    assert.equal(refused.headers.get('content-type'), 'application/json', `${method} ${apiPath}`);
    assert.deepEqual(await refused.json(), { error: 'Sign in as an owner' }, `${method} ${apiPath}`);
  }

  // The page: 200 HTML with the legacy directives plus this page's exact hash, and no inline or eval relaxation.
  const html = await on('/');
  assert.equal(html.status, 200);
  assert.equal(html.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(html.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(html.headers.get('cache-control'), 'no-store');
  const csp = html.headers.get('content-security-policy');
  assert.equal(csp, "default-src 'none'; script-src 'self' 'sha256-" + sha256(BOOTSTRAP) + "'; " +
    "style-src 'self'; img-src 'self'; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; " +
    "base-uri 'none'; form-action 'none'");
  assert.doesNotMatch(csp, /unsafe-/);
  assert.match(await html.text(), /id="root"/);

  // The basePath assets Next emits, typed and nosniff.
  const script = await on('/next-workspace/_next/static/chunks/main-fixture.js');
  assert.equal(script.status, 200);
  assert.equal(script.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal(script.headers.get('x-content-type-options'), 'nosniff');
  assert.match(await script.text(), /dataset\.fixture/);
  const style = await on('/next-workspace/_next/static/css/app.css');
  assert.equal(style.status, 200);
  assert.equal(style.headers.get('content-type'), 'text/css; charset=utf-8');

  // Nothing else resolves, and none of it falls through to a legacy surface: the handler answers its own plain-text 404,
  // so `/next-workspace/api/session` is not the session API and `/next-workspace/login` is not the form.
  for (const path of [
    '/next-workspace/', '/next-workspace',
    '/next-workspace/login', '/next-workspace/api/session', '/next-workspace/desktop/', '/next-workspace/mcp/oauth/callback',
    '/next-workspace/next.html', '/next-workspace/_next/static/chunks/missing.js',
    '/next-workspace/_next/static/chunks/%6dain-fixture.js',
  ]) {
    const reply = await on(path);
    assert.equal(reply.status, 404, path);
    assert.equal(reply.headers.get('content-type'), 'text/plain; charset=utf-8', path);
    assert.equal(await reply.text(), 'Not found', path);
  }
  // A literal `..` segment is collapsed by the relay's own URL parse before any handler sees it, so the request leaves the
  // namespace entirely and has to land on the relay's 404 rather than on an asset. Sent raw, because a URL client
  // normalizes.
  for (const path of [
    '/next-workspace/_next/static/chunks/../../../../index.html',
    '/next-workspace/_next/static/../../../../src/relay.mjs',
    '/next-workspace/../src/relay.mjs',
  ]) {
    const reply = await rawGet(base, path, { authorization });
    assert.equal(reply.status, 404, `${path} normalized to a 404, never to an asset`);
    assert.doesNotMatch(reply.body, /id="root"|dataset\.fixture|createServer/, path);
  }
  assert.equal((await on('/', { method: 'POST' })).status, 405);
  assert.equal((await on('/', { method: 'HEAD' })).status, 200);
  assert.equal(await (await on('/', { method: 'HEAD' })).text(), '');

  // The retired namespaces stay retired on the real relay: no v1 signed shell, no second renderer to fall back to, and
  // nothing of either reachable through a guessed path.
  for (const path of [
    '/app.js', '/markdown.mjs', '/pending-turn.mjs', '/index.html',
    `/workspace/${'e'.repeat(64)}/app.js`, `/workspace/${'e'.repeat(64)}/style.css`,
  ]) {
    const reply = await on(path);
    assert.equal(reply.status, 404, path);
    assert.doesNotMatch(await reply.text(), /id="root"|legacy shell|dataset\.fixture/, path);
  }

  // Sign-in and the session API are untouched.
  assert.equal((await on('/login')).status, 200);
  assert.equal((await on('/style.css', { auth: null })).status, 200);
  const session = await on('/api/session');
  assert.equal(session.status, 200);
  assert.equal((await session.json()).user, 'owner');
});

test('a malformed closed-item list costs the Inbox its Resolved group, never its open queue', { timeout: 30_000 }, async t => {
  // The pod's own `/v1/tasks/inbox` shape, with the additive half broken: `items` is a list and `resolved` is not. The two
  // halves are two reads of one route, so the failure of the newer, additive one must not take the older one off the screen -
  // a 503 here would answer "the Inbox is down" about a queue this relay is holding in its hand.
  const TASK = 'e'.repeat(32);
  const OPEN = '4'.repeat(32);
  const broken = { resolved: { nope: true } };
  const { base } = await startRelay(t, {
    dir: await exportDir(t),
    workerRoute: (req, res) => {
      const path = new URL(req.url, 'http://127.0.0.1').pathname;
      const send = (payload, code = 200) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (path === '/v1/inbox') return send({ questions: [] });
      if (path === '/v1/tasks/inbox') {
        return send({
          items: [{ id: OPEN, taskId: TASK, taskTitle: 'Checkout review', kind: 'report', title: 'Checkout comparison',
            createdAt: '2026-01-03T09:00:00.000Z' }],
          ...broken,
        });
      }
      return send({ error: 'not_found' }, 404);
    },
    relayEnv: { MANOLO_WORK_SESSION_AGENT: 'primary' },
  });
  const on = path => fetch(new URL(path, base), { headers: { authorization } });

  const inbox = await on('/api/inbox');
  assert.equal(inbox.status, 200, 'a malformed closed list is not a failed Inbox');
  const body = await inbox.json();
  assert.deepEqual(body.taskItems.map(item => [item.id, item.title]), [[OPEN, 'Checkout comparison']],
    'the open queue is served exactly as it was sent');
  assert.equal('resolvedTaskItems' in body, false,
    'the list that could not be read is dropped, not reported as an empty group');

  // The open queue still works as the list it is: a list that is not a list is the whole route's failure, and stays a 503.
  broken.resolved = [];
  const recover = await (await on('/api/inbox')).json();
  assert.deepEqual(recover.resolvedTaskItems, [], 'a well-formed empty list is forwarded as one');
});

test('the built Next export signs in and completes a fixture chat turn through the relay', {
  timeout: 120_000,
  skip: builtDir ? false : 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export (npm run demo with it set)',
}, async t => {
  // Opt-in is the only skip. Once the variable is set, a missing binary or a missing export is a failure: a browser check
  // that cannot run must not read as a passing one.
  assert.ok(!missingChromium, `MANOLO_NEXT_WORKSPACE_DIR is set but ${chromium} is not available; install it or unset the variable`);
  assert.ok(existsSync(join(builtDir, 'index.html')), `MANOLO_NEXT_WORKSPACE_DIR (${builtDir}) has no index.html; build web/out first`);
  const repo = fileURLToPath(new URL('../', import.meta.url));
  const demo = spawn(process.execPath, ['scripts/demo.mjs'], {
    cwd: repo, env: { ...process.env, MANOLO_NEXT_WORKSPACE_DIR: builtDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const demoClosed = once(demo, 'close');
  t.after(async () => {
    demo.kill('SIGTERM');
    await demoClosed;
  });
  let demoLog = '';
  for (const stream of [demo.stdout, demo.stderr]) stream.on('data', chunk => { demoLog += chunk; });
  let base;
  for (let attempt = 0; attempt < 400; attempt++) {
    base = /Manolo offline demo: (http:\/\/127\.0\.0\.1:\d+)/.exec(demoLog)?.[1];
    if (base || demo.exitCode !== null) break;
    await sleep(50);
  }
  assert.ok(base, demoLog);

  const { command: send, run, security, requests: browserRequests } = await workspaceChromium(t);
  // Use the relay's actual demo login. Install its cookie in the fresh Chromium profile, so the page's own API
  // requests authenticate exactly as they do after browser sign-in, without attaching a test-only request header.
  const login = await fetch(`${base}/login`, {
    method: 'POST', redirect: 'manual', body: new URLSearchParams({ username: 'owner', password: 'owner' }),
  });
  assert.equal(login.status, 303);
  const cookie = login.headers.get('set-cookie')?.match(/^([^=]+)=([^;]+)/);
  assert.ok(cookie);
  assert.equal((await send('Network.setCookie', {
    url: base, name: cookie[1], value: cookie[2], httpOnly: true, sameSite: 'Strict',
  })).success, true);
  await send('Page.navigate', { url: `${base}/` });

  const pageState = () => run(`JSON.stringify({
    marker: document.querySelector('[data-testid="next-workspace-ready"]') !== null,
    scripts: [...document.scripts].map(script => script.src).filter(Boolean),
    text: (document.body?.innerText ?? '').replace(/\\s+/g, ' ').slice(0, 200),
  })`);
  let seen;
  for (let attempt = 0; attempt < 400; attempt++) {
    seen = JSON.parse(await pageState());
    if (seen.marker) break;
    await sleep(50);
  }
  assert.ok(seen.marker, `the built export never reported [data-testid="next-workspace-ready"]: ${JSON.stringify(seen)}\n${demoLog}`);

  // The ready marker is what the page sets when /api/session answers for this owner, so the session call is the same
  // owner the relay authenticated and not a cached page.
  assert.equal(await run(`fetch('/api/session').then(r => r.json()).then(s => s.user)`), 'owner');
  // Next's basePath assets were fetched from this relay, and the page's inline bootstrap ran under the hash-only policy.
  assert.ok(seen.scripts.some(src => src.startsWith(`${base}/next-workspace/_next/static/`)),
    `no basePath asset scripts on the page: ${JSON.stringify(seen.scripts)}`);
  // The rail is the Next shell's own inventory and order. There is no second renderer left to compare against, so the
  // list is pinned here; Browser is absent only because this fixture has no agent browser. Activity sits beside Tasks
  // because it is that surface's other view, not a second reader.
  const nextTabs = ['chat', 'conversations', 'tasks', 'activity', 'dashboard', 'inbox', 'capabilities'];
  assert.deepEqual(await run(`[...document.querySelectorAll('[role="tab"]')].map(tab => tab.id.replace(/-tab$/, ''))`), nextTabs);
  assert.equal(await run(`getComputedStyle(document.querySelector('.workspace-shell')).gridTemplateColumns.split(' ').length`), 2);
  assert.equal(await run(`document.querySelector('#browser-tab') === null`), true, 'the fixture has no agent browser');
  assert.deepEqual(await run(`[...document.querySelector('#workspace-theme').options].map(option => option.value)`),
    ['dark', 'solarized-light', 'solarized-dark']);
  await run(`(() => { const select = document.querySelector('#workspace-theme'); select.value = 'solarized-dark'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  assert.equal(await run(`document.documentElement.dataset.theme`), 'solarized-dark');
  assert.equal(await run(`localStorage.getItem('manolo.theme')`), 'solarized-dark');
  for (const key of nextTabs.slice(1)) {
    await run(`document.querySelector('#${key}-tab').click()`);
    assert.equal(await run(`document.querySelector('#${key}-tab').getAttribute('aria-selected')`), 'true');
    assert.ok(await run(`document.querySelector('#${key}-panel:not([hidden]) [data-view="${key}"]')?.childElementCount`), `${key} renders its panel`);
  }
  const waitFor = async (expression, label) => {
    for (let attempt = 0; attempt < 160; attempt++) {
      if (await run(expression)) return;
      await sleep(50);
    }
    assert.fail(`${label}\n${demoLog}`);
  };
  await run(`document.querySelector('#dashboard-tab').click()`);
  await waitFor(`Boolean(document.querySelector('[data-testid="dashboard-draft-editor"]'))`, 'dashboard editor did not load');
  const dashboardTitle = 'Next workspace test dashboard';
  await run(`(() => {
    const editor = document.querySelector('[data-testid="dashboard-draft-editor"]');
    editor.closest('details').open = true;
    editor.select();
  })()`);
  await send('Input.insertText', { text: JSON.stringify({ title: dashboardTitle, widgets: [] }) });
  await run(`document.querySelector('[data-testid="dashboard-save-draft"]').click()`);
  await waitFor(`document.querySelector('[data-testid="dashboard-draft"]')?.innerText.includes(${JSON.stringify(dashboardTitle)})`, 'draft did not save');
  await run(`document.querySelector('[data-testid="dashboard-publish"]').click()`);
  assert.ok(await run(`Boolean(document.querySelector('[data-testid="dashboard-confirm"]'))`));
  assert.equal(await run(`fetch('/api/dashboard').then(response => response.json()).then(value => value.current === null)`), true,
    'requesting confirmation does not publish the dashboard');
  await run(`document.querySelector('[data-testid="dashboard-confirm-write"]').click()`);
  await waitFor(`document.querySelector('[data-testid="dashboard-published"]')?.innerText.includes(${JSON.stringify(dashboardTitle)})`, 'confirmed dashboard was not published');
  await run(`document.querySelector('[data-testid="dashboard-draft-editor"]').select()`);
  await send('Input.insertText', { text: 'Unsaved dashboard changes' });
  await run(`document.querySelector('#capabilities-tab').click()`);
  // The inventory is one list of Blueprint rows now. The demo worker may configure none, so the section that always renders
  // once the payload arrives is what proves it reached the page - empty and absent states included.
  await waitFor(`Boolean(document.querySelector('[data-testid="capability-blueprints"]'))`, 'capabilities inventory did not load');
  await run(`document.querySelector('#dashboard-tab').click()`);
  assert.equal(await run(`document.querySelector('[data-testid="dashboard-draft-editor"]').value`), 'Unsaved dashboard changes');
  await run(`document.querySelector('#chat-tab').click()`);
  assert.equal(await run(`document.querySelector('#chat-panel').hidden`), false);
  const prompt = 'Next workspace browser smoke test';
  await run(`document.querySelector('textarea').focus()`);
  await send('Input.insertText', { text: prompt });
  assert.equal(await run(`document.querySelector('button[type="submit"]').disabled`), false);
  await run(`document.querySelector('button[type="submit"]').click()`);
  let reply;
  for (let attempt = 0; attempt < 400; attempt++) {
    reply = await run(`document.querySelector('[role="log"]')?.innerText`);
    if (reply?.includes('Fixture: ' + prompt)) break;
    await sleep(50);
  }
  assert.ok(reply?.includes('Fixture: ' + prompt), `fixture reply missing: ${reply}\n${demoLog}`);
  await waitFor(`Boolean(document.querySelector('#chat-usage')?.textContent.trim())`, 'chat usage did not refresh after the reply');
  assert.ok(await run(`(() => {
    const composer = document.querySelector('#chat-panel form').getBoundingClientRect();
    const picker = document.querySelector('#chat-model').getBoundingClientRect();
    const usage = document.querySelector('#chat-usage').getBoundingClientRect();
    return picker.top >= composer.bottom && usage.top >= picker.bottom;
  })()`), 'the usage line is below the picker, which is below the composer');
  // The turn's own input and output tokens are on its status line as soon as it settles: no disclosure to open, and
  // nothing read for them - the aggregate is the one its worker recorded and the history row already carries.
  const settledLine = `[...document.querySelectorAll('#chat-panel [data-turn-id]')].at(-1).querySelector('[data-activity-line]')`;
  assert.match(await run(`${settledLine}.innerText`), /↑[\d.]+k? ↓[\d.]+k?/,
    'the settled turn does not show its recorded token totals');
  assert.equal(await run(`Boolean(document.querySelector('#chat-panel details.turn-usage'))`), false,
    'the separate Usage disclosure is gone');

  // Exercise the real relay's local Markdown engine and check the rendered DOM, not merely the reply text.
  await run(`document.querySelector('#chat-panel textarea').focus()`);
  await send('Input.insertText', {
    text: 'Render this:\n\n## Markdown heading\n\n- First\n- Second\n\nInline `code`.\n\n```js\nconst value = 42; // ' +
      'wide '.repeat(120) + '\n```\n\n```mermaid\nflowchart LR\n  A[Start] --> B[End]\n```',
  });
  await run(`document.querySelector('#chat-panel button[type="submit"]').click()`);
  await waitFor(`[...document.querySelectorAll('#chat-panel [role="log"] h2')].some(heading => heading.textContent === 'Markdown heading')`,
    'settled chat reply did not render Markdown');
  assert.ok(await run(`Boolean(document.querySelector('#chat-panel [role="log"] ul li'))`));
  await waitFor(`Boolean(document.querySelector('#chat-panel [role="log"] svg[role="img"]'))`,
    'the bundled Pele renderer did not draw the Mermaid fence');
  assert.deepEqual(await run(`(() => {
    const log = document.querySelector('#chat-panel [role="log"]');
    const inline = log.querySelector('p > code');
    const block = log.querySelector('pre > code.language-js');
    const font = element => getComputedStyle(element).fontSize;
    return { base: font(document.documentElement), inline: font(inline) === font(inline.parentElement),
      block: font(block) === font(block.closest('pre').parentElement) };
  })()`), { base: '15px', inline: true, block: true });
  assert.ok(await run(`(() => {
    const log = document.querySelector('#chat-panel [role="log"]');
    const code = log.querySelector('pre > code.language-js').parentElement;
    code.scrollLeft = 100;
    return code.scrollLeft > 0 && [log.firstElementChild, code].every(element => {
      const style = getComputedStyle(element);
      return style.scrollbarWidth === 'thin' && style.scrollbarColor.endsWith('rgba(0, 0, 0, 0)');
    });
  })()`), 'chat and code use thin scrollbars with transparent tracks without clipping long code lines');

  // On a phone-sized viewport the composer must scroll inside the textarea, not push Send out of view.
  await send('Emulation.setDeviceMetricsOverride', { width: 360, height: 600, deviceScaleFactor: 1, mobile: true });
  const mobileLayout = await run(`(() => {
    const { left, right } = document.querySelector('.workspace-chat').getBoundingClientRect();
    const code = document.querySelector('#chat-panel pre > code.language-js').parentElement;
    return {
      viewportWidth: innerWidth, pageWidth: document.documentElement.scrollWidth,
      chatFits: left >= 0 && right <= 361,
      codeScrolls: code.scrollWidth > code.clientWidth,
    };
  })()`);
  assert.deepEqual(mobileLayout, { viewportWidth: 360, pageWidth: 360, chatFits: true, codeScrolls: true });
  await run(`document.querySelector('textarea').focus()`);
  await send('Input.insertText', { text: Array.from({ length: 60 }, (_, i) => `Line ${i}`).join('\n') });
  const draftLayout = await run(`(() => {
    const textarea = document.querySelector('textarea');
    const send = document.querySelector('button[type="submit"]');
    return { scrolls: textarea.scrollHeight > textarea.clientHeight + 20,
      sendVisible: send.getBoundingClientRect().bottom <= innerHeight + 1 };
  })()`);
  assert.deepEqual(draftLayout, { scrolls: true, sendVisible: true });

  const drawer = "document.querySelector('#workspace-menu')";
  const menuButton = "document.querySelector('[aria-controls=\"workspace-menu\"]')";
  await waitFor(`Boolean(${drawer}.querySelector('#chat-tab'))`, 'mobile tabs did not move into the drawer');
  assert.equal(await run(`${drawer}.open`), false);
  assert.equal(await run(`document.querySelector('#chat-tab').getClientRects().length`), 0);
  assert.equal(await run(`${menuButton}.checkVisibility()`), true);
  await run(`${menuButton}.click()`);
  assert.equal(await run(`${drawer}.matches(':modal') && document.activeElement.id === 'chat-tab'`), true);
  assert.equal(await run(`${menuButton}.getAttribute('aria-expanded')`), 'true');
  await run(`document.querySelector('#chat-panel textarea').focus()`);
  assert.equal(await run(`document.activeElement.id`), 'chat-tab', 'the open drawer makes the background inert');
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await waitFor(`${menuButton}.getAttribute('aria-expanded') === 'false'`, 'Escape did not close the drawer');
  assert.equal(await run(`document.activeElement === ${menuButton}`), true);

  await run(`${menuButton}.click()`);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, x: 350, y: 80 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, x: 350, y: 80 });
  await waitFor(`!${drawer}.open`, 'tapping the backdrop did not dismiss the drawer');

  for (const key of ['conversations', 'chat']) {
    await run(`${menuButton}.click(); document.querySelector('#${key}-tab').click()`);
    assert.equal(await run(`!${drawer}.open && !document.querySelector('#${key}-panel').hidden`), true);
  }
  assert.equal(await run(`document.querySelector('#chat-panel textarea').value.split('\\n').length`), 60,
    'switching mobile views preserves the chat draft');

  await run(`${menuButton}.click()`);
  await send('Emulation.setDeviceMetricsOverride', { width: 900, height: 600, deviceScaleFactor: 1, mobile: false });
  await waitFor(`!${drawer}.open && document.querySelector('#chat-tab').checkVisibility()`, 'the desktop rail did not return');
  assert.equal(await run(`${menuButton}.checkVisibility()`), false);

  // Drop only the first status read. The real relay should receive one submission, and retry should read its same ID.
  await run(`(() => {
    const fetchForTest = window.fetch.bind(window);
    window.turnRequests = { posts: 0, reads: [], usage: 0 };
    window.fetch = (input, init) => {
      const path = new URL(input, location.origin).pathname;
      if (path === '/api/turns' && init?.method === 'POST') window.turnRequests.posts++;
      if (path.startsWith('/api/turns/')) {
        // A turn's token ledger is a different read of the same turn, not a second turn: the turn ID is the path's own.
        if (path.endsWith('/usage')) window.turnRequests.usage++;
        else window.turnRequests.reads.push(path);
        if (window.turnRequests.reads.length === 1) return Promise.reject(new TypeError('Simulated status interruption'));
      }
      return fetchForTest(input, init);
    };
  })()`);
  await run(`document.querySelector('textarea').select()`);
  const recoveryPrompt = 'Next workspace interrupted status check';
  await send('Input.insertText', { text: recoveryPrompt });
  // React should not handle Enter as submit while an IME is still composing the draft.
  for (const modifiers of ['isComposing: true, ctrlKey: true', '']) {
    await run(`document.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown',
      { key: 'Enter', bubbles: true, cancelable: true, ${modifiers} }))`);
    assert.equal(await run('window.turnRequests.posts'), 0, 'IME or unmodified Enter must not submit');
  }
  await run(`document.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown',
    { key: 'Enter', bubbles: true, cancelable: true, ctrlKey: true }))`);
  const statusRetry = `[...document.querySelectorAll('#chat-panel button')].find(button => button.textContent.trim() === 'Check status')`;
  assert.equal(await run(`document.querySelector('#chat-panel textarea').disabled`), false, 'the next draft remains editable while a reply is pending');
  assert.equal(await run(`document.querySelector('#chat-panel button[type="submit"]').disabled`), true, 'send still waits for the pending reply');
  for (let attempt = 0; attempt < 400 && !(await run(`Boolean(${statusRetry})`)); attempt++) await sleep(50);
  assert.ok(await run(`Boolean(${statusRetry})`), 'interrupted acknowledgement polling should offer a status check');
  assert.doesNotMatch(await run(`document.body.innerText`), /message did not send/i);
  await run(`${statusRetry}.click()`);
  for (let attempt = 0; attempt < 400; attempt++) {
    reply = await run(`document.querySelector('[role="log"]')?.innerText`);
    if (reply?.includes('Fixture: ' + recoveryPrompt)) break;
    await sleep(50);
  }
  assert.ok(reply?.includes('Fixture: ' + recoveryPrompt), `fixture reply did not recover: ${reply}\n${demoLog}`);
  const requests = await run('window.turnRequests');
  assert.equal(requests.posts, 1, 'checking status must not submit another turn');
  assert.ok(requests.reads.length >= 2);
  assert.equal(new Set(requests.reads).size, 1, 'checking status must retain the original turn ID');
  // Reload on a phone: long history should open on the newest reply and follow the bottom even if the composer grows.
  await send('Emulation.setDeviceMetricsOverride', { width: 360, height: 600, deviceScaleFactor: 1, mobile: true });
  await send('Page.reload');
  const scroller = "document.querySelector('.chat-scroll')";
  const bottomGap = `(${scroller}.firstElementChild.getBoundingClientRect().bottom - ${scroller}.getBoundingClientRect().bottom)`;
  await waitFor(`document.querySelector('[role="log"]')?.innerText.includes(${JSON.stringify('Fixture: ' + recoveryPrompt)})
    && Boolean(document.querySelector('#chat-usage'))`, 'settled chat history and controls did not load across a browser reload');
  // A fresh load draws the same totals from the history row: no click, and no per-turn ledger read behind it.
  assert.match(await run(`[...document.querySelectorAll('#chat-panel [data-turn-id]')].at(-1).querySelector('[data-activity-line]').innerText`),
    /↑[\d.]+k? ↓[\d.]+k?/, 'the reloaded transcript lost the token totals');
  assert.ok(await run(`${scroller}.scrollHeight > ${scroller}.clientHeight`), 'the loaded history has to overflow');
  await waitFor(`${bottomGap} <= 1`, 'reloaded chat did not open on the newest reply');
  const chatHeight = await run(`${scroller}.clientHeight`);
  await run(`document.querySelector('#chat-panel textarea').focus()`);
  await send('Input.insertText', { text: 'More lines in the composer\n'.repeat(30) });
  await waitFor(`${scroller}.clientHeight < ${chatHeight} - 50`, 'a long draft did not resize the transcript');
  await waitFor(`${bottomGap} <= 1`, 'resizing the transcript with the composer hid the newest reply');

  const jumpButton = "document.querySelector('[aria-label=\"Jump to latest messages\"]')";
  assert.equal(await run(`Boolean(${jumpButton})`), false);
  const wheelPoint = await run(`(() => {
    const { left, top, width, height } = ${scroller}.getBoundingClientRect();
    return { x: left + width / 2, y: top + height / 2 };
  })()`);
  await send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...wheelPoint, deltaX: 0, deltaY: -10_000 });
  await waitFor(`${bottomGap} > 40 && Boolean(${jumpButton})`, 'could not scroll up to read older messages');
  assert.ok(await run(`(() => {
    const first = ${scroller}.querySelector('[data-turn-id]');
    return first.innerText.includes(${JSON.stringify(prompt)}) &&
      Math.abs(first.getBoundingClientRect().top - ${scroller}.getBoundingClientRect().top) < 16;
  })()`), 'the oldest turn is still first and reachable at the top');
  await run(`${jumpButton}.click()`);
  await waitFor(`${bottomGap} <= 1 && !${jumpButton}`, 'jump to latest did not return to the bottom');
  assert.equal(await run(`document.documentElement.dataset.theme`), 'solarized-dark', 'the legacy theme key survives reload');
  // The browser's own request list: nothing asked for a per-turn ledger, because nothing needed to.
  assert.deepEqual(browserRequests.filter(entry => /\/api\/turns\/[^/]+\/usage$/.test(entry.url)).map(entry => entry.url), [],
    'the status line never reads a per-turn usage ledger');
  assert.deepEqual(security, [], 'the page was served with a CSP that blocked part of it');
});

test('Next Chat keeps one status line for a turn and opens its calls, one row each, on demand', {
  timeout: 60_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const queued = { name: 'read', status: 'pending' };
  const shell = { name: 'shell', status: 'running' };
  const live = (tools, turns = 1) => ({ status: 'pending', activity: 'running', live: { tools, turns } });
  const output = 'older line\n' + 'wide '.repeat(200) + '\n<img src=x>\n';
  let result = { status: 'pending', activity: 'queued' };
  let turnId;
  // What the worker recorded for this turn when it settled. The history row and the settled reply carry it, so the status
  // line can show the totals with nothing to open - and the count below proves no rendered turn reads a ledger of its own.
  let usage = { input: 4_321, output: 56 };
  let usageReads = 0;
  const { base } = await startRelay(t, {
    dir: builtDir,
    workerRoute(req, res) {
      let payload;
      if (req.headers['x-manolo-owner'] === 'owner') {
        if (req.url === '/v1/conversations') {
          payload = { turns: result.status === 'done' ? [{
            id: turnId, text: 'Watch some tools', createdAt: '2026-01-01T12:00:00Z',
            status: 'done', reply: result.text, tools: result.tools, ...(usage && { usage }),
          }] : [] };
        } else if (req.url.startsWith('/v1/turns/')) {
          if (req.url.endsWith('/usage')) {
            usageReads += 1;
            payload = { steps: [] };
          } else if (req.method === 'PUT') {
            let body = '';
            req.setEncoding('utf8');
            req.on('data', chunk => { body += chunk; });
            req.on('end', () => {
              turnId = JSON.parse(body).clientId;
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(JSON.stringify(result));
            });
            return;
          }
          // A settled turn's reply carries the aggregate its worker recorded, exactly as `/v1/turns/:id` does.
          if (req.url === `/v1/turns/${turnId}`) payload = { ...result, ...(result.status === 'done' && usage && { usage }) };
        }
      }
      res.writeHead(payload ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload ?? { error: 'not_found' }));
    },
  });
  const { command, run, security } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Emulation.setDeviceMetricsOverride', { width: 360, height: 600, deviceScaleFactor: 1, mobile: true });
  await command('Page.navigate', { url: `${base}/` });
  const wait = async (js, label) => {
    for (let attempt = 0; attempt < 160; attempt++) {
      if (await run(js)) return;
      await sleep(50);
    }
    assert.fail(label);
  };
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'workspace did not load');
  await run(`document.querySelector('#chat-panel textarea').focus()`);
  await command('Input.insertText', { text: 'Watch some tools' });
  await run(`document.querySelector('#chat-panel button[type="submit"]').click()`);

  // One line owns the turn's state, and it says the state in words rather than a sentence with a full stop.
  await wait(`document.querySelector('#chat-panel [role="log"]').innerText.includes('Queued')`, 'the queued line is missing');
  const line = `document.querySelector('#chat-panel [data-activity-line]')`;
  const summary = `${line}?.querySelector(':scope > summary')`;
  const rows = `${line}.querySelectorAll('[data-activity-row]')`;
  const firstRow = `${rows}[0]`;
  const toolOutput = `${firstRow}.querySelector('[aria-label="Tool output"]')`;
  assert.equal(await run(`Boolean(${summary})`), false, 'a queued turn has nothing to open, so it has no disclosure');
  assert.match(await run(`${line}.innerText`), /waiting for the worker/);

  result = live([shell, queued]);
  await wait(`${summary}?.innerText.includes('Running')`, 'the running line did not replace the queued one');
  assert.equal(await run(`${line}.open`), false, 'a live turn starts folded');
  // The line names the call and its key info, and shows that call's last two output lines rather than a growing log.
  assert.match(await run(`${summary}.innerText`), /Running/);
  assert.match(await run(`${summary}.innerText`), /2 calls/);
  assert.match(await run(`${summary}.innerText`), /shell/);
  // The elapsed clock ticks without new output, the same way the tool cards' did.
  const before = await run(`${summary}.innerText`);
  await sleep(1300);
  const after = await run(`${summary}.innerText`);
  assert.notEqual(after, before, 'the elapsed clock did not tick');
  assert.match(after, /\d+s/, 'the usage carries no clock');
  assert.equal(await run(`${line}.querySelectorAll('[data-activity-row]').length`), 2, 'both calls of the round are listed');

  result = live([{ ...shell, output }, { ...queued, status: 'running', output: 'reading' }]);
  await wait(`${summary}?.innerText.includes('<img src=x>')`, 'the rolling tail did not update');
  const tail = `${summary}.querySelector('.tool-output-tail')`;
  assert.equal(await run(`${tail}.children.length`), 2);
  // The tail is text: an image tag in a tool's output is never rendered, and the oldest line has rolled away.
  assert.equal(await run(`${tail}.textContent.includes('older line') || Boolean(${tail}.querySelector('img'))`), false);
  assert.equal(await run(`${line}.getBoundingClientRect().right <= innerWidth`), true, 'long output made the phone layout overflow');

  // Opening the line shows one row per call, in start order, each with the call's own right-aligned time.
  await run(`${summary}.click()`);
  assert.equal(await run(`${tail}.checkVisibility()`), false, 'the summary does not repeat the expanded running preview');
  assert.equal(await run(`${rows}.length`), 2);
  assert.match(await run(`${firstRow}.innerText`), /shell/);
  assert.match(await run(`${rows}[1].innerText`), /read/);
  assert.equal(await run(`${firstRow}.open || ${rows}[1].open`), false, 'rows start folded inside the list');

  // Opening one row shows its key info and the whole output, not the tail.
  await run(`${firstRow}.querySelector('summary').click()`);
  assert.equal(await run(`${toolOutput}.textContent`), output);
  assert.match(await run(`${firstRow}.innerText`), /shell/);
  // Fold it again: the line's own second and third lines only belong to the folded state.
  await run(`${line}.open = false`);

  // A new model turn keeps the finished round in the same flat list: no per-round group, no vanished calls.
  result = live([{ ...shell, output: 'new round, same tool' }], 2);
  await wait(`${rows}.length === 3`, 'the finished round was dropped when the next one started');
  // The row the owner opened is still that row, and the new round's row starts folded rather than inheriting its state.
  assert.equal(await run(`${firstRow}.open`), true, 'the opened row closed itself when the next round started');
  assert.equal(await run(`${rows}[2].open`), false, "a new row must not inherit the state of the row above it");
  // The usage counts every call of the turn, including the retained round's.
  assert.match(await run(`${summary}.innerText`), /3 calls/);

  result = live([
    { name: 'shell', status: 'ok', output: 'Retained result', diff: '+ change', durationMs: 1250 },
    { ...queued, status: 'running', output: 'next tool' },
  ], 2);
  await wait(`${summary}?.innerText.includes('read')`, 'the line did not move to the running call');

  // A settled turn folds to one line: the word, then the usage, and no second line at all.
  result = { status: 'done', text: 'Tools finished.', tools: [
    { name: 'shell', status: 'ok', args: JSON.stringify({ command: 'npm test' }), output: 'Final shell output', durationMs: 1250 },
    { name: 'read', status: 'error', args: JSON.stringify({ path: 'docs/notes.md' }), output: 'Final error output' },
  ] };
  await wait(`${summary}?.innerText.includes('Done')`, 'the settled line did not replace the live one');
  assert.equal(await run(`${line}.open`), false, 'a settled turn starts folded, showing one line');
  assert.equal(await run(`${rows}[0].checkVisibility()`), false);
  // One right-aligned group: the two calls, the turn's own recorded tokens, and the settled time.
  assert.match(await run(`${summary}.innerText`), /2 calls · ↑4\.3k ↓56 · 1\.3s/);
  assert.equal(await run(`Boolean(${line}.querySelector('details.turn-usage'))`), false, 'the separate Usage disclosure is gone');
  // The failure is on its row, with its own tone, not in the line's word.
  assert.equal(await run(`${rows}[1].querySelector('[role="img"]').getAttribute('data-status')`), 'failure');
  await run(`${summary}.click()`);
  await run(`${rows}[0].querySelector('summary').click()`);
  assert.equal(await run(`${toolOutput}.innerText`), 'Final shell output');
  // The row's key info is the command, not the arguments blob.
  assert.match(await run(`${rows}[0].innerText`), /command: npm test/);
  assert.equal(await run(`${rows}[0].innerText.includes('{"command"')`), false);

  // A reload reads the same settled turn from history: still one line, still one row per call.
  await command('Page.reload');
  await wait(`${summary}?.innerText.includes('Done')`, 'the history line did not load');
  // A fresh load shows the same totals the settle read showed, without a click: they came with the history row.
  assert.match(await run(`${summary}.innerText`), /↑4\.3k ↓56/, 'a reload lost the recorded token totals');
  assert.equal(await run(`${line}.open`), false, 'finished history must start collapsed');
  assert.equal(await run(`${toolOutput}.checkVisibility()`), false);
  await run(`${summary}.click()`);
  await run(`${rows}[0].querySelector('summary').click()`);
  assert.equal(await run(`${toolOutput}.innerText`), 'Final shell output');

  // A row whose worker recorded no aggregate claims nothing at all: no count, and above all no invented zero.
  usage = undefined;
  await command('Page.reload');
  await wait(`${summary}?.innerText.includes('Done')`, 'the history line did not reload without an aggregate');
  assert.equal(await run(`/↑|↓/.test(${summary}.innerText)`), false, 'a turn with no recorded aggregate showed a token count');
  // A pair that is not two counters is not a total either, so the same line stays silent.
  usage = { input: 7 };
  await command('Page.reload');
  await wait(`${summary}?.innerText.includes('Done')`, 'the history line did not reload with a partial aggregate');
  assert.equal(await run(`/↑|↓/.test(${summary}.innerText)`), false, 'a partial pair was served as a total');
  // A real zero is a reported number, so it keeps its digits.
  usage = { input: 0, output: 0 };
  await command('Page.reload');
  await wait(`${summary}?.innerText.includes('Done')`, 'the history line did not reload with a zero');
  assert.match(await run(`${summary}.innerText`), /↑0 ↓0/, 'a real zero was dropped instead of shown');
  // Five loads and not one per-turn ledger read: the totals always came with rows the page already reads.
  assert.equal(usageReads, 0, 'a rendered turn read a usage ledger of its own');
  assert.deepEqual(security, []);
});

test('the Next Conversations browser and optional desktop use the real relay routes', {
  timeout: 40_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const desktop = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><p id="desktop-test">Fixture remote desktop</p>');
  }).listen(0, '127.0.0.1');
  await once(desktop, 'listening');
  t.after(() => { desktop.closeAllConnections(); desktop.close(); });
  const active = { id: 'sess-active', parentTurnId: 'turn-active', status: 'running', target: 'pod', title: 'Active work' };
  const ended = { id: 'sess-finished', parentTurnId: 'turn-finished', status: 'done', target: 'pod', title: 'Finished work' };
  // What the worker still holds for the routing rows the relay will be seeded with. The relay's own rows have no bodies:
  // every terminal job was scrubbed, which is why a transcript can only come from here.
  const entries = {
    'telegram:101': {
      'dm-old': { text: 'An older question', status: 'done', reply: 'Older answer' },
      'dm-new': { text: 'Latest DM question', status: 'done', reply: 'Latest answer' },
    },
    'telegram:202': { 'room-1': { text: 'Room question', status: 'done', reply: 'Room answer' } },
  };
  const entryOwners = [];
  const notice = { taskId: 'a'.repeat(32), kind: 'progress', text: 'Task progress from the worker', createdAt: '2026-01-01T12:00:00Z' };
  let sessionReads = 0;
  let taskStatus = 'running';
  let taskOutput = 'older task line\nnewest task line';
  const taskToolStartedAt = Date.now() - 12_000;
  const { base } = await startRelay(t, {
    dir: builtDir,
    relayEnv: { MANOLO_BROWSER_URLS: JSON.stringify({ primary: `http://127.0.0.1:${desktop.address().port}` }), MANOLO_WORK_SESSION_AGENT: 'primary' },
    seed: seedConversations,
    async workerRoute(req, res) {
      const url = new URL(req.url, 'http://127.0.0.1');
      const path = url.pathname;
      const task = { id: notice.taskId, title: 'Fixture Task', status: taskStatus, createdAt: notice.createdAt };
      let payload = null;
      if (path === '/v1/turn-entries') {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const owner = req.headers['x-manolo-owner'];
        entryOwners.push(owner);
        const found = (JSON.parse(raw).ids ?? []).flatMap(id => entries[owner]?.[id] ? [{ id, ...entries[owner][id] }] : []);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ entries: found }));
        return;
      }
      if (req.headers['x-manolo-owner'] === 'owner') {
        switch (path) {
          case '/v1/conversations':
            payload = { turns: [{ id: ended.parentTurnId, text: 'Summarize the report', createdAt: notice.createdAt, status: 'done', reply: 'Report finished' }] };
            break;
          case '/v1/sessions': sessionReads += 1; payload = { sessions: [active, ended] }; break;
          case `/v1/sessions/${ended.id}`:
            payload = { session: { ...ended, transcript: [{ role: 'assistant', text: '## Completed report' }] } };
            break;
          case '/v1/tasks/events': payload = { events: [notice] }; break;
          case '/v1/tasks': payload = taskStatus === 'running' ? { active: [task], history: [] } : { active: [], history: [task] }; break;
          case `/v1/tasks/${task.id}`:
            if (url.searchParams.get('image') === '1.0') {
              res.writeHead(200, { 'content-type': 'image/png' });
              res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
              return;
            }
            payload = url.searchParams.get('details') === '1' ? { entries: [{
              entryId: 1, role: 'assistant', text: taskStatus === 'done' ? 'Completed execution' : 'Working on the report', tools: [
                taskStatus === 'done'
                  ? { name: 'read', status: 'ok', output: 'Fixture file contents', images: [{ entryId: 1, index: 0, mimeType: 'image/png' }] }
                  : { name: 'read', status: 'pending', args: '{"path":"report.txt"}' },
              ],
            }] } : { task, transcript: [{ role: 'assistant', text: 'Task summary' }] };
            if (taskStatus === 'running' && url.searchParams.get('live') === '1') {
              payload.live = { turns: 1, tools: [{ name: 'read', status: 'running', output: taskOutput, startedAt: taskToolStartedAt }] };
            }
            break;
        }
      }
      res.writeHead(payload ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload ?? { error: 'not_found' }));
    },
  });
  const { command, run, security } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Page.navigate', { url: `${base}/` });
  const wait = async (js, label) => {
    for (let attempt = 0; attempt < 160; attempt++) {
      if (await run(js)) return;
      await sleep(50);
    }
    assert.fail(label);
  };
  await wait(`Boolean(document.querySelector('#browser-tab'))`, 'agent desktop capability never loaded');
  const viewTask = `[...document.querySelectorAll('#chat-panel button')].find(button => button.textContent.trim() === 'View task')`;
  await wait(`Boolean(${viewTask})`, 'worker Task notice never reached the Chat timeline');
  assert.ok(await run(`document.querySelector('#chat-panel [role="log"]').innerText.includes(${JSON.stringify(notice.text)})`));
  await run(`${viewTask}.click()`);
  assert.equal(await run(`document.querySelector('#tasks-tab').getAttribute('aria-selected')`), 'true');
  // The detail has one disclosure, not a second Details control. Closed, its summary carries the running operation and the
  // tail of its recorded output; opening it is what reads the retained transcript and shows the live tool rows in full.
  const executionDetails = `document.querySelector('#tasks-panel details[data-execution]')`;
  await wait(`Boolean(${executionDetails})`, 'the detail has no Execution disclosure');
  assert.equal(await run(`[...document.querySelectorAll('#tasks-panel button')].some(el => el.textContent.trim() === 'Details')`), false,
    'the detail still carries a separate Details control');
  const executionSummary = `${executionDetails}.querySelector(':scope > summary')`;
  await wait(`${executionSummary}.innerText.includes('newest task line')`,
    'the closed Execution summary did not show the running call output');
  assert.equal(await run(`${executionDetails}.open`), false);
  await run(`${executionSummary}.click()`);
  await wait(`${executionDetails}.open`, 'the Execution disclosure did not open');
  // The live round is the one shared progress line the Chat transcript draws: the activity word, the running call's key
  // info and newest output, and its own ticking clock.
  const liveGroup = `document.querySelector('#tasks-panel [data-activity-line]')`;
  const liveSummary = `${liveGroup}?.querySelector(':scope > summary')`;
  await wait(`Boolean(${liveSummary})`, 'running Task tool output did not load');
  assert.equal(await run(`${liveGroup}.open`), false);
  await wait(`/·\\s*(?:\\d+m\\s*)?[1-9]\\d*s\\b/.test(${liveSummary}.innerText)`, 'Task timer did not use the reported tool start time');
  taskOutput += '\nsecond task update';
  await wait(`${liveSummary}?.innerText.includes('second task update')`, 'running Task output did not refresh');
  assert.equal(await run(`${liveSummary}.innerText.includes('older task line')`), false);
  await run(`${liveSummary}.click()`);
  const liveTool = `${liveGroup}.querySelector('[data-activity-row]')`;
  await run(`${liveTool}.querySelector('summary').click()`);
  assert.equal(await run(`${liveGroup}.querySelector('[aria-label="Tool output"]').innerText`), taskOutput);
  taskOutput += '\nthird task update';
  await wait(`${liveGroup}?.querySelector('[aria-label="Tool output"]')?.innerText.includes('third task update')`, 'open tool details stopped refreshing');
  assert.equal(await run(`${liveTool}.open`), true);

  await wait(`document.querySelector('#tasks-panel').innerText.includes('Working on the report')`, 'expanded live execution transcript did not load');
  assert.equal(await run(`document.querySelector('[aria-label="Detailed execution transcript"] .tool-card')`), null,
    'the execution log must not duplicate the live slot as a queued tool');
  taskStatus = 'done';
  await wait(`document.querySelector('#tasks-panel').innerText.includes('Completed execution')`, 'execution details did not refresh when the Task settled');
  const finishedGroup = `document.querySelector('[aria-label="Detailed execution transcript"] details.tool-activity')`;
  assert.equal(await run(`${finishedGroup}.open`), false);
  assert.equal(await run(`${finishedGroup}.querySelector(':scope > summary').innerText.trim()`), '1 tool call');
  await run(`${finishedGroup}.querySelector(':scope > summary').click()`);
  await run(`${finishedGroup}.querySelector('.tool-card > summary').click()`);
  await wait(`document.querySelector('#tasks-panel').innerText.includes('Fixture file contents')`, 'tool output did not render');
  await wait(`document.querySelector('#tasks-panel img')?.naturalWidth === 1`, 'authenticated Task image did not load');
  // Conversations replaces the Sessions list. It is one list of this agent's retained conversations: a Telegram DM, a
  // shared room and peer notes, newest first. The main Web Chat turn is not one of them - it stays in Chat.
  assert.equal(await run(`Boolean(document.querySelector('#sessions-tab'))`), false, 'Sessions is no longer a top-level view');
  await run(`document.querySelector('#conversations-tab').click()`);
  await wait(`document.querySelectorAll('#conversations-panel [data-conversation-id]').length === 3`,
    'the conversation list did not load');
  const listText = `document.querySelector('#conversations-panel').innerText`;
  assert.ok(await run(`${listText}.includes('User 101')`), 'the Telegram DM is missing');
  assert.ok(await run(`${listText}.includes('Room -1001')`), 'the shared room is missing');
  assert.ok(await run(`${listText}.includes('Agent notes')`), 'the peer notes are missing');
  assert.equal(await run(`${listText}.includes('Summarize the report')`), false, 'the Web Chat thread must not appear here');
  const ordered = `[...document.querySelectorAll('#conversations-panel [data-conversation-id]')].map(el => el.textContent)`;
  assert.match(await run(`${ordered}.join('|')`), /Agent notes.*Room -1001.*User 101/, 'the list is newest first');
  const dmRow = `[...document.querySelectorAll('#conversations-panel [data-conversation-id]')].find(el => el.textContent.includes('User 101'))`;
  await run(`${dmRow}.click()`);
  await wait(`document.querySelector('[aria-label="Conversation transcript"]')?.innerText.includes('Latest DM question')`,
    'the DM transcript did not load');
  const transcriptText = `document.querySelector('[aria-label="Conversation transcript"]').innerText`;
  assert.ok(await run(`${transcriptText}.includes('Latest answer')`), 'the recorded reply is missing');
  assert.ok(await run(`${transcriptText}.includes('Older answer')`), 'the older turn of the same conversation is missing');
  assert.equal(await run(`document.querySelector('[data-conversation-title]').innerText.includes('User 101')`), true);
  // Text came from the transport principal the routing row recorded; the browser owner was never asserted to the worker.
  assert.deepEqual([...new Set(entryOwners)].sort(), ['telegram:101']);
  assert.equal(await run(`document.querySelector('#conversations-panel textarea, #conversations-panel [contenteditable]')`), null,
    'Conversations is read-only: there is no composer');
  await run(`[...document.querySelectorAll('#conversations-panel button')].find(el => el.textContent.trim() === 'Back to conversations').click()`);
  await wait(`Boolean(document.querySelector('#conversations-panel [data-conversation-id]'))`, 'Back did not return to the list');
  const roomRow = `[...document.querySelectorAll('#conversations-panel [data-conversation-id]')].find(el => el.textContent.includes('Room -1001'))`;
  await run(`${roomRow}.click()`);
  await wait(`document.querySelector('[aria-label="Conversation transcript"]')?.innerText.includes('Member 202')`,
    'the shared room transcript did not name the member who spoke');
  await run(`[...document.querySelectorAll('#conversations-panel button')].find(el => el.textContent.trim() === 'Back to conversations').click()`);
  await run(`document.querySelector('#browser-tab').click()`);
  await wait(`Boolean(document.querySelector('#browser-panel iframe')?.contentDocument?.querySelector('#desktop-test'))`, 'desktop did not load through the relay');
  await run(`document.querySelector('#chat-tab').click()`);
  assert.equal(await run(`Boolean(document.querySelector('#browser-panel iframe'))`), false, 'leaving the panel releases the desktop iframe');
  const relatedSession = `[...document.querySelectorAll('#chat-panel button, #chat-panel a')].find(el => el.textContent.includes('Finished work'))`;
  await wait(`Boolean(${relatedSession})`, 'Chat did not show the session related to the recorded turn');
  await run(`${relatedSession}.click()`);
  assert.equal(await run(`document.querySelector('#conversations-tab').getAttribute('aria-selected')`), 'true');
  await wait(`document.querySelector('[data-work-session-id="sess-finished"]')?.innerText === 'Finished work'`,
    'the Chat link did not open the related work session');
  await wait(`document.querySelector('[aria-label="Work session transcript"] h2')?.textContent === 'Completed report'`,
    'the work session transcript did not render its Markdown');
  await run(`[...document.querySelectorAll('#conversations-panel button')].find(el => el.textContent.trim() === 'Back to conversations').click()`);
  await wait(`Boolean(document.querySelector('#conversations-panel [data-conversation-id]'))`, 'Back did not return to the list');
  assert.equal(await run(`document.querySelector('#conversations-panel').innerText.includes('Finished work')`), false,
    'a work session is not promoted into the conversation list');

  const readsBeforeReload = sessionReads;
  await run(`localStorage.setItem('manolo.pending-turn.v1.owner.primary', JSON.stringify({ id: 'unconfirmed-turn', text: 'Recover me' }))`);
  await command('Page.reload');
  await wait(`document.querySelector('#chat-panel textarea')?.value === 'Recover me'`, 'the unconfirmed draft was not restored');
  for (let attempt = 0; sessionReads === readsBeforeReload && attempt < 160; attempt++) await sleep(50);
  assert.equal(sessionReads, readsBeforeReload + 1, 'a one-off session refresh should still follow history');
  await sleep(2500); // Longer than the normal two-second pending-turn poll.
  assert.equal(sessionReads, readsBeforeReload + 1, 'an unconfirmed submission must not start a session poll');
  assert.deepEqual(security, []);
});

test('a work-session branch opens the same authoritative detail from Chat, a link and a reload', {
  timeout: 90_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  // A work session is the Chat turn's branch summary: quick work that never became a Task, so it has its own durable
  // record and its own detail rather than a second transcript on the Task route. The Conversation entry point has to resolve
  // that detail the way a Task notice resolves the Task's: a press leaves a link, the link reloads into the same authorized
  // read, an id this conversation may not read says so, and the phone is the same surface with no overflow.
  const branch = { id: 'sess-branch', parentTurnId: 'turn-branch', status: 'done', target: 'pod', title: 'Lease review' };
  // One Task beside the session, so the two execution links can share a history stack: its own title is what "Back returned
  // to the Task the session displaced" is asserted by.
  const task = { id: 'd'.repeat(32), title: 'Lease checklist', status: 'done', scheduled: false,
    createdAt: '2026-01-07T08:00:00.000Z', updatedAt: '2026-01-07T09:00:00.000Z', outcome: 'Sent the checklist.' };
  const reads = { details: [] };
  const failDetail = { 'sess-gone': 404, 'sess-denied': 403, 'sess-unreachable': 503 };
  // Access that ends while the owner is on another tab: the same session, refused from the next read on. The delay holds
  // that refusal open, so the window between the return and its answer can be observed.
  let denyBranch = false;
  let denyDelay = 0;
  const turn = { id: 'turn-branch', text: 'Review the lease', createdAt: '2026-01-08T08:00:00.000Z', status: 'done', reply: 'I delegated the review.' };
  const { base } = await startRelay(t, {
    dir: builtDir,
    relayEnv: { MANOLO_WORK_SESSION_AGENT: 'primary' },
    async workerRoute(req, res) {
      const path = new URL(req.url, 'http://127.0.0.1').pathname;
      let payload;
      if (req.headers['x-manolo-owner'] === 'owner') {
        if (path === '/v1/conversations') payload = { turns: [turn] };
        else if (path === '/v1/sessions') payload = { sessions: [branch] };
        else if (path === '/v1/tasks') payload = { active: [], history: [task] };
        else if (path === '/v1/tasks/events') payload = { events: [] };
        else if (path === `/v1/tasks/${task.id}`) {
          payload = { task: { ...task, input: 'Check the lease.', items: [], progress: [] }, transcript: [] };
        } else if (path.startsWith('/v1/sessions/')) {
          const id = decodeURIComponent(path.slice('/v1/sessions/'.length));
          const refusal = failDetail[id];
          if (refusal !== undefined) {
            res.writeHead(refusal, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: refusal === 404 ? 'not_found' : refusal === 403 ? 'forbidden' : 'unavailable' }));
            return;
          }
          if (id === branch.id) {
            reads.details.push(id);
            if (denyBranch) {
              if (denyDelay > 0) await sleep(denyDelay);
              res.writeHead(403, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ error: 'forbidden' }));
              return;
            }
            payload = { session: { ...branch, transcript: [
              { role: 'user', text: 'Check the renewal date.' },
              { role: 'assistant', text: '## Completed lease review' },
            ] } };
          }
        }
      }
      res.writeHead(payload ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload ?? { error: 'not_found' }));
    },
  });
  const { command, run, security } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  const wait = async (js, label) => {
    for (let attempt = 0; attempt < 240; attempt++) {
      if (await run(js)) return;
      await sleep(50);
    }
    assert.fail(label);
  };
  const tab = key => `document.querySelector('#${key}-tab').getAttribute('aria-selected')`;
  const heading = `document.querySelector('[data-work-session-id]')?.textContent`;
  const transcript = `document.querySelector('[aria-label="Work session transcript"]')`;
  const paneText = `document.querySelector('#conversations-panel').innerText`;
  const related = `[...document.querySelectorAll('#chat-panel button, #chat-panel a')].find(el => el.textContent.includes('Lease review'))`;
  const back = `[...document.querySelectorAll('#conversations-panel button')].find(el => el.textContent.trim() === 'Back to conversations')`;

  // 1. The Chat turn names the branch it delegated, and pressing it is a press like a Task notice's: the Conversations tab
  //    opens on that one work session, the address names it, and its transcript is the one authorized read.
  await command('Page.navigate', { url: `${base}/` });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the workspace did not load');
  // The session list is what the Chat links are indexed from; opening Conversations reads it once, as the legacy view did.
  await run(`document.querySelector('#conversations-tab').click()`);
  await wait(`location.search === ''`, 'opening a tab wrote an address it was not given');
  await run(`document.querySelector('#chat-tab').click()`);
  await wait(`Boolean(${related})`, 'Chat did not name the work session its turn delegated');
  await run(`${related}.click()`);
  assert.equal(await run(tab('conversations')), 'true', 'the branch summary did not open in Conversations');
  assert.match(await run('location.search'), /^\?session=sess-branch$/, 'the branch summary left no direct link');
  await wait(`${heading} === 'Lease review'`, 'the linked work session did not open its title');
  await wait(`${transcript} && ${transcript}.innerText.includes('Completed lease review')`,
    'the work session transcript did not load');
  assert.ok((await run(paneText)).includes('Status: Done'), 'the work session summary is missing its state');
  assert.deepEqual(reads.details, [branch.id], 'a press read a detail other than the session it named');
  assert.equal(await run(`document.activeElement === document.querySelector('[data-work-session-id]')`), true,
    'the opened work session did not take the keyboard to its heading');

  // 2. The address is the link: a reload lands on the same session and reads it again - not shown from a cached selection.
  await command('Page.reload');
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the reloaded workspace did not load');
  await wait(`${heading} === 'Lease review'`, 'the reload did not reopen the linked work session');
  assert.equal(await run(tab('conversations')), 'true');
  assert.deepEqual(reads.details, [branch.id, branch.id], 'the reload did not re-read the session it showed');

  // 3. Back out of the detail is the panel's own Back: the list behind it, and an address that no longer names the session.
  //    The work session is not promoted into the list - it was never a conversation row.
  await run(`${back}.click()`);
  await wait(`!document.querySelector('[data-work-session-id]')`, 'Back did not close the work session');
  assert.equal(await run('location.search'), '', 'Back left the address naming the session it closed');
  assert.ok(await run(`Boolean(document.querySelector('#conversations-panel [data-conversation-id], #conversations-panel [aria-labelledby="conversations-list-heading"]'))`),
    'Back did not return to the conversation list');
  assert.equal(await run(`${paneText}.includes('Lease review')`), false, 'a work session was promoted into the conversation list');

  // 4. A same-document navigation is the shell's to answer, and a cold link is the same detail: the tab is what the address
  //    names, so a copied link (or a traversal) lands on it without a press.
  await run(`(() => { history.pushState({}, "", "/?theme=dark&session=sess-branch"); dispatchEvent(new PopStateEvent("popstate")); return true; })()`);
  await wait(`${heading} === 'Lease review'`, 'a same-document navigation did not open the session it named');
  assert.equal(await run(tab('conversations')), 'true');
  await run(`history.back()`);
  await wait(`!document.querySelector('[data-work-session-id]')`, 'Back did not close the session the address stopped naming');
  assert.equal(await run('location.search'), '', 'Back kept the address naming a session the pane does not show');
  await command('Page.navigate', { url: `${base}/?theme=dark&session=sess-branch` });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the workspace did not load on the link');
  await wait(`${heading} === 'Lease review'`, 'a cold link did not open its work session');
  assert.equal(await run(tab('conversations')), 'true');

  // 5. A session this conversation may no longer read says so on the detail it asked for, and does not pretend to be empty:
  //    gone (404) and refused (403) are the same explicit answer the Task detail gives, with no invented transcript.
  await command('Page.navigate', { url: `${base}/?session=sess-gone` });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the workspace did not load for a gone session');
  await wait(`${paneText}.includes('This session is no longer available.')`, 'a gone work session did not say it was unavailable');
  assert.equal(await run(`${heading}`), 'Work session', 'a gone session invented a title for itself');
  assert.equal(await run(`document.querySelectorAll('[aria-label="Work session transcript"] li').length`), 0,
    'a gone work session drew a transcript from no read');
  await command('Page.navigate', { url: `${base}/?session=sess-denied` });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the workspace did not load for a refused session');
  await wait(`${paneText}.includes('Sign in as an owner and try again.')`, 'a refused work session did not say it was refused');
  assert.equal(await run(`document.querySelectorAll('[aria-label="Work session transcript"] li').length`), 0,
    'a refused work session drew a transcript from no read');
  // An unreachable worker is the relay's 503, not a refusal and not an empty transcript: the pane names it and offers the
  // one control that retries this detail.
  await command('Page.navigate', { url: `${base}/?session=sess-unreachable` });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the workspace did not load for an unreachable worker');
  await wait(`${paneText}.includes('Manolo is unreachable right now. Try again in a moment. Use “Refresh” to try again.')`,
    'an unavailable worker did not say it was unreachable on the session detail');
  assert.equal(await run(`document.querySelectorAll('[aria-label="Work session transcript"] li').length`), 0,
    'an unreachable worker drew a transcript from no read');

  // 6. Back out of a work session returns to the execution detail its press displaced. The press retires `?task=`, but the
  //    Task's own entry still names it: Back must open the Task again instead of staying on the transcript because the shell
  //    believes it has already answered that Task.
  await command('Page.navigate', { url: `${base}/?task=${task.id}` });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the workspace did not load for a Task link');
  await wait(`document.querySelector('[data-task-heading]')?.innerText === 'Lease checklist'`,
    'the Task link did not open its own detail');
  assert.equal(await run(tab('tasks')), 'true');
  // The session list is what the Chat links are indexed from; opening Conversations reads it once.
  await run(`document.querySelector('#conversations-tab').click()`);
  await run(`document.querySelector('#chat-tab').click()`);
  await wait(`Boolean(${related})`, 'Chat did not name the work session after a Task link');
  await run(`${related}.click()`);
  await wait(`${heading} === 'Lease review'`, 'the session press did not open the transcript over the Task link');
  assert.equal(await run(tab('conversations')), 'true');
  assert.equal(await run('location.search'), '?session=sess-branch', 'the press did not retire the Task key it displaced');
  await run('history.back()');
  await wait(`location.search === '?task=${task.id}' && ${tab('tasks')} === 'true'`,
    'Back did not return to the Task the session press displaced');
  assert.equal(await run(`document.querySelector('[data-task-heading]')?.innerText`), 'Lease checklist',
    'Back returned to the Tasks tab without the detail the address names');
  assert.equal(await run(`Boolean(document.querySelector('[data-work-session-id]'))`), false,
    'the transcript stayed open behind the Task the address names');

  // 7. An address names one execution detail, and an Inbox card beside it is kept for the Inbox tab rather than taking the
  //    tab the detail is on: a card link that also names a work session reloads into that transcript.
  await command('Page.navigate', { url: `${base}/?inbox=chat:lease&session=sess-branch` });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the workspace did not load for a card beside a session');
  await wait(`${heading} === 'Lease review'`, 'a card beside a session hid the transcript the address names');
  assert.equal(await run(tab('conversations')), 'true', 'the Inbox card took the tab from the session the address names');
  assert.equal(await run(tab('inbox')), 'false');
  assert.equal(await run(`Boolean(document.querySelector('#inbox-panel'))`), true,
    'the card the address names was not kept for the Inbox tab');

  // 8. Access can end while the tab is elsewhere: a return to Conversations re-reads the session it shows, and the rows
  //    the earlier read left are gone *while the new read is pending* - not only after it refuses - because an answer that
  //    has not arrived is not evidence the owner may still read that transcript. The refusal is held open so the window is
  //    observable; the same read then reports the refusal in the empty pane.
  await command('Page.navigate', { url: `${base}/?session=sess-branch` });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the workspace did not load for the session');
  await wait(`${transcript} && ${transcript}.innerText.includes('Completed lease review')`,
    'the transcript did not load before access ended');
  const readsBeforeDenial = reads.details.length;
  await run(`document.querySelector('#chat-tab').click()`);
  denyBranch = true;
  denyDelay = 1200;
  await run(`document.querySelector('#conversations-tab').click()`);
  // Node-side wait for the re-read itself, so the assertions below are inside the window before its refusal lands.
  for (let attempt = 0; attempt < 240 && reads.details.length === readsBeforeDenial; attempt++) await sleep(25);
  assert.equal(reads.details.length, readsBeforeDenial + 1, 'returning to the tab did not re-read the session it shows');
  assert.equal(await run(`document.querySelectorAll('[aria-label="Work session transcript"] li').length`), 0,
    'the earlier transcript stayed on screen while the re-read that could refuse it was pending');
  assert.equal(await run(`${paneText}.includes('Sign in as an owner and try again.')`), false,
    'the return showed a refusal the pending read had not answered with yet');
  assert.equal(await run(`${paneText}.includes('Loading transcript…')`), true,
    'the re-reading pane did not say it was reading');
  await wait(`${paneText}.includes('Sign in as an owner and try again.')`, 'the return did not report the refusal');
  assert.equal(reads.details.length, readsBeforeDenial + 1, 'the return read the session more than once');
  assert.equal(await run(heading), 'Work session', 'a refused re-read kept the title of the transcript it cleared');
  denyBranch = false;
  denyDelay = 0;

  // 8b. Hiding the browser document while on `/?session=...` drops the transcript from the DOM immediately, and returning
  //     after access was revoked triggers a fresh read without painting the old transcript on any commit frame.
  await command('Page.navigate', { url: `${base}/?session=sess-branch` });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the workspace did not load for visibility check');
  await wait(`${transcript} && ${transcript}.innerText.includes('Completed lease review')`,
    'the transcript did not load before hiding the document');
  await command('Page.setWebLifecycleState', { state: 'frozen' });
  await sleep(250);
  await command('Page.setWebLifecycleState', { state: 'active' });
  await wait(`document.visibilityState === 'hidden'`, 'the document did not report itself hidden');
  await wait(`document.querySelectorAll('[aria-label="Work session transcript"] li').length === 0`,
    'a hidden document kept work-session transcript rows in the DOM');
  assert.equal(await run(`${paneText}.includes('Completed lease review')`), false,
    'a hidden document kept work-session transcript text in the DOM');
  await run(`(() => {
    window.__sawStaleTranscript = false;
    const panel = document.querySelector('#conversations-panel');
    window.__transcriptObserver = new MutationObserver(() => {
      if (panel.innerText.includes('Completed lease review') || document.querySelectorAll('[aria-label="Work session transcript"] li').length > 0) {
        window.__sawStaleTranscript = true;
      }
    });
    window.__transcriptObserver.observe(panel, { childList: true, subtree: true, characterData: true });
    return true;
  })()`);
  const readsBeforeHideReturn = reads.details.length;
  denyBranch = true;
  denyDelay = 1200;
  await command('Emulation.setFocusEmulationEnabled', { enabled: true });
  await wait(`document.visibilityState === 'visible'`, 'the document did not come back on screen');
  for (let attempt = 0; attempt < 240 && reads.details.length === readsBeforeHideReturn; attempt++) await sleep(25);
  assert.equal(reads.details.length, readsBeforeHideReturn + 1,
    'returning to a hidden document did not re-read the session it shows');
  assert.equal(await run(`document.querySelectorAll('[aria-label="Work session transcript"] li').length`), 0,
    'returning to the document painted stale transcript rows while the re-read was pending');
  assert.equal(await run(`${paneText}.includes('Loading transcript…')`), true,
    'the returning pane did not say it was reading');
  await wait(`${paneText}.includes('Sign in as an owner and try again.')`,
    'the returning pane did not report the refusal');
  assert.equal(await run(`window.__sawStaleTranscript`), false,
    'returning to the document painted the old transcript on an intermediate commit frame');
  await run(`(() => { window.__transcriptObserver?.disconnect(); delete window.__transcriptObserver; return true; })()`);
  denyBranch = false;
  denyDelay = 0;

  // 9. Back from a session opened over an Inbox link returns to the Inbox, the tab the address names, not to Conversations
  //    with no detail on screen: the card the owner arrived on is still the address's link.
  await command('Page.navigate', { url: `${base}/?inbox=chat:lease` });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the workspace did not load for an Inbox card');
  assert.equal(await run(tab('inbox')), 'true', 'an Inbox card link did not open the Inbox tab');
  // The session list feeds the Chat links, which are the only press that opens a delegated session from this fixture.
  await run(`document.querySelector('#conversations-tab').click()`);
  await run(`document.querySelector('#chat-tab').click()`);
  await wait(`Boolean(${related})`, 'Chat did not name the work session over an Inbox card');
  await run(`${related}.click()`);
  await wait(`${heading} === 'Lease review'`, 'the press did not open the session over the Inbox link');
  assert.equal(await run('location.search'), '?inbox=chat:lease&session=sess-branch',
    'the press did not keep the card link beside the session');
  assert.equal(await run(tab('conversations')), 'true');
  await run('history.back()');
  await wait(`!document.querySelector('[data-work-session-id]')`, 'Back did not close the session the address stopped naming');
  assert.equal(await run('location.search'), '?inbox=chat:lease', 'Back left an address the entry did not have');
  await wait(`${tab('inbox')} === 'true'`,
    'Back from the session left Conversations selected instead of the Inbox the address names');
  assert.equal(await run(`${paneText}.includes('Lease review')`), false, 'the closed session stayed in the Conversations pane');

  // 10. A close answers the detail the address exposes. `?task=<id>&session=<id>` is the Task's surface, and closing that
  //     Task leaves `?session=<id>`: the session must open, not be recorded as an address the shell already answered - a
  //     Tasks tab with no detail is neither surface the address names.
  await command('Page.navigate', { url: `${base}/?task=${task.id}&session=sess-branch` });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the workspace did not load for a Task beside a session');
  await wait(`document.querySelector('#tasks-panel [data-task-heading]')?.innerText === 'Lease checklist'`,
    'the Task beside the session did not open its own detail');
  assert.equal(await run(tab('tasks')), 'true');
  assert.equal(await run(`Boolean(document.querySelector('[data-work-session-id]'))`), false,
    'the session the Task outranked opened beside it');
  const readsBeforeClose = reads.details.length;
  await run(`[...document.querySelectorAll('#tasks-panel button')].find(button => button.textContent.trim() === 'Back to tasks').click()`);
  await wait(`location.search === '?session=sess-branch'`, 'closing the Task did not leave the session link it exposed');
  await wait(`${heading} === 'Lease review'`, 'the session the closed Task exposed was never opened');
  assert.equal(await run(tab('conversations')), 'true', 'the session the address names did not take the tab');
  await wait(`${transcript} && ${transcript}.innerText.includes('Completed lease review')`,
    'the exposed session drew no transcript');
  assert.equal(reads.details.length, readsBeforeClose + 1, 'the exposed session was marked answered instead of read');

  // 11. A value this build cannot read is not a link: the address bar is left exactly as it arrived and the owner stays on
  //     the tab they were on. The same for the empty value an older build could write.
  for (const bad of ['%20', '', 'sess-branch%0A', 'task%3Abranch']) {
    await command('Page.navigate', { url: `${base}/?session=${bad}` });
    await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the workspace did not load for a malformed link');
    assert.equal(await run(tab('chat')), 'true', `a malformed session value (${bad}) moved the owner off Chat`);
    assert.equal(await run(`Boolean(document.querySelector('[data-work-session-id]'))`), false,
      `a malformed session value (${bad}) opened a work session`);
    assert.equal(await run('location.search'), `?session=${bad}`, `a malformed session value (${bad}) was rewritten`);
  }

  // 12. The phone: the link is the whole surface, it reloads into the same detail, Back is the list, and nothing overflows.
  await command('Emulation.setDeviceMetricsOverride', { width: 420, height: 860, deviceScaleFactor: 1, mobile: false });
  await command('Page.navigate', { url: `${base}/?session=sess-branch` });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the workspace did not load on a phone');
  await wait(`${heading} === 'Lease review'`, 'the linked work session did not open on a phone');
  assert.equal(await run(tab('conversations')), 'true');
  assert.equal(await run(`document.documentElement.scrollWidth <= innerWidth`), true, 'the linked phone detail overflowed');
  await command('Page.reload');
  await wait(`${heading} === 'Lease review'`, 'the phone reload did not reopen the linked work session');
  await run(`${back}.click()`);
  await wait(`!document.querySelector('[data-work-session-id]')`, 'the phone Back did not close the work session');
  assert.equal(await run('location.search'), '', 'the phone Back kept the address naming the session');
  assert.equal(await run(`document.documentElement.scrollWidth <= innerWidth`), true, 'the phone list overflowed');
  assert.deepEqual(security, []);
});

// The worker fixture the two Tasks History checks share: a running Task with live tool rows, one History row per terminal
// state (one title that looks like markup, one long enough to truncate), a paged History, and a transcript that records
// every explicit `details=1` read so "a collapsed row reads nothing" is a real assertion.
//
// One History row carries what a create that asked for a catalog revision records: the sealed snapshot's resolved digest as
// the row's revision, the requested catalog revision beside it, and the profile the snapshot pinned. The list route never
// forwards the requested one, so it is the detail read that has to show it.
const MOVING_RESOLVED = '9'.repeat(64);
const MOVING_REQUESTED = '8'.repeat(64);
function tasksFixture({ delegated = false } = {}) {
  const state = {
    history: [
      { id: '1'.repeat(32), title: 'Old report', status: 'done', scheduled: false, blueprint: { id: 'review' },
        createdAt: '2026-01-01T08:00:00.000Z', updatedAt: '2026-01-02T09:00:00.000Z', outcome: 'Sent the summary.' },
      { id: '2'.repeat(32), title: 'Lease <b>draft</b>', status: 'failed', scheduled: false,
        createdAt: '2026-01-02T08:00:00.000Z', failure: 'The model request failed.' },
      { id: '3'.repeat(32), title: 'Moving date', status: 'cancelled', scheduled: false, abortPending: true,
        blueprint: { id: 'moving', revision: MOVING_RESOLVED, catalogRevision: MOVING_REQUESTED },
        profile: { id: 'fast', model: 'fixture-fast', thinkingLevel: 'low' }, createdAt: '2026-01-03T08:00:00.000Z' },
      { id: '4'.repeat(32), status: 'done', scheduled: false, blueprint: { id: 'review' },
        title: 'Quarterly revenue reconciliation for the household accounts, the two rentals and the shared utilities',
        createdAt: '2026-01-04T08:00:00.000Z', updatedAt: '2026-01-05T08:00:00.000Z' },
    ],
    active: [{ id: '5'.repeat(32), title: 'Summarize the lease', status: 'running', scheduled: false,
      blueprint: { id: 'review' }, createdAt: '2026-01-06T08:00:00.000Z', progress: 'Read three of five pages' }],
    live: { turns: 2, tools: [
      { name: 'bash', status: 'running', output: 'listing files', startedAt: Date.now() - 3000 },
      { name: 'read', status: 'pending' },
      { name: 'grep', status: 'sleeping' },
    ] },
    events: [{ taskId: '3'.repeat(32), kind: 'outcome', text: 'Task “Moving date” was cancelled.', createdAt: '2026-01-03T09:00:00.000Z' }],
    transcript: [
      { name: 'bash', status: 'ok', output: 'Tuesday', durationMs: 12 },
      { name: 'read', status: 'error', output: 'No such file' },
    ],
  };
  const reads = { lists: [], listPaths: [], details: [], live: [], cancels: [] };
  // A cancel the worker refuses after a delay, without the ledger recording anything: the shape the detail has to survive
  // while the POST is on its way and after it comes back refused. One refusal, then the route is normal again.
  //
  // `live` is the other refusal: the Task stops being the ledger's answer for this owner. After `after` normal `?live=1`
  // answers, every one after that is `status` (404 for a Task that is gone, 403 for one this session may no longer read).
  // The read is still recorded, so a test can count the 1 s running read that must stop when the answer says so.
  const fail = { cancel: undefined, live: undefined };
  const liveReads = new Map();
  const pageSize = 2;
  function handler(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;
    let payload;
    if (req.headers['x-manolo-owner'] === 'owner') {
      if (path === '/v1/conversations') payload = { turns: [] };
      else if (path === '/v1/sessions') payload = { sessions: [] };
      else if (path === '/v1/tasks/events') payload = { events: state.events };
      else if (delegated && path === '/v2/owner-workspace/counts') {
        payload = { tasks: { running: 1, paused: 0 }, inbox: { questions: 0, reports: 0 } };
      } else if (path === '/v1/tasks' || (delegated && path === '/v2/owner-workspace/tasks')) {
        const query = Object.fromEntries(url.searchParams);
        reads.lists.push(query);
        reads.listPaths.push(path);
        const status = query.status ?? 'history';
        // The ledger's own search: a case-insensitive match over the row's text, applied to the same keyset page below.
        const needle = (query.text ?? '').toLowerCase();
        const matching = state.history.filter(row => (status === 'history' || row.status === status) &&
          (!needle || [row.title, row.outcome, row.failure].filter(Boolean).join(' ').toLowerCase().includes(needle)));
        const offset = Number(query.cursor ?? 0);
        const page = matching.slice(offset, offset + pageSize);
        const next = offset + page.length;
        payload = {
          active: state.active,
          history: page,
          ...(next < matching.length && { historyCursor: String(next) }),
          blueprints: [...new Set(state.history.flatMap(row => row.blueprint?.id ?? []))].sort(),
        };
      } else if (req.method === 'POST' && /^\/v1\/tasks\/[0-9a-f]{32}\/cancel$/.test(path)) {
        // The ledger's cancel: the tombstone the relay forwards, and the row it leaves terminal but not yet stopped.
        const id = path.split('/')[3];
        reads.cancels.push(id);
        const refusal = fail.cancel;
        if (refusal) {
          fail.cancel = undefined;
          // Nothing is recorded: the answer is the refusal and the Task is exactly as it was.
          setTimeout(() => {
            res.writeHead(refusal.status ?? 409, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'conflict', message: 'This task already moved on.' }));
          }, refusal.delayMs ?? 0);
          return;
        }
        const task = state.active.find(row => row.id === id) ?? state.history.find(row => row.id === id);
        if (task) Object.assign(task, { status: 'cancelled', abortPending: true });
        payload = { taskId: id, abortPending: true };
      } else if (/^\/v1\/tasks\/[0-9a-f]{32}$/.test(path)) {
        const id = path.slice('/v1/tasks/'.length);
        const task = [...state.active, ...state.history].find(row => row.id === id);
        const live = url.searchParams.get('live') === '1';
        if (live) reads.live.push(id);
        const answers = live ? (liveReads.get(id) ?? 0) + 1 : (liveReads.get(id) ?? 0);
        if (live) liveReads.set(id, answers);
        if (live && fail.live?.id === id && answers > (fail.live.after ?? 0)) {
          res.writeHead(fail.live.status, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: fail.live.status === 404 ? 'not_found' : 'forbidden' }));
          return;
        }
        if (task && url.searchParams.get('details') === '1') {
          reads.details.push(id);
          payload = { entries: [{ entryId: 1, role: 'assistant', text: 'Checked the dates.', tools: state.transcript }], ...(state.execution ?? {}) };
        } else if (task) {
          payload = {
            task: {
              ...task, input: 'Do the work.', items: [],
              progress: state.progress?.[id] ?? [],
              ...(state.items?.[id] ? { items: state.items[id], activeItem: state.items[id].find(item => item.status === 'open') } : {}),
            },
            transcript: [{ role: 'user', text: 'Do the work.' }],
            ...(task.status === 'running' && url.searchParams.get('live') === '1' && { live: state.live }),
          };
        }
      }
    }
    res.writeHead(payload ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload ?? { error: 'not_found' }));
  }
  return { state, reads, fail, handler };
}

const scopeButton = (name) =>
  `[...document.querySelectorAll('#tasks-panel [aria-label="Task scope"] button')].find(button => button.textContent.trim() === ${JSON.stringify(name)})`;
const listRows = (scope) =>
  `document.querySelectorAll('#tasks-panel [aria-label=${JSON.stringify(scope)}] [data-task-id]')`;
const activeRows = listRows('Active tasks');
const historyRows = listRows('Task history');
const rowState = (row) => `(${row}.querySelector('[data-task-state]')?.textContent.trim() ?? '')`;
const quickSummary = (row) => `${row}.querySelector('details[data-quick-view] > summary')`;
const rowTitle = (row) => `${row}.querySelector('button')`;
const cueIn = (row) => `${row}.querySelector('[role="img"]')`;
const rgb = `(node => { const [r, g, b] = getComputedStyle(node).color.match(/\\d+/g).map(Number); return { r, g, b }; })`;

test('Next Tasks keeps compact Quick-view rows, real filters and paging, and a detail beside or instead of the list', {
  timeout: 90_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const fixture = tasksFixture({ delegated: true });
  const { base } = await startRelay(t, { dir: builtDir, workerRoute: fixture.handler, relayEnv: { MANOLO_WORK_SESSION_AGENT: 'primary' } });
  const { command, run, security } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await command('Page.navigate', { url: `${base}/` });
  const wait = async (js, label) => {
    for (let attempt = 0; attempt < 240; attempt++) {
      if (await run(js)) return;
      await sleep(50);
    }
    assert.fail(label);
  };
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'workspace did not load');
  await run(`document.querySelector('#tasks-tab').click()`);
  await wait(`${activeRows}.length === 1`, 'the first Active page did not load');
  await wait(`document.querySelector('#tasks-tab [data-badge="running"]')?.textContent.trim() === '1'`,
    'the sidebar did not render the counts only available on the delegated API');
  assert.deepEqual([...new Set(fixture.reads.listPaths)], ['/v2/owner-workspace/tasks']);

  // 1. The Active row is compact: title, ledger state badge, Blueprint and one activity line, with Quick view closed and no
  //    detail read for it. History is a scope, not a second read: the same document already carries it.
  assert.equal(await run(`[...${activeRows}].map(row => row.querySelector('details[data-quick-view]').open).join()`), 'false');
  assert.match(await run(rowState(`${activeRows}[0]`)), /Running/);
  assert.match(await run(`${activeRows}[0].innerText`), /review[\s\S]*Latest progress: Read three of five pages/);
  assert.deepEqual(fixture.reads.details, []);
  assert.deepEqual(fixture.reads.live, []);

  // 2. Quick view is the native, read-free disclosure: Enter expands facts the row already carries, Space folds it again.
  const key = async (type, name, code, virtualKeyCode) => command('Input.dispatchKeyEvent', {
    type, key: name, code, windowsVirtualKeyCode: virtualKeyCode, nativeVirtualKeyCode: virtualKeyCode,
    ...(type === 'keyDown' && { text: name.length === 1 ? name : '\r' }),
  });
  const activeQuick = `${activeRows}[0].querySelector('details[data-quick-view]')`;
  await run(`${quickSummary(`${activeRows}[0]`)}.focus()`);
  await key('keyDown', 'Enter', 'Enter', 13);
  await key('keyUp', 'Enter', 'Enter', 13);
  await wait(`${activeQuick}.open`, 'Enter on Quick view did not open it');
  const quickText = await run(`${activeQuick}.innerText`);
  for (const line of ['Latest progress:', 'Read three of five pages', 'Blueprint: review', 'Open task']) {
    assert.ok(quickText.includes(line), `the open Quick view is missing ${line}: ${quickText}`);
  }
  // Reading the facts made no request: no detail, no live read, no extra list read.
  assert.deepEqual(fixture.reads.details, []);
  assert.deepEqual(fixture.reads.live, []);
  await key('keyDown', ' ', 'Space', 32);
  await key('keyUp', ' ', 'Space', 32);
  await wait(`!${activeQuick}.open`, 'Space on Quick view did not close it');

  // 3. History is its own scope, with the ledger's own filter and paging.
  await run(`${scopeButton('History')}.click()`);
  await wait(`${historyRows}.length === 2`, 'the first History page did not load');
  assert.deepEqual(await run(`[...${historyRows}].map(row => ${rowState('row')})`), ['Done', 'Failed']);
  assert.match(await run(`${historyRows}[0].innerText`), /Old report[\s\S]*review[\s\S]*Outcome: Sent the summary/);
  // A worker-authored title is a text node: the row renders the characters, never the markup.
  assert.equal(await run(`${historyRows}[1].querySelectorAll('button')[0].textContent`), 'Lease <b>draft</b>');
  assert.equal(await run(`Boolean(${historyRows}[1].querySelector('b'))`), false);
  assert.deepEqual(fixture.reads.details, []);

  const filterSelect = (name) =>
    `[...document.querySelectorAll('#tasks-panel [aria-label="Task filters"] select')].find(select => select.closest('label').textContent.includes(${JSON.stringify(name)}))`;
  await run(`(() => { const select = ${filterSelect('Status')}; select.value = 'failed'; select.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await wait(`${historyRows}.length === 1`, 'the failed filter did not narrow History');
  assert.equal(fixture.reads.lists.at(-1).status, 'failed');
  assert.equal(await run(rowState(`${historyRows}[0]`)), 'Failed');
  await run(`(() => { const select = ${filterSelect('Status')}; select.value = 'history'; select.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await wait(`${historyRows}.length === 2`, 'clearing the filter did not restore the first page');
  await run(`(() => { const select = ${filterSelect('Blueprint')}; select.value = 'review'; select.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  let blueprintApplied = false;
  for (let attempt = 0; attempt < 120 && !blueprintApplied; attempt++) {
    blueprintApplied = fixture.reads.lists.at(-1)?.blueprint === 'review';
    if (!blueprintApplied) await sleep(50);
  }
  assert.equal(blueprintApplied, true, 'the Blueprint filter did not reach the ledger');
  await run(`(() => { const select = ${filterSelect('Blueprint')}; select.value = ''; select.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await wait(`${historyRows}.length === 2`, 'clearing the Blueprint filter did not restore the first page');
  const loadMore = `[...document.querySelectorAll('#tasks-panel button')].find(button => button.textContent.trim() === 'Load more history')`;
  // The History search is the ledger's own filter, over its own keyset page: the query carries the text, the rows come from
  // the ledger's match, and a query that changed asks for its **first** page rather than the cursor of the query before it.
  await run(`(() => {
    const input = document.querySelector('#tasks-panel input[type="search"]');
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setValue.call(input, 'lease');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await wait(`${historyRows}.length === 1`, 'the History search did not narrow to the ledger’s own match');
  assert.equal(fixture.reads.lists.at(-1).text, 'lease', 'the History search has to reach the ledger');
  assert.equal(fixture.reads.lists.at(-1).cursor, undefined, 'a changed query asks its first page without the old cursor');
  assert.equal(await run(`${loadMore} === undefined`), true, 'a query with one page offers no Load more control');
  await run(`(() => {
    const input = document.querySelector('#tasks-panel input[type="search"]');
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setValue.call(input, '');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await wait(`${historyRows}.length === 2`, 'clearing the History search did not restore the first page');
  await run(`${loadMore}.click()`);
  await wait(`${historyRows}.length === 4`, 'Load more history did not append the next page');
  await wait(`document.querySelectorAll('#tasks-panel [aria-label="Task history"] [data-task-id]').length === 4`, 'the appended rows settled');
  assert.equal(fixture.reads.lists.at(-1).cursor, '2');
  assert.equal(await run(`${loadMore} === undefined`), true, 'the last page keeps no Load more control');

  // 4. A narrow viewport keeps the panel inside the viewport: a long title wraps, the activity line truncates, and no
  //    horizontal scrollbar appears.
  await command('Emulation.setDeviceMetricsOverride', { width: 360, height: 720, deviceScaleFactor: 1, mobile: true });
  const longTitle = `${historyRows}[3].querySelectorAll('button')[0]`;
  assert.ok(await run(`document.documentElement.scrollWidth <= innerWidth`), 'a long title made the phone layout overflow');
  assert.notEqual(await run(`getComputedStyle(${longTitle}).whiteSpace`), 'nowrap', 'a long title must wrap, not widen the row');
  assert.equal(await run(`getComputedStyle(${rowTitle(`${historyRows}[3]`)}).textOverflow`), 'clip');
  const activityLine = `${historyRows}[3].querySelector('[title]')`;
  assert.equal(await run(`getComputedStyle(${activityLine}).textOverflow`), 'ellipsis');
  await command('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });

  // 5. A background read refreshes a changed row and leaves an open, focused Quick view exactly where it was.
  await run(`${quickSummary(`${historyRows}[2]`)}.click()`);
  await run(`${quickSummary(`${historyRows}[2]`)}.focus()`);
  await run(`window.focusedRow = ${historyRows}[2]; true`);
  assert.equal(await run(`window.focusedRow.querySelector('details[data-quick-view]').open`), true);
  const readsBeforePoll = fixture.reads.lists.length;
  fixture.state.history[0].title = 'Old report, renamed';
  await wait(`document.querySelector('#tasks-panel [aria-label="Task history"]').innerText.includes('Old report, renamed')`,
    'the background read did not pick up the changed row');
  assert.ok(fixture.reads.lists.length > readsBeforePoll, 'the refresh has to be a real list read');
  assert.equal(await run(`${historyRows}[2] === window.focusedRow`), true, 'the read rebuilt the focused row');
  assert.equal(await run(`window.focusedRow.querySelector('details[data-quick-view]').open`), true, 'the read closed the Quick view the owner opened');
  // A Quick view reads the row's one recorded revision: the requested catalog revision is a detail fact the list never
  // carries, so the row says nothing about one rather than guessing.
  const quickFacts = await run(`window.focusedRow.querySelector('details[data-quick-view] [data-task-facts]').innerText`);
  assert.match(quickFacts, /Blueprint: moving/);
  assert.equal(/Blueprint revision|catalog revision/.test(quickFacts), false,
    `a list row Quick view claimed a revision it cannot have: ${quickFacts}`);
  assert.equal(await run(`document.activeElement === ${quickSummary('window.focusedRow')}`), true,
    'the read moved focus away from the row');
  assert.deepEqual(fixture.reads.details, []);

  // 6. A row leads into its Task; Back returns to the same list and puts focus back on the row that was open.
  await run(`[...${historyRows}[2].querySelectorAll('button')].find(button => button.textContent.trim() === 'Open task').click()`);
  await wait(`document.querySelector('#tasks-panel [data-task-heading]')?.textContent === 'Moving date'`,
    'Open task did not open the Task');
  assert.match(await run(`document.querySelector('#tasks-panel [data-detail-state]').textContent`), /Cancelled/);
  assert.ok(await run(`document.querySelector('#tasks-panel [aria-label="Recorded activity"]').innerText.includes('Task created')`),
    'the detail did not show recorded activity');
  // The detail is the owner's read of both hashes: the resolved revision the row recorded and the catalog revision the
  // create asked for, beside the pinned profile. The Quick view of a History row above printed neither.
  const detailFacts = await run(`[...document.querySelectorAll('#tasks-panel [data-task-facts]')]
    .filter(node => !node.closest('details[data-quick-view]')).map(node => node.innerText).join(' | ')`);
  for (const line of ['Blueprint: moving', `Blueprint revision: ${MOVING_RESOLVED}`,
    `Requested catalog revision: ${MOVING_REQUESTED}`, 'Profile: fast · fixture-fast · low']) {
    assert.ok(detailFacts.includes(line), `the Task detail is missing ${line}: ${detailFacts}`);
  }
  assert.equal(await run(`Boolean(document.querySelector('#tasks-panel details[data-execution]'))`), true,
    'the detail has no single Execution disclosure');
  assert.equal(await run(`document.querySelectorAll('#tasks-panel details[data-execution]').length`), 1,
    'the detail must show exactly one Execution disclosure');
  const cancelButton = `[...document.querySelectorAll('#tasks-panel button')].find(button => button.textContent.trim() === 'Cancel task')`;
  assert.equal(await run(`${cancelButton} === undefined`), true, 'a terminal Task offers no Cancel control');
  await run(`[...document.querySelectorAll('#tasks-panel button')].find(button => button.textContent.trim() === 'Back to tasks').click()`);
  await wait(`Boolean(document.querySelector('#tasks-panel [aria-label="Task history"]'))`, 'Back did not return to the list');
  await wait(`document.activeElement === ${quickSummary(`${historyRows}[2]`)} || document.activeElement === ${rowTitle(`${historyRows}[2]`)}`,
    'Back did not restore focus to the row that was open');

  // 7. The existing deep link still works: a recorded notice opens its Task even when its row is off the page.
  await run(`document.querySelector('#chat-tab').click()`);
  const noticeButton = `[...document.querySelectorAll('#chat-panel button')].find(button => button.textContent.trim() === 'View task')`;
  await wait(`Boolean(${noticeButton})`, 'the worker Task notice never reached Chat');
  await run(`${noticeButton}.click()`);
  assert.equal(await run(`document.querySelector('#tasks-tab').getAttribute('aria-selected')`), 'true');
  await wait(`document.querySelector('#tasks-panel [data-task-heading]')?.textContent === 'Moving date'`, 'the notice did not open its Task');
  // The press leaves a direct link behind: the address names the Task on screen. Back returns to the surface the press left,
  // which for a Chat notice is Chat - not a Tasks list the owner never asked for.
  assert.match(await run(`location.search`), new RegExp(`task=${'3'.repeat(32)}`));
  await run(`history.back()`);
  await wait(`document.querySelector('#chat-tab').getAttribute('aria-selected') === 'true'`, 'Back from the Task did not return to Chat');
  assert.equal(await run(`location.search.includes('task=')`), false, 'Back kept the address naming the Task it left');
  assert.deepEqual(security, []);
});

test('a ?task= link opens the same authorized detail from a cold load, a reload and a traversal', {
  timeout: 120_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  // The direct link is the address of one Task detail - the ID the ledger already authorizes on `/api/tasks/{id}` - so the
  // shell only has to say which detail to open. It must not add a read of its own: the detail is the panel's one authorized
  // read, and no link, reload or traversal may reach the Execution transcript (`details=1`) behind it.
  const fixture = tasksFixture({ delegated: true });
  const { base } = await startRelay(t, { dir: builtDir, workerRoute: fixture.handler, relayEnv: { MANOLO_WORK_SESSION_AGENT: 'primary' } });
  const { command, run, security } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  const wait = async (js, label) => {
    for (let attempt = 0; attempt < 240; attempt++) {
      if (await run(js)) return;
      await sleep(50);
    }
    assert.fail(label);
  };
  const tab = key => `document.querySelector('#${key}-tab').getAttribute('aria-selected')`;
  const heading = `document.querySelector('#tasks-panel [data-task-heading]')?.textContent`;
  const detailState = `document.querySelector('#tasks-panel [data-detail-state]')?.textContent`;
  const done = '1'.repeat(32); // "Old report": terminal, so the detail has no 1 s live poll to blur a count.
  const running = '5'.repeat(32); // "Summarize the lease".
  const missing = 'f'.repeat(32);

  // 1. A cold load on the link opens the Tasks tab on the Task the ledger holds, through the row's own authorized read. No
  //    other detail is read, the transcript is not read at all, and arriving takes no focus.
  await command('Page.navigate', { url: `${base}/?theme=dark&task=${done}` });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the workspace did not load');
  await wait(`${heading} === 'Old report'`, 'the linked Task did not open');
  assert.equal(await run(tab('tasks')), 'true');
  assert.deepEqual([...new Set(fixture.reads.live)], [done], 'the link read a detail other than the one it named');
  assert.deepEqual(fixture.reads.details, [], 'a closed detail read the Execution transcript');
  assert.match(await run(detailState), /Done/);
  // Arriving is the pane's own focus rule, the same one a row press follows: the keyboard continues at the detail heading.
  assert.equal(await run(`document.activeElement === document.querySelector('#tasks-panel [data-task-heading]')`), true,
    'the opened detail did not take the keyboard to its heading');

  // 2. The address is the link: a reload lands on the same detail, read again - not shown from a cached selection.
  await command('Page.reload');
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the reloaded workspace did not load');
  await wait(`${heading} === 'Old report'`, 'the reload did not reopen the linked Task');
  assert.equal(await run(tab('tasks')), 'true');
  assert.deepEqual([...new Set(fixture.reads.live)], [done], 'a reload read a detail the address did not name');
  assert.deepEqual(fixture.reads.details, [], 'a reload read the Execution transcript');

  // 3. A same-document navigation is the shell's to answer, because the tab and the selection are shell state: the entry names
  //    another Task, and Back / Forward move between the two details without a page load.
  await run(`(() => { history.pushState({}, "", "/?task=${running}"); dispatchEvent(new PopStateEvent("popstate")); return true; })()`);
  await wait(`${heading} === 'Summarize the lease'`, 'a same-document navigation did not open the Task it named');
  await run(`history.back()`);
  await wait(`${heading} === 'Old report'`, 'Back did not return to the Task the previous entry named');
  await run(`history.forward()`);
  await wait(`${heading} === 'Summarize the lease'`, 'Forward did not return to the other Task');
  await run(`history.back()`);
  await wait(`${heading} === 'Old report'`, 'Back did not settle on the Task again');
  assert.deepEqual(fixture.reads.details, [], 'a traversal read the Execution transcript');

  // 4. A link this ledger does not hold - a revoked or mistyped Task - is unavailable, not invented: the list it did not name
  //    is still there, no row is selected, and nothing from the previous detail survives the mount.
  await command('Page.navigate', { url: `${base}/?task=${missing}` });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the workspace did not load for an unknown Task');
  await wait(`document.querySelector('#tasks-panel')?.innerText.includes('This task is no longer available.')`,
    'an unknown Task id did not say it was unavailable');
  assert.equal(await run(`Boolean(document.querySelector('#tasks-panel [data-detail-state]'))`), false, 'an unknown Task rendered a detail');
  assert.equal(await run(`document.querySelectorAll('#tasks-panel [aria-current="true"]').length`), 0, 'an unknown Task selected a row');
  assert.ok(await run(`document.querySelectorAll('#tasks-panel [data-task-id]').length > 0`), 'an unknown Task link emptied the list');

  // 5. A Tasks row is a direct link too: opening it names the Task in the address, keeps the parameters beside it, and Back
  //    returns to the list the row was on rather than to a detail the address no longer names.
  await command('Page.navigate', { url: `${base}/?theme=dark` });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the workspace did not load for the list');
  await run(`document.querySelector('#tasks-tab').click()`);
  await wait(`${activeRows}.length === 1`, 'the Active list did not load');
  await run(`[...${activeRows}[0].querySelectorAll('button')].find(button => button.textContent.trim() === 'Open task').click()`);
  await wait(`${heading} === 'Summarize the lease'`, 'the row did not open its Task');
  assert.match(await run(`location.search`), new RegExp(`theme=dark&task=${running}$`), 'the row did not leave a direct link');
  await run(`history.back()`);
  await wait(`Boolean(document.querySelector('#tasks-panel [aria-label="Active tasks"]'))`, 'Back from the row did not return to the list');
  assert.equal(await run(`location.search`), '?theme=dark', 'Back left the address naming a Task the pane does not show');
  assert.equal(await run(`Boolean(${heading})`), false, 'Back kept the detail on screen');

  // 6. The phone: the link is the whole Tasks surface, it reloads into the same detail, and nothing overflows.
  await command('Emulation.setDeviceMetricsOverride', { width: 420, height: 860, deviceScaleFactor: 1, mobile: false });
  await command('Page.navigate', { url: `${base}/?task=${done}` });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the workspace did not load on a phone');
  await wait(`${heading} === 'Old report'`, 'the linked Task did not open on a phone');
  assert.equal(await run(tab('tasks')), 'true');
  assert.equal(await run(`document.documentElement.scrollWidth <= innerWidth`), true, 'the linked phone detail overflowed');
  await command('Page.reload');
  await wait(`${heading} === 'Old report'`, 'the phone reload did not reopen the linked Task');
  assert.deepEqual(security, []);
});

test('Back out of a linked Task keeps the History filter, its rows and the row the owner left', {
  timeout: 90_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  // A link and the Back out of it are the pane's own two moves: the detail is opened on the list the owner had (History,
  // filtered by the ledger's own query), and Back is the pane's own Back, so the filter, the page it loaded and the row it was
  // opened from are all still there. A pane rebuilt for the traversal would drop all three and ask the ledger for a list it
  // never stopped showing.
  const fixture = tasksFixture({ delegated: true });
  const { base } = await startRelay(t, { dir: builtDir, workerRoute: fixture.handler, relayEnv: { MANOLO_WORK_SESSION_AGENT: 'primary' } });
  const { command, run, security } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  const wait = async (js, label) => {
    for (let attempt = 0; attempt < 240; attempt++) {
      if (await run(js)) return;
      await sleep(50);
    }
    assert.fail(label);
  };
  const tab = key => `document.querySelector('#${key}-tab').getAttribute('aria-selected')`;
  const heading = `document.querySelector('#tasks-panel [data-task-heading]')?.textContent`;
  const failed = '2'.repeat(32); // "Lease <b>draft</b>": the one Failed row of the fixture.

  await command('Page.navigate', { url: `${base}/?theme=dark` });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the workspace did not load');
  await run(`document.querySelector('#tasks-tab').click()`);
  await wait(`${activeRows}.length === 1`, 'the Active page did not load');
  await run(`${scopeButton('History')}.click()`);
  await wait(`${historyRows}.length === 2`, 'the History page did not load');
  const status = `[...document.querySelectorAll('#tasks-panel [aria-label="Task filters"] select')].find(select => select.closest('label').textContent.includes('Status'))`;
  await run(`(() => { const select = ${status}; select.value = 'failed'; select.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await wait(`${historyRows}.length === 1`, 'the failed filter did not narrow History');
  assert.equal(fixture.reads.lists.at(-1).status, 'failed', 'the filter has to reach the ledger; the rest is the ledger’s answer');

  await run(`[...${historyRows}[0].querySelectorAll('button')].find(button => button.textContent.trim() === 'Open task').click()`);
  await wait(`${heading} === 'Lease <b>draft</b>'`, 'the row did not open its Task');
  assert.match(await run(`location.search`), new RegExp(`task=${failed}`), 'the row press did not leave a direct link');
  assert.equal(await run(tab('tasks')), 'true');

  // Back is the address no longer naming the Task: the detail closes and the pane is left exactly as it was.
  const before = fixture.reads.lists.length;
  await run(`history.back()`);
  await wait(`!${heading}`, 'Back did not close the detail');
  assert.ok(await run(`Boolean(document.querySelector('#tasks-panel [aria-label="Task history"]'))`),
    'Back restored the Active scope instead of the History list the detail was opened from');
  assert.equal(await run(`location.search`), '?theme=dark');
  assert.equal(await run(`${scopeButton('History')}.getAttribute('aria-current')`), 'page', 'Back reset the scope to Active');
  assert.equal(await run(`${status}.value`), 'failed', 'Back dropped the History filter the owner applied');
  assert.equal(await run(`${historyRows}.length`), 1, 'Back restored the default rows instead of the filtered page');
  // Nothing was asked of the ledger for a list the pane never stopped showing: a read after the press can only answer the
  // filter on screen, and the default query is the one a rebuilt pane would have sent.
  assert.deepEqual(fixture.reads.lists.slice(before).filter(query => query.status !== 'failed'), [],
    'Back asked the ledger for a list the pane was still showing');
  await wait(`document.activeElement === ${rowTitle(`${historyRows}[0]`)} || document.activeElement === ${quickSummary(`${historyRows}[0]`)}`,
    'Back did not put the keyboard back on the row that was open');
  assert.equal(await run(tab('tasks')), 'true');
  assert.deepEqual(security, []);
});

test('the Activity tab lists one private task activity feed by last update, filters loaded rows and opens the same detail', {
  timeout: 120_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  // Activity is the Tasks surface's other view, not a second reader: the rail's tab moves the one panel between its scopes
  // and a feed of the same loaded rows, merged by the ledger's last update. So the feed reads nothing when it is opened, a
  // filter narrows only what is on screen, and every row is the same authorized detail link with the same Back.
  //
  // A Task is not an execution: the queued row below has never been admitted, so no execution exists to name, and no row in
  // this feed may be worded as one.
  const fixture = tasksFixture({ delegated: true });
  const queued = '6'.repeat(32);
  fixture.state.active.push({
    id: queued, title: 'Queued without a run', status: 'queued', scheduled: false,
    createdAt: '2026-01-07T08:00:00.000Z',
  });
  const { base } = await startRelay(t, { dir: builtDir, workerRoute: fixture.handler, relayEnv: { MANOLO_WORK_SESSION_AGENT: 'primary' } });
  const { command, run, security } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  const wait = async (js, label) => {
    for (let attempt = 0; attempt < 240; attempt++) {
      if (await run(js)) return;
      await sleep(50);
    }
    assert.fail(label);
  };
  const tab = key => `document.querySelector('#${key}-tab').getAttribute('aria-selected')`;
  const panel = `document.querySelector('#activity-panel')`;
  const rows = `document.querySelectorAll('#activity-panel [aria-label="Task activity"] [data-task-id]')`;
  const titles = `[...${rows}].map(row => row.querySelector('[data-task-title]').textContent)`;
  const updated = `[...${rows}].map(row => row.querySelector('[data-task-updated]')?.textContent ?? '')`;
  const heading = `${panel}?.querySelector('[data-task-heading]')?.textContent`;
  const filterSelect = name =>
    `[...document.querySelectorAll('#activity-panel [aria-label="Task activity filters"] select')].find(select => select.closest('label').textContent.includes(${JSON.stringify(name)}))`;
  const setSelect = (selector, value) =>
    run(`(() => { const select = ${selector}; select.value = ${JSON.stringify(value)}; select.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  const loadOlder = `[...document.querySelectorAll('#activity-panel button')].find(button => button.textContent.trim() === 'Load older activity')`;
  const done = '1'.repeat(32); // "Old report".

  await command('Page.navigate', { url: `${base}/?theme=dark` });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the workspace did not load');
  await run(`document.querySelector('#tasks-tab').click()`);
  await wait(`${activeRows}.length === 2`, 'the Tasks surface did not load');

  // 1. The Activity tab is the same panel on its other view: switching to it mounts nothing, so it issues no list read, and
  //    the feed is built from the rows the Tasks read already delivered - both scopes, newest recorded update first.
  await run(`document.querySelector('#tasks-tab').focus()`);
  const readsBeforeTab = fixture.reads.lists.length;
  await run(`document.querySelector('#activity-tab').click()`);
  await wait(`${rows}.length === 4`, 'the Activity feed did not render the loaded rows');
  assert.equal(await run(tab('activity')), 'true');
  assert.equal(await run(tab('tasks')), 'false');
  assert.equal(await run(`Boolean(document.querySelector('#activity-panel [data-task-list-pane]'))`), true,
    'the Activity tab mounted a second panel instead of moving the Tasks one');
  assert.equal(fixture.reads.lists.length, readsBeforeTab, 'opening Activity asked the ledger for a list it already held');
  assert.deepEqual(await run(titles), [
    'Queued without a run', 'Summarize the lease', 'Old report', 'Lease <b>draft</b>',
  ]);
  // Each row states where its place in the order comes from, including the rows with no recorded update.
  const stamps = await run(updated);
  assert.match(stamps[0], /^Created .* · no update recorded$/, `the queued row's stamp: ${stamps[0]}`);
  assert.match(stamps[1], /^Created .* · no update recorded$/, `the running row's stamp: ${stamps[1]}`);
  assert.match(stamps[2], /^Last changed /, `the finished row's stamp: ${stamps[2]}`);
  assert.match(stamps[3], /^Created .* · no update recorded$/, `the failed row's stamp: ${stamps[3]}`);
  const feedText = await run(`${panel}.innerText`);
  assert.match(feedText, /Activity/);
  assert.match(feedText, /Private task activity, newest update first\./);
  assert.match(feedText, /Task activity/);
  assert.match(feedText, /Newest update first/);
  // The ledger records a state, never a run: a queued Task has no execution to name and this surface does not invent one.
  assert.match(await run(`document.querySelector('#activity-panel [data-task-id="${queued}"] [data-task-state]').textContent.trim()`), /Queued/);
  assert.equal(/execution/i.test(feedText), false, `the feed labels a Task an execution: ${feedText}`);

  // 2. The filters are the feed's own and they narrow the loaded rows: a change is a render, not a ledger query, and the
  //    panel states the loaded count so the scope of a filter is visible rather than assumed.
  const readsBeforeFilters = fixture.reads.lists.length;
  await setSelect(filterSelect('Status'), 'queued');
  await wait(`${rows}.length === 1`, 'the queued filter did not narrow the loaded feed');
  assert.deepEqual(await run(titles), ['Queued without a run']);
  assert.match(await run(`${panel}.innerText`), /Filters narrow the 4 loaded tasks: 1 match\./);
  assert.equal(fixture.reads.lists.length, readsBeforeFilters, 'a feed filter asked the ledger, which has no such query');
  await setSelect(filterSelect('Status'), 'waiting');
  await wait(`${rows}.length === 0`, 'the waiting filter matched a row it should not');
  assert.match(await run(`${panel}.innerText`), /No loaded task activity matches these filters\./);
  await setSelect(filterSelect('Status'), 'all');
  await setSelect(filterSelect('Blueprint'), 'review');
  await wait(`${rows}.length === 2`, 'the Blueprint filter did not narrow the loaded feed');
  assert.deepEqual(await run(titles), ['Summarize the lease', 'Old report']);
  await setSelect(filterSelect('Blueprint'), '');
  await wait(`${rows}.length === 4`, 'clearing the Blueprint filter did not restore the loaded feed');
  await run(`(() => {
    const input = document.querySelector('#activity-panel input[type="search"]');
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setValue.call(input, 'lease');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await wait(`${rows}.length === 2`, 'the feed search did not narrow the loaded rows');
  assert.deepEqual(await run(titles), ['Summarize the lease', 'Lease <b>draft</b>']);
  assert.match(await run(`${panel}.innerText`), /Filters narrow the 4 loaded tasks: 2 match\./);
  await run(`(() => {
    const input = document.querySelector('#activity-panel input[type="search"]');
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setValue.call(input, '');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await wait(`${rows}.length === 4`, 'clearing the feed search did not restore the loaded rows');
  assert.equal(fixture.reads.lists.length, readsBeforeFilters, 'a feed filter change issued a list read');
  assert.deepEqual(fixture.reads.details, [], 'the feed read a Task transcript');

  // 3. Older activity is the same History paging read: one page at a time, and the merged feed keeps its order.
  await run(`${loadOlder}.click()`);
  await wait(`${rows}.length === 6`, 'Load older activity did not append the next page');
  assert.equal(fixture.reads.lists.at(-1).cursor, '2');
  assert.deepEqual(await run(titles), [
    'Queued without a run', 'Summarize the lease',
    'Quarterly revenue reconciliation for the household accounts, the two rentals and the shared utilities',
    'Moving date', 'Old report', 'Lease <b>draft</b>',
  ]);

  // 4. A feed row is the same direct link into the same authorized detail, and Back is the feed's own Back: the Activity tab
  //    stays selected, the address stops naming the Task, the loaded pages and the filter survive, and the transcript stays
  //    unread until the Execution disclosure is unfolded.
  await setSelect(filterSelect('Status'), 'done');
  await wait(`${rows}.length === 2`, 'the done filter did not narrow the appended feed');
  const readsBeforeDetail = fixture.reads.lists.length;
  await run(`${rows}[1].querySelector('[data-task-title]').click()`);
  await wait(`${heading} === 'Old report'`, 'the feed row did not open its Task');
  assert.equal(await run(tab('activity')), 'true', 'opening a Task from the feed moved the owner to the Tasks tab');
  assert.match(await run('location.search'), new RegExp(`task=${done}`), 'the feed row did not leave a direct link');
  assert.ok((await run(`${panel}.innerText`)).includes('Back to activity'), 'the detail did not offer the feed’s own Back');
  assert.equal(await run(`document.activeElement === document.querySelector('#activity-panel [data-task-heading]')`), true,
    'the opened detail did not take the keyboard to its heading');
  assert.deepEqual(fixture.reads.details, [], 'the detail read the Execution transcript');
  assert.equal(fixture.reads.lists.length, readsBeforeDetail, 'opening a detail issued a list read');
  await run(`[...document.querySelectorAll('#activity-panel button')].find(button => button.textContent.trim() === 'Back to activity').click()`);
  await wait(`!${heading}`, 'the detail’s Back did not return to the feed');
  assert.equal(await run('location.search'), '?theme=dark');
  assert.equal(await run(tab('activity')), 'true');
  assert.equal(await run(`${rows}.length`), 2, 'Back lost the loaded pages or the filter the feed was showing');
  assert.equal(await run(`${filterSelect('Status')}.value`), 'done', 'Back dropped the feed filter');
  assert.equal(await run(`document.activeElement === ${rows}[1].querySelector('[data-task-title]')`), true,
    'Back did not put the keyboard back on the row the detail was opened from');

  // A Back by history is the same move: the address no longer names the Task, so the detail closes and the feed stays.
  await run(`${rows}[0].querySelector('[data-task-title]').click()`);
  await wait(`${heading} === 'Quarterly revenue reconciliation for the household accounts, the two rentals and the shared utilities'`,
    'the second feed row did not open its Task');
  await run(`history.back()`);
  await wait(`!${heading}`, 'a history Back did not close the detail');
  assert.equal(await run('location.search'), '?theme=dark');
  assert.equal(await run(tab('activity')), 'true');
  assert.equal(await run(`${rows}.length`), 2, 'a history Back restored the default rows');

  // 5. A Task the ledger no longer answers is reported on the pane that asked, and the feed it was opened from stays: the
  //    detail read is the only authority, not the address and not this feed's last list.
  await setSelect(filterSelect('Status'), 'all');
  await wait(`${rows}.length === 6`, 'clearing the feed filter did not restore the appended rows');
  fixture.fail.live = { id: done, status: 404, after: 0 };
  await run(`[...${rows}].find(row => row.querySelector('[data-task-title]').textContent === 'Old report').querySelector('[data-task-title]').click()`);
  await wait(`${panel}.innerText.includes('This task is no longer available.')`, 'a revoked Task did not say it was unavailable');
  assert.equal(await run(`Boolean(document.querySelector('#activity-panel [data-detail-state]'))`), false,
    'a Task the ledger does not answer for still rendered a detail');
  assert.equal(await run(`${rows}.length`), 6, 'a revoked Task emptied the feed it was opened from');
  // The pane still offers the one control that leaves it, and taking it returns to the feed rather than dropping the owner.
  await run(`[...document.querySelectorAll('#activity-panel button')].find(button => button.textContent.trim() === 'Back to activity').click()`);
  await wait(`!${panel}.innerText.includes('This task is no longer available.')`, 'the revoked detail did not close');
  assert.equal(await run(tab('activity')), 'true');
  assert.equal(await run('location.search'), '?theme=dark');
  // The other refusal: this session may no longer read the Task it pressed. The pane says so, and the feed it was opened
  // from is not what the refusal is about.
  fixture.fail.live = { id: queued, status: 403, after: 0 };
  await run(`document.querySelector('#activity-panel [data-task-id="${queued}"] [data-task-title]').click()`);
  await wait(`${panel}.innerText.includes('Sign in as an owner')`, 'a Task this session may no longer read did not say so');
  assert.equal(await run(`Boolean(document.querySelector('#activity-panel [data-detail-state]'))`), false,
    'a refused Task rendered a summary from a read it was not allowed');
  assert.equal(await run(`${rows}.length`), 6, 'a refused Task emptied the feed it was opened from');
  await run(`[...document.querySelectorAll('#activity-panel button')].find(button => button.textContent.trim() === 'Back to activity').click()`);
  await wait(`!${panel}.innerText.includes('Sign in as an owner')`, 'the refused detail did not close');
  assert.equal(await run(tab('activity')), 'true');
  fixture.fail.live = undefined;

  // 6. The phone: the rail's Activity tab, the feed and the drill-in detail all fit, and the detail's Back returns to the feed.
  await command('Emulation.setDeviceMetricsOverride', { width: 420, height: 860, deviceScaleFactor: 1, mobile: false });
  await command('Page.navigate', { url: `${base}/` });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the workspace did not load on a phone');
  await run(`document.querySelector('[aria-label="Open workspace menu"]').click()`);
  await wait(`Boolean(document.querySelector('#workspace-menu[open]'))`, 'the phone workspace menu did not open');
  await run(`document.querySelector('#activity-tab').click()`);
  await wait(`${rows}.length === 4`, 'the Activity feed did not load on a phone');
  assert.equal(await run(tab('activity')), 'true');
  assert.equal(await run(`document.documentElement.scrollWidth <= innerWidth`), true, 'the phone feed overflowed');
  await run(`${rows}[2].querySelector('[data-task-title]').click()`);
  await wait(`${heading} === 'Old report'`, 'the phone feed row did not open its Task');
  assert.equal(await run(`document.documentElement.scrollWidth <= innerWidth`), true, 'the phone detail overflowed');
  await run(`[...document.querySelectorAll('#activity-panel button')].find(button => button.textContent.trim() === 'Back to activity').click()`);
  await wait(`${rows}.length === 4`, 'the phone detail’s Back did not return to the feed');
  assert.equal(await run(tab('activity')), 'true');
  assert.equal(await run(`document.documentElement.scrollWidth <= innerWidth`), true);
  assert.deepEqual(security, []);
});

test('a Task the ledger no longer answers is cleared, and its running read stops', {
  timeout: 90_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  // The detail read is the only authority on whether this Task is still one this owner may read. When it says it is not - gone
  // (404), or not this session's to read any more (403) - the summary it last drew and the transcript that belongs to it go with
  // it, and so does the 1 s running read that was watching them. What is left is the reason, on the pane that asked.
  const fixture = tasksFixture({ delegated: true });
  const { base } = await startRelay(t, { dir: builtDir, workerRoute: fixture.handler, relayEnv: { MANOLO_WORK_SESSION_AGENT: 'primary' } });
  const { command, run, security } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  const wait = async (js, label) => {
    for (let attempt = 0; attempt < 240; attempt++) {
      if (await run(js)) return;
      await sleep(50);
    }
    assert.fail(label);
  };
  const heading = `document.querySelector('#tasks-panel [data-task-heading]')?.textContent`;
  const detailState = `Boolean(document.querySelector('#tasks-panel [data-detail-state]'))`;
  const paneText = `document.querySelector('#tasks-panel').innerText`;
  const running = '5'.repeat(32); // "Summarize the lease": the one running Task, so the detail has its 1 s read.

  // A cold link on it: the detail is read, then the running read follows it.
  await command('Page.navigate', { url: `${base}/?task=${running}` });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the workspace did not load');
  await wait(`${heading} === 'Summarize the lease'`, 'the linked running Task did not open');
  assert.match(await run(`document.querySelector('#tasks-panel [data-detail-state]').textContent`), /Running/);
  await wait(`document.querySelectorAll('#tasks-panel [data-task-id]').length >= 1`, 'the list behind the detail did not load');
  for (let attempt = 0; attempt < 120 && fixture.reads.live.length < 3; attempt++) await sleep(50);
  assert.ok(fixture.reads.live.length >= 3, 'a running Task kept no periodic read to prove it stops');

  // The Task is gone: the next answer says so, and takes the stale summary with it.
  fixture.fail.live = { id: running, status: 404 };
  await wait(`${paneText}.includes('This task is no longer available.')`, 'a Task the ledger does not hold did not say so');
  assert.equal(await run(detailState), false, 'a Task the ledger does not hold still drew its last summary');
  assert.equal(await run(`Boolean(document.querySelector('#tasks-panel [data-activity-summary]'))`), false,
    'the current activity of a Task that is gone is still drawn beside the reason');
  // The running read is over. The pane still refreshes its list, and that list read re-asks the selected detail, so the only
  // read allowed here is one that arrives with a list read - never the 1 s cadence that would answer four times over.
  const stopped = fixture.reads.live.length;
  await sleep(2500);
  assert.ok(fixture.reads.live.length - stopped <= 1,
    `a Task the ledger no longer answers kept its running read: ${fixture.reads.live.length - stopped} reads in 2.5 s`);

  // The same for a Task this session may no longer read. It is a fresh load, so this is the first answer, and nothing has been
  // drawn yet: what is asserted is that no summary is left to go stale and no read keeps asking.
  fixture.fail.live = { id: running, status: 403 };
  await command('Page.navigate', { url: `${base}/?task=${running}` });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the workspace did not reload');
  await wait(`${paneText}.includes('Sign in as an owner')`, 'a revoked read did not say it was refused');
  assert.equal(await run(detailState), false, 'a revoked Task drew a summary from a read it was refused');
  assert.equal(await run(`Boolean(document.querySelector('#tasks-panel [data-activity-summary]'))`), false,
    'a revoked Task drew activity beside the refusal');
  const refused = fixture.reads.live.length;
  await sleep(2500);
  assert.ok(fixture.reads.live.length - refused <= 1,
    `a Task the session may not read kept its running read: ${fixture.reads.live.length - refused} reads in 2.5 s`);
  assert.deepEqual(fixture.reads.details, [], 'a refused detail read the Execution transcript');
  assert.deepEqual(security, []);
});

test('an address naming a Task and an Inbox card is the Task detail, on arrival, on reload and after Back', {
  timeout: 90_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  // One address names one surface, so an entry shows the same tab however it is reached. A Task the address names is that
  // detail's tab, and the Inbox card beside it is the link the owner arrived on - opened, kept, and shown by the Inbox tab -
  // rather than a second request for the tab. Back to the card's own address is the Inbox's tab, which is where a reload of
  // that entry lands too; nothing is re-written, so both links stay the links they were.
  const fixture = tasksFixture({ delegated: true });
  const { base } = await startRelay(t, { dir: builtDir, workerRoute: fixture.handler, relayEnv: { MANOLO_WORK_SESSION_AGENT: 'primary' } });
  const { command, run, security } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  const wait = async (js, label) => {
    for (let attempt = 0; attempt < 240; attempt++) {
      if (await run(js)) return;
      await sleep(50);
    }
    assert.fail(label);
  };
  const tab = key => `document.querySelector('#${key}-tab').getAttribute('aria-selected')`;
  const heading = `document.querySelector('#tasks-panel [data-task-heading]')?.textContent`;
  const done = '1'.repeat(32); // "Old report": terminal, so its detail has no periodic read.
  const item = '6'.repeat(32);
  const card = `?inbox=task:${item}`;
  const both = `${card}&task=${done}`;

  // 1. Arrival at an address naming both is the Task it names, not whichever link was answered last.
  await command('Page.navigate', { url: `${base}/${both}` });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the workspace did not load');
  await wait(`${heading} === 'Old report'`, 'a Task link beside an Inbox key did not open its detail');
  assert.equal(await run(tab('tasks')), 'true');
  assert.equal(await run(tab('inbox')), 'false');

  // 2. The same entry is the same surface after a reload: the tab is what the address names, not what a press left behind.
  await command('Page.reload');
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the workspace did not reload');
  await wait(`${heading} === 'Old report'`, 'the reload did not reopen the Task the address names');
  assert.equal(await run(tab('tasks')), 'true');

  // 3. The card beside it is still a link: its own tab shows it, and the address is left exactly as it arrived.
  await run(`document.querySelector('#inbox-tab').click()`);
  await wait(`${tab('inbox')} === 'true'`, 'the Inbox tab did not open');
  assert.equal(await run(`location.search`), both, 'selecting a tab rewrote the address it was given');

  // 4. The other direction is the same rule: the card's own address is the Inbox, and the Task it names beside it is not there.
  //    Back from that Task is the card's address again - not a Tasks list the address does not name.
  await command('Page.navigate', { url: `${base}/${card}` });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the workspace did not load for the card');
  await wait(`${tab('inbox')} === 'true'`, 'an address naming only a card did not show the Inbox');
  await run(`(() => { history.pushState({}, "", "${both}"); dispatchEvent(new PopStateEvent("popstate")); return true; })()`);
  await wait(`${heading} === 'Old report'`, 'a navigation that named the Task did not open it');
  assert.equal(await run(tab('tasks')), 'true');
  await run(`history.back()`);
  await wait(`location.search === "${card}"`, 'Back did not return to the card’s own address');
  assert.equal(await run(tab('inbox')), 'true', 'Back to an address naming only a card did not show the Inbox');
  assert.equal(await run(`Boolean(${heading})`), false, 'Back kept a detail the address no longer names');
  // And forward, the Task the address names is the detail again - no page load, and no second transcript read anywhere.
  await run(`history.forward()`);
  await wait(`${heading} === 'Old report'`, 'Forward did not reopen the Task');
  assert.equal(await run(tab('tasks')), 'true');
  assert.deepEqual(fixture.reads.details, [], 'a traversal read the Execution transcript');
  assert.deepEqual([...new Set(fixture.reads.live)], [done], 'a traversal read a detail the address did not name');
  assert.deepEqual(security, []);
});

test('an address a link was closed on still names one Task, and reloads into it', {
  timeout: 90_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  // The address this build writes is one `task` key. An address it finds can carry the key in another spelling - a bare `task`
  // with no value, an escaped `%74ask` - and `URLSearchParams` answers with the *first* value of a key, so a link that only
  // replaced the spelling it writes left the old value in front of it: the press wrote a link that reopened nothing, and a
  // reload of it lost the detail the owner was reading. Every spelling goes, and what is left is one address naming one Task.
  const fixture = tasksFixture({ delegated: true });
  const { base } = await startRelay(t, { dir: builtDir, workerRoute: fixture.handler, relayEnv: { MANOLO_WORK_SESSION_AGENT: 'primary' } });
  const { command, run, security } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  const wait = async (js, label) => {
    for (let attempt = 0; attempt < 240; attempt++) {
      if (await run(js)) return;
      await sleep(50);
    }
    assert.fail(label);
  };
  const heading = `document.querySelector('#tasks-panel [data-task-heading]')?.textContent`;
  const done = '1'.repeat(32); // "Old report": terminal, so no periodic read blurs a count.
  const running = '5'.repeat(32); // "Summarize the lease": the one Active row, which is the one a row press opens.

  // 1. A bare `task` in front of the link a press writes.
  await command('Page.navigate', { url: `${base}/?theme=dark&task` });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the workspace did not load');
  assert.equal(await run(`location.search`), '?theme=dark&task', 'the fixture address did not survive');
  await run(`document.querySelector('#tasks-tab').click()`);
  await wait(`${activeRows}.length === 1`, 'the Active page did not load');
  await run(`[...${activeRows}[0].querySelectorAll('button')].find(button => button.textContent.trim() === 'Open task').click()`);
  await wait(`${heading} === 'Summarize the lease'`, 'the row did not open its Task');
  assert.equal(await run(`location.search`), `?theme=dark&task=${running}`,
    'the press left the address naming the Task twice, so it names nothing');
  assert.equal(await run(`new URLSearchParams(location.search).getAll('task').length`), 1);
  // The link it wrote is the detail it shows: a reload lands on it, not on the list.
  await command('Page.reload');
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the workspace did not reload');
  await wait(`${heading} === 'Summarize the lease'`, 'the link the press wrote did not reload into its Task');

  // 2. An escaped key in front of it: the same address, spelled so that only a decoded comparison finds it.
  await command('Page.navigate', { url: `${base}/?theme=dark&%74ask=${done}` });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the workspace did not load for the escaped key');
  await wait(`${heading} === 'Old report'`, 'an escaped task key did not name its Task');
  await run(`history.pushState({}, "", "/?theme=dark&%74ask=${done}"); dispatchEvent(new PopStateEvent("popstate")); true`);
  await wait(`${activeRows}.length === 1`, 'the Active page did not load behind the escaped key');
  await run(`[...${activeRows}[0].querySelectorAll('button')].find(button => button.textContent.trim() === 'Open task').click()`);
  await wait(`${heading} === 'Summarize the lease'`, 'the row did not open its Task from an escaped-key address');
  assert.equal(await run(`location.search`), `?theme=dark&task=${running}`,
    'the escaped key was left in front of the link the press wrote');
  assert.equal(await run(`new URLSearchParams(location.search).getAll('task').length`), 1);
  await command('Page.reload');
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the workspace did not reload from the escaped-key address');
  await wait(`${heading} === 'Summarize the lease'`, 'the reload did not reopen the Task the press wrote');
  assert.deepEqual(fixture.reads.details, [], 'a link or a reload read the Execution transcript');
  assert.deepEqual(security, []);
});

test('Task rows and tool summaries share one status cue with accessible labels and no motion when reduced', {
  timeout: 60_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const fixture = tasksFixture();
  const { base } = await startRelay(t, { dir: builtDir, workerRoute: fixture.handler, relayEnv: { MANOLO_WORK_SESSION_AGENT: 'primary' } });
  const { command, run, security } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Page.navigate', { url: `${base}/` });
  const wait = async (js, label) => {
    for (let attempt = 0; attempt < 240; attempt++) {
      if (await run(js)) return;
      await sleep(50);
    }
    assert.fail(label);
  };
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'workspace did not load');
  await run(`document.querySelector('#tasks-tab').click()`);
  await run(`${scopeButton('History')}.click()`);
  await wait(`${historyRows}.length === 2`, 'History did not fall back on the legacy worker');
  assert.deepEqual([...new Set(fixture.reads.listPaths)], ['/v1/tasks']);

  // 1. Task rows: a green check for a recorded success and a red cross for a failure, each with its own label and the same
  //    visible state word.
  const doneCue = cueIn(`${historyRows}[0]`);
  const failedCue = cueIn(`${historyRows}[1]`);
  const doneColour = await run(`${rgb}(${doneCue}.querySelector('svg'))`);
  assert.ok(doneColour.g > doneColour.r && doneColour.g > doneColour.b, `success is not green: ${JSON.stringify(doneColour)}`);
  const failedColour = await run(`${rgb}(${failedCue}.querySelector('svg'))`);
  assert.ok(failedColour.r > failedColour.g && failedColour.r > failedColour.b, `failure is not red: ${JSON.stringify(failedColour)}`);
  assert.equal(await run(`${doneCue}.getAttribute('aria-label')`), 'Done');
  assert.equal(await run(`${failedCue}.getAttribute('aria-label')`), 'Failed');
  assert.equal(await run(rowState(`${historyRows}[0]`)), 'Done');
  assert.equal(await run(rowState(`${historyRows}[1]`)), 'Failed');

  // 2. The running Task's live round inside the one Execution disclosure: a pulsing orange hollow circle while a call is in
  //    flight, and queued/waiting kept apart.
  await run(`${scopeButton('Active')}.click()`);
  await wait(`${activeRows}.length === 1`, 'the Active row did not come back');
  await run(`[...document.querySelectorAll('#tasks-panel button')].find(button => button.textContent.trim() === 'Summarize the lease').click()`);
  const execution = `document.querySelector('#tasks-panel details[data-execution]')`;
  await wait(`Boolean(${execution})`, 'the running Task never showed its Execution disclosure');
  assert.equal(await run(`${execution}.open`), false);
  // Opening the disclosure is the only read: the detailed transcript, and with it the retained tool rows.
  await run(`${execution}.querySelector(':scope > summary').click()`);
  await wait(`${execution}.open`, 'the Execution disclosure did not open');
  // The live round is the one shared progress line (`features/activity/line.tsx`), which the Chat transcript draws too: a
  // mark for the activity word and one row per call, each with the same cue the recorded transcript uses.
  const liveGroup = `document.querySelector('#tasks-panel [data-activity-line]')`;
  await wait(`Boolean(${liveGroup})`, 'the running Task never showed its live tool round');
  assert.match(await run(`document.querySelector('#tasks-panel [data-detail-state]').textContent`), /Running/);
  assert.equal(await run(`${liveGroup}.querySelector(':scope > summary [role="img"]').dataset.status`), 'running');
  const liveCards = `${liveGroup}.querySelectorAll('[data-activity-row]')`;
  assert.deepEqual(await run(`[...${liveCards}].map(card => card.querySelector('[role="img"]').dataset.status)`),
    ['running', 'queued', 'waiting']);
  assert.deepEqual(await run(`[...${liveCards}].map(card => card.querySelector('[role="img"]').getAttribute('aria-label'))`),
    ['Running', 'Queued', 'Paused']);
  assert.ok(await run(`Boolean(${liveGroup}.querySelector('[data-activity-row] [role="img"] svg'))`),
    'the running tool row has no mark');
  const runningColour = await run(`${rgb}(${liveGroup}.querySelector('[data-activity-row] [role="img"] svg'))`);
  assert.ok(runningColour.r > runningColour.g && runningColour.g > runningColour.b,
    `running is not an orange ring: ${JSON.stringify(runningColour)}`);
  // A hollow circle, not a filled dot: the ring shape is what separates running from a status word alone.
  assert.equal(await run(`${liveGroup}.querySelector('[data-activity-row] [role="img"] svg').getAttribute('fill')`), 'none');
  assert.equal(await run(`Boolean(${liveGroup}.querySelector('[data-activity-row] [role="img"] svg circle'))`), true);

  // 3. The running mark pulses, and stops pulsing when the reader asked for reduced motion.
  const animationName = `${liveGroup}.querySelector('[data-activity-row] [role="img"] svg') && getComputedStyle(${liveGroup}.querySelector('[data-activity-row] [role="img"] svg')).animationName`;
  assert.notEqual(await run(animationName), 'none', 'the running mark does not pulse');
  await command('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  assert.equal(await run(animationName), 'none', 'the running mark still pulses under prefers-reduced-motion');
  assert.equal(await run(`Boolean(${liveGroup}.querySelector('[data-activity-row] [role="img"]'))`), true,
    'reduced motion must keep the mark, only stop the animation');
  await command('Emulation.setEmulatedMedia', { features: [] });

  // 4. The settled transcript uses the same cue, inside the same disclosure: a succeeded and a failed card behind one round
  //    mark. There is no second Details control.
  await wait(`Boolean(document.querySelector('[aria-label="Detailed execution transcript"] details.tool-activity'))`,
    'opening Execution did not load the detailed transcript');
  const transcript = `document.querySelector('[aria-label="Detailed execution transcript"] details.tool-activity')`;
  assert.deepEqual(fixture.reads.details, ['5'.repeat(32)]);
  assert.deepEqual(await run(`[...${transcript}.querySelectorAll('details.tool-card summary [role="img"]')].map(cue => cue.dataset.status)`),
    ['success', 'failure']);
  assert.deepEqual(await run(`[...${transcript}.querySelectorAll('details.tool-card summary [role="img"]')].map(cue => cue.getAttribute('aria-label'))`),
    ['Succeeded', 'Failed']);
  assert.equal(await run(`${transcript}.querySelector(':scope > summary [role="img"]').dataset.status`), 'failure');
  assert.equal(await run(`${transcript}.querySelector(':scope > summary [role="img"]').getAttribute('aria-label')`), 'Tool round: Failed');
  assert.equal(await run(`[...document.querySelectorAll('#tasks-panel button')].some(button => button.textContent.trim() === 'Details')`), false,
    'the detail still carries a second Details control');

  // 5. A row that disappears under the keyboard - a read dropped it because the ledger no longer lists it here - hands focus
  //    to the list's own Refresh rather than to the document body, exactly as Back does when the row it names is gone.
  await run(`[...document.querySelectorAll('#tasks-panel button')].find(button => button.textContent.trim() === 'Back to tasks').click()`);
  await wait(`${historyRows}.length === 0 || Boolean(document.querySelector('#tasks-panel [aria-label="Task history"]'))`,
    'the list did not come back for the removal check');
  await run(`${scopeButton('History')}.click()`);
  await wait(`${historyRows}.length === 2`, 'History did not come back for the removal check');
  const removed = fixture.state.history[1].id;
  await run(`${rowTitle(`${historyRows}[1]`)}.focus()`);
  assert.equal(await run(`document.activeElement === ${rowTitle(`${historyRows}[1]`)}`), true,
    'the row title could not take focus');
  fixture.state.history.splice(1, 1);
  await wait(`Boolean(document.querySelector('#tasks-panel [aria-label="Task history"] [data-task-id="${removed}"]')) === false`,
    'the background read did not drop the removed row');
  await wait(`document.activeElement === document.querySelector('#tasks-panel button[aria-label="Refresh tasks"]')`,
    'focus fell to the document body when its row was removed');
  assert.deepEqual(security, []);
});

// The redesign's interaction details the two checks above do not cover: the one-activity vocabulary on rows, the real
// Timeline and its "Show more", the compact recorded metrics inside the one Execution disclosure, and the phone drill-in
// (list hidden, filters out of the tab order, Back restoring the list's focus and position).
test('Next Tasks names real states, shows recorded activity once, and drills in on a phone without horizontal scroll', {
  timeout: 90_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const fixture = tasksFixture({ delegated: true });
  const running = fixture.state.active[0];
  const waiting = {
    id: '6'.repeat(32), title: 'Prepare the sample export', status: 'waiting', scheduled: false,
    blueprint: { id: 'release' }, createdAt: '2026-01-07T08:00:00.000Z',
    inboxItem: { id: 'a'.repeat(32), kind: 'question', title: 'Which locale should be the default?', status: 'open' },
  };
  const blocked = {
    id: '7'.repeat(32), title: 'Verify workspace recovery', status: 'running', scheduled: false,
    blueprint: { id: 'verification' }, createdAt: '2026-01-07T09:00:00.000Z',
    blocked: 'The task worktree is missing. Restore it before checks can continue.',
  };
  const scheduled = {
    id: '8'.repeat(32), title: 'Record the next baseline', status: 'queued', scheduled: true,
    notBefore: '2026-12-31T16:00:00.000Z', blueprint: { id: 'verification' }, createdAt: '2026-01-07T10:00:00.000Z',
  };
  fixture.state.active.push(waiting, blocked, scheduled);
  fixture.state.progress = {
    [running.id]: Array.from({ length: 14 }, (_, index) => ({
      note: `Recorded note ${index + 1}`,
      at: new Date(Date.UTC(2026, 0, 1, 12, 0) - index * 60_000).toISOString(),
    })),
  };
  fixture.state.items = {
    [running.id]: [{
      id: 'b'.repeat(32), kind: 'question', title: 'Which day?', status: 'answered',
      createdAt: '2026-01-01T09:00:00.000Z', respondedAt: '2026-01-01T10:00:00.000Z',
      deliveredAt: '2026-01-01T10:05:00.000Z',
    }],
  };
  // The retained transcript's last round is a **mixed** one: results that already ran beside the call the live slots are
  // showing. The detail withholds only that pending call, so the results stay readable.
  fixture.state.execution = {
    usage: { input: 18_600, output: 1_800, cacheRead: 5_200, cacheWrite: 800 },
    context: { tokens: 195_000, window: 500_000 },
    entries: [
      { entryId: 1, role: 'assistant', text: 'Checked the dates.', tools: [
        { name: 'bash', status: 'ok', output: 'Tuesday', durationMs: 12 },
        { name: 'read', status: 'error', output: 'No such file' },
      ] },
      { entryId: 2, role: 'assistant', text: 'Second round.', tools: [
        { name: 'grep', status: 'ok', output: 'two matches', durationMs: 8 },
        { name: 'bash', status: 'pending' },
      ] },
    ],
  };
  const { base } = await startRelay(t, { dir: builtDir, workerRoute: fixture.handler, relayEnv: { MANOLO_WORK_SESSION_AGENT: 'primary' } });
  const { command, run, security } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await command('Page.navigate', { url: `${base}/` });
  const wait = async (js, label) => {
    for (let attempt = 0; attempt < 240; attempt++) {
      if (await run(js)) return;
      await sleep(50);
    }
    assert.fail(label);
  };
  const rowOf = (id) => `document.querySelector('#tasks-panel [aria-label="Active tasks"] [data-task-id="${id}"]')`;
  const badgeOf = (row) => `${row}.querySelector('[data-task-state]').textContent.trim()`;
  const filterSelect = (name) =>
    `[...document.querySelectorAll('#tasks-panel [aria-label="Task filters"] select')].find(select => select.closest('label').textContent.includes(${JSON.stringify(name)}))`;
  const setFilter = (name, value) =>
    `(() => { const select = ${filterSelect(name)}; select.value = ${JSON.stringify(value)}; select.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`;
  const key = async (type, name, code, virtualKeyCode) => command('Input.dispatchKeyEvent', {
    type, key: name, code, windowsVirtualKeyCode: virtualKeyCode, nativeVirtualKeyCode: virtualKeyCode,
    ...(type === 'keyDown' && { text: name.length === 1 ? name : '\r' }),
  });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'workspace did not load');
  await run(`document.querySelector('#tasks-tab').click()`);
  await wait(`${activeRows}.length === 4`, 'the first Active page did not load');

  // 1. The badge is the ledger's word: scheduled is not queued, a blocked Task is still running, and a waiting Task only
  //    claims "Waiting for input" because an open owner question is on the row.
  assert.equal(await run(badgeOf(rowOf(waiting.id))), 'Waiting for input');
  assert.match(await run(badgeOf(rowOf(blocked.id))), /Running\s*Blocked/);
  assert.equal(await run(badgeOf(rowOf(scheduled.id))), 'Scheduled');
  assert.equal(await run(badgeOf(rowOf(running.id))), 'Running');
  // One activity line by precedence, with the owner question winning over the row's other fields.
  assert.match(await run(`${rowOf(waiting.id)}.innerText`), /Owner question: Which locale should be the default\?/);
  assert.match(await run(`${rowOf(blocked.id)}.innerText`), /Blocker: The task worktree is missing/);
  assert.match(await run(`${rowOf(scheduled.id)}.innerText`), /Scheduled: Scheduled for /);
  assert.match(await run(`${rowOf(running.id)}.innerText`), /Latest progress: Read three of five pages/);

  // 2. Active narrows the loaded rows locally: Running includes the blocked Task, Scheduled excludes plain queued work, and
  //    no filter keystroke or change starts a list read.
  const readsBeforeFilters = fixture.reads.lists.length;
  await run(setFilter('Status', 'running'));
  await wait(`${activeRows}.length === 2`, 'the Running filter did not include the blocked Task');
  await run(setFilter('Status', 'scheduled'));
  await wait(`${activeRows}.length === 1`, 'the Scheduled filter did not narrow to scheduled work');
  assert.equal(fixture.reads.lists.length, readsBeforeFilters, 'an Active filter narrowed loaded rows without a read');
  await run(setFilter('Status', 'all'));
  await wait(`${activeRows}.length === 4`, 'All active did not restore the rows');
  await run(`(() => {
    const input = document.querySelector('#tasks-panel input[type="search"]');
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setValue.call(input, 'baseline');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await wait(`${activeRows}.length === 1`, 'the loaded-title search did not narrow the rows');
  assert.equal(fixture.reads.lists.length, readsBeforeFilters, 'searching loaded Active titles is local');
  await run(`(() => {
    const input = document.querySelector('#tasks-panel input[type="search"]');
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setValue.call(input, '');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await wait(`${activeRows}.length === 4`, 'clearing the search did not restore the rows');
  assert.deepEqual(fixture.reads.details, []);

  // 3. Quick view is read-free on the waiting row too: the owner question and the facts, and no detail read.
  await run(`${quickSummary(rowOf(waiting.id))}.click()`);
  await wait(`${rowOf(waiting.id)}.querySelector('details[data-quick-view]').open`, 'the Quick view did not open');
  const quickText = await run(`${rowOf(waiting.id)}.innerText`);
  assert.match(quickText, /Owner question: Which locale should be the default\?/);
  assert.match(quickText, /Blueprint: release/);
  assert.deepEqual(fixture.reads.details, []);

  // 4. Finished work is its own scope, reached from the Active header.
  await run(`[...document.querySelectorAll('#tasks-panel button')].find(button => button.textContent.trim() === 'Search finished tasks').click()`);
  await wait(`${historyRows}.length === 2`, 'Search finished tasks did not open History');
  assert.equal(await run(`document.querySelector('#tasks-panel [aria-label="Task scope"] [aria-current="page"]').textContent.trim()`), 'History');
  await run(`${scopeButton('Active')}.click()`);
  await wait(`${activeRows}.length === 4`, 'the Active list did not come back after History');

  // 5. The detail: Timeline is recorded activity with a 12-row first view and Show more without a read; Execution is the one
  //    disclosure, with the compact metrics; Cancel comes after it.
  await run(`[...${activeRows}[0].querySelectorAll('button')].find(button => button.textContent.trim() === 'Summarize the lease').click()`);
  await wait(`document.querySelector('#tasks-panel [data-task-heading]')?.textContent === 'Summarize the lease'`, 'the Task did not open');
  assert.notEqual(await run(`getComputedStyle(document.querySelector('#tasks-panel [data-task-list-pane]')).display`), 'none',
    'at 1280 the list stays beside the selected detail');
  // Clicking the row that is already open keeps the detail it shows. Clearing it would blank the pane with no read behind it:
  // the selection did not change, so nothing re-reads it.
  await run(`${rowTitle(`${activeRows}[0]`)}.click()`);
  await sleep(250);
  assert.deepEqual(await run(`(() => ({
    heading: document.querySelector('#tasks-panel [data-task-heading]')?.textContent,
    activity: Boolean(document.querySelector('#tasks-panel [data-activity-summary]')),
    rows: document.querySelectorAll('#tasks-panel [aria-label="Recorded activity"] li').length,
  }))()`), { heading: 'Summarize the lease', activity: true, rows: 12 },
  're-selecting the already-open row blanked the detail it was showing');
  assert.equal(await run(`document.querySelectorAll('#tasks-panel [aria-label="Recorded activity"] li').length`), 12,
    'the first Timeline view is 12 recorded rows');
  // The running Task's newest answer was delivered, so the one activity names that delivery ahead of the progress note it
  // resumed into - and the separate cue does not repeat the same sentence underneath it.
  assert.equal(await run(`document.querySelector('#tasks-panel [data-activity-summary] strong').textContent.trim()`), 'Resumed');
  assert.equal(await run(`Boolean(document.querySelector('#tasks-panel [data-delivery-cue]'))`), false,
    'the detail repeats the delivery its activity line already names');
  const detailReadsBeforeMore = fixture.reads.details.length;
  await run(`[...document.querySelectorAll('#tasks-panel button')].find(button => button.textContent.trim() === 'Show more recorded activity').click()`);
  await wait(`document.querySelectorAll('#tasks-panel [aria-label="Recorded activity"] li').length === 18`,
    'Show more did not reveal every recorded row already in the projection');
  assert.equal(fixture.reads.details.length, detailReadsBeforeMore, 'Show more fetched nothing');
  // The control removed itself, so the keyboard continues in the rows it revealed rather than on the document body.
  assert.equal(await run(`document.activeElement?.getAttribute('aria-label')`), 'Recorded activity',
    'Show more dropped focus to the document body');
  const timelineText = await run(`document.querySelector('#tasks-panel [aria-label="Recorded activity"]').innerText`);
  for (const line of ['Task created', 'Question opened', 'Question answered', 'Answer delivered', 'Recorded note 1']) {
    assert.ok(timelineText.includes(line), `the Timeline is missing ${line}: ${timelineText}`);
  }
  assert.ok(timelineText.indexOf('Recorded note 1') < timelineText.indexOf('Recorded note 14'),
    'the Timeline is newest first');
  const execution = `document.querySelector('#tasks-panel details[data-execution]')`;
  await wait(`Boolean(${execution})`, 'the Execution disclosure is missing');
  assert.equal(await run(`document.querySelectorAll('#tasks-panel details[data-execution]').length`), 1,
    'exactly one Execution disclosure');
  assert.equal(await run(`[...document.querySelectorAll('#tasks-panel button')].some(button => button.textContent.trim() === 'Details')`), false,
    'there is no separate Details control');
  await run(`${execution}.querySelector(':scope > summary').focus()`);
  await key('keyDown', 'Enter', 'Enter', 13);
  await key('keyUp', 'Enter', 'Enter', 13);
  await wait(`${execution}.open`, 'Enter did not open the Execution disclosure');
  await wait(`document.querySelector('#tasks-panel [aria-label="Detailed execution transcript"]')?.innerText.includes('Checked the dates.')`,
    'the retained transcript did not load');
  const executionText = await run(`${execution}.querySelector(':scope > summary').innerText`);
  for (const metric of ['↑24.6k', '↓1.8k', '39%/500k']) {
    assert.ok(executionText.includes(metric), `the Execution summary is missing ${metric}: ${executionText}`);
  }
  assert.equal(await run(`Boolean(document.querySelector('#tasks-panel details[data-execution] [aria-label="Detailed execution transcript"] [aria-label="Total input 24600 tokens"]'))`), false,
    'the open body must not repeat the compact metrics');
  // The mixed round keeps what already ran: only its pending call is left to the live activity above it.
  assert.deepEqual(await run(`[...document.querySelectorAll('#tasks-panel [aria-label="Detailed execution transcript"] details.tool-card summary [role="img"]')].map(cue => cue.dataset.status)`),
    ['success', 'failure', 'success'], 'a mixed pending/result round dropped the tool results that had already run');
  const cancelAfterExecution = await run(`(() => {
    const button = [...document.querySelectorAll('#tasks-panel button')].find(node => node.textContent.trim() === 'Cancel task');
    return Boolean(button) && Boolean(${execution}.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING);
  })()`);
  assert.equal(cancelAfterExecution, true, 'Cancel must come after Execution');

  // 6. The phone is a drill-in: the list and its filters leave the surface, nothing scrolls sideways, and Back restores the
  //    list's focus and position with 44px controls.
  await command('Emulation.setDeviceMetricsOverride', { width: 420, height: 900, deviceScaleFactor: 1, mobile: true });
  assert.ok(await run(`document.documentElement.scrollWidth <= innerWidth`), 'the phone detail overflows horizontally');
  assert.equal(await run(`document.querySelector('#tasks-panel [aria-label="Task filters"]').offsetParent === null`), true,
    'the list filters stay in the detail tab order on a phone');
  assert.equal(await run(`getComputedStyle(document.querySelector('#tasks-panel [data-task-list-pane]')).display`), 'none',
    'the list stays on screen beside the phone detail');
  await run(`[...document.querySelectorAll('#tasks-panel button')].find(button => button.textContent.trim() === 'Back to tasks').click()`);
  await wait(`${activeRows}.length === 4`, 'Back did not return to the list');
  await wait(`document.activeElement?.textContent.trim() === 'Summarize the lease'`, 'Back did not restore focus to the row');
  assert.equal(await run(`document.querySelector('#tasks-panel [aria-label="Task filters"]').offsetParent !== null`), true,
    'the filters are back with the list');
  assert.ok(await run(`document.documentElement.scrollWidth <= innerWidth`), 'the phone list overflows horizontally');
  for (const control of ['#tasks-panel [aria-label="Task filters"] select', '#tasks-panel [aria-label="Task filters"] input[type="search"]']) {
    const height = await run(`document.querySelector(${JSON.stringify(control)}).getBoundingClientRect().height`);
    assert.ok(height >= 44, `a phone filter control is shorter than 44px: ${control} (${height}px)`);
  }
  assert.ok(await run(`[...document.querySelectorAll('#tasks-panel [aria-label="Task scope"] button')].every(button => button.getBoundingClientRect().height >= 44)`),
    'a phone scope control is shorter than 44px');
  for (const [label, target] of [['Quick view', quickSummary(`${activeRows}[0]`)], ['title', rowTitle(`${activeRows}[0]`)]]) {
    const height = await run(`${target}.getBoundingClientRect().height`);
    assert.ok(height >= 44, `a phone row ${label} target is shorter than 44px (${height}px)`);
  }

  // 7. Cancel leaves with the state change it reported: the keyboard lands on the detail's heading, where its tab order starts,
  //    not on the document body.
  await run(`${rowTitle(`${activeRows}[0]`)}.click()`);
  await wait(`document.querySelector('#tasks-panel [data-task-heading]')?.textContent === 'Summarize the lease'`,
    'the phone list did not reopen the Task');
  const cancelTask = `[...document.querySelectorAll('#tasks-panel button')].find(button => button.textContent.trim() === 'Cancel task')`;
  await run(`${cancelTask}.focus()`);
  assert.equal(await run(`document.activeElement === ${cancelTask}`), true, 'Cancel could not take focus');
  fixture.state.active[0].status = 'done';
  fixture.state.active[0].outcome = 'Sent the summary.';
  await wait(`document.querySelector('#tasks-panel [data-detail-state]')?.textContent.trim() === 'Done'`,
    'the finished Task never reached the detail');
  await wait(`${cancelTask} === undefined`, 'a finished Task still offers Cancel');
  assert.equal(await run(`document.activeElement?.dataset?.taskHeading === 'true'`), true,
    'focus fell to the document body when Cancel left');
  assert.deepEqual(security, []);
});

// The setup the round-two focus and query checks share: the Tasks fixture behind the real relay, one browser page on the
// workspace, and the helpers their keyboard and typing steps need.
async function tasksPage(t, fixture) {
  const { base } = await startRelay(t, { dir: builtDir, workerRoute: fixture.handler, relayEnv: { MANOLO_WORK_SESSION_AGENT: 'primary' } });
  const { command, run, security, intercept, sessionId } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await command('Page.navigate', { url: `${base}/` });
  const wait = async (js, label) => {
    for (let attempt = 0; attempt < 240; attempt++) {
      if (await run(js)) return;
      await sleep(50);
    }
    assert.fail(label);
  };
  const key = async (type, name, code, virtualKeyCode) => command('Input.dispatchKeyEvent', {
    type, key: name, code, windowsVirtualKeyCode: virtualKeyCode, nativeVirtualKeyCode: virtualKeyCode,
    ...(type === 'keyDown' && { text: name.length === 1 ? name : '\r' }),
  });
  // Typing into the visible Search field without taking focus: the keyboard stays where the owner left it, which is the
  // case under test.
  const typeSearch = (value) => `(() => {
    const input = document.querySelector('#tasks-panel input[type="search"]');
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setValue.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`;
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'workspace did not load');
  return { command, run, security, wait, key, typeSearch, intercept, sessionId };
}

const refreshButton = `document.querySelector('#tasks-panel button[aria-label="Refresh tasks"]')`;
const activeRowOf = (id) => `document.querySelector('#tasks-panel [aria-label="Active tasks"] [data-task-id="${id}"]')`;
const loadMoreHistory = `[...document.querySelectorAll('#tasks-panel button')].find(button => button.textContent.trim() === 'Load more history')`;

// Round two of the reviewed detail. A control can leave the document while the keyboard is on it, and a query can change
// while nobody is looking at the pane that owns it. Neither may end with focus on the document body, and neither may leave
// the previous query's pages behind.
test('a Cancel activated by the keyboard hands focus to the detail heading, not the document body', {
  timeout: 90_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const fixture = tasksFixture({ delegated: true });
  const running = fixture.state.active[0];
  const { run, wait, key, security } = await tasksPage(t, fixture);
  await run(`document.querySelector('#tasks-tab').click()`);
  await wait(`${activeRows}.length === 1`, 'the Active row did not load');
  await run(`[...${activeRows}[0].querySelectorAll('button')].find(button => button.textContent.trim() === 'Summarize the lease').click()`);
  await wait(`document.querySelector('#tasks-panel [data-task-heading]')?.textContent === 'Summarize the lease'`,
    'the running Task did not open');
  const cancelTask = `[...document.querySelectorAll('#tasks-panel button')].find(button => button.textContent.trim() === 'Cancel task')`;
  await run(`${cancelTask}.focus()`);
  assert.equal(await run(`document.activeElement === ${cancelTask}`), true, 'Cancel could not take focus');
  // Enter is what activates the focused button: that click sets the disabled state - which blurs the button - and the
  // tombstone the read applies then removes it. Neither step may leave the keyboard on the body.
  await key('keyDown', 'Enter', 'Enter', 13);
  await key('keyUp', 'Enter', 'Enter', 13);
  await wait(`${cancelTask} === undefined`, 'the cancelled Task still offers Cancel');
  assert.deepEqual(fixture.reads.cancels, [running.id], 'the keyboard did not activate Cancel');
  await wait(`document.activeElement?.dataset?.taskHeading === 'true'`,
    'focus fell to the document body when Cancel left after its own activation');
  assert.deepEqual(security, []);
});

test('a debounced Active filter that removes the focused row hands focus to the list’s own Refresh', {
  timeout: 90_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const fixture = tasksFixture({ delegated: true });
  // Three Active rows, so a title search can remove the row the keyboard is in while leaving rows behind it.
  fixture.state.active.push(
    { id: '9'.repeat(32), title: 'Archive the receipts', status: 'running', scheduled: false,
      blueprint: { id: 'review' }, createdAt: '2026-01-07T08:00:00.000Z', progress: 'Filed two years' },
    { id: 'd'.repeat(32), title: 'Reconcile the ledger', status: 'running', scheduled: false,
      blueprint: { id: 'review' }, createdAt: '2026-01-07T09:00:00.000Z', progress: 'Checked the totals' },
  );
  const { run, wait, typeSearch, security } = await tasksPage(t, fixture);
  await run(`document.querySelector('#tasks-tab').click()`);
  await wait(`${activeRows}.length === 3`, 'the Active rows did not load');
  const archive = activeRowOf('9'.repeat(32));
  await run(`${rowTitle(archive)}.focus()`);
  assert.equal(await run(`document.activeElement === ${rowTitle(archive)}`), true, 'the row title could not take focus');
  const readsBeforeFilter = fixture.reads.lists.length;
  // The filter is applied 250 ms after the last keystroke, and the list read itself never changes: only the filter's own
  // application can notice that the row the keyboard is in has just left.
  await run(typeSearch('lease'));
  await wait(`${activeRows}.length === 1`, 'the debounced Active search did not remove the focused row');
  assert.equal(await run(`${archive} === null`), true, 'the filtered-out row is still rendered');
  // The hand-off is this filter's own doing. Waiting on the degraded 5 s fallback poll would land a read that rebuilds the
  // list - and therefore an unrelated effect - so the budget here is one second, and no read may have landed at all.
  let handedOn = false;
  for (let attempt = 0; attempt < 20 && !handedOn; attempt++) {
    handedOn = await run(`document.activeElement === ${refreshButton}`);
    if (!handedOn) await sleep(50);
  }
  assert.equal(handedOn, true, 'focus fell to the document body when a debounced filter removed its row');
  assert.equal(fixture.reads.lists.length, readsBeforeFilter, 'the hand-off must not depend on a list read');
  assert.deepEqual(security, []);
});

test('a History query that changed behind the hidden pane drops the previous pages and cursor', {
  timeout: 90_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const fixture = tasksFixture({ delegated: true });
  // Six History rows, two to a page: two pages are loaded while a third still sits behind a cursor, so "the old pages
  // survived" and "the old cursor survived" are both observable afterwards.
  fixture.state.history.push(
    { id: 'e'.repeat(32), title: 'Draft the inventory list', status: 'done', scheduled: false,
      createdAt: '2026-01-05T08:00:00.000Z', outcome: 'Drafted it.' },
    { id: 'f'.repeat(32), title: 'File the tax return', status: 'failed', scheduled: false,
      createdAt: '2026-01-06T08:00:00.000Z', failure: 'The form was rejected.' },
  );
  const { run, wait, typeSearch, security } = await tasksPage(t, fixture);
  await run(`document.querySelector('#tasks-tab').click()`);
  await wait(`${activeRows}.length === 1`, 'the Active row did not load');
  await run(`${scopeButton('History')}.click()`);
  await wait(`${historyRows}.length === 2`, 'the first History page did not load');
  await run(`${loadMoreHistory}.click()`);
  await wait(`${historyRows}.length === 4`, 'Load more history did not append the second page');
  assert.equal(fixture.reads.lists.at(-1).cursor, '2');
  const readsBeforeQueryChange = fixture.reads.lists.length;
  // The owner types, then switches tab before the 250 ms debounce lands: the query changes while this pane is the one
  // nobody is looking at, so its query effect is the only place that can drop what the previous query loaded.
  await run(typeSearch('lease'));
  await run(`document.querySelector('#chat-tab').click()`);
  await sleep(400);
  assert.equal(fixture.reads.lists.length, readsBeforeQueryChange, 'a hidden pane read a list after its query changed');
  await run(`document.querySelector('#tasks-tab').click()`);
  await wait(`${historyRows}.length === 1`, 'the hidden query change did not land as its own first page');
  const historyText = await run(`document.querySelector('#tasks-panel [aria-label="Task history"]').innerText`);
  assert.equal(historyText.includes('Old report'), false, 'the previous query’s pages survived the query change');
  assert.equal(await run(`${loadMoreHistory} === undefined`), true, 'the previous query’s cursor survived the query change');
  assert.equal(fixture.reads.lists.at(-1).text, 'lease', 'the read that landed is not the new query');
  assert.deepEqual(security, []);
});

// Round three of the reviewed detail. Two verified blockers: a Cancel whose POST is slow or refused leaves the keyboard on
// the document body, and a History query that goes A -> B -> A while both first pages are still in flight hands the old
// cursor back. Both are reproduced with a held/delayed answer, because neither is visible without one.
test('a slow or refused Cancel keeps the keyboard on a connected control, and never takes focus the owner moved', {
  timeout: 90_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const fixture = tasksFixture({ delegated: true });
  const running = fixture.state.active[0];
  const { run, wait, key, security } = await tasksPage(t, fixture);
  await run(`document.querySelector('#tasks-tab').click()`);
  await wait(`${activeRows}.length === 1`, 'the Active row did not load');
  await run(`${rowTitle(`${activeRows}[0]`)}.click()`);
  await wait(`document.querySelector('#tasks-panel [data-task-heading]')?.textContent === 'Summarize the lease'`,
    'the running Task did not open');
  const cancelTask = `[...document.querySelectorAll('#tasks-panel button')].find(button => button.textContent.trim() === 'Cancel task')`;
  const heading = `document.querySelector('#tasks-panel [data-task-heading]')`;
  const active = `(() => {
    const node = document.activeElement;
    if (!node) return 'none';
    if (node === document.body) return 'body';
    if (node === document.documentElement) return 'html';
    return node.dataset.taskHeading === 'true'
      ? 'heading'
      : (node.textContent ?? '').trim() || node.getAttribute('aria-label') || node.tagName;
  })()`;

  // 1. The POST is held for 1.2 s and then refused with a 409. The disable is what blurs the activated button, so the
  //    keyboard must already be somewhere connected while it is pending - and it must still be there a third of a second
  //    later, not only at the instant of the blur.
  fixture.fail.cancel = { status: 409, delayMs: 1200 };
  await run(`${cancelTask}.focus()`);
  assert.equal(await run(`document.activeElement === ${cancelTask}`), true, 'Cancel could not take focus');
  await key('keyDown', 'Enter', 'Enter', 13);
  await key('keyUp', 'Enter', 'Enter', 13);
  for (let attempt = 0; attempt < 100 && fixture.reads.cancels.length === 0; attempt++) await sleep(25);
  assert.deepEqual(fixture.reads.cancels, [running.id], 'the keyboard did not activate Cancel');
  await wait(`Boolean(${cancelTask}?.disabled)`, 'the pending Cancel is not disabled');
  assert.equal(await run(active), 'heading',
    'a pending Cancel left the keyboard on the disabled button or the document body');
  await sleep(350);
  assert.equal(await run(active), 'heading', 'the pending Cancel dropped the keyboard while its POST was in flight');

  // 2. The refusal re-enables the same control. The deliberate target is the control the owner was on: it is back, and the
  //    keyboard goes back to it rather than being left on the heading.
  await wait(`Boolean(${cancelTask}) && !(${cancelTask}).disabled`, 'the refused Cancel never re-enabled');
  for (let attempt = 0; attempt < 40 && (await run(`document.activeElement === ${cancelTask}`)) === false; attempt++) {
    await sleep(25);
  }
  assert.equal(await run(`document.activeElement === ${cancelTask}`), true,
    'a refused Cancel left the keyboard somewhere other than the control that came back');

  // 3. The owner moves while the POST is in flight. Focus they placed themselves is theirs: the refusal must not take it
  //    back, and nothing may put it on the document body either.
  fixture.fail.cancel = { status: 409, delayMs: 900 };
  await run(`${cancelTask}.focus()`);
  await key('keyDown', 'Enter', 'Enter', 13);
  await key('keyUp', 'Enter', 'Enter', 13);
  for (let attempt = 0; attempt < 100 && fixture.reads.cancels.length === 1; attempt++) await sleep(25);
  assert.equal(fixture.reads.cancels.length, 2, 'the second Cancel was not activated');
  await wait(`Boolean(${cancelTask}?.disabled)`, 'the second pending Cancel is not disabled');
  await run(`${refreshButton}.focus()`);
  assert.equal(await run(`document.activeElement === ${refreshButton}`), true, 'the owner could not move focus to Refresh');
  await wait(`!(${cancelTask}).disabled`, 'the second refused Cancel never re-enabled');
  await sleep(200);
  assert.equal(await run(`document.activeElement === ${refreshButton}`), true,
    'a refusal took the focus the owner had deliberately moved');

  // 4. A Cancel that is accepted still ends on the heading, where the detail's tab order starts.
  await run(`document.querySelector('#tasks-tab').scrollIntoView()`);
  await run(`${cancelTask}.focus()`);
  await key('keyDown', 'Enter', 'Enter', 13);
  await key('keyUp', 'Enter', 'Enter', 13);
  await wait(`${cancelTask} === undefined`, 'the cancelled Task still offers Cancel');
  assert.deepEqual(fixture.reads.cancels, [running.id, running.id, running.id], 'the third Cancel was not the accepting one');
  await wait(`document.activeElement?.dataset?.taskHeading === 'true'`,
    'an accepted Cancel left the keyboard on the document body');
  assert.deepEqual(security, []);
});

test('a History query that returns to its own text while both first pages are held does not revive the old cursor', {
  timeout: 90_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const fixture = tasksFixture({ delegated: true });
  // Six History rows, two to a page: two pages are loaded before the query moves, so the cursor the transition invalidates
  // is a real one that would append a real, stale range.
  fixture.state.history.push(
    { id: 'e'.repeat(32), title: 'Draft the inventory list', status: 'done', scheduled: false,
      createdAt: '2026-01-05T08:00:00.000Z', outcome: 'Drafted it.' },
    { id: 'f'.repeat(32), title: 'File the tax return', status: 'failed', scheduled: false,
      createdAt: '2026-01-06T08:00:00.000Z', failure: 'The form was rejected.' },
  );
  const { command, run, wait, typeSearch, intercept, sessionId, security } = await tasksPage(t, fixture);
  await run(`document.querySelector('#tasks-tab').click()`);
  await wait(`${activeRows}.length === 1`, 'the Active row did not load');
  await run(`${scopeButton('History')}.click()`);
  await wait(`${historyRows}.length === 2`, 'the first History page did not load');
  await run(`${loadMoreHistory}.click()`);
  await wait(`${historyRows}.length === 4`, 'Load more history did not append the second page');
  assert.equal(fixture.reads.lists.at(-1).cursor, '2', 'the second page was not asked for from the cursor it extends');
  const readsBefore = fixture.reads.lists.length;

  // Every list read from here is held: the owner types one query, then clears it back to the query whose pages are loaded,
  // and neither first page has answered when the second is asked for.
  const tap = await intercept(sessionId, command, { urlPattern: '*agent-workspace/v2/tasks*', hold: 4 });
  await run(typeSearch('lease'));
  for (let attempt = 0; attempt < 100 && tap.paused.length < 1; attempt++) await sleep(25);
  assert.equal(tap.paused.length, 1, 'the changed query issued no first-page read');
  await run(typeSearch(''));
  for (let attempt = 0; attempt < 100 && tap.paused.length < 2; attempt++) await sleep(25);
  assert.equal(tap.paused.length, 2, 'the query that returned issued no first-page read of its own');

  // The pages on screen belong to the generation before both transitions. Their cursor answers a query this pane no longer
  // holds, even though the query string is the one it started with, so it is not offered - and no append is issued.
  assert.equal(await run(`${loadMoreHistory} === undefined`), true,
    'a transitioned query handed its previous generation’s cursor back to Load more history');
  assert.equal(fixture.reads.lists.length, readsBefore, 'a held transition issued a read of its own');
  assert.equal(fixture.reads.lists.filter(query => query.cursor).length, 1,
    'a stale cursor was used for another page while the new first page was in flight');

  // The fresh first page of the query on screen lands as its own first page: not appended to, and not superseded by, the
  // two pages the pane was still showing from before the transition.
  // Only the read for the query on screen is still alive: the one it superseded was aborted by the panel when the query
  // moved on, which is why releasing it is not part of this step.
  const fresh = tap.paused.at(-1);
  assert.equal(new URL(fresh.request.url).searchParams.get('text'), null,
    'the read still in flight is not the query on screen');
  await tap.release(fresh);
  await wait(`${historyRows}.length === 2`, 'the fresh first page did not replace the previous generation’s pages');
  await wait(`Boolean(${loadMoreHistory})`, 'the fresh first page did not offer its own cursor');
  // Nothing is held from here: the append below is the owner's ordinary Load more on the query on screen.
  await tap.stop();
  // A genuine append from that generation still works, and asks from the cursor the fresh page carried.
  await run(`${loadMoreHistory}.click()`);
  await wait(`${historyRows}.length === 4`, 'a current append did not extend the fresh first page');
  assert.equal(fixture.reads.lists.at(-1).cursor, '2', 'a current append did not use the fresh cursor');
  assert.equal(fixture.reads.lists.at(-1).text, undefined, 'the append asked a query the pane does not show');
  const titles = await run(`[...${historyRows}].map(row => row.innerText)`);
  assert.equal(new Set(titles).size, titles.length, 'an append repeated a row the first page already showed');
  assert.deepEqual(security, []);
});

// Round four of the reviewed detail. Three verified blockers, each one visible only while an answer is held: a Cancel in
// flight on one Task landing on the detail the owner selected next, an append that survives the query it was offered for,
// and a receipt re-reading the query that was on screen when it was pressed rather than the one on screen now.
test('a Cancel in flight on one Task lands on nothing the owner selected after it', {
  timeout: 90_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const fixture = tasksFixture({ delegated: true });
  const cancelled = fixture.state.active[0];
  // A second running Task: the detail the owner moves to while the first one's Cancel is still on its way.
  fixture.state.active.push({
    id: 'b'.repeat(32), title: 'File the receipts', status: 'running', scheduled: false,
    blueprint: { id: 'review' }, createdAt: '2026-01-08T08:00:00.000Z', progress: 'Two of nine filed',
  });
  const kept = fixture.state.active[1];
  const { command, run, wait, key, intercept, sessionId, security } = await tasksPage(t, fixture);
  await run(`document.querySelector('#tasks-tab').click()`);
  await wait(`${activeRows}.length === 2`, 'the two Active rows did not load');
  const headingIs = title => `document.querySelector('#tasks-panel [data-task-heading]')?.textContent === ${JSON.stringify(title)}`;
  const cancelTask = `[...document.querySelectorAll('#tasks-panel button')].find(button => button.textContent.trim() === 'Cancel task')`;
  const panelText = `document.querySelector('#tasks-panel').innerText`;

  // Task A is opened and its Cancel is pressed, and the POST is held: nothing about it has answered when the owner moves.
  await run(`${rowTitle(activeRowOf(cancelled.id))}.click()`);
  await wait(headingIs(cancelled.title), 'the first running Task did not open');
  const tap = await intercept(sessionId, command, { urlPattern: '*api/tasks/*/cancel*', method: 'POST', hold: 1 });
  await run(`${cancelTask}.focus()`);
  await key('keyDown', 'Enter', 'Enter', 13);
  await key('keyUp', 'Enter', 'Enter', 13);
  for (let attempt = 0; attempt < 200 && tap.paused.length === 0; attempt++) await sleep(25);
  assert.equal(tap.paused.length, 1, 'Cancel did not put a POST on the wire');
  await wait(`Boolean(${cancelTask}?.disabled)`, 'the pending Cancel is not disabled');
  await wait(`document.activeElement?.dataset?.taskHeading === 'true'`, 'the pending Cancel left the keyboard off the heading');

  // The owner moves to Task B while A's POST is still held. B is a different Task in a different detail: nothing A is
  // waiting on may be read on it - not the pending state, and not the notice that arrives later.
  await run(`${rowTitle(activeRowOf(kept.id))}.click()`);
  await wait(headingIs(kept.title), 'the second running Task did not open');
  assert.deepEqual([await run(`Boolean(${cancelTask})`), await run(`Boolean(${cancelTask}?.disabled)`)], [true, false],
    'the detail the owner moved to inherited the other Task’s pending Cancel');
  assert.equal((await run(panelText)).includes('Cancelling'), false,
    'the detail the owner moved to inherited the other Task’s pending notice');
  assert.equal(await run(`document.activeElement?.dataset?.taskHeading === 'true'`), true,
    'selecting another Task did not put the keyboard on its heading');

  // The held POST is released and the ledger accepts it: a tombstone, a receipt, and a re-read. A is gone from Active, so
  // the receipt is what the list shows - and B's detail is exactly where the owner left the keyboard.
  await tap.release(tap.paused[0]);
  await tap.stop();
  await wait(`${activeRows}.length === 1`, 'the accepted Cancel re-read no list');
  await sleep(400);
  assert.deepEqual(fixture.reads.cancels, [cancelled.id], 'the held Cancel was not the one POST the owner pressed');
  assert.equal(await run(`document.activeElement?.textContent?.trim() === 'Cancel task'`), false,
    'the receipt of another Task’s Cancel took the keyboard to this detail’s own Cancel');
  assert.equal(await run(`document.activeElement?.dataset?.taskHeading === 'true'`), true,
    'the receipt of another Task’s Cancel moved the keyboard off the detail the owner is reading');
  assert.equal((await run(panelText)).includes('Task cancelled.'), false,
    'the receipt of another Task’s Cancel was written into the detail that replaced it');
  assert.deepEqual(security, []);
});

test('a held append stops holding Load more once the History query moves on, and its completion clears nothing', {
  timeout: 90_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const fixture = tasksFixture({ delegated: true });
  // Six History rows, two to a page: the append under test is a real second page of a real query.
  fixture.state.history.push(
    { id: 'e'.repeat(32), title: 'Draft the inventory list', status: 'done', scheduled: false,
      createdAt: '2026-01-05T08:00:00.000Z', outcome: 'Drafted it.' },
    { id: 'f'.repeat(32), title: 'File the tax return', status: 'failed', scheduled: false,
      createdAt: '2026-01-06T08:00:00.000Z', failure: 'The form was rejected.' },
  );
  const { command, run, wait, intercept, sessionId, security } = await tasksPage(t, fixture);
  await run(`document.querySelector('#tasks-tab').click()`);
  await wait(`${activeRows}.length === 1`, 'the Active row did not load');
  await run(`${scopeButton('History')}.click()`);
  await wait(`${historyRows}.length === 2`, 'the first History page did not load');
  const filterSelect = name =>
    `[...document.querySelectorAll('#tasks-panel [aria-label="Task filters"] select')].find(select => select.closest('label').textContent.includes(${JSON.stringify(name)}))`;
  const setStatus = value => `(() => {
    const select = ${filterSelect('Status')};
    select.value = ${JSON.stringify(value)};
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`;
  // The control by its two states: the label is what the pane shows while an append is on its way.
  const loadMoreButton = `[...document.querySelectorAll('#tasks-panel button')].find(button => ['Load more history', 'Loading…'].includes(button.textContent.trim()))`;
  const loadMoreState = `(() => {
    const button = ${loadMoreButton};
    return button === undefined ? 'absent' : (button.disabled ? 'loading' : (button.textContent.trim() === 'Load more history' ? 'offered' : 'unlabelled'));
  })()`;

  // Every list read is held from here on: the append the owner asks for, and the first page of the query its Status
  // change asks for.
  const tap = await intercept(sessionId, command, { urlPattern: '*agent-workspace/v2/tasks*', hold: 2 });
  await run(`${loadMoreHistory}.click()`);
  for (let attempt = 0; attempt < 200 && tap.paused.length < 1; attempt++) await sleep(25);
  assert.equal(tap.paused.length, 1, 'Load more history issued no read');
  assert.equal(new URL(tap.paused[0].request.url).searchParams.get('cursor'), '2', 'the append did not ask from its cursor');
  await run(setStatus('done'));
  for (let attempt = 0; attempt < 200 && tap.paused.length < 2; attempt++) await sleep(25);
  assert.equal(tap.paused.length, 2, 'the changed Status issued no first-page read of its own');

  // The new query's own first page answers while the append for the previous transition is still unanswered. The control
  // belongs to the transition on screen: it may not sit disabled as "Loading…" behind a read nobody is waiting for.
  const stale = tap.paused[0];
  await tap.release(tap.paused[1]);
  await wait(`${historyRows}.length === 2 && ${historyRows}[1].innerText.includes('Quarterly revenue')`,
    'the new Status’ first page did not land');
  assert.match(await run(`${historyRows}[0].innerText`), /Old report/, 'the new Status’ page is not the one drawn');
  assert.equal((await run(`document.querySelector('#tasks-panel [aria-label="Task history"]').innerText`)).includes('Lease <b>draft</b>'), false,
    'the previous Status’ page is still the one drawn');
  assert.equal(await run(loadMoreState), 'offered',
    'the previous transition’s append held Load more as "Loading…" after its own query was gone');

  // A completion from an older transition must not clear the pending state of an append the owner asks for now.
  await run(`${loadMoreHistory}.click()`);
  for (let attempt = 0; attempt < 200 && tap.paused.length < 2; attempt++) await sleep(25);
  assert.equal(tap.paused.length, 2, 'the current transition’s append issued no read');
  // The append this transition's page offers, by the cursor that page carried.
  const current = tap.paused.find(params => {
    const query = new URL(params.request.url).searchParams;
    return query.get('status') === 'done' && query.get('cursor') === '2';
  });
  assert.equal(new URL(current.request.url).searchParams.get('status'), 'done',
    'the current append did not ask the query on screen');
  assert.equal(await run(loadMoreState), 'loading', 'the current append is not shown as loading');
  // The obsolete append answers now (where the browser still holds it): it may land nothing, and may not touch the state of
  // the append that replaced it.
  await tap.release(stale).catch(() => {});
  await sleep(400);
  assert.equal(await run(loadMoreState), 'loading',
    'an older append’s completion cleared the pending state of the append that replaced it');
  assert.match(await run(`${historyRows}[0].innerText`), /Old report/, 'an older append replaced the page on screen');

  // The append for the transition on screen still extends it, from the cursor that page carried, with no repeated row and
  // nothing from a status the pane is not showing.
  await tap.release(current);
  await wait(`${historyRows}.length === 3`, 'the current append did not extend the page it was offered for');
  const titles = await run(`[...${historyRows}].map(row => row.innerText)`);
  assert.equal(new Set(titles).size, titles.length, 'the append repeated a row the first page already showed');
  assert.equal((await run(`document.querySelector('#tasks-panel [aria-label="Task history"]').innerText`)).includes('Lease <b>draft</b>'), false,
    'a read for another Status was drawn into the page on screen');
  await tap.stop();
  assert.deepEqual(security, []);
});

test('a Cancel receipt re-reads the query on screen, not the one that was there when it was pressed', {
  timeout: 90_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const fixture = tasksFixture({ delegated: true });
  const cancelled = fixture.state.active[0];
  const { command, run, wait, typeSearch, intercept, sessionId, security } = await tasksPage(t, fixture);
  await run(`document.querySelector('#tasks-tab').click()`);
  await wait(`${activeRows}.length === 1`, 'the Active row did not load');
  await run(`${rowTitle(`${activeRows}[0]`)}.click()`);
  await wait(`document.querySelector('#tasks-panel [data-task-heading]')?.textContent === 'Summarize the lease'`,
    'the running Task did not open');
  const cancelTask = `[...document.querySelectorAll('#tasks-panel button')].find(button => button.textContent.trim() === 'Cancel task')`;
  const historyText = `document.querySelector('#tasks-panel [aria-label="Task history"]').innerText`;

  // The Cancel is pressed and its POST is held: the answer is accepted, and the read it triggers is the receipt.
  const tap = await intercept(sessionId, command, { urlPattern: '*api/tasks/*/cancel*', method: 'POST', hold: 1 });
  await run(`${cancelTask}.click()`);
  for (let attempt = 0; attempt < 200 && tap.paused.length === 0; attempt++) await sleep(25);
  assert.equal(tap.paused.length, 1, 'Cancel did not put a POST on the wire');

  // While it is held the owner searches History. The rows on screen are the ledger's answer to `lease`, and the query the
  // receipt must ask is that one - the query *now*, never the one captured when the button was pressed.
  await run(`${scopeButton('History')}.click()`);
  await wait(`${historyRows}.length === 2`, 'the first History page did not load');
  await run(typeSearch('lease'));
  await wait(`${historyRows}.length === 1`, 'the History search did not narrow the rows to the ledger’s own answer');
  assert.equal(fixture.reads.lists.at(-1).text, 'lease', 'the search did not reach the ledger');
  assert.match(await run(`${historyRows}[0].innerText`), /Lease <b>draft<\/b>/, 'the filtered page is not the one drawn');

  // The held POST is released and accepted. Its receipt re-reads the list - and takes the newest sequence, so a read of the
  // old query is exactly how the filtered rows would disappear.
  const readsBefore = fixture.reads.lists.length;
  await tap.release(tap.paused[0]);
  await tap.stop();
  for (let attempt = 0; attempt < 200 && fixture.reads.lists.length === readsBefore; attempt++) await sleep(25);
  assert.ok(fixture.reads.lists.length > readsBefore, 'the receipt issued no read of the list');
  assert.equal(fixture.reads.lists.at(-1).text, 'lease', 'the receipt re-read the query it was pressed under, not the one on screen');
  await sleep(400);
  assert.equal(await run(`${historyRows}.length === 1`), true,
    'the receipt overwrote the filtered rows with the unfiltered page it captured');
  assert.equal((await run(historyText)).includes('Old report'), false,
    'the receipt drew a row the ledger’s own search excludes');
  assert.deepEqual(fixture.reads.cancels, [cancelled.id], 'the receipt was not the one Cancel that was pressed');
  assert.deepEqual(security, []);
});

// The worker fixture the Inbox review checks drive: one report with a body of every commentable shape, one report with no body
// at all (the shape every item had before bodies existed), a Chat question waiting in the same queue, a resolved Chat
// question, and enough older questions that the queue scrolls on a small phone. Every body read, picture read, respond and
// detail read is recorded, so "nothing is read until it is opened" and "exactly one POST" are assertions rather than promises.
// The report every review fixture serves unless a test passes its own: the body the round's blockers are reproduced on.
const REVIEW_MARKDOWN = [
  '# Checkout review',
  '',
  'The **after** frame comes from the run.',
  '',
  '- one',
  '- two',
  '- three',
  '',
  '```js',
  'const a = 1;',
  '```',
  '',
  '```mermaid Flow',
  'flowchart LR',
  '  A --> B',
  '```',
  '',
  '![Checkout panel](captures/checkout.png)',
].join('\n');

// `markdown` overrides the rich report's body (a different tree, a long list, a diagram's neighbours); everything else about
// the fixture - the rows, the routes, the receipts - is the same, so a test can reproduce one shape without disturbing the
// queue every other test pins.
function inboxReviewFixture({ markdown: body = REVIEW_MARKDOWN } = {}) {
  const TASK = 'e'.repeat(32);
  const ids = { rich: '4'.repeat(32), old: '5'.repeat(32), ask: '7'.repeat(32) };
  const PICTURE = '9'.repeat(32);
  const CHAT_OPEN = 'a'.repeat(64);
  const CHAT_RESOLVED = 'b'.repeat(64);
  const extra = Array.from({ length: 8 }, (_, at) => `c${at}`.padEnd(64, '0'));
  const source = 'captures/checkout.png';
  const bytes = pngBytes(4, 3, [40, 120, 60]);
  // The body is what the pod answers with *now*: a test that edits the report between two reads calls `setBody`, which is
  // the one thing that makes "the report was edited after the comment was made" a real sequence instead of a guess.
  let markdown = body;
  const reads = { bodies: [], assets: [], responds: [], details: [], lists: [], inbox: 0 };
  const responded = [];
  // A test may make the respond route refuse, after a delay, without the ledger recording anything: the shape of a request
  // that may or may not have been applied, which is what the form has to survive. One refusal, then the route is normal.
  const fail = { respond: undefined };
  const openItem = (id) => !responded.some((entry) => entry.itemId === id);
  // The open Task items: the report with a body (newest) and one without. The list the pod hands the Inbox is open items only.
  const taskItems = () => [
    { id: ids.ask, taskId: TASK, taskTitle: 'Checkout review', kind: 'question', title: 'Which bin does the parcel go in?',
      createdAt: '2026-01-02T12:00:00.000Z', status: openItem(ids.ask) ? 'open' : 'answered' },
    { id: ids.rich, taskId: TASK, taskTitle: 'Checkout review', kind: 'report', title: 'Checkout comparison',
      createdAt: '2026-01-03T09:00:00.000Z', status: openItem(ids.rich) ? 'open' : 'answered' },
    { id: ids.old, taskId: TASK, taskTitle: 'Old report', kind: 'report', title: 'Old item without a body',
      createdAt: '2025-12-01T09:00:00.000Z', status: openItem(ids.old) ? 'open' : 'answered' },
  ].filter((item) => item.status === 'open');
  const questions = () => [
    { id: CHAT_RESOLVED, parentTurnId: 'turn-0', prompt: 'Already answered.', status: 'answered',
      createdAt: '2026-01-01T08:00:00.000Z', continuationTurnId: `inbox-answer-${'d'.repeat(64)}` },
    { id: CHAT_OPEN, parentTurnId: 'turn-1', prompt: 'Which room is the parcel in?', status: 'open',
      createdAt: '2026-01-02T09:00:00.000Z' },
    ...extra.map((id, at) => ({
      id, parentTurnId: `turn-${at + 2}`, prompt: `Question ${at + 1}`, status: 'open',
      createdAt: `2026-01-${String(at + 4).padStart(2, '0')}T09:00:00.000Z`,
    })),
  ];
  // A Task that is waiting on a person: the state an open Inbox item belongs to, and one the ledger's own status set has.
  const task = (status = 'waiting') => ({
    id: TASK, title: 'Checkout review', status, scheduled: false, blueprint: { id: 'review' },
    createdAt: '2026-01-01T07:00:00.000Z', updatedAt: '2026-01-03T09:00:00.000Z',
  });
  const item = (id, kind, title) => ({ id, taskId: TASK, kind, title, status: openItem(id) ? 'open' : 'answered' });
  function handler(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;
    const send = (payload, code = 200) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (req.headers['x-manolo-owner'] !== 'owner') return send({ error: 'not_found' }, 404);
    if (path === '/v1/conversations') return send({ turns: [] });
    if (path === '/v1/tasks/events') return send({ events: [] });
    if (path === '/v1/inbox') {
      reads.inbox += 1;
      return send({ questions: questions() });
    }
    if (path === '/v1/tasks/inbox') return send({ items: taskItems() });
    if (path === '/v1/workspace/counts' || path === '/v2/owner-workspace/counts') {
      const open = taskItems();
      return send({ tasks: { running: 0, paused: 1 }, inbox: { questions: questions().filter((entry) => entry.status === 'open').length, reports: open.length } });
    }
    if (path === '/v1/tasks' || path === '/v2/owner-workspace/tasks') {
      reads.lists.push(path);
      return send({ active: [task()], history: [], blueprints: ['review'] });
    }
    // The detail read is the delegated route when this relay has one, and the plain one otherwise.
    const detail = /^\/v[12]\/(?:owner-workspace\/)?tasks\/([0-9a-f]{32})$/.exec(path);
    if (detail) {
      reads.details.push(detail[1]);
      if (detail[1] !== TASK) return send({ error: 'not_found' }, 404);
      const active = openItem(ids.rich) ? item(ids.rich, 'report', 'Checkout comparison') : undefined;
      return send({
        task: { ...task(), input: 'Compare the two frames.', items: [item(ids.rich, 'report', 'Checkout comparison')],
          ...(active && { activeItem: active }), progress: [{ note: 'Read both frames.', at: '2026-01-03T09:00:00.000Z' }] },
        transcript: [{ role: 'assistant', text: 'I compared the frames.' }],
      });
    }
    // The rich body is a read of its own, under the delegated prefix: the Task is a segment and the item is the query.
    const body = /^\/v2\/owner-workspace\/inbox\/([0-9a-f]{32})\/body$/.exec(path);
    if (body) {
      const wanted = url.searchParams.get('item');
      reads.bodies.push(wanted);
      if (req.method !== 'GET') return send({ error: 'method_not_allowed' }, 405);
      if (body[1] !== TASK || wanted !== ids.rich) return send({ error: 'not_found' }, 404);
      return send({ body: { version: 1, markdown, images: [{ source, asset: PICTURE }] } });
    }
    const asset = /^\/v2\/owner-workspace\/inbox\/([0-9a-f]{32})\/assets\/([0-9a-f]{32})$/.exec(path);
    if (asset) {
      reads.assets.push(asset[2]);
      if (asset[1] !== TASK || url.searchParams.get('item') !== ids.rich || asset[2] !== PICTURE) {
        return send({ error: 'not_found' }, 404);
      }
      return send({ asset: { mime: 'image/png', width: 4, height: 3, bytes: bytes.length, data: bytes.toString('base64') } });
    }
    const respond = /^\/v1\/tasks\/([0-9a-f]{32})\/inbox\/([0-9a-f]{32})\/respond$/.exec(path);
    if (respond && req.method === 'POST') {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        reads.responds.push({ itemId: respond[2], body: payload, at: Date.now() });
        const refusal = fail.respond;
        if (refusal) {
          fail.respond = undefined;
          setTimeout(() => send({ error: 'unavailable' }, refusal.status ?? 503), refusal.delayMs ?? 0);
          return;
        }
        responded.push({ itemId: respond[2] });
        send({ itemId: respond[2], taskId: respond[1], status: payload.decline === true ? 'declined' : 'answered', taskStatus: 'queued' });
      });
      return undefined;
    }
    return send({ error: 'not_found' }, 404);
  }
  return {
    TASK, ids, PICTURE, source, reads, handler, questions, taskItems, responded, fail,
    setBody: (next) => {
      markdown = next;
    },
  };
}

// What one line of a comment card says: its numbered place and the passage it quotes.
const commentLines = `[...document.querySelectorAll('#inbox-panel [data-comment] [data-comment-place]')].map(node => node.textContent)`;

async function inboxBrowser(t, fixture, viewport = { width: 1200, height: 1000 }, { failRenderer = false } = {}) {
  const { base } = await startRelay(t, { dir: builtDir, workerRoute: fixture.handler, relayEnv: { MANOLO_WORK_SESSION_AGENT: 'primary' } });
  const { command, run, security, requests, intercept, sessionId } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Emulation.setDeviceMetricsOverride', { ...viewport, deviceScaleFactor: 1, mobile: false });
  // A page whose Markdown renderer never arrives: the vendor script is intercepted *before* the first panel can ask for it,
  // and failed once it does. Everything else about the fixture is unchanged.
  const rendererTap = failRenderer ? await intercept(sessionId, command, { urlPattern: '*markdown-it.min.js*', hold: 1 }) : undefined;
  await command('Page.navigate', { url: `${base}/` });
  const wait = async (js, label) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await run(js)) return;
      await sleep(50);
    }
    assert.fail(label);
  };
  const press = (scope, label) =>
    `[...${scope}.querySelectorAll('button')].find(button => button.textContent.trim() === ${JSON.stringify(label)}).click()`;
  const type = (selector, text) => `(() => {
    const field = ${selector};
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setValue.call(field, ${JSON.stringify(text)});
    field.dispatchEvent(new Event('input', { bubbles: true }));
    return field.value;
  })()`;
  // A selection inside one block, from its own text node: what a person's drag produces, in the unit an anchor measures.
  const select = (element, from, to) => `(() => {
    const node = ${element};
    const range = document.createRange();
    range.setStart(node.firstChild, ${from});
    range.setEnd(node.firstChild, ${to});
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
    return selection.toString();
  })()`;
  // A real key, dispatched by the browser to whatever has the focus: the platform's own Enter, Tab, arrows and Escape.
  const key = async (name) => {
    const codes = { Enter: 13, Tab: 9, Escape: 27, ArrowDown: 40, ArrowUp: 38 };
    const base = { key: name, code: name, windowsVirtualKeyCode: codes[name], nativeVirtualKeyCode: codes[name] };
    // Tab is the browser's own focus traversal, not a key the page handles: it has to reach the browser as a raw key press,
    // which is what a person's Tab is. A synthesised `keyDown` with a text payload never moves the focus.
    const type = name === 'Tab' ? 'rawKeyDown' : 'keyDown';
    await command('Input.dispatchKeyEvent', { type, ...base, ...(name === 'Enter' && { text: '\r' }) });
    await command('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  };
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'workspace did not load');
  await run(`document.querySelector('#inbox-tab').click()`);
  if (rendererTap) {
    const requested = await rendererTap.next();
    await rendererTap.release(requested, { fail: true });
    await rendererTap.stop();
  }
  await wait(`Boolean(document.querySelector('#inbox-panel [data-queue-row]'))`, 'the Inbox queue did not load');
  return { base, command, run, security, requests, wait, press, type, select, key, intercept, sessionId };
}

test('the Inbox is a queue with a reading pane, and a report is commented on where it is read', {
  timeout: 150_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async (t) => {
  const fixture = inboxReviewFixture();
  const { command, run, security, requests, wait, press, type, select, key } = await inboxBrowser(t, fixture);
  const rows = `[...document.querySelectorAll('#inbox-panel [data-queue-row]')]`;
  const reader = `document.querySelector('#inbox-panel [data-reader-item]')`;
  const adds = `[...document.querySelectorAll('#inbox-panel [data-comment-add]')]`;
  const comments = `document.querySelectorAll('#inbox-panel [data-comment]')`;

  // 1. One queue: unanswered rows first and oldest first, the kind as a chip, the selected row marked, the resolved rows in a
  //    group that starts collapsed. The oldest unanswered row is what the queue selects on its own.
  assert.deepEqual(await run(`${rows}.slice(0, 4).map(row => row.dataset.queueRow)`),
    [`task:${fixture.ids.old}`, `chat:${fixture.questions()[1].id}`, `task:${fixture.ids.ask}`, `task:${fixture.ids.rich}`]);
  assert.equal(await run(`${rows}.length`), 13, 'twelve open rows and the one resolved row in its group');
  assert.deepEqual(await run(`${rows}.slice(0, 4).map(row => row.querySelector('[data-kind-chip]').textContent)`),
    ['Task report', 'Chat question', 'Task question', 'Task report']);
  assert.deepEqual(await run(`${rows}.map(row => row.getAttribute('aria-current')).filter(Boolean)`), ['true'],
    'exactly one row is current');
  assert.equal(await run(`${rows}[0].getAttribute('aria-current')`), 'true', 'and it is the oldest unanswered row');
  assert.equal(await run(`document.querySelector('#inbox-panel [data-resolved] summary').textContent.trim()`), 'Resolved (1)');
  assert.equal(await run(`document.querySelector('#inbox-panel [data-resolved]').open`), false);
  // Only the selected row costs a body read, and the item without a body says so rather than drawing a blank.
  assert.deepEqual(fixture.reads.bodies, [fixture.ids.old]);
  await wait(`Boolean(${reader}.querySelector('[data-inbox-body-failed]'))`, 'the old item showed no missing-body notice');

  // 2. Selecting the report reads its own body, once, and draws it with its picture and its diagram.
  await run(`document.querySelector('[data-queue-row="task:${fixture.ids.rich}"]').click()`);
  await wait(`${reader}.dataset.readerItem === 'task:${fixture.ids.rich}' && Boolean(${reader}.querySelector('[data-inbox-body]'))`,
    'the report did not open in the reading pane');
  assert.deepEqual(fixture.reads.bodies, [fixture.ids.old, fixture.ids.rich]);
  assert.equal(await run(`document.querySelector('[data-queue-row="task:${fixture.ids.rich}"]').getAttribute('aria-current')`), 'true');
  await wait(`Boolean(${reader}.querySelector('svg[role="img"]'))`, 'the report’s diagram did not render');
  await wait(`Boolean(${reader}.querySelector('canvas'))`, 'the report’s picture did not paint');
  // The body is still inert, and the rail is outside it: one control per commentable block, never a control inside the HTML.
  assert.equal(await run(`Boolean(${reader}.querySelector('[data-inbox-body] a, [data-inbox-body] img, [data-inbox-body] button, [data-inbox-body] textarea, [data-inbox-body] input'))`), false);
  // Nothing to send is not a decision: Submit is disabled before a single comment exists, so an empty review can never be
  // posted (and can never be posted as a decline).
  assert.equal(await run(`[...document.querySelectorAll('#inbox-panel [data-decision-bar] button')]
    .find(button => button.textContent.trim() === 'Submit review').disabled`), true,
  'Submit review is disabled with nothing to send');
  assert.equal(await run(`${adds}.length`),
    await run(`document.querySelectorAll('#inbox-panel [data-reader-item] [data-review-block]').length`),
    'one rail control per commentable block');
  assert.equal(await run(`document.querySelector('#inbox-panel [data-inbox-body] [data-comment-add]') === null`), true);
  assert.deepEqual(security, []);

  // 3. The rail is reachable from the keyboard and the composer opens at the block: Tab from the row's own controls lands on
  //    the first rail control, arrows walk the blocks, Enter opens, Escape cancels and puts the focus back on the control it
  //    came from. Nothing posts while a comment is being written.
  await run(`document.querySelector('#inbox-panel [data-open-task]').focus()`);
  assert.equal(await run(`document.activeElement.hasAttribute('data-open-task')`), true, 'the Task name is where Tab starts');
  // Tab walks the reader's own controls to the rail: the report's diagram keeps a focusable source disclosure inside the
  // body, so the rail is reached by Tab rather than being the very next stop - and it is reached, in block order.
  const stops = [];
  for (let attempt = 0; attempt < 12 && stops.at(-1) !== 'body:0'; attempt += 1) {
    await key('Tab');
    stops.push(await run(`document.activeElement.dataset.commentAdd ?? document.activeElement.tagName`));
  }
  assert.equal(stops.at(-1), 'body:0', `Tab did not reach the first rail control (stopped at ${stops.join(' > ')})`);
  assert.ok(stops.length > 1, 'the rail is reached after the reader\u2019s own controls, not before them');
  await run(`document.querySelector('#inbox-panel [data-comment-add="body:0"]').focus()`);
  await key('ArrowDown');
  const second = await run(`document.activeElement.dataset.commentAdd`);
  assert.equal(second, 'body:1', 'the arrow keys walk the rail one block at a time');
  await key('Enter');
  await wait(`Boolean(document.querySelector('#inbox-panel [data-composer="body:1"]'))`, 'Enter did not open the composer');
  assert.equal(await run(`Boolean(${reader}.querySelector('[data-inbox-body] textarea'))`), false, 'the composer is outside the body');
  assert.equal(await run(`document.activeElement.tagName`), 'TEXTAREA', 'the composer starts in its own field');
  await key('Escape');
  await wait(`document.querySelector('#inbox-panel [data-composer]') === null`, 'Escape did not close the composer');
  assert.equal(await run(`document.activeElement.dataset.commentAdd`), 'body:1', 'Escape put the focus back on the rail control');
  await run(`document.querySelector('#inbox-panel [data-comment-add="body:1"]').click()`);
  await wait(`Boolean(document.querySelector('#inbox-panel [data-composer="body:1"] textarea'))`, 'the composer did not open');
  assert.equal(await run(`document.querySelector('#inbox-panel [data-composer-save]').disabled`), true,
    'a whole-block comment with nothing written is not a comment');
  await run(type(`document.querySelector('#inbox-panel [data-composer="body:1"] textarea')`, 'Say which frame.'));
  await command('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 2 });
  await command('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 2 });
  await wait(`${comments}.length === 1`, 'the comment was not saved with the keyboard');
  assert.match(await run(commentLines + '[0]'), /\u00b6 1/);
  assert.deepEqual(fixture.reads.responds, [], 'writing a comment posts nothing');

  // 4. A selected passage is what the comment quotes: the rail control of the block it was made in turns the selection into an
  //    anchored comment, and the card says which paragraph it is on.
  const paragraph = `${reader}.querySelector('[data-review-block="body:1"]')`;
  assert.equal(await run(select(`${paragraph}.querySelector('strong')`, 0, 5)), 'after');
  await wait(`Boolean(document.querySelector('#inbox-panel [data-comment-add="body:1"]'))`, 'the rail control for the paragraph');
  await run(`document.querySelector('#inbox-panel [data-comment-add="body:1"]').click()`);
  await wait(`Boolean(document.querySelector('#inbox-panel [data-composer="body:1"]'))`, 'the composer did not open for the selection');
  assert.match(await run(`document.querySelector('#inbox-panel [data-composer="body:1"]').innerText`), /\u201cafter\u201d/);
  await run(type(`document.querySelector('#inbox-panel [data-composer="body:1"] textarea')`, 'Which frame is this?'));
  await run(`document.querySelector('#inbox-panel [data-composer-save]').click()`);
  await wait(`${comments}.length === 2`, 'the selection comment was not added');
  assert.match(await run(commentLines + '[1]'), /\u201cafter\u201d\s*\(\u00b6 1\)/);

  // 5. A selection over several sibling list items is one place, not several: the rail control of the first item comments on
  //    the three lines together, and the composed place names the list.
  const items = `${reader}.querySelectorAll('[data-review-block="body:2"], [data-review-block="body:3"], [data-review-block="body:4"]')`;
  assert.match(await run(`(() => {
    const items = ${items};
    const range = document.createRange();
    range.setStart(items[0].firstChild, 0);
    range.setEnd(items[2].firstChild, 5);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
    return selection.toString();
  })()`), /one[\s\S]*three/, 'the selection covers the three items');
  await wait(`Boolean(document.querySelector('#inbox-panel [data-comment-add="body:2"]'))`, 'the rail control for the list');
  await run(`document.querySelector('#inbox-panel [data-comment-add="body:2"]').click()`);
  await wait(`Boolean(document.querySelector('#inbox-panel [data-composer="body:2"]'))`, 'the range composer did not open');
  await run(type(`document.querySelector('#inbox-panel [data-composer="body:2"] textarea')`, 'Merge these three.'));
  await run(`document.querySelector('#inbox-panel [data-composer-save]').click()`);
  await wait(`${comments}.length === 3`, 'the range comment was not added');
  assert.match(await run(commentLines + '[2]'), /items 1\u20133 of the \u201cCheckout review\u201d list/);
  assert.deepEqual(await run(`[...${comments}].map(card => card.dataset.commentState)`), ['exact', 'exact', 'exact']);
  assert.deepEqual(fixture.reads.responds, [], 'three comments, still nothing posted');

  // 6. A whole picture is one control of its own, quoting the label the owner can see.
  await wait(`Boolean(document.querySelector('#inbox-panel [data-comment-add="body:image:0"]'))`, 'the rail control for the picture');
  await run(`document.querySelector('#inbox-panel [data-comment-add="body:image:0"]').click()`);
  await wait(`Boolean(document.querySelector('#inbox-panel [data-composer="body:image:0"]'))`, 'the picture composer did not open');
  assert.match(await run(`document.querySelector('#inbox-panel [data-composer="body:image:0"]').innerText`), /Checkout panel/);
  await run(type(`document.querySelector('#inbox-panel [data-composer="body:image:0"] textarea')`, 'Crop this to the panel.'));
  await run(`document.querySelector('#inbox-panel [data-composer-save]').click()`);
  await wait(`${comments}.length === 4`, 'the picture comment was not added');
  assert.match(await run(commentLines + '[3]'), /the picture \u201cCheckout panel\u201d/);

  // 7. Editing and deleting are part of the draft, not of a request: the same comment keeps its id while it is rewritten, and
  //    deleting one leaves the others alone. Both are recorded in the shared draft, so the count is still four minus one.
  await run(`document.querySelector('[data-comment-edit="2"]').click()`);
  await wait(`Boolean(document.querySelector('[data-comment-edit-text="2"]'))`, 'editing did not open in place');
  // The editor is where the keyboard goes, and Escape hands it back to the control the editor replaced: a control that
  // vanishes under a press must not leave the focus on the document body.
  assert.equal(await run(`document.activeElement.dataset.commentEditText`), '2', 'the edit field takes the focus');
  await key('Escape');
  await wait(`!document.querySelector('[data-comment-edit-text="2"]')`, 'Escape did not close the editor');
  assert.equal(await run(`document.activeElement.dataset.commentEdit`), '2', 'Escape put the focus back on Edit');
  await run(`document.querySelector('[data-comment-edit="2"]').click()`);
  await wait(`Boolean(document.querySelector('[data-comment-edit-text="2"]'))`, 'editing did not reopen in place');
  await run(type(`document.querySelector('[data-comment-edit-text="2"]')`, 'Which of the two frames?'));
  await run(`document.querySelector('[data-comment-save="2"]').click()`);
  await wait(`${comments}.length === 4 && !document.querySelector('[data-comment-edit-text="2"]')`, 'the edit did not save');
  assert.equal(await run(`document.querySelector('[data-comment-text="2"]').textContent.trim()`), 'Which of the two frames?');
  await run(`document.querySelector('[data-comment-delete="1"]').click()`);
  await wait(`${comments}.length === 3`, 'the delete did not remove exactly one comment');
  assert.deepEqual(await run(`[...${comments}].map(card => card.dataset.comment)`), ['2', '3', '4']);
  assert.deepEqual(fixture.reads.responds, [], 'editing and deleting post nothing');

  // 8. A comment is a place in the report's own tree, not a position on screen: at a phone width, and after a resize back, the
  //    same cards are still exact and still name the same places.
  const before = await run(commentLines);
  await command('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  await sleep(300);
  assert.deepEqual(await run(commentLines), before, 'the places moved with the viewport');
  assert.deepEqual(await run(`[...${comments}].map(card => card.dataset.commentState)`), ['exact', 'exact', 'exact']);
  assert.deepEqual(await run(`${adds}.map(button => Math.round(button.getBoundingClientRect().width)).filter(width => width < 44)`), [],
    'every rail control is at least 44 px wide on a phone');
  // No control may sit under another: a picture is drawn inside the paragraph that holds it, so the two rectangles start at
  // the same place, and before the rail stacked its controls the picture's 44 px button covered its paragraph's and the
  // paragraph could not be commented on at all. Every control owns its own band, and its centre hits itself.
  assert.deepEqual(await run(`(() => {
    const boxes = ${adds}.map(button => button.getBoundingClientRect());
    return boxes.filter((box, at) => at > 0 && box.top < boxes[at - 1].bottom - 0.5).length;
  })()`), 0, 'two rail controls overlap at 390 px');
  assert.deepEqual(await run(`(() => {
    const pairs = [...${adds}].map(button => {
      button.scrollIntoView({ block: 'center' });
      const box = button.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return { id: button.dataset.commentAdd, own: hit === button || button.contains(hit) };
    });
    return pairs.filter(pair => !pair.own).map(pair => pair.id);
  })()`), [], 'a rail control is covered by another element at 390 px');
  // The one pair the review named: the standalone picture and the paragraph that holds it.
  const pictureHit = await run(`(() => {
    const picture = document.querySelector('#inbox-panel [data-review-block^="body:image:"]');
    const paragraph = picture.parentElement.closest('[data-review-block]');
    const add = id => document.querySelector(\`#inbox-panel [data-comment-add="\${id}"]\`);
    const pictureButton = add(picture.dataset.reviewBlock);
    const paragraphButton = add(paragraph.dataset.reviewBlock);
    paragraphButton.scrollIntoView({ block: 'center' });
    const own = button => {
      const box = button.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return hit === button || button.contains(hit);
    };
    return {
      picture: own(pictureButton), paragraph: own(paragraphButton),
      gap: Math.round(pictureButton.getBoundingClientRect().top - paragraphButton.getBoundingClientRect().top),
    };
  })()`);
  assert.deepEqual(pictureHit, { picture: true, paragraph: true, gap: 44 },
    'the picture\u2019s control and its paragraph\u2019s control are both pressable, one under the other');
  await run(`document.querySelector('#inbox-panel [data-reader-pane]').scrollTop = 0`);
  assert.equal(await run(`document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1`), true,
    'the review does not scroll sideways on a phone');
  await command('Emulation.setDeviceMetricsOverride', { width: 1200, height: 1000, deviceScaleFactor: 1, mobile: false });
  await sleep(300);
  assert.deepEqual(await run(commentLines), before, 'the places moved with the resize');

  // 9. Decline with comments is refused, and Submit is the one way to send: clicked twice in the same tick it still leaves
  //    exactly one POST, carrying one `{ answer }` and no note objects.
  await run(press(`document.querySelector('#inbox-panel [data-decision-bar]')`, 'Decline'));
  await wait(`[...document.querySelectorAll('#inbox-panel [role="status"]')].some(node => /comments/i.test(node.textContent))`,
    'declining with comments was not refused in words');
  assert.deepEqual(fixture.reads.responds, []);
  await run(`(() => {
    const submit = [...document.querySelectorAll('#inbox-panel [data-decision-bar] button')]
      .find(button => button.textContent.trim() === 'Submit review');
    submit.click();
    submit.click();
    return true;
  })()`);
  for (let attempt = 0; attempt < 200 && fixture.reads.responds.length === 0; attempt += 1) await sleep(25);
  await sleep(300);
  assert.equal(fixture.reads.responds.length, 1, 'Submit review must post exactly once');
  const sent = fixture.reads.responds[0];
  assert.equal(sent.itemId, fixture.ids.rich);
  assert.deepEqual(Object.keys(sent.body), ['answer'], 'the route carries one answer and no comment objects');
  assert.match(sent.body.answer, /Notes on this report:/);
  assert.match(sent.body.answer, /1\. \u201cafter\u201d \(\u00b6 1\)\n   Which of the two frames\?/);
  assert.match(sent.body.answer, /2\. \u201cone two three\u201d \(items 1\u20133 of the \u201cCheckout review\u201d list\)/);
  assert.match(sent.body.answer, /3\. \u201cCheckout panel\u201d \(the picture \u201cCheckout panel\u201d\)/);
  await wait(`document.querySelector('[data-queue-row="task:${fixture.ids.rich}"]') === null`, 'the answered row did not leave the queue');
  assert.deepEqual(security, []);
  // A recorded response is not sent again: the row is gone and no second POST was made by any later render.
  await sleep(500);
  assert.equal(fixture.reads.responds.length, 1);
  assert.deepEqual(requests.filter((entry) => entry.method === 'POST' && entry.url.includes('/respond')).length, 1);
});

test('the narrow Inbox is two screens: a full-width queue, and a reader whose way back restores the row', {
  timeout: 120_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async (t) => {
  const fixture = inboxReviewFixture();
  const { run, wait } = await inboxBrowser(t, fixture, { width: 390, height: 560 });
  const queue = `document.querySelector('#inbox-panel [data-inbox-queue]')`;
  const readerPane = `document.querySelector('#inbox-panel [data-reader-pane]')`;

  // 1. A phone opens on the queue alone: no reading pane, no selection, the full width.
  assert.equal(await run(`document.querySelector('#inbox-panel [data-inbox-reader]').dataset.layout`), 'narrow');
  assert.equal(await run(`${readerPane} === null`), true);
  assert.equal(await run(`${queue}.getBoundingClientRect().width >= document.documentElement.clientWidth - 40`), true,
    'the queue is full width on a phone');
  assert.equal(await run(`document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1`), true);
  // The queue scrolls: enough rows to need it, and a position lost and found again.
  const scrollable = await run(`${queue}.scrollHeight > ${queue}.clientHeight + 20`);
  assert.equal(scrollable, true, 'the fixture queue is long enough to scroll on this viewport');
  await run(`${queue}.scrollTop = 120`);
  const savedScroll = await run(`${queue}.scrollTop`);
  assert.ok(savedScroll > 0);

  // 2. Opening a row is a screen change: the reader takes over, its first focusable control is the way back, and selecting
  //    costs no read of the list.
  const inboxReads = fixture.reads.bodies.length;
  await run(`document.querySelector('[data-queue-row="task:${fixture.ids.rich}"]').click()`);
  await wait(`Boolean(${readerPane}) && Boolean(document.querySelector('#inbox-panel [data-queue-back]'))`, 'the reader did not take over');
  assert.equal(await run(`${queue} === null`), true, 'the queue is replaced by the reader on a phone');
  assert.equal(await run(`document.activeElement.hasAttribute('data-queue-back')`), true, 'the focus is on “Queue”');
  assert.equal(await run(`document.querySelectorAll('#inbox-panel [data-reader-item]').length`), 1);
  // The pane can take focus before the relay receives the body request. The measured rail needs the returned Markdown.
  await wait(`Boolean(document.querySelector('#inbox-panel [data-comment-add="body:2"]'))`, 'the rail was not measured');
  assert.deepEqual(fixture.reads.bodies.slice(inboxReads), [fixture.ids.rich], 'only the selected item’s body is read');

  // 3. The composer fits a phone: it opens under its block, with the rail control at a touch size.
  await run(`document.querySelector('#inbox-panel [data-comment-add="body:2"]').click()`);
  await wait(`Boolean(document.querySelector('#inbox-panel [data-composer="body:2"]'))`, 'the composer did not open on a phone');
  assert.equal(await run(`document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1`), true,
    'the composer does not make the page scroll sideways');
  const composerBox = await run(`(() => {
    const box = document.querySelector('#inbox-panel [data-composer="body:2"]').getBoundingClientRect();
    return { left: box.left, right: box.right, width: window.innerWidth };
  })()`);
  assert.ok(composerBox.left >= 0 && composerBox.right <= composerBox.width + 1, 'the composer is inside the viewport');
  await run(`document.querySelector('#inbox-panel [data-composer-cancel]').click()`);
  await wait(`document.querySelector('#inbox-panel [data-composer]') === null`, 'Cancel did not close the composer');

  // 4. Coming back restores the queue where it was left: the same scroll position and the focus on the row that was pressed.
  await run(`document.querySelector('#inbox-panel [data-queue-back]').click()`);
  await wait(`Boolean(${queue})`, 'the queue did not come back');
  assert.equal(await run(`${queue}.scrollTop`), savedScroll, 'the queue scroll position was not restored');
  assert.equal(await run(`document.activeElement.dataset.queueRow`), `task:${fixture.ids.rich}`, 'the focus did not return to the row');
  // A row opens again with one press, and Escape is the same way back when nothing is being written.
  await run(`document.querySelector('[data-queue-row="task:${fixture.ids.old}"]').click()`);
  await wait(`Boolean(${readerPane})`, 'the second row did not open');
  await run(`document.activeElement.blur()`);
  await run(`${readerPane}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await wait(`Boolean(${queue})`, 'Escape did not return to the queue');

  // 5. A resolved row is collapsed, not sealed: the group starts closed, and a row inside it opens in the same reader. An
  //    item the owner already answered is exactly the text a person comes back for.
  const resolvedKey = `chat:${fixture.questions()[0].id}`;
  assert.equal(await run(`document.querySelector('#inbox-panel [data-resolved]').open`), false, 'the resolved group starts collapsed');
  await run(`document.querySelector('#inbox-panel [data-resolved] summary').click()`);
  await wait(`document.querySelector('#inbox-panel [data-resolved]').open`, 'the resolved group did not open');
  assert.equal(await run(`Boolean(document.querySelector('[data-queue-row="${resolvedKey}"]'))`), true, 'the resolved row is in its group');
  await run(`document.querySelector('[data-queue-row="${resolvedKey}"]').click()`);
  await wait(`${readerPane}?.querySelector('[data-reader-item]')?.dataset.readerItem === '${resolvedKey}'`,
    'a resolved row did not open in the reader');
  assert.equal(await run(`document.querySelector('#inbox-panel [data-reader-item] h2').textContent`), 'Already answered.');
  assert.match(await run(`document.querySelector('#inbox-panel [data-reader-item]').innerText`), /Answered/,
    'the resolved row says how it was resolved');
  assert.equal(await run(`Boolean(document.querySelector('#inbox-panel [data-reader-item] form'))`), false,
    'a resolved row offers no answer form');
  assert.equal(await run(`document.activeElement.hasAttribute('data-queue-back')`), true, 'the reader still opens on its way back');
  // Back to the queue, and the group is where the owner left it.
  await run(`document.querySelector('#inbox-panel [data-queue-back]').click()`);
  await wait(`Boolean(${queue})`, 'the queue did not come back from a resolved row');
  assert.equal(await run(`document.activeElement.dataset.queueRow`), resolvedKey, 'the focus returned to the resolved row');
  assert.equal(await run(`document.querySelector('#inbox-panel [data-resolved]').open`), true, 'the group stays open');
});

// The Task detail draws a report as a card and keeps the shared review one press away: every check that reviews a report
// there opens it the same way, so the press is spelled once.
const reportReviewToggle = `[...document.querySelectorAll('#tasks-panel [data-report-card] button')]
  .find(button => button.textContent.trim() === 'Read and review it here')`;
async function openReportInDetail({ run, wait }) {
  await wait(`Boolean(document.querySelector('#tasks-panel [data-report-card]'))`, 'the report card did not render');
  await run(`(${reportReviewToggle}).click()`);
}

test('the Task detail hosts the same review surface, and one submit closes it in both places', {
  timeout: 150_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async (t) => {
  const fixture = inboxReviewFixture();
  const { run, wait, press, type, select } = await inboxBrowser(t, fixture);
  const comments = `document.querySelectorAll('#inbox-panel [data-comment]')`;

  // 1. A comment written in the Inbox is the same comment in the Task detail: one draft, keyed by the item.
  await run(`document.querySelector('[data-queue-row="task:${fixture.ids.rich}"]').click()`);
  await wait(`Boolean(document.querySelector('#inbox-panel [data-reader-item] [data-inbox-body]'))`, 'the report did not open');
  await run(select(`document.querySelector('#inbox-panel [data-review-block="body:1"]').querySelector('strong')`, 0, 5));
  await wait(`Boolean(document.querySelector('#inbox-panel [data-comment-add="body:1"]'))`, 'the rail control for the paragraph');
  await run(`document.querySelector('#inbox-panel [data-comment-add="body:1"]').click()`);
  await wait(`Boolean(document.querySelector('#inbox-panel [data-composer="body:1"]'))`, 'the composer did not open');
  await run(type(`document.querySelector('#inbox-panel [data-composer="body:1"] textarea')`, 'Name the frame.'));
  await run(`document.querySelector('#inbox-panel [data-composer-save]').click()`);
  await wait(`${comments}.length === 1`, 'the comment was not added');
  await wait(`document.querySelector('#inbox-panel [data-comment]').dataset.commentState === 'exact'`, 'the comment never anchored');
  const composedInInbox = await run(`document.querySelector('#inbox-panel [data-comment] [data-comment-place]').textContent`);

  // 2. Opening the Task from the reader shows the same surface in its detail variant: the same comment, the same place, and
  //    the same rail outside the same inert body.
  await run(`document.querySelector('#inbox-panel [data-open-task="${fixture.TASK}"]').click()`);
  await openReportInDetail({ run, wait });
  await wait(`Boolean(document.querySelector('#tasks-panel [data-review-surface="detail"]'))`, 'the Task detail did not host the review');
  // The detail reads the same body for itself, so its comment is exact once its own blocks are measured - and its place is the
  // place the Inbox showed, because a place is a position in the report and not a position in a window.
  await wait(`document.querySelector('#tasks-panel [data-comment]')?.dataset.commentState === 'exact'`,
    'the detail never anchored the shared comment');
  assert.equal(await run(`document.querySelector('#tasks-panel [data-comment] [data-comment-place]').textContent`), composedInInbox);
  assert.equal(await run(`document.querySelectorAll('#tasks-panel [data-comment]').length`), 1);
  assert.equal(await run(`document.querySelector('#tasks-panel [data-decision-bar] textarea').value`), '');
  // The detail's own parts are untouched: the title, the progress notes and the transcript.
  // The redesign renders the list before the detail in the same pane, so the detail's own title is named by its heading
  // attribute rather than by being the pane's first `h2`.
  assert.match(await run(`document.querySelector('#tasks-panel [data-task-heading]').textContent`), /Checkout review/);
  assert.match(await run(`document.querySelector('#tasks-panel').innerText`), /Progress/);
  // The redesign keeps the transcript inside the one Execution disclosure (the design's single expandable summary), so the
  // detail still shows it once that disclosure is opened - and opening it is the one read it takes.
  await run(`document.querySelector('#tasks-panel details[data-execution] > summary').click()`);
  await wait(`document.querySelector('#tasks-panel').innerText.includes('I compared the frames.')`,
    'the detail lost the Task transcript');

  // 3. One more comment, written in the detail, joins the same review: the Inbox would show two.
  await wait(`Boolean(document.querySelector('#tasks-panel [data-comment-add="body:2"]'))`, 'the detail rail control for the list');
  await run(`document.querySelector('#tasks-panel [data-comment-add="body:2"]').click()`);
  await wait(`Boolean(document.querySelector('#tasks-panel [data-composer="body:2"]'))`, 'the detail composer did not open');
  await run(type(`document.querySelector('#tasks-panel [data-composer="body:2"] textarea')`, 'Merge these.'));
  await run(`document.querySelector('#tasks-panel [data-composer-save]').click()`);
  await wait(`document.querySelectorAll('#tasks-panel [data-comment]').length === 2`, 'the second comment was not added');

  // 4. Submitting from the detail posts once and closes the item in both surfaces.
  assert.equal(await run(`(() => {
    const submit = [...document.querySelectorAll('#tasks-panel [data-decision-bar] button')]
      .find(button => button.textContent.trim() === 'Submit review');
    submit.click();
    submit.click();
    return true;
  })()`), true);
  for (let attempt = 0; attempt < 200 && fixture.reads.responds.length === 0; attempt += 1) await sleep(25);
  await sleep(500);
  assert.equal(fixture.reads.responds.length, 1, 'exactly one POST from the detail');
  assert.match(fixture.reads.responds[0].body.answer, /Notes on this report:/);
  assert.match(fixture.reads.responds[0].body.answer, /1\. \u201cafter\u201d \(\u00b6 1\)/);
  assert.match(fixture.reads.responds[0].body.answer, /2\. \u201cone\u201d \(item 1 of the \u201cCheckout review\u201d list\)/);
  // The item is closed, so the detail has no decision left to offer and the shared surface is gone with it.
  await wait(`document.querySelector('#tasks-panel [data-review-surface]') === null`, 'the detail still offered the closed review');
  // The Inbox now lists the item as closed: it is not a queue row any more, and its draft was forgotten with it.
  await run(`document.querySelector('#inbox-tab').click()`);
  await wait(`Boolean(document.querySelector('#inbox-panel [data-queue-row]'))`, 'the Inbox did not come back');
  // The retained panel reads on demand: one press of Refresh is the read that takes the closed item out of the queue.
  await run(`document.querySelector('#inbox-panel button[aria-label="Refresh inbox"]').click()`);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await run(`document.querySelector('[data-queue-row="task:${fixture.ids.rich}"]') === null`)) break;
    await sleep(50);
  }
  assert.equal(await run(`document.querySelector('[data-queue-row="task:${fixture.ids.rich}"]') === null`), true,
    'the answered item is no longer an open row');
  assert.equal(await run(`document.querySelector('#inbox-panel [data-comment]') === null`), true,
    'a recorded review is not offered as a draft against the next item');
  assert.equal(fixture.reads.responds.length, 1, 'nothing posted a second time');
});

test('a Task question in the reader is answered through the same item route, once', {
  timeout: 120_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async (t) => {
  const fixture = inboxReviewFixture();
  const { run, wait, type } = await inboxBrowser(t, fixture);

  // The row is a Task question: opening it shows the item's own form in the reading pane, not a review.
  await run(`document.querySelector('[data-queue-row="task:${fixture.ids.ask}"]').click()`);
  await wait(`Boolean(document.querySelector('#inbox-panel [data-reader-item] textarea'))`, 'the question did not open with its form');
  assert.equal(await run(`document.querySelector('#inbox-panel [data-comment-add]') === null`), true,
    'a question is not a report: there is nothing to comment on');
  assert.equal(await run(`[...document.querySelectorAll('#inbox-panel [data-reader-item] form button')]
    .some(button => button.textContent.trim() === 'Send answer')`), true);
  await run(type(`document.querySelector('#inbox-panel [data-reader-item] textarea')`, 'The green one.'));
  await run(`(() => {
    const send = [...document.querySelectorAll('#inbox-panel [data-reader-item] form button')]
      .find(button => button.textContent.trim() === 'Send answer');
    send.click();
    send.click();
    return true;
  })()`);
  for (let attempt = 0; attempt < 200 && fixture.reads.responds.length === 0; attempt += 1) await sleep(25);
  await sleep(300);
  assert.equal(fixture.reads.responds.length, 1, 'exactly one answer POST, though the button was pressed twice');
  assert.equal(fixture.reads.responds[0].itemId, fixture.ids.ask);
  assert.deepEqual(fixture.reads.responds[0].body, { answer: 'The green one.' });
  await wait(`document.querySelector('[data-queue-row="task:${fixture.ids.ask}"]') === null`, 'the answered row did not leave the queue');
  assert.match(await run(`[...document.querySelectorAll('#inbox-panel [role="status"]')].map(node => node.textContent).join(' | ')`),
    /Answer recorded/);
});

// The decision bar's own Submit, and whether it is offering to send.
const submitButton = `[...document.querySelectorAll('#inbox-panel [data-decision-bar] button')]
  .find(button => button.textContent.trim() === 'Submit review')`;

// A report opened with one comment on it, in a body that has been read: the state every one of these tests starts from.
async function commentedReport({ run, wait, type }, fixture, reader, comments) {
  await run(`document.querySelector('[data-queue-row="task:${fixture.ids.rich}"]').click()`);
  await wait(`${reader}?.dataset.readerItem === 'task:${fixture.ids.rich}' && Boolean(${reader}.querySelector('[data-inbox-body]'))`,
    'the report did not open');
  await wait(`Boolean(document.querySelector('#inbox-panel [data-comment-add="body:1"]'))`, 'the rail was not measured');
  await run(`document.querySelector('#inbox-panel [data-comment-add="body:1"]').click()`);
  await wait(`Boolean(document.querySelector('#inbox-panel [data-composer="body:1"] textarea'))`, 'the composer did not open');
  await run(type(`document.querySelector('#inbox-panel [data-composer="body:1"] textarea')`, 'Name the frame.'));
  await run(`document.querySelector('#inbox-panel [data-composer-save]').click()`);
  await wait(`${comments}.length === 1`, 'the comment was not added');
  await wait(`document.querySelector('#inbox-panel [data-comment]').dataset.commentState === 'exact'`, 'the comment never anchored');
}

test('a draft reopened while its body is still loading is never sent as a lost passage', {
  timeout: 150_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async (t) => {
  const fixture = inboxReviewFixture();
  const { command, run, wait, type, intercept, sessionId } = await inboxBrowser(t, fixture);
  const reader = `document.querySelector('#inbox-panel [data-reader-item]')`;
  const comments = `document.querySelectorAll('#inbox-panel [data-comment]')`;
  await commentedReport({ run, wait, type }, fixture, reader, comments);

  // 1. The owner leaves the row and comes back, and this time the body's own read is held open: the review is drawn over a
  //    report that has not arrived, which is the state that used to resolve every comment to "no longer in the report".
  await run(`document.querySelector('[data-queue-row="task:${fixture.ids.old}"]').click()`);
  await wait(`${reader}?.dataset.readerItem === 'task:${fixture.ids.old}'`, 'the other row did not open');
  const bodyTap = await intercept(sessionId, command, { urlPattern: '*/body*', hold: 1 });
  await run(`document.querySelector('[data-queue-row="task:${fixture.ids.rich}"]').click()`);
  const held = await bodyTap.next();
  await wait(`${reader}?.dataset.readerItem === 'task:${fixture.ids.rich}'`, 'the report did not reopen');
  // An unread body is not a lost anchor: the card says its place is still being measured, and Submit waits for the body.
  assert.equal(await run(`document.querySelector('#inbox-panel [data-comment]').dataset.commentState`), 'pending',
    'a comment on a body nobody has read yet is pending, not detached');
  assert.match(await run(`document.querySelector('#inbox-panel [data-reader-item]').innerText`), /Loading the item’s formatted text/);
  assert.equal(await run(`Boolean(${submitButton}?.disabled)`), true, 'Submit waits for the body it would describe');
  assert.deepEqual(fixture.reads.responds, [], 'nothing was posted against a loading body');

  // 2. The body arrives, the same comment is exact where it was, and the one answer that is sent names its place - it does
  //    not claim the passage is gone.
  await bodyTap.release(held);
  await wait(`document.querySelector('#inbox-panel [data-comment]')?.dataset.commentState === 'exact'`,
    'the comment never anchored once the body arrived');
  assert.equal(await run(`Boolean(${submitButton}?.disabled)`), false, 'Submit is offered once the body is read');
  await run(`(${submitButton}).click()`);
  for (let attempt = 0; attempt < 200 && fixture.reads.responds.length === 0; attempt += 1) await sleep(25);
  assert.equal(fixture.reads.responds.length, 1, 'exactly one review was sent');
  const answer = fixture.reads.responds[0].body.answer;
  assert.match(answer, /1\. \u201cThe after frame comes from the run\.\u201d \(\u00b6 1\)/, 'the comment kept its place');
  assert.equal(/no longer in the report/.test(answer), false, 'an unchanged passage was not reported as gone');
  await bodyTap.stop();
});

test('a row switched away from during a delayed refusal opens again, and nothing is posted twice', {
  timeout: 150_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async (t) => {
  const fixture = inboxReviewFixture();
  const { run, wait, type } = await inboxBrowser(t, fixture);
  const reader = `document.querySelector('#inbox-panel [data-reader-item]')`;
  const comments = `document.querySelectorAll('#inbox-panel [data-comment]')`;
  await commentedReport({ run, wait, type }, fixture, reader, comments);

  // 1. Submit, and the answer is refused 700 ms later by a worker that is unavailable. The owner has already moved to the
  //    next row by then, which unmounts the form and the verification it was waiting on.
  fixture.fail.respond = { status: 503, delayMs: 700 };
  await run(`(${submitButton}).click()`);
  await run(`document.querySelector('[data-queue-row="task:${fixture.ids.old}"]').click()`);
  await wait(`${reader}?.dataset.readerItem === 'task:${fixture.ids.old}'`, 'the other row did not open');
  for (let attempt = 0; attempt < 200 && fixture.reads.responds.length === 0; attempt += 1) await sleep(25);
  assert.equal(fixture.reads.responds.length, 1, 'the one POST was made');
  await sleep(900);
  assert.equal(fixture.reads.responds.length, 1, 'the refusal was not retried by itself');

  // 2. Back on the row: the refusal recorded nothing, but nobody has *read* that yet. The lock is settled and stays held - a
  //    form that reopened here would post the same review again against a write the ledger may already hold - so the row is
  //    shut until an authoritative read decides.
  await run(`document.querySelector('[data-queue-row="task:${fixture.ids.rich}"]').click()`);
  await wait(`document.querySelector('#inbox-panel [data-comment]')?.dataset.commentState === 'exact'`, 'the report did not reopen');
  assert.equal(await run(`Boolean(${submitButton}?.disabled)`), true, 'an unconfirmed refusal waits for a read');
  assert.match(await run(`document.querySelector('#inbox-panel [data-decision-bar] textarea').value`), /^$/,
    'the note the owner did not send is still theirs to edit');
  // Pressing it anyway posts nothing: the control is disabled, and a second POST is exactly what must not happen.
  await run(`(${submitButton}).click()`);
  await sleep(300);
  assert.equal(fixture.reads.responds.length, 1, 'a shut row posted nothing when it was pressed');

  // 3. One authoritative read, and the row is answerable again: the read was issued after that POST answered, and the item it
  //    reports is the one still open, so the attempt the read owns is over. No second response is sent by the read itself.
  await run(`document.querySelector('#inbox-panel button[aria-label="Refresh inbox"]').click()`);
  await wait(`!(${submitButton}?.disabled)`, 'an authoritative read did not unlock the row');
  await sleep(400);
  assert.equal(fixture.reads.responds.length, 1, 'a refresh never sends a response');
  assert.equal(await run(`Boolean(${submitButton}?.disabled)`), false, 'the refreshed row is answerable');
});

test('a refusal nobody could confirm is unlocked by the next authoritative read', {
  timeout: 150_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async (t) => {
  const fixture = inboxReviewFixture();
  const { command, run, wait, type, intercept, sessionId } = await inboxBrowser(t, fixture);
  const reader = `document.querySelector('#inbox-panel [data-reader-item]')`;
  const comments = `document.querySelectorAll('#inbox-panel [data-comment]')`;
  await commentedReport({ run, wait, type }, fixture, reader, comments);

  // 1. The answer is refused, and every read the form makes to find out whether it landed fails too - the pane's own read is
  //    held and failed until the form gives up. This is the shape a stalled relay makes: an uncertain write and no way to ask.
  fixture.fail.respond = { status: 503, delayMs: 200 };
  const inboxTap = await intercept(sessionId, command, { urlPattern: '*/api/inbox', hold: 1000 });
  await run(`(${submitButton}).click()`);
  let failedReads = 0;
  const deadline = Date.now() + 60_000;
  let gaveUp = false;
  while (Date.now() < deadline) {
    for (const paused of inboxTap.paused.slice()) {
      await inboxTap.release(paused, { fail: true });
      failedReads += 1;
    }
    gaveUp = await run(`[...document.querySelectorAll('#inbox-panel [role="status"]')]
      .some(node => /could not be confirmed/.test(node.textContent))`);
    if (gaveUp) break;
    await sleep(100);
  }
  assert.equal(gaveUp, true, 'the form never reported that it could not confirm the response');
  assert.ok(failedReads >= 2, `the form gave up after ${failedReads} failed reads, which is not a verification`);
  assert.equal(fixture.reads.responds.length, 1, 'one POST, never replayed');
  // Nothing about the item is known, so the controls stay shut: that is the guarantee, not the bug.
  assert.equal(await run(`Boolean(${submitButton}?.disabled)`), true, 'an unconfirmed response keeps the controls shut');
  await inboxTap.stop();

  // 2. One authoritative read, and the row opens again: the item is still open, so the lock cannot belong to a live request.
  //    Without that, the row was shut for the rest of the session.
  await run(`document.querySelector('#inbox-panel button[aria-label="Refresh inbox"]').click()`);
  await wait(`!(${submitButton}?.disabled)`, 'an authoritative refresh did not unlock the row');
  await wait(`document.querySelector('#inbox-panel [data-comment]')?.dataset.commentState === 'exact'`,
    'the comment is exact again after the read');
  await sleep(400);
  assert.equal(fixture.reads.responds.length, 1, 'the unlocked row posted nothing by itself');
});

// A draft written before anchors v2 (`{ general, notes }`) as it would be held for a page that was open across the upgrade.
const LEGACY_DRAFT = (quote) => ({
  general: 'A general note.',
  notes: [{ id: '1', text: 'Keep this.', quote }],
});

// Writes a draft into the page's own shared store, through the provider's state hook: the store is where a draft enters the
// review surface, so this is the injection that reaches the real surface (there is no test-only seam in the app). It answers
// whether it found the store, so a test can tell a failure to inject from a surface that refused to draw.
const injectDraft = (run, key, draft) => run(`(() => {
  const from = document.querySelector('#inbox-panel') ?? document.body;
  const fiberKey = Object.keys(from).find((name) => name.startsWith('__reactFiber$'));
  if (!fiberKey) return 'no fiber';
  for (let fiber = from[fiberKey]; fiber; fiber = fiber.return) {
    for (let hook = fiber.memoizedState; hook && typeof hook === 'object'; hook = hook.next) {
      const value = hook.memoizedState;
      if (value && typeof value === 'object' && value.drafts && value.attempts && hook.queue && hook.queue.dispatch) {
        hook.queue.dispatch((current) => ({
          ...current,
          drafts: { ...current.drafts, [${JSON.stringify(key)}]: ${JSON.stringify(draft)} },
        }));
        return 'injected';
      }
    }
  }
  return 'no store';
})()`);

test('a POST still in flight is not unlocked by a read, so one review is never posted twice', {
  timeout: 150_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async (t) => {
  const fixture = inboxReviewFixture();
  const { command, run, wait, type, intercept, sessionId } = await inboxBrowser(t, fixture);
  const reader = `document.querySelector('#inbox-panel [data-reader-item]')`;
  const comments = `document.querySelectorAll('#inbox-panel [data-comment]')`;
  const detailSubmit = `[...document.querySelectorAll('#tasks-panel [data-decision-bar] button')]
    .find(button => button.textContent.trim() === 'Submit review')`;
  // Both panes are kept mounted, which is how the same review can be submitted from either of them.
  await run(`document.querySelector('#tasks-tab').click()`);
  await run(`document.querySelector('#inbox-tab').click()`);
  await commentedReport({ run, wait, type }, fixture, reader, comments);

  // 1. The Task detail hosts the same review; the owner goes back to the Inbox and submits there. The one POST is held inside
  //    the browser: it has left the page and has not reached the server, which is the moment no read can speak about yet.
  await run(`document.querySelector('#inbox-panel [data-open-task="${fixture.TASK}"]').click()`);
  await openReportInDetail({ run, wait });
  await wait(`Boolean(document.querySelector('#tasks-panel [data-comment-add="body:1"]'))`, 'the detail rail was not measured');
  await run(`document.querySelector('#inbox-tab').click()`);
  await wait(`!document.querySelector('#inbox-panel').hidden`, 'the Inbox tab did not come back');
  const respondTap = await intercept(sessionId, command, { urlPattern: '*/respond', method: 'POST', hold: 1 });
  await run(`(${submitButton}).click()`);
  const held = await respondTap.next();
  await sleep(200);

  // 2. The owner switches rows, then presses Refresh in the Inbox. The ledger still has the item open - the write has not
  //    been applied - so the read reports exactly that about a review that is already on its way.
  await run(`document.querySelector('[data-queue-row="task:${fixture.ids.old}"]').click()`);
  await wait(`${reader}?.dataset.readerItem === 'task:${fixture.ids.old}'`, 'the other row did not open');
  const readsBefore = fixture.reads.inbox;
  await run(`document.querySelector('#inbox-panel button[aria-label="Refresh inbox"]').click()`);
  for (let attempt = 0; attempt < 100 && fixture.reads.inbox === readsBefore; attempt += 1) await sleep(50);
  assert.ok(fixture.reads.inbox > readsBefore, 'the refresh was not a real read');
  await sleep(400);

  // 3. Back on the row in the Inbox, and then in the Task detail - the pane whose only lock is the shared one - the held POST
  //    is still open: the read was dispatched while that write was in flight, so it cannot open an attempt it never saw
  //    settle. Pressing Submit in either place posts nothing.
  await run(`document.querySelector('[data-queue-row="task:${fixture.ids.rich}"]').click()`);
  await wait(`${reader}?.dataset.readerItem === 'task:${fixture.ids.rich}'`, 'the report did not reopen');
  assert.equal(await run(`Boolean(${submitButton}?.disabled)`), true, 'a read taken during a held POST unlocked the row');
  await run(`document.querySelector('#tasks-tab').click()`);
  await wait(`!document.querySelector('#tasks-panel').hidden`, 'the Tasks tab did not come back');
  assert.equal(await run(`Boolean(${detailSubmit}?.disabled)`), true, 'a read taken during a held POST unlocked the detail');
  await run(`(${detailSubmit}).click()`);
  await sleep(300);
  assert.equal(fixture.reads.responds.length, 0, 'the shut detail posted while the first POST was still in flight');

  // 4. The POST lands, once: one review, one write.
  await respondTap.release(held);
  for (let attempt = 0; attempt < 200 && fixture.reads.responds.length === 0; attempt += 1) await sleep(25);
  await sleep(600);
  assert.equal(fixture.reads.responds.length, 1, 'one review was posted twice');
  await respondTap.stop();
});

test('an unconfirmed refusal is opened by the Task detail’s own read, not only by the Inbox', {
  timeout: 150_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async (t) => {
  const fixture = inboxReviewFixture();
  const { command, run, wait, type, intercept, sessionId } = await inboxBrowser(t, fixture);
  const detail = `document.querySelector('#tasks-panel')`;
  const detailSubmit = `[...document.querySelectorAll('#tasks-panel [data-decision-bar] button')]
    .find(button => button.textContent.trim() === 'Submit review')`;

  // 1. The item is reviewed where the Task detail hosts it: one comment through the same rail, then the one Submit.
  await run(`document.querySelector('[data-queue-row="task:${fixture.ids.rich}"]').click()`);
  await wait(`Boolean(document.querySelector('#inbox-panel [data-inbox-body]'))`, 'the report did not open');
  await run(`document.querySelector('#inbox-panel [data-open-task="${fixture.TASK}"]').click()`);
  await openReportInDetail({ run, wait });
  await wait(`Boolean(document.querySelector('#tasks-panel [data-review-surface="detail"]'))`, 'the detail did not host the review');
  await wait(`Boolean(document.querySelector('#tasks-panel [data-comment-add="body:1"]'))`, 'the detail rail was not measured');
  await run(`document.querySelector('#tasks-panel [data-comment-add="body:1"]').click()`);
  await wait(`Boolean(document.querySelector('#tasks-panel [data-composer="body:1"] textarea'))`, 'the detail composer did not open');
  await run(type(`document.querySelector('#tasks-panel [data-composer="body:1"] textarea')`, 'Name the frame.'));
  await run(`document.querySelector('#tasks-panel [data-composer-save]').click()`);
  await wait(`document.querySelectorAll('#tasks-panel [data-comment]').length === 1`, 'the comment was not added');

  // 2. The POST is refused, and every read the detail makes to find out whether it landed fails too - a 503 with the relay's
  //    own reads stalling behind it.
  fixture.fail.respond = { status: 503, delayMs: 100 };
  // Every Tasks read - the list and the selected detail - is failed: the form's verification cannot land.
  const readTap = await intercept(sessionId, command, { urlPattern: '*tasks*', method: 'GET', hold: 1000 });
  await run(`(${detailSubmit}).click()`);
  let failedReads = 0;
  let gaveUp = false;
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    for (const paused of readTap.paused.slice()) {
      await readTap.release(paused, { fail: true });
      failedReads += 1;
    }
    gaveUp = await run(`[...${detail}.querySelectorAll('[role="status"]')]
      .some(node => /could not be confirmed/.test(node.textContent))`);
    if (gaveUp) break;
    await sleep(100);
  }
  assert.equal(gaveUp, true, 'the detail never reported that it could not confirm the response');
  assert.ok(failedReads >= 2, `the detail gave up after ${failedReads} failed reads, which is not a verification`);
  assert.equal(fixture.reads.responds.length, 1, 'one POST, never replayed');
  assert.equal(await run(`Boolean(${detailSubmit}?.disabled)`), true, 'an unconfirmed response keeps the detail shut');
  await readTap.stop();

  // 3. The Tasks pane's own Refresh is an authoritative read of that item. It reports the item open, so the attempt the
  //    detail was waiting on is over and its Submit opens again - the Inbox's read is not the only one that can say so.
  await run(`document.querySelector('#tasks-panel button[aria-label="Refresh tasks"]').click()`);
  await wait(`!(${detailSubmit}?.disabled)`, 'a detail read did not unlock the detail');
  await sleep(400);
  assert.equal(fixture.reads.responds.length, 1, 'the unlocked detail posted nothing by itself');
});

test('a renderer that never arrives leaves a report readable and a general note sendable', {
  timeout: 150_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async (t) => {
  const fixture = inboxReviewFixture();
  // The Markdown vendor script is failed before the page can load it: the body is read and its source is drawn, but the
  // renderer never exists. That is a terminal failure, not a body that is still loading.
  const { run, wait, type } = await inboxBrowser(t, fixture, { width: 1200, height: 1000 }, { failRenderer: true });

  await run(`document.querySelector('[data-queue-row="task:${fixture.ids.rich}"]').click()`);
  await wait(`Boolean(document.querySelector('#inbox-panel [data-inbox-body-plain]'))`, 'the unrendered body was not shown as text');
  // The Task detail is the surface the review could not send from: its body is read, its renderer is gone, and the fallback
  // source is what the owner reads.
  await run(`document.querySelector('#inbox-panel [data-open-task="${fixture.TASK}"]').click()`);
  await openReportInDetail({ run, wait });
  await wait(`Boolean(document.querySelector('#tasks-panel [data-review-surface="detail"]'))`, 'the detail did not open');
  await wait(`Boolean(document.querySelector('#tasks-panel [data-inbox-body-plain]'))`, 'the detail drew no fallback body');
  assert.equal(await run(`document.querySelector('#tasks-panel [data-decision-bar] textarea').disabled`), false,
    'the note field is shut while the body is not loading');
  const submit = `[...document.querySelectorAll('#tasks-panel [data-decision-bar] button')]
    .find(button => button.textContent.trim() === 'Submit review')`;
  assert.equal(await run(`Boolean(${submit}?.disabled)`), true, 'nothing is sendable before there is a note');
  await run(type(`document.querySelector('#tasks-panel [data-decision-bar] textarea')`, 'The diagram needs a caption.'));
  await wait(`!(${submit}?.disabled)`, 'a general note was not sendable when the renderer failed');
  await run(`(${submit}).click()`);
  for (let attempt = 0; attempt < 200 && fixture.reads.responds.length === 0; attempt += 1) await sleep(25);
  assert.equal(fixture.reads.responds.length, 1, 'the general note was never posted');
  assert.deepEqual(fixture.reads.responds[0].body, { answer: 'The diagram needs a caption.' });
});

test('a selection across a list quotes every word it went through', {
  timeout: 150_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async (t) => {
  const fixture = inboxReviewFixture({
    markdown: ['# Before and after', '', 'Before.', '', '- one', '- two', '', 'After.'].join('\n'),
  });
  const { run, wait, type } = await inboxBrowser(t, fixture);
  const paragraphBefore = `document.querySelector('#inbox-panel [data-review-block="body:1"]')`;
  const paragraphAfter = `document.querySelector('#inbox-panel [data-review-block="body:4"]')`;

  await run(`document.querySelector('[data-queue-row="task:${fixture.ids.rich}"]').click()`);
  await wait(`Boolean(${paragraphBefore}) && Boolean(${paragraphAfter})`, 'the report did not draw its paragraphs');

  // A drag from the paragraph above the list to the paragraph below it: the browser's own selection is the whole passage, and
  // its two ends are siblings of one container.
  const selected = await run(`(() => {
    const range = document.createRange();
    range.setStart(${paragraphBefore}.firstChild, 0);
    range.setEnd(${paragraphAfter}.firstChild, 6);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
    return selection.toString();
  })()`);
  assert.match(selected, /Before\.[\s\S]*one[\s\S]*two[\s\S]*After\./, 'the browser selection covers the list');
  await wait(`Boolean(document.querySelector('#inbox-panel [data-comment-add="body:1"]'))`, 'the rail was not measured');
  await run(`document.querySelector('#inbox-panel [data-comment-add="body:1"]').click()`);
  await wait(`Boolean(document.querySelector('#inbox-panel [data-composer="body:1"]'))`, 'the composer did not open');
  // The composer quotes what was dragged over, not just the two ends: the list items were part of the selection.
  assert.match(await run(`document.querySelector('#inbox-panel [data-composer="body:1"]').innerText`),
    /\u201cBefore\. one two After\.\u201d/, 'the quote skipped the list the selection went through');
  await run(type(`document.querySelector('#inbox-panel [data-composer="body:1"] textarea')`, 'Rewrite this passage.'));
  await run(`document.querySelector('#inbox-panel [data-composer-save]').click()`);
  await wait(`document.querySelectorAll('#inbox-panel [data-comment]').length === 1`, 'the comment was not added');
  assert.match(await run(commentLines + '[0]'), /\u201cBefore\. one two After\.\u201d/);
  assert.equal(await run(`document.querySelector('#inbox-panel [data-comment]').dataset.commentState`), 'exact');
});

test('a draft written before anchors v2 is migrated before the surface draws it', {
  timeout: 150_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async (t) => {
  const fixture = inboxReviewFixture();
  const { run, wait } = await inboxBrowser(t, fixture);

  // The page holds a draft in the v1 shape (a render position, not a block reference). The surface has to normalize it
  // *before* its first render: iterating `notes` as `comments` used to throw and take the whole workspace down with it.
  assert.equal(await injectDraft(run, `${fixture.TASK}:${fixture.ids.rich}`, LEGACY_DRAFT({
    blockId: 'body:1', start: 0, end: 9, quote: 'The after',
  })), 'injected', 'the draft store was not reachable');
  await run(`document.querySelector('[data-queue-row="task:${fixture.ids.rich}"]').click()`);
  await wait(`document.querySelector('#inbox-panel [data-comment]')?.dataset.commentState === 'exact'`,
    'the surface did not draw the v1 draft at its place');
  assert.equal(await run(`document.querySelector('#inbox-panel [data-comment-text]').textContent.trim()`), 'Keep this.');
  assert.equal(await run(`document.querySelector('#inbox-panel [data-comment]').dataset.commentState`), 'exact',
    'the migrated note did not keep its passage');
  assert.match(await run(commentLines + '[0]'), /\u201cThe after\u201d\(\u00b6 1\)/);
  assert.equal(await run(`document.querySelector('#inbox-panel [data-decision-bar] textarea').value`), 'A general note.',
    'the old draft’s general note was lost in the upgrade');
});

test('an old body number after a list and a diagram still names the paragraph it was written on', {
  timeout: 150_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async (t) => {
  const fixture = inboxReviewFixture({
    markdown: [
      '- one', '- two', '', '```mermaid Flow', 'flowchart LR', '  A --> B', '```', '', 'After the diagram.',
    ].join('\n'),
  });
  const { run, wait } = await inboxBrowser(t, fixture);

  // The pre-v2 render numbered the blocks it drew. A tight list's hidden paragraph spent a number without drawing anything, so
  // the trailing paragraph is the fourth *number* even though it is the third block here - and the diagram in between had its
  // own `body:diagram:<n>` id and spent no `body:<n>` at all. Counting the fence shifted every number after it, and this old
  // comment resolved to nothing.
  assert.equal(await injectDraft(run, `${fixture.TASK}:${fixture.ids.rich}`, LEGACY_DRAFT({
    blockId: 'body:4', start: 0, end: 17, quote: 'After the diagram',
  })), 'injected', 'the draft store was not reachable');
  await run(`document.querySelector('[data-queue-row="task:${fixture.ids.rich}"]').click()`);
  await wait(`document.querySelector('#inbox-panel [data-comment]')?.dataset.commentState === 'exact'`,
    'the surface did not draw the draft at its place');
  assert.equal(await run(`document.querySelector('#inbox-panel [data-comment]').dataset.commentState`), 'exact',
    'the old number lost the paragraph the diagram followed');
  assert.match(await run(commentLines + '[0]'), /\u201cAfter the diagram\u201d\(\u00b6 1\)/);
  assert.equal(/Anchor lost/.test(await run(`document.querySelector('#inbox-panel [data-review-panel]').innerText`)), false);
});

test('every rail control can be pressed on a phone, however far down a long report it is', {
  timeout: 150_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async (t) => {
  // Sixty items, one 44 px control each: the stacked rail is far taller than the text, and an overlay does not size the box
  // that holds it. The surface has to reserve that height, or the last controls sit under the sticky decision bar with
  // nothing left to scroll.
  const fixture = inboxReviewFixture({
    markdown: ['# Steps', '', ...Array.from({ length: 60 }, (_, at) => `- step ${at + 1}`)].join('\n'),
  });
  const { run, wait } = await inboxBrowser(t, fixture, { width: 390, height: 560 });
  await run(`document.querySelector('[data-queue-row="task:${fixture.ids.rich}"]').click()`);
  await wait(`document.querySelectorAll('#inbox-panel [data-comment-add]').length >= 60`, 'the rail was not measured');

  const survey = await run(`(() => {
    const buttons = [...document.querySelectorAll('#inbox-panel [data-comment-add]')];
    const misses = [];
    for (const button of buttons) {
      button.scrollIntoView({ block: 'center' });
      const box = button.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      if (!(hit === button || button.contains(hit))) misses.push(button.dataset.commentAdd);
    }
    return {
      count: buttons.length,
      misses,
      reserve: document.querySelector('#inbox-panel [data-rail-reserve]')?.dataset.railReserve ?? '0',
    };
  })()`);
  assert.equal(survey.count, 61, 'one control per block of the report');
  assert.deepEqual(survey.misses, [], 'a rail control could not be pressed at 390 px');
  assert.ok(Number(survey.reserve) > 0, 'the surface did not reserve the room the stacked rail needed');
  // The block the review named: deep in the report, and reachable now.
  const deep = await run(`(() => {
    const button = document.querySelector('#inbox-panel [data-comment-add="body:35"]');
    if (!button) return { found: false };
    button.scrollIntoView({ block: 'center' });
    const box = button.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return { found: true, own: hit === button || button.contains(hit) };
  })()`);
  assert.deepEqual(deep, { found: true, own: true }, 'body:35 was not pressable at 390 px');
});

test('closing an editor puts the focus back in the pane it was opened in, with both panes retained', {
  timeout: 150_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async (t) => {
  const fixture = inboxReviewFixture();
  const { run, wait, type, key } = await inboxBrowser(t, fixture);
  const reader = `document.querySelector('#inbox-panel [data-reader-item]')`;
  const comments = `document.querySelectorAll('#inbox-panel [data-comment]')`;
  // Both panes are kept mounted, as they are for an owner who has visited each tab: the same review is drawn twice, and only
  // one copy is on screen.
  await run(`document.querySelector('#tasks-tab').click()`);
  await run(`document.querySelector('#inbox-tab').click()`);
  await commentedReport({ run, wait, type }, fixture, reader, comments);

  // 1. The same review is opened in the Task detail, so both surfaces are mounted and only one of them is on screen.
  await run(`document.querySelector('#inbox-panel [data-open-task="${fixture.TASK}"]').click()`);
  await openReportInDetail({ run, wait });
  await wait(`document.querySelectorAll('#tasks-panel [data-comment]').length === 1`, 'the detail did not show the comment');
  assert.equal(await run(`document.querySelector('#inbox-panel [data-comment]').dataset.comment === '1'`), true,
    'the Inbox pane is retained while the detail is read');

  // 2. Back in the Inbox, Edit is opened from the keyboard and Escape closes it. The control that comes back must be *this*
  //    pane's: a page-wide lookup found the other surface's hidden control and left the keyboard outside the pane.
  await run(`document.querySelector('#inbox-tab').click()`);
  await wait(`!document.querySelector('#inbox-panel').hidden`, 'the Inbox tab did not come back');
  await run(`document.querySelector('#inbox-panel [data-comment-edit="1"]').focus()`);
  await key('Enter');
  await wait(`Boolean(document.querySelector('#inbox-panel [data-comment-edit-text="1"]'))`, 'Enter did not open the editor');
  assert.equal(await run(`document.querySelector('#inbox-panel').contains(document.activeElement)`), true);
  await key('Escape');
  await wait(`document.querySelector('#inbox-panel [data-comment-edit-text]') === null`, 'Escape did not close the editor');
  assert.equal(await run(`document.activeElement.dataset.commentEdit`), '1', 'Escape lost the focus');
  assert.equal(await run(`document.querySelector('#inbox-panel').contains(document.activeElement)`), true,
    'the focus went to the other, hidden surface');

  // 3. Saving an edit hands the focus back the same way.
  await run(`document.querySelector('#inbox-panel [data-comment-edit="1"]').click()`);
  await wait(`Boolean(document.querySelector('#inbox-panel [data-comment-save="1"]'))`, 'the editor did not reopen');
  await run(`document.querySelector('#inbox-panel [data-comment-save="1"]').click()`);
  await wait(`document.querySelector('#inbox-panel [data-comment-edit-text]') === null`, 'the edit did not save');
  assert.equal(await run(`document.activeElement.dataset.commentEdit`), '1', 'saving lost the focus');
  assert.equal(await run(`document.querySelector('#inbox-panel').contains(document.activeElement)`), true,
    'saving put the focus in the other, hidden surface');
});

test('a late verification of a refused send never releases the retry that replaced it', {
  timeout: 180_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async (t) => {
  const fixture = inboxReviewFixture();
  const { command, run, wait, type, intercept, sessionId } = await inboxBrowser(t, fixture);
  const reader = `document.querySelector('#inbox-panel [data-reader-item]')`;
  const comments = `document.querySelectorAll('#inbox-panel [data-comment]')`;
  const detailSubmit = `[...document.querySelectorAll('#tasks-panel [data-decision-bar] button')]
    .find(button => button.textContent.trim() === 'Submit review')`;
  // Both panes are kept mounted, so the same review can be submitted from either of them - which is the shape that let one
  // late verification unlock a retry it knew nothing about.
  await run(`document.querySelector('#tasks-tab').click()`);
  await run(`document.querySelector('#inbox-tab').click()`);
  await commentedReport({ run, wait, type }, fixture, reader, comments);

  // 1. Attempt A: the review is submitted from the Inbox and the worker refuses it, 150 ms after it was applied to nothing.
  //    The owner is already in the Task detail by then, so A's own verification read makes no request at all - the pane it
  //    would read from is behind another tab - and A stays settled and held.
  fixture.fail.respond = { status: 503, delayMs: 150 };
  await run(`(${submitButton}).click()`);
  await run(`document.querySelector('#inbox-panel [data-open-task="${fixture.TASK}"]').click()`);
  await openReportInDetail({ run, wait });
  await wait(`Boolean(document.querySelector('#tasks-panel [data-review-surface="detail"]'))`, 'the Task detail did not open');
  for (let attempt = 0; attempt < 200 && fixture.reads.responds.length === 0; attempt += 1) await sleep(25);
  assert.equal(fixture.reads.responds.length, 1, 'attempt A was made once');
  await wait(`Boolean(${detailSubmit}?.disabled)`, 'the detail was not holding the item shut while A was unconfirmed');

  // 2. The detail's own read of the item is the authority: it reports the item open, and the attempt it names had answered by
  //    the time that read left, so the lock is released and the retry in the detail is a legitimate new send - attempt B.
  await run(`document.querySelector('#tasks-panel button[aria-label="Refresh tasks"]').click()`);
  await wait(`!(${detailSubmit}?.disabled)`, 'the authenticated read did not release the refused attempt');
  const respondTap = await intercept(sessionId, command, { urlPattern: '*/respond', method: 'POST', hold: 1 });
  await run(`(${detailSubmit}).click()`);
  const held = await respondTap.next();
  assert.equal(fixture.reads.responds.length, 1, 'attempt B is still in flight, on the wire');
  assert.equal(await run(`Boolean(${detailSubmit}?.disabled)`), true, 'the detail does not post its own review twice');

  // 3. The owner goes back to the Inbox. Attempt A's verification was still retrying the whole time, and it now lands: it
  //    reports the item open, so A is over. What A must **not** do is release the attempt that replaced it - B is still on
  //    the wire, and a form that opened here would send the same review a second time.
  const before = fixture.reads.inbox;
  await run(`document.querySelector('#inbox-tab').click()`);
  await wait(`!document.querySelector('#inbox-panel').hidden`, 'the Inbox tab did not come back');
  // Two reads: the pane's entry read, and A's late verification. Wait for both before asking what A's completion did, and
  // for the pane to be out of its loading state, so "shut" cannot mean "still reading".
  for (let attempt = 0; attempt < 600 && fixture.reads.inbox < before + 2; attempt += 1) await sleep(50);
  await sleep(400);
  assert.ok(fixture.reads.inbox >= before + 2,
    `A's late verification never made its read (${fixture.reads.inbox - before} reads)`);
  const inboxLoading = `[...document.querySelectorAll('#inbox-panel [role="status"]')]
    .some(node => /Loading inbox/.test(node.textContent))`;
  for (let attempt = 0; attempt < 100 && await run(inboxLoading); attempt += 1) await sleep(50);
  assert.equal(await run(inboxLoading), false, 'the Inbox never finished its read, so the control state is not the lock');
  await sleep(200);
  assert.equal(await run(`Boolean(${submitButton}?.disabled)`), true,
    'a late verification of attempt A released the lock of attempt B');
  // Pressing it posts nothing: B is still the item's one attempt, and the same review must not reach the ledger twice.
  await run(`(${submitButton}).click()`);
  await sleep(400);
  assert.equal(fixture.reads.responds.length, 1, 'a second review was posted while the retry was still in flight');

  // 4. B lands, once. One review reached the ledger, and it is the one the owner wrote.
  await respondTap.release(held);
  for (let attempt = 0; attempt < 200 && fixture.reads.responds.length < 2; attempt += 1) await sleep(25);
  await sleep(600);
  assert.equal(fixture.reads.responds.length, 2, 'exactly two POSTs: A (refused) and B (the retry)');
  const accepted = fixture.reads.responds.at(-1);
  assert.deepEqual(Object.keys(accepted.body), ['answer']);
  assert.equal((accepted.body.answer.match(/Notes on this report:/g) ?? []).length, 1, 'one review, not two');
  assert.equal(/Name the frame\./.test(accepted.body.answer), true);
  // The Inbox never posted between them: its attempt was B's, and B was in flight.
  assert.equal(fixture.responded.length, 1, 'the ledger recorded one response');
  await wait(`document.querySelector('[data-queue-row="task:${fixture.ids.rich}"]') === null`, 'the answered row did not leave the queue');
  assert.equal(fixture.reads.responds.length, 2, 'nothing posted a third time');
  await respondTap.stop();
});

test('a v1 draft whose saved quote is not at that number detaches, keeps its note, and is sent as a note', {
  timeout: 150_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async (t) => {
  const fixture = inboxReviewFixture();
  const { run, wait } = await inboxBrowser(t, fixture);

  // The old draft names the report's first paragraph (`body:1`) and quotes words that are not in it. Attaching it would report
  // the comment exact over "The after frame comes from the run." - words the owner never selected and a place they never read.
  assert.equal(await injectDraft(run, `${fixture.TASK}:${fixture.ids.rich}`, LEGACY_DRAFT({
    blockId: 'body:1', start: 0, end: 15, quote: 'The before frame',
  })), 'injected', 'the draft store was not reachable');
  await run(`document.querySelector('[data-queue-row="task:${fixture.ids.rich}"]').click()`);
  await wait(`Boolean(document.querySelector('#inbox-panel [data-comment]'))`, 'the v1 draft was not drawn');
  await wait(`document.querySelector('#inbox-panel [data-comment]').dataset.commentState !== 'pending'`,
    'the v1 draft never resolved against the report');
  assert.equal(await run(`document.querySelector('#inbox-panel [data-comment]').dataset.commentState`), 'detached',
    'unrelated text at the old number was reported as an attached place');
  assert.equal(await run(`document.querySelector('#inbox-panel [data-comment]').className.includes('amber')`), true,
    'the detached card is not the amber one');
  assert.equal(await run(`document.querySelector('#inbox-panel [data-comment-note]').textContent`), 'Anchor lost');
  assert.match(await run(commentLines + '[0]'), /\u201cThe before frame\u201d/);
  assert.equal(await run(`document.querySelector('#inbox-panel [data-comment-text]').textContent.trim()`), 'Keep this.');
  // And it is still one thing to send: a note about a passage that is no longer in the report, not a comment on the paragraph
  // that happens to sit at that number.
  await run(`(${submitButton}).click()`);
  for (let attempt = 0; attempt < 200 && fixture.reads.responds.length === 0; attempt += 1) await sleep(25);
  assert.equal(fixture.reads.responds.length, 1, 'the detached comment was dropped instead of sent');
  assert.deepEqual(Object.keys(fixture.reads.responds[0].body), ['answer']);
  const answer = fixture.reads.responds[0].body.answer;
  assert.match(answer, /1\. \u201cThe before frame\u201d \(this passage is no longer in the report\)\n   Keep this\./);
  assert.equal(/Outro/.test(answer), false, 'the note was pointed at text the owner never read');
});

test('a range whose passage was edited is shown detached and sent as a note about the passage', {
  timeout: 150_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async (t) => {
  // A body whose list is what the owner drags over, and a draft whose stored passage no longer matches what those items say -
  // the shape of "the report was edited after the comment was made". A range used to be re-measured at its two ends and
  // attached as "Passage edited"; it must detach instead, and the answer must say so.
  const fixture = inboxReviewFixture({ markdown: ['# Before and after', '', 'Before.', '', '- one', '- two', '', 'After.'].join('\n') });
  const { run, wait } = await inboxBrowser(t, fixture);
  const reader = `document.querySelector('#inbox-panel [data-reader-item]')`;
  const before = `document.querySelector('#inbox-panel [data-review-block="body:1"]')`;
  const after = `document.querySelector('#inbox-panel [data-review-block="body:4"]')`;
  await run(`document.querySelector('[data-queue-row="task:${fixture.ids.rich}"]').click()`);
  await wait(`Boolean(${before}) && Boolean(${after})`, 'the report did not draw its paragraphs');
  // The real selection, made by the page itself, so the anchor is the one this build would create.
  assert.match(await run(`(() => {
    const range = document.createRange();
    range.setStart(${before}.firstChild, 0);
    range.setEnd(${after}.firstChild, 6);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
    return selection.toString();
  })()`), /Before\.[\s\S]*one[\s\S]*two[\s\S]*After\./);
  await wait(`Boolean(document.querySelector('#inbox-panel [data-comment-add="body:1"]'))`, 'the rail was not measured');
  await run(`document.querySelector('#inbox-panel [data-comment-add="body:1"]').click()`);
  await wait(`Boolean(document.querySelector('#inbox-panel [data-composer="body:1"]'))`, 'the composer did not open');
  await run(`document.querySelector('#inbox-panel [data-composer-save]').click()`);
  await wait(`document.querySelector('#inbox-panel [data-comment]')?.dataset.commentState === 'exact'`, 'the range never anchored');
  // The report is edited between two reads - one word of an item the range went through - and the item is read again: the
  // passage the comment was made on is not the passage the report holds any more.
  fixture.setBody(['# Before and after', '', 'Before.', '', '- uno', '- two', '', 'After.'].join('\n'));
  await run(`document.querySelector('[data-queue-row="task:${fixture.ids.old}"]').click()`);
  await wait(`${reader}?.dataset.readerItem === 'task:${fixture.ids.old}'`, 'the other row did not open');
  await run(`document.querySelector('[data-queue-row="task:${fixture.ids.rich}"]').click()`);
  await wait(`${reader}?.dataset.readerItem === 'task:${fixture.ids.rich}' && Boolean(${reader}.querySelector('[data-inbox-body]'))`,
    'the edited report did not open again');
  await wait(`document.querySelector('#inbox-panel [data-comment]')?.dataset.commentState === 'detached'`,
    'an edited range was still claimed as attached');
  assert.equal(await run(`document.querySelector('#inbox-panel [data-comment]').className.includes('amber')`), true);
  assert.match(await run(commentLines + '[0]'), /\u201cBefore\. one two After\.\u201d/);
  await run(`(${submitButton}).click()`);
  for (let attempt = 0; attempt < 200 && fixture.reads.responds.length === 0; attempt += 1) await sleep(25);
  assert.equal(fixture.reads.responds.length, 1, 'the detached range was dropped instead of sent');
  assert.match(fixture.reads.responds[0].body.answer,
    /1\. \u201cBefore\. one two After\.\u201d \(this passage is no longer in the report\)/);
});
