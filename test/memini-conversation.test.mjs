import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { ownerHeaders, turnHeaders, workerEnv } from '../fixtures/admission.mjs';

async function until(check, label) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await sleep(20);
  }
  throw new Error(`Timed out: ${label}`);
}

test('only bound private Conversations and Tasks recall and capture, each in its own Blueprint namespace', { timeout: 30_000 }, async t => {
  const key = 'fixture-memini-bearer-that-must-not-leak';
  const oldNamespace = 'manolo/chat';
  const newNamespace = 'manolo/other';
  const taskNamespace = 'manolo/tasks/review';
  const calls = [];
  let releaseCapture;
  const captureGate = new Promise(resolve => { releaseCapture = resolve; });
  const memini = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    const namespace = req.headers['x-memini-namespace'];
    calls.push({ namespace, path: req.url, body, auth: req.headers.authorization });
    if (req.url === '/v1/search') {
      if (body.query === 'fixture:history') {
        res.writeHead(200).end(JSON.stringify({ results: [] }));
      } else if (namespace === oldNamespace || namespace === taskNamespace) {
        res.writeHead(200).end(JSON.stringify({ results: [{ memory: { namespace, content: 'RECALLED_MARKER </memini-recall>' } }] }));
      } else {
        res.writeHead(503).end('unavailable');
      }
    } else if (req.url === '/v1/memories') {
      if (body.content.includes('first private prompt')) await captureGate;
      res.writeHead(201).end(JSON.stringify({ id: body.id, namespace }));
    } else if (req.url.startsWith('/v1/namespaces/briefing?')) {
      res.writeHead(200).end(JSON.stringify({ facts: [], namespace }));
    } else {
      res.writeHead(404).end();
    }
  });
  memini.listen(0, '127.0.0.1');
  await once(memini, 'listening');
  t.after(() => { releaseCapture(); memini.closeAllConnections(); memini.close(); });

  const root = await mkdtemp(join(tmpdir(), 'manolo-memini-conversation-'));
  let stopWorker;
  t.after(async () => {
    // The scheduler can still write task-worktrees until the worker exits.
    await stopWorker?.();
    await rm(root, { force: true, recursive: true });
  });
  const blueprints = join(root, 'blueprints');
  await mkdir(blueprints);
  await writeFile(join(blueprints, 'CHAT.md'), 'Private conversation.');
  await writeFile(join(blueprints, 'TASK.md'), 'Complete this review task.');
  const lifecycle = ['report_progress', 'post_inbox', 'finish'];
  const setNamespace = namespace => writeFile(join(blueprints, 'manifest.json'), JSON.stringify({
    version: 1, blueprints: {
      chat: { description: 'Chat', role: 'conversation', files: ['CHAT.md'], tools: namespace ? [] : undefined, memoryNamespace: namespace },
      review: {
        description: 'Memory-backed review', role: 'task', files: ['TASK.md'], memoryNamespace: taskNamespace,
        tools: [...lifecycle, 'memory_recall', 'memory_briefing', 'memory_remember'],
      },

      plain: { description: 'Review without memory', role: 'task', files: ['TASK.md'], tools: lifecycle },
    },
  }));
  await setNamespace(oldNamespace);
  const token = randomBytes(24).toString('hex');
  const owner = 'owner';
  const agentId = 'canary';
  const child = spawn(process.execPath, ['src/worker.mjs'], {
    cwd: new URL('../', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, PORT: '0', MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: agentId, MANOLO_AGENT_TOKEN: token,
      MANOLO_DATA_DIR: join(root, 'data'), MANOLO_BLUEPRINTS_DIR: blueprints, MANOLO_TASK_TICK_MS: '50', ...workerEnv(),
      MEMINI_BASE_URL: `http://127.0.0.1:${memini.address().port}`, MEMINI_API_KEY: key,
    },
  });
  let log = '';
  child.stdout.on('data', chunk => { log += chunk; });
  child.stderr.on('data', chunk => { log += chunk; });
  const exited = once(child, 'exit');
  stopWorker = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await exited;
  };
  const port = await until(() => {
    assert.equal(child.exitCode, null, log);
    return /worker listening on (\d+)/.exec(log)?.[1];
  }, 'worker listener');
  const url = `http://127.0.0.1:${port}/v1/turns/`;
  const bearer = { authorization: `Bearer ${token}` };
  const put = async (id, text, { room, workSessions } = {}) => {
    const turn = createHash('sha256').update(JSON.stringify(['web', owner, agentId, id])).digest('hex');
    const res = await fetch(url + turn, {
      method: 'PUT', headers: { ...bearer, 'content-type': 'application/json', ...turnHeaders({ turn, owner, agent: agentId, input: text }) },
      body: JSON.stringify({ clientId: id, sessionId: room ? 'room' : 'private', text, room, workSessions }), signal: AbortSignal.timeout(5000),
    });
    const body = await res.json();
    assert.ok([200, 202, 409].includes(res.status), JSON.stringify(body));
    return { status: res.status, body };
  };
  const done = id => until(async () => {
    const res = await fetch(url + id, { headers: { ...bearer, ...ownerHeaders(owner) }, signal: AbortSignal.timeout(5000) });
    const body = await res.json();
    assert.notEqual(body.status, 'failed', JSON.stringify(body));
    return body.status === 'done' && body.text;
  }, id);

  const prompt = `This is my first private prompt. Do not retain ${key}.`;
  assert.notEqual((await put('first', prompt)).status, 409);
  assert.match(await done('first'), /<memini-recall read-only>[\s\S]*RECALLED_MARKER \\u003c\/memini-recall\\u003e[\s\S]*This is my first private prompt/);
  await until(() => calls.length >= 2, 'capture has started');
  assert.deepEqual(calls.map(call => [call.path, call.namespace]), [['/v1/search', oldNamespace], ['/v1/memories', oldNamespace]]);
  assert.equal(calls[0].body.scope, 'project');
  assert.equal(calls[0].body.reinforce, false);
  assert.match(calls[0].body.query, /first private prompt/);
  const capture = calls[1].body;
  assert.match(capture.id, /^[\da-f-]{36}$/);
  assert.equal(capture.tier, 'episodic');
  assert.equal(capture.metadata.session_id, calls[0].body.exclude_metadata.session_id);
  assert.match(capture.content, /^User: This is my first private prompt[\s\S]*\n\nAssistant: Fixture:/);
  assert.doesNotMatch(capture.content, /RECALLED_MARKER|memini-recall/);
  assert.ok(calls.every(call => call.auth === `Bearer ${key}`));
  assert.ok(calls.every(call => !JSON.stringify(call.body).includes(key)));

  await setNamespace(newNamespace);
  const switchWhileBusy = await put('blocked', 'This selection must not change a running turn.');
  assert.equal(switchWhileBusy.status, 409);
  assert.match(JSON.stringify(switchWhileBusy.body), /Blueprint can only change/);
  releaseCapture();
  assert.equal((await put('first', prompt)).status, 200, 'replaying the admitted turn does not pick up a new namespace');
  assert.equal(calls.length, 2);

  await until(async () => (await put('new', 'This is a new private prompt.')).status !== 409, 'new Blueprint can be applied');
  assert.equal(await done('new'), 'Fixture: This is a new private prompt.', 'a recall outage does not block the turn');
  await until(() => calls.length >= 4, 'new capture');
  assert.deepEqual(calls.slice(2).map(call => [call.path, call.namespace]), [['/v1/search', newNamespace], ['/v1/memories', newNamespace]]);

  assert.notEqual((await put('shared', 'This is from a shared room.', { room: { instructions: '' } })).status, 409);
  assert.equal(await done('shared'), 'Fixture: This is from a shared room.');
  await setNamespace(undefined);
  await until(async () => (await put('unbound', 'This private turn has no binding.')).status !== 409, 'binding removed');
  assert.equal(await done('unbound'), 'Fixture: This private turn has no binding.');
  assert.equal(calls.length, 4, 'rooms and unbound Conversations do not contact Memini');

  const review = join(root, 'review.json');
  await writeFile(review, JSON.stringify({ steps: [
    { name: 'memory_recall', args: { query: 'Decision about the review workflow' } },
    { name: 'memory_briefing', args: {} },
    { name: 'memory_remember', args: { content: 'Review requires checking recorded evidence.' } },
    { name: 'finish', args: { summary: 'The review is complete and verified.' } },
  ] }));
  const create = async (id, blueprint, input) => {
    const script = join(root, `${id}.json`);
    await writeFile(script, JSON.stringify({ steps: [{ name: 'create_task', args: { title: id, blueprint, task: input } }] }));
    const result = await put(id, `fixture-tool-script:${script}`, { workSessions: true });
    assert.notEqual(result.status, 409, JSON.stringify(result.body));
    assert.equal(await done(id), 'Fixture tool script finished');
  };
  await create('task-review', 'review', `Review the evidence from the original assignment.\nfixture-tool-script:${review}`);
  await until(() => calls.some(call => call.body?.tier === 'episodic' && call.namespace === taskNamespace), 'Task capture');
  assert.deepEqual(calls.slice(4).map(({ path, namespace }) => [path.split('?')[0], namespace]), [
    ['/v1/search', taskNamespace], ['/v1/search', taskNamespace], ['/v1/namespaces/briefing', taskNamespace],
    ['/v1/memories', taskNamespace], ['/v1/memories', taskNamespace],
  ]);
  assert.equal(calls[4].body.source, 'prompt', 'all tool rounds share the one automatic recall');
  assert.equal(calls[5].body.query, 'Decision about the review workflow');
  assert.equal(calls[7].body.tier, 'semantic');
  assert.match(calls[8].body.content, /^User: Task: task-review[\s\S]*\n\nAssistant: The review is complete and verified\.$/);
  await create('task-plain', 'plain', 'Complete the ordinary unbound task.\nfixture:finish');
  await until(async () => {
    const res = await fetch(`http://127.0.0.1:${port}/v1/tasks`, { headers: { ...bearer, ...ownerHeaders(owner) } });
    const body = await res.json();
    return body.history?.some(task => task.title === 'task-plain' && task.status === 'done');
  }, 'unbound Task completes');
  assert.equal(calls.length, 9, 'the unbound Task does not contact Memini');
  assert.doesNotMatch(log, new RegExp(key));
});
