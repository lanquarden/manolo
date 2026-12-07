// The Next-only root contract, as fixtures.
//
// After the cutover the workspace page is the Next page and nothing else: `/` answers it, its static files answer under a
// namespace of their own, and there is no second renderer behind a fallback. Four postures can supply that page and this
// file builds each of them from the same synthetic bytes so a test names the posture rather than the plumbing:
//
//  - `bundled`    the signed build baked into the image at `workspace/bundled-next.json` (what a deployment runs);
//  - `signed`     the same image bundle, plus a worker that selects a signed `next-v2` build for the owner;
//  - `local`      an unsigned `next build` export on disk, demo + loopback only (`MANOLO_NEXT_WORKSPACE_DIR`);
//  - `empty`      none of the above, which must fail closed rather than serve something older.
//
// Every helper here is bytes-and-process only: no mock of the relay, no mock of the worker. A test that uses these is
// asserting what a browser would get from a real `src/relay.mjs`.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { RELAY_ENV } from './admission.mjs';
import { approveNextWorkspace, nextWorkspaceBundle } from '../src/workspace-release.mjs';
import { nextWorkspacePath } from '../src/relay-next-workspace.mjs';

export const repo = fileURLToPath(new URL('../', import.meta.url));
export const relayPath = fileURLToPath(new URL('../src/relay.mjs', import.meta.url));
export const AGENT = 'primary';
export const OWNER = 'owner';
export const PASSWORD = 'p'.repeat(32);
export const TOKEN = 't'.repeat(32);
export const builtDir = process.env.MANOLO_NEXT_WORKSPACE_DIR;

// The inline bootstrap Next emits per page; it is exactly what `script-src` has to name by hash.
export const BOOTSTRAP = 'self.__next_f=self.__next_f||[];self.__next_f.push([1,"fixture"])';
export const sha256 = text => createHash('sha256').update(text, 'utf8').digest('base64');

// What a relay says when it has no page to serve. The body is the operator's only clue, so it is pinned: a fail-closed
// root must be this, not a blank page, not an older renderer and not a redirect into sign-in.
export const UNAVAILABLE = 'Manolo workspace is unavailable. Refresh in a moment.';

// A `next build` export with `basePath: '/next-workspace'`, which is what the app is built as: the page references its
// own static files at `/next-workspace/_next/static/...`. Those references are why the static namespace outlives the page
// alias - an export already on disk keeps working when the page moves to `/`.
export function exportPage({ myInline = BOOTSTRAP, extraInline = '', head = '', body = '' } = {}) {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Next workspace</title>' +
    '<link rel="stylesheet" href="/next-workspace/_next/static/css/app.css">' + head + '</head><body>' +
    '<div id="root"></div>' +
    `<script>${myInline}</script>${extraInline}` +
    '<script src="/next-workspace/_next/static/chunks/main-fixture.js" defer></script>' +
    body + '</body></html>';
}

export const EXPORT_FILES = {
  '_next/static/chunks/main-fixture.js': 'document.documentElement.dataset.fixture="loaded";',
  '_next/static/css/app.css': 'body{color:#eee}',
};

// A local export on disk, exactly the shape `MANOLO_NEXT_WORKSPACE_DIR` names.
export async function nextExport(t, { html = exportPage(), files = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-next-root-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  for (const [name, value] of Object.entries({ 'index.html': html, ...EXPORT_FILES, ...files })) {
    if (value === undefined) continue;
    const path = join(dir, name);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, value);
  }
  return dir;
}

// A packaged `next-v2` page: it addresses everything by revision, because that is the only thing that makes two builds
// safe to run at once.
export const packagedPage = (revision, { inline = BOOTSTRAP, chunk = 'chunks/app.js', css = 'css/app.css', body = '' } = {}) =>
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Manolo</title>' +
  `<link rel="stylesheet" href="${nextWorkspacePath(revision, `_next/static/${css}`)}"></head><body>` +
  `<div id="root" data-revision="${revision}"></div><script>${inline}</script>` +
  `<script src="${nextWorkspacePath(revision, `_next/static/${chunk}`)}" defer></script>${body}</body></html>`;

export const revisionOf = character => character.repeat(40);

// The signed image build: the same three files the Dockerfile bakes, plus the id it verifies as.
export function imageBundle(revision = revisionOf('b'), { html = packagedPage(revision), js = 'self.fromImage=1;' } = {}) {
  const files = {
    'index.html': Buffer.from(html),
    '_next/static/chunks/app.js': Buffer.from(js),
    '_next/static/css/app.css': Buffer.from('body{color:#eee}'),
  };
  return nextWorkspaceBundle(revision, files);
}

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
export { privateKey, publicKey };
export const PUBLIC_X = publicKey.export({ format: 'jwk' }).x;

// What the worker forwards for a signed selection: the format, the revision, the bytes and a detached approval.
export function signedSelection(bundle = imageBundle(revisionOf('a'), { js: 'self.fromSelection=1;' })) {
  const approval = approveNextWorkspace(bundle.id, privateKey);
  return { bundle, wire: { format: bundle.format, revision: bundle.revision, assets: bundle.assets, approval } };
}

// The v1 wire the old signed path forwarded. It has no format, so nothing may mistake it for a Next selection - the point
// of the negative tests is that a relay with no page does not quietly serve this instead.
export const legacySelection = () => ({
  assets: {
    'index.html': Buffer.from('<!doctype html><html><body>legacy shell</body></html>').toString('base64'),
    'style.css': Buffer.from('body{}').toString('base64'),
    'theme.js': Buffer.from('theme').toString('base64'),
    'app.js': Buffer.from('app()').toString('base64'),
    'markdown.mjs': Buffer.from('export{}').toString('base64'),
    'pending-turn.mjs': Buffer.from('export{}').toString('base64'),
  },
});

/**
 * A relay root whose `workspace/bundled-next.json` is `bundle`, or which has no image bundle at all when `bundle` is
 * undefined. The image layout is mirrored rather than synthesised: `src/` is copied and `node_modules` is linked, so the
 * relay runs its real startup path, including reading `workspace/bundled-next.json` from beside `src/`.
 */
async function relayRoot(t, bundle) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-next-root-image-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await cp(join(repo, 'src'), join(dir, 'src'), { recursive: true });
  await symlink(join(repo, 'node_modules'), join(dir, 'node_modules'), 'dir');
  if (bundle) {
    await mkdir(join(dir, 'workspace'));
    const { id, ...wire } = bundle;
    await writeFile(join(dir, 'workspace/bundled-next.json'), JSON.stringify({ id, ...wire }));
  }
  return { dir, entry: join(dir, 'src/relay.mjs') };
}

/**
 * Start the real relay in one of the postures above.
 *
 * `worker` is the agent's own HTTP handler: a test that needs a selection supplies `/v1/workspace`; every other route is a
 * 404 so an accidental dependency on one is a failure and not a coincidence. `state.wire` is mutable, which is how a test
 * switches a selection while the relay is running.
 */
export async function startNextRelay(t, { mode = 'bundled', bundle, state = {}, worker, relayEnv, seed } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'manolo-next-root-data-'));
  t.after(() => rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  // `bundled` and `signed` are the image; `local` and `empty` are a source checkout, which has no image bundle.
  let entry = relayPath;
  let root = repo;
  if (mode === 'bundled' || mode === 'signed') {
    const image = await relayRoot(t, bundle ?? imageBundle());
    entry = image.entry;
    root = image.dir;
  }

  const agent = createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ status: 'ok', component: 'worker', protocol: 2 }));
    }
    if (worker) return worker(req, res, state);
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"not_found"}');
  }).listen(0, '127.0.0.1');
  await once(agent, 'listening');
  t.after(() => { agent.closeAllConnections(); agent.close(); });

  const config = join(dataDir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: { [AGENT]: { url: `http://127.0.0.1:${agent.address().port}`, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { [OWNER]: { agent: AGENT, passwordEnv: 'OWNER_PASSWORD' } }, routes: [], inbox: [],
  }));
  if (seed) await seed(dataDir);

  const child = spawn(process.execPath, [entry], {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, ...RELAY_ENV, MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: dataDir,
      MANOLO_COOKIE_SECURE: '0', PRIMARY_TOKEN: TOKEN, OWNER_PASSWORD: PASSWORD,
      PORT: '0', MANOLO_INTERNAL_PORT: '0',
      ...(mode === 'signed' && { MANOLO_WORKSPACE_PUBLIC_KEY: PUBLIC_X }),
      ...relayEnv,
    },
  });
  let logs = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { logs += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { logs += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.kill('SIGKILL');
      await closed;
    }
  });
  const base = await (async () => {
    for (let attempt = 0; attempt < 400; attempt++) {
      assert.equal(child.exitCode, null, logs);
      const port = /web listening on .*:(\d+)/.exec(logs)?.[1];
      if (port) return `http://127.0.0.1:${port}`;
      await sleep(25);
    }
    assert.fail(`Relay did not listen: ${logs}`);
  })();
  return { base, logs: () => logs, child, dataDir };
}

// A request helper with the three things these tests always need: the owner's credentials, no automatic redirect
// following (a 303 to sign-in is a fact about the route, not a detour), and a HEAD that returns no body.
export function client(base) {
  const authorization = `Basic ${Buffer.from(`${OWNER}:${PASSWORD}`).toString('base64')}`;
  return async (path, { method = 'GET', auth = authorization, accept, headers = {} } = {}) => {
    const reply = await fetch(new URL(path, base), {
      method, redirect: 'manual',
      headers: { ...(auth && { authorization: auth }), ...(accept && { accept }), ...headers },
    });
    return {
      status: reply.status,
      headers: reply.headers,
      text: () => reply.text(),
      json: () => reply.json(),
    };
  };
}
