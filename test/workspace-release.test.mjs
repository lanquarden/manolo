import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { createRelayWorkspace } from '../src/relay-workspace.mjs';
import { approveWorkspace, workspaceBundle } from '../src/workspace-release.mjs';

test('relay accepts exact signed workspace bytes and refuses an altered asset before serving HTML', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const release = workspaceBundle(name => Buffer.from(name === 'index.html' ? '<script src="/app.js"></script>' : name));
  const approval = approveWorkspace(release.id, privateKey);
  let candidate = { assets: release.assets, approval, headers: { 'set-cookie': 'not-forwarded' } };
  const proxy = createRelayWorkspace(publicKey.export({ format: 'jwk' }).x, async () => candidate);
  const get = async path => {
    const result = {};
    result.matched = await proxy.serve({
      writeHead(status, headers) { Object.assign(result, { status, headers }); },
      end(bytes) { result.body = String(bytes); },
    }, path, { agent: 'dev', name: 'owner' });
    return result;
  };
  assert.deepEqual(await get(`/workspace/${release.id}/app.js`), { matched: false }, 'must verify bundle before serving assets');
  const page = await get('/');
  assert.equal(page.status, 200);
  assert.equal(page.headers['set-cookie'], undefined);
  assert.equal(page.body, `<script src="/workspace/${release.id}/app.js"></script>`);
  assert.equal((await get(`/workspace/${release.id}/app.js`)).body, 'app.js');
  candidate = { assets: { ...release.assets, 'app.js': Buffer.from('different asset bytes').toString('base64') }, approval };
  const unavailable = await get('/');
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal((await get(`/workspace/${release.id}/app.js`)).body, 'app.js', 'cache holds only the earlier verified bytes');
});
