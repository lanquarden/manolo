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

// #104's health projection at the relay's own boundary. The pane draws whatever the relay forwards, so the relay is a gate and
// not a pipe: it re-bounds the projection, keeps the reads a person is shown, and refuses a shape this build cannot draw
// instead of handing the browser a value its own renderer throws on. A refused projection is absent while the transcript it
// rode in on still answers - health is additive detail, the transcript is the owner's record.

const relayPath = fileURLToPath(new URL('../src/relay.mjs', import.meta.url));
const PASSWORD = 'p'.repeat(32);
const TOKEN = 't'.repeat(32);
const TASK = 'a'.repeat(32);
const AUTH = { authorization: `Basic ${Buffer.from(`owner:${PASSWORD}`).toString('base64')}` };
const T0 = 1_700_000_000_000;

// A projection in the shape the worker produces, with the turn state left explicit so a test can make it unknown or invalid.
const projection = (overrides = {}) => ({
  schema: 'manolo.execution-health-view/v1',
  status: 'attention',
  observedAt: T0,
  entries: 4,
  operations: 3,
  firstEntryId: 1,
  lastEntryId: 4,
  lastEvidenceAt: T0,
  history: { complete: true, issues: [], truncated: false, foreignEntries: false },
  repetition: {
    failureThreshold: 3, successThreshold: 10, totalCandidates: 1,
    candidates: [{ tool: 'probe', outcome: 'failed', streak: 3, threshold: 3, firstEntryId: 2, crossingEntryId: 4, history: 'complete' }],
  },
  timing: {
    inference: { requests: 2, known: 2, unknown: 0, totalMs: 1_000, longestMs: 500, slowRequests: 0, thresholdMs: 600_000 },
    tools: { completed: 3, known: 3, unknown: 0, totalMs: 300, wallMs: 300, overlapMs: 0, overlapping: false },
    pending: [{ tool: 'bash', waitingMs: 100, status: 'observed', thresholdMs: 3_600_000 }],
    pendingTotal: 1,
    turn: { open: true, elapsedMs: 200, lastEvidenceAt: T0, backstop: false, thresholdMs: 7_200_000 },
    findings: [], findingTotal: 0, hungToolMs: 3_600_000,
  },
  ...overrides,
});

// A pod that answers the execution read with whatever the projection state says, so one spawned relay can serve a valid,
// an unknown-turn and an undrawable projection without restarting.
function healthPod() {
  const state = { health: projection() };
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const send = (payload, code = 200) => {
      const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
      res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
      res.end(text);
    };
    if (url.pathname === '/healthz') return send({ status: 'ok', component: 'worker', protocol: 2 });
    if (url.pathname === `/v1/tasks/${TASK}`) {
      const transcript = { entries: [{ role: 'user', text: 'the ask' }], truncated: false };
      const task = { id: TASK, title: 'Health', status: 'running', createdAt: '2026-01-01T00:00:00.000Z', executionId: 'b'.repeat(32) };
      const health = state.health === 'absent' ? {} : { health: state.health };
      return send(url.searchParams.get('details') === '1' ? { ...transcript, ...health } : { task, ...health });
    }
    return send({ error: 'not_found' }, 404);
  });
  return { server, state };
}

async function startHealthRelay(t) {
  const pod = healthPod();
  pod.server.listen(0, '127.0.0.1');
  await once(pod.server, 'listening');
  t.after(() => { pod.server.closeAllConnections(); pod.server.close(); });
  const dataDir = await mkdtemp(join(tmpdir(), 'manolo-execution-health-relay-'));
  const config = join(dataDir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: { primary: { url: `http://127.0.0.1:${pod.server.address().port}`, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } }, routes: [], inbox: [],
  }));
  const child = spawn(process.execPath, [relayPath], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, ...RELAY_ENV, MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: dataDir,
      MANOLO_DEMO: '1', MANOLO_COOKIE_SECURE: '0', MANOLO_WORK_SESSION_AGENT: 'primary',
      PRIMARY_TOKEN: TOKEN, OWNER_PASSWORD: PASSWORD, PORT: '0', MANOLO_INTERNAL_PORT: '0',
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
  for (let attempt = 0; attempt < 400; attempt += 1) {
    assert.equal(child.exitCode, null, logs);
    const port = /web listening on .*:(\d+)/.exec(logs)?.[1];
    if (port) return { base: `http://127.0.0.1:${port}`, pod, logs: () => logs };
    await sleep(25);
  }
  assert.fail(`Relay did not listen: ${logs}`);
}

const read = async (base, path) => {
  const answer = await fetch(new URL(path, base), { headers: AUTH, signal: AbortSignal.timeout(10_000) });
  return [answer.status, await answer.json()];
};

test('the relay forwards a bounded health projection and drops only what it cannot draw', { timeout: 60_000 }, async t => {
  const { base, pod } = await startHealthRelay(t);

  const [status, execution] = await read(base, `/api/tasks/${TASK}?details=1`);
  assert.equal(status, 200);
  assert.deepEqual(execution.health, projection(), 'the worker’s own projection survives the relay rebuild');
  assert.equal(execution.entries.length, 1);

  // A turn the worker could not place, because the page did not retain its start, is unknown and stays unknown. `null` is
  // the reading the pane needs; dropping the whole projection here would turn "unknown" into "unavailable".
  pod.state.health = projection({ timing: {
    ...projection().timing,
    pending: [{ tool: 'bash', waitingMs: 3_600_000, status: 'hung', thresholdMs: 3_600_000 }],
    turn: { open: null, elapsedMs: null, lastEvidenceAt: null, backstop: false, thresholdMs: 7_200_000 },
  } });
  const [unknownStatus, unknown] = await read(base, `/api/tasks/${TASK}?details=1`);
  assert.equal(unknownStatus, 200);
  assert.equal(unknown.health.timing.turn.open, null);
  assert.equal(unknown.health.timing.turn.elapsedMs, null);

  // An instant beyond what a `Date` can represent would throw `Invalid time value` in the pane, so the projection is refused
  // whole - a half-valid health document would draw a time the worker never measured.
  pod.state.health = projection({ lastEvidenceAt: Number.MAX_SAFE_INTEGER });
  const [hugeStatus, huge] = await read(base, `/api/tasks/${TASK}?details=1`);
  assert.equal(hugeStatus, 200);
  assert.equal(huge.health, undefined);
  assert.equal(huge.entries.length, 1, 'the transcript still answers without the advisory health detail');

  pod.state.health = projection({ timing: { ...projection().timing, turn: { ...projection().timing.turn, lastEvidenceAt: Number.MAX_SAFE_INTEGER } } });
  assert.equal((await read(base, `/api/tasks/${TASK}?details=1`))[1].health, undefined);
  pod.state.health = projection({ observedAt: Number.MAX_SAFE_INTEGER });
  assert.equal((await read(base, `/api/tasks/${TASK}?details=1`))[1].health, undefined);

  // A turn state that is neither open, closed nor unknown is a shape this build cannot draw.
  pod.state.health = projection({ timing: { ...projection().timing, turn: { ...projection().timing.turn, open: 'maybe' } } });
  assert.equal((await read(base, `/api/tasks/${TASK}?details=1`))[1].health, undefined);

  // A worker that sends none at all is the same: no field, never an invented one.
  pod.state.health = 'absent';
  assert.equal((await read(base, `/api/tasks/${TASK}?details=1`))[1].health, undefined);

  // The health projection rides on the one authorized execution read (`details=1`). The plain Task row read does not compute
  // it, so it carries none - and an owner without a session never reaches either read.
  pod.state.health = projection();
  const [detailStatus, detail] = await read(base, `/api/tasks/${TASK}`);
  assert.equal(detailStatus, 200);
  assert.equal(detail.health, undefined);
  const anonymous = await fetch(new URL(`/api/tasks/${TASK}?details=1`, base), { signal: AbortSignal.timeout(10_000) });
  assert.equal(anonymous.status, 401);

  // Slice B: valid hold + permittedActions are forwarded by the relay; malformed hold or permittedActions without hold drop whole health.
  const hold = {
    code: 'repeated_refusal_hold',
    reason: 'Three identical safety refusals.',
    at: '2026-01-01T00:05:00.000Z',
    failureClass: 'provider_refusal',
    attempts: 3,
  };
  pod.state.health = projection({ hold, permittedActions: ['release_hold', 'cancel'] });
  const [heldStatus, heldBody] = await read(base, `/api/tasks/${TASK}?details=1`);
  assert.equal(heldStatus, 200);
  assert.deepEqual(heldBody.health.hold, hold);
  assert.deepEqual(heldBody.health.permittedActions, ['release_hold', 'cancel']);

  pod.state.health = projection({ hold: { code: 'unknown_hold', reason: 'bad' } });
  assert.equal((await read(base, `/api/tasks/${TASK}?details=1`))[1].health, undefined);

  pod.state.health = projection({ permittedActions: ['release_hold'] });
  assert.equal((await read(base, `/api/tasks/${TASK}?details=1`))[1].health, undefined);
});
