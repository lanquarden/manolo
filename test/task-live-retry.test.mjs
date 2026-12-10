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
import { foldActivity } from '../web/features/activity/model.ts';
import { parseTaskDetail } from '../web/features/tasks/model.ts';

// A Task that is waiting on a provider retry, read the way the workspace reads it: through this checkout's relay, then
// through the Task detail's own parser, then through the one shared fold both surfaces render.
//
// This is a route test rather than a parser test on purpose. The retry crossed two doors - `relayTaskDetail` narrows the live
// projection to the fields the Task surface may show, and `parseTaskLive` builds the object the page holds - and either one
// alone dropping `retry` leaves the line saying "Running" while the provider is backing off. #84's symptom was exactly that:
// a first generation that is rate-limited before it streams anything showed as a plain Running Task. Asserting the parser
// alone would have passed with the relay still stripping the field, so this asserts the word the owner sees.
//
// The pod is synthetic: one HTTP fixture answers the worker route the relay forwards to, and nothing here reaches a provider.

const relayPath = fileURLToPath(new URL('../src/relay.mjs', import.meta.url));
const PASSWORD = 'p'.repeat(32);
const PRIMARY_TOKEN = 't'.repeat(32);
const authorization = `Basic ${Buffer.from(`owner:${PASSWORD}`).toString('base64')}`;
const TASK_ID = 'a'.repeat(32);
// The provider's own sentence, which is what the line shows next to the attempt number.
const RETRY = 'Rate limited by the provider (429); retrying in 4s.';

// One synthetic worker. It answers the Task detail route with a live projection that carries only a retry: the first
// generation of a Task was refused before any tool ran and before any text streamed. It records the query the relay asked
// with, so the test can see the read was the running-Task read and not the settled one.
function fixture() {
  const seen = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    seen.push({ path: url.pathname, query: url.search, owner: req.headers['x-manolo-owner'] });
    const payload = url.pathname === `/v1/tasks/${TASK_ID}`
      ? {
          task: { id: TASK_ID, title: 'Summarise the build notes', status: 'running', scheduled: false,
            createdAt: '2026-01-01T08:00:00.000Z' },
          transcript: [],
          // The pod projects its retry decision as an object; the relay sends the sentence across. Both shapes are the
          // relay's own input, so the fixture uses the object one, which is what a worker in this repository emits.
          live: { retry: { error: RETRY, attempt: 0 }, turns: 0, attempt: 0 },
        }
      : undefined;
    res.writeHead(payload ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload ?? { error: 'not_found' }));
  });
  return { server, seen };
}

async function startRelay(t, workerUrl) {
  const dataDir = await mkdtemp(join(tmpdir(), 'manolo-task-live-retry-'));
  const config = join(dataDir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: { primary: { url: workerUrl, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } },
    routes: [], inbox: [],
  }));
  const child = spawn(process.execPath, [relayPath], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, ...RELAY_ENV, MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: dataDir,
      MANOLO_DEMO: '1', MANOLO_COOKIE_SECURE: '0', MANOLO_WORK_SESSION_AGENT: 'primary',
      PRIMARY_TOKEN, OWNER_PASSWORD: PASSWORD, PORT: '0', MANOLO_INTERNAL_PORT: '0',
    },
  });
  t.after(async () => {
    child.kill('SIGKILL');
    await once(child, 'close');
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  let logs = '';
  child.stdout.on('data', (chunk) => { logs += chunk; });
  child.stderr.on('data', (chunk) => { logs += chunk; });
  for (let attempt = 0; attempt < 400; attempt += 1) {
    assert.equal(child.exitCode, null, logs);
    const port = /web listening on .*:(\d+)/.exec(logs)?.[1];
    if (port) return { base: `http://127.0.0.1:${port}` };
    await sleep(25);
  }
  assert.fail(`Relay did not listen: ${logs}`);
}

test('a retrying Task reads Waiting on the Task detail, not Running', { timeout: 60_000 }, async (t) => {
  const pod = fixture();
  pod.server.listen(0, '127.0.0.1');
  await once(pod.server, 'listening');
  t.after(() => { pod.server.closeAllConnections(); pod.server.close(); });
  const { base } = await startRelay(t, `http://127.0.0.1:${pod.server.address().port}`);

  // The read the Task detail makes while the Task is running.
  const answer = await fetch(new URL(`/api/tasks/${TASK_ID}?live=1`, base), {
    headers: { authorization }, signal: AbortSignal.timeout(10_000),
  });
  assert.equal(answer.status, 200);
  const payload = await answer.json();
  const reads = pod.seen.filter(({ path }) => path === `/v1/tasks/${TASK_ID}`);
  assert.deepEqual(reads.map(({ path, query }) => [path, query]), [[`/v1/tasks/${TASK_ID}`, '?live=1']],
    'the relay did not make the running-Task read the surface makes');
  // The relay's side of the door: a retry-only live crosses instead of being narrowed away.
  assert.equal(payload.live?.retry, RETRY, 'the relay dropped a retry-only live projection');
  assert.equal(payload.live?.attempt, 0);

  // The page's side: the same two steps the Task detail takes - parse the projection, fold it for the line.
  const { task } = parseTaskDetail(payload);
  assert.equal(task.live?.retry, RETRY, "the Task detail's parser dropped the retry");
  const activity = foldActivity({
    status: 'pending',
    activity: 'running',
    ...(task.live !== undefined && { live: task.live }),
  });
  assert.equal(activity.label, 'Waiting', `a retrying Task read as ${activity.label}`);
  assert.equal(activity.tone, 'waiting');
  assert.equal(activity.summary, `Retrying · attempt 1 · ${RETRY}`);
});
