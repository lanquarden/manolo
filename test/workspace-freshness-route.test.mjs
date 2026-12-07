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
import { RELAY_ENV, workerEnv } from '../fixtures/admission.mjs';
import { WORKER_EVENTS_PATH, WORKSPACE_EVENTS_PATH } from '../src/workspace-events-contract.mjs';
import { readEventStream } from '../src/workspace-events-stream.mjs';
import { frameText, readyFrame } from '../src/workspace-events-contract.mjs';

// The two real processes on the freshness path: the relay's browser-facing route and the worker's internal one. The pods
// are fixtures - a scripted upstream on the relay's side, the worker's own fixture mode on the other - so nothing here
// reads a live deployment, and no case needs an owner's data.
//
// What only a real process can show:
//   - the route is claimed by the real owner chain: authenticated by the relay's own session, never by a header the
//     browser sends, and never answered as a JSON route;
//   - the relay's limits are the relay's: a skewed or work-less agent refuses, capacity is 429, a method is 405;
//   - the worker requires both halves of its principal model and answers SSE through its real server;
//   - rotation ends a real stream.

const root = fileURLToPath(new URL('../', import.meta.url));
const PASSWORD = 'p'.repeat(32);
const TOKEN = 't'.repeat(40);
const OWNER = `Basic ${Buffer.from(`owner:${PASSWORD}`).toString('base64')}`;
const OTHER_PASSWORD = 'q'.repeat(32);
const OTHER = `Basic ${Buffer.from(`other:${OTHER_PASSWORD}`).toString('base64')}`;

function start(t, filename, env) {
  const role = filename === 'relay' ? RELAY_ENV : workerEnv();
  const child = spawn(process.execPath, [`src/${filename}.mjs`], {
    cwd: root, env: { PATH: process.env.PATH, ...role, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', chunk => { log += chunk; });
  child.stderr.on('data', chunk => { log += chunk; });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  return {
    logs: () => log,
    async port(re) {
      for (let attempt = 0; attempt < 800; attempt++) {
        assert.equal(child.exitCode, null, log);
        const found = Number(re.exec(log)?.[1]);
        if (found) return found;
        await sleep(25);
      }
      assert.fail(`no listener in logs: ${log}`);
    },
    child,
  };
}

async function framesOf(body) {
  const frames = [];
  const iterator = readEventStream(body)[Symbol.asyncIterator]();
  return {
    async next(timeoutMs = 3_000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return undefined;
        const result = await Promise.race([
          iterator.next(),
          sleep(remaining).then(() => ({ done: true, value: undefined })),
        ]);
        if (result.done && result.value === undefined) return undefined;
        if (result.value !== undefined) frames.push(result.value);
        if (result.value?.type === 'ping') continue;
        return result.value;
      }
    },
    frames,
  };
}

// A scripted pod for the relay: it speaks the worker's stream schema and records who subscribed.
async function startPod(t) {
  const seen = [];
  const subscribers = new Set();
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    // Only the stream route is recorded: the relay's protocol probe is a different request and not a subscription.
    if (url.pathname !== WORKER_EVENTS_PATH) {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end('{}');
    }
    seen.push({ path: url.pathname, owner: req.headers['x-manolo-owner'], authorization: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.flushHeaders();
    const subscriber = { res };
    subscribers.add(subscriber);
    res.once('close', () => subscribers.delete(subscriber));
    res.write(frameText(readyFrame({ epoch: 'epoch-pod-000001', revisions: { tasks: 2, inbox: 1, questions: 0, notes: 0 } })));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    for (const subscriber of subscribers) subscriber.destroy?.();
    server.closeAllConnections();
    server.close();
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    seen,
    subscriptions: () => subscribers.size,
    dirty: topics => {
      for (const subscriber of subscribers) {
        subscriber.res.write(frameText({ v: 1, type: 'dirty', topics, revisions: { tasks: 3, inbox: 1, questions: 0, notes: 0 } }));
      }
    },
  };
}

async function startRelay(t, pod) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-events-relay-route-'));
  const config = join(dir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: {
      primary: { url: pod.url, tokenEnv: 'PRIMARY_TOKEN' },
      idle: { url: pod.url, tokenEnv: 'IDLE_TOKEN' },
    },
    owners: {
      owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' },
      other: { agent: 'idle', passwordEnv: 'OTHER_PASSWORD' },
    },
    routes: [], inbox: [],
  }));
  const relay = start(t, 'relay', {
    MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: dir, MANOLO_DEMO: '1', MANOLO_COOKIE_SECURE: '0',
    // The only agent that hosts work sessions is `primary`: `other`'s relay has none of this state at all.
    MANOLO_WORK_SESSION_AGENT: 'primary',
    MANOLO_EVENTS_HEARTBEAT_MS: '100', MANOLO_EVENTS_ROTATE_MS: '900',
    PRIMARY_TOKEN: TOKEN, IDLE_TOKEN: 'i'.repeat(40), OWNER_PASSWORD: PASSWORD, OTHER_PASSWORD: 'q'.repeat(32),
    PORT: '0', MANOLO_INTERNAL_PORT: '0',
  });
  const port = await relay.port(/web listening on .*:(\d+)/);
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return { base: `http://127.0.0.1:${port}`, relay };
}

test('the relay claims the stream route after the owner check, refuses its own ways, and never names a scope', {
  timeout: 90_000,
}, async t => {
  const pod = await startPod(t);
  const { base, relay } = await startRelay(t, pod);

  // Unauthenticated: the machine-readable 401 every API route answers, not a stream.
  const anonymous = await fetch(new URL(WORKSPACE_EVENTS_PATH, base), { redirect: 'manual' });
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.headers.get('content-type'), /application\/json/);

  // Authenticated: a stream, with the relay's own headers, and the pod reached as the relay with the asserted owner.
  const controller = new AbortController();
  const response = await fetch(new URL(`${WORKSPACE_EVENTS_PATH}?owner=other&scope=x`, base), {
    headers: { authorization: OWNER, accept: 'text/event-stream' },
    redirect: 'manual', signal: controller.signal,
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const frames = await framesOf(response.body);
  const ready = await frames.next();
  assert.equal(ready.type, 'ready');
  // The query named another owner and it changed nothing: the scope is the session's.
  assert.deepEqual(ready.revisions, { tasks: 2, inbox: 1, questions: 0, notes: 0 });
  assert.equal(pod.seen.length, 1);
  assert.equal(pod.seen[0].owner, 'owner');
  assert.equal(pod.seen[0].authorization, `Bearer ${TOKEN}`);

  // The worker's own invalidations arrive as the same frame shape.
  pod.dirty(['tasks']);
  const dirty = await frames.next();
  assert.equal(dirty.type, 'dirty');
  assert.deepEqual(dirty.topics, ['tasks']);

  // Rotation ends the stream, which is the tab's cue to re-authenticate.
  const rest = [];
  for (;;) {
    const frame = await frames.next(3_000);
    if (frame === undefined) break;
    rest.push(frame);
    if (frame.type === 'reset') break;
  }
  assert.ok(rest.some(frame => frame.type === 'reset' && frame.reason === 'rotate'), JSON.stringify(rest));
  controller.abort();

  // POST is not this route's method, and the refusal says which method it is.
  const posted = await fetch(new URL(WORKSPACE_EVENTS_PATH, base), { method: 'POST', headers: { authorization: OWNER } });
  assert.equal(posted.status, 405);
  assert.equal(posted.headers.get('allow'), 'GET');

  // An agent that hosts no work sessions has no such state: 404, exactly like the counts route.
  const idle = await fetch(new URL(WORKSPACE_EVENTS_PATH, base), { headers: { authorization: OTHER }, redirect: 'manual' });
  assert.equal(idle.status, 404);
  assert.equal(pod.seen.length, 1, 'a refused route never addresses the pod');
  assert.ok(relay.logs().includes('web listening'));
});

test('the relay caps one owner+agent at four streams and degrades a fifth', { timeout: 90_000 }, async t => {
  const pod = await startPod(t);
  const { base } = await startRelay(t, pod);
  const opened = [];
  for (let index = 0; index < 4; index++) {
    const controller = new AbortController();
    const response = await fetch(new URL(WORKSPACE_EVENTS_PATH, base), {
      headers: { authorization: OWNER, accept: 'text/event-stream' }, redirect: 'manual', signal: controller.signal,
    });
    assert.equal(response.status, 200);
    const frames = await framesOf(response.body);
    assert.equal((await frames.next()).type, 'ready');
    opened.push({ controller, frames });
  }
  assert.equal(pod.subscriptions(), 1, 'four tabs are one upstream');
  const refused = await fetch(new URL(WORKSPACE_EVENTS_PATH, base), { headers: { authorization: OWNER } });
  assert.equal(refused.status, 429);
  assert.equal(refused.headers.get('retry-after'), '5');
  assert.equal((await refused.json()).reason, 'scope');
  assert.equal(pod.seen.length, 1);
  for (const tab of opened) tab.controller.abort();
  for (let attempt = 0; attempt < 100 && pod.subscriptions() !== 0; attempt++) await sleep(25);
  assert.equal(pod.subscriptions(), 0, 'the last tab closed the upstream');
});

test('the real worker answers its stream only to the relay, and rotates it', { timeout: 90_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-events-worker-route-'));
  const worker = start(t, 'worker', {
    MANOLO_AGENT_ID: 'primary', MANOLO_AGENT_TOKEN: TOKEN, MANOLO_DATA_DIR: join(dir, 'worker'),
    MANOLO_MODE: 'fixture', MANOLO_FIXTURE_TOOLS: '1', MANOLO_OWNERS: 'owner',
    MANOLO_EVENTS_HEARTBEAT_MS: '120', MANOLO_EVENTS_ROTATE_MS: '900', PORT: '0',
  });
  const port = await worker.port(/Manolo worker listening on (\d+)/);
  const base = `http://127.0.0.1:${port}`;
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  // Both halves of the worker's principal model: its own bearer token and an owner it may act for.
  const noToken = await fetch(`${base}${WORKER_EVENTS_PATH}`, { headers: { 'x-manolo-owner': 'owner' } });
  assert.equal(noToken.status, 401);
  const noOwner = await fetch(`${base}${WORKER_EVENTS_PATH}`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(noOwner.status, 401);
  const foreign = await fetch(`${base}${WORKER_EVENTS_PATH}`, {
    headers: { authorization: `Bearer ${TOKEN}`, 'x-manolo-owner': 'someone-else' },
  });
  assert.equal(foreign.status, 403);

  const controller = new AbortController();
  const response = await fetch(`${base}${WORKER_EVENTS_PATH}`, {
    headers: { authorization: `Bearer ${TOKEN}`, 'x-manolo-owner': 'owner', accept: 'text/event-stream' },
    redirect: 'manual', signal: controller.signal,
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  const frames = await framesOf(response.body);
  const ready = await frames.next();
  assert.equal(ready.type, 'ready');
  // A fresh worker holds no visible state: the vector is zeros, and the epoch is its own.
  assert.deepEqual(ready.revisions, { tasks: 0, inbox: 0, questions: 0, notes: 0 });
  assert.match(ready.epoch, /^[A-Za-z0-9_-]{8,64}$/);
  // Rotation, through the real server.
  const rest = [];
  for (;;) {
    const frame = await frames.next(3_000);
    if (frame === undefined) break;
    rest.push(frame);
    if (frame.type === 'reset') break;
  }
  assert.ok(rest.some(frame => frame.type === 'reset' && frame.reason === 'rotate'), JSON.stringify(rest));
  controller.abort();

  // The internal path is not the browser's: the delegated JSON prefix has not learned to stream, and this route is outside it.
  const wrongPath = await fetch(`${base}/v2/owner-workspace/events`, {
    headers: { authorization: `Bearer ${TOKEN}`, 'x-manolo-owner': 'owner' },
  });
  assert.equal(wrongPath.status, 404);
});

// A supervised worker is *paused* while it drains, and the drain is not a shutdown: the process stays up and its listener
// keeps answering. A feed left attached over it would hold a tab `live` on a process that has stopped serving, so the drain
// ends every open feed and the route refuses new ones until it is resumed. This needs the worker's own IPC channel, which is
// what the launcher a supervised deployment runs gives it - the test plays the launcher, and nothing else.
test('a supervised drain closes the feed and refuses new ones until it resumes', { timeout: 120_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-events-drain-'));
  const child = spawn(process.execPath, ['src/worker.mjs'], {
    cwd: root,
    env: {
      PATH: process.env.PATH, ...workerEnv(),
      MANOLO_AGENT_ID: 'primary', MANOLO_AGENT_TOKEN: TOKEN, MANOLO_DATA_DIR: dir,
      MANOLO_MODE: 'fixture', MANOLO_FIXTURE_TOOLS: '1', MANOLO_OWNERS: 'owner',
      MANOLO_WORKER_SUPERVISED: '1', MANOLO_EVENTS_HEARTBEAT_MS: '120', MANOLO_EVENTS_ROTATE_MS: '60000', PORT: '0',
    },
    // The worker only treats itself as supervised over an IPC channel, which is exactly what this supplies.
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let log = '';
  child.stdout.on('data', chunk => { log += chunk; });
  child.stderr.on('data', chunk => { log += chunk; });
  const messages = [];
  child.on('message', message => messages.push(message));
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const worker = {
    async port(re) {
      for (let attempt = 0; attempt < 800; attempt++) {
        assert.equal(child.exitCode, null, log);
        const found = Number(re.exec(log)?.[1]);
        if (found) return found;
        await sleep(25);
      }
      assert.fail(`no listener in logs: ${log}`);
    },
  };
  const base = `http://127.0.0.1:${await worker.port(/Manolo worker listening on (\d+)/)}`;
  const open = async () => {
    const controller = new AbortController();
    const response = await fetch(`${base}${WORKER_EVENTS_PATH}`, {
      headers: { authorization: `Bearer ${TOKEN}`, 'x-manolo-owner': 'owner', accept: 'text/event-stream' },
      redirect: 'manual', signal: controller.signal,
    });
    return { controller, response };
  };

  // A supervised worker starts paused: it serves no feed before it is enabled, and says so the way every other paused
  // route does, so the relay degrades instead of reading a `ready` over a process that is not serving.
  const paused = await open();
  assert.equal(paused.response.status, 503);
  assert.equal(paused.response.headers.get('retry-after'), '5');
  assert.equal(paused.response.headers.get('connection'), 'close');
  assert.equal((await paused.response.json()).error, 'worker_updating');
  paused.controller.abort();

  child.send({ type: 'enable' });
  for (let attempt = 0; attempt < 400 && !messages.some(message => message.type === 'enabled'); attempt++) await sleep(25);
  assert.ok(messages.some(message => message.type === 'enabled'), `the launcher enabled the worker (${JSON.stringify(messages)})`);

  const live = await open();
  assert.equal(live.response.status, 200);
  const frames = await framesOf(live.response.body);
  assert.equal((await frames.next()).type, 'ready');

  // The drain. The open feed is ended with `reset('drain')` rather than held while the process stops serving.
  child.send({ type: 'drain', id: 'drain-1', timeout: 10_000 });
  const rest = [];
  for (;;) {
    const frame = await frames.next(5_000);
    if (frame === undefined) break;
    rest.push(frame);
    if (frame.type === 'reset') break;
  }
  assert.ok(rest.some(frame => frame.type === 'reset' && frame.reason === 'drain'), JSON.stringify(rest));
  live.controller.abort();
  for (let attempt = 0; attempt < 400 && !messages.some(message => message.type === 'drained'); attempt++) await sleep(25);
  assert.ok(messages.some(message => message.type === 'drained'), `the drain completed (${JSON.stringify(messages)})`);

  // While it is drained the route answers capacity-shaped unavailability, not a stream and not a 404.
  const refused = await open();
  assert.equal(refused.response.status, 503);
  assert.equal(refused.response.headers.get('retry-after'), '5');
  refused.controller.abort();

  // Letting the drain go reopens it.
  child.send({ type: 'resume' });
  let reopened;
  for (let attempt = 0; attempt < 200; attempt++) {
    reopened = await open();
    if (reopened.response.status === 200) break;
    reopened.controller.abort();
    await sleep(25);
  }
  assert.equal(reopened.response.status, 200, `the feed is served again after the drain (${reopened.response.status})`);
  const after = await framesOf(reopened.response.body);
  assert.equal((await after.next()).type, 'ready');
  reopened.controller.abort();
});
