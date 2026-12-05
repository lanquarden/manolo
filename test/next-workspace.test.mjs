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

// The experimental Next surface is a locally built export (`next build` with `output: 'export'` and
// `basePath: '/next-workspace'`) served from the relay's own disk behind the existing owner auth. These tests split in
// three: the directory and route contract, which runs everywhere against a synthetic export; the real relay's routing
// and headers around that export, which also runs everywhere; and one browser check against an actual built export,
// which is opt-in on MANOLO_NEXT_WORKSPACE_DIR because building it needs the Next toolchain.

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
  assert.equal(get(workspace, '/next-workspace/').status, 200);
  assert.equal(get(workspace, '/next-workspace/_next/static/chunks/main-fixture.js').status, 200);
  assert.equal(get(workspace, '/next-workspace/_next/static/css/app.css').status, 200);
  assert.equal(get(workspace, '/next-workspace/_next/static/chunks/main-fixture.js.map').status, 404);
  assert.equal(get(workspace, '/next-workspace/notes.txt').status, 404);
  // `/next-workspace` is the directory route, so it redirects rather than answering with the page twice.
  const redirect = get(workspace, '/next-workspace');
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.location, '/next-workspace/');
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
  assert.equal(get(workspace, '/next-workspace/', 'POST').status, 405);
  assert.equal(get(workspace, '/next-workspace/_next/static/chunks/main-fixture.js', 'PUT').status, 405);
  assert.equal(get(workspace, '/next-workspace/', 'HEAD').status, 200);
  assert.equal(get(workspace, '/next-workspace/', 'HEAD').body, undefined);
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

test('the real relay serves the experiment only after owner auth and only under /next-workspace/', { timeout: 30_000 }, async t => {
  const dir = await exportDir(t);
  const { base } = await startRelay(t, { dir });
  // `auth: null` is an anonymous request; an omitted key is the signed-in owner, so the default cannot swallow it.
  const on = (path, { method = 'GET', accept, auth = authorization } = {}) => fetch(new URL(path, base), {
    method, redirect: 'manual', headers: { ...(auth && { authorization: auth }), ...(accept && { accept }) },
  });

  // Unchanged: an unauthenticated navigation still gets the sign-in page, and the API shape is the machine-readable 401.
  assert.equal((await on('/next-workspace/', { auth: null })).status, 401);
  const login = await on('/next-workspace/', { accept: 'text/html', auth: null });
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
  const html = await on('/next-workspace/');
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

  // Nothing else in the prefix resolves, and none of it falls through to a legacy surface: the handler answers its own
  // plain-text 404, so `/next-workspace/api/session` is not the session API and `/next-workspace/login` is not the form.
  for (const path of [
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
  // prefix entirely and has to land on the legacy 404 rather than on an asset. Sent raw, because a URL client normalizes.
  for (const path of [
    '/next-workspace/_next/static/chunks/../../../../index.html',
    '/next-workspace/_next/static/../../../../src/relay.mjs',
    '/next-workspace/../src/relay.mjs',
  ]) {
    const reply = await rawGet(base, path, { authorization });
    assert.equal(reply.status, 404, `${path} normalized to a legacy 404, never to an asset`);
    assert.doesNotMatch(reply.body, /id="root"|dataset\.fixture|createServer/, path);
  }
  assert.equal((await on('/next-workspace/', { method: 'POST' })).status, 405);
  assert.equal((await on('/next-workspace', { method: 'GET' })).status, 308);
  assert.equal((await on('/next-workspace', { method: 'GET' })).headers.get('location'), '/next-workspace/');

  // Legacy behaviour is untouched: the signed shell still answers `/`, and sign-in and the session API are unchanged.
  const legacy = await on('/');
  assert.equal(legacy.status, 200);
  assert.match(await legacy.text(), /Manolo/);
  assert.notEqual(legacy.headers.get('content-security-policy'), csp);
  assert.equal((await on('/login')).status, 200);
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

  const { command: send, run, security } = await workspaceChromium(t);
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
  await send('Page.navigate', { url: `${base}/next-workspace/` });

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
  // Compare the rendered navigation with the actual legacy shell, rather than maintaining a second tab inventory.
  const legacyView = await fetch(`${base}/`, { headers: { Cookie: `${cookie[1]}=${cookie[2]}` } });
  assert.equal(legacyView.status, 200);
  const legacyHtml = await legacyView.text();
  const legacyTabs = [...legacyHtml.matchAll(/<button id="([a-z]+)-tab"[^>]*role="tab"[^>]*>/g)]
    .map(match => match[1]).filter(key => key !== 'browser');
  // Next replaced the legacy Sessions list with Conversations; every other tab keeps the legacy name, order and panel.
  const nextTabs = legacyTabs.map(key => key === 'sessions' ? 'conversations' : key);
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
  const usageSummary = `document.querySelector('#chat-panel details.turn-usage > summary')`;
  assert.equal(await run(`${usageSummary}.textContent`), 'Usage');
  assert.equal(await run(`${usageSummary}.parentElement.open`), false);
  await run(`${usageSummary}.click()`);
  await waitFor(`${usageSummary}.parentElement.textContent.includes('Model steps total:')`,
    'opening the compact disclosure did not load per-turn usage');
  await run(`${usageSummary}.click()`);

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
    window.turnRequests = { posts: 0, reads: [] };
    window.fetch = (input, init) => {
      const path = new URL(input, location.origin).pathname;
      if (path === '/api/turns' && init?.method === 'POST') window.turnRequests.posts++;
      if (path.startsWith('/api/turns/')) {
        window.turnRequests.reads.push(path);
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
  assert.deepEqual(security, [], 'the page was served with a CSP that blocked part of it');
});

test('Next Chat rolls live tools up and reveals their full output on demand', {
  timeout: 40_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const queued = { name: 'read', status: 'pending' };
  const bash = { name: 'bash', status: 'running' };
  const live = (tools, turns = 1) => ({ status: 'pending', activity: 'running', live: { tools, turns } });
  const output = 'older line\n' + 'wide '.repeat(200) + '\n<img src=x>\n';
  let result = { status: 'pending', activity: 'queued' };
  let turnId;
  const { base } = await startRelay(t, {
    dir: builtDir,
    workerRoute(req, res) {
      let payload;
      if (req.headers['x-manolo-owner'] === 'owner') {
        if (req.url === '/v1/conversations') {
          payload = { turns: result.status === 'done' ? [{
            id: turnId, text: 'Watch some tools', createdAt: '2026-01-01T12:00:00Z',
            status: 'done', reply: result.text, tools: result.tools,
          }] : [] };
        } else if (req.url.startsWith('/v1/turns/')) {
          if (req.method === 'PUT') {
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
          if (req.url === `/v1/turns/${turnId}`) payload = result;
        }
      }
      res.writeHead(payload ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload ?? { error: 'not_found' }));
    },
  });
  const { command, run, security } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Emulation.setDeviceMetricsOverride', { width: 360, height: 600, deviceScaleFactor: 1, mobile: true });
  await command('Page.navigate', { url: `${base}/next-workspace/` });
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
  await wait(`document.querySelector('#chat-panel [role="log"]').innerText.includes('Queued.')`, 'queued fallback is missing');

  const group = `document.querySelector('#chat-panel details.tool-activity')`;
  const summary = `${group}?.querySelector(':scope > summary')`;
  const cards = `${group}.querySelectorAll('details.tool-card')`;
  const toolOutput = `${cards}[0].querySelector('[aria-label="Tool output"]')`;
  result = live([bash, queued]);
  await wait(`${summary}?.innerText.includes('Waiting for output')`, 'running tool did not replace the queued fallback');
  assert.equal(await run(`${group}.open`), false);
  assert.match(await run(`${summary}.innerText`), /bash\s*· running · ~\d+s\s*· 1 queued/);
  await wait(`/~[1-9]\\d*s/.test(${summary}.innerText)`, 'elapsed time did not tick without new output');

  result = live([{ ...bash, output }, { ...queued, status: 'running', output: 'reading' }]);
  await wait(`${summary}?.innerText.includes('<img src=x>')`, 'rolling tail did not update');
  const tail = `${summary}.querySelector('.tool-output-tail')`;
  assert.equal(await run(`${tail}.children.length`), 2);
  assert.equal(await run(`${tail}.textContent.includes('older line') || Boolean(${tail}.querySelector('img'))`), false);
  assert.match(await run(`${summary}.innerText`), /\+1 running/);
  assert.equal(await run(`${group}.getBoundingClientRect().right <= innerWidth`), true, 'long output made the phone layout overflow');
  await run(`${summary}.click()`);
  assert.equal(await run(`${tail}.checkVisibility()`), false, 'the summary does not repeat the expanded running preview');
  assert.equal(await run(`${cards}[0].open || ${cards}[1].open`), false);
  assert.ok(await run(`${cards}[1].querySelector('summary').innerText.includes('reading')`));
  await run(`${cards}[0].querySelector('summary').click()`);
  assert.equal(await run(`${toolOutput}.textContent`), output);
  result = live([{ ...bash, output: 'new round, same tool' }], 2);
  await wait(`${cards}[0]?.querySelector('summary').innerText.includes('new round, same tool')`, 'the next round did not replace the live slots');
  assert.equal(await run(`${cards}[0].open`), false, 'details for an old tool must not open a new same-name slot');
  result = live([
    { name: 'bash', status: 'ok', output: 'Retained result', diff: '+ change', durationMs: 1250 },
    { ...queued, status: 'running', output: 'next tool' },
  ], 2);
  await wait(`${summary}?.innerText.includes('read')`, 'the summary did not move to the next active tool');
  await run(`${cards}[0].querySelector('summary').click()`);
  assert.equal(await run(`${toolOutput}.innerText`), 'Retained result');
  assert.equal(await run(`${cards}[0].querySelector('[aria-label="Tool diff"]').innerText`), '+ change');

  result = { status: 'done', text: 'Tools finished.', tools: [
    { name: 'bash', status: 'ok', output: 'Final bash output', durationMs: 1250 },
    { name: 'read', status: 'error', output: 'Final error output' },
  ] };
  await wait(`${summary}?.innerText.includes('2 tool calls')`, 'the settled tool list did not replace the live round');
  assert.equal(await run(`${group}.open`), true, 'settling must preserve the group disclosure');
  assert.match(await run(`${summary}.innerText`), /1 failed/);
  await command('Page.reload');
  await wait(`${summary}?.innerText.includes('2 tool calls')`, 'the history tool summary did not load');
  assert.equal(await run(`${group}.open`), false, 'finished history must start collapsed');
  assert.equal(await run(`${toolOutput}.checkVisibility()`), false);
  await run(`${summary}.click()`);
  await run(`${cards}[0].querySelector('summary').click()`);
  assert.equal(await run(`${toolOutput}.innerText`), 'Final bash output');
  assert.match(await run(`${cards}[0].innerText`), /1250 ms/);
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
  await command('Page.navigate', { url: `${base}/next-workspace/` });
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
  const liveGroup = `document.querySelector('#tasks-panel details.tool-activity')`;
  const liveSummary = `${liveGroup}?.querySelector(':scope > summary')`;
  await wait(`${liveSummary}?.innerText.includes('newest task line')`, 'running Task tool output did not load');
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

  const executionDetails = `[...document.querySelectorAll('#tasks-panel button')].find(el => el.textContent.trim() === 'Details')`;
  await run(`${executionDetails}.click()`);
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
  const reads = { lists: [], listPaths: [], details: [], live: [] };
  const pageSize = 2;
  function handler(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;
    let payload;
    if (req.headers['x-manolo-owner'] === 'owner') {
      if (path === '/v1/conversations') payload = { turns: [] };
      else if (path === '/v1/sessions') payload = { sessions: [] };
      else if (path === '/v1/tasks/events') payload = { events: state.events };
      else if (delegated && path === '/v1/owner-workspace/counts') {
        payload = { tasks: { running: 1, paused: 0 }, inbox: { questions: 0, reports: 0 } };
      } else if (path === '/v1/tasks' || (delegated && path === '/v1/owner-workspace/tasks')) {
        const query = Object.fromEntries(url.searchParams);
        reads.lists.push(query);
        reads.listPaths.push(path);
        const status = query.status ?? 'history';
        const matching = state.history.filter(row => status === 'history' || row.status === status);
        const offset = Number(query.cursor ?? 0);
        const page = matching.slice(offset, offset + pageSize);
        const next = offset + page.length;
        payload = {
          active: state.active,
          history: page,
          ...(next < matching.length && { historyCursor: String(next) }),
          blueprints: [...new Set(state.history.flatMap(row => row.blueprint?.id ?? []))].sort(),
        };
      } else if (/^\/v1\/tasks\/[0-9a-f]{32}$/.test(path)) {
        const id = path.slice('/v1/tasks/'.length);
        const task = [...state.active, ...state.history].find(row => row.id === id);
        if (task && url.searchParams.get('details') === '1') {
          reads.details.push(id);
          payload = { entries: [{ entryId: 1, role: 'assistant', text: 'Checked the dates.', tools: state.transcript }] };
        } else if (task) {
          if (url.searchParams.get('live') === '1') reads.live.push(id);
          payload = {
            task: { ...task, input: 'Do the work.', items: [], progress: [] },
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

const historyRows = `document.querySelectorAll('#tasks-panel [aria-label="Task history"] details.task-row')`;
const cueIn = selector => `${selector}.querySelector(':scope > summary [role="img"]')`;
const rgb = `(node => { const [r, g, b] = getComputedStyle(node).color.match(/\\d+/g).map(Number); return { r, g, b }; })`;

test('Next Tasks History is one compact line per Task behind a native disclosure that keeps filters, paging, focus and navigation', {
  timeout: 90_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const fixture = tasksFixture({ delegated: true });
  const { base } = await startRelay(t, { dir: builtDir, workerRoute: fixture.handler, relayEnv: { MANOLO_WORK_SESSION_AGENT: 'primary' } });
  const { command, run, security } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Emulation.setDeviceMetricsOverride', { width: 1200, height: 900, deviceScaleFactor: 1, mobile: false });
  await command('Page.navigate', { url: `${base}/next-workspace/` });
  const wait = async (js, label) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await run(js)) return;
      await sleep(50);
    }
    assert.fail(label);
  };
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'workspace did not load');
  await run(`document.querySelector('#tasks-tab').click()`);
  await wait(`${historyRows}.length === 2`, 'the first History page did not load');
  await wait(`document.querySelector('#tasks-tab [data-badge="running"]')?.textContent.trim() === '1'`,
    'the sidebar did not render the counts only available on the delegated API');
  assert.deepEqual([...new Set(fixture.reads.listPaths)], ['/v1/owner-workspace/tasks']);

  // 1. One line per Task, collapsed, with the recorded state on a cue and the title first.
  assert.deepEqual(await run(`[...${historyRows}].map(row => row.open)`), [false, false]);
  assert.deepEqual(await run(`[...${historyRows}].map(row => ${cueIn('row')}.getAttribute('aria-label'))`), ['Done', 'Failed']);
  assert.deepEqual(await run(`[...${historyRows}].map(row => ${cueIn('row')}.dataset.status)`), ['success', 'failure']);
  assert.ok(await run(`[...${historyRows}].every(row => row.querySelector(':scope > summary').clientHeight <= 32)`),
    'a History summary must stay a single line');
  assert.match(await run(`${historyRows}[0].querySelector(':scope > summary').innerText`), /Old report[\s\S]*Done[\s\S]*review · 2026-01-02/);
  // A worker-authored title is a text node: the row renders the characters, never the markup.
  assert.equal(await run(`${historyRows}[1].querySelector(':scope > summary span.truncate').textContent`), 'Lease <b>draft</b>');
  assert.equal(await run(`Boolean(${historyRows}[1].querySelector(':scope > summary b'))`), false);
  // Nothing is fetched for a row that has not been opened: only the list read so far.
  assert.deepEqual(fixture.reads.details, []);

  // 2. The summary is the disclosure's own control: Enter opens it, Space closes it, and the details are the ledger's meta.
  const firstSummary = `${historyRows}[0].querySelector(':scope > summary')`;
  await run(`${firstSummary}.focus()`);
  assert.equal(await run(`document.activeElement === ${firstSummary}`), true);
  const key = async (type, name, code, virtualKeyCode) => command('Input.dispatchKeyEvent', {
    type, key: name, code, windowsVirtualKeyCode: virtualKeyCode, nativeVirtualKeyCode: virtualKeyCode,
    ...(type === 'keyDown' && { text: name.length === 1 ? name : '\r' }),
  });
  await key('keyDown', 'Enter', 'Enter', 13);
  await key('keyUp', 'Enter', 'Enter', 13);
  await wait(`${historyRows}[0].open`, 'Enter on the summary did not open the row');
  const firstBody = await run(`${historyRows}[0].innerText`);
  for (const line of ['Status: Done', 'Blueprint: review', 'Outcome: Sent the summary.', 'View task']) {
    assert.ok(firstBody.includes(line), `the open row is missing ${line}: ${firstBody}`);
  }
  await key('keyDown', ' ', 'Space', 32);
  await key('keyUp', ' ', 'Space', 32);
  await wait(`!${historyRows}[0].open`, 'Space on the summary did not close the row');
  // Reaching the details read nothing: the transcript still needs its own explicit request.
  assert.deepEqual(fixture.reads.details, []);

  // 3. The relay still filters and pages History; the disclosure does not turn the list into a client-side view.
  const statusSelect = `document.querySelectorAll('#tasks-panel select')[0]`;
  await run(`${statusSelect}.value = 'failed'; ${statusSelect}.dispatchEvent(new Event('change', { bubbles: true }))`);
  await wait(`${historyRows}.length === 1`, 'the failed filter did not narrow History');
  assert.equal(fixture.reads.lists.at(-1).status, 'failed');
  assert.equal(await run(`${historyRows}[0].innerText.includes('The model request failed.')`), false, 'a collapsed row does not show the failure text');
  assert.equal(await run(`${cueIn(`${historyRows}[0]`)}.dataset.status`), 'failure');
  await run(`${statusSelect}.value = 'history'; ${statusSelect}.dispatchEvent(new Event('change', { bubbles: true }))`);
  await wait(`${historyRows}.length === 2`, 'clearing the filter did not restore the first page');
  const loadMore = `[...document.querySelectorAll('#tasks-panel button')].find(button => button.textContent.trim() === 'Load more')`;
  await run(`${loadMore}.click()`);
  await wait(`${historyRows}.length === 4`, 'Load more did not append the next History page');
  assert.equal(fixture.reads.lists.at(-1).cursor, '2');
  assert.equal(await run(`${loadMore} === undefined`), true, 'the last page keeps no Load more button');
  assert.deepEqual(await run(`[...${historyRows}].map(row => ${cueIn('row')}.dataset.status)`),
    ['success', 'failure', 'cancelled', 'success']);

  // 4. A narrow viewport keeps the row to one line and a long title truncates instead of widening the panel.
  await command('Emulation.setDeviceMetricsOverride', { width: 360, height: 720, deviceScaleFactor: 1, mobile: true });
  const longTitle = `${historyRows}[3].querySelector(':scope > summary span.truncate')`;
  assert.ok(await run(`document.documentElement.scrollWidth <= innerWidth`), 'a long title made the phone layout overflow');
  assert.equal(await run(`getComputedStyle(${longTitle}).textOverflow`), 'ellipsis');
  assert.ok(await run(`${longTitle}.scrollWidth > ${longTitle}.clientWidth`), 'the long title was not truncated');
  assert.equal(await run(`${historyRows}[3].querySelector(':scope > summary').innerText.includes('review')`), false,
    'the Blueprint yields to the title on a phone');
  assert.ok(await run(`${historyRows}[3].querySelector(':scope > summary').innerText.includes('Done')`),
    'the state word stays on a phone');
  await command('Emulation.setDeviceMetricsOverride', { width: 1200, height: 900, deviceScaleFactor: 1, mobile: false });

  // 5. A background poll refreshes the row that changed and leaves an open, focused row exactly where it was.
  await run(`${historyRows}[2].querySelector(':scope > summary').click()`);
  await run(`${historyRows}[2].querySelector(':scope > summary').focus()`);
  await run(`window.focusedRow = ${historyRows}[2]; true`);
  assert.equal(await run(`window.focusedRow.open`), true);
  const readsBeforePoll = fixture.reads.lists.length;
  fixture.state.history[0].title = 'Old report, renamed';
  await wait(`document.querySelector('#tasks-panel [aria-label="Task history"]').innerText.includes('Old report, renamed')`,
    'the background poll did not pick up the changed row');
  assert.ok(fixture.reads.lists.length > readsBeforePoll, 'the refresh has to be a real list read');
  assert.equal(await run(`${historyRows}[2] === window.focusedRow`), true, 'the focused row was rebuilt by the poll');
  assert.equal(await run(`window.focusedRow.open`), true, 'the poll closed the row the owner opened');
  assert.equal(await run(`document.activeElement === window.focusedRow.querySelector(':scope > summary')`), true,
    'the poll moved focus away from the row');
  assert.deepEqual(fixture.reads.details, []);

  // 6. A collapsed row still leads into its Task, and Back returns to the same list.
  await run(`[...${historyRows}[2].querySelectorAll('button')].find(button => button.textContent.trim() === 'View task').click()`);
  await wait(`document.querySelector('#tasks-panel h2')?.textContent === 'Moving date'`, 'View task did not open the Task');
  assert.equal(await run(`document.querySelector('#tasks-panel h2 [role="img"]').getAttribute('aria-label')`), 'Cancelled');
  await run(`[...document.querySelectorAll('#tasks-panel button')].find(button => button.textContent.trim() === 'Back to tasks').click()`);
  await wait(`Boolean(document.querySelector('#tasks-panel [aria-label="Task history"]'))`, 'Back did not return to the list');

  // 7. The existing deep link still works: a recorded notice opens its Task even when its row is collapsed off the page.
  await run(`document.querySelector('#chat-tab').click()`);
  const noticeButton = `[...document.querySelectorAll('#chat-panel button')].find(button => button.textContent.trim() === 'View task')`;
  await wait(`Boolean(${noticeButton})`, 'the worker Task notice never reached Chat');
  await run(`${noticeButton}.click()`);
  assert.equal(await run(`document.querySelector('#tasks-tab').getAttribute('aria-selected')`), 'true');
  await wait(`document.querySelector('#tasks-panel h2')?.textContent === 'Moving date'`, 'the notice did not open its Task');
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
  await command('Page.navigate', { url: `${base}/next-workspace/` });
  const wait = async (js, label) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await run(js)) return;
      await sleep(50);
    }
    assert.fail(label);
  };
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'workspace did not load');
  await run(`document.querySelector('#tasks-tab').click()`);
  await wait(`${historyRows}.length === 2`, 'History did not fall back on the legacy worker');
  assert.deepEqual([...new Set(fixture.reads.listPaths)], ['/v1/tasks']);

  // 1. Task rows: a green check for a recorded success and a red cross for a failure, each with its own label.
  const doneCue = `${historyRows}[0].querySelector(':scope > summary [role="img"]')`;
  const failedCue = `${historyRows}[1].querySelector(':scope > summary [role="img"]')`;
  const doneColour = await run(`${rgb}(${doneCue}.querySelector('svg'))`);
  assert.ok(doneColour.g > doneColour.r && doneColour.g > doneColour.b, `success is not green: ${JSON.stringify(doneColour)}`);
  const failedColour = await run(`${rgb}(${failedCue}.querySelector('svg'))`);
  assert.ok(failedColour.r > failedColour.g && failedColour.r > failedColour.b, `failure is not red: ${JSON.stringify(failedColour)}`);
  assert.equal(await run(`${doneCue}.getAttribute('aria-label')`), 'Done');
  assert.equal(await run(`${failedCue}.getAttribute('aria-label')`), 'Failed');

  // 2. The running Task's live round: a pulsing orange hollow circle while a call is in flight, and queued/waiting kept apart.
  await run(`[...document.querySelectorAll('#tasks-panel button')].find(button => button.textContent.trim() === 'Summarize the lease').click()`);
  const liveGroup = `document.querySelector('#tasks-panel details.tool-activity')`;
  await wait(`Boolean(${liveGroup})`, 'the running Task never showed its live tool round');
  const headingCue = `document.querySelector('#tasks-panel h2 [role="img"]')`;
  assert.equal(await run(`${headingCue}.getAttribute('aria-label')`), 'Running');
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

  // 4. The settled transcript uses the same cue: a succeeded and a failed card behind one round mark.
  await run(`[...document.querySelectorAll('#tasks-panel button')].find(button => button.textContent.trim() === 'Details').click()`);
  const transcript = `document.querySelector('[aria-label="Detailed execution transcript"] details.tool-activity')`;
  await wait(`Boolean(${transcript})`, 'expanding Details did not load the detailed transcript');
  assert.deepEqual(fixture.reads.details, ['5'.repeat(32)]);
  assert.deepEqual(await run(`[...${transcript}.querySelectorAll('details.tool-card summary [role="img"]')].map(cue => cue.dataset.status)`),
    ['success', 'failure']);
  assert.deepEqual(await run(`[...${transcript}.querySelectorAll('details.tool-card summary [role="img"]')].map(cue => cue.getAttribute('aria-label'))`),
    ['Succeeded', 'Failed']);
  assert.equal(await run(`${transcript}.querySelector(':scope > summary [role="img"]').dataset.status`), 'failure');
  assert.equal(await run(`${transcript}.querySelector(':scope > summary [role="img"]').getAttribute('aria-label')`), 'Tool round: Failed');
  assert.deepEqual(security, []);
});

// The worker fixture the Inbox mockup check drives: an open report with a two-frame mockup, one report with no preview at
// all (the shape every item had before this feature), and one whose preview read fails. Every preview read is recorded, so
// "nothing is read until it is opened" is an assertion and not a promise.
function inboxPreviewFixture() {
  const TASK = 'a'.repeat(32);
  const ids = { mockup: '1'.repeat(32), plain: '2'.repeat(32), broken: '3'.repeat(32) };
  const state = {
    ids,
    items: [
      { id: ids.mockup, taskId: TASK, taskTitle: 'Billing mockup', kind: 'report',
        prompt: 'Compare the two frames before I continue.', createdAt: '2026-01-02T09:00:00.000Z',
        preview: { version: 1, frames: 2, title: 'Billing panel' } },
      { id: ids.plain, taskId: TASK, taskTitle: 'Plain report', kind: 'report',
        prompt: 'No picture here, just the text.', createdAt: '2026-01-01T09:00:00.000Z' },
      { id: ids.broken, taskId: TASK, taskTitle: 'Broken preview', kind: 'report',
        prompt: 'The mockup cannot be read.', createdAt: '2026-01-03T09:00:00.000Z',
        preview: { version: 1, frames: 1, title: 'Unavailable' } },
    ],
    // A block whose text looks like markup is ordinary text: it proves the renderer draws characters, not HTML, in a real
    // browser rather than only in the renderer's source.
    preview: {
      title: 'Billing panel',
      caption: 'One invoice, then two.',
      frames: [
        { label: 'Before', blocks: [
          { kind: 'heading', text: 'Billing' },
          { kind: 'text', text: '<b>bold</b> & <img src=x onerror="alert(1)">' },
          { kind: 'button', label: 'Save' },
        ] },
        { label: 'After', blocks: [
          { kind: 'panel', title: 'Saved', text: 'Two invoices are listed.' },
          { kind: 'list', items: ['March', 'April'] },
          { kind: 'divider' },
        ] },
      ],
    },
  };
  const reads = { previews: [], responds: [] };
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
    if (path === '/v1/tasks/inbox') return send({ items: state.items.filter(item => !reads.responds.some(seen => seen.itemId === item.id)) });
    if (path === '/v1/workspace/counts') {
      return send({ tasks: { running: 0, paused: 1 }, inbox: { questions: 0, reports: state.items.length - reads.responds.length } });
    }
    // The preview's reads arrive under the delegated prefix the relay forwards: the payload is `…/inbox/<task>/preview`
    // with the item in the query, and a picture is the fourth segment with the same query. Nothing here answers a path the
    // relay's own route table would have to know.
    const preview = /^\/v1\/owner-workspace\/inbox\/([0-9a-f]{32})\/preview$/.exec(path);
    if (preview) {
      reads.previews.push(url.searchParams.get('item'));
      if (req.method !== 'GET') return send({ error: 'method_not_allowed' }, 405);
      // The pod's own 404 for an item with no preview, and one read that fails, so the panel's fallback is exercised.
      if (url.searchParams.get('item') === ids.broken) return send({ error: 'unavailable' }, 503);
      if (url.searchParams.get('item') !== ids.mockup) return send({ error: 'not_found' }, 404);
      return send({ preview: state.preview });
    }
    const respond = /^\/v1\/tasks\/([0-9a-f]{32})\/inbox\/([0-9a-f]{32})\/respond$/.exec(path);
    if (respond && req.method === 'POST') {
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        reads.responds.push({ itemId: respond[2], body });
        send({ itemId: respond[2], taskId: respond[1], status: body.decline === true ? 'declined' : 'answered', taskStatus: 'queued' });
      });
      return undefined;
    }
    return send({ error: 'not_found' }, 404);
  }
  return { state, reads, handler };
}

test('an Inbox mockup preview opens on demand, draws inert text, and never loads, navigates or submits anything', {
  timeout: 90_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const fixture = inboxPreviewFixture();
  const { base } = await startRelay(t, { dir: builtDir, workerRoute: fixture.handler, relayEnv: { MANOLO_WORK_SESSION_AGENT: 'primary' } });
  const { command, run, security, requests } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Page.navigate', { url: `${base}/next-workspace/` });
  const wait = async (js, label) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await run(js)) return;
      await sleep(50);
    }
    assert.fail(label);
  };
  const key = async (type, name, code, virtualKeyCode) => command('Input.dispatchKeyEvent', {
    type, key: name, code, windowsVirtualKeyCode: virtualKeyCode, nativeVirtualKeyCode: virtualKeyCode,
    ...(type === 'keyDown' && { text: name.length === 1 ? name : '\r' }),
  });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'workspace did not load');
  await run(`document.querySelector('#inbox-tab').click()`);
  await wait(`document.querySelectorAll('#inbox-panel [data-list="reports"] > li').length === 3`, 'the Inbox report cards did not load');

  const card = id => `document.querySelector('#inbox-panel [data-card="task:${id}"]')`;
  const mockup = card(fixture.state.ids.mockup);
  const plain = card(fixture.state.ids.plain);
  const broken = card(fixture.state.ids.broken);
  // The card is a <li> whose own disclosure is the card; the summary is that disclosure's control.
  const disclosure = selector => `${selector}.querySelector(':scope > details')`;

  // 1. A card with a mockup carries the reference; a card without one has no preview control at all, and the item's text is
  // the whole item - which is what every item written before this feature looks like.
  assert.equal(await run(`Boolean(${plain}.querySelector('details[data-preview-frames]'))`), false,
    'an item without a preview must not offer one');
  assert.ok(await run(`(${plain}.innerText || '').includes('No picture here, just the text.')`), 'the plain item keeps its prompt');
  assert.equal(await run(`${mockup}.querySelector('details[data-preview-frames]')?.dataset.previewFrames`), '2');
  assert.ok(await run(`(${mockup}.innerText || '').includes('Compare the two frames before I continue.')`),
    'the prompt is still the item, preview or not');
  // Opening the card reads nothing: the preview is a read of its own, and only the disclosure that owns it may make it.
  await run(`${disclosure(mockup)}.querySelector(':scope > summary').click()`);
  await wait(`${disclosure(mockup)}.open`, 'the report card did not open');
  assert.deepEqual(fixture.reads.previews, [], 'an unopened preview must not be read');

  // 2. The preview's own summary is the disclosure's control: Enter opens it, the payload is read exactly once, and Space
  // closes it again without a second read.
  const preview = `${mockup}.querySelector('details[data-preview-frames]')`;
  const previewSummary = `${preview}.querySelector(':scope > summary')`;
  assert.match(await run(`${previewSummary}.innerText`), /Preview[\s\S]*2 frames[\s\S]*Billing panel/);
  await run(`${previewSummary}.focus()`);
  assert.equal(await run(`document.activeElement === ${previewSummary}`), true);
  await key('keyDown', 'Enter', 'Enter', 13);
  await key('keyUp', 'Enter', 'Enter', 13);
  await wait(`${preview}.open && Boolean(${preview}.querySelector('figure'))`, 'Enter on the preview summary did not open it');
  assert.deepEqual(fixture.reads.previews, [fixture.state.ids.mockup], 'opening the preview reads it once');
  await key('keyDown', ' ', 'Space', 32);
  await key('keyUp', ' ', 'Space', 32);
  await wait(`!${preview}.open`, 'Space on the preview summary did not close it');
  assert.equal(fixture.reads.previews.length, 1, 'closing and reopening must not re-read a preview it already has');
  await run(`${previewSummary}.click()`);
  await wait(`${preview}.open`, 'the preview did not reopen');

  // 3. What is drawn is the data: a caption that says what it is, the frame's blocks, and the block text verbatim - the
  // markup-looking string is characters in a text node, not an element.
  const figure = `${preview}.querySelector('figure')`;
  assert.match(await run(`${figure}.querySelector('figcaption').innerText`),
    /Billing panel[\s\S]*static layout[\s\S]*2 frames[\s\S]*nothing interactive[\s\S]*One invoice, then two\./);
  const firstFrame = `${figure}.querySelector('[role="group"]')`;
  assert.equal(await run(`${firstFrame}.getAttribute('aria-label')`), 'Frame 1: Before');
  assert.ok(await run(`${firstFrame}.innerText.includes('<b>bold</b> & <img src=x onerror="alert(1)">')`),
    'block text must be rendered verbatim');
  assert.equal(await run(`Boolean(${firstFrame}.querySelector('b, img, iframe, script, object, embed, svg, a, form, input, button'))`), false,
    'the preview draws no element that can load, navigate. submit or execute');
  // The block set has no link, image, style or handler in it, so no such attribute can appear in the rendered preview either.
  assert.deepEqual(await run(`[...${figure}.querySelectorAll('*')].flatMap(element =>
    [...element.attributes].map(attribute => attribute.name)).filter(name => /^(href|src|srcset|action|formaction|style|sandbox|srcdoc|target|on)/.test(name))`), [],
  'the preview carries no attribute that could load, navigate, style or run something');
  // A mockup's control-shaped label is a span: there is no button element to press.
  assert.ok(await run(`[...${firstFrame}.querySelectorAll('span')].some(span => span.textContent === 'Save')`));

  // 4. The frames are chosen by trusted radio controls: the first is selected, and an arrow key moves to the second, which
  // redraws the layout in place - still the same inert text.
  const radios = `[...${preview}.querySelectorAll('fieldset input[type="radio"]')]`;
  assert.equal(await run(`${radios}.length`), 2);
  assert.equal(await run(`(${radios}.map(radio => radio.checked).join())`), 'true,false');
  await run(`${radios}[0].focus()`);
  await key('keyDown', 'ArrowRight', 'ArrowRight', 39);
  await key('keyUp', 'ArrowRight', 'ArrowRight', 39);
  await wait(`(${radios}.map(radio => radio.checked).join()) === 'false,true'`, 'the arrow key did not select the second frame');
  const secondFrame = `${preview}.querySelector('[role="group"]')`;
  assert.equal(await run(`${secondFrame}.getAttribute('aria-label')`), 'Frame 2: After');
  assert.ok(await run(`${secondFrame}.innerText.includes('Two invoices are listed.')`), 'the second frame did not redraw');
  assert.ok(await run(`${secondFrame}.innerText.includes('March')`), 'the second frame list did not redraw');

  // 5. Nothing external was requested: every request the browser made was to this relay, and the preview was exactly one of
  // them. The page's own CSP (`default-src 'none'`) is still intact - a violation would be a security log entry.
  const external = requests.filter(entry => !entry.url.startsWith(base));
  assert.deepEqual(external, [], 'the preview must not load anything outside this origin');
  assert.equal(requests.filter(entry => entry.url.includes('/preview')).length, 1, 'the preview is read once, from this origin');
  assert.deepEqual(security, []);

  // 6. A preview that cannot be read says so, keeps the item's text, and leaves the response form usable: the response is
  // the item, the picture is optional.
  await run(`${disclosure(broken)}.querySelector(':scope > summary').click()`);
  await wait(`${disclosure(broken)}.open`, 'the failing report card did not open');
  const brokenPreview = `${broken}.querySelector('details[data-preview-frames]')`;
  await run(`${brokenPreview}.querySelector(':scope > summary').click()`);
  await wait(`${brokenPreview}.innerText.includes('unreachable') || ${brokenPreview}.innerText.includes('failed')`,
    'a failed preview read said nothing');
  assert.ok(await run(`${brokenPreview}.innerText.includes('The item’s text above is the whole item.')`),
    'the failure must point back at the item text');
  assert.equal(await run(`Boolean(${broken}.querySelector('textarea'))`), true, 'a failed preview must not disable the response form');
  assert.deepEqual(fixture.reads.previews, [fixture.state.ids.mockup, fixture.state.ids.broken]);

  // 7. The response semantics are the ones that were there before: the same form, the same route, the same receipt, and the
  // card leaves the open list. Opening a preview did not change what a response is.
  await run(`(() => {
    const form = ${mockup}.querySelector('textarea');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(form, 'The after frame is better.');
    form.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await run(`[...${mockup}.querySelectorAll('button')].find(button => button.textContent.trim() === 'Send review').click()`);
  await wait(`document.querySelector('#inbox-panel [data-card="task:${fixture.state.ids.mockup}"]') === null`,
    'the answered report card did not leave the list');
  assert.deepEqual(fixture.reads.responds, [{ itemId: fixture.state.ids.mockup, body: { answer: 'The after frame is better.' } }]);
  assert.equal(fixture.reads.previews.length, 2, 'responding must not read another preview');
  assert.deepEqual(security, []);
});

// A preview whose payload the test can hold: one open report, two stages, the first with a labelled pair of synthetic PNGs
// and an ordinary two-node Mermaid flowchart. Opening the preview asks the pod for the payload and the pod answers only when
// the test releases it, so the test can put the disclosure back how it found it *while the read is in flight* and then see
// what the workspace does with an answer that arrives with nothing on screen. Everything is benign synthetic data: two
// flat-colour 4x3 PNGs from the fixture and a short flowchart.
function heldPreviewFixture() {
  const TASK = 'b5'.repeat(16);
  const ITEM = 'c6'.repeat(16);
  const before = '1a'.repeat(16);
  const after = '2b'.repeat(16);
  const bytes = new Map([[before, pngBytes(4, 3, [40, 120, 60])], [after, pngBytes(4, 3, [40, 60, 180])]]);
  const preview = {
    title: 'Checkout review',
    caption: 'One step, then the same step after the change.',
    frames: [
      { label: 'Before', blocks: [
        { kind: 'text', text: 'The first step is one panel.' },
        { kind: 'mermaid', title: 'Flow', source: 'flowchart LR\n  A[Start] --> B[End]' },
      ], images: {
        before: { asset: before, alt: 'Checkout panel before the change' },
        after: { asset: after, alt: 'Checkout panel after the change' },
      } },
      { label: 'After', blocks: [{ kind: 'text', text: 'The second stage is the same panel.' }] },
    ],
  };
  const reads = { previews: [], assets: [] };
  // A held read: the pod keeps the response open until the test releases it, one release per held read.
  const holds = [];
  const release = () => holds.shift()?.();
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
      return send({ items: [
        { id: ITEM, taskId: TASK, taskTitle: 'Checkout review', kind: 'report', prompt: 'Compare the two stages, then answer.',
          preview: { version: 1, frames: preview.frames.length, images: 1, title: preview.title },
          createdAt: '2026-01-05T09:00:00.000Z' },
      ] });
    }
    if (path === '/v1/workspace/counts') return send({ tasks: { running: 0, paused: 1 }, inbox: { questions: 0, reports: 1 } });
    // The payload read, under the delegated prefix the relay forwards and with the item in the query.
    if (path === `/v1/owner-workspace/inbox/${TASK}/preview`) {
      reads.previews.push(url.searchParams.get('item'));
      holds.push(() => send({ preview }));
      return undefined;
    }
    // One picture: the same prefix, the asset id as the fourth segment, and the item in the query. The answer is the
    // bounded JSON envelope the worker builds, never an image body.
    const asset = /^\/v1\/owner-workspace\/inbox\/([0-9a-f]{32})\/preview\/([0-9a-f]{32})$/.exec(path);
    if (asset) {
      const assetId = asset[2];
      reads.assets.push(assetId);
      if (asset[1] !== TASK || url.searchParams.get('item') !== ITEM || !bytes.has(assetId)) return send({ error: 'not_found' }, 404);
      const data = bytes.get(assetId);
      return send({ asset: { mime: 'image/png', width: 4, height: 3, bytes: data.length, data: data.toString('base64') } });
    }
    return send({ error: 'not_found' }, 404);
  }
  return { TASK, ITEM, before, after, preview, reads, handler, release, holds };
}

// The finding this test is the regression for: a `<details>` keeps its closed children in the document, so a payload that
// landed after the owner closed the disclosure used to draw its stage anyway - mounting the diagram, which imports
// `/vendor/pele.js`, and the pictures, which the browser fetches - for a preview that was not on screen. The test holds the
// read's answer, closes the disclosure, releases the answer, and then waits for the payload to be *held as state* (the
// disclosure says `ready`) while asserting that nothing was drawn or fetched. Reopening draws the picture and the diagram
// from the payload already in hand, without a second read, and keeps the stage the reader had chosen.
test('a preview answer that lands while its disclosure is closed draws and fetches nothing until it is reopened', {
  timeout: 120_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const fixture = heldPreviewFixture();
  t.after(() => { fixture.holds.length = 0; });
  const { base } = await startRelay(t, { dir: builtDir, workerRoute: fixture.handler, relayEnv: { MANOLO_WORK_SESSION_AGENT: 'primary' } });
  const { command, run, security, requests } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Emulation.setDeviceMetricsOverride', { width: 900, height: 1200, deviceScaleFactor: 1, mobile: false });
  await command('Page.navigate', { url: `${base}/next-workspace/` });
  const wait = async (js, label) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await run(js)) return;
      await sleep(50);
    }
    assert.fail(label);
  };
  // The browser's own list of what it asked for, so "nothing was fetched" is the browser's fact and not the page's promise.
  const rendererRequests = () => requests.filter(entry => entry.url.endsWith('/vendor/pele.js'));
  const pictureRequests = () => requests.filter(entry => /\/inbox\/[0-9a-f]{32}\/preview\/[0-9a-f]{32}\?item=/.test(entry.url));
  // The pod's own list, which is a different process from the page: a read the page has already started is not a read the
  // pod has answered yet.
  const until = async (check, label) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (check()) return;
      await sleep(25);
    }
    assert.fail(label);
  };
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'workspace did not load');
  await run(`document.querySelector('#inbox-tab').click()`);
  await wait(`document.querySelectorAll('#inbox-panel [data-list="reports"] > li').length === 1`, 'the report card did not load');

  const card = `document.querySelector('#inbox-panel [data-card="task:${fixture.ITEM}"]')`;
  const preview = `${card}.querySelector('details[data-preview-frames]')`;
  const previewSummary = `${preview}.querySelector(':scope > summary')`;
  assert.equal(await run(`${preview}?.dataset.previewFrames`), '2');
  assert.equal(await run(`${preview}?.dataset.previewImages`), '1');

  // 1. Open the card, then the preview: one payload read, held by the pod, and nothing drawn, fetched or imported yet.
  await run(`(() => { const disclosure = ${card}.querySelector(':scope > details');
    if (!disclosure.open) disclosure.querySelector(':scope > summary').click(); })()`);
  await wait(`${card}.querySelector(':scope > details').open`, 'the report card did not open');
  await run(`${previewSummary}.click()`);
  await wait(`${preview}.open && ${preview}.dataset.previewState === 'loading'`, 'opening the preview did not start its read');
  await until(() => fixture.reads.previews.length === 1 && fixture.holds.length === 1, 'the pod never saw the preview read');
  assert.deepEqual(fixture.reads.previews, [fixture.ITEM], 'opening the preview reads it once');
  assert.deepEqual(fixture.reads.assets, [], 'a read in flight fetches no picture');
  assert.deepEqual(rendererRequests(), [], 'a read in flight loads no renderer');

  // 2. Close it again while that read is still in flight, and only then let the pod answer.
  await run(`${previewSummary}.click()`);
  await wait(`!${preview}.open`, 'the preview did not close');
  await until(() => fixture.holds.length === 1, 'the held read was never registered');
  fixture.release();
  // The payload is *in hand* - a closed disclosure does not stop the answer it asked for - and that is exactly the state
  // the finding was about: the answer lands with nothing on screen.
  await wait(`${preview}.dataset.previewState === 'ready'`, 'the held preview answer never landed');
  // Give a mounting effect every chance to run before claiming it did not: the renderer import and the pictures are both
  // requests this browser would have made within a frame or two of the answer.
  await sleep(500);
  assert.equal(await run(`Boolean(${preview}.querySelector('figure'))`), false, 'a closed preview must draw no stage');
  assert.equal(await run(`Boolean(${preview}.querySelector('canvas'))`), false, 'a closed preview must hold no picture');
  assert.equal(await run(`Boolean(${preview}.querySelector('[data-mermaid-host]'))`), false, 'a closed preview must mount no diagram');
  assert.equal(await run(`Boolean(${preview}.querySelector('svg'))`), false, 'a closed preview must draw no diagram');
  assert.deepEqual(rendererRequests(), [], 'the renderer must not be imported for a closed preview');
  assert.deepEqual(pictureRequests(), [], 'nor may a picture of a closed preview be fetched');
  assert.deepEqual(fixture.reads.assets, [], 'the pod was asked for no picture while the preview was closed');

  // 3. Reopen: the payload already in hand is drawn, with no second read.
  await run(`${previewSummary}.click()`);
  await wait(`${preview}.open && Boolean(${preview}.querySelector('figure'))`, 'reopening did not draw the payload it already had');
  assert.deepEqual(fixture.reads.previews, [fixture.ITEM], 'reopening draws the payload in hand rather than reading it again');
  const stage = `${preview}.querySelector('figure > [role="group"]')`;
  assert.equal(await run(`${stage}.getAttribute('aria-label')`), 'Frame 1: Before');
  // The picture is drawn on a canvas this component owns, from the JSON envelope: the only request is the stage's own read,
  // and what it produced are the pixels the pod captured (two flat-colour 4x3 PNGs).
  await wait(`(() => {
    const pictures = [...${stage}.querySelectorAll('canvas[data-preview-picture]')];
    return pictures.length === 2 && pictures.every(picture => !picture.hidden && picture.width === 4 && picture.height === 3 &&
      [...picture.getContext('2d').getImageData(1, 1, 1, 1).data].some(channel => channel > 0));
  })()`, 'the reopened stage’s pair did not draw');
  assert.deepEqual(await run(`[...${stage}.querySelectorAll('canvas[data-preview-picture]')].map(picture => picture.dataset.previewPicture)`),
    ['before', 'after']);
  assert.deepEqual(await run(`[...${stage}.querySelectorAll('canvas[data-preview-picture]')].map(picture => picture.getAttribute('role'))`),
    ['img', 'img']);
  assert.deepEqual(await run(`[...${stage}.querySelectorAll('canvas[data-preview-picture]')].map(picture => picture.getAttribute('aria-label'))`), [
    'Checkout panel before the change',
    'Checkout panel after the change',
  ]);
  assert.deepEqual([...fixture.reads.assets].sort(), [fixture.before, fixture.after].sort(), 'the reopened stage fetches its own pair');
  assert.deepEqual(pictureRequests().map(entry => new URL(entry.url).pathname),
    [fixture.before, fixture.after].map(id => `/api/agent-workspace/v1/inbox/${fixture.TASK}/preview/${id}`),
    'each side of the pair is read once, under the delegated prefix');
  // The ordinary synthetic diagram is drawn, by the workspace's own renderer, with its source beside it as text.
  await wait(`Boolean(${stage}.querySelector('svg[role="img"]'))`, 'the reopened diagram did not render');
  assert.deepEqual(rendererRequests().map(entry => new URL(entry.url).pathname), ['/vendor/pele.js'],
    'the renderer is imported once, when the stage is on screen');
  assert.match(await run(`${stage}.innerText`), /Mermaid source/);

  // 4. A chosen stage survives closing and reopening: the second stage is drawn again, and it asks for no picture because it
  //    has none.
  const radios = `[...${preview}.querySelectorAll('fieldset input[type="radio"]')]`;
  await run(`(() => { const radio = ${radios}[1]; radio.click(); })()`);
  await wait(`(${radios}.map(radio => radio.checked).join()) === 'false,true'`, 'the second stage was not selected');
  await wait(`${stage}.getAttribute('aria-label') === 'Frame 2: After'`, 'the second stage did not render');
  assert.ok(await run(`${stage}.innerText.includes('The second stage is the same panel.')`), 'the second stage kept its text');
  const picturesBefore = fixture.reads.assets.length;
  await run(`${previewSummary}.click()`);
  await wait(`!${preview}.open`, 'the preview did not close again');
  assert.equal(await run(`Boolean(${preview}.querySelector('figure'))`), false, 'a closed preview draws no stage, again');
  await run(`${previewSummary}.click()`);
  await wait(`${preview}.open && ${stage}.getAttribute('aria-label') === 'Frame 2: After'`,
    'reopening lost the stage the reader had chosen');
  assert.equal(fixture.reads.assets.length, picturesBefore, 'a stage without a picture fetched none');

  // 5. Nothing left this origin and the page's CSP was never violated, as for every other preview.
  assert.deepEqual(requests.filter(entry => !entry.url.startsWith(base)), [], 'the preview loads nothing outside this origin');
  assert.deepEqual(security, []);
});

// The joint review example with pull request #44: the Chat turn stages, translated into four preview frames. The worker
// fixture below serves `fixtures/inbox-preview/chat-turn-comparison.json` as the one open report, so what this test draws
// is exactly the file a reviewer reads - and nothing from `fixtures/chat-turn-stages/` is loaded, served or embedded:
// #44's interactive page stays its own standalone prototype and only its stage facts were written down as blocks.
function chatComparisonFixture(preview) {
  const taskId = 'c'.repeat(32);
  const itemId = 'e'.repeat(32);
  const title = preview.title;
  const reads = { previews: [] };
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
      return send({ items: [{ id: itemId, taskId, taskTitle: 'Chat comparison', kind: 'report',
        prompt: 'Compare the four frames, then answer.',
        preview: { version: 1, frames: preview.frames.length, ...(title !== undefined && { title }) },
        createdAt: '2026-01-04T09:00:00.000Z' }] });
    }
    if (path === '/v1/workspace/counts') return send({ tasks: { running: 0, paused: 1 }, inbox: { questions: 0, reports: 1 } });
    const read = /^\/v1\/owner-workspace\/inbox\/[0-9a-f]{32}\/preview$/.exec(path);
    if (read) {
      reads.previews.push(url.searchParams.get('item'));
      return req.method === 'GET' ? send({ preview }) : send({ error: 'method_not_allowed' }, 405);
    }
    return send({ error: 'not_found' }, 404);
  }
  return { taskId, itemId, reads, handler };
}

test('the joint Chat-comparison preview draws both designs in the real Inbox UI, with the answer text in its own block', {
  timeout: 90_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const file = JSON.parse(await readFile(new URL('../fixtures/inbox-preview/chat-turn-comparison.json', import.meta.url), 'utf8'));
  const fixture = chatComparisonFixture(file.preview);
  const { base } = await startRelay(t, { dir: builtDir, workerRoute: fixture.handler, relayEnv: { MANOLO_WORK_SESSION_AGENT: 'primary' } });
  const { command, run, security, requests } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Page.navigate', { url: `${base}/next-workspace/` });
  const wait = async (js, label) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await run(js)) return;
      await sleep(50);
    }
    assert.fail(label);
  };
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'workspace did not load');
  await run(`document.querySelector('#inbox-tab').click()`);
  await wait(`document.querySelectorAll('#inbox-panel [data-list="reports"] > li').length === 1`, 'the report card did not load');

  // The card is the item: its prompt, the reference to the four frames, and no payload until the preview is opened.
  // A card's key is its own item id (`task:<itemId>`), not the Task's: the same Task may have several cards over time.
  const card = `document.querySelector('#inbox-panel [data-card="task:${fixture.itemId}"]')`;
  assert.ok(await run(`(${card}.innerText || '').includes('Compare the four frames, then answer.')`),
    'the prompt is still the item');
  const preview = `${card}.querySelector('details[data-preview-frames]')`;
  assert.equal(await run(`${preview}?.dataset.previewFrames`), '4');
  assert.match(await run(`${preview}.querySelector(':scope > summary').innerText`), /Preview[\s\S]*4 frames[\s\S]*Chat turn status/);
  assert.deepEqual(fixture.reads.previews, [], 'an unopened preview must not be read');
  // The oldest open card opens itself, so the click only happens when this one is closed.
  await run(`(() => { const disclosure = ${card}.querySelector(':scope > details');
    if (!disclosure.open) disclosure.querySelector(':scope > summary').click(); })()`);
  await wait(`${card}.querySelector(':scope > details').open`, 'the report card did not open');
  await run(`${preview}.querySelector(':scope > summary').click()`);
  await wait(`Boolean(${preview}.querySelector('figure'))`, 'the preview did not open');
  assert.deepEqual(fixture.reads.previews, [fixture.itemId], 'opening the preview reads it once, from this origin');

  // The example's own title and caption: a reader who never opens the picture still has the words, and the figure says in
  // text what it is.
  const figure = `${preview}.querySelector('figure')`;
  assert.match(await run(`${figure}.querySelector('figcaption').innerText`),
    /Chat turn status · before and after[\s\S]*static layout[\s\S]*nothing interactive[\s\S]*same moment of one turn in both designs/);

  // The frame's blocks are drawn by the workspace: the status region is the frame's first element, and the ordinary text is
  // the second - a paragraph of its own whose characters are the answer text and nothing else. Both designs of the example
  // make the same claim, so the same DOM shape is asserted on every frame.
  const group = `${figure}.querySelector('[role="group"]')`;
  const frame = async () => ({
    label: await run(`${group}.getAttribute('aria-label')`),
    status: await run(`(${group}.children[0]?.innerText || '')`),
    statusTag: await run(`${group}.children[0]?.tagName`),
    prose: await run(`(${group}.children[1]?.innerText || '')`),
    proseTag: await run(`${group}.children[1]?.tagName`),
    children: await run(`${group}.children.length`),
  });
  const radios = `[...${preview}.querySelectorAll('fieldset input[type="radio"]')]`;
  assert.equal(await run(`${radios}.length`), 4);
  const choose = async (index, label) => {
    await run(`${radios}[${index}].click()`);
    await wait(`${group}.getAttribute('aria-label') === '${label}'`, `frame “${label}” did not render`);
    return frame();
  };

  // --- Design as it is: the activity sentence is present with no tool, absent with one, and the answer text is untouched.
  const todayQuiet = await choose(0, 'Frame 1: Chat today · no tool yet');
  assert.equal(todayQuiet.statusTag, 'DIV', 'the status region is a panel, not the answer paragraph');
  assert.match(todayQuiet.status, /Status[\s\S]*Running\./);
  assert.equal(todayQuiet.proseTag, 'P');
  assert.equal(todayQuiet.prose, 'The model is reading the build notes before it runs the tests.');
  assert.equal(todayQuiet.prose.includes('Running.'), false, 'the answer text must not carry the status sentence');
  const todayTool = await choose(1, 'Frame 2: Chat today · one tool running');
  assert.match(todayTool.status, /Status[\s\S]*No status sentence in this state\./);
  assert.equal(todayTool.status.includes('Running.'), false);
  // The transition: the status changed, the answer text did not, and it is still its own element in the same place.
  assert.equal(todayTool.prose, todayQuiet.prose, 'the ordinary text is identical on both sides of the transition');
  assert.equal(todayTool.proseTag, 'P');

  // --- The proposal: the region stays the first element and changes phase in place, with the round's tool results beside it.
  const proposedTool = await choose(2, 'Frame 3: Proposed · one tool running');
  assert.match(proposedTool.status, /Status[\s\S]*Using tools · 1 running/);
  assert.equal(proposedTool.proseTag, 'P');
  assert.ok(await run(`(${group}.innerText || '').includes('npm test -- --test-name-pattern=chat')`),
    'the running tool is drawn as its own panel');
  const proposedDone = await choose(3, 'Frame 4: Proposed · the round finished');
  assert.match(proposedDone.status, /Status[\s\S]*Tool round finished · waiting for the model/);
  assert.equal(proposedTool.statusTag, proposedDone.statusTag, 'the region keeps its place and kind across the transition');
  assert.notEqual(proposedDone.status, proposedTool.status, 'the region changed phase in place');
  assert.ok(await run(`(${group}.innerText || '').includes('shell · ok · 5.2s')`), 'the settled round is drawn as a list');
  assert.equal(await run(`${group}.querySelectorAll('ul li').length`), 2);
  assert.equal(proposedDone.proseTag, 'P');
  t.diagnostic(`drew 4 frames of the joint comparison: ${[todayQuiet, todayTool, proposedTool, proposedDone].map(drawn => drawn.label).join(' / ')}`);

  // Nothing in the picture can load, navigate, submit, style or run: the renderer's own elements only, the example's text as
  // characters. The one interactive element the figure has is the workspace's own frame chooser - a native radio group this
  // file draws, never something the preview asked for - so it is named here rather than excluded silently.
  assert.equal(await run(`Boolean(${group}.querySelector('iframe, script, link, img, svg, object, embed, a, form, input, button'))`), false,
    'the frame draws no element that can load, navigate, submit or execute');
  assert.deepEqual(await run(`[...${figure}.querySelectorAll('input, button')].map(element => element.type || element.tagName)`),
    ['radio', 'radio', 'radio', 'radio'], 'the only controls in the picture are the frame chooser the workspace draws');
  assert.deepEqual(await run(`[...${figure}.querySelectorAll('*')].flatMap(element =>
    [...element.attributes].map(attribute => attribute.name)).filter(name => /^(href|src|srcset|action|formaction|style|sandbox|srcdoc|target|on)/.test(name))`), [],
  'the preview carries no attribute that could load, navigate, style or run something');
  assert.deepEqual(requests.filter(entry => !entry.url.startsWith(base)), [], 'the preview must not load anything outside this origin');
  assert.equal(requests.filter(entry => entry.url.includes('/preview')).length, 1, 'the preview is read once');
  assert.deepEqual(security, []);

  // A reviewer can keep the picture: the same run writes one screenshot per design when asked, and writes nothing when not.
  // The frames are chosen again through the same radio group the test used, so the images are of the real control path.
  if (process.env.MANOLO_PREVIEW_SHOT) {
    await command('Emulation.setDeviceMetricsOverride', { width: 900, height: 1200, deviceScaleFactor: 1, mobile: false });
    const capture = async (name, index, label) => {
      await choose(index, label);
      await run(`${group}.scrollIntoView({ block: 'start' })`);
      const shot = await command('Page.captureScreenshot', { format: 'png' });
      const file = process.env.MANOLO_PREVIEW_SHOT.replace(/\.png$/i, `-${name}.png`);
      await writeFile(file, Buffer.from(shot.data, 'base64'));
      t.diagnostic(`screenshot ${file}`);
    };
    await capture('today', 1, 'Frame 2: Chat today · one tool running');
    await capture('proposed', 3, 'Frame 4: Proposed · the round finished');
  }
  // The prompt is still the item the owner answers: the preview changed neither the form nor its route.
  assert.equal(await run(`Boolean(${card}.querySelector('textarea'))`), true);
});


// A report whose stages each carry a labelled before/after pair, in the shape the contract defines: eight stages (so the
// trusted stage control is the labelled select the sixteen-stage design uses), one Mermaid diagram on the first stage and a
// source the renderer must refuse on the last, and one picture the pod will not serve so the failure path is drawn too. The
// bytes are benign synthetic PNGs of a flat colour; each stage's pair is a different colour, so a request for the wrong
// stage is visible rather than inferred. Nothing here is production data.
function imageStageFixture() {
  const TASK = 'a2'.repeat(16);
  const ITEM = 'b3'.repeat(16);
  const LEGACY_ITEM = 'c4'.repeat(16);
  const stageId = (stage, side) => `${String(stage).padStart(2, '0')}${side}${'0'.repeat(29)}`;
  const stages = Array.from({ length: 8 }, (_, index) => ({
    label: `Stage ${index + 1}: step ${index + 1}`,
    before: stageId(index + 1, 1),
    after: stageId(index + 1, 2),
    failed: index === 7 ? '9'.repeat(32) : undefined,
  }));
  // Distinct, valid PNGs: 4x3, one flat colour per side and stage.
  const bytes = new Map();
  for (const [index, stage] of stages.entries()) {
    bytes.set(stage.before, pngBytes(4, 3, [20 + index * 25, 120, 40]));
    bytes.set(stage.after, pngBytes(4, 3, [20 + index * 25, 40, 200]));
  }
  const preview = {
    title: 'Checkout · before and after',
    caption: 'The same two steps at every stage; only the panel changes.',
    frames: stages.map((stage, index) => ({
      label: stage.label,
      blocks: [
        ...(index === 0 ? [{ kind: 'text', text: 'Each stage is one pair of screenshots.' }] : []),
        ...(index === 0 ? [{ kind: 'mermaid', title: 'Flow', source: 'flowchart LR\n  A[Start] --> B[End]' }] : []),
        ...(index === 7 ? [{ kind: 'mermaid', source: 'this is not a diagram at all' }] : []),
      ],
      images: {
        before: { asset: stage.failed ?? stage.before, alt: `Checkout panel, stage ${index + 1}, before the change` },
        after: { asset: stage.after, alt: `Checkout panel, stage ${index + 1}, after the change` },
      },
    })),
  };
  const reads = { previews: [], assets: [] };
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
      return send({ items: [
        { id: ITEM, taskId: TASK, taskTitle: 'Checkout pairs', kind: 'report', prompt: 'Compare the eight stages, then answer.',
          preview: { version: 1, frames: stages.length, images: stages.length, title: preview.title },
          createdAt: '2026-01-04T09:00:00.000Z' },
        // An item written before this feature: its reference carries no pictures, and its text is the whole item.
        { id: LEGACY_ITEM, taskId: TASK, taskTitle: 'Checkout pairs', kind: 'report', prompt: 'LEGACY-PROMPT-MARKER',
          createdAt: '2026-01-03T09:00:00.000Z' },
      ] });
    }
    if (path === '/v1/workspace/counts') return send({ tasks: { running: 0, paused: 1 }, inbox: { questions: 0, reports: 2 } });
    // The payload and a picture of it, under the delegated prefix the relay forwards: the item is the query parameter, the
    // picture's id is the fourth segment, and a picture is a JSON envelope rather than an image body.
    const read = /^\/v1\/owner-workspace\/inbox\/([0-9a-f]{32})\/preview$/.exec(path);
    if (read) {
      reads.previews.push(url.searchParams.get('item'));
      if (read[1] !== TASK || url.searchParams.get('item') !== ITEM) return send({ error: 'not_found' }, 404);
      return req.method === 'GET' ? send({ preview }) : send({ error: 'method_not_allowed' }, 405);
    }
    const asset = /^\/v1\/owner-workspace\/inbox\/([0-9a-f]{32})\/preview\/([0-9a-f]{32})$/.exec(path);
    if (asset) {
      const assetId = asset[2];
      reads.assets.push(assetId);
      // The pod answers only its own pair and only the pictures its payload names; the unresolvable one is a 404, exactly as
      // the ledger answers another owner, another Task, another item or an id it never attached.
      if (asset[1] !== TASK || url.searchParams.get('item') !== ITEM || !bytes.has(assetId)) return send({ error: 'not_found' }, 404);
      const data = bytes.get(assetId);
      return send({ asset: { mime: 'image/png', width: 4, height: 3, bytes: data.length, data: data.toString('base64') } });
    }
    return send({ error: 'not_found' }, 404);
  }
  return { TASK, ITEM, LEGACY_ITEM, stages, preview, reads, handler };
}


test('a report’s before/after pairs and its Mermaid diagram render one stage at a time in the real Inbox UI', {
  timeout: 120_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const fixture = imageStageFixture();
  const { base } = await startRelay(t, { dir: builtDir, workerRoute: fixture.handler, relayEnv: { MANOLO_WORK_SESSION_AGENT: 'primary' } });
  const { command, run, security, requests } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Emulation.setDeviceMetricsOverride', { width: 900, height: 1400, deviceScaleFactor: 1, mobile: false });
  await command('Page.navigate', { url: `${base}/next-workspace/` });
  const wait = async (js, label) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await run(js)) return;
      await sleep(50);
    }
    assert.fail(label);
  };
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'workspace did not load');
  await run(`document.querySelector('#inbox-tab').click()`);
  await wait(`document.querySelectorAll('#inbox-panel [data-list="reports"] > li').length === 2`, 'the report cards did not load');

  const card = `document.querySelector('#inbox-panel [data-card="task:${fixture.ITEM}"]')`;
  const legacy = `document.querySelector('#inbox-panel [data-card="task:${fixture.LEGACY_ITEM}"]')`;
  // The legacy item is the whole item: no reference, no disclosure, and its own text untouched.
  assert.ok(await run(`(${legacy}.innerText || '').includes('LEGACY-PROMPT-MARKER')`), 'the older item still reads');
  assert.equal(await run(`Boolean(${legacy}.querySelector('details[data-preview-frames]'))`), false,
    'an item written before previews has no preview control');

  // Before anything is opened: the card is the prompt plus a reference, with the pair count and no picture.
  const preview = `${card}.querySelector('details[data-preview-frames]')`;
  assert.ok(await run(`(${card}.innerText || '').includes('Compare the eight stages, then answer.')`));
  assert.equal(await run(`${preview}?.dataset.previewFrames`), '8');
  assert.equal(await run(`${preview}?.dataset.previewImages`), '8');
  // `textContent`, not `innerText`: the card's own disclosure is closed here, and the reference is a fact of the DOM rather
  // than of the layout the owner has not asked for yet.
  assert.match(await run(`${preview}.querySelector(':scope > summary').textContent`),
    /Preview[\s\S]*8 frames[\s\S]*8 before\/after pairs/);
  assert.equal(await run(`Boolean(${preview}.querySelector('canvas'))`), false, 'an unopened preview holds no picture');
  assert.deepEqual(fixture.reads.previews, [], 'an unopened preview is not read');
  assert.deepEqual(fixture.reads.assets, [], 'and no picture is fetched');
  // The reference and the card carry no alt text and no asset id.
  assert.equal(await run(`(${card}.innerText || '').includes('Checkout panel, stage')`), false);

  // Open the card and then the preview: one payload read, and one stage's pair.
  await run(`(() => { const disclosure = ${card}.querySelector(':scope > details');
    if (!disclosure.open) disclosure.querySelector(':scope > summary').click(); })()`);
  await wait(`${card}.querySelector(':scope > details').open`, 'the report card did not open');
  await run(`${preview}.querySelector(':scope > summary').click()`);
  await wait(`Boolean(${preview}.querySelector('figure'))`, 'the preview did not open');
  assert.deepEqual(fixture.reads.previews, [fixture.ITEM], 'opening the preview reads it once');
  // Drawn, not merely requested: each side of the pair is a canvas the component painted from the JSON envelope, so the test
  // waits for both surfaces and then checks the pixels the pod captured.
  await wait(`(() => {
    const pictures = [...${preview}.querySelectorAll('canvas[data-preview-picture]')];
    return pictures.length === 2 && pictures.every(picture => !picture.hidden && picture.width > 0 && picture.height > 0);
  })()`, 'the first stage’s pair did not draw');
  assert.deepEqual(await run(`[...${preview}.querySelectorAll('canvas[data-preview-picture]')].map(picture => [picture.width, picture.height])`),
    [[4, 3], [4, 3]], 'the bytes the pod served are the pictures on screen');
  assert.deepEqual([...fixture.reads.assets].sort(), [fixture.stages[0].before, fixture.stages[0].after].sort(),
    'only the open stage’s pictures are fetched');

  const figure = `${preview}.querySelector('figure')`;
  const stage = `${figure}.querySelector('[role="group"]')`;
  const pair = `${stage}.querySelectorAll('figure[data-preview-image]')`;
  const drawn = async () => ({
    label: await run(`${stage}.getAttribute('aria-label')`),
    roles: await run(`[...${pair}].map(element => element.dataset.previewImage)`),
    captions: await run(`[...${pair}].map(element => element.querySelector('figcaption').textContent)`),
    alts: await run(`[...${pair}].map(element => element.querySelector('canvas[data-preview-picture]')?.getAttribute('aria-label') ?? null)`),
    pictures: await run(`[...${pair}].map(element => {
      const picture = element.querySelector('canvas[data-preview-picture]');
      return picture && !picture.hidden ? [picture.width, picture.height] : null;
    })`),
  });
  const first = await drawn();
  assert.equal(first.label, 'Frame 1: Stage 1: step 1');
  assert.deepEqual(first.roles, ['before', 'after']);
  // A labelled pair with alt text a reader who cannot see the picture can use, and a request built only from the pair the
  // card was rendered for and the id the payload named.
  assert.deepEqual(first.captions, ['Before', 'After']);
  assert.deepEqual(first.alts, ['Checkout panel, stage 1, before the change', 'Checkout panel, stage 1, after the change']);
  assert.deepEqual(first.pictures, [[4, 3], [4, 3]], 'the first stage drew the two pictures its own pair names');
  assert.deepEqual(fixture.reads.assets, [fixture.stages[0].before, fixture.stages[0].after],
    'and it asked for exactly those two, in that order');

  // Side by side on a desktop-width viewport, stacked when the column is narrow: the workspace's layout, decided by the
  // viewport, and nothing the payload can influence.
  const layout = async () => run(`(() => {
    const [left, right] = [...${pair}].map(element => element.getBoundingClientRect());
    return { sideBySide: Math.abs(left.top - right.top) < 4 && left.right <= right.left + 1, stacked: right.top >= left.bottom - 1 };
  })()`);
  assert.deepEqual(await layout(), { sideBySide: true, stacked: false });
  await command('Emulation.setDeviceMetricsOverride', { width: 420, height: 1200, deviceScaleFactor: 1, mobile: false });
  await wait(`innerWidth === 420`, 'the narrow viewport did not apply');
  assert.deepEqual(await layout(), { sideBySide: false, stacked: true }, 'a narrow column stacks the pair');

  // The Mermaid diagram of the first stage: drawn by the bundled, bounded renderer with no links or images, its source kept
  // as the text alternative beside it.
  await wait(`Boolean(${stage}.querySelector('svg[role="img"]'))`, 'the Mermaid diagram did not render');
  assert.equal(await run(`Boolean(${stage}.querySelector('svg[role="img"] a, svg[role="img"] image, svg[role="img"] foreignObject'))`), false,
    'the diagram carries no link, image or embedded document');
  assert.match(await run(`${stage}.innerText`), /Mermaid source/);
  assert.equal(await run(`Boolean(${stage}.querySelector('details pre code'))`), true,
    'the source stays on screen as the text alternative');

  // One stage change: the next stage's pair is fetched, the previous one is not fetched again, and the diagram of the new
  // stage is not invented.
  const select = `${figure}.querySelector('select')`;
  assert.ok(await run(`Boolean(${select})`), 'eight stages are chosen with the labelled select');
  await run(`(() => { const element = ${select}; element.value = '1'; element.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await wait(`${stage}.getAttribute('aria-label') === 'Frame 2: Stage 2: step 2'`, 'the second stage did not render');
  await wait(`([...${pair}].length === 2 && [...${pair}].every(element => {
    const picture = element.querySelector('canvas[data-preview-picture]');
    return picture && !picture.hidden && picture.width > 0;
  }))`, 'the second stage’s pair did not draw');
  assert.deepEqual([...fixture.reads.assets].sort(), [
    fixture.stages[0].before, fixture.stages[0].after, fixture.stages[1].before, fixture.stages[1].after,
  ].sort(), 'each stage fetches its own pair, and only when it is drawn');
  assert.equal(await run(`Boolean(${stage}.querySelector('svg[role="img"]'))`), false, 'a stage without a diagram draws none');

  // The last stage carries a diagram the renderer refuses, and a picture the pod will not serve: both are worded, neither
  // is invented, and the stage's text stays whole.
  await run(`(() => { const element = ${select}; element.value = '7'; element.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await wait(`${stage}.getAttribute('aria-label') === 'Frame 8: Stage 8: step 8'`, 'the last stage did not render');
  await wait(`Boolean(${pair}[0].querySelector('p'))`, 'the refused picture is worded');
  assert.match(await run(`${pair}[0].innerText`), /could not be loaded/);
  assert.equal(await run(`Boolean(${pair}[0].querySelector('canvas[data-preview-picture]:not([hidden])'))`), false,
    'a refused picture draws no picture');
  assert.equal(await run(`Boolean(${pair}[1].querySelector('canvas[data-preview-picture]:not([hidden])'))`), true,
    'the other side of the pair still draws');
  assert.equal(await run(`Boolean(${stage}.querySelector('svg[role="img"]'))`), false,
    'a source the renderer refuses is not replaced by a drawing');
  assert.match(await run(`${stage}.innerText`), /this is not a diagram at all/, 'and the source stays visible as text');

  // Everything the picture is, is data: no element or attribute that loads, navigates, styles or runs anything beyond the
  // two pictures and the diagram the workspace itself produced.
  assert.deepEqual(await run(`[...${figure}.querySelectorAll('*')].flatMap(element =>
    [...element.attributes].map(attribute => attribute.name)).filter(name => /^(href|srcset|action|style|sandbox|srcdoc|target|on)/.test(name))`), []);
  assert.deepEqual(await run(`[...${figure}.querySelectorAll('a, iframe, form, object, embed, link')].map(element => element.tagName)`), []);
  assert.deepEqual(requests.filter(entry => !entry.url.startsWith(base)), [], 'the preview loads nothing outside this origin');
  assert.deepEqual(security, []);
});


// Two display bugs an independent review found by looking at the built Inbox, drawn by the smallest report that shows
// either: a stage whose picture the pod will not serve followed by a healthy stage (and back), and two adjacent stages
// whose Mermaid diagrams differ. Both are about *state and DOM that outlive the stage they belong to* - a failed picture
// that hid the next stage's healthy one, and a diagram that stayed on screen after the stage changed - so the test drives
// the real stage control back and forth and asserts what is on screen each time, not merely that something is.
//
// Everything is benign synthetic data: flat-colour 4x3 PNGs from the fixture, and two short flowcharts. The missing picture
// is an id this pod does not hold, which is exactly what a picture past its retention returns.
function stageSwitchFixture() {
  const TASK = 'a3'.repeat(16);
  const ITEM = 'b4'.repeat(16);
  const asset = (stage, side) => `${String(stage).padStart(2, '0')}${side}${'0'.repeat(29)}`;
  const MISSING = '9'.repeat(32);
  const stages = [
    { label: 'Stage 1: alpha', diagram: 'flowchart LR\n  A[Alpha start] --> B[Alpha end]' },
    { label: 'Stage 2: beta', diagram: 'flowchart LR\n  X[Beta start] --> Y[Beta end]' },
    { label: 'Stage 3: unreadable' },
  ];
  const bytes = new Map();
  for (const [index, stage] of stages.entries()) {
    stage.before = asset(index + 1, 1);
    stage.after = asset(index + 1, 2);
    bytes.set(stage.before, pngBytes(4, 3, [30 + index * 40, 110, 60]));
    bytes.set(stage.after, pngBytes(4, 3, [30 + index * 40, 60, 190]));
  }
  const preview = {
    title: 'Checkout stages',
    frames: stages.map((stage, index) => ({
      label: stage.label,
      blocks: [
        { kind: 'text', text: `Stage ${index + 1} of the checkout flow.` },
        ...(stage.diagram ? [{ kind: 'mermaid', title: 'Flow', source: stage.diagram }] : []),
      ],
      images: {
        // The last stage's "before" is a picture the pod will not serve - the same 404 another owner's id, an item that is
        // gone or a capture retention dropped gives.
        before: { asset: index === 2 ? MISSING : stage.before, alt: `Checkout panel, stage ${index + 1}, before the change` },
        after: { asset: stage.after, alt: `Checkout panel, stage ${index + 1}, after the change` },
      },
    })),
  };
  const reads = { previews: [], assets: [] };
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
      return send({ items: [
        { id: ITEM, taskId: TASK, taskTitle: 'Checkout stages', kind: 'report', prompt: 'Review the three stages.',
          preview: { version: 1, frames: stages.length, images: stages.length, title: preview.title },
          createdAt: '2026-01-04T09:00:00.000Z' },
      ] });
    }
    if (path === '/v1/workspace/counts') return send({ tasks: { running: 0, paused: 1 }, inbox: { questions: 0, reports: 1 } });
    const read = /^\/v1\/owner-workspace\/inbox\/([0-9a-f]{32})\/preview$/.exec(path);
    if (read) {
      reads.previews.push(url.searchParams.get('item'));
      if (read[1] !== TASK || url.searchParams.get('item') !== ITEM) return send({ error: 'not_found' }, 404);
      return send({ preview });
    }
    const picture = /^\/v1\/owner-workspace\/inbox\/([0-9a-f]{32})\/preview\/([0-9a-f]{32})$/.exec(path);
    if (picture) {
      const assetId = picture[2];
      reads.assets.push(assetId);
      if (picture[1] !== TASK || url.searchParams.get('item') !== ITEM || !bytes.has(assetId)) return send({ error: 'not_found' }, 404);
      const data = bytes.get(assetId);
      return send({ asset: { mime: 'image/png', width: 4, height: 3, bytes: data.length, data: data.toString('base64') } });
    }
    return send({ error: 'not_found' }, 404);
  }
  return { TASK, ITEM, MISSING, stages, preview, reads, handler };
}


test('a stage change redraws what belongs to the stage: a healthy pair after an unreadable one, and the next diagram', {
  timeout: 120_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const fixture = stageSwitchFixture();
  const { base } = await startRelay(t, { dir: builtDir, workerRoute: fixture.handler, relayEnv: { MANOLO_WORK_SESSION_AGENT: 'primary' } });
  const { command, run, security, requests } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Emulation.setDeviceMetricsOverride', { width: 900, height: 1400, deviceScaleFactor: 1, mobile: false });
  await command('Page.navigate', { url: `${base}/next-workspace/` });
  const wait = async (js, label) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await run(js)) return;
      await sleep(50);
    }
    assert.fail(label);
  };
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'workspace did not load');
  await run(`document.querySelector('#inbox-tab').click()`);
  await wait(`document.querySelectorAll('#inbox-panel [data-list="reports"] > li').length === 1`, 'the report card did not load');

  const card = `document.querySelector('#inbox-panel [data-card="task:${fixture.ITEM}"]')`;
  await run(`(() => { const disclosure = ${card}.querySelector(':scope > details');
    if (!disclosure.open) disclosure.querySelector(':scope > summary').click(); })()`);
  await wait(`${card}.querySelector(':scope > details').open`, 'the report card did not open');
  const preview = `${card}.querySelector('details[data-preview-frames]')`;
  await run(`${preview}.querySelector(':scope > summary').click()`);
  await wait(`Boolean(${preview}.querySelector('figure'))`, 'the preview did not open');

  const figure = `${preview}.querySelector('figure')`;
  const stage = `${figure}.querySelector('[role="group"]')`;
  const pair = `${stage}.querySelectorAll('figure[data-preview-image]')`;
  // Three stages are chosen with the trusted radio group, and the stage on screen is the first one.
  const radios = `[...${figure}.querySelectorAll('fieldset input[type="radio"]')]`;
  assert.equal(await run(`${radios}.length`), 3);
  assert.equal(await run(`${stage}.getAttribute('aria-label')`), 'Frame 1: Stage 1: alpha');

  const loaded = `([...${pair}].length === 2 && [...${pair}].every((element) => {
    const picture = element.querySelector('canvas[data-preview-picture]');
    return picture && !picture.hidden && picture.width > 0;
  }))`;
  const diagrams = `([...${stage}.querySelectorAll('svg[role="img"]')].map((svg) => svg.textContent))`;
  const choose = async (at, label) => {
    await run(`${radios}[${at}].click()`);
    await wait(`${stage}.getAttribute('aria-label') === 'Frame ${at + 1}: ${label}'`, `stage ${at + 1} did not render`);
  };

  // 1. The first stage: its pair is drawn and its diagram is the first source, once.
  await wait(loaded, 'the first stage’s pair did not load');
  await wait(`${diagrams}.length === 1`, 'the first diagram did not render');
  assert.match(await run(`${diagrams}[0]`), /Alpha start/);
  assert.equal(await run(`${pair}[0].querySelector('canvas[data-preview-picture]').width`), 4, 'the bytes served are the picture drawn');

  // 2. The adjacent stage, with a *different* diagram. The renderer replaces its fence with a drawing, so this is the case
  //    where a subtree React also reconciled would keep the previous stage's SVG: exactly one diagram, and it is this
  //    stage's.
  await choose(1, 'Stage 2: beta');
  await wait(loaded, 'the second stage’s pair did not load');
  await wait(`${diagrams}.length === 1 && /Beta start/.test(${diagrams}[0])`, 'the second stage’s diagram did not replace the first');
  assert.equal(await run(`/Alpha start/.test(${stage}.innerText)`), false, 'the previous stage’s diagram is gone');
  assert.equal(await run(`${stage}.querySelectorAll('.md-diagram').length`), 1, 'and only one drawing is in the page');
  // The source of the diagram on screen is this stage's own: the text alternative follows the drawing.
  assert.match(await run(`${stage}.querySelector('details pre code').textContent`), /Beta start/);

  // 3. The stage whose "before" the pod will not serve: worded in place, the other side still drawn.
  await choose(2, 'Stage 3: unreadable');
  await wait(`Boolean(${pair}[0].querySelector('p'))`, 'the unreadable picture is not worded');
  assert.match(await run(`${pair}[0].innerText`), /could not be loaded/);
  assert.equal(await run(`Boolean(${pair}[0].querySelector('canvas[data-preview-picture]:not([hidden])'))`), false);
  await wait(`Boolean(${pair}[1].querySelector('canvas[data-preview-picture]:not([hidden])'))`,
    'the other side of the unreadable stage did not draw');
  assert.equal(await run(`${diagrams}.length`), 0, 'a stage with no diagram draws none');

  // 4. Back to the first stage: the healthy pair is drawn again. The failure belonged to the picture that failed, so it
  //    cannot follow the reader to a stage whose picture is fine - which is the bug this test exists for.
  await choose(0, 'Stage 1: alpha');
  await wait(loaded, 'the first stage’s pair did not come back after a failed stage');
  assert.equal(await run(`${pair}[0].innerText.includes('could not be loaded')`), false, 'no failure wording on a healthy stage');
  assert.equal(await run(`${pair}[0].querySelector('canvas[data-preview-picture]').width`), 4);
  await wait(`${diagrams}.length === 1 && /Alpha start/.test(${diagrams}[0])`, 'the first stage’s diagram did not come back');

  // 5. And back to the unreadable stage: its failure is still its own, which is what says the reset is per picture rather
  //    than a failure being forgotten altogether.
  await choose(2, 'Stage 3: unreadable');
  await wait(`Boolean(${pair}[0].querySelector('p')) && /could not be loaded/.test(${pair}[0].innerText)`,
    'the unreadable picture is worded again');
  assert.equal(await run(`Boolean(${pair}[0].querySelector('canvas[data-preview-picture]:not([hidden])'))`), false,
    'a refused picture draws no picture');

  // Each stage asked only for its own pair, and only while it was on screen: the lazy stage read the contract promises, and
  // no stage's picture is fetched while another stage is drawn. Measured here rather than assumed: a stage the reader
  // returns to is a stage drawn again, and a picture is read when its stage is drawn - the read is a `no-store` JSON request,
  // so nothing of it survives the stage, which is why the first stage reads its pair twice and the second, drawn once, reads
  // its pair once. The refused id is asked for exactly as often: once per draw, never retried on its own.
  const stage1 = [fixture.stages[0].before, fixture.stages[0].after];
  const stage2 = [fixture.stages[1].before, fixture.stages[1].after];
  const counts = fixture.reads.assets.reduce((all, id) => ({ ...all, [id]: (all[id] ?? 0) + 1 }), {});
  assert.deepEqual(counts, {
    ...Object.fromEntries([...stage1, fixture.stages[2].after].map(id => [id, 2])),
    ...Object.fromEntries(stage2.map(id => [id, 1])),
    [fixture.MISSING]: 2,
  }, 'each stage reads its own pair when it is drawn, and nothing else');
  assert.deepEqual(security, []);
  assert.deepEqual(requests.filter(entry => !entry.url.startsWith(base)), [], 'the preview loads nothing outside this origin');
});

// One Task that opens a second, then a third, Inbox item in place of the one the owner just answered - which is exactly what
// the Task detail's single `<MockupPreview>` position sees. Each item's payload carries a unique marker, and the second
// item's read is deliberately slow, so the test can hold a read in flight across the switch.
function consecutiveTaskItemsFixture() {
  const TASK = 'f'.repeat(32);
  const items = ['FIRST-ITEM-MARKER', 'SECOND-ITEM-MARKER', 'THIRD-ITEM-MARKER'].map((marker, index) => ({
    id: String(index + 2).repeat(32), kind: 'report', prompt: `Review picture ${index + 1}.`, status: 'open',
    // The reference a routine read carries: a version, a frame count and a title - never the payload.
    preview: { version: 1, frames: 2, title: `Picture ${index + 1}` },
    marker, delay: index === 1 ? 900 : 0,
  }));
  const payload = item => ({
    caption: `Caption ${item.marker}`,
    frames: [
      { label: 'One', blocks: [{ kind: 'text', text: `Body ${item.marker}` }] },
      { label: 'Two', blocks: [{ kind: 'text', text: 'Second frame.' }] },
    ],
  });
  const state = { index: 0, items };
  const reads = { previews: [], responds: [] };
  const view = item => ({
    id: item.id, kind: item.kind, prompt: item.prompt, status: item.status, preview: item.preview,
    createdAt: '2026-01-05T09:00:00.000Z',
  });
  function handler(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;
    const send = (body, code = 200) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.headers['x-manolo-owner'] !== 'owner') return send({ error: 'not_found' }, 404);
    if (path === '/v1/conversations') return send({ turns: [] });
    if (path === '/v1/tasks/events') return send({ events: [] });
    if (path === '/v1/inbox') return send({ questions: [] });
    if (path === '/v1/tasks/inbox') return send({ items: [] });
    if (path === '/v1/workspace/counts') return send({ tasks: { running: 0, paused: 1 }, inbox: { questions: 0, reports: 0 } });
    if (path === '/v1/tasks') {
      return send({
        active: [{ id: TASK, title: 'Consecutive items', status: 'waiting', scheduled: false,
          createdAt: '2026-01-05T09:00:00.000Z' }],
        history: [], blueprints: [],
      });
    }
    if (path === `/v1/tasks/${TASK}`) {
      const active = state.items[state.index];
      return send({
        task: { id: TASK, title: 'Consecutive items', status: 'waiting', scheduled: false,
          createdAt: '2026-01-05T09:00:00.000Z', input: 'Do the work.',
          items: [view(active)], activeItem: view(active), progress: [] },
        transcript: [{ role: 'user', text: 'Do the work.' }],
      });
    }
    const preview = new RegExp(`^/v1/owner-workspace/inbox/${TASK}/preview$`).exec(path);
    if (preview) {
      const itemId = url.searchParams.get('item');
      const item = state.items.find(entry => entry.id === itemId);
      reads.previews.push({ item: itemId, at: Date.now() });
      if (!item) return send({ error: 'not_found' }, 404);
      const answer = () => {
        try { send({ preview: payload(item) }); } catch { /* the browser may already have aborted the read */ }
      };
      return item.delay ? void setTimeout(answer, item.delay) : answer();
    }
    const respond = new RegExp(`^/v1/tasks/${TASK}/inbox/([0-9a-f]{32})/respond$`).exec(path);
    if (respond && req.method === 'POST') {
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        reads.responds.push({ item: respond[1], body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        if (respond[1] === state.items[state.index]?.id && state.index < state.items.length - 1) state.index += 1;
        send({ itemId: respond[1], taskId: TASK, status: 'answered', taskStatus: 'waiting' });
      });
      return undefined;
    }
    return send({ error: 'not_found' }, 404);
  }
  return { TASK, state, reads, handler };
}

test('a Task’s next Inbox item never shows the answered item’s preview, cached or delayed', {
  timeout: 120_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const fixture = consecutiveTaskItemsFixture();
  const { base } = await startRelay(t, { dir: builtDir, workerRoute: fixture.handler, relayEnv: { MANOLO_WORK_SESSION_AGENT: 'primary' } });
  const { command, run, security, requests } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Page.navigate', { url: `${base}/next-workspace/` });
  const wait = async (js, label) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await run(js)) return;
      await sleep(50);
    }
    assert.fail(label);
  };
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'workspace did not load');
  await run(`document.querySelector('#tasks-tab').click()`);
  await wait(`Boolean(document.querySelector('#tasks-panel [aria-label="Active tasks"] button'))`, 'the Tasks list did not load');
  await run(`document.querySelector('#tasks-panel [aria-label="Active tasks"] button').click()`);
  await wait(`Boolean(document.querySelector('#tasks-panel details[data-preview-frames]'))`, 'the Task detail did not load');

  const panel = `document.querySelector('#tasks-panel')`;
  const preview = `${panel}.querySelector('details[data-preview-frames]')`;
  const summary = `${preview}.querySelector(':scope > summary')`;
  const figure = `${preview}.querySelector('figure')`;
  const panelText = () => run(`${panel}.innerText || ''`);
  const sendReview = `[...${panel}.querySelectorAll('button')].find(button => button.textContent.trim() === 'Send review').click()`;
  const [first, second, third] = fixture.state.items;

  // 1. The first item's preview is opened and drawn - the state a reused component would carry into the next item.
  await run(`${summary}.click()`);
  await wait(`Boolean(${figure})`, 'the first item’s preview did not open');
  assert.ok((await panelText()).includes(first.marker), 'the first item’s payload is drawn');
  assert.deepEqual(fixture.reads.previews.map(read => read.item), [first.id]);

  // 2. The owner answers. The Task opens its second item in the same position, so this is the cached case: nothing of the
  // first item's payload may survive the switch, and the second item's preview starts unread rather than showing old data.
  await run(sendReview);
  await wait(`Boolean(${panel}.querySelector('details[data-preview-frames]')) && (${panel}.innerText || '').includes('Review picture 2.')`,
    'the Task did not open its second item');
  assert.deepEqual(fixture.reads.responds.map(read => read.item), [first.id]);
  const afterSwitch = await panelText();
  assert.equal(afterSwitch.includes(first.marker), false, 'the answered item’s payload must not survive the switch');
  assert.equal(await run(`Boolean(${preview}.querySelector('figure'))`), false, 'the second item starts with no figure at all');
  assert.equal(await run(`Boolean(${panel}.querySelector('details[data-preview-state="ready"]'))`), false,
    'nothing is prepared or fetched ahead for the second item');
  assert.equal(fixture.reads.previews.length, 1, 'switching items reads no preview by itself');

  // 3. The second item's preview is opened: its read is held in flight by the fixture, and the owner answers before it lands.
  await run(`${summary}.click()`);
  await wait(`${preview}.dataset.previewState === 'loading'`, 'the second item’s preview did not start reading');
  for (let attempt = 0; attempt < 100 && fixture.reads.previews.length < 2; attempt++) await sleep(25);
  assert.deepEqual(fixture.reads.previews.map(read => read.item), [first.id, second.id],
    'opening the second item reads its own pair');
  await run(sendReview);
  await wait(`((${panel}.innerText || '').includes('Review picture 3.'))`, 'the Task did not open its third item');

  // The delayed answer for the item that was answered while its read was in flight: waited past its own delay, and it is
  // still nowhere on screen - the read was dropped (and aborted) with the item it belonged to.
  await sleep(1_400);
  const afterDelayed = await panelText();
  assert.equal(afterDelayed.includes(second.marker), false, 'a delayed answer for the answered item must be dropped');
  assert.equal(afterDelayed.includes(first.marker), false);
  assert.equal(await run(`Boolean(${figure})`), false, 'the third item shows no figure until it is opened');
  assert.equal(fixture.reads.previews.length, 2, 'the switch started no read for the third item');

  // 4. The third item's own preview, read on demand from its own pair and drawn as text - and still none of the earlier two.
  await run(`${summary}.click()`);
  await wait(`Boolean(${figure})`, 'the third item’s preview did not open');
  const thirdText = await panelText();
  assert.ok(thirdText.includes(third.marker));
  assert.equal(thirdText.includes(first.marker) || thirdText.includes(second.marker), false);
  assert.deepEqual(fixture.reads.previews.map(read => read.item), [first.id, second.id, third.id]);
  assert.equal(await run(`(${figure}.querySelector('figcaption').innerText || '').includes(${JSON.stringify(third.marker)})`), true);
  assert.equal(await run(`(${figure}.querySelector('[role="group"]').innerText || '').includes(${JSON.stringify(`Body ${third.marker}`)})`), true);

  // The same guarantees as the Inbox card: the picture loads nothing and the page's CSP was never violated.
  assert.deepEqual(requests.filter(entry => !entry.url.startsWith(base)), [], 'the preview must not load anything outside this origin');
  assert.equal(requests.filter(entry => entry.url.includes('/preview')).length, 3, 'one preview read per item opened, and no more');
  assert.deepEqual(security, []);
});

// The lifecycle findings these three tests are the regression for are races, so the page is given a decode gate: the real
// `createImageBitmap`, held until the test releases it, with each decoded bitmap's `close` counted. An abort cancels the
// fetch but not a decode already running, so a picture can arrive after its stage has gone - and the test is what decides
// when it arrives. Everything is benign: the bytes are the repository's own flat-colour 4x3 PNGs.
const DECODE_GATE = `(() => {
  const gate = { hold: true, waiting: [], entries: [] };
  const decode = window.createImageBitmap.bind(window);
  window.createImageBitmap = async (source, ...rest) => {
    if (gate.hold) await new Promise(resolve => gate.waiting.push(resolve));
    const bitmap = await decode(source, ...rest);
    const entry = { width: bitmap.width, height: bitmap.height, closes: 0 };
    const close = bitmap.close.bind(bitmap);
    Object.defineProperty(bitmap, 'close', { configurable: true, value: () => { entry.closes += 1; close(); } });
    gate.entries.push(entry);
    return bitmap;
  };
  window.__decodeGate = gate;
  return true;
})()`;
const RELEASE_DECODES = `(() => {
  const gate = window.__decodeGate;
  gate.hold = false;
  const waiting = gate.waiting.splice(0);
  waiting.forEach(resolve => resolve());
  return waiting.length;
})()`;

// One open report whose preview payload the pod answers twice: first a payload this build has to refuse - an unknown field,
// carrying a marker the panel must never echo - and then a valid one-frame mockup. The subject is the failure the panel
// words and the retry reopening makes, not the malformed answer: benign data, no content of anyone's.
function unreadablePreviewFixture() {
  const TASK = 'd7'.repeat(16);
  const ITEM = 'e8'.repeat(16);
  const reads = { previews: [] };
  const valid = { title: 'Billing panel', frames: [{ label: 'Only', blocks: [{ kind: 'text', text: 'The retried payload is drawn.' }] }] };
  const refused = { version: 1, frames: 2, title: 'Billing panel', 'unknown-field': 'payload-marker' };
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
      return send({ items: [
        { id: ITEM, taskId: TASK, taskTitle: 'Unreadable preview', kind: 'report', prompt: 'The picture is optional; the text is the item.',
          preview: { version: 1, frames: 1, title: 'Billing panel' }, createdAt: '2026-01-06T09:00:00.000Z' },
      ] });
    }
    if (path === '/v1/workspace/counts') return send({ tasks: { running: 0, paused: 1 }, inbox: { questions: 0, reports: 1 } });
    if (path === `/v1/owner-workspace/inbox/${TASK}/preview`) {
      reads.previews.push(url.searchParams.get('item'));
      return req.method === 'GET' ? send({ preview: reads.previews.length === 1 ? refused : valid }) : send({ error: 'method_not_allowed' }, 405);
    }
    return send({ error: 'not_found' }, 404);
  }
  return { TASK, ITEM, valid, reads, handler };
}

// The finding this test is the regression for: an abort is not a cancel. The fetch is aborted when the stage closes, but a
// `createImageBitmap` already decoding still resolves - it used to resolve into a bitmap nothing closed, because the
// cleanup had run before the bitmap existed. Here the decode is held past the stage's close, so the late answer is a fact
// the test controls: it must be closed exactly once, and it must never be drawn or become state on a stage that is gone.
test('a picture that finishes decoding after its stage closed is closed exactly once and never drawn', {
  timeout: 120_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const fixture = heldPreviewFixture();
  t.after(() => { fixture.holds.length = 0; });
  const { base } = await startRelay(t, { dir: builtDir, workerRoute: fixture.handler, relayEnv: { MANOLO_WORK_SESSION_AGENT: 'primary' } });
  const { command, run, security } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Page.navigate', { url: `${base}/next-workspace/` });
  const wait = async (js, label) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await run(js)) return;
      await sleep(50);
    }
    assert.fail(label);
  };
  const until = async (check, label) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (check()) return;
      await sleep(25);
    }
    assert.fail(label);
  };
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'workspace did not load');
  await run(`document.querySelector('#inbox-tab').click()`);
  await wait(`document.querySelectorAll('#inbox-panel [data-list="reports"] > li').length === 1`, 'the report card did not load');

  const card = `document.querySelector('#inbox-panel [data-card="task:${fixture.ITEM}"]')`;
  const preview = `${card}.querySelector('details[data-preview-frames]')`;
  const previewSummary = `${preview}.querySelector(':scope > summary')`;
  // The gate exists before the stage does, so the pair the stage asks for is decoded only when this test says so.
  assert.equal(await run(DECODE_GATE), true);

  // 1. Open the card and the preview, release the payload, and wait until both of the stage's pictures are decoding.
  await run(`(() => { const disclosure = ${card}.querySelector(':scope > details');
    if (!disclosure.open) disclosure.querySelector(':scope > summary').click(); })()`);
  await wait(`${card}.querySelector(':scope > details').open`, 'the report card did not open');
  await run(`${previewSummary}.click()`);
  await wait(`${preview}.open && ${preview}.dataset.previewState === 'loading'`, 'opening the preview did not start its read');
  await until(() => fixture.reads.previews.length === 1 && fixture.holds.length === 1, 'the pod never saw the preview read');
  fixture.release();
  await wait(`${preview}.dataset.previewState === 'ready' && Boolean(${preview}.querySelector('figure'))`, 'the payload did not draw');
  await wait(`window.__decodeGate.waiting.length === 2`, 'the stage did not start decoding its pair');
  assert.deepEqual(await run(`[...${preview}.querySelectorAll('canvas[data-preview-picture]')].map(canvas => canvas.hidden)`),
    [true, true], 'no picture may be drawn before its decode is released');

  // 2. Close the stage while both decodes are still in flight, and only then let them finish: the bitmaps arrive with no
  //    stage to draw into, which is exactly the answer the cleanup could not have closed.
  await run(`${previewSummary}.click()`);
  await wait(`!${preview}.open && !${preview}.querySelector('figure')`, 'the stage did not close');
  await run(RELEASE_DECODES);
  await wait(`window.__decodeGate.entries.length === 2`, 'the late decodes never finished');
  await wait(`window.__decodeGate.entries.every(entry => entry.closes === 1)`, 'a late bitmap was not closed exactly once');
  await sleep(250);
  assert.deepEqual(await run(`window.__decodeGate.entries.map(entry => [entry.width, entry.height, entry.closes])`),
    [[4, 3, 1], [4, 3, 1]], 'both late bitmaps are the fixture’s 4x3 pictures, each closed exactly once');
  assert.equal(await run(`Boolean(${preview}.querySelector('figure, canvas, svg'))`), false,
    'a closed stage draws nothing, late answer or not');
  assert.equal(await run(`${preview}.dataset.previewState`), 'ready', 'the payload the stage already had stays in hand');

  // 3. Reopening draws the payload in hand, and the pair it fetches now decodes at once: the gate holds nothing back.
  await run(`${previewSummary}.click()`);
  await wait(`${preview}.open && Boolean(${preview}.querySelector('figure'))`, 'reopening did not draw the payload it already had');
  await wait(`(() => {
    const pictures = [...${preview}.querySelectorAll('canvas[data-preview-picture]')];
    return pictures.length === 2 && pictures.every(picture => !picture.hidden && picture.width === 4 && picture.height === 3);
  })()`, 'the reopened stage’s pair did not draw');
  assert.deepEqual(fixture.reads.previews, [fixture.ITEM], 'reopening draws the payload in hand rather than reading it again');
  assert.deepEqual(await run(`window.__decodeGate.entries.map(entry => entry.closes)`), [1, 1, 1, 1],
    'the pictures that were drawn are closed once each, and the late ones not again');
  assert.deepEqual(security, []);
});

// The finding this test is the regression for: an Inbox card is a `<details>`, so closing it keeps everything inside it in
// the document - including an open preview, which went on drawing its stage and fetching its pictures for a card nobody had
// on screen. The card's close now deactivates the preview's work while keeping what it already has: the payload, the stage
// the reader chose, and the preview's own open state, so reopening the card reveals the same preview again - with the
// response draft where the owner left it, and no request made while the card was shut.
test('closing the Inbox card stops an open preview’s drawing and fetching, and reopening reveals it again', {
  timeout: 120_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const fixture = heldPreviewFixture();
  t.after(() => { fixture.holds.length = 0; });
  const { base } = await startRelay(t, { dir: builtDir, workerRoute: fixture.handler, relayEnv: { MANOLO_WORK_SESSION_AGENT: 'primary' } });
  const { command, run, security, requests } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Page.navigate', { url: `${base}/next-workspace/` });
  const wait = async (js, label) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await run(js)) return;
      await sleep(50);
    }
    assert.fail(label);
  };
  const until = async (check, label) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (check()) return;
      await sleep(25);
    }
    assert.fail(label);
  };
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'workspace did not load');
  await run(`document.querySelector('#inbox-tab').click()`);
  await wait(`document.querySelectorAll('#inbox-panel [data-list="reports"] > li').length === 1`, 'the report card did not load');

  const card = `document.querySelector('#inbox-panel [data-card="task:${fixture.ITEM}"]')`;
  const disclosure = `${card}.querySelector(':scope > details')`;
  const preview = `${card}.querySelector('details[data-preview-frames]')`;
  const previewSummary = `${preview}.querySelector(':scope > summary')`;
  const previewRequests = () => requests.filter(entry => entry.url.includes('/preview'));
  const rendererRequests = () => requests.filter(entry => entry.url.endsWith('/vendor/pele.js'));
  assert.equal(await run(DECODE_GATE), true);

  // 1. The card is open, its preview is open, the payload is drawn and the stage's pair is decoding - the state a card close
  //    has to stop. The owner has also started a response, which the close must not touch.
  await run(`(() => { const element = ${disclosure};
    if (!element.open) element.querySelector(':scope > summary').click(); })()`);
  await wait(`${disclosure}.open`, 'the report card did not open');
  await run(`${previewSummary}.click()`);
  await wait(`${preview}.open && ${preview}.dataset.previewState === 'loading'`, 'opening the preview did not start its read');
  await until(() => fixture.reads.previews.length === 1 && fixture.holds.length === 1, 'the pod never saw the preview read');
  fixture.release();
  await wait(`${preview}.dataset.previewState === 'ready' && Boolean(${preview}.querySelector('figure'))`, 'the payload did not draw');
  await wait(`window.__decodeGate.waiting.length === 2`, 'the stage did not start decoding its pair');
  await run(`(() => {
    const textarea = ${card}.querySelector('textarea');
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    set.call(textarea, 'A draft that must survive a reveal');
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await wait(`(${card}.querySelector('textarea')?.value || '') === 'A draft that must survive a reveal'`, 'the draft did not stick');

  // 2. Close the card while the pair is still decoding. The stage has to go, the late bitmaps have to be closed exactly once,
  //    and the preview's own state has to stay where the reader left it.
  await run(`${disclosure}.querySelector(':scope > summary').click()`);
  await wait(`!${disclosure}.open`, 'the card did not close');
  await wait(`Boolean(${preview}) && !${preview}.querySelector('figure')`, 'a closed card must stop drawing the open preview inside it');
  await run(RELEASE_DECODES);
  await wait(`window.__decodeGate.entries.length === 2`, 'the late decodes never finished');
  await wait(`window.__decodeGate.entries.every(entry => entry.closes === 1)`, 'a late bitmap was not closed exactly once');
  assert.equal(await run(`Boolean(${preview}.querySelector('figure, canvas, svg'))`), false,
    'a hidden card draws no stage of the preview inside it');
  assert.equal(await run(`${preview}.open`), true, 'the preview keeps its own open state for the next reveal of the card');
  assert.equal(await run(`${preview}.dataset.previewState`), 'ready', 'the payload is kept, not thrown away and not re-read');

  // 3. Nothing is requested while the card is shut: the browser's own request list is the witness, and the processes behind
  //    it (the pod's reads, the renderer import) had every chance to fire.
  await sleep(300);
  assert.equal(previewRequests().length, 3, 'while the card was open the preview read its payload and its pair');
  assert.equal(rendererRequests().length, 1, 'and imported the renderer once');
  const quiet = { all: requests.length, preview: previewRequests().length, renderer: rendererRequests().length };
  await sleep(700);
  assert.equal(requests.length, quiet.all, 'a closed card must make no request at all');
  assert.equal(previewRequests().length, quiet.preview, 'nor may the hidden preview fetch a picture');
  assert.equal(rendererRequests().length, quiet.renderer, 'nor import the renderer again');
  assert.equal(await run(`Boolean(${preview}.querySelector('figure, canvas, svg'))`), false, 'and still draws nothing');

  // 4. Reopening the card reveals the same preview again: the payload in hand, the stage the reader had, the draft intact,
  //    and the pair fetched fresh because a stage that is on screen again reads its own pictures.
  await run(`${disclosure}.querySelector(':scope > summary').click()`);
  await wait(`${disclosure}.open && Boolean(${preview}.querySelector('figure'))`, 'reopening the card did not reveal the preview again');
  await wait(`(() => {
    const pictures = [...${preview}.querySelectorAll('canvas[data-preview-picture]')];
    return pictures.length === 2 && pictures.every(picture => !picture.hidden && picture.width === 4 && picture.height === 3);
  })()`, 'the revealed stage’s pair did not draw');
  assert.equal(await run(`${preview}.querySelector('figure > [role="group"]').getAttribute('aria-label')`), 'Frame 1: Before',
    'the revealed preview draws the stage the reader had');
  assert.equal(await run(`(${card}.querySelector('textarea')?.value || '')`), 'A draft that must survive a reveal',
    'closing the card must not cost the owner the response draft');
  assert.deepEqual(fixture.reads.previews, [fixture.ITEM], 'revealing again draws the payload in hand rather than reading it again');
  assert.deepEqual(requests.filter(entry => !entry.url.startsWith(base)), [], 'the preview loads nothing outside this origin');
  assert.deepEqual(security, []);
});

// The finding this test is the regression for: the payload read cleared `read.current` before parsing, so a payload this
// build refuses threw past the guard that recognises the read it came from - the failure was never recorded, the disclosure
// sat on "Loading preview…" for ever, and reopening did not retry because a loading preview is not one it re-reads. Now a
// refused payload is a failure with its own bounded wording, the item's text and the response form stay, and reopening asks
// the pod again - which is the retry that used to be lost.
test('a preview payload this build refuses says so in bounded words and is retried by reopening it', {
  timeout: 120_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const fixture = unreadablePreviewFixture();
  const { base } = await startRelay(t, { dir: builtDir, workerRoute: fixture.handler, relayEnv: { MANOLO_WORK_SESSION_AGENT: 'primary' } });
  const { command, run, security, requests } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Page.navigate', { url: `${base}/next-workspace/` });
  const wait = async (js, label) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await run(js)) return;
      await sleep(50);
    }
    assert.fail(label);
  };
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'workspace did not load');
  await run(`document.querySelector('#inbox-tab').click()`);
  await wait(`document.querySelectorAll('#inbox-panel [data-list="reports"] > li').length === 1`, 'the report card did not load');

  const card = `document.querySelector('#inbox-panel [data-card="task:${fixture.ITEM}"]')`;
  const preview = `${card}.querySelector('details[data-preview-frames]')`;
  const previewSummary = `${preview}.querySelector(':scope > summary')`;
  await run(`(() => { const disclosure = ${card}.querySelector(':scope > details');
    if (!disclosure.open) disclosure.querySelector(':scope > summary').click(); })()`);
  await wait(`${card}.querySelector(':scope > details').open`, 'the report card did not open');

  // 1. The pod answers with a payload the parser refuses. The disclosure says so - in its own words, not the error's - and it
  //    is a failure, not a preview stuck loading for ever.
  await run(`${previewSummary}.click()`);
  await wait(`${preview}.dataset.previewState === 'failed'`, 'a refused payload did not become a stated failure');
  const failed = await run(`${preview}.innerText || ''`);
  assert.ok(failed.includes('This preview could not be read. The item’s text above is the whole item.'),
    'the failure is worded as what happened, and the item’s text is still the item');
  assert.equal(failed.includes('payload-marker'), false, 'the wording never echoes the payload');
  assert.equal(failed.includes('Unexpected preview'), false, 'nor the parser’s own message');
  assert.equal(await run(`Boolean(${preview}.querySelector('figure, canvas, svg'))`), false, 'a refused payload draws nothing');
  assert.equal(await run(`Boolean(${card}.querySelector('textarea'))`), true, 'a refused preview must not disable the response form');
  assert.deepEqual(fixture.reads.previews, [fixture.ITEM], 'opening the preview reads its payload once');

  // 2. Closing and reopening asks again: the failure is the one state a closed disclosure retries, and the pod's second answer
  //    is a valid payload, so the retry is drawn. Under the old read lifecycle this stayed at "Loading preview…" for ever.
  await run(`${previewSummary}.click()`);
  await wait(`!${preview}.open`, 'the preview did not close');
  await run(`${previewSummary}.click()`);
  await wait(`${preview}.dataset.previewState === 'ready' && Boolean(${preview}.querySelector('figure'))`,
    'reopening a refused preview did not ask again and draw the valid answer');
  assert.deepEqual(fixture.reads.previews, [fixture.ITEM, fixture.ITEM], 'reopening a failed preview retries its one read');
  assert.ok(await run(`(${preview}.querySelector('figure').innerText || '').includes('The retried payload is drawn.')`),
    'the retried payload is drawn');
  assert.deepEqual(requests.filter(entry => !entry.url.startsWith(base)), [], 'the preview loads nothing outside this origin');
  assert.deepEqual(security, []);
});

// Inline review notes on a Task report, end to end. Two open reports from two different Tasks: the first is reviewed by
// quoting its own text and one preview text block, edited and trimmed, then sent from the *Task detail* after being typed
// in the Inbox - so "one draft, two surfaces" and "one composed answer" are facts about the request body, not promises. The
// second report starts with nothing and its decline is refused while it still has a numbered note.
function inlineReviewFixture() {
  const TASK = 'c'.repeat(32);
  const OTHER = 'd'.repeat(32);
  const ids = { first: '1'.repeat(32), second: '2'.repeat(32) };
  const items = [
    { id: ids.first, taskId: TASK, taskTitle: 'Checkout review', kind: 'report',
      prompt: 'Compare the two stages before I continue.', createdAt: '2026-01-01T09:00:00.000Z',
      preview: { version: 1, frames: 1, title: 'Checkout' } },
    { id: ids.second, taskId: OTHER, taskTitle: 'Other report', kind: 'report',
      prompt: 'A second report that must start with no notes.', createdAt: '2026-01-02T09:00:00.000Z' },
  ];
  const preview = {
    title: 'Checkout',
    frames: [{ label: 'Now', blocks: [
      { kind: 'text', text: 'Two invoices are listed.' },
      { kind: 'button', label: 'Save' },
    ] }],
  };
  const responded = new Map();
  const reads = { responds: [], previews: [] };
  const open = () => items.filter(item => !responded.has(item.id));
  const view = item => ({
    id: item.id, kind: item.kind, prompt: item.prompt, status: 'open', preview: item.preview,
    createdAt: item.createdAt,
  });
  function handler(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;
    const send = (body, code = 200) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.headers['x-manolo-owner'] !== 'owner') return send({ error: 'not_found' }, 404);
    if (path === '/v1/conversations') return send({ turns: [] });
    if (path === '/v1/tasks/events') return send({ events: [] });
    if (path === '/v1/inbox') return send({ questions: [] });
    if (path === '/v1/tasks/inbox') {
      return send({ items: open().map(item => ({
        id: item.id, taskId: item.taskId, taskTitle: item.taskTitle, kind: item.kind,
        prompt: item.prompt, createdAt: item.createdAt, preview: item.preview,
      })) });
    }
    if (path === '/v1/workspace/counts') {
      return send({ tasks: { running: 0, paused: open().length }, inbox: { questions: 0, reports: open().length } });
    }
    if (path === '/v1/tasks') {
      return send({
        active: open().map(item => ({
          id: item.taskId, title: item.taskTitle, status: 'waiting', scheduled: false, createdAt: item.createdAt,
        })),
        history: [], blueprints: [],
      });
    }
    const detail = /^\/v1\/tasks\/([0-9a-f]{32})$/.exec(path);
    if (detail) {
      const taskId = detail[1];
      const item = open().find(entry => entry.taskId === taskId);
      const title = items.find(entry => entry.taskId === taskId)?.taskTitle ?? 'Task';
      return send({
        task: { id: taskId, title, status: 'waiting', scheduled: false, createdAt: '2026-01-01T09:00:00.000Z',
          input: 'Do the work.', items: item ? [view(item)] : [], ...(item && { activeItem: view(item) }), progress: [] },
        transcript: [{ role: 'user', text: 'Do the work.' }],
      });
    }
    const previewPath = /^\/v1\/owner-workspace\/inbox\/([0-9a-f]{32})\/preview$/.exec(path);
    if (previewPath) {
      const itemId = url.searchParams.get('item');
      reads.previews.push(itemId);
      if (previewPath[1] !== TASK || itemId !== ids.first) return send({ error: 'not_found' }, 404);
      return send({ preview });
    }
    const respond = /^\/v1\/tasks\/([0-9a-f]{32})\/inbox\/([0-9a-f]{32})\/respond$/.exec(path);
    if (respond && req.method === 'POST') {
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const declined = body.decline === true;
        reads.responds.push({ itemId: respond[2], taskId: respond[1], body });
        responded.set(respond[2], declined ? 'declined' : 'answered');
        send({ itemId: respond[2], taskId: respond[1], status: declined ? 'declined' : 'answered', taskStatus: 'queued' });
      });
      return undefined;
    }
    return send({ error: 'not_found' }, 404);
  }
  return { TASK, OTHER, ids, items, preview, reads, responded, handler };
}

test('an Inbox report review quotes text into numbered notes and sends one composed answer', {
  timeout: 120_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const fixture = inlineReviewFixture();
  const { base } = await startRelay(t, { dir: builtDir, workerRoute: fixture.handler, relayEnv: { MANOLO_WORK_SESSION_AGENT: 'primary' } });
  const { command, run, security, requests } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Emulation.setDeviceMetricsOverride', { width: 1000, height: 1400, deviceScaleFactor: 1, mobile: false });
  await command('Page.navigate', { url: `${base}/next-workspace/` });
  const wait = async (js, label) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await run(js)) return;
      await sleep(50);
    }
    assert.fail(label);
  };
  // A real selection over real text nodes, and the event a browser fires for it.
  const select = (startSelector, from, endSelector, to) => `(() => {
    const start = ${startSelector};
    const end = ${endSelector};
    const range = document.createRange();
    range.setStart(start.firstChild, ${from});
    range.setEnd(end.firstChild, ${to});
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
    return selection.toString();
  })()`;
  const press = (scope, label) =>
    `[...${scope}.querySelectorAll('button')].find(button => button.textContent.trim() === ${JSON.stringify(label)}).click()`;
  // React's own value tracker is bypassed exactly as a browser would: through the element's native setter.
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
  const first = card(fixture.ids.first);
  const second = card(fixture.ids.second);
  await wait(`${first}.querySelector(':scope > details').open`, 'the oldest open report did not open itself');
  assert.ok(await run(`(${first}.innerText || '').includes('Compare the two stages before I continue.')`),
    'the report keeps its own text');

  // 1. A selection inside the report's paragraph becomes a numbered note with the quote and where it came from. Nothing is
  //    posted: drafting is not answering.
  const reportBlock = `${first}.querySelector('[data-review-block="report"]')`;
  const prompt = fixture.items[0].prompt;
  const quoteFrom = prompt.indexOf('the two stages');
  assert.ok(quoteFrom > 0);
  assert.equal(await run(select(reportBlock, quoteFrom, reportBlock, quoteFrom + 'the two stages'.length)), 'the two stages');
  await run(press(first, 'Quote selection'));
  await wait(`${first}.querySelectorAll('[data-review-note]').length === 1`, 'the quoted note was not added');
  assert.match(await run(`${first}.querySelector('[data-review-note="1"]').innerText`),
    /“the two stages”\s*\(the report text\)/);
  assert.equal(await run(`${first}.querySelectorAll('[data-review-note] textarea').length`), 1);
  assert.deepEqual(fixture.reads.responds, [], 'drafting a note must not post anything');

  // 2. The preview opens on demand, and a selection that starts in the report and ends in the preview is not a quote of
  //    either: the note list is unchanged and the owner is told why.
  const preview = `${first}.querySelector('details[data-preview-frames]')`;
  await run(`${preview}.querySelector(':scope > summary').click()`);
  await wait(`${preview}.dataset.previewState === 'ready' && Boolean(${preview}.querySelector('figure'))`, 'the preview did not open');
  const previewText = `${preview}.querySelector('[data-review-block="preview:0:0"]')`;
  await run(select(reportBlock, quoteFrom, previewText, 3));
  await run(press(first, 'Quote selection'));
  await wait(`(${first}.innerText || '').includes('Only one block at a time')`, 'a cross-block selection was not refused');
  assert.equal(await run(`${first}.querySelectorAll('[data-review-note]').length`), 1, 'a cross-block selection must not add a note');

  // 3. A selection inside one preview text block is a quote of that block.
  assert.equal(await run(select(previewText, 4, previewText, 12)), 'invoices');
  await run(press(first, 'Quote selection'));
  await wait(`${first}.querySelectorAll('[data-review-note]').length === 2`, 'the preview quote was not added');
  assert.match(await run(`${first}.querySelector('[data-review-note="2"]').innerText`),
    /“invoices”\s*\(preview frame 1, paragraph 1\)/);

  // 4. Notes are edited in place and removed by their own control.
  assert.equal(await run(type(`${first}.querySelector('[data-review-note-text="1"]')`, 'The first stage wins.')),
    'The first stage wins.');
  await wait(`${first}.querySelector('[data-review-note-text="1"]').value === 'The first stage wins.'`, 'the note text did not stick');
  await run(press(first, 'Remove note 2'));
  await wait(`${first}.querySelectorAll('[data-review-note]').length === 1`, 'the second note was not removed');
  assert.deepEqual(fixture.reads.responds, [], 'editing and removing notes post nothing');

  // 5. The draft survives the card closing, and survives a re-read of the Inbox while its item is still open.
  const cardDisclosure = `${first}.querySelector(':scope > details')`;
  await run(`${cardDisclosure}.querySelector(':scope > summary').click()`);
  await wait(`!${cardDisclosure}.open`, 'the card did not close');
  await run(`${cardDisclosure}.querySelector(':scope > summary').click()`);
  await wait(`${cardDisclosure}.open`, 'the card did not reopen');
  assert.equal(await run(`${first}.querySelector('[data-review-note-text="1"]').value`), 'The first stage wins.');
  await run(`document.querySelector('#inbox-panel button[aria-label="Refresh inbox"]').click()`);
  await wait(`Boolean(${first}) && ${first}.querySelectorAll('[data-review-note]').length === 1`, 'the re-read lost the draft');
  assert.equal(await run(`${first}.querySelector('[data-review-note-text="1"]').value`), 'The first stage wins.',
    'the re-read kept the note text');

  // 6. The general note is the form's own field, and the review is still nothing that was sent.
  assert.equal(await run(type(`${first}.querySelector('form textarea')`, 'Please check both stages.')), 'Please check both stages.');
  assert.deepEqual(fixture.reads.responds, [], 'typing the review note posts nothing');

  // 7. The Task detail shows the same draft, because both surfaces read the workspace's one record.
  await run(press(first, 'Checkout review'));
  await wait(`Boolean(document.querySelector('#tasks-panel [data-review-region]'))`, 'the Task detail did not open the item');
  const detail = `document.querySelector('#tasks-panel')`;
  await wait(`${detail}.querySelector('[data-review-note-text="1"]')?.value === 'The first stage wins.'`,
    'the Task detail did not share the note typed in the Inbox');
  assert.match(await run(`${detail}.querySelector('[data-review-note="1"]').innerText`), /“the two stages”/);
  assert.equal(await run(`${detail}.querySelector('form textarea').value`), 'Please check both stages.',
    'the general note is the same draft too');

  // 8. Sending submits exactly one existing `{ answer }`: the general note, then the numbered notes with their quotes and
  //    places. An anchored note with no sentence of its own would have been answered, not declined - here it has both.
  await run(press(detail, 'Send review'));
  for (let attempt = 0; attempt < 100 && fixture.reads.responds.length === 0; attempt++) await sleep(25);
  assert.equal(fixture.reads.responds.length, 1, 'Send review must post exactly once');
  const sent = fixture.reads.responds[0];
  assert.equal(sent.itemId, fixture.ids.first);
  assert.equal(sent.taskId, fixture.TASK);
  assert.deepEqual(Object.keys(sent.body), ['answer'], 'the route carries one answer and no note objects');
  assert.equal(sent.body.answer, [
    'Please check both stages.',
    '',
    'Notes on this report:',
    '1. “the two stages” (the report text)',
    '   The first stage wins.',
  ].join('\n'));
  await wait(`Boolean(document.querySelector('#tasks-panel [data-review-region]')) === false`,
    'the detail still offers the answered item');

  // 9. The next item starts empty: back in the Inbox, the answered card is gone after a re-read and the other Task's report
  //    has no note, no quote and no review note of its own.
  await run(`document.querySelector('#inbox-tab').click()`);
  await run(`document.querySelector('#inbox-panel button[aria-label="Refresh inbox"]').click()`);
  await wait(`document.querySelectorAll('#inbox-panel [data-list="reports"] > li').length === 1`, 'the answered report did not leave the Inbox');
  await wait(`${second}.querySelector(':scope > details').open`, 'the remaining report did not open');
  assert.equal(await run(`${second}.querySelectorAll('[data-review-note]').length`), 0, 'the next item must start with no notes');
  assert.equal(await run(`${second}.querySelector('form textarea').value`), '', 'and with no review note');
  assert.equal(await run(`${second}.innerText.includes('the two stages')`), false,
    'the answered item’s quote must not appear against another item');

  // 10. A numbered note is not silently discarded by an explicit decline: the control names it and posts nothing. Removing
  //     the note leaves the old behaviour intact - an empty review is the same route's `{decline:true}`.
  const secondBlock = `${second}.querySelector('[data-review-block="report"]')`;
  await run(select(secondBlock, 2, secondBlock, 8));
  await run(press(second, 'Quote selection'));
  await wait(`${second}.querySelectorAll('[data-review-note]').length === 1`, 'the second report could not be quoted');
  await run(press(second, 'Decline'));
  await wait(`(${second}.innerText || '').includes('numbered notes')`, 'declining a report with notes was not refused');
  assert.equal(fixture.reads.responds.length, 1, 'a refused decline posts nothing');
  await run(press(second, 'Remove note 1'));
  await wait(`${second}.querySelectorAll('[data-review-note]').length === 0`, 'the note was not removed');
  await run(press(second, 'Decline'));
  for (let attempt = 0; attempt < 100 && fixture.reads.responds.length < 2; attempt++) await sleep(25);
  assert.equal(fixture.reads.responds.length, 2);
  assert.deepEqual(fixture.reads.responds[1].body, { decline: true });
  assert.equal(fixture.reads.responds[1].itemId, fixture.ids.second);

  assert.deepEqual(security, []);
  assert.deepEqual(requests.filter(entry => !entry.url.startsWith(base)), [], 'the review loads nothing outside this origin');
  // The preview is still read on demand only, and only the item that has one.
  assert.deepEqual(fixture.reads.previews, [fixture.ids.first]);
});

// Two open reports whose text is word for word the same. A block id only means anything inside its own item, so the review
// has to prove a selection belongs to it before it quotes anything: with two identical reports mounted, the old walk from
// the selected node found the *other* report's block first and quoted it into this one. Everything here is one relay and one
// page; nothing is posted (an inline note is a draft), and the last step is a real pointer click so the collapse a browser
// performs on mousedown is exercised rather than assumed.
function duplicateReportTextFixture() {
  const TASK = 'e'.repeat(32);
  const OTHER = 'f'.repeat(32);
  const ids = { first: '5'.repeat(32), second: '6'.repeat(32) };
  const prompt = 'The same words in both reports.';
  const items = [
    { id: ids.first, taskId: TASK, taskTitle: 'First report', prompt, createdAt: '2026-01-01T09:00:00.000Z' },
    { id: ids.second, taskId: OTHER, taskTitle: 'Second report', prompt, createdAt: '2026-01-02T09:00:00.000Z' },
  ];
  const reads = { responds: [] };
  function handler(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;
    const send = (body, code = 200) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.headers['x-manolo-owner'] !== 'owner') return send({ error: 'not_found' }, 404);
    if (path === '/v1/conversations') return send({ turns: [] });
    if (path === '/v1/tasks/events') return send({ events: [] });
    if (path === '/v1/inbox') return send({ questions: [] });
    if (path === '/v1/tasks/inbox') {
      return send({ items: items.map(item => ({
        id: item.id, taskId: item.taskId, taskTitle: item.taskTitle, kind: 'report',
        prompt: item.prompt, createdAt: item.createdAt,
      })) });
    }
    if (path === '/v1/workspace/counts') {
      return send({ tasks: { running: 0, paused: 2 }, inbox: { questions: 0, reports: 2 } });
    }
    if (path === '/v1/tasks') return send({ active: [], history: [], blueprints: [] });
    const respond = /^\/v1\/tasks\/([0-9a-f]{32})\/inbox\/([0-9a-f]{32})\/respond$/.exec(path);
    if (respond && req.method === 'POST') {
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        reads.responds.push({ itemId: respond[2], body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        send({ itemId: respond[2], taskId: respond[1], status: 'answered', taskStatus: 'queued' });
      });
      return undefined;
    }
    return send({ error: 'not_found' }, 404);
  }
  return { TASK, OTHER, ids, items, prompt, reads, handler };
}

test('an Inbox report review quotes only text selected inside the report it belongs to', {
  timeout: 120_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const fixture = duplicateReportTextFixture();
  const { base } = await startRelay(t, { dir: builtDir, workerRoute: fixture.handler, relayEnv: { MANOLO_WORK_SESSION_AGENT: 'primary' } });
  const { command, run, security, requests } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Emulation.setDeviceMetricsOverride', { width: 1000, height: 1400, deviceScaleFactor: 1, mobile: false });
  await command('Page.navigate', { url: `${base}/next-workspace/` });
  const wait = async (js, label) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await run(js)) return;
      await sleep(50);
    }
    assert.fail(label);
  };
  const select = (startSelector, from, endSelector, to) => `(() => {
    const start = ${startSelector};
    const end = ${endSelector};
    const range = document.createRange();
    range.setStart(start.firstChild, ${from});
    range.setEnd(end.firstChild, ${to});
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
    return selection.toString();
  })()`;
  const press = (scope, label) =>
    `[...${scope}.querySelectorAll('button')].find(button => button.textContent.trim() === ${JSON.stringify(label)}).click()`;

  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'workspace did not load');
  await run(`document.querySelector('#inbox-tab').click()`);
  await wait(`document.querySelectorAll('#inbox-panel [data-list="reports"] > li').length === 2`, 'the report cards did not load');

  const card = id => `document.querySelector('#inbox-panel [data-card="task:${id}"]')`;
  const first = card(fixture.ids.first);
  const second = card(fixture.ids.second);
  // Both cards open, so a real pointer click can reach either report's controls.
  await run(`(() => { for (const card of [${first}, ${second}]) {
    const disclosure = card.querySelector(':scope > details');
    if (!disclosure.open) disclosure.querySelector(':scope > summary').click();
  } })()`);
  await wait(`${first}.querySelector(':scope > details').open && ${second}.querySelector(':scope > details').open`,
    'both report cards did not open');
  const firstBlock = `${first}.querySelector('[data-review-block="report"]')`;
  const secondBlock = `${second}.querySelector('[data-review-block="report"]')`;
  assert.equal(await run(`${firstBlock}.textContent`), await run(`${secondBlock}.textContent`),
    'the two reports must carry the same words for this to mean anything');
  const from = fixture.prompt.indexOf('same');
  // The word is the same in both reports, so only the *item* a selection was made in can tell them apart.

  // 1. A selection inside the second report, then the first report's own Quote control. The block the selection is in is not
  //    inside the first report's review, so it cannot be quoted there: no note is added, and the owner is told why.
  assert.equal(await run(select(secondBlock, from, secondBlock, from + 4)), 'same');
  await run(press(first, 'Quote selection'));
  await sleep(250);
  assert.equal(await run(`${first}.querySelectorAll('[data-review-note]').length`), 0,
    'a selection in another report must not become a note in this one');
  assert.match(await run(`${first}.innerText || ''`), /Only one block at a time can be quoted/,
    'the refusal is worded as the one-block rule');
  assert.equal(await run(`${second}.querySelectorAll('[data-review-note]').length`), 0,
    'and it must not become a note in its own report either, because the Quote control pressed was the other report’s');

  // 2. A valid selection in this report that was *not* quoted, then a selection this review cannot quote. The second
  //    selection must retire the first rather than leave it armed: pressing Quote now refuses instead of quoting old text.
  await run(select(firstBlock, from, firstBlock, from + 4));
  // A forward selection that starts in the *other* report and ends in this one: the browser holds a real, non-collapsed
  // selection, and this report cannot quote it. (The other report is the earlier card, so this range runs forwards.)
  await run(select(secondBlock, 3, firstBlock, from + 4));
  await run(press(first, 'Quote selection'));
  await sleep(250);
  assert.equal(await run(`${first}.querySelectorAll('[data-review-note]').length`), 0,
    'an unsupported selection must not resurrect the quote that came before it');
  assert.match(await run(`${first}.innerText || ''`), /Only one block at a time can be quoted/);

  // 3. The real control, pressed with a real pointer after a real selection: pressing a button can collapse the browser's
  //    own selection before the click is handled, and the quote made a moment ago is still the quote the owner means.
  await run(select(firstBlock, from, firstBlock, from + 4));
  const point = await run(`(() => {
    const button = [...${first}.querySelectorAll('button')].find(candidate => candidate.textContent.trim() === 'Quote selection');
    button.scrollIntoView({ block: 'center' });
    const rect = button.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  })()`);
  await command('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 });
  // What the browser did to the selection on mousedown, recorded so the evidence says whether this was the collapsed path.
  const collapsedOnPress = await run(`window.getSelection().isCollapsed`);
  await command('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 });
  await wait(`${first}.querySelectorAll('[data-review-note]').length === 1`, 'a real click did not quote the selected text');
  assert.match(await run(`${first}.querySelector('[data-review-note="1"]').innerText`), /“same”\s*\(the report text\)/);
  t.diagnostic(`selection collapsed on mousedown: ${collapsedOnPress}`);

  // 4. The same press on a browser that *does* collapse the selection (the caret a mousedown leaves) still quotes what was
  //    selected a moment ago, and only once: the quote is spent when the note is added, so a second press adds nothing.
  await run(select(firstBlock, from, firstBlock, from + 4));
  assert.equal(await run(`(() => {
    const selection = window.getSelection();
    const range = selection.getRangeAt(0);
    selection.collapse(range.startContainer, range.startOffset);
    document.dispatchEvent(new Event('selectionchange'));
    return selection.isCollapsed;
  })()`), true);
  await run(press(first, 'Quote selection'));
  await wait(`${first}.querySelectorAll('[data-review-note]').length === 2`, 'a collapsed selection lost the quote made before it');
  assert.match(await run(`${first}.querySelector('[data-review-note="2"]').innerText`), /“same”\s*\(the report text\)/);
  await run(press(first, 'Quote selection'));
  await sleep(150);
  assert.equal(await run(`${first}.querySelectorAll('[data-review-note]').length`), 2,
    'a spent quote must not be added twice');
  assert.deepEqual(fixture.reads.responds, [], 'none of this posts anything');
  assert.deepEqual(security, []);
  assert.deepEqual(requests.filter(entry => !entry.url.startsWith(base)), [], 'the review loads nothing outside this origin');
});

// A report that carries an optional rich Markdown body, read from its own route only while the card is open. The body writes
// the same local picture nine times - which is what proves the render-time picture bound, since the payload only bounds the
// number of distinct sources - and one ordinary Mermaid diagram, written with the language spelled `Mermaid` so the
// recognised spelling has to be normalised. A second report is a row from a pod that predates rich bodies, so it never asks
// for one and keeps its prompt as the whole item.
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
    { id: ids.rich, taskId: TASK, taskTitle: 'Checkout review', kind: 'report', hasBody: true,
      prompt: 'Compare the after frame before I continue.', createdAt: '2026-01-01T09:00:00.000Z' },
    { id: ids.old, taskId: TASK, taskTitle: 'Old report', kind: 'report',
      prompt: 'A row from a pod without rich bodies.', createdAt: '2025-12-01T09:00:00.000Z' },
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
      return send({ items: open().map(({ id, taskId, taskTitle, kind, prompt, createdAt, hasBody }) => ({
        id, taskId, taskTitle, kind, prompt, createdAt, ...(hasBody && { hasBody }),
      })) });
    }
    if (path === '/v1/workspace/counts') {
      return send({ tasks: { running: 0, paused: open().length }, inbox: { questions: 0, reports: open().length } });
    }
    if (path === '/v1/tasks') return send({ active: [], history: [], blueprints: [] });
    // The rich body is a read of its own, under the delegated prefix: the Task is a segment and the item is the query.
    const body = /^\/v1\/owner-workspace\/inbox\/([0-9a-f]{32})\/body$/.exec(path);
    if (body) {
      const item = url.searchParams.get('item');
      reads.bodies.push(item);
      if (req.method !== 'GET') return send({ error: 'method_not_allowed' }, 405);
      if (body[1] !== TASK || item !== ids.rich) return send({ error: 'not_found' }, 404);
      return send({ body: { version: 1, markdown, images: [{ source: broken, asset: BROKEN }, { source, asset: PICTURE }] } });
    }
    // One picture of it: the same bounded JSON envelope the mockup preview uses, from the asset id alone. The first-declared
    // picture is the pod's own 404, so one picture fails while the others paint.
    const asset = /^\/v1\/owner-workspace\/inbox\/([0-9a-f]{32})\/preview\/([0-9a-f]{32})$/.exec(path);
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
  await command('Page.navigate', { url: `${base}/next-workspace/` });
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
  // 1. The row from a pod without bodies keeps its prompt as the whole item, and asks for nothing.
  assert.equal(await run(`(${old}.innerText || '').includes('A row from a pod without rich bodies.')`), true);
  assert.equal(await run(`Boolean(${old}.querySelector('[data-inbox-body]'))`), false, 'an item without a body must not offer one');
  assert.deepEqual(fixture.reads.bodies, [], 'a closed card and a plain row must read no body');

  // 2. Opening the card reads the body exactly once, under the delegated prefix with the item in the query.
  await run(`${disclosure}.querySelector(':scope > summary').click()`);
  await wait(`${disclosure}.open && Boolean(${body})`, 'opening the card did not draw its rich body');
  assert.deepEqual(fixture.reads.bodies, [fixture.ids.rich], 'the body is read once, for the item whose card is open');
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
    .filter(entry => entry.url.includes('/preview/'))
    .map(entry => new URL(entry.url).pathname);
  assert.deepEqual(picturePaths, [
    `/api/agent-workspace/v1/inbox/${fixture.TASK}/preview/${fixture.BROKEN}`,
    ...Array.from({ length: 7 }, () => `/api/agent-workspace/v1/inbox/${fixture.TASK}/preview/${fixture.PICTURE}`),
  ], 'each picture is the scoped asset read, built from the validated id alone');
  assert.deepEqual(requests.filter(entry => !entry.url.startsWith(base)), [], 'the body loads nothing outside this origin');
  assert.deepEqual(security, []);

  // 6. A selection inside one owned block becomes an anchored note; a whole diagram is its own target, chosen outside the body.
  const paragraph = `[...${body}.querySelectorAll('[data-review-block^="body:"]')].find(element => element.textContent.includes('after frame comes from'))`;
  const strong = `${paragraph}.querySelector('strong')`;
  assert.equal(await run(select(strong, 0, 5)), 'after');
  await run(press(rich, 'Quote selection'));
  await wait(`${rich}.querySelectorAll('[data-review-note]').length === 1`, 'the anchored note was not added');
  assert.match(await run(`${rich}.querySelector('[data-review-note="1"]').innerText`), /“after”\s*\(the report text, block \d+\)/);
  await run(press(rich, 'Note the diagram: Flow'));
  await wait(`${rich}.querySelectorAll('[data-review-note]').length === 2`, 'the whole-diagram target did not add a note');
  assert.match(await run(`${rich}.querySelector('[data-review-note="2"]').innerText`), /“Flow”\s*\(the report diagram 1\)/);
  assert.deepEqual(fixture.reads.responds, [], 'drafting notes posts nothing');

  // 7. Sending is still the one existing answer for this item, and the card leaves the open list.
  assert.equal(await run(type(`${rich}.querySelector('form textarea')`, 'Please check the after frame.')), 'Please check the after frame.');
  await run(press(rich, 'Send review'));
  for (let attempt = 0; attempt < 100 && fixture.reads.responds.length === 0; attempt++) await sleep(25);
  assert.equal(fixture.reads.responds.length, 1, 'Send review must post exactly once');
  const sent = fixture.reads.responds[0];
  assert.equal(sent.itemId, fixture.ids.rich);
  assert.deepEqual(Object.keys(sent.body), ['answer'], 'the route carries one answer and no note objects');
  assert.match(sent.body.answer, /Please check the after frame\./);
  assert.match(sent.body.answer, /1\. “after” \(the report text, block \d+\)/);
  assert.ok(sent.body.answer.includes('2. “Flow” (the report diagram 1)'), 'the whole-diagram note is composed too');
  await wait(`document.querySelector('#inbox-panel [data-card="task:${fixture.ids.rich}"]') === null`, 'the answered card did not leave the list');
  assert.deepEqual(security, []);
});
