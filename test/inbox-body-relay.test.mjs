import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { RELAY_ENV, workerEnv } from '../fixtures/admission.mjs';
import { pngBytes } from '../fixtures/preview-assets.mjs';
import { workspaceChromium } from '../fixtures/workspace-chromium.mjs';
import { normaliseInboxBody } from '../src/inbox-body.mjs';
import { openTaskStore } from '../src/task-store.mjs';

// A real browser, the current relay and a real worker, proving the one thing only an end-to-end run can: a Task's rich
// Markdown body is served through the delegated v2 routes the relay forwards, drawn by the built workspace, and its anchored
// review comes back to the same item. The worker is this checkout's and the relay is this checkout's; the browser is the
// built `web/out` export, so the test is opt-in (`MANOLO_NEXT_WORKSPACE_DIR`).
//
// Everything is benign synthetic data: one flat-colour 5x4 PNG from the repository's own fixtures. Nothing here touches a
// deployment, a registry, a cluster or a real credential.

const app = fileURLToPath(new URL('../', import.meta.url));
const workerPath = fileURLToPath(new URL('../src/worker.mjs', import.meta.url));
const relayPath = fileURLToPath(new URL('../src/relay.mjs', import.meta.url));
const PASSWORD = 'p'.repeat(32);
const TESTER_PASSWORD = 'q'.repeat(32);
const PRIMARY_TOKEN = 't'.repeat(32);
const agentId = 'primary';
const basic = { authorization: `Basic ${Buffer.from(`owner:${PASSWORD}`).toString('base64')}` };
const scopeOf = owner => createHash('sha256').update(JSON.stringify(['web-session', owner, agentId])).digest('hex');
const id = () => randomBytes(16).toString('hex');
const builtDir = process.env.MANOLO_NEXT_WORKSPACE_DIR;

async function until(check, label, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(25);
  }
  assert.fail(`Timed out: ${label}`);
}

// One Task mid-run, holding one report with a body that names a real picture. Written the way the scheduler writes it.
function seedWorker(dir) {
  const store = openTaskStore(new DatabaseSync(join(dir, 'harness.sqlite')));
  const task = store.create({
    owner: 'owner', agent: agentId, scope: scopeOf('owner'), originTurnId: 'turn-origin', title: 'Checkout review',
    input: 'Review the checkout change', finishRequired: false, key: 'seed-body-relay', now: 1_700_000_000_000,
  });
  const claimed = store.claim(Date.now());
  assert.equal(claimed.id, task.id);
  const submissionId = `submission-${task.id}`;
  store.recordAdmission({ taskId: task.id, executionId: claimed.execution_id, submissionId, now: Date.now() });
  const markdown = '## Follow-up\n\nCheck the **p95 latency**.\n\n![Latency chart](./chart.png)';
  const parked = store.park({
    taskId: task.id, executionId: claimed.execution_id, kind: 'report', title: 'Review the checkout change.',
    body: normaliseInboxBody(markdown), readImage: source => {
      assert.equal(source, './chart.png');
      return pngBytes(5, 4, [20, 40, 100]);
    },
    key: 'park-body-relay', submissionId, now: Date.now(),
  });
  store.db.close();
  return { taskId: task.id, itemId: parked.itemId };
}

function launchWorker(t, dir) {
  const child = spawn(process.execPath, [workerPath], {
    env: {
      MANOLO_DATA_DIR: dir, MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: agentId, MANOLO_AGENT_TOKEN: PRIMARY_TOKEN,
      MANOLO_CODING_TOOLS: '0', PORT: '0', MANOLO_INBOX_DRAIN_MS: '0', MANOLO_TASK_TICK_MS: '0',
      ...workerEnv(['owner', 'tester']),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { log += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { log += chunk; });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  return {
    logs: () => log,
    async url() {
      const port = await until(() => {
        assert.equal(child.exitCode, null, log);
        return /Manolo worker listening on (\d+)/.exec(log)?.[1];
      }, 'worker listener');
      return `http://127.0.0.1:${port}`;
    },
  };
}

// This checkout's relay, configured for one agent and one browser owner, serving the built export under `/next-workspace/`
// behind the same owner check and the same CSP a deployment uses.
async function startRelay(t, workerUrl) {
  const dataDir = await mkdtemp(join(tmpdir(), 'manolo-body-relay-data-'));
  t.after(() => rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const config = join(dataDir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: { primary: { url: workerUrl, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } },
    routes: [], inbox: [],
  }));
  const child = spawn(process.execPath, [relayPath], {
    cwd: app, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, ...RELAY_ENV, MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: dataDir,
      MANOLO_DEMO: '1', MANOLO_COOKIE_SECURE: '0', MANOLO_WORK_SESSION_AGENT: 'primary',
      MANOLO_NEXT_WORKSPACE_DIR: builtDir,
      PRIMARY_TOKEN, OWNER_PASSWORD: PASSWORD, TESTER_PASSWORD, PORT: '0', MANOLO_INTERNAL_PORT: '0',
    },
  });
  t.after(async () => {
    if (child.exitCode === null) child.kill('SIGKILL');
    await once(child, 'close');
  });
  let logs = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { logs += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { logs += chunk; });
  const base = await until(() => {
    assert.equal(child.exitCode, null, logs);
    const port = /web listening on .*:(\d+)/.exec(logs)?.[1];
    return port && `http://127.0.0.1:${port}`;
  }, 'the relay listener');
  return { base, logs: () => logs };
}

test('the built workspace reads a Task’s Markdown body through the relay and records its anchored review', {
  timeout: 120_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-body-browser-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const seeded = seedWorker(dir);
  const { url } = launchWorker(t, dir);
  const { base } = await startRelay(t, await url());

  // The routine Inbox read carries the item's plain title and not a word of the body or its picture path.
  const inbox = await fetch(`${base}/api/inbox`, { headers: basic });
  assert.equal(inbox.status, 200);
  const inboxData = await inbox.json();
  const listed = inboxData.taskItems.find(item => item.id === seeded.itemId);
  assert.equal(listed?.title, 'Review the checkout change.');
  assert.equal('prompt' in listed, false);
  assert.equal('hasBody' in listed, false);
  assert.doesNotMatch(JSON.stringify(inboxData), /p95 latency|chart\.png/);

  const { command, run, security, requests } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: basic });
  await command('Page.navigate', { url: `${base}/next-workspace/` });
  await until(() => run(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`), 'the workspace loaded');
  await run(`document.querySelector('#inbox-tab').click()`);
  const card = `document.querySelector('#inbox-panel [data-card="task:${seeded.itemId}"]')`;
  await until(() => run(`Boolean(${card})`), 'the report card');
  await run(`if (!${card}.querySelector('details').open) ${card}.querySelector('summary').click()`);
  await until(() => run(`Boolean(${card}.querySelector('strong'))`), 'the Markdown body rendered');
  await until(() => run(`Boolean(${card}.querySelector('canvas[width="5"][height="4"]'))`), 'the body image snapshot drew');
  await run(`(() => {
    const range = document.createRange(); range.selectNodeContents(${card}.querySelector('strong'));
    const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
    [...${card}.querySelectorAll('button')].find(button => button.textContent.trim() === 'Quote selection').click();
  })()`);
  await until(() => run(`Boolean(${card}.querySelector('[data-review-note-text]'))`), 'the quote became a note');
  await run(`[...${card}.querySelectorAll('button')].find(button => button.textContent.trim() === 'Note the image: Latency chart').click()`);
  await until(() => run(`${card}.querySelectorAll('[data-review-note-text]').length === 2`), 'the image became a note target');
  await run(`(() => {
    const comments = ['Show one more sample.', 'Label the vertical axis.'];
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    ${card}.querySelectorAll('[data-review-note-text]').forEach((editor, index) => {
      setValue.call(editor, comments[index]);
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    });
  })()`);
  await run(`[...${card}.querySelectorAll('button')].find(button => button.textContent.trim() === 'Send review').click()`);
  const detail = async () => {
    const response = await fetch(`${base}/api/tasks/${seeded.taskId}`, { headers: basic });
    assert.equal(response.status, 200);
    return (await response.json()).task.items.find(item => item.id === seeded.itemId);
  };
  const answered = await until(async () => { const item = await detail(); return item?.status === 'answered' && item; }, 'the Task ledger recorded the answer');
  assert.equal(answered.title, 'Review the checkout change.');
  assert.match(answered.response, /p95 latency[\s\S]*Show one more sample\./);
  assert.match(answered.response, /Latency chart[\s\S]*Label the vertical axis\./);

  // What the browser asked for, by path: the delegated v2 body and its one picture, forwarded by this relay.
  const paths = requests.map(entry => new URL(entry.url).pathname).filter(path => path.includes(`/inbox/${seeded.taskId}/`));
  assert.deepEqual(paths.filter(path => path.endsWith('/body')),
    [`/api/agent-workspace/v2/inbox/${seeded.taskId}/body`], 'the body is read through the delegated v2 route');
  const pictures = paths.filter(path => path.includes('/assets/'));
  assert.equal(pictures.length, 1, 'one picture read, through the delegated asset route');
  assert.match(pictures[0], new RegExp(`^/api/agent-workspace/v2/inbox/${seeded.taskId}/assets/[0-9a-f]{32}$`));
  assert.deepEqual(paths.filter(path => !path.endsWith('/body') && !path.includes('/assets/')), [], 'no other body read');
  assert.equal(requests.filter(entry => entry.url.endsWith(`/inbox/${seeded.itemId}/respond`)).length, 1);
  assert.deepEqual(requests.filter(entry => !entry.url.startsWith(base)), [], 'the body loads nothing outside this origin');
  assert.deepEqual(security, [], 'the relay\'s CSP was not violated by the picture or the body');
});
