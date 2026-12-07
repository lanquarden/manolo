import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { nextWorkspaceBundle } from '../src/workspace-release.mjs';

const preview = new URL('../tools/local-workspace-preview.mjs', import.meta.url);

// A v1 artifact - the six-file legacy shell - is no longer something the preview can serve. Its only job was to render the
// retired renderer from a signed bundle, so the negative case is the whole test: the file is refused, and nothing on the
// preview's own origin pretends otherwise.
test('the PR preview refuses a legacy v1 artifact instead of rendering it', { timeout: 10_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'manolo-preview-legacy-'));
  const path = join(dir, 'workspace.json');
  writeFileSync(path, JSON.stringify({
    manifest: { bundleId: 'f'.repeat(64) },
    assets: Object.fromEntries(['index.html', 'style.css', 'theme.js', 'app.js', 'markdown.mjs', 'pending-turn.mjs']
      .map(name => [name, Buffer.from(`legacy:${name}`).toString('base64')])),
  }));
  const child = spawn(process.execPath, [preview.pathname, path], { stdio: ['ignore', 'pipe', 'pipe'] });
  const exit = once(child, 'close');
  t.after(async () => { child.kill(); await exit; rmSync(dir, { recursive: true, force: true }); });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const [code] = await exit;
  assert.notEqual(code, 0, 'a v1 artifact must not start a preview server');
  assert.doesNotMatch(output, /http:\/\/127\.0\.0\.1:\d+\/\s*$/m, 'no listener may be printed for a refused artifact');
});

test('PR Next preview serves versioned assets and only read-only fixtures', { timeout: 10_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'manolo-next-preview-'));
  const path = join(dir, 'workspace.json');
  const revision = 'a'.repeat(40);
  const asset = '_next/static/chunks/fixture.js';
  const url = `/workspace-next/${revision}/${asset}`;
  const { id, ...bundle } = nextWorkspaceBundle(revision, {
    'index.html': Buffer.from(`<!doctype html><html><body><script>void 0</script><script src="${url}"></script></body></html>`),
    [asset]: Buffer.from('void 0;'),
  });
  writeFileSync(path, JSON.stringify({ ...bundle, manifest: { format: bundle.format, revision, bundleId: id } }));
  const child = spawn(process.execPath, [preview.pathname, path], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exit = once(child, 'close');
  t.after(async () => { child.kill(); await exit; rmSync(dir, { recursive: true, force: true }); });
  let printed = '';
  for await (const chunk of child.stdout) {
    printed += chunk;
    if (printed.includes('\n')) break;
  }
  assert.match(printed.trim(), /^http:\/\/127\.0\.0\.1:[0-9]+\/$/);
  const get = (path, opts) => fetch(new URL(path, printed.trim()), opts);
  const page = await get('/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /'sha256-/);
  assert.doesNotMatch(page.headers.get('content-security-policy'), /unsafe-inline|unsafe-eval/);
  // The page alias is retired here too: the preview prints the root it actually serves.
  assert.equal((await get('/next-workspace/')).status, 404);
  assert.equal(await (await get(url)).text(), 'void 0;');
  assert.equal((await get(url.replace(revision, 'b'.repeat(40)))).status, 404);
  assert.equal((await (await get('/api/session')).json()).user, 'Preview');
  assert.equal((await get('/api/turns', { method: 'POST' })).status, 405);
});
