import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { openWorkspaceSelection, workspaceBackendOnDisk, WORKSPACE_REVISION } from '../src/workspace-artifact.mjs';
import { NEXT_WORKSPACE_LIMITS, verifyNextWorkspace, verifyWorkspace, workspaceBundle } from '../src/workspace-release.mjs';
import { readNextExport } from '../tools/workspace-artifact.mjs';

// The artifact tool is the only place a built Next export becomes a signed payload, so these tests drive it the way CI
// does: a real `git` revision, a real export directory on disk and the real verifiers. Two things they pin that the relay
// tests cannot: that the legacy bundle it prints is still byte for byte the v1 one, and that the export reader packages
// exactly `index.html` plus the typed chunks under `_next/static/` - no second page, no source map, no `.txt`.

const app = resolve(import.meta.dirname, '..');
const tool = join(app, 'tools/workspace-artifact.mjs');
const REVISION = 'a'.repeat(40);
const OTHER_REVISION = 'b'.repeat(40);

const artifact = (repo, ...args) => JSON.parse(execFileSync(process.execPath, [tool, ...args], { cwd: repo, encoding: 'utf8' }));

// `execFileSync` reports a failure with the message and the exit status; the test cares about the message.
function failure(repo, ...args) {
  try {
    artifact(repo, ...args);
  } catch (error) {
    return `${error.stdout ?? ''}${error.stderr ?? ''}`;
  }
  return assert.fail(`expected the artifact tool to refuse ${JSON.stringify(args)}`);
}

function temp(t, name) {
  const dir = mkdtempSync(join(tmpdir(), name));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

// A revision with exactly the layout `next build` writes: the page, its chunks, and the things it must not carry.
async function exportDir(t, { revision = REVISION, html, files = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-next-export-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const chunk = `_next/static/chunks/main-${revision.slice(0, 8)}.js`;
  const contents = {
    'index.html': html ?? `<!doctype html><html><head>` +
      `<link rel="stylesheet" href="/workspace-next/${revision}/_next/static/css/app.css"></head><body>` +
      `<script>self.__next_f=self.__next_f||[];self.__next_f.push([1,"0:\\"x\\""])</script>` +
      `<script src="/workspace-next/${revision}/${chunk}"></script></body></html>`,
    '_next/static/css/app.css': 'body{color:#eee}',
    [chunk]: 'document.documentElement.dataset.fixture="loaded";',
    // Files a real export also writes and the artifact must not carry: a second page, its RSC payloads, a source map and
    // an untyped manifest chunk.
    '404.html': '<!doctype html><p>not found</p>',
    '_not-found/index.html': '<!doctype html><p>not found</p>',
    'index.txt': '{"rsc":true}',
    [`${chunk}.map`]: '{}',
    '_next/static/chunks/notes.txt': 'not an asset',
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

// A git revision the tool can read: the real source tree, committed once, so `git show` and the on-disk backend agree.
function revisionRepo(t) {
  const repo = temp(t, 'manolo-artifact-');
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: repo, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  }).trim();
  cpSync(join(app, 'src'), join(repo, 'src'), { recursive: true });
  for (const name of ['package.json', 'package-lock.json']) cpSync(join(app, name), join(repo, name));
  git('init', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('add', '.');
  git('commit', '-q', '-m', 'Workspace baseline');
  return { repo, revision: git('rev-parse', 'HEAD') };
}

test('the reader packages index.html and the typed chunks, and nothing else in the export', async t => {
  const dir = await exportDir(t);
  const files = readNextExport(dir, REVISION);
  assert.deepEqual([...files.keys()].sort(), [
    '_next/static/chunks/main-aaaaaaaa.js',
    '_next/static/css/app.css',
    'index.html',
  ]);
  assert.ok(files.get('index.html').length > 0);
  assert.equal(files.get('_next/static/css/app.css').toString(), 'body{color:#eee}');
});

test('the reader refuses an export that would load code from another path', async t => {
  const namespace = `/workspace-next/${REVISION}`;
  const legit = `<link rel="stylesheet" href="${namespace}/_next/static/css/app.css">`;
  const page = src => `<!doctype html><html><head>${legit}</head><body><script src="${src}"></script></body></html>`;
  const cases = [
    ['/next-workspace/_next/static/chunks/x.js', /demo namespace \/next-workspace\//],
    ['/_next/static/chunks/x.js', /bare \/_next\/ path/],
    [`/workspace-next/${OTHER_REVISION}/_next/static/chunks/x.js`, /addresses revision b{40}/],
    [`${namespace}/_next/static/chunks/missing.js`, /which is not a packaged \.js\/\.css asset/],
    [`${namespace}/index.txt`, /which is not a packaged \.js\/\.css asset/],
    ['_next/static/chunks/x.js', /is relative/],
  ];
  for (const [src, expected] of cases) {
    const dir = await exportDir(t, { html: page(src) });
    assert.throws(() => readNextExport(dir, REVISION), expected, src);
  }
});

test('the reader refuses an export with no page, no static directory, a symlink or an oversized file', async t => {
  const bare = temp(t, 'manolo-next-bare-');
  assert.throws(() => readNextExport(bare, REVISION), /has no readable index.html/);

  const noStatic = await exportDir(t, { files: {} });
  rmSync(join(noStatic, '_next'), { recursive: true, force: true });
  assert.throws(() => readNextExport(noStatic, REVISION), /has no _next\/static directory/);

  const linked = await exportDir(t);
  symlinkSync(join(linked, '_next/static/css/app.css'), join(linked, '_next/static/css/linked.css'));
  assert.throws(() => readNextExport(linked, REVISION), /symlink/);

  const big = await exportDir(t, { files: { '_next/static/chunks/big.js': 'x'.repeat(NEXT_WORKSPACE_LIMITS.fileBytes + 1) } });
  assert.throws(() => readNextExport(big, REVISION), /larger than the \d+ bytes an artifact can carry/);

  const anyDir = await exportDir(t);
  assert.throws(() => readNextExport(anyDir, 'not-a-sha'), /full 40-character commit SHA/);
});

test('the legacy command still prints the same v1 artifact', { timeout: 60_000 }, t => {
  const { repo, revision } = revisionRepo(t);
  const { id, assets } = workspaceBundle(name => readFileSync(join(repo, 'src/web', name)));
  const manifest = { revision, backend: workspaceBackendOnDisk(repo), bundleId: id };
  assert.deepEqual(artifact(repo, 'build', revision), { manifest, assets });
  // The signed shape is the same fields plus the detached approval and the manifest signature; the approval verifies
  // against the id of exactly these bytes.
  const { privateKey } = generateKeyPairSync('ed25519');
  const pem = join(temp(t, 'manolo-artifact-key-'), 'key.pem');
  writeFileSync(pem, privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const signed = artifact(repo, 'build', revision, pem);
  assert.deepEqual(Object.keys(signed).sort(), ['approval', 'assets', 'manifest', 'signature']);
  assert.deepEqual(verifyWorkspace({ assets: signed.assets, approval: signed.approval }, id, privateKey).id, id);
});

test('the packaged command prints a next-v2 artifact that the worker verifier accepts', { timeout: 90_000 }, async t => {
  const { repo, revision } = revisionRepo(t);
  const dir = await exportDir(t, { revision });
  const backend = workspaceBackendOnDisk(repo);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pem = join(temp(t, 'manolo-artifact-key-'), 'key.pem');
  writeFileSync(pem, privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const sel = temp(t, 'manolo-artifact-selection-');

  const unsigned = artifact(repo, 'build', revision, '--next', dir);
  assert.deepEqual(Object.keys(unsigned).sort(), ['assets', 'format', 'manifest', 'revision']);
  assert.equal(unsigned.format, 'next-v2');
  assert.equal(unsigned.manifest.format, 'next-v2');
  assert.equal(unsigned.revision, revision);
  assert.equal(unsigned.manifest.revision, revision);
  assert.equal(unsigned.manifest.backend, backend);
  assert.deepEqual(Object.keys(unsigned.assets).sort(), [
    '_next/static/chunks/main-aaaaaaaa.js'.replace('aaaaaaaa', revision.slice(0, 8)),
    '_next/static/css/app.css',
    'index.html',
  ]);
  // The page inside carries the revision namespace and never the demo one, which is the whole point of the prefix.
  const page = Buffer.from(unsigned.assets['index.html'], 'base64').toString('utf8');
  assert.match(page, new RegExp(`/workspace-next/${revision}/_next/static/chunks/`));
  assert.doesNotMatch(page, /\/next-workspace\//);

  const signed = artifact(repo, 'build', revision, pem, '--next', dir);
  assert.deepEqual(Object.keys(signed).sort(), ['approval', 'assets', 'format', 'manifest', 'revision', 'signature']);
  const verified = verifyNextWorkspace(
    { format: signed.format, revision: signed.revision, assets: signed.assets, approval: signed.approval },
    publicKey, signed.manifest.bundleId
  );
  assert.equal(verified.id, signed.manifest.bundleId);
  assert.deepEqual(Object.keys(verified.files).sort(), Object.keys(signed.assets).sort());

  // Activation is what the worker does: shape, backend, id, approval and the v2 manifest signature, then rollback.
  const selection = openWorkspaceSelection(sel, backend, publicKey);
  const activated = selection.activate(signed, revision);
  assert.equal(activated.active.format, 'next-v2');
  assert.equal(activated.active.revision, revision);
  assert.equal(activated.active.bundleId, signed.manifest.bundleId);
  assert.equal(selection.serve().format, 'next-v2');
  assert.deepEqual(selection.rollback(), { active: 'bundled', previous: { format: 'next-v2', revision, backend, bundleId: signed.manifest.bundleId } });

  // One flipped base64 character in a chunk is a different bundle id, so the manifest no longer covers the bytes.
  const tampered = { ...signed, assets: { ...signed.assets } };
  const chunk = Object.keys(tampered.assets).find(name => name.endsWith('.js'));
  const bytes = Buffer.from(tampered.assets[chunk], 'base64');
  bytes[0] ^= 0xff;
  tampered.assets[chunk] = bytes.toString('base64');
  assert.throws(() => selection.activate(tampered, revision), /does not match the expected id|does not match its manifest/);
  // Without a signature the worker has nothing to verify, so an unsigned artifact is never an activation.
  assert.throws(() => selection.activate(unsigned, revision), /not signed|Invalid Next workspace artifact shape/);
});

test('the packaged command refuses another revision, a demo export and malformed arguments', { timeout: 90_000 }, async t => {
  const { repo, revision } = revisionRepo(t);
  const foreign = await exportDir(t, { revision: OTHER_REVISION });
  assert.match(failure(repo, 'build', revision, '--next', foreign), /addresses revision b{40}/);

  // A demo export is the export a loopback run builds; its assets carry `/next-workspace/`, which a signed page must not.
  const demo = await exportDir(t, {
    html: `<!doctype html><html><head><link rel="stylesheet" href="/next-workspace/_next/static/css/app.css"></head>` +
      `<body><script src="/next-workspace/_next/static/chunks/main-aaaaaaaa.js"></script></body></html>`,
  });
  assert.match(failure(repo, 'build', revision, '--next', demo), /demo namespace \/next-workspace\//);

  assert.match(failure(repo, 'build'), /^Usage: node tools\/workspace-artifact\.mjs build/);
  assert.match(failure(repo, 'build', revision, '--next'), /--next needs an export directory/);
  assert.match(failure(repo, 'build', revision, '--next', demo, '--next', demo), /--next may be given only once/);
  assert.match(failure(repo, 'build', revision, '--sign'), /Unknown option --sign/);
  assert.match(failure(repo, 'build', revision, 'key', 'extra'), /^Usage: node tools\/workspace-artifact\.mjs build/);
  // The legacy invocation keeps working while the new option is present in either order, as `[key] --next <dir>`.
  const dir = await exportDir(t, { revision });
  const viaOptionAfterKey = artifact(repo, 'build', revision, '--next', dir);
  assert.equal(viaOptionAfterKey.format, 'next-v2');
  assert.ok(viaOptionAfterKey.manifest.bundleId.length === 64);
  assert.equal(WORKSPACE_REVISION.test(viaOptionAfterKey.revision), true);
});
