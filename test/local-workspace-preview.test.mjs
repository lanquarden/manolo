import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { nextWorkspaceBundle, workspaceBundle } from '../src/workspace-release.mjs';

const preview = new URL('../tools/local-workspace-preview.mjs', import.meta.url);

test('PR asset preview serves only local fixtures and refuses writes', { timeout: 10_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'manolo-preview-'));
  const path = join(dir, 'workspace.json');
  const { assets, id } = workspaceBundle();
  writeFileSync(path, JSON.stringify({ manifest: { bundleId: id }, assets }));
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
  assert.match(page.headers.get('content-security-policy'), /connect-src 'self'/);
  assert.equal(await page.text(), Buffer.from(assets['index.html'], 'base64').toString());
  assert.equal(await (await get('/app.js')).text(), Buffer.from(assets['app.js'], 'base64').toString());
  assert.equal((await (await get('/api/session')).json()).user, 'Preview');
  assert.equal((await get('/api/turns', { method: 'POST' })).status, 405);
  assert.equal((await get('/api/anything-else')).status, 404);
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
  assert.match(printed.trim(), /^http:\/\/127\.0\.0\.1:[0-9]+\/next-workspace\/$/);
  const get = (path, opts) => fetch(new URL(path, printed.trim()), opts);
  const page = await get('/next-workspace/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /'sha256-/);
  assert.doesNotMatch(page.headers.get('content-security-policy'), /unsafe-inline|unsafe-eval/);
  assert.equal(await (await get(url)).text(), 'void 0;');
  assert.equal((await get(url.replace(revision, 'b'.repeat(40)))).status, 404);
  assert.equal((await (await get('/api/session')).json()).user, 'Preview');
  assert.equal((await get('/api/turns', { method: 'POST' })).status, 405);
});
