import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:https';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { certificate } from './fixture.mjs';
import { hash } from './external/https.mjs';
import { loopbackInventory } from './inventory/loopback.mjs';

const a = 'a'.repeat(26), b = 'b'.repeat(26), i = 'i'.repeat(26), j = 'j'.repeat(26);
const item = (vault, id) => ({
  vault: { id: vault }, id, category: 'LOGIN', version: 1, title: 'PRIVATE',
  urls: [{ href: 'https://example.invalid/PRIVATE' }], tags: ['PRIVATE'],
  fields: [{ value: 'PRIVATE' }], notesPlain: 'PRIVATE',
});
const digest = (vault, entries) => hash(JSON.stringify([vault, entries]));
const denied = { message: 'unavailable' };

async function mock(t) {
  const dir = mkdtempSync(join(tmpdir(), 'inventory-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ca = certificate(dir, 'ca');
  const tls = certificate(dir, 'peer', 'ca');
  const access = {
    home: 'first', epoch: 1, shared: [a, b], revision: 1, owner: true, expires: Date.now() + 4900,
    labels: { [`${a}/${i}`]: 'Office' },
    digests: { [a]: digest(a, [[i, 1, null], [j, 1, null]]), [b]: digest(b, []) },
  };
  const state = { access, calls: [], rows: { [a]: [item(a, j), item(a, i)], [b]: [] } };
  const server = createServer(tls, (req, res) => {
    state.calls.push([req.method, req.url]);
    if (req.headers.authorization !== 'Bearer fixture-only') return res.writeHead(401).end();
    const vault = req.url.split('/')[3];
    res.setHeader('content-type', 'application/json');
    if (state.respond) return state.respond(res);
    res.end(JSON.stringify(state.rows[vault]));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const config = {
    home: 'first', port: server.address().port, ca: ca.cert, serverPin: tls.pin, authority: () => access,
  };
  assert.throws(() => loopbackInventory(config));
  const open = extra => loopbackInventory({ ...config, enabled: true, ...extra });
  return Object.assign(state, open(), { open });
}

test('pinned loopback list only, owner labels, broker pagination and exact policy binding', async t => {
  const { agent, owner, recheck, calls } = await mock(t);
  const first = await agent.list_secrets(1);
  const { ref } = first.items[0];
  assert.deepEqual(first.items, [{ ref, name: 'Office', policy: 'Deny', source: 'fallback' }]);
  assert.deepEqual(calls, [a, b].map(v => ['GET', `/v1/vaults/${v}/items`]));
  const second = await agent.list_secrets(1, first.next);
  assert.equal(second.items[0].name, 'Shared item');
  assert.equal(second.next, null);
  assert.doesNotMatch(JSON.stringify([first, second]), /PRIVATE/);
  await owner.apply(await owner.preview(a, null, 'Ask'));
  await owner.apply(await owner.preview(a, i, 'Allow'));
  const use = await recheck(ref);
  assert.equal(use.policy, 'Allow');
  assert.equal((await recheck(second.items[0].ref)).policy, 'Ask');
  await assert.rejects(recheck(second.items[0].ref, use.revision), denied);
  assert.ok(calls.every(([method, path]) => method === 'GET' && [a, b].some(v => path === `/v1/vaults/${v}/items`)));
});

test('no stale Allow or handle after move out and back or observed version reuse', async t => {
  const { agent, owner, recheck, access, rows } = await mock(t);
  await owner.apply(await owner.preview(a, i, 'Allow'));
  const old = (await agent.list_secrets()).items[0];
  assert.equal(old.policy, 'Allow');
  const restore = { ...access.digests };
  rows[a].pop();
  rows[b].push(item(b, i));
  access.digests = { [a]: digest(a, [[j, 1, null]]), [b]: digest(b, [[i, 1, null]]) };
  await assert.rejects(recheck(old.ref), denied);
  rows[b].pop();
  rows[a].push(item(a, i));
  access.digests = restore;
  const current = (await agent.list_secrets()).items[0];
  assert.notEqual(current.ref, old.ref);
  assert.equal(current.policy, 'Deny');
  await owner.apply(await owner.preview(a, i, 'Allow'));
  rows[a][1].version++;
  access.digests[a] = digest(a, [[i, 2, null], [j, 1, null]]);
  assert.equal((await agent.list_secrets()).items[0].policy, 'Deny');
  await assert.rejects(recheck(current.ref), denied);
});

test('unchanged revision does not excuse partial, malformed, redirected or oversized responses', async t => {
  const f = await mock(t);
  const list = () => f.agent.list_secrets();
  for (const body of [[], [item(a, i)], [item(a, i), item(a, i)], [item(b, i), item(a, j)],
    [{ ...item(a, i), state: 'NEW' }, item(a, j)], { items: f.rows[a] }, 'PRIVATE'.repeat(10000)]) {
    f.respond = res => res.end(JSON.stringify(body));
    await assert.rejects(list(), denied);
  }
  for (const status of [302, 401, 404, 500]) {
    f.respond = res => res.writeHead(status, { location: '/PRIVATE' }).end('PRIVATE');
    await assert.rejects(list(), denied);
  }
  assert.equal(f.calls.length, 11);
  f.respond = null;
  f.access.labels[`${a}/${i}`] = 'https://example.invalid/PRIVATE';
  await assert.rejects(list(), denied);
});

test('pin mismatch, expiry and mid-body share withdrawal stop disclosure and next hop', async t => {
  const f = await mock(t);
  await assert.rejects(f.open({ serverPin: '0'.repeat(64) }).agent.list_secrets(), denied);
  f.access.expires = Date.now() - 1;
  await assert.rejects(f.agent.list_secrets(), denied);
  assert.equal(f.calls.length, 0);
  f.access.expires = Date.now() + 4900;
  f.respond = res => {
    const body = JSON.stringify(f.rows[a]);
    res.write(body.slice(0, 10));
    f.access.shared = [b];
    res.end(body.slice(10));
  };
  await assert.rejects(f.agent.list_secrets(), denied);
  assert.equal(f.calls.length, 1);
});

test('no disclosure on absent independent witness, observed rollback or expired lease during read', async t => {
  const f = await mock(t);
  const list = () => f.agent.list_secrets();
  f.access.revision = 2;
  await list();
  f.access.revision = 1;
  await assert.rejects(list(), denied);
  f.access.revision = 3;
  const expected = f.access.digests[a];
  delete f.access.digests[a];
  await assert.rejects(list(), denied);
  f.access.digests[a] = expected;
  f.respond = res => {
    f.access.expires = Date.now() - 1;
    res.end(JSON.stringify(f.rows[a]));
  };
  await assert.rejects(list(), denied);
});

test('failed admission burns preview; authoritative save is distinct from later read failure', async t => {
  const f = await mock(t);
  const review = await f.owner.preview(a, null, 'Allow');
  f.access.owner = false;
  await assert.rejects(f.owner.apply(review), denied);
  f.access.owner = true;
  await assert.rejects(f.owner.apply(review), denied);
  assert.equal((await f.agent.list_secrets()).items[0].policy, 'Deny');
  const fresh = await f.owner.preview(a, null, 'Allow');
  assert.deepEqual(await f.owner.apply(fresh), { status: 'saved' });
  f.access.expires = 0;
  await assert.rejects(f.agent.list_secrets(), denied);
  f.access.expires = Date.now() + 4900;
  assert.equal((await f.agent.list_secrets()).items[0].policy, 'Allow');
  await assert.rejects(f.owner.apply(fresh), denied);
});
