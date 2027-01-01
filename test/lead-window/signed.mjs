// Explicit, test-only catalog of one. No publisher, registry, or home update service.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BACKGROUND_CONTEXT as ctx, Workspace, withTicks } from '@earendil-works/pi-roam/v1';
import { AgentConversation, ROOT_MAIN } from '@earendil-works/pi-roam/v1/sessions';
import { owner, testServer, thingsStore, TEST_MODEL_PROVIDER } from '@earendil-works/pi-roam/v1/testing';
import { install, readReceipt, verifyInstalled } from '../../updates/install.mjs';
import { manifestDigest } from '../../updates/oci.mjs';
import { describe, hostVersion, sha256, signedBytes, verifyArtifact, verifyRelease } from '../../updates/release.mjs';
import { kurowireArtifact } from '../../updates/scripts/kurowire.mjs';

process.umask(0o077);
const root = resolve(import.meta.dirname, '../..');
const read = path => readFileSync(path, 'utf8');
assert.equal(hostVersion, '1.12.0');
const name = 'manolo.guardtrial', version = '0.0.1';
const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
function overlay(base, endpoint) {
  assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
  function patch(text, marker, value) {
    assert.equal(text.split(marker).length, 2, `Fixture drift: ${marker}`);
    return text.replace(marker, () => value);
  }
  const faux = path => read(join(TEST_MODEL_PROVIDER, path)).replaceAll('pi.test-model-provider', name);
  const files = [];
  function add(path, source) {
    files.push({ path, content: Buffer.from(source).toString('base64'), sha256: sha256(source) });
  }
  add('plugin.json', JSON.stringify({ name, version, title: 'Trial', description: 'Disposable signed loopback' }));
  let contract = patch(faux('contract.ts'), 'api: "faux"', 'api: "openai-completions"');
  assert.equal(contract.split('http://localhost:0').length, 4);
  contract = contract.replaceAll('http://localhost:0', endpoint);
  add('contract.ts', patch(contract, '["faux-1", "faux-thinking"]', '["faux-1"]'));
  const server = patch(faux('server.ts'), 'typed: async () => TYPED', 'typed: async () => []');
  add('server.ts', patch(server, ' ?? FAUX_TYPED_MODELS.find(({ id }) => id === model)', ''));
  add('worker.ts', patch(read(join(import.meta.dirname, 'signed-worker.ts')), 'SIGNED_FIXTURE',
    JSON.stringify({ base, endpoint, publicKey })));
  for (const path of ['lead-guard.ts', 'lead-window.ts']) add(path, read(join(root, 'assistant/kurowire/managed', path)));
  return verifyArtifact({ name, version, kind: 'plugin', requiresRoam: hostVersion, apiVersion: 1, storageVersion: 1,
    capabilities: ['fixture'], changes: 'Disposable loopback provider only', files });
}
function signed(artifact) {
  const manifest = { schema: 1, channel: 'canary', sequence: 1, commit: '0'.repeat(40),
    artifacts: [{ ...describe(artifact), digest: manifestDigest('artifact', artifact) }] };
  return { manifest, signature: sign(null, signedBytes(manifest), privateKey).toString('base64') };
}
function admit(envelope, artifact) {
  const manifest = verifyRelease(envelope, { canary: publicKey }, 'canary');
  assert.equal(manifest.artifacts.length, 1);
  const [member] = manifest.artifacts;
  assert.equal(member.name, name);
  assert.equal(member.version, version);
  if (member.digest !== manifestDigest('artifact', artifact)) throw Error('Fixture digest mismatch');
  return verifyArtifact(artifact, member);
}

// Exercise the real installer and stock CLI in a separate empty HOME, like updates/install.test.mjs.
async function load(home, envelope, artifact) {
  const artifacts = [admit(envelope, artifact)];
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise(done => socket.close(done));
  const cli = join(root, 'node_modules/@earendil-works/pi-roam/dist/pi-roam.js');
  const child = spawn(process.execPath, [cli, 'server', '--pi', 'default', '--port', String(port)], {
    cwd: home, env: { HOME: home, PATH: process.env.PATH, LANG: 'C.UTF-8' }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const closed = once(child, 'close');
  try {
    const [msg] = await Promise.race([once(child, 'message', { signal: AbortSignal.timeout(30000) }), closed]);
    assert.deepEqual(msg, { kind: 'listening', port });
    const active = { envelope, artifacts, digest: manifestDigest('release', envelope) };
    const dir = join(home, '.config/pi/server/default/plugins', name);
    await install({ home, artifacts, receipt: { active }, health: async () => {
      assert.equal(JSON.parse(read(join(dir, 'plugin.json'))).version, version);
    } });
    assert.ok(await verifyInstalled({ home, artifacts }));
    const saved = (await readReceipt(home)).active;
    assert.equal(saved.digest, active.digest);
    admit(saved.envelope, saved.artifacts[0]);
    return dir;
  } finally {
    child.kill();
    await closed;
  }
}

const calls = [];
const loop = createServer(async (req, res) => {
  assert.equal(req.method, 'POST');
  assert.equal(req.url, '/v1/chat/completions');
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const { model, messages, stream } = JSON.parse(Buffer.concat(chunks));
  assert.ok(stream && model === 'faux-1');
  const marks = JSON.stringify(messages).match(/(?:RUN|PAST)\d{3}/g) ?? [];
  calls.push(marks);
  const answer = 'PAST' + marks.at(-1).slice(3) + ' story'.repeat(5000);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const [delta, finish_reason] of [[{ role: 'assistant', content: answer }, null], [{}, 'stop']]) {
    const choices = [{ index: 0, delta, finish_reason }];
    res.write(`data: ${JSON.stringify({ id: 'trial', object: 'chat.completion.chunk', model, created: 1, choices })}\n\n`);
  }
  res.end('data: [DONE]\n\n');
});
const base = mkdtempSync(join(root, '.s'));
let client, server;
try {
  loop.listen(0, '127.0.0.1');
  await once(loop, 'listening');
  const endpoint = `http://127.0.0.1:${loop.address().port}/v1`;
  const artifact = overlay(base, endpoint), envelope = signed(artifact);
  const forged = structuredClone(envelope);
  forged.manifest.sequence++;
  assert.throws(() => admit(forged, artifact), /Untrusted release/);
  const altered = structuredClone(artifact);
  const worker = altered.files.find(f => f.path === 'worker.ts');
  worker.content = Buffer.from('export default null').toString('base64');
  worker.sha256 = sha256(Buffer.from(worker.content, 'base64'));
  assert.throws(() => admit(envelope, altered), /Fixture digest mismatch/);
  const dir = await load(base, envelope, artifact);
  console.log('PASS rejected tampered manifest + rehashed worker; stock installed', name, version);
  // Load the installed provider, not a second unsigned copy. Grid remains a separate test dependency.
  const gridDir = join(base, 'grid');
  const gridArtifact = await kurowireArtifact(root);
  assert.ok(!gridArtifact.files.some(f => /lead-(guard|window)/.test(f.path)));
  for (const f of gridArtifact.files) {
    const path = join(gridDir, f.path);
    mkdirSync(resolve(path, '..'), { recursive: true });
    writeFileSync(path, Buffer.from(f.content, 'base64'));
  }
  for (const key of ['TMPDIR', 'XDG_RUNTIME_DIR', 'HOME']) process.env[key] = base;
  process.env.MANOLO_DM_DIR = join(base, 'no-dm');
  process.env.MANOLO_DISCORD_DIR = join(base, 'no-discord');
  process.env.MANOLO_AUDITOR_V1 = 'disabled';
  process.env.MANOLO_STATUS_DIR = join(base, 'no-status');
  process.env.MANOLO_STATUS_V1 = 'disabled';
  const { GridKind } = await import(join(gridDir, 'contract.ts'));
  const { FauxModelProvider } = await import(join(dir, 'contract.ts'));
  server = await testServer({ plugins: [gridDir, dir], dataDir: join(base, 'd') }, ctx);
  const by = await owner(server, ctx), store = await thingsStore(server.host, ctx);
  client = await server.client(by, ctx);
  const pi = withTicks(await client.get(Workspace, { workspace: store.pi }, ctx), 'make');
  const { workspace } = await pi.makeWorkspace({ kind: 'pi.coding.project', name: 'Offline',
    input: { folder: base, private: true } }, ctx);
  const project = withTicks(await client.get(Workspace, { workspace }, ctx), 'make');
  const { thing: provider } = await project.makeThing({ kind: FauxModelProvider.name, name: 'Offline', input: {} }, ctx);
  const { thing } = await project.makeThing({ kind: GridKind.name, name: 'Grid', input: {} }, ctx);
  const grid = withTicks(await client.get(GridKind.contract, { workspace, thing }, ctx), 'edit');
  const { id: session } = await grid.addAgent({ name: 'Lead', model: { provider, model: 'faux-1', thinking: 'off' } }, ctx);
  await grid.updateAgent({ id: session, operator: true }, ctx);
  const ends = join(base, 'ends');
  writeFileSync(ends, '');
  const identity = { session, workspace, grid: thing, provider, endpoint, scope: 'MD', model: 'faux-1' };
  function record(kind, record, options) {
    const signature = sign(null, Buffer.from(JSON.stringify({ kind, record })), privateKey).toString('base64');
    writeFileSync(join(base, kind), JSON.stringify({ record, signature }), options);
  }
  record('enrollment', { [session]: identity }, { flag: 'wx', mode: 0o400 });
  const rolling = { ...identity, mode: 'rolling' };
  async function restart(binding) {
    await client.close(ctx);
    record('settings', { binding });
    server = await server.restart(ctx);
    client = await server.client(by, ctx);
  }
  async function turn(i, denied = false) {
    const mark = 'RUN' + String(i).padStart(3, '0');
    const feed = withTicks(await client.get(AgentConversation, { session, conversation: ROOT_MAIN }, ctx), 'send');
    const prior = calls.length;
    await feed.submit({ parts: [mark + ' story'], requestId: mark, whenBusy: 'followUp' }, ctx);
    for (let n = 0; n < 300 && read(ends).split('\n').length <= i; n++) await delay(50);
    assert.equal(read(ends).split('\n')[i - 1], denied ? 'aborted' : 'answer');
    assert.equal(calls.length, prior + (denied ? 0 : 1));
    if (!denied) {
      assert.ok(calls.at(-1).includes(mark) && calls.at(-1).includes('RUN001'));
      if (i >= 8) {
        assert.ok(calls.at(-1).includes('RUN002'), 'owner constraint lost');
        assert.ok(!calls.at(-1).includes('PAST002'), 'retired assistant output sent');
      }
    }
  }
  await restart(rolling);
  for (let i = 1; i <= 8; i++) await turn(i);
  assert.ok(calls[2].includes('PAST002'));
  // Validly signed settings are insufficient without the independent identity match.
  let seq = 8;
  for (const bad of [undefined, { ...rolling, scope: 'Home Ops' }, { ...rolling, session: 'other' },
    { ...rolling, mode: 'paused' }]) {
    await restart(bad);
    await turn(++seq, true);
  }
  console.log('PASS missing binding, wrong scope/session and paused: zero dispatch across restarts');
  await restart(rolling);
  await turn(++seq);
  // Close the last worker before counting, including any late dispatch.
  await client.close(ctx);
  client = undefined;
  await server.close(ctx);
  server = undefined;
  assert.equal(calls.length, 9);
  console.log('PASS resumed with owner RUN002 and without retired assistant PAST002');
} finally {
  try {
    await client?.close(ctx);
  } finally {
    try { await server?.close(ctx); } finally {
      loop.close();
      rmSync(base, { recursive: true, force: true });
    }
  }
}
