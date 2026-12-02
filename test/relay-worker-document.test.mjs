import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { ownerHeaders, RELAY_ENV, workerEnv } from '../fixtures/admission.mjs';
import { DOCUMENT_DIR, documentName, documentRelativePath, documentTurnText } from '../src/telegram-document.mjs';

const token = 'fixture-worker-token-not-a-credential';
const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(96, 5)]);
const pdf = Buffer.from('hello from a Telegram document\n');
const documentFile = documentName(1, '.bin');

async function until(predicate, label) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await sleep(30);
  }
  assert.fail(`Timed out: ${typeof label === 'function' ? label() : label}`);
}

function launch(t, role, env) {
  const child = spawn(process.execPath, [`src/${role}.mjs`], {
    cwd: new URL('../', import.meta.url), env: { ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', data => { output += data; });
  child.stderr.setEncoding('utf8').on('data', data => { output += data; });
  const exit = once(child, 'exit');
  t.after(async () => { child.kill('SIGKILL'); await exit; });
  return {
    logs: () => output,
    async port() {
      return until(() => {
        assert.equal(child.exitCode, null, output);
        return /Manolo worker listening on (\d+)/.exec(output)?.[1];
      }, 'worker listener');
    },
  };
}

test('a real relay and a real worker save the document, read it back through the agent tools, and keep the photo path', { timeout: 40_000 }, async t => {
  const storage = await mkdtemp(join(tmpdir(), 'manolo-document-e2e-'));
  t.after(() => rm(storage, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const workerData = join(storage, 'worker');
  const relayData = join(storage, 'relay');
  const sent = [];
  const updates = [
    {
      update_id: 1,
      message: {
        message_id: 10, from: { id: 101, is_bot: false }, chat: { id: 101, type: 'private' },
        document: { file_id: 'document_file', file_name: '../../payload.sh', mime_type: 'text/x-shellscript', file_size: pdf.length },
        caption: `fixture-tool:${JSON.stringify({ name: 'read', args: { path: documentRelativePath(documentFile) } })}`,
      },
    },
    {
      update_id: 2,
      message: {
        message_id: 20, from: { id: 101, is_bot: false }, chat: { id: 101, type: 'private' },
        photo: [{ file_id: 'photo_file', file_unique_id: 'u1', width: 1280, height: 720, file_size: jpeg.length }],
        caption: 'what is this?',
      },
    },
  ];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const json = () => JSON.parse(Buffer.concat(chunks));
    const ok = result => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, result }));
    if (req.url.endsWith('/getUpdates')) return ok(updates.filter(update => update.update_id >= json().offset));
    if (req.url.endsWith('/getFile')) {
      const id = json().file_id;
      return ok({ file_path: id === 'photo_file' ? 'photos/p.jpg' : 'documents/d.bin',
        file_size: id === 'photo_file' ? jpeg.length : pdf.length });
    }
    if (req.url.includes('/file/bot')) return res.end(req.url.includes('photos/') ? jpeg : pdf);
    if (req.url.endsWith('/sendChatAction')) return ok(true);
    if (req.url.endsWith('/sendMessage')) { sent.push(json()); return ok({}); }
    return res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const telegramBase = `http://127.0.0.1:${server.address().port}`;

  // The worker is a real process with the fixture model, its own SQLite volume and its coding tools enabled.
  const worker = launch(t, 'worker', {
    PATH: process.env.PATH, PORT: '0', MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: 'a', MANOLO_AGENT_TOKEN: token,
    MANOLO_DATA_DIR: workerData, MANOLO_CODING_TOOLS: '1',
    // A loopback relay URL is only what makes the fixture honour a `fixture-tool:` line; the read tool never calls it.
    MANOLO_RELAY_URL: 'http://127.0.0.1:1', MANOLO_FIXTURE_TOOLS: '1', ...workerEnv(),
  });
  const workerUrl = `http://127.0.0.1:${await worker.port()}`;
  const configPath = join(storage, 'config.json');
  await writeFile(configPath, JSON.stringify({
    agents: { a: { url: workerUrl, tokenEnv: 'A_TOKEN' } }, owners: {},
    routes: [{ transport: 'telegram', userId: '101', chatId: '101', agent: 'a' }], inbox: [],
  }));
  const relay = launch(t, 'relay', {
    ...RELAY_ENV, PATH: process.env.PATH, PORT: '0', MANOLO_INTERNAL_PORT: '0', MANOLO_DATA_DIR: relayData,
    MANOLO_RELAY_CONFIG: configPath, A_TOKEN: token,
    MANOLO_TELEGRAM_TOKEN: '12345:fixture', MANOLO_TELEGRAM_BASE_URL: telegramBase,
  });

  await until(() => sent.length === 2, () => `both replies: ${JSON.stringify(sent)} worker: ${worker.logs()} relay: ${relay.logs()} workerUrl: ${workerUrl}`);
  // The document arrived as a file the agent's own read tool could read, not as a claim in the prompt.
  assert.equal(sent[0].text, 'Fixture tool succeeded');
  assert.equal(sent[0].reply_parameters.message_id, 10);
  // The photo handler is untouched: it still reaches the turn as a prompt image and the caption is its text.
  assert.equal(sent[1].text, 'Fixture: what is this?');
  assert.equal(sent[1].reply_parameters.message_id, 20);

  const target = join(workerData, 'workspace', ...DOCUMENT_DIR.split('/'), documentFile);
  assert.deepEqual(await readFile(target), pdf);

  const db = new DatabaseSync(join(relayData, 'relay.sqlite'));
  t.after(() => db.close());
  await until(() => db.prepare('SELECT state FROM telegram_jobs WHERE update_id=1').get()?.state === 'sent'
    && db.prepare('SELECT state FROM telegram_jobs WHERE update_id=2').get()?.state === 'sent', 'both jobs settle');
  const job = db.prepare('SELECT * FROM telegram_jobs WHERE update_id=1').get();
  assert.equal(job.document_file_id, null);
  assert.equal(job.document_size, null);
  assert.equal(job.input, '');

  // The worker's own history keeps the caption, the reference and the read tool's result, never the file's base64.
  const history = await fetch(`${workerUrl}/v1/turns/${job.turn_id}`, {
    headers: { authorization: `Bearer ${token}`, ...ownerHeaders('telegram:101') },
  });
  assert.equal(history.status, 200);
  const turn = await history.json();
  const text = documentTurnText(updates[0].message.caption, documentRelativePath(documentFile));
  assert.equal(turn.text, `Fixture tool succeeded`);
  const readTool = turn.tools.find(entry => entry.name === 'read');
  assert.equal(readTool.status, 'ok', JSON.stringify(turn));
  assert.match(readTool.output, /hello from a Telegram document/);
  // The turn the worker admitted is the composed one; a read of the session's transcript carries it and the file path.
  const stored = JSON.stringify(turn);
  assert.ok(!stored.includes(pdf.toString('base64')));
  assert.ok(!stored.includes(token));
  assert.ok(text.includes(documentRelativePath(documentFile)));
});
