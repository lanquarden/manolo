import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { RELAY_ENV } from '../fixtures/admission.mjs';
import { workspaceChromium } from '../fixtures/workspace-chromium.mjs';

// #104's health detail, in a real browser against the built export and the real relay. The Task detail's Execution pane is
// the one authorized read and this file is the claim about what a person sees there: the supported evidence - history,
// last progress, model requests, tools, a pending call, a repetition streak and a timing finding - as text only, bounded
// and scoped to that execution. A projection that does not validate is absent, an unavailable one says so, and the same
// read without the owner's session is the relay's 401 and carries none of it.
//
// Opt-in on MANOLO_NEXT_WORKSPACE_DIR, like the other production-export checks: building one needs the Next toolchain.

const relayPath = fileURLToPath(new URL('../src/relay.mjs', import.meta.url));
const builtDir = process.env.MANOLO_NEXT_WORKSPACE_DIR;
const PASSWORD = 'p'.repeat(32);
const authorization = `Basic ${Buffer.from(`owner:${PASSWORD}`).toString('base64')}`;
const HEALTHY = 'a'.repeat(32);
const UNAVAILABLE = 'b'.repeat(32);
const MALFORMED = 'c'.repeat(32);
const MARK = 'K7HEALTHMARKER';

const health = {
  schema: 'manolo.execution-health-view/v1',
  status: 'attention',
  observedAt: 1_770_000_000_000,
  entries: 8,
  operations: 3,
  firstEntryId: 1,
  lastEntryId: 8,
  lastEvidenceAt: 1_770_000_000_000,
  history: { complete: true, issues: [], truncated: false, foreignEntries: false },
  repetition: {
    failureThreshold: 3,
    successThreshold: 10,
    totalCandidates: 1,
    candidates: [{
      tool: 'probe', outcome: 'failed', streak: 3, threshold: 3, firstEntryId: 3, crossingEntryId: 7, history: 'complete',
    }],
  },
  timing: {
    inference: { requests: 4, known: 4, unknown: 0, totalMs: 4_500, longestMs: 2_000, slowRequests: 0, thresholdMs: 600_000 },
    tools: { completed: 3, known: 3, unknown: 0, totalMs: 300, wallMs: 300, overlapMs: 0, overlapping: false },
    pending: [{ tool: 'bash', waitingMs: 3_600_000, status: 'hung', thresholdMs: 3_600_000 }],
    pendingTotal: 1,
    turn: { open: true, elapsedMs: 3_650_000, lastEvidenceAt: 1_770_000_000_000, backstop: false, thresholdMs: 7_200_000 },
    findings: [{ kind: 'hung-tool', thresholdMs: 3_600_000 }],
    findingTotal: 1,
    hungToolMs: 3_600_000,
  },
};

// What a worker with another build might send: an unknown issue code, a status this read does not define, and a command
// under a field no projection has. None of it may reach the page, and the health half is dropped whole while the transcript
// still loads.
const malformed = {
  ...health,
  status: 'healthy',
  history: { ...health.history, issues: [`${MARK}-issue`] },
  timing: { ...health.timing, pending: [{ tool: 'bash', waitingMs: 1, status: 'running', args: `${MARK} whoami` }] },
};

function fixture() {
  const row = (id, title) => ({
    id, title, status: 'done', scheduled: false, createdAt: '2026-01-01T08:00:00.000Z', outcome: `Done ${title}.`,
  });
  const rows = [row(HEALTHY, 'Healthy detail'), row(UNAVAILABLE, 'Unavailable detail'), row(MALFORMED, 'Malformed detail')];
  function handler(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    let payload;
    const reply = () => {
      res.writeHead(payload === undefined ? 404 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload ?? { error: 'not_found' }));
    };
    if (req.headers['x-manolo-owner'] !== 'owner') return reply();
    if (url.pathname === '/v1/conversations') payload = { turns: [] };
    else if (url.pathname === '/v1/sessions') payload = { sessions: [] };
    else if (url.pathname === '/v1/tasks/events') payload = { events: [] };
    else if (url.pathname === '/v1/tasks') payload = { active: [], history: rows, blueprints: ['general'] };
    else {
      const id = /^\/v1\/tasks\/([0-9a-f]{32})$/.exec(url.pathname)?.[1];
      const target = rows.find(entry => entry.id === id);
      if (target) {
        if (url.searchParams.get('details') === '1') {
          payload = {
            truncated: false,
            entries: [
              { entryId: 1, role: 'user', text: 'Run the fixture' },
              { entryId: 2, role: 'assistant', text: '', tools: [{ name: 'probe', status: 'error', args: '{}', durationMs: 3 }] },
              { entryId: 8, role: 'assistant', text: 'Finished.' },
            ],
            ...(id === HEALTHY && { health }),
            ...(id === UNAVAILABLE && { health: { schema: 'manolo.execution-health-view/v1', status: 'unavailable' } }),
            ...(id === MALFORMED && { health: malformed }),
          };
        } else {
          payload = { task: { ...target, input: 'Run the fixture', items: [], progress: [] }, transcript: [] };
        }
      }
    }
    return reply();
  }
  return handler;
}

function spawnRelay(config, dataDir, dir) {
  return spawn(process.execPath, [relayPath], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, ...RELAY_ENV, MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: dataDir,
      MANOLO_DEMO: '1', MANOLO_COOKIE_SECURE: '0', MANOLO_NEXT_WORKSPACE_DIR: dir,
      MANOLO_WORK_SESSION_AGENT: 'primary',
      PRIMARY_TOKEN: 't'.repeat(32), OWNER_PASSWORD: PASSWORD, PORT: '0', MANOLO_INTERNAL_PORT: '0',
    },
  });
}

async function startRelay(t, { dir, workerRoute }) {
  const dataDir = await mkdtemp(join(tmpdir(), 'manolo-health-relay-'));
  const agent = createServer(workerRoute).listen(0, '127.0.0.1');
  await once(agent, 'listening');
  t.after(() => { agent.closeAllConnections(); agent.close(); });
  const config = join(dataDir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: { primary: { url: `http://127.0.0.1:${agent.address().port}`, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } }, routes: [], inbox: [],
  }));
  const child = spawnRelay(config, dataDir, dir);
  t.after(async () => {
    child.kill('SIGKILL');
    await once(child, 'close');
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  let logs = '';
  child.stdout.on('data', (chunk) => { logs += chunk; });
  child.stderr.on('data', (chunk) => { logs += chunk; });
  for (let attempt = 0; attempt < 200; attempt++) {
    assert.equal(child.exitCode, null, logs);
    const port = /web listening on .*:(\d+)/.exec(logs)?.[1];
    if (port) return { base: `http://127.0.0.1:${port}` };
    await sleep(25);
  }
  assert.fail(`Relay did not listen: ${logs}`);
}

const skip = !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export';

test('execution health renders supported evidence only, and an unavailable or malformed projection is stated', { timeout: 90_000, skip }, async (t) => {
  assert.ok(existsSync(join(builtDir, 'index.html')), `MANOLO_NEXT_WORKSPACE_DIR (${builtDir}) has no index.html; build web/out first`);
  const { base } = await startRelay(t, { dir: builtDir, workerRoute: fixture() });
  const read = (id) => fetch(`${base}/api/tasks/${id}?details=1`, { headers: { authorization } });

  // The same read without the owner's session is the relay's own refusal and carries no health.
  const anonymous = await fetch(`${base}/api/tasks/${HEALTHY}?details=1`);
  assert.equal(anonymous.status, 401, await anonymous.clone().text());
  const denied = await anonymous.text();
  assert.equal(denied.includes('probe'), false);
  assert.equal(denied.includes(MARK), false);

  const authorized = await read(HEALTHY);
  assert.equal(authorized.status, 200);
  const served = await authorized.json();
  assert.deepEqual(served.health, health, 'the relay forwards the whole bounded projection');

  // A projection with an unknown status or issue is dropped whole, and the transcript it rode on still answers.
  const dropped = await read(MALFORMED);
  assert.equal(dropped.status, 200);
  const malformedBody = await dropped.json();
  assert.equal(malformedBody.health, undefined, 'a malformed health projection is absent, not half-forwarded');
  assert.equal(malformedBody.entries.length, 3, 'the transcript is unaffected');
  assert.equal(JSON.stringify(malformedBody).includes(MARK), false);

  // The worker's explicit unavailable state crosses as itself rather than as "no finding".
  assert.deepEqual((await (await read(UNAVAILABLE)).json()).health, {
    schema: 'manolo.execution-health-view/v1', status: 'unavailable',
  });

  const { command, run } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  const wait = async (expression, label, tries = 240) => {
    for (let attempt = 0; attempt < tries; attempt++) {
      if (await run(expression)) return;
      await sleep(50);
    }
    const seen = await run(`(() => document.body.innerText.slice(-1200))()`).catch(() => '');
    assert.fail(`${label}; on screen: ${seen}`);
  };
  const openExecution = async (id, label) => {
    await command('Page.navigate', { url: `${base}/?task=${id}` });
    await wait(`Boolean(document.querySelector('#tasks-panel [data-execution]'))`, `${label}: the Task detail did not render`);
    const execution = `document.querySelector('#tasks-panel [data-execution]')`;
    await run(`${execution}.open = true; ${execution}.dispatchEvent(new Event('toggle'))`);
    await wait(`(${execution}).open === true`, `${label}: the Execution pane did not open`);
  };

  await openExecution(HEALTHY, 'healthy');
  const panel = `document.querySelector('#tasks-panel [data-execution-health="attention"]')`;
  await wait(`Boolean(${panel})`, 'the health panel did not render');
  const text = await run(`${panel}.innerText`);
  assert.match(text, /Needs attention/);
  assert.match(text, /History\s+complete/);
  assert.match(text, /Last progress\s+entry #8/);
  assert.match(text, /Model requests\s+4 \(0 with no measured duration\)/);
  assert.match(text, /probe failed · crossed at 3 identical attempts \(bound 3\)/);
  assert.match(text, /A tool call is still waiting/);
  assert.match(text, /Failure class, holds and recovery actions are not reported by this read\./);
  // Facts, never a control: a diagnostic cannot start, stop, hold or retry anything.
  assert.equal(await run(`(${panel}).querySelectorAll('button, a, input, select, textarea').length`), 0);
  assert.equal(await run(`(${panel}).innerText.includes('${MARK}')`), false);

  await openExecution(UNAVAILABLE, 'unavailable');
  const unavailable = `document.querySelector('#tasks-panel [data-execution-health="unavailable"]')`;
  await wait(`Boolean(${unavailable})`, 'the unavailable state did not render');
  assert.match(await run(`${unavailable}.innerText`), /Health evidence is unavailable for this execution/);

  await openExecution(MALFORMED, 'malformed');
  await sleep(250);
  assert.equal(await run(`Boolean(document.querySelector('#tasks-panel [data-execution-health]'))`), false,
    'a malformed projection is absent, not drawn as health');
  assert.equal(await run(`document.body.innerText.includes('${MARK}')`), false);
});
