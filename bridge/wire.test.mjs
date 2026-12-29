import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:https';
import { homeClient } from './service.mjs';
import { listen, post } from './wire.mjs';

const host = '127.0.0.1';
function certificates(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'wire-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = args => execFileSync('openssl', args.split(' '), { cwd, stdio: 'ignore' });
  const read = name => readFileSync(join(cwd, name));
  const make = (name, flags) => run(`req -new -newkey rsa:2048 -nodes -subj /CN=${name} -keyout ${name}.key ${flags}`);
  for (const root of ['root', 'other']) make(root, `-x509 -days 1 -addext basicConstraints=critical,CA:TRUE -out ${root}.crt`);
  writeFileSync(join(cwd, 'ext'), `subjectAltName=IP:${host}\n`);
  function leaf(name, peer, usage = 'serverAuth') {
    writeFileSync(join(cwd, 'ext'), `subjectAltName=IP:${host}\nextendedKeyUsage=${usage}\n`);
    make(name, '-out leaf.csr');
    run(`x509 -req -in leaf.csr -CA root.crt -CAkey root.key -CAcreateserial -days 1 -extfile ext -out ${name}.crt`);
    return { ca: read('root.crt'), cert: read(`${name}.crt`), key: read(`${name}.key`), peer };
  }
  return { client: leaf('bridge', 'home-a', 'clientAuth'), server: leaf('home-a', 'bridge'), wrong: leaf('other-client', 'home-a', 'clientAuth'), other: read('other.crt') };
}

test('private exchange on loopback', async t => {
  const { client, server, wrong, other } = certificates(t);
  const calls = [];
  const listener = await listen({ tls: server, host, port: 0, async handle(value) {
    calls.push(value);
    if (value.fail) throw Error('private detail');
    if (value.large) return 'x'.repeat(200000);
    return { echo: value };
  } });
  t.after(() => listener.close());
  const url = `https://${host}:${listener.address().port}/exchange`;
  const envelope = { text: 'synthetic 🌱' };
  const send = options => post({ tls: client, url, envelope, ...options });
  const rejected = { message: 'Bridge exchange failed' };
  for (const tls of [wrong, { ...client, peer: 'wrong' }, { ...client, ca: other }, { ...client, cert: undefined }]) {
    await assert.rejects(send({ tls }), rejected);
  }
  await assert.rejects(send({ url: url.replace(host, 'localhost') }), rejected);
  await assert.rejects(send({ url: url.replace('https:', 'http:') }), rejected);
  await assert.rejects(send({ envelope: 'x'.repeat(200000) }), rejected);
  for (const [method, suffix, body] of [['GET', '', ''], ['POST', '?unexpected', '{}'], ['POST', '', '{'], ['POST', '', 'x'.repeat(200000)]]) {
    await new Promise((resolve, reject) => {
      const req = request(url + suffix, { ...client, agent: false, method, headers: { 'content-type': 'application/json' } }, res => {
        res.resume();
        if (res.statusCode >= 400) resolve(); else reject(Error('Unexpected success'));
      });
      req.on('error', reject).end(body);
    });
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(await send(), { echo: envelope });
  await assert.rejects(send({ envelope: { fail: true } }), rejected);
  await assert.rejects(send({ envelope: { large: true } }), rejected);
  assert.equal(calls.length, 3);
});

test('receiver client is client-only, independent of gateway trust and bound to its key', t => {
  const { client, server, other, wrong } = certificates(t);
  const files = { 'ca.crt':other, 'tls.key':server.key, 'homes-ca.crt':client.ca, 'homes-client.crt':client.cert, 'homes-client.key':client.key };
  const load = changes => homeClient(name => ({ ...files, ...changes })[name]);
  assert.ok(load({}).cert.equals(client.cert));
  for (const changes of [{ 'ca.crt':client.ca }, { 'tls.key':client.key }, { 'homes-client.key':wrong.key },
    { 'homes-client.crt':server.cert, 'homes-client.key':server.key }, { 'homes-ca.crt':other },
    { 'homes-client.crt':wrong.cert, 'homes-client.key':wrong.key }]) assert.throws(() => load(changes));
});

test('larger wire budget requires opt-in on both sides', async t => {
  const {client,server} = certificates(t);
  const listener = await listen({tls:server,host,port:0,media:true,handle:value=>value});
  t.after(()=>listener.close());
  const opts = {url:`https://${host}:${listener.address().port}/exchange`,tls:client,envelope:'x'.repeat(4200000)};
  await assert.rejects(post(opts));
  assert.equal((await post({...opts,media:true})).length,opts.envelope.length);
  await assert.rejects(post({...opts,media:true,envelope:'x'.repeat(5300000)}));
});
