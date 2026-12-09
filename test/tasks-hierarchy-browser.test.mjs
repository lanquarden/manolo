// The Tasks hierarchy and the report card, in a real browser against a built export and the real relay.
//
// Everything here is a claim about what a person can see and press, in the two states the redesign adds:
//
//   - the Active list nests the children the same page carries under their parent, with a native disclosure whose state
//     survives a refresh, an ancestor kept for context while a filter is narrowing the page, and a marker plus a way to
//     reach a parent that is outside the view - and never a re-parented child;
//   - a report in the Task detail is a card (title, kind, state, time) and one link to the exact Inbox card, not its whole
//     body; reading and reviewing it stays one press away, over the same drafts.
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

const relayPath = fileURLToPath(new URL('../src/relay.mjs', import.meta.url));
const builtDir = process.env.MANOLO_NEXT_WORKSPACE_DIR;
const PASSWORD = 'p'.repeat(32);
const authorization = `Basic ${Buffer.from(`owner:${PASSWORD}`).toString('base64')}`;

async function startRelay(t, { dir, workerRoute }) {
  const dataDir = await mkdtemp(join(tmpdir(), 'manolo-tasks-hierarchy-relay-'));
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
  for (let attempt = 0; attempt < 200; attempt++) {
    assert.equal(child.exitCode, null, logs);
    const port = /web listening on .*:(\d+)/.exec(logs)?.[1];
    if (port) return { base: `http://127.0.0.1:${port}`, logs: () => logs };
    await sleep(25);
  }
  assert.fail(`Relay did not listen: ${logs}`);
}

// The synthetic pod: an orchestrator with two loaded children, a child whose parent is not on the page at all, an
// ordinary standalone Task, a Task parked on an open report, and a History page that carries both a finished parent and a
// finished child whose parent stayed on the Active list. Every row is the ledger's own projection - the fixture never
// supplies a relation the server would not derive.
const ids = {
  parent: 'a'.repeat(32),
  childOne: 'b'.repeat(32),
  childTwo: 'c'.repeat(32),
  orphan: 'd'.repeat(32),
  awayParent: 'f'.repeat(32),
  standalone: '1'.repeat(32),
  reportTask: '2'.repeat(32),
  reportItem: '3'.repeat(32),
  historyParent: '4'.repeat(32),
  historyChild: '5'.repeat(32),
  historyOrphan: '6'.repeat(32),
};

function fixture() {
  const parentTitle = 'Prepare the release preview';
  const state = {
    active: [
      {
        id: ids.parent, title: parentTitle, status: 'running', scheduled: false, blueprint: { id: 'release' },
        createdAt: '2026-01-01T09:00:00.000Z', updatedAt: '2026-01-01T09:26:00.000Z',
        progress: 'Baseline checks passed. Two child tasks are loaded.',
        isOrchestrator: true, childCount: 2, activeChildCount: 2,
      },
      {
        id: ids.childOne, title: 'Capture reference screens', status: 'running', scheduled: false,
        blueprint: { id: 'design' }, createdAt: '2026-01-01T09:05:00.000Z', progress: 'Captured the desktop layout.',
        parentTaskId: ids.parent, parentTaskTitle: parentTitle,
      },
      {
        id: ids.childTwo, title: 'Validate responsive layout', status: 'queued', scheduled: false,
        blueprint: { id: 'verification' }, createdAt: '2026-01-01T09:06:00.000Z',
        parentTaskId: ids.parent, parentTaskTitle: parentTitle,
      },
      {
        id: ids.orphan, title: 'Package the preview', status: 'running', scheduled: false, blueprint: { id: 'release' },
        createdAt: '2026-01-01T09:07:00.000Z',
        parentTaskId: ids.awayParent, parentTaskTitle: 'A parent outside this page',
      },
      {
        id: ids.standalone, title: 'Archive the November preview', status: 'running', scheduled: false,
        blueprint: { id: 'review' }, createdAt: '2026-01-01T09:08:00.000Z',
      },
      {
        id: ids.reportTask, title: 'Checkout review', status: 'running', scheduled: false, blueprint: { id: 'review' },
        createdAt: '2026-01-01T09:09:00.000Z', updatedAt: '2026-01-01T09:20:00.000Z',
      },
    ],
    history: [
      {
        id: ids.historyParent, title: 'Baseline verification', status: 'done', scheduled: false,
        blueprint: { id: 'verification' }, createdAt: '2025-12-30T09:00:00.000Z',
        updatedAt: '2025-12-30T10:00:00.000Z', outcome: 'Verification finished.',
        isOrchestrator: true, childCount: 1, activeChildCount: 0,
      },
      {
        id: ids.historyChild, title: 'Check label consistency', status: 'done', scheduled: false,
        blueprint: { id: 'verification' }, createdAt: '2025-12-30T09:10:00.000Z',
        updatedAt: '2025-12-30T09:40:00.000Z', outcome: 'Verified every state label.',
        parentTaskId: ids.historyParent, parentTaskTitle: 'Baseline verification',
      },
      {
        id: ids.historyOrphan, title: 'Check baseline behaviour', status: 'done', scheduled: false,
        blueprint: { id: 'verification' }, createdAt: '2025-12-29T09:10:00.000Z',
        updatedAt: '2025-12-29T09:40:00.000Z', outcome: 'Baseline checks passed.',
        parentTaskId: ids.parent, parentTaskTitle: parentTitle,
      },
    ],
    items: {
      [ids.reportTask]: {
        id: ids.reportItem, taskId: ids.reportTask, kind: 'report', title: 'Compare the two checkout frames',
        status: 'open', createdAt: '2026-01-01T09:15:00.000Z',
      },
    },
    body: { version: 1, markdown: '## Frames\n\nThe after frame comes from the run.\n', images: [] },
  };
  const reads = { listPaths: [], details: [], bodies: [], lives: [], cancels: [] };
  const findTask = id => [...state.active, ...state.history].find(row => row.id === id) ??
    // A parent outside the page is still a real Task: the row named it, and "Show parent" opens it by that id.
    (id === ids.awayParent ? { id, title: 'A parent outside this page', status: 'done', scheduled: false,
      createdAt: '2025-12-20T09:00:00.000Z', outcome: 'The parent finished.' } : undefined);
  function handler(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;
    let payload;
    if (req.headers['x-manolo-owner'] === 'owner') {
      if (path === '/v1/conversations') payload = { turns: [] };
      else if (path === '/v1/sessions') payload = { sessions: [] };
      else if (path === '/v1/tasks/events') payload = { events: [] };
      else if (path === '/v2/owner-workspace/counts') payload = { tasks: { running: 3, paused: 0 }, inbox: { questions: 0, reports: 1 } };
      else if (path === '/v1/tasks' || path === '/v2/owner-workspace/tasks') {
        reads.listPaths.push(path);
        payload = { active: state.active, history: state.history, blueprints: ['design', 'release', 'review', 'verification'] };
      } else if (path.endsWith('/body')) {
        // The delegated Inbox body: `/v2/owner-workspace/inbox/{taskId}/body?item={itemId}`.
        reads.bodies.push(url.search);
        payload = { body: state.body };
      } else if (/^\/v1\/tasks\/[0-9a-f]{32}\/cancel$/.test(path)) {
        reads.cancels.push(path);
        payload = { taskId: path.split('/')[3], abortPending: false };
      } else if (/^\/v1\/tasks\/[0-9a-f]{32}$/.test(path)) {
        const id = path.slice('/v1/tasks/'.length);
        const task = findTask(id);
        if (task) {
          if (url.searchParams.get('live') === '1') reads.lives.push(id);
          reads.details.push(id);
          const item = state.items[id];
          payload = {
            task: { ...task, input: 'Do the work.', items: item ? [item] : [], activeItem: item, progress: [] },
            transcript: [{ role: 'user', text: 'Do the work.' }],
          };
        }
      }
    }
    res.writeHead(payload ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload ?? { error: 'not_found' }));
  }
  return { state, reads, handler };
}

const scopeButton = name =>
  `[...document.querySelectorAll('#tasks-panel [aria-label="Task scope"] button')].find(button => button.textContent.trim() === ${JSON.stringify(name)})`;
const rows = scope => `document.querySelectorAll('#tasks-panel [aria-label=${JSON.stringify(scope)}] [data-task-id]')`;
const activeRows = rows('Active tasks');
const historyRows = rows('Task history');
const rowById = id => `document.querySelector('#tasks-panel [data-task-id="${id}"]')`;
const titleIn = row => `${row}.querySelector('[data-task-title]')`;
const branchIn = row => `${row}.querySelector('button[aria-expanded]')`;
const filterSelect = name =>
  `[...document.querySelectorAll('#tasks-panel [aria-label="Task filters"] select')].find(select => select.closest('label').textContent.includes(${JSON.stringify(name)}))`;

async function tasksPage(t, fixture) {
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
  await wait(`${activeRows}.length === 6`, 'the first Active page did not load with its hierarchy');
  const key = async (type, name, code, virtualKeyCode) => command('Input.dispatchKeyEvent', {
    type, key: name, code, windowsVirtualKeyCode: virtualKeyCode, nativeVirtualKeyCode: virtualKeyCode,
    ...(type === 'keyDown' && { text: name.length === 1 ? name : '\r' }),
  });
  const keyActivate = async (target, name = 'Enter', code = 'Enter', virtualKeyCode = 13) => {
    await run(`${target}.focus()`);
    await key('keyDown', name, code, virtualKeyCode);
    await key('keyUp', name, code, virtualKeyCode);
  };
  const type = async (target, text) => run(`(() => {
    const node = ${target};
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(node, ${JSON.stringify(text)});
    node.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  return { command, run, wait, key, keyActivate, type, security };
}

test('the Active list nests loaded children under their parent, and the disclosure survives a refresh', {
  timeout: 120_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const pod = fixture();
  const { run, wait, key, keyActivate, security } = await tasksPage(t, pod);

  // 1. The page's four roots, with the parent's two children rendered inside it and no row lost or duplicated.
  assert.deepEqual(
    await run(`[...${activeRows}].map(row => [row.dataset.taskId, row.dataset.taskDepth].join(':'))`),
    [
      `${ids.parent}:0`, `${ids.childOne}:1`, `${ids.childTwo}:1`,
      `${ids.orphan}:0`, `${ids.standalone}:0`, `${ids.reportTask}:0`,
    ],
    'the loaded children hang under their verified parent, in page order'
  );
  // The children sit inside the parent's own `li`, not merely next to it.
  assert.equal(await run(`getComputedStyle(document.getElementById(${branchIn(rowById(ids.parent))}.getAttribute('aria-controls'))).display !== 'none'`), true,
    'the branch container is not shown');
  assert.equal(await run(`Boolean(document.getElementById(${branchIn(rowById(ids.parent))}.getAttribute('aria-controls'))?.querySelector('[data-task-id="${ids.childOne}"]'))`), true,
    'the first child is not nested inside its parent');
  // The parent's disclosure is a real button in its expanded state, and it reads as one to assistive technology.
  const parentBranch = branchIn(rowById(ids.parent));
  assert.equal(await run(`${parentBranch}.getAttribute('aria-expanded')`), 'true');
  assert.equal(await run(`document.getElementById(${parentBranch}.getAttribute('aria-controls'))?.dataset.taskChildren`), 'true');
  assert.match(await run(`${parentBranch}.getAttribute('aria-label')`), /^Collapse children of Prepare the release preview$/);
  // No row with children but no relation gets a disclosure: the standalone Task is a leaf.
  assert.equal(await run(`Boolean(${rowById(ids.standalone)}.querySelector('button[aria-expanded]'))`), false);

  // 2. Space collapses it: the children leave the document, the button says so, and the keyboard stays on the button.
  await keyActivate(parentBranch, ' ', 'Space', 32);
  await wait(`${parentBranch}.getAttribute('aria-expanded') === 'false'`, 'Space did not collapse the branch');
  await wait(`document.querySelector('[data-task-id="${ids.childOne}"]') === null`, 'a collapsed branch kept its children mounted');
  assert.equal(await run(`document.activeElement === ${parentBranch}`), true, 'collapsing moved the keyboard off its own control');

  // 3. Enter opens it again, and the children come back exactly once.
  await key('keyDown', 'Enter', 'Enter', 13);
  await key('keyUp', 'Enter', 'Enter', 13);
  await wait(`${parentBranch}.getAttribute('aria-expanded') === 'true'`, 'Enter did not expand the branch');
  await wait(`${activeRows}.length === 6`, 'expanding the branch did not restore both children');

  // 4. A refresh rebuilds every row from a fresh read, and the owner's own collapse survives it: the state lives in the
  //    panel, not in the row a poll replaces.
  await keyActivate(parentBranch, ' ', 'Space', 32);
  await wait(`${parentBranch}.getAttribute('aria-expanded') === 'false'`, 'Space did not collapse the branch again');
  const listsBefore = pod.reads.listPaths.length;
  await run(`[...document.querySelectorAll('#tasks-panel button')].find(button => button.textContent.trim() === 'Refresh').click()`);
  for (let attempt = 0; attempt < 200 && pod.reads.listPaths.length === listsBefore; attempt += 1) await sleep(25);
  assert.ok(pod.reads.listPaths.length > listsBefore, 'Refresh issued no list read');
  await wait(`${activeRows}.length === 4`, 'the refreshed list did not settle');
  assert.equal(await run(`${branchIn(rowById(ids.parent))}.getAttribute('aria-expanded')`), 'false',
    'a refresh reopened a branch the owner had collapsed');
  assert.equal(await run(`document.querySelector('[data-task-id="${ids.childTwo}"]') === null`), true);
  assert.deepEqual(security, []);
});

test('a parent outside the page is marked on its child and can be opened; a filtered parent stays as context', {
  timeout: 120_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const pod = fixture();
  const { run, wait, security } = await tasksPage(t, pod);

  // 1. The child whose parent the page does not carry: a marker with the verified title, a way to reach it, and no
  //    substitute parent row anywhere.
  const orphan = rowById(ids.orphan);
  assert.match(await run(`${orphan}.innerText`), /Parent not in this view/);
  assert.match(await run(`${orphan}.innerText`), /A parent outside this page/);
  assert.equal(await run(`[...${activeRows}].some(row => row.innerText.includes('A parent outside this page') && row !== ${orphan})`), false,
    'a placeholder row stood in for the absent parent');
  // The child is still a root, not attached to some other row.
  assert.equal(await run(`${orphan}.dataset.taskDepth`), '0');
  assert.equal(await run(`(() => {
    const button = [...${orphan}.querySelectorAll('button')].find(node => node.textContent.trim() === 'Show parent');
    return Boolean(button);
  })()`), true, 'the marker offers no way to reveal the parent');

  // 2. "Show parent" opens that exact Task by the verified id, which is the reveal - the row never invents one.
  await run(`[...${orphan}.querySelectorAll('button')].find(node => node.textContent.trim() === 'Show parent').click()`);
  await wait(`document.querySelector('#tasks-panel [data-task-heading]')?.textContent === 'A parent outside this page'`,
    'Show parent did not open the parent Task');
  assert.ok(pod.reads.details.includes(ids.awayParent), 'the detail was not read for the verified parent id');
  await run(`[...document.querySelectorAll('#tasks-panel button')].find(button => button.textContent.trim() === 'Back to tasks').click()`);
  await wait(`${activeRows}.length === 6`, 'Back did not return to the list');

  // 3. A filter that keeps a child but not its parent: the parent is shown as ancestor context, dashed and labelled, with
  //    the matching child under it - and only that child.
  await run(`(() => { const select = ${filterSelect('Status')}; select.value = 'queued'; select.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await wait(`${activeRows}.length === 2`, 'the queued filter did not narrow the list to the matching child and its parent');
  const context = rowById(ids.parent);
  assert.equal(await run(`${context}.dataset.taskContext`), 'ancestor');
  assert.match(await run(`${context}.innerText`), /ancestor/i, 'an ancestor row is not labelled');
  assert.equal(await run(`${context}.dataset.taskDepth`), '0');
  assert.equal(await run(`document.querySelector('[data-task-id="${ids.childTwo}"]').dataset.taskDepth`), '1',
    'the matching child is not shown under its ancestor');
  assert.equal(await run(`document.querySelector('[data-task-id="${ids.childTwo}"]').dataset.taskContext ?? null`), null,
    'the matching child is a match, not a context row');
  assert.equal(await run(`document.querySelector('[data-task-id="${ids.childOne}"]') === null`), true,
    'a child the filter dropped was injected under the ancestor');
  // The path is open and offers no inert control: a filter is narrowing the page.
  assert.equal(await run(`Boolean(${context}.querySelector('button[aria-expanded]'))`), false,
    'a filter-open path still offered a disclosure that could only stay open');
  assert.match(await run(`${context}.parentElement.querySelector('[data-task-children]').innerText`),
    /Only the children in this view are shown/,
    'the ancestor does not say that its other child is outside the view');

  // 4. Clearing the filter restores the list, and the ancestor label goes with it.
  await run(`(() => { const select = ${filterSelect('Status')}; select.value = 'all'; select.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await wait(`${activeRows}.length === 6`, 'clearing the filter did not restore the loaded page');
  assert.equal(await run(`${rowById(ids.parent)}.dataset.taskContext ?? null`), null, 'a cleared filter left a row labelled Ancestor');
  assert.deepEqual(security, []);
});

test('History nests a finished parent and marks the child whose parent stayed on the Active list', {
  timeout: 120_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const pod = fixture();
  const { run, wait, security } = await tasksPage(t, pod);

  await run(`${scopeButton('History')}.click()`);
  await wait(`${historyRows}.length === 3`, 'the History page did not load');

  // The finished parent and its finished child are both on this page, so the child hangs under it.
  assert.equal(await run(`${rowById(ids.historyChild)}.dataset.taskDepth`), '1');
  assert.equal(await run(`Boolean(document.getElementById(${branchIn(rowById(ids.historyParent))}.getAttribute('aria-controls'))?.querySelector('[data-task-id="${ids.historyChild}"]'))`), true,
    'the finished child is not nested inside its finished parent');
  // The other finished child's parent is running, so it is on Active, not here: the marker says exactly that.
  const orphan = rowById(ids.historyOrphan);
  assert.match(await run(`${orphan}.innerText`), /Parent not in this view/);
  assert.match(await run(`${orphan}.innerText`), /Prepare the release preview/);
  assert.equal(await run(`${orphan}.dataset.taskDepth`), '0');
  assert.deepEqual(security, []);
});

test('a report in the Task detail is a card with one Inbox link, and its inline review keeps the draft', {
  timeout: 120_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const pod = fixture();
  const { command, run, wait, type, security } = await tasksPage(t, pod);

  await run(`${titleIn(rowById(ids.reportTask))}.click()`);
  await wait(`Boolean(document.querySelector('#tasks-panel [data-report-card]'))`, 'the report card did not render');

  // 1. The card: the title, the kind, the state, when it was opened - and none of the body.
  const card = `document.querySelector('#tasks-panel [data-report-card]')`;
  assert.match(await run(`${card}.innerText`), /Compare the two checkout frames/);
  assert.match(await run(`${card}.innerText`), /Report/);
  assert.match(await run(`${card}.innerText`), /open/);
  assert.match(await run(`${card}.innerText`), /Opened/);
  assert.equal(await run(`Boolean(document.querySelector('#tasks-panel [data-inbox-body]'))`), false,
    'the report body was rendered inline before it was asked for');
  assert.deepEqual(pod.reads.bodies, [], 'a folded report card read its body anyway');

  // 2. The link names that exact item: `?inbox=task:<taskId>`.
  const link = `document.querySelector('#tasks-panel [data-inbox-link]')`;
  assert.equal(await run(`${link}.getAttribute('href')`), `?inbox=task:${ids.reportTask}`);
  assert.match(await run(`${link}.textContent`), /Open in Inbox/);

  // 3. Reading and reviewing it stays one press away, and that press is the one body read.
  const toggle = `[...document.querySelectorAll('#tasks-panel [data-report-card] button')]
    .find(button => button.textContent.trim() === 'Read and review it here')`;
  assert.equal(await run(`Boolean(${toggle})`), true, 'the card offers no way to read the report here');
  await run(`(${toggle}).click()`);
  await wait(`Boolean(document.querySelector('#tasks-panel [data-review-surface="detail"]'))`, 'the inline review did not open');
  await wait(`Boolean(document.querySelector('#tasks-panel [data-inbox-body]'))`, 'the report body did not load once asked for');
  assert.equal(pod.reads.bodies.length, 1, 'opening the report here read its body more than once');

  // 4. A note typed against the report survives folding and unfolding the card: the draft is the workspace's, not this
  //    disclosure's.
  await wait(`Boolean(document.querySelector('#tasks-panel [data-decision-bar] textarea'))`, 'the decision bar did not render');
  await type(`document.querySelector('#tasks-panel [data-decision-bar] textarea')`, 'Name the frame.');
  await run(`[...document.querySelectorAll('#tasks-panel [data-report-card] button')]
    .find(button => button.textContent.trim() === 'Hide the report text').click()`);
  await wait(`document.querySelector('#tasks-panel [data-review-surface]') === null`, 'folding the card kept the review mounted');
  assert.equal(await run(`document.querySelector('#tasks-panel [data-decision-bar] textarea') === null`), true);
  await run(`[...document.querySelectorAll('#tasks-panel [data-report-card] button')]
    .find(button => button.textContent.trim() === 'Read and review it here').click()`);
  await wait(`Boolean(document.querySelector('#tasks-panel [data-decision-bar] textarea'))`, 'the review did not reopen');
  assert.equal(await run(`document.querySelector('#tasks-panel [data-decision-bar] textarea').value`), 'Name the frame.',
    'folding the report lost the note the owner had typed');

  // 5. The phone: the card fits, its two controls keep a 44px target, and nothing scrolls sideways.
  await command('Emulation.setDeviceMetricsOverride', { width: 420, height: 900, deviceScaleFactor: 1, mobile: true });
  assert.ok(await run(`document.documentElement.scrollWidth <= innerWidth`), 'the phone report card overflows horizontally');
  for (const [label, target] of [['link', `document.querySelector('#tasks-panel [data-inbox-link]')`],
    ['review disclosure', `[...document.querySelectorAll('#tasks-panel [data-report-card] button')].find(button => button.textContent.trim() === 'Hide the report text')`]]) {
    const height = await run(`(${target}).getBoundingClientRect().height`);
    assert.ok(height >= 44, `the phone report ${label} target is shorter than 44px (${height}px)`);
  }
  // Back to the list on the phone: the branches are still nested, and the wider rows still fit.
  await run(`[...document.querySelectorAll('#tasks-panel button')].find(button => button.textContent.trim() === 'Back to tasks').click()`);
  await wait(`${activeRows}.length === 6`, 'the phone list did not come back');
  assert.ok(await run(`document.documentElement.scrollWidth <= innerWidth`), 'the phone list overflows horizontally');
  const branchHeight = await run(`${branchIn(rowById(ids.parent))}.getBoundingClientRect().height`);
  assert.ok(branchHeight >= 44, `the phone children disclosure is shorter than 44px (${branchHeight}px)`);
  assert.deepEqual(security, []);
});
