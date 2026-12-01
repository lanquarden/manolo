import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { RELAY_ENV } from '../fixtures/admission.mjs';
import { MAX_IMAGE_BYTES, NO_CAPTION, sniffImage } from '../src/telegram-image.mjs';

const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(96, 5)]);
const photo = (updateId, user, fileId, changes = {}) => ({
  update_id: updateId,
  message: {
    message_id: updateId * 10, from: { id: user, is_bot: false }, chat: { id: user, type: 'private' },
    photo: [{ file_id: `${fileId}_small`, file_unique_id: `a${updateId}`, width: 90, height: 90, file_size: 900 },
      { file_id: fileId, file_unique_id: `b${updateId}`, width: 1280, height: 720, file_size: jpeg.length }],
    ...changes,
  },
});
const sendJson = (res, data) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data));

async function until(predicate, label) {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(30);
  }
  assert.fail(`Timed out: ${typeof label === 'function' ? label() : label}`);
}

function launch(t, env, role = 'relay') {
  const admission = role === 'relay' ? RELAY_ENV : {};
  const child = spawn(process.execPath, [`src/${role}.mjs`], { cwd: new URL('../', import.meta.url), env: { ...admission, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const exit = once(child, 'exit');
  const close = async () => { child.kill('SIGKILL'); await exit; };
  t.after(close);
  return { close, get output() { return output; }, assertRunning() { assert.equal(child.exitCode, null, output); } };
}

test('a Telegram photo is submitted as a prompt image, survives a transient worker outage, and never outlives its job', { timeout: 25_000 }, async t => {
  const storage = await mkdtemp(join(tmpdir(), 'manolo-image-relay-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const workerInputs = [];
  const fileIds = [];
  const textSends = [];
  let workerReady = false;
  const updates = [
    photo(1, 101, 'allowed_file', { caption: 'what is in this picture?' }),
    photo(2, 101, 'captionless_file'),
    photo(3, 101, 'unreadable_file'),
    photo(4, 999, 'unrouted_file'),
  ];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const json = () => JSON.parse(body);
    const ok = result => sendJson(res, { ok: true, result });
    if (req.url.endsWith('/getUpdates')) return ok(updates.filter(update => update.update_id >= json().offset));
    if (req.url.endsWith('/getFile')) {
      fileIds.push(json().file_id);
      return ok({ file_path: `photos/${json().file_id}.jpg`, file_size: jpeg.length });
    }
    if (req.url.includes('/file/bot')) {
      return res.end(req.url.includes('unreadable_file') ? Buffer.from('not a picture at all') : jpeg);
    }
    if (req.url.endsWith('/sendChatAction')) return ok(true);
    if (req.url.startsWith('/v1/turns/')) {
      workerInputs.push(json());
      // The first submission lands while the worker is down: the relay must retry the same turn, not drop it and not open a
      // second one, and the retry must carry the same picture.
      if (!workerReady) return res.writeHead(503).end();
      return sendJson(res, { status: 'done', text: 'seen it' });
    }
    if (req.url.endsWith('/sendMessage')) { textSends.push(json()); return ok({}); }
    return res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const configPath = join(storage, 'config.json');
  await writeFile(configPath, JSON.stringify({
    agents: { a: { url: base, tokenEnv: 'A_TOKEN' } }, owners: {},
    routes: [{ transport: 'telegram', userId: '101', chatId: '101', agent: 'a' }], inbox: [],
  }));
  const env = { PATH: process.env.PATH, PORT: '0', MANOLO_INTERNAL_PORT: '0', MANOLO_DATA_DIR: storage,
    MANOLO_RELAY_CONFIG: configPath, A_TOKEN: 'fixture-worker-token-not-a-credential',
    MANOLO_TELEGRAM_TOKEN: '12345:fixture', MANOLO_TELEGRAM_BASE_URL: base };
  const relay = launch(t, env);
  const db = new DatabaseSync(join(storage, 'relay.sqlite'));
  t.after(() => db.close());
  // The relay creates its schema on open, so a read before the first poll is simply "not yet".
  const read = (sql, ...args) => { try { return db.prepare(sql).get(...args); } catch { return undefined; } };
  const job = id => read('SELECT * FROM telegram_jobs WHERE update_id=?', id);
  const cursor = () => read('SELECT cursor FROM telegram_state')?.cursor;

  // The unrouted picture is dropped before any download: an unknown sender must not make the relay fetch anything.
  await until(() => { relay.assertRunning(); return cursor() === 5; }, 'cursor reaches the last update');
  assert.equal(job(4), undefined);
  assert.equal(job(1).image_file_id, 'allowed_file');
  assert.equal(job(1).image_mime, 'image/jpeg');

  // The worker is still down, so the first attempt is refused and parked for a retry rather than settled or dropped.
  await until(() => { relay.assertRunning(); return job(1)?.state === 'submit' && job(1).attempts === 1; },
    () => `the first attempt meets a downed worker: ${JSON.stringify(job(1))} ${relay.output}`);
  assert.equal(job(1).image_file_id, 'allowed_file', 'the queued picture is still only a file id');
  workerReady = true;
  await until(() => { relay.assertRunning(); return workerInputs.length >= 3 &&
    ['sent', 'dead'].includes(job(3)?.state) && job(2)?.state === 'sent'; }, () => `worker admits the fetched images: ${relay.output} ${JSON.stringify(fileIds)} ${JSON.stringify(workerInputs.map(i => Object.keys(i)))} ${JSON.stringify([1,2,3].map(id => job(id) && [job(id).state, job(id).attempts, job(id).next_at]))}`);
  await until(() => job(1)?.state === 'sent', 'the retried turn settles');
  // Both rungs of every photo ladder were offered but only the largest was fetched, the unrouted one never at all, and the
  // turn that met a downed worker fetched its picture again rather than holding it across the retry.
  assert.deepEqual([...fileIds].sort(), ['allowed_file', 'allowed_file', 'captionless_file', 'unreadable_file']);

  // The caption is the turn's text; a picture sent without one names itself instead of arriving as an empty instruction.
  const turns = new Map(workerInputs.map(input => [input.text, input]));
  assert.deepEqual([...turns.keys()].sort(), [NO_CAPTION, 'what is in this picture?'].sort());
  const expected = jpeg.toString('base64');
  for (const text of ['what is in this picture?', NO_CAPTION]) {
    const input = turns.get(text);
    assert.equal(input.images.length, 1);
    assert.deepEqual(Object.keys(input.images[0]).sort(), ['data', 'mimeType']);
    assert.equal(input.images[0].mimeType, 'image/jpeg');
    assert.equal(input.images[0].data, expected);
    assert.equal(sniffImage(Buffer.from(input.images[0].data, 'base64')), 'image/jpeg');
    assert.equal(typeof input.sessionId, 'string');
  }
  // Every attempt of one turn carried the same body: the turn id is derived from the update, so a retry is the same turn
  // under the same scoped key with the same picture, which is what makes the worker's admission a replay and not a second
  // question.
  const attempts = workerInputs.filter(input => input.text === 'what is in this picture?');
  assert.equal(attempts.length, 2, 'the refused attempt and its retry are both on the wire');
  assert.deepEqual(attempts[0], attempts[1]);

  // The picture that is not a picture is final: the turn is answered in text instead of failing silently.
  assert.equal(job(3).state, 'sent');
  assert.equal(job(3).image_file_id, null);
  assert.deepEqual(textSends.map(send => [send.text, send.reply_parameters.message_id]), [
    ['seen it', 10], ['seen it', 20],
    ['I could not read that image. Please send it again, or describe it in text.', 30],
  ]);
  // A settled job keeps no reference to the picture and no copy of the prompt.
  for (const id of [1, 2, 3]) {
    assert.equal(job(id).image_file_id, null);
    assert.equal(job(id).image_mime, null);
    assert.equal(job(id).image_size, null);
    assert.equal(job(id).input, '');
  }
});

test('an image Telegram says is too large is refused before the download, and the sender is told', { timeout: 25_000 }, async t => {
  const storage = await mkdtemp(join(tmpdir(), 'manolo-image-large-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const fileIds = [];
  const textSends = [];
  const oversized = photo(1, 101, 'huge_file');
  oversized.message.photo[1].file_size = MAX_IMAGE_BYTES + 1;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const json = () => JSON.parse(Buffer.concat(chunks));
    const ok = result => sendJson(res, { ok: true, result });
    if (req.url.endsWith('/getUpdates')) return ok([oversized].filter(update => update.update_id >= json().offset));
    if (req.url.endsWith('/getFile')) {
      fileIds.push(json().file_id);
      return ok({ file_path: `photos/${json().file_id}.jpg`, file_size: MAX_IMAGE_BYTES + 1 });
    }
    if (req.url.includes('/file/bot')) return res.end(jpeg);
    if (req.url.endsWith('/sendChatAction')) return ok(true);
    if (req.url.startsWith('/v1/turns/')) return sendJson(res, { status: 'done', text: 'that should not be reached' });
    if (req.url.endsWith('/sendMessage')) { textSends.push(json()); return ok({}); }
    return res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const configPath = join(storage, 'config.json');
  await writeFile(configPath, JSON.stringify({
    agents: { a: { url: base, tokenEnv: 'A_TOKEN' } }, owners: {},
    routes: [{ transport: 'telegram', userId: '101', chatId: '101', agent: 'a' }], inbox: [],
  }));
  launch(t, { PATH: process.env.PATH, PORT: '0', MANOLO_INTERNAL_PORT: '0', MANOLO_DATA_DIR: storage,
    MANOLO_RELAY_CONFIG: configPath, A_TOKEN: 'fixture-worker-token-not-a-credential',
    MANOLO_TELEGRAM_TOKEN: '12345:fixture', MANOLO_TELEGRAM_BASE_URL: base });
  await until(() => textSends.length === 1, 'the sender is told the picture could not be read');
  // One getFile answers "how big is it" and no body is fetched: the bound is applied before the bytes, on both sides.
  assert.deepEqual(fileIds, ['huge_file']);
  assert.equal(textSends[0].text, 'I could not read that image. Please send it again, or describe it in text.');
  const db = new DatabaseSync(join(storage, 'relay.sqlite'));
  t.after(() => db.close());
  await until(() => db.prepare('SELECT state FROM telegram_jobs WHERE update_id=1').get()?.state === 'sent', 'job settles');
  assert.equal(db.prepare('SELECT image_file_id FROM telegram_jobs WHERE update_id=1').get().image_file_id, null);
});
