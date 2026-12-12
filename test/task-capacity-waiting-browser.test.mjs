// The waiting note in a real browser against a built export and the real relay: why Work and Activity say a Task is
// waiting, and what they say releases it.
//
// The pod rows are the fixture's, but the note is the shape the ledger derives and the relay forwards. What is asserted is
// only what a person can read:
//
//   - a queued row behind the worker's bound states the bound and the release in its Quick view, on the Tasks view;
//   - the same row states the same sentence on the Activity view, which is the same panel's other view;
//   - a profile-bucket wait names the bucket;
//   - a row that carried no note says nothing about a bound, so a scheduled Task and a running one keep their own words;
//   - the detail's facts carry it, and the Execution transcript does not: this is a Task fact, not a run log.
//
// Opt-in on MANOLO_NEXT_WORKSPACE_DIR, like the other production-export checks: building one needs the Next toolchain.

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
import { workspaceChromium } from '../fixtures/workspace-chromium.mjs';
import { formatTime } from '../web/features/tasks/model.ts';

const relayPath = fileURLToPath(new URL('../src/relay.mjs', import.meta.url));
const builtDir = process.env.MANOLO_NEXT_WORKSPACE_DIR;
const PASSWORD = 'p'.repeat(32);
const authorization = `Basic ${Buffer.from(`owner:${PASSWORD}`).toString('base64')}`;

const ids = {
  capacity: 'a'.repeat(32),
  profile: 'b'.repeat(32),
  scheduled: 'c'.repeat(32),
  running: 'd'.repeat(32),
};

const RETRY_AT = '2026-01-01T10:05:00.000Z';

// The one sentence each row must state, built from the same formatter the page uses so the assertion is about what the
// owner reads rather than about a time zone.
const CAPACITY_LINE =
  `Waiting for an execution slot (2 of 2 in use); one is released when a running Task finishes or is stopped. ` +
  `The next admission attempt is at ${formatTime(RETRY_AT)}.`;
const PROFILE_LINE =
  'Waiting for the reasoning profile slot (1 of 1 in use); one is released when a Task on that profile finishes or is stopped.';

function fixture() {
  const state = {
    active: [
      {
        id: ids.capacity, title: 'Publish the release notes', status: 'queued', scheduled: false,
        blueprint: { id: 'release' }, createdAt: '2026-01-01T09:00:00.000Z', updatedAt: '2026-01-01T09:30:00.000Z',
        progress: 'Drafted the entries.',
        waiting: { reason: 'capacity', used: 2, limit: 2, retryAt: RETRY_AT },
      },
      {
        id: ids.profile, title: 'Audit the payment retries', status: 'running', scheduled: false,
        blueprint: { id: 'review' }, createdAt: '2026-01-01T09:01:00.000Z', updatedAt: '2026-01-01T09:31:00.000Z',
        waiting: { reason: 'profile', profile: 'reasoning', used: 1, limit: 1 },
      },
      {
        id: ids.scheduled, title: 'Archive the November preview', status: 'queued', scheduled: true,
        notBefore: '2026-01-02T09:00:00.000Z', blueprint: { id: 'release' },
        createdAt: '2026-01-01T09:02:00.000Z', updatedAt: '2026-01-01T09:02:00.000Z',
      },
      {
        id: ids.running, title: 'Capture the checkout frames', status: 'running', scheduled: false,
        blueprint: { id: 'design' }, createdAt: '2026-01-01T09:03:00.000Z', updatedAt: '2026-01-01T09:33:00.000Z',
        progress: 'Captured the desktop layout.',
      },
    ],
    history: [],
  };
  const reads = { listPaths: [] };
  const findTask = id => state.active.find(row => row.id === id);
  function handler(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;
    let payload;
    if (req.headers['x-manolo-owner'] === 'owner') {
      if (path === '/v1/conversations') payload = { turns: [] };
      else if (path === '/v1/sessions') payload = { sessions: [] };
      else if (path === '/v1/tasks/events') payload = { events: [] };
      else if (path === '/v2/owner-workspace/counts') payload = { tasks: { running: 2, paused: 0 }, inbox: { questions: 0, reports: 0 } };
      else if (path === '/v1/tasks' || path === '/v2/owner-workspace/tasks') {
        reads.listPaths.push(path);
        payload = { active: state.active, history: state.history, blueprints: ['design', 'release', 'review'] };
      } else if (/^\/v1\/tasks\/[0-9a-f]{32}$/.test(path)) {
        const task = findTask(path.slice('/v1/tasks/'.length));
        if (task) {
          payload = {
            task: { ...task, input: 'Do the work.', items: [], progress: [] },
            transcript: [{ role: 'user', text: 'Do the work.' }, { role: 'assistant', text: 'Started on it.' }],
          };
        }
      }
    }
    res.writeHead(payload ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload ?? { error: 'not_found' }));
  }
  return { state, reads, handler };
}

async function startRelay(t, { dir, workerRoute }) {
  const dataDir = await mkdtemp(join(tmpdir(), 'manolo-task-waiting-relay-'));
  const agent = createServer(workerRoute).listen(0, '127.0.0.1');
  await once(agent, 'listening');
  t.after(() => { agent.closeAllConnections(); agent.close(); });
  const config = join(dataDir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: { primary: { url: `http://127.0.0.1:${agent.address().port}`, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } }, routes: [], inbox: [],
  }));
  const child = spawn(process.execPath, [relayPath], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, ...RELAY_ENV, MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: dataDir,
      MANOLO_DEMO: '1', MANOLO_COOKIE_SECURE: '0', MANOLO_NEXT_WORKSPACE_DIR: dir,
      PRIMARY_TOKEN: 't'.repeat(32), OWNER_PASSWORD: PASSWORD, PORT: '0', MANOLO_INTERNAL_PORT: '0',
      MANOLO_WORK_SESSION_AGENT: 'primary',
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
    if (port) return { base: `http://127.0.0.1:${port}` };
    await sleep(25);
  }
  assert.fail(`Relay did not listen: ${logs}`);
}

// The Tasks section is the Activity tab's panel too: switching the pair's view renames the section (`tasks-panel` /
// `activity-panel`), so every selector names whichever one is on screen.
const PANEL = ":is(#tasks-panel, #activity-panel)";
const rowById = id => `document.querySelector('${PANEL} [data-task-id="${id}"]')`;
// The detail's own facts, not the first block the panel happens to carry: the list stays beside the detail and its Quick
// view is open, so a panel-wide selector would read the row's note and never prove the detail rendered one.
const detailFacts = `document.querySelector('${PANEL} [data-task-detail-pane] [data-task-facts]')`;
const factsIn = row => `${row}.querySelector('[data-task-facts]')`;

async function workspace(t, fixture) {
  const { base } = await startRelay(t, { dir: builtDir, workerRoute: fixture.handler });
  const { command, run, security } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await command('Page.navigate', { url: `${base}/` });
  const wait = async (js, label) => {
    for (let attempt = 0; attempt < 240; attempt++) {
      if (await run(js)) return;
      await sleep(50);
    }
    assert.fail(label);
  };
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'workspace did not load');
  await run(`document.querySelector('#tasks-tab').click()`);
  await wait(`document.querySelectorAll('${PANEL} [aria-label="Active tasks"] [data-task-id]').length === 4`,
    'the Active page did not load');
  const openQuick = async id => {
    await run(`${rowById(id)}.querySelector('summary').click()`);
    await wait(`${rowById(id)}.querySelector('[data-task-facts]') !== null`, 'the Quick view did not open');
  };
  return { run, wait, openQuick, security };
}

test('Work and Activity say why a Task waits and what releases it, and a row with no note says nothing', {
  timeout: 120_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const pod = fixture();
  const { run, wait, openQuick, security } = await workspace(t, pod);

  // 1. The Tasks view: the queued row behind the bound states the bound and what releases it, and the profile row names the
  //    bucket it is short of. Both read from the facts block the row carries, with no extra read.
  await openQuick(ids.capacity);
  assert.match(await run(`${factsIn(rowById(ids.capacity))}.innerText`), new RegExp(CAPACITY_LINE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  await openQuick(ids.profile);
  assert.ok((await run(`${factsIn(rowById(ids.profile))}.innerText`)).includes(PROFILE_LINE),
    await run(`${factsIn(rowById(ids.profile))}.innerText`));

  // 2. A row the ledger sent no note for keeps its own words: the scheduled Task states its time and no bound, and the
  //    running Task states neither. A row with no note is never given the worker's bound.
  await openQuick(ids.scheduled);
  const scheduledFacts = await run(`${factsIn(rowById(ids.scheduled))}.innerText`);
  assert.match(scheduledFacts, /Scheduled for /);
  assert.equal(scheduledFacts.includes('Waiting for an execution slot'), false, scheduledFacts);
  assert.equal(scheduledFacts.includes('Waiting for the reasoning profile slot'), false, scheduledFacts);
  await openQuick(ids.running);
  const runningFacts = await run(`${factsIn(rowById(ids.running))}.innerText`);
  assert.equal(runningFacts.includes('Waiting for an execution slot'), false, runningFacts);

  // 3. The Activity view is the same panel's other view: the same row states the same sentence there, and nothing has to be
  //    re-read to say it - the note travels on the row.
  await run(`document.querySelector('#activity-tab').click()`);
  await wait(`document.querySelectorAll('${PANEL} [data-task-id]').length >= 4`, 'the Activity feed did not load');
  await openQuick(ids.capacity);
  assert.ok((await run(`${factsIn(rowById(ids.capacity))}.innerText`)).includes(CAPACITY_LINE),
    await run(`${factsIn(rowById(ids.capacity))}.innerText`));

  // 4. The detail carries the same fact, and the Execution transcript does not: this is a Task fact, not a run log. The
  //    sentence appears once on the surface, beside the Task's identity.
  await run(`document.querySelector('#tasks-tab').click()`);
  await wait(`document.querySelectorAll('${PANEL} [aria-label="Active tasks"] [data-task-id]').length === 4`,
    'the Tasks view did not come back');
  await run(`${rowById(ids.capacity)}.querySelector('[data-task-title]').click()`);
  await wait(`document.querySelector('${PANEL} [data-task-heading]')?.textContent === 'Publish the release notes'`,
    'the detail did not open');
  await wait(`Boolean(${detailFacts})`, 'the detail facts did not render');
  assert.ok((await run(`${detailFacts}.innerText`)).includes(CAPACITY_LINE), await run(`${detailFacts}.innerText`));
  // Unfold the Execution disclosure and read the pane itself: the note is a Task fact, so it appears once on the surface
  // and never inside the transcript.
  const executionPane = `[...document.querySelectorAll('${PANEL} section')]
    .find(section => section.querySelector('h3')?.textContent === 'Execution')`;
  assert.equal(await run(`Boolean(${executionPane})`), true, 'the detail has no Execution pane to prove');
  const unfold = `${executionPane}.querySelector('details > summary')`;
  if (await run(`Boolean(${unfold})`)) await run(`${unfold}.click()`);
  await sleep(200);
  // The list stays on screen beside the detail, and the row's own Quick view is open, so the note is expected there too.
  // What must not happen is the transcript repeating it: the Execution pane names no bound.
  assert.equal((await run(`${executionPane}.innerText`)).includes('Waiting for an execution slot'), false,
    'the waiting note is inside the Execution pane');
  assert.equal((await run(`${factsIn(rowById(ids.capacity))}.innerText`)).includes(CAPACITY_LINE), true,
    'the note left the row it belongs to when the detail opened');
  assert.deepEqual(security, []);
});
