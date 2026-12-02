import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { ownerHeaders, turnHeaders, workerEnv } from '../fixtures/admission.mjs';
import {
  DOCUMENT_DIR, documentName, documentRelativePath, documentTurnText, MAX_DOCUMENT_BYTES,
} from '../src/telegram-document.mjs';

const workerPath = new URL('../src/worker.mjs', import.meta.url).pathname;
const token = 'fixture-private-bearer-long-enough';
const agentId = 'attach-test';
const owner = 'telegram:101';
const auth = { authorization: `Bearer ${token}` };

async function until(check, label) {
  const deadline = Date.now() + 8_000;
  do {
    const result = await check();
    if (result) return result;
    await sleep(20);
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${label}`);
}

async function request(url, path, options) {
  const response = await fetch(url + path, { signal: AbortSignal.timeout(5000), ...options });
  assert.match(response.headers.get('content-type'), /^application\/json/);
  return { code: response.status, body: await response.json() };
}

const stops = new Map();

function launch(t, dir, options = {}) {
  const child = spawn(process.execPath, [workerPath], {
    env: {
      MANOLO_DATA_DIR: dir, MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: agentId, MANOLO_AGENT_TOKEN: token,
      PORT: '0', MANOLO_RELAY_URL: 'http://127.0.0.1:1', MANOLO_FIXTURE_TOOLS: '1', HOME: dir,
      ...workerEnv(), ...options,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', data => { output += data; });
  child.stderr.setEncoding('utf8').on('data', data => { output += data; });
  const exit = once(child, 'exit');
  const stop = async () => { child.kill('SIGKILL'); await exit; };
  stops.get(dir)?.push(stop);
  t.after(stop);
  return {
    logs: () => output,
    async start() {
      const port = await until(() => {
        assert.equal(child.exitCode, null, output);
        return /Manolo worker listening on (\d+)/.exec(output)?.[1];
      }, 'worker listener');
      return `http://127.0.0.1:${port}`;
    },
  };
}

async function dataDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-attachment-'));
  stops.set(dir, []);
  t.after(async () => {
    await Promise.all(stops.get(dir).map(stop => stop()));
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return dir;
}

const admission = (id, text) => turnHeaders({ turn: id, owner, agent: agentId, input: text });

function put(url, id, sessionId, text, fields = {}) {
  return request(url, `/v1/turns/${id}`, {
    method: 'PUT', headers: { ...auth, ...admission(id, text), 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, text, ...fields }),
  });
}

function get(url, id) {
  return request(url, `/v1/turns/${id}`, { headers: { ...auth, ...ownerHeaders(owner) } });
}

async function settled(url, id) {
  return until(async () => {
    const { code, body } = await get(url, id);
    assert.equal(code, 200, JSON.stringify(body));
    if (body.status !== 'pending') return body;
  }, `terminal turn ${id}`);
}

const attachment = { name: documentName(11, '.bin'), bytes: Buffer.from('attachment bytes, readable\n') };
const attachmentPath = documentRelativePath(attachment.name);
const attachmentText = documentTurnText('please keep this', attachmentPath);

test('an admitted document lands in the agent workspace, is read by the read tool, and leaves no bytes in history', { timeout: 30_000 }, async t => {
  const dir = await dataDir(t);
  const worker = launch(t, dir, { MANOLO_CODING_TOOLS: '1' });
  const url = await worker.start();

  const accepted = await put(url, 'with-document', 'documents', attachmentText, {
    documents: [{ name: attachment.name, data: attachment.bytes.toString('base64') }],
  });
  assert.equal(accepted.code, 202, JSON.stringify(accepted.body));
  const turn = await settled(url, 'with-document');
  assert.equal(turn.status, 'done', JSON.stringify(turn));
  assert.equal(turn.text, `Fixture: ${attachmentText}`);

  // The bytes are exactly what the relay sent, under the app-owned scratch directory in the agent's own workspace.
  const target = join(dir, 'workspace', ...attachmentPath.split('/'));
  assert.deepEqual(await readFile(target), attachment.bytes);
  assert.deepEqual(await readdir(join(dir, 'workspace', ...DOCUMENT_DIR.split('/'))), [attachment.name],
    'no temporary or stale file is left behind');

  // The default agent tool workspace reads those bytes by the exact path the turn named. The fixture tool is the worker's
  // own coding-tools registry, so this is the same `read` an ordinary conversation gets.
  const readBack = await put(url, 'read-back', 'documents',
    `fixture-tool:${JSON.stringify({ name: 'read', args: { path: attachmentPath } })}`);
  assert.equal(readBack.code, 202, JSON.stringify(readBack.body));
  const readTurn = await settled(url, 'read-back');
  assert.equal(readTurn.status, 'done', JSON.stringify(readTurn));
  assert.equal(readTurn.text, 'Fixture tool succeeded');
  const tool = readTurn.tools.find(entry => entry.name === 'read');
  assert.equal(tool?.status, 'ok', JSON.stringify(readTurn));
  assert.match(tool.output ?? '', /attachment bytes, readable/);

  // The stored history keeps the caption and the path, never the attachment bytes.
  const body = JSON.stringify(turn);
  assert.match(body, /please keep this/);
  assert.ok(body.includes(attachmentPath));
  assert.ok(!body.includes(attachment.bytes.toString('base64')));

  // A replay under the same turn id is the same turn, not a second one, and the file is unchanged.
  const replay = await put(url, 'with-document', 'documents', attachmentText, {
    documents: [{ name: attachment.name, data: attachment.bytes.toString('base64') }],
  });
  assert.equal(replay.code, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.status, 'done');
  assert.deepEqual(await readFile(target), attachment.bytes);
});

test('a document is refused when its name, bytes or workspace cannot safely hold it', { timeout: 30_000 }, async t => {
  const dir = await dataDir(t);
  const worker = launch(t, dir, { MANOLO_CODING_TOOLS: '1' });
  const url = await worker.start();
  const workspace = join(dir, 'workspace');

  // A name that is not the generated one, or whose extension disagrees with its bytes, is refused before anything is written.
  for (const [id, name, bytes] of [
    ['traversal', '../escape.bin', attachment.bytes],
    ['absolute', '/tmp/escape.bin', attachment.bytes],
    ['wrong-extension', documentName(12, '.jpg'), attachment.bytes],
    ['not-generated', 'report.bin', attachment.bytes],
  ]) {
    const result = await put(url, id, 'refusals', documentTurnText('', documentRelativePath(documentName(12, '.bin'))),
      { documents: [{ name, data: bytes.toString('base64') }] });
    assert.equal(result.code, 400, `${id}: ${JSON.stringify(result.body)}`);
  }
  assert.deepEqual(await readdir(workspace).catch(() => []), [], 'nothing was written outside the scratch directory');

  // A body over the byte bound is 413, and a turn may not carry a pasted image and a document at once.
  const oversized = Buffer.alloc(MAX_DOCUMENT_BYTES + 1, 1);
  const tooLarge = await put(url, 'oversize', 'refusals', documentTurnText('', documentRelativePath(documentName(13, '.bin'))),
    { documents: [{ name: documentName(13, '.bin'), data: oversized.toString('base64') }] });
  assert.equal(tooLarge.code, 413, JSON.stringify(tooLarge.body));
  const mixed = await put(url, 'mixed', 'refusals', documentTurnText('', documentRelativePath(documentName(14, '.bin'))),
    { documents: [{ name: documentName(14, '.bin'), data: attachment.bytes.toString('base64') }],
      images: [{ mimeType: 'image/png', data: 'AAAA' }] });
  assert.equal(mixed.code, 400, JSON.stringify(mixed.body));
  // A shared room never carries an attachment.
  const room = await request(url, '/v1/turns/room-document', {
    method: 'PUT', headers: { ...auth, ...admission('room-document', documentTurnText('', documentRelativePath(documentName(15, '.bin')))),
      'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 'room', text: documentTurnText('', documentRelativePath(documentName(15, '.bin'))),
      room: { instructions: '' }, documents: [{ name: documentName(15, '.bin'), data: attachment.bytes.toString('base64') }] }),
  });
  assert.equal(room.code, 400, JSON.stringify(room.body));
  await assert.rejects(readFile(join(workspace, 'attachments', 'telegram', documentName(13, '.bin'))), { code: 'ENOENT' });
});

test('an agent without workspace tools refuses the attachment instead of naming a path it cannot read', { timeout: 20_000 }, async t => {
  const dir = await dataDir(t);
  const worker = launch(t, dir, { MANOLO_CODING_TOOLS: '0' });
  const url = await worker.start();
  const result = await put(url, 'no-tools', 'documents', attachmentText, {
    documents: [{ name: attachment.name, data: attachment.bytes.toString('base64') }],
  });
  assert.equal(result.code, 403, JSON.stringify(result.body));
  await assert.rejects(readFile(join(dir, 'workspace', ...attachmentPath.split('/'))), { code: 'ENOENT' });
  // The refusal is final: no turn row is left behind claiming an attachment the agent could not use.
  const turn = await get(url, 'no-tools');
  assert.equal(turn.code, 404);
});
