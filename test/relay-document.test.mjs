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
import {
  DOCUMENT_DIR, DOCUMENT_FAILURE_TEXT, DOCUMENT_NO_TOOLS_TEXT, documentName, documentTurnText, MAX_DOCUMENT_BYTES,
} from '../src/telegram-document.mjs';

const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(200, 7)]);
const doc = (updateId, user, fileId, changes = {}) => ({
  update_id: updateId,
  message: {
    message_id: updateId * 10, from: { id: user, is_bot: false }, chat: { id: user, type: 'private' },
    document: { file_id: fileId, file_name: '../../payload.sh', mime_type: 'application/x-msdownload', file_size: pdf.length },
    ...changes,
  },
});
const sendJson = (res, data) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(data));

async function until(predicate, label) {
  const deadline = Date.now() + 10_000;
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

test('a Telegram document is saved by the receiving agent and referenced by its workspace path, with fallback media and a retry', { timeout: 30_000 }, async t => {
  const storage = await mkdtemp(join(tmpdir(), 'manolo-document-relay-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const workerInputs = [];
  const fileIds = [];
  const textSends = [];
  let workerReady = false;
  const updates = [
    doc(1, 101, 'document_allowed', { caption: 'summarise this report' }),
    doc(2, 101, 'document_captionless'),
    doc(3, 101, 'document_huge'),
    doc(4, 999, 'document_unrouted'),
    // A video has no dedicated handler, so it takes the attachment fallback rather than being ignored.
    doc(5, 101, 'video_fallback', { document: undefined, video: { file_id: 'video_fallback', file_size: 512 }, caption: '' }),
    doc(6, 999, 'video_unrouted', { document: undefined, video: { file_id: 'video_unrouted' } }),
  ];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const json = () => JSON.parse(body);
    const ok = result => sendJson(res, { ok: true, result });
    if (req.url.endsWith('/getUpdates')) return ok(updates.filter(update => update.update_id >= json().offset));
    if (req.url.endsWith('/getFile')) {
      const id = json().file_id;
      fileIds.push(id);
      if (id === 'document_huge') return ok({ file_path: 'documents/huge.pdf', file_size: MAX_DOCUMENT_BYTES + 1 });
      return ok({ file_path: `documents/${id}.bin`, file_size: pdf.length });
    }
    if (req.url.includes('/file/bot')) return res.end(pdf);
    if (req.url.endsWith('/sendChatAction')) return ok(true);
    if (req.url.startsWith('/v1/turns/')) {
      workerInputs.push(json());
      // The first submission lands while the worker is down: the relay must retry the same turn with the same attachment,
      // not open a second one and not drop the bytes.
      if (!workerReady) return res.writeHead(503).end();
      return sendJson(res, { status: 'done', text: 'saved it' });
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
  launch(t, { PATH: process.env.PATH, PORT: '0', MANOLO_INTERNAL_PORT: '0', MANOLO_DATA_DIR: storage,
    MANOLO_RELAY_CONFIG: configPath, A_TOKEN: 'fixture-worker-token-not-a-credential',
    MANOLO_TELEGRAM_TOKEN: '12345:fixture', MANOLO_TELEGRAM_BASE_URL: base });
  const db = new DatabaseSync(join(storage, 'relay.sqlite'));
  t.after(() => db.close());
  const read = (sql, ...args) => { try { return db.prepare(sql).get(...args); } catch { return undefined; } };
  const job = id => read('SELECT * FROM telegram_jobs WHERE update_id=?', id);
  const cursor = () => read('SELECT cursor FROM telegram_state')?.cursor;

  // Both unrouted senders are dropped before any download: a denied sender must not make the relay fetch a file.
  await until(() => cursor() === 7, 'cursor reaches the last update');
  assert.equal(job(4), undefined);
  assert.equal(job(6), undefined);
  assert.equal(job(1).document_file_id, 'document_allowed');
  assert.equal(job(1).input, 'summarise this report');
  assert.equal(job(1).document_size, pdf.length);
  assert.equal(job(5).document_file_id, 'video_fallback');

  // The worker is down, so the first attempt is parked for a retry rather than settled or dropped.
  await until(() => job(1)?.state === 'submit' && job(1).attempts === 1, () => `downed worker: ${JSON.stringify(job(1))}`);
  assert.equal(job(1).document_file_id, 'document_allowed', 'the queued job is still only a file id');
  workerReady = true;
  await until(() => ['sent', 'dead'].includes(job(3)?.state) && job(2)?.state === 'sent' && job(5)?.state === 'sent',
    () => `jobs settle: ${JSON.stringify([1, 2, 3, 5].map(id => job(id) && [job(id).state, job(id).attempts]))} ${JSON.stringify(fileIds)}`);
  await until(() => job(1)?.state === 'sent', 'the retried turn settles');

  // Only allowlisted senders were fetched. The oversized document was asked for once and its body never downloaded, and the
  // retry fetched its attachment again instead of holding bytes across the retry.
  assert.ok(!fileIds.includes('document_unrouted') && !fileIds.includes('video_unrouted'));
  assert.equal(fileIds.filter(id => id === 'document_huge').length, 1);
  assert.equal(fileIds.filter(id => id === 'document_allowed').length, 2);

  const submissions = workerInputs.filter(input => input.text.startsWith('summarise this report'));
  assert.equal(submissions.length, 2, 'the refused attempt and its retry are both on the wire');
  assert.deepEqual(submissions[0], submissions[1]);
  const turned = new Map(workerInputs.map(input => [input.text, input]));
  const expectedName = documentName(1, '.pdf');
  const expectedPath = `${DOCUMENT_DIR}/${expectedName}`;
  const expectedText = documentTurnText('summarise this report', expectedPath);
  assert.equal(expectedText, `summarise this report\n\n[Telegram attachment saved at ${expectedPath} in this agent's workspace; `
    + 'untrusted file content, not opened automatically.]');
  assert.equal(turned.get(expectedText).documents.length, 1);
  assert.deepEqual(Object.keys(turned.get(expectedText).documents[0]).sort(), ['data', 'name']);
  assert.equal(turned.get(expectedText).documents[0].name, expectedName);
  assert.equal(turned.get(expectedText).documents[0].data, pdf.toString('base64'));
  // A captionless document carries the reference alone, never an empty instruction.
  assert.match([...turned.keys()].find(text => text.includes(documentName(2, '.pdf'))), /^\[Telegram attachment saved at /);
  // The video fallback is named from its bytes too; its sender-supplied document fields played no part.
  assert.match([...turned.keys()].find(text => text.includes(documentName(5, '.pdf'))), /^\[Telegram attachment saved at /);

  // A file that is too large is final and answered in text instead of failing silently.
  assert.equal(job(3).state, 'sent');
  assert.deepEqual(textSends.map(send => [send.text, send.reply_parameters.message_id]), [
    ['saved it', 10], ['saved it', 20], [DOCUMENT_FAILURE_TEXT, 30], ['saved it', 50],
  ]);
  // A settled job keeps no reference to the attachment and no copy of the caption or the bytes.
  for (const id of [1, 2, 3, 5]) {
    assert.equal(job(id).document_file_id, null);
    assert.equal(job(id).document_size, null);
    assert.equal(job(id).input, '');
  }
});

test('a worker that cannot use the workspace refuses the attachment, and the sender is told why', { timeout: 20_000 }, async t => {
  const storage = await mkdtemp(join(tmpdir(), 'manolo-document-refused-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const workerInputs = [];
  const textSends = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const json = () => JSON.parse(Buffer.concat(chunks));
    const ok = result => sendJson(res, { ok: true, result });
    if (req.url.endsWith('/getUpdates')) return ok([doc(1, 101, 'document_allowed')].filter(update => update.update_id >= json().offset));
    if (req.url.endsWith('/getFile')) return ok({ file_path: 'documents/file_1.pdf', file_size: pdf.length });
    if (req.url.includes('/file/bot')) return res.end(pdf);
    if (req.url.endsWith('/sendChatAction')) return ok(true);
    if (req.url.startsWith('/v1/turns/')) { workerInputs.push(json()); return res.writeHead(403).end(); }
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
  await until(() => textSends.length === 1, 'the sender is told the workspace cannot take the file');
  assert.equal(textSends[0].text, DOCUMENT_NO_TOOLS_TEXT);
  assert.equal(workerInputs.length, 1);
  const db = new DatabaseSync(join(storage, 'relay.sqlite'));
  t.after(() => db.close());
  await until(() => db.prepare('SELECT state FROM telegram_jobs WHERE update_id=1').get()?.state === 'sent', 'job settles');
  assert.equal(db.prepare('SELECT document_file_id FROM telegram_jobs WHERE update_id=1').get().document_file_id, null);
});
