import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { RELAY_ENV } from '../fixtures/admission.mjs';
import { createNextWorkspace } from '../src/relay-next-workspace.mjs';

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

// A stub agent is enough for these routes: the relay answers /api/session itself, and the legacy shell's own HTML comes
// from the relay image. Nothing here exercises a worker.
async function startRelay(t, { dir }) {
  const dataDir = await mkdtemp(join(tmpdir(), 'manolo-next-relay-'));
  const agent = createServer((req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"not_found"}');
  }).listen(0, '127.0.0.1');
  await once(agent, 'listening');
  t.after(() => { agent.closeAllConnections(); agent.close(); });
  const config = join(dataDir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: { primary: { url: `http://127.0.0.1:${agent.address().port}`, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } }, routes: [], inbox: [],
  }));
  const child = spawn(process.execPath, [relayPath], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, ...RELAY_ENV, MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: dataDir,
      MANOLO_DEMO: '1', MANOLO_COOKIE_SECURE: '0', MANOLO_NEXT_WORKSPACE_DIR: dir,
      PRIMARY_TOKEN: 't'.repeat(32), OWNER_PASSWORD: PASSWORD, PORT: '0', MANOLO_INTERNAL_PORT: '0',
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

  const profile = await mkdtemp(join(tmpdir(), 'manolo-next-profile-'));
  const browser = spawn(chromium, [
    '--headless', '--no-sandbox', '--disable-dev-shm-usage', '--no-first-run',
    '--disable-background-networking', '--disable-component-update', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    `--user-data-dir=${profile}`, '--remote-debugging-pipe',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const closed = once(browser, 'close');
  t.after(async () => {
    browser.kill();
    await closed;
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  let nextId = 0;
  let buffer = '';
  const awaiting = new Map();
  const security = [];
  browser.stdio[4].setEncoding('utf8').on('data', (chunk) => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\0')) !== -1) {
      const { id, result, error, method, params } = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (method === 'Log.entryAdded' && params?.entry?.source === 'security') security.push(params.entry.text);
      awaiting.get(id)?.(error ? new Error(error.message) : null, result);
      awaiting.delete(id);
    }
  });
  browser.once('close', () => {
    for (const reply of awaiting.values()) reply(new Error('Chromium closed during CDP command'));
  });
  const send = (method, params, sessionId) => new Promise((resolve, reject) => {
    const id = ++nextId;
    awaiting.set(id, (error, result) => error ? reject(error) : resolve(result));
    browser.stdio[3].write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
  });

  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  // Use the relay's actual demo login. Install its cookie in the fresh Chromium profile, so the page's own API
  // requests authenticate exactly as they do after browser sign-in, without attaching a test-only request header.
  const login = await fetch(`${base}/login`, {
    method: 'POST', redirect: 'manual', body: new URLSearchParams({ username: 'owner', password: 'owner' }),
  });
  assert.equal(login.status, 303);
  const cookie = login.headers.get('set-cookie')?.match(/^([^=]+)=([^;]+)/);
  assert.ok(cookie);
  await send('Log.enable', {}, sessionId);
  await send('Network.enable', {}, sessionId);
  assert.equal((await send('Network.setCookie', {
    url: base, name: cookie[1], value: cookie[2], httpOnly: true, sameSite: 'Strict',
  }, sessionId)).success, true);
  const run = async (expression) => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
    assert.ok(!exceptionDetails, result?.description ?? 'page exception');
    return result.value;
  };
  await send('Page.navigate', { url: `${base}/next-workspace/` }, sessionId);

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
  const prompt = 'Next workspace browser smoke test';
  await run(`document.querySelector('textarea').focus()`);
  await send('Input.insertText', { text: prompt }, sessionId);
  assert.equal(await run(`document.querySelector('button[type="submit"]').disabled`), false);
  await run(`document.querySelector('button[type="submit"]').click()`);
  let reply;
  for (let attempt = 0; attempt < 400; attempt++) {
    reply = await run(`document.querySelector('[role="log"]')?.innerText`);
    if (reply?.includes('Fixture: ' + prompt)) break;
    await sleep(50);
  }
  assert.ok(reply?.includes('Fixture: ' + prompt), `fixture reply missing: ${reply}\n${demoLog}`);

  // On a phone-sized viewport the composer must scroll inside the textarea, not push Send out of view.
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 600, deviceScaleFactor: 1, mobile: false }, sessionId);
  await run(`document.querySelector('textarea').focus()`);
  await send('Input.insertText', { text: Array.from({ length: 60 }, (_, i) => `Line ${i}`).join('\n') }, sessionId);
  const draftLayout = await run(`(() => {
    const textarea = document.querySelector('textarea');
    const send = document.querySelector('button[type="submit"]');
    return { scrolls: textarea.scrollHeight > textarea.clientHeight + 20,
      sendVisible: send.getBoundingClientRect().bottom <= innerHeight + 1 };
  })()`);
  assert.deepEqual(draftLayout, { scrolls: true, sendVisible: true });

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
  await send('Input.insertText', { text: recoveryPrompt }, sessionId);
  // React should not handle Enter as submit while an IME is still composing the draft.
  await run(`document.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown',
    { key: 'Enter', bubbles: true, cancelable: true, isComposing: true }))`);
  assert.equal(await run('window.turnRequests.posts'), 0, 'IME Enter must not submit');
  await run(`document.querySelector('button[type="submit"]').click()`);
  const statusRetry = `[...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Check status')`;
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
  assert.deepEqual(security, [], 'the page was served with a CSP that blocked part of it');
});
