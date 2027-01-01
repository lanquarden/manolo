import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:https';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { provisionPolicy } from './policy-store.mjs';
import { certificate } from '../fixture.mjs';
import { hash } from '../external/https.mjs';
import { loopbackInventory } from './loopback.mjs';

const a = 'a'.repeat(26), b = 'b'.repeat(26), i = 'i'.repeat(26), j = 'j'.repeat(26);
const item = (vault, id) => ({
  vault: { id: vault }, id, category: 'LOGIN', version: 1, title: 'PRIVATE',
  urls: [{ href: 'https://example.invalid/PRIVATE' }], tags: ['PRIVATE'],
  fields: [{ value: 'PRIVATE' }], notesPlain: 'PRIVATE',
});
const digest = (vault, entries) => hash(JSON.stringify([vault, entries]));


export async function mock(t) {
  const dir = mkdtempSync(join(tmpdir(), 'inventory-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ca = certificate(dir, 'ca');
  const tls = certificate(dir, 'peer', 'ca');
  const access = {
    home: 'first', ownership: 1, epoch: 1, shared: [a, b], revision: 1, owner: true, expires: Date.now() + 4900,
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
    binding: provisionPolicy(join(dir, 'policy.sqlite'), access.home, access.epoch, access.shared),
    home: 'first', port: server.address().port, ca: ca.cert, serverPin: tls.pin, authority: () => access,
  };
  assert.throws(() => loopbackInventory(config));
  const open = extra => loopbackInventory({ ...config, enabled: true, ...extra });
  return Object.assign(state, open(), { open });
}
