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
  // list is pinned here; Browser is absent only because this fixture has no agent browser.
  const nextTabs = ['chat', 'conversations', 'tasks', 'dashboard', 'inbox', 'capabilities'];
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
  await waitFor(`Boolean(document.querySelector('[data-testid="capability-tools"]'))`, 'capabilities inventory did not load');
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
  const liveGroup = `document.querySelector('#tasks-panel details.tool-activity')`;
  const liveSummary = `${liveGroup}?.querySelector(':scope > summary')`;
  await wait(`Boolean(${liveSummary})`, 'running Task tool output did not load');
  assert.equal(await run(`${liveGroup}.open`), false);
  await wait(`/running · (?:[1-9]\\d*s|\\d+m)/.test(${liveSummary}.innerText)`, 'Task timer did not use the reported tool start time');
  taskOutput += '\nsecond task update';
  await wait(`${liveSummary}?.innerText.includes('second task update')`, 'running Task output did not refresh');
  assert.equal(await run(`${liveSummary}.innerText.includes('older task line')`), false);
  await run(`${liveSummary}.click()`);
  const liveTool = `${liveGroup}.querySelector('.tool-card > summary')`;
  await run(`${liveTool}.click()`);
  assert.equal(await run(`${liveGroup}.querySelector('[aria-label="Tool output"]').innerText`), taskOutput);
  taskOutput += '\nthird task update';
  await wait(`${liveGroup}?.querySelector('[aria-label="Tool output"]')?.innerText.includes('third task update')`, 'open tool details stopped refreshing');
  assert.equal(await run(`${liveTool}.parentElement.open`), true);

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

// The worker fixture the two Tasks History checks share: a running Task with live tool rows, one History row per terminal
// state (one title that looks like markup, one long enough to truncate), a paged History, and a transcript that records
// every explicit `details=1` read so "a collapsed row reads nothing" is a real assertion.
function tasksFixture({ delegated = false } = {}) {
  const state = {
    history: [
      { id: '1'.repeat(32), title: 'Old report', status: 'done', scheduled: false, blueprint: { id: 'review' },
        createdAt: '2026-01-01T08:00:00.000Z', updatedAt: '2026-01-02T09:00:00.000Z', outcome: 'Sent the summary.' },
      { id: '2'.repeat(32), title: 'Lease <b>draft</b>', status: 'failed', scheduled: false,
        createdAt: '2026-01-02T08:00:00.000Z', failure: 'The model request failed.' },
      { id: '3'.repeat(32), title: 'Moving date', status: 'cancelled', scheduled: false, abortPending: true,
        blueprint: { id: 'moving' }, createdAt: '2026-01-03T08:00:00.000Z' },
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
        const task = state.active.find(row => row.id === id) ?? state.history.find(row => row.id === id);
        if (task) Object.assign(task, { status: 'cancelled', abortPending: true });
        payload = { taskId: id, abortPending: true };
      } else if (/^\/v1\/tasks\/[0-9a-f]{32}$/.test(path)) {
        const id = path.slice('/v1/tasks/'.length);
        const task = [...state.active, ...state.history].find(row => row.id === id);
        if (task && url.searchParams.get('details') === '1') {
          reads.details.push(id);
          payload = { entries: [{ entryId: 1, role: 'assistant', text: 'Checked the dates.', tools: state.transcript }], ...(state.execution ?? {}) };
        } else if (task) {
          if (url.searchParams.get('live') === '1') reads.live.push(id);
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
  return { state, reads, handler };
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
  const liveGroup = `document.querySelector('#tasks-panel details.tool-activity')`;
  await wait(`Boolean(${liveGroup})`, 'the running Task never showed its live tool round');
  assert.match(await run(`document.querySelector('#tasks-panel [data-detail-state]').textContent`), /Running/);
  assert.equal(await run(`${liveGroup}.querySelector(':scope > summary [role="img"]').dataset.status`), 'running');
  const liveCards = `${liveGroup}.querySelectorAll('details.tool-card')`;
  assert.deepEqual(await run(`[...${liveCards}].map(card => card.querySelector('summary [role="img"]').dataset.status)`),
    ['running', 'queued', 'waiting']);
  assert.deepEqual(await run(`[...${liveCards}].map(card => card.querySelector('summary [role="img"]').getAttribute('aria-label'))`),
    ['Running', 'Queued', 'Paused']);
  assert.ok(await run(`Boolean(${liveGroup}.querySelector('details.tool-card summary [role="img"] svg'))`),
    'the running tool card has no mark');
  const runningColour = await run(`${rgb}(${liveGroup}.querySelector('details.tool-card summary [role="img"] svg'))`);
  assert.ok(runningColour.r > runningColour.g && runningColour.g > runningColour.b,
    `running is not an orange ring: ${JSON.stringify(runningColour)}`);
  // A hollow circle, not a filled dot: the ring shape is what separates running from a status word alone.
  assert.equal(await run(`${liveGroup}.querySelector('details.tool-card summary [role="img"] svg').getAttribute('fill')`), 'none');
  assert.equal(await run(`Boolean(${liveGroup}.querySelector('details.tool-card summary [role="img"] svg circle'))`), true);

  // 3. The running mark pulses, and stops pulsing when the reader asked for reduced motion.
  const animationName = `${liveGroup}.querySelector('details.tool-card summary [role="img"] svg') && getComputedStyle(${liveGroup}.querySelector('details.tool-card summary [role="img"] svg')).animationName`;
  assert.notEqual(await run(animationName), 'none', 'the running mark does not pulse');
  await command('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  assert.equal(await run(animationName), 'none', 'the running mark still pulses under prefers-reduced-motion');
  assert.equal(await run(`Boolean(${liveGroup}.querySelector('details.tool-card summary [role="img"]'))`), true,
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
  return { command, run, security, wait, key, typeSearch };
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

// The worker fixture the Inbox mockup check drives: an open report with a two-frame mockup, one report with no preview at
// all (the shape every item had before this feature), and one whose preview read fails. Every preview read is recorded, so
// "nothing is read until it is opened" is an assertion and not a promise.
function richBodyFixture() {
  const TASK = 'e'.repeat(32);
  const ids = { rich: '4'.repeat(32), old: '5'.repeat(32) };
  const PICTURE = '9'.repeat(32);
  // One declared picture the pod cannot serve: the first image the body writes, so it is inside the picture bound and its
  // failure is a picture's own - the caption and the notice stay, and the pictures after it still paint.
  const BROKEN = '8'.repeat(32);
  const broken = 'captures/missing.png';
  const source = 'captures/checkout.png';
  const bytes = pngBytes(4, 3, [40, 120, 60]);
  const markdown = [
    '# Checkout review',
    '',
    'The **after** frame comes from `captures/checkout.png`.',
    '',
    '- one',
    '- two',
    '',
    '[the run log](https://example.test/run)',
    '',
    '<script>alert(1)</script>',
    '',
    '```Mermaid Flow',
    'flowchart LR',
    '  A[Start] --> B[End]',
    '```',
    '',
    `![Broken capture](${broken})`,
    '',
    ...Array.from({ length: 8 }, () => `![Checkout panel](${source})`),
  ].join('\n');
  const reads = { bodies: [], assets: [], responds: [] };
  const items = [
    { id: ids.rich, taskId: TASK, taskTitle: 'Checkout review', kind: 'report',
      title: 'Checkout comparison', createdAt: '2026-01-01T09:00:00.000Z' },
    { id: ids.old, taskId: TASK, taskTitle: 'Old report', kind: 'report',
      title: 'Old item without a body', createdAt: '2025-12-01T09:00:00.000Z' },
  ];
  const open = () => items.filter(item => !reads.responds.some(seen => seen.itemId === item.id));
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
    if (path === '/v1/inbox') return send({ questions: [] });
    if (path === '/v1/tasks/inbox') {
      return send({ items: open() });
    }
    if (path === '/v1/workspace/counts') {
      return send({ tasks: { running: 0, paused: open().length }, inbox: { questions: 0, reports: open().length } });
    }
    if (path === '/v1/tasks') return send({ active: [], history: [], blueprints: [] });
    // The rich body is a read of its own, under the delegated prefix: the Task is a segment and the item is the query.
    const body = /^\/v2\/owner-workspace\/inbox\/([0-9a-f]{32})\/body$/.exec(path);
    if (body) {
      const item = url.searchParams.get('item');
      reads.bodies.push(item);
      if (req.method !== 'GET') return send({ error: 'method_not_allowed' }, 405);
      if (body[1] !== TASK || item !== ids.rich) return send({ error: 'not_found' }, 404);
      return send({ body: { version: 1, markdown, images: [{ source: broken, asset: BROKEN }, { source, asset: PICTURE }] } });
    }
    // One picture of it: the same bounded JSON envelope the mockup preview uses, from the asset id alone. The first-declared
    // picture is the pod's own 404, so one picture fails while the others paint.
    const asset = /^\/v2\/owner-workspace\/inbox\/([0-9a-f]{32})\/assets\/([0-9a-f]{32})$/.exec(path);
    if (asset) {
      reads.assets.push(asset[2]);
      if (asset[1] !== TASK || url.searchParams.get('item') !== ids.rich || asset[2] === BROKEN) {
        return send({ error: 'not_found' }, 404);
      }
      if (asset[2] !== PICTURE) return send({ error: 'not_found' }, 404);
      return send({ asset: { mime: 'image/png', width: 4, height: 3, bytes: bytes.length, data: bytes.toString('base64') } });
    }
    const respond = /^\/v1\/tasks\/([0-9a-f]{32})\/inbox\/([0-9a-f]{32})\/respond$/.exec(path);
    if (respond && req.method === 'POST') {
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        reads.responds.push({ itemId: respond[2], body: payload });
        send({ itemId: respond[2], taskId: respond[1], status: payload.decline === true ? 'declined' : 'answered', taskStatus: 'queued' });
      });
      return undefined;
    }
    return send({ error: 'not_found' }, 404);
  }
  return { TASK, ids, PICTURE, BROKEN, source, broken, reads, handler };
}

test('an Inbox item’s rich body is read on demand, drawn inertly, and reviewed as one answer', {
  timeout: 120_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const fixture = richBodyFixture();
  const { base } = await startRelay(t, { dir: builtDir, workerRoute: fixture.handler, relayEnv: { MANOLO_WORK_SESSION_AGENT: 'primary' } });
  const { command, run, security, requests } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Emulation.setDeviceMetricsOverride', { width: 1000, height: 1400, deviceScaleFactor: 1, mobile: false });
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
  const type = (selector, text) => `(() => {
    const field = ${selector};
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(field, ${JSON.stringify(text)});
    field.dispatchEvent(new Event('input', { bubbles: true }));
    return field.value;
  })()`;

  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'workspace did not load');
  await run(`document.querySelector('#inbox-tab').click()`);
  await wait(`document.querySelectorAll('#inbox-panel [data-list="reports"] > li').length === 2`, 'the report cards did not load');

  const card = id => `document.querySelector('#inbox-panel [data-card="task:${id}"]')`;
  const rich = card(fixture.ids.rich);
  const old = card(fixture.ids.old);
  const disclosure = `${rich}.querySelector(':scope > details')`;
  const body = `${rich}.querySelector('[data-inbox-body]')`;
  // The oldest card opens by default. A historical item may have no body, and the closed card does not read ahead.
  await wait(`Boolean(${old}.querySelector('[data-inbox-body-failed]'))`, 'the old item showed no missing-body notice');
  assert.equal(await run(`(${old}.innerText || '').includes('Old item without a body')`), true);
  assert.equal(await run(`Boolean(${old}.querySelector('[data-inbox-body]'))`), false);
  assert.deepEqual(fixture.reads.bodies, [fixture.ids.old], 'only the expanded card reads its body');

  // 2. Opening the card reads the body exactly once, under the delegated prefix with the item in the query.
  await run(`${disclosure}.querySelector(':scope > summary').click()`);
  await wait(`${disclosure}.open && Boolean(${body})`, 'opening the card did not draw its rich body');
  assert.deepEqual(fixture.reads.bodies, [fixture.ids.old, fixture.ids.rich], 'opening the card reads its own body once');
  assert.ok(await run(`(${body}.innerText || '').includes('The after frame comes from captures/checkout.png.')`));

  // 3. The Markdown is drawn inertly: a real heading and inline formatting, escaped raw HTML, a link with no destination, and
  //    no element that can load, navigate, submit or run anything.
  assert.ok(await run(`Boolean(${body}.querySelector('h1[data-review-block]'))`), 'a heading is a heading, and an anchored block');
  assert.ok(await run(`Boolean(${body}.querySelector('strong')) && Boolean(${body}.querySelector('ul li'))`), 'inline and list formatting is drawn');
  assert.ok(await run(`(${body}.innerText || '').includes('<script>alert(1)</script>')`), 'raw HTML is characters, not markup');
  assert.ok(await run(`(${body}.innerText || '').includes('the run log')`), 'a link keeps its label');
  assert.deepEqual(await run(`[...${body}.querySelectorAll('*')].flatMap(element =>
    [...element.attributes].map(attribute => attribute.name)).filter(name => /^(href|src|srcset|action|formaction|style|sandbox|srcdoc|target|on)/.test(name))`), [],
  'the body carries no attribute that could load, navigate, style or run something');
  assert.equal(await run(`Boolean(${body}.querySelector('a, img, iframe, form, input, button, script, object, embed'))`), false,
    'the body draws no active element');

  // 4. One allowed Mermaid fence is drawn by the workspace's own renderer - same origin, no external load.
  await wait(`Boolean(${body}.querySelector('svg[role="img"]'))`, 'the body’s diagram did not render');
  assert.ok(await run(`(${body}.innerText || '').includes('Mermaid source')`), 'the diagram keeps its source as text');

  // 5. Nine image occurrences: the first is a declared picture the pod cannot serve, and the rest write the same named
  //    source. Only the first eight occurrences are paint targets - each one is its own decoded bitmap - so the ninth stays
  //    the inert caption it was given. The failed picture keeps its caption next to a bounded notice and no canvas; the ones
  //    after it still paint.
  await wait(`(() => {
    const pictures = [...${body}.querySelectorAll('canvas')];
    return pictures.length === 7 && pictures.every(canvas => !canvas.hidden && canvas.width === 4 && canvas.height === 3 &&
      [...canvas.getContext('2d').getImageData(1, 1, 1, 1).data].some(channel => channel > 0));
  })()`, 'the body’s pictures did not paint');
  assert.deepEqual(await run(`[...${body}.querySelectorAll('canvas')].map(canvas => canvas.getAttribute('aria-label'))`),
    Array.from({ length: 7 }, () => 'Checkout panel'));
  // The failed picture: no canvas, its alt text still there, and the notice says what happened without echoing the pod.
  const failed = `${body}.querySelector('[data-inbox-picture="0"]')`;
  assert.equal(await run(`Boolean(${failed}.querySelector('canvas'))`), false, 'a failed picture must draw no canvas');
  assert.ok(await run(`(${failed}.innerText || '').includes('Broken capture')`), 'a failed picture keeps its caption');
  assert.ok(await run(`(${failed}.innerText || '').includes('could not be loaded')`), 'a failed picture says so in bounded words');
  assert.equal(await run(`Boolean(${body}.querySelector('[data-inbox-picture="8"] canvas'))`), false,
    'the ninth occurrence must not be painted');
  assert.ok(await run(`(${body}.querySelector('[data-inbox-picture="8"]').innerText || '').includes('Checkout panel')`),
    'the ninth occurrence keeps its alt text');
  // Eight pictures are read, and no more: the failed one, then seven of the eight occurrences of the healthy one.
  assert.deepEqual(fixture.reads.assets, [fixture.BROKEN, ...Array.from({ length: 7 }, () => fixture.PICTURE)],
    'eight pictures are read, and no more');
  const picturePaths = requests
    .filter(entry => entry.url.includes('/assets/'))
    .map(entry => new URL(entry.url).pathname);
  assert.deepEqual(picturePaths, [
    `/api/agent-workspace/v2/inbox/${fixture.TASK}/assets/${fixture.BROKEN}`,
    ...Array.from({ length: 7 }, () => `/api/agent-workspace/v2/inbox/${fixture.TASK}/assets/${fixture.PICTURE}`),
  ], 'each picture is the scoped asset read, built from the validated id alone');
  assert.deepEqual(requests.filter(entry => !entry.url.startsWith(base)), [], 'the body loads nothing outside this origin');
  assert.deepEqual(security, []);

  // 6. A selection inside one owned block becomes an anchored note; a whole diagram is its own target, chosen outside the body.
  const paragraph = `[...${body}.querySelectorAll('[data-review-block^="body:"]')].find(element => element.textContent.includes('after frame comes from'))`;
  const strong = `${paragraph}.querySelector('strong')`;
  assert.equal(await run(select(strong, 0, 5)), 'after');
  await run(`(() => {
    const range = document.createRange();
    range.setStart(${body}.querySelector('h1').firstChild, 0); range.setEnd(${strong}.firstChild, 5);
    const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  })()`);
  await run(press(rich, 'Quote selection'));
  assert.equal(await run(`${rich}.querySelectorAll('[data-review-note]').length`), 0,
    'an unsupported cross-block selection must not resurrect the previous quote');
  assert.equal(await run(select(strong, 0, 5)), 'after');
  await run(press(rich, 'Quote selection'));
  await wait(`${rich}.querySelectorAll('[data-review-note]').length === 1`, 'the anchored note was not added');
  assert.match(await run(`${rich}.querySelector('[data-review-note="1"]').innerText`), /“after”\s*\(the report body, block \d+\)/);
  await run(press(rich, 'Note the diagram: Flow'));
  await wait(`${rich}.querySelectorAll('[data-review-note]').length === 2`, 'the whole-diagram target did not add a note');
  assert.match(await run(`${rich}.querySelector('[data-review-note="2"]').innerText`), /“Flow”\s*\(the report diagram 1\)/);
  assert.deepEqual(fixture.reads.responds, [], 'drafting notes posts nothing');
  const toggle = `${disclosure}.querySelector(':scope > summary').click()`;
  await run(toggle);
  await wait(`!${disclosure}.open`, 'the report did not collapse');
  await run(toggle);
  await wait(`${disclosure}.open && Boolean(${body})`, 'the report did not reopen');
  assert.equal(await run(`${rich}.querySelectorAll('[data-review-note]').length`), 2,
    'closing the body does not clear the review draft');

  // 7. Sending is still the one existing answer for this item, and the card leaves the open list.
  assert.equal(await run(type(`${rich}.querySelector('form textarea')`, 'Please check the after frame.')), 'Please check the after frame.');
  await run(press(rich, 'Send review'));
  for (let attempt = 0; attempt < 100 && fixture.reads.responds.length === 0; attempt++) await sleep(25);
  assert.equal(fixture.reads.responds.length, 1, 'Send review must post exactly once');
  const sent = fixture.reads.responds[0];
  assert.equal(sent.itemId, fixture.ids.rich);
  assert.deepEqual(Object.keys(sent.body), ['answer'], 'the route carries one answer and no note objects');
  assert.match(sent.body.answer, /Please check the after frame\./);
  assert.match(sent.body.answer, /1\. “after” \(the report body, block \d+\)/);
  assert.ok(sent.body.answer.includes('2. “Flow” (the report diagram 1)'), 'the whole-diagram note is composed too');
  await wait(`document.querySelector('#inbox-panel [data-card="task:${fixture.ids.rich}"]') === null`, 'the answered card did not leave the list');
  assert.deepEqual(security, []);
});
