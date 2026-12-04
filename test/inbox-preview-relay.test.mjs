import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { RELAY_ENV } from '../fixtures/admission.mjs';
import { PREVIEW_VERSION, normaliseInboxPreview } from '../src/inbox-preview.mjs';
import { MAX_PREVIEW_ASSET_BYTES } from '../src/preview-image.mjs';
import { pngBytes } from '../fixtures/preview-assets.mjs';

// The relay's half of the mockup preview route, over two owners on two agents and against a *synthetic* pod: nothing here
// starts a real worker or touches a real ledger, so a test can say exactly what a pod answers for a given owner, Task and
// item and then prove what the relay does with it.
//
// The claims are the route's scoping claims:
//   - the payload is requested from the agent that owns the *requesting* owner, with that owner asserted, and with the exact
//     pair (task, item) the browser sent - never one agent's ids resolved against another owner's scope;
//   - every mismatch the pod refuses (another owner, an item of another Task, a Task of another owner) reaches the browser as
//     the same 404, so the workspace cannot tell "not yours" from "not there";
//   - a pod answer that does not pass the contract is a 503, never something the browser's parser is the first to see;
//   - only GET is a route, and the preview route is not reachable through an agent that does not host work sessions.

const relayPath = fileURLToPath(new URL('../src/relay.mjs', import.meta.url));
const PASSWORD = 'p'.repeat(32);
const OTHER_PASSWORD = 'q'.repeat(32);
const PRIMARY_TOKEN = 't'.repeat(32);
const SECONDARY_TOKEN = 'u'.repeat(32);
const basic = (user, password) => ({ authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` });
const OWNER = basic('owner', PASSWORD);
const OTHER = basic('other', OTHER_PASSWORD);

// One Task on each agent, one open item in each. The marker in a caption is unique per owner, so a body that came from the
// wrong pod (or the wrong item) is visible rather than inferred from a status code.
const TASK = 'a'.repeat(32);
const OTHER_TASK = 'b'.repeat(32);
const ITEM = 'c'.repeat(32);
const OTHER_ITEM = 'd'.repeat(32);
const LOST_ITEM = 'e'.repeat(32);

const preview = text => ({ caption: text, frames: [{ label: 'One', blocks: [{ kind: 'text', text }] }] });

// A pod: it holds one owner's one pair, records every request it is given, and answers exactly what the caller below says a
// pod would answer - the ids and the owner are checked against what this pod really holds, exactly as the ledger's own join
// does, so a relay that resolved an owner's ids against the wrong agent would be refused here rather than served.
function pod({ owner, taskId, itemId, caption, broken = false, asset, endless }) {
  const seen = [];
  // What an endless body actually delivered, so a test can show the relay stopped reading instead of waiting it out.
  const streamed = { chunks: 0, bytes: 0, closed: false };
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    const send = (payload, code = 200) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    seen.push({ method: req.method, path, owner: req.headers['x-manolo-owner'], authorization: req.headers.authorization });
    // One picture of the item, answered as the pod's own route does: bytes with the type it read from them. A `broken` asset
    // answers whatever a hostile or buggy pod might - a document, a tiny header claiming a huge picture, or too many bytes -
    // so the relay's own validation is what is under test.
    const picture = /^\/v1\/tasks\/([0-9a-f]{32})\/inbox\/([0-9a-f]{32})\/preview\/([0-9a-f]{32})$/.exec(path);
    if (picture) {
      if (req.method !== 'GET') return send({ error: 'method_not_allowed' }, 405);
      if (!asset || req.headers['x-manolo-owner'] !== owner) return send({ error: 'not_found' }, 404);
      if (picture[1] !== taskId || picture[2] !== itemId || picture[3] !== asset.id) return send({ error: 'not_found' }, 404);
      // A body with no length and no end: if the relay buffered before capping, this would never answer.
      if (endless) {
        res.writeHead(200, { 'content-type': asset.type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        const chunk = Buffer.alloc(endless.chunk, 7);
        let live = true;
        res.on('close', () => { live = false; streamed.closed = true; });
        const pump = () => {
          if (!live || streamed.bytes >= endless.cap) return;
          try { res.write(chunk); } catch { live = false; return; }
          streamed.chunks += 1;
          streamed.bytes += chunk.length;
          setTimeout(pump, 2).unref();
        };
        pump();
        return undefined;
      }
      res.writeHead(200, {
        'content-type': asset.type, 'content-length': asset.bytes.length, 'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      return res.end(asset.bytes);
    }
    const read = /^\/v1\/tasks\/([0-9a-f]{32})\/inbox\/([0-9a-f]{32})\/preview$/.exec(path);
    if (!read) return send({ error: 'not_found' }, 404);
    if (req.method !== 'GET') return send({ error: 'method_not_allowed' }, 405);
    // The owner assertion this pod sees is the relay's, and it has to be the owner this pod serves.
    if (req.headers['x-manolo-owner'] !== owner) return send({ error: 'not_found' }, 404);
    // The pair has to be this pod's own pair: another Task's item, or this Task's id with another item's, is nothing.
    if (read[1] !== taskId || read[2] !== itemId) return send({ error: 'not_found' }, 404);
    // A pod that answers something the contract refuses, so the relay's own revalidation is exercised.
    if (broken) return send({ preview: { caption, frames: [{ blocks: [{ kind: 'html', text: '<b>x</b>' }] }] } });
    return send({ preview: preview(caption) });
  });
  // The relay probes a pod it has not spoken to (`/healthz`) before its first forward, so a read is what names a preview path.
  return { server, seen, streamed, reads: () => seen.filter(entry => entry.path.endsWith('/preview')), owner, caption };
}

async function startPod(t, options) {
  const fixture = pod(options);
  fixture.server.listen(0, '127.0.0.1');
  await once(fixture.server, 'listening');
  t.after(() => { fixture.server.closeAllConnections(); fixture.server.close(); });
  return { ...fixture, url: `http://127.0.0.1:${fixture.server.address().port}` };
}

async function startRelay(t, { primary, secondary, agents = ['primary', 'secondary'] }) {
  const dataDir = await mkdtemp(join(tmpdir(), 'manolo-preview-relay-'));
  const config = join(dataDir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: {
      primary: { url: primary.url, tokenEnv: 'PRIMARY_TOKEN' },
      secondary: { url: secondary.url, tokenEnv: 'SECONDARY_TOKEN' },
    },
    owners: {
      owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' },
      other: { agent: 'secondary', passwordEnv: 'OTHER_PASSWORD' },
    },
    routes: [], inbox: [],
  }));
  const child = spawn(process.execPath, [relayPath], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, ...RELAY_ENV, MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: dataDir,
      MANOLO_DEMO: '1', MANOLO_COOKIE_SECURE: '0', MANOLO_WORK_SESSION_AGENT: agents.join(','),
      PRIMARY_TOKEN, SECONDARY_TOKEN, OWNER_PASSWORD: PASSWORD, OTHER_PASSWORD, PORT: '0', MANOLO_INTERNAL_PORT: '0',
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
  for (let attempt = 0; attempt < 400; attempt++) {
    assert.equal(child.exitCode, null, logs);
    const port = /web listening on .*:(\d+)/.exec(logs)?.[1];
    if (port) return { base: `http://127.0.0.1:${port}`, logs: () => logs };
    await sleep(25);
  }
  assert.fail(`Relay did not listen: ${logs}`);
}

test('the preview route resolves the pair through the requesting owner’s agent and forwards every mismatch as 404', {
  timeout: 60_000,
}, async t => {
  const primary = await startPod(t, { owner: 'owner', taskId: TASK, itemId: ITEM, caption: 'PRIMARY-MARKER' });
  const secondary = await startPod(t, { owner: 'other', taskId: OTHER_TASK, itemId: OTHER_ITEM, caption: 'SECONDARY-MARKER' });
  const { base } = await startRelay(t, { primary, secondary });
  // `auth: null` is an anonymous request; an omitted key is the signed-in owner, so the default cannot swallow it.
  const read = (taskId, itemId, auth = OWNER, method = 'GET') => fetch(
    new URL(`/api/tasks/${taskId}/inbox/${itemId}/preview`, base),
    { method, headers: { ...(auth ?? {}) }, redirect: 'manual', signal: AbortSignal.timeout(10_000) },
  );

  // 1. The owner's own item: the payload comes from that owner's agent, asserted as that owner, for exactly that pair.
  const answer = await read(TASK, ITEM);
  assert.equal(answer.status, 200);
  assert.deepEqual(await answer.json(), { preview: normaliseInboxPreview(preview('PRIMARY-MARKER')) });
  assert.deepEqual(primary.reads().map(entry => [entry.method, entry.path, entry.owner]),
    [['GET', `/v1/tasks/${TASK}/inbox/${ITEM}/preview`, 'owner']]);
  assert.equal(primary.reads()[0].authorization, `Bearer ${PRIMARY_TOKEN}`, 'the request is authenticated as the owning agent');

  // 2. The same ids asked by the other owner are resolved by *that* owner's agent, which does not hold them: one 404, and the
  // owning agent is not asked at all. A second agent's pod answering the first owner's pair is exactly what must not happen.
  const crossOwner = await read(TASK, ITEM, OTHER);
  assert.equal(crossOwner.status, 404);
  assert.equal(primary.reads().length, 1, 'another owner’s read never reaches the agent that owns the first owner’s Task');
  assert.deepEqual(secondary.reads().map(entry => [entry.path, entry.owner]),
    [[`/v1/tasks/${TASK}/inbox/${ITEM}/preview`, 'other']], 'the other owner’s own agent was asked, with the other owner asserted');
  assert.equal(secondary.reads()[0].authorization, `Bearer ${SECONDARY_TOKEN}`);

  // 3. Two owners, two payloads: the other owner's own pair reads that owner's item from that owner's agent.
  const own = await read(OTHER_TASK, OTHER_ITEM, OTHER);
  assert.equal(own.status, 200);
  assert.deepEqual(await own.json(), { preview: normaliseInboxPreview(preview('SECONDARY-MARKER')) });
  assert.equal((await read(OTHER_TASK, OTHER_ITEM, OWNER)).status, 404,
    'the primary owner asking the other owner’s ids gets its own agent’s 404');

  // 4. Mismatched pairs: this Task with another item, another Task with this item, and an item that never existed are all the
  // same 404 the ledger gives for "not yours" and "not there".
  for (const [taskId, itemId] of [[TASK, OTHER_ITEM], [TASK, LOST_ITEM], [OTHER_TASK, ITEM]]) {
    const mismatch = await read(taskId, itemId);
    assert.equal(mismatch.status, 404, `${taskId}/${itemId} must not be readable`);
  }
  // 5. Only GET is the route: a preview is a read, and there is nothing to write here. A POST without the workspace's own
  // mutation header is refused before routing, and with it there is no route to reach - never a 200 and never a write.
  assert.equal((await read(TASK, ITEM, OWNER, 'POST')).status, 403);
  assert.equal((await fetch(new URL(`/api/tasks/${TASK}/inbox/${ITEM}/preview`, base), {
    method: 'POST', headers: { ...OWNER, 'x-manolo-request': '1' }, redirect: 'manual', signal: AbortSignal.timeout(10_000),
  })).status, 404);
  assert.equal((await read(TASK, ITEM, null, 'GET')).status, 401, 'the route is the owner’s, behind the workspace sign-in');
});

test('a pod answer the contract refuses never reaches the browser', { timeout: 60_000 }, async t => {
  const primary = await startPod(t, { owner: 'owner', taskId: TASK, itemId: ITEM, caption: 'PRIMARY-MARKER' });
  const broken = await startPod(t, { owner: 'other', taskId: OTHER_TASK, itemId: OTHER_ITEM, caption: 'BROKEN', broken: true });
  const { base } = await startRelay(t, { primary, secondary: broken });
  const answer = await fetch(new URL(`/api/tasks/${OTHER_TASK}/inbox/${OTHER_ITEM}/preview`, base), {
    headers: OTHER, redirect: 'manual', signal: AbortSignal.timeout(10_000),
  });
  // The pod's answer is not a preview this build would store, so the relay refuses it itself: the browser's parser is the
  // second check, never the first.
  assert.equal(answer.status, 503);
  assert.equal(broken.reads().length, 1);
});

test('an agent that does not host work sessions has no preview route at all', { timeout: 60_000 }, async t => {
  const primary = await startPod(t, { owner: 'owner', taskId: TASK, itemId: ITEM, caption: 'PRIMARY-MARKER' });
  const secondary = await startPod(t, { owner: 'other', taskId: OTHER_TASK, itemId: OTHER_ITEM, caption: 'SECONDARY-MARKER' });
  const { base } = await startRelay(t, { primary, secondary, agents: ['primary'] });
  assert.equal((await fetch(new URL(`/api/tasks/${OTHER_TASK}/inbox/${OTHER_ITEM}/preview`, base), {
    headers: OTHER, redirect: 'manual', signal: AbortSignal.timeout(10_000),
  })).status, 404, 'the other owner’s agent does not host work sessions, so the route does not exist for it');
  assert.equal(secondary.reads().length, 0, 'and its pod was never asked');
});

// The preview reference in a routine read is a version, a frame count and a title. Kept here so a change to the committed
// version constant is visible in the relay's expectations rather than only in a browser.
test('the relay draws only the preview version this build knows', async () => {
  assert.equal(PREVIEW_VERSION, 1);
});

// The picture of a preview: the same scoped read, over bytes instead of JSON. The relay does not take the pod's word for
// what those bytes are, so the test makes a pod answer a document, a header that claims a huge picture and a body over the
// cap, and checks that none of them reaches the browser.
test('the preview picture route serves validated raster bytes and refuses everything else', { timeout: 60_000 }, async t => {
  const ASSET = 'a1'.repeat(16);
  const bytes = pngBytes(4, 3, [9, 40, 90]);
  const primary = await startPod(t, { owner: 'owner', taskId: TASK, itemId: ITEM, caption: 'PRIMARY-MARKER', asset: { id: ASSET, type: 'image/png', bytes } });
  const secondary = await startPod(t, { owner: 'other', taskId: OTHER_TASK, itemId: OTHER_ITEM, caption: 'SECONDARY-MARKER' });
  const { base } = await startRelay(t, { primary, secondary });
  const read = (taskId, itemId, assetId, auth = OWNER) => fetch(
    new URL(`/api/tasks/${taskId}/inbox/${itemId}/preview/${assetId}`, base),
    { headers: { ...(auth ?? {}) }, redirect: 'manual', signal: AbortSignal.timeout(10_000) },
  );

  // 1. The owner's own picture: exactly the bytes the pod holds, with the type this build read from them, and nothing that
  //    lets a browser sniff, cache or share it.
  const answer = await read(TASK, ITEM, ASSET);
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get('content-type'), 'image/png');
  assert.equal(answer.headers.get('cache-control'), 'no-store');
  assert.equal(answer.headers.get('x-content-type-options'), 'nosniff');
  // The route's documented picture contract includes this header, and the pod sends it on its own answer: a preview picture
  // is a picture of the owner's own screen, so no other origin may embed it.
  assert.equal(answer.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.deepEqual(Buffer.from(await answer.arrayBuffer()), bytes);
  assert.deepEqual(primary.seen.filter(entry => entry.path.endsWith(ASSET)).map(entry => [entry.method, entry.path, entry.owner]),
    [['GET', `/v1/tasks/${TASK}/inbox/${ITEM}/preview/${ASSET}`, 'owner']]);

  // 2. Every mismatch is one 404: another owner, another Task, another item, another asset id, and an id that is not an id.
  assert.equal((await read(TASK, ITEM, ASSET, OTHER)).status, 404, 'another owner’s read reaches its own agent, which holds nothing');
  assert.equal((await read(OTHER_TASK, ITEM, ASSET)).status, 404);
  assert.equal((await read(TASK, OTHER_ITEM, ASSET)).status, 404);
  assert.equal((await read(TASK, ITEM, 'b2'.repeat(16))).status, 404);
  assert.equal((await read(TASK, ITEM, '../../etc/passwd')).status, 404);
  assert.equal((await read(TASK, ITEM, ASSET, null)).status, 401, 'the route is behind the workspace sign-in');
});

test('a pod that answers something other than a bounded raster is a 503, never bytes the browser draws', { timeout: 60_000 }, async t => {
  const ASSET = 'c3'.repeat(16);
  const cases = [
    ['an SVG document', { type: 'image/svg+xml', bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>') }],
    ['a PNG that claims a huge picture', { type: 'image/png', bytes: (() => {
      const wide = Buffer.from(pngBytes(1, 1)); wide.writeUInt32BE(30000, 16); wide.writeUInt32BE(30000, 20); return wide;
    })() }],
    ['a body over the byte cap', { type: 'image/png', bytes: Buffer.concat([pngBytes(2, 2), Buffer.alloc(MAX_PREVIEW_ASSET_BYTES)]) }],
    ['a JPEG header with no readable frame', { type: 'image/jpeg', bytes: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) }],
  ];
  for (const [label, asset] of cases) {
    const primary = await startPod(t, { owner: 'owner', taskId: TASK, itemId: ITEM, caption: 'PRIMARY-MARKER', asset: { id: ASSET, ...asset } });
    const secondary = await startPod(t, { owner: 'other', taskId: OTHER_TASK, itemId: OTHER_ITEM, caption: 'SECONDARY-MARKER' });
    const { base } = await startRelay(t, { primary, secondary });
    const answer = await fetch(new URL(`/api/tasks/${TASK}/inbox/${ITEM}/preview/${ASSET}`, base), {
      headers: OWNER, redirect: 'manual', signal: AbortSignal.timeout(10_000),
    });
    assert.equal(answer.status, 503, label);
    assert.equal(primary.seen.some(entry => entry.path.endsWith(ASSET)), true, `${label}: the pod was asked`);
    // The refusal is the relay's own JSON error, never the pod's bytes with an image type.
    assert.match(answer.headers.get('content-type') ?? '', /application\/json/, `${label}: the answer is not an image`);
    const body = Buffer.from(await answer.arrayBuffer());
    assert.equal(body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), false,
      `${label}: no picture bytes reach the browser`);
  }
});

// The cap has to be enforced *while* the body is read, not after it: a pod (or a network between the relay and a pod) that
// answers a picture and then keeps writing must be cut off at the limit. The pod here announces no length and never ends
// its body, so a relay that buffered first (`arrayBuffer`, then a length check) would hang until its own timeout and hold
// the whole stream in memory meanwhile. What the test measures is that the relay refuses at the cap and closes the stream.
test('a picture body that never ends is cut off at the cap instead of being buffered', { timeout: 60_000 }, async t => {
  const ASSET = 'e4'.repeat(16);
  // 64 KiB a chunk every 2 ms: about 32 MiB/s, far more than the 512 KiB cap allows to pass.
  const endless = { chunk: 64 * 1024, cap: 16 * 1024 * 1024 };
  const primary = await startPod(t, {
    owner: 'owner', taskId: TASK, itemId: ITEM, caption: 'PRIMARY-MARKER',
    asset: { id: ASSET, type: 'image/png', bytes: pngBytes(4, 3) }, endless,
  });
  const secondary = await startPod(t, { owner: 'other', taskId: OTHER_TASK, itemId: OTHER_ITEM, caption: 'SECONDARY-MARKER' });
  const { base } = await startRelay(t, { primary, secondary });
  const started = Date.now();
  const answer = await fetch(new URL(`/api/tasks/${TASK}/inbox/${ITEM}/preview/${ASSET}`, base), {
    headers: OWNER, redirect: 'manual', signal: AbortSignal.timeout(10_000),
  });
  const elapsed = Date.now() - started;
  assert.equal(answer.status, 503);
  assert.match(answer.headers.get('content-type') ?? '', /application\/json/, 'the refusal is the relay’s own answer');
  assert.equal(primary.seen.some(entry => entry.path.endsWith(ASSET)), true, 'the pod was asked');
  // The stream was torn down rather than drained: the pod stopped being able to write, and the relay answered meanwhile.
  for (let attempt = 0; attempt < 200 && !primary.streamed.closed; attempt++) await sleep(10);
  assert.equal(primary.streamed.closed, true, 'the relay cancelled the upstream body');
  assert.ok(primary.streamed.bytes < endless.cap, `the relay stopped reading after ${primary.streamed.bytes} bytes`);
  assert.ok(elapsed < 8000, `the refusal did not wait for the body (${elapsed} ms)`);
});
