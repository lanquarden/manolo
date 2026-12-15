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

// The shared progress primitive on both surfaces, against the real built export and the real relay: one synthetic worker,
// serving the relay's own projection shapes, drives the Chat transcript and the Task detail through the three defects this
// slice fixes. Nothing here uses owner data or reaches a provider: the browser authenticates with the demo owner's own
// credentials on the fixture relay, and every frame is synthetic text written in this file.
//
//   - the last call finishes, the relay clears the round, and the next generation has not streamed yet: the line keeps the
//     finished round on both surfaces, and hands over to Thinking once. It never flips back to a bare "Running".
//   - the thinking tail is visible with its own label ("thinking · live, not in this transcript") and within the fixed budget,
//     and the transcript's live region does not announce it: the trace's own effective aria-live is off, inside a role=log.
//   - unfolding Execution (Task) and the line (Chat) scrolls the newest content to its end, leaves focus on the summary
//     the keyboard used, and never scrolls a pane that is closed, hidden (visibility: hidden) or skipped. A disclosure scrolls
//     the panes it owns: unfolding the line leaves a row's own output where the owner left it. A reader who scrolled the
//     reasoning keeps the place they chose, through both a nested toggle and the next delta.
//   - the narrow (420 px) layout keeps the line and the thinking text inside the viewport.
//
// Opt-in on MANOLO_NEXT_WORKSPACE_DIR, like the other built-export tests: building one needs the Next toolchain.
// Run it at the repository root with `MANOLO_NEXT_WORKSPACE_DIR=web/out node --test test/activity-surfaces.test.mjs`
// after `npm --prefix web run build` (see docs/workspace-updates.md for the same opt-in on the other browser suites).

const relayPath = fileURLToPath(new URL('../src/relay.mjs', import.meta.url));
const builtDir = process.env.MANOLO_NEXT_WORKSPACE_DIR;
const PASSWORD = 'p'.repeat(32);
const authorization = `Basic ${Buffer.from(`owner:${PASSWORD}`).toString('base64')}`;
const TASK_ID = 'a'.repeat(32);

// The newest reasoning the fixture streams, long enough that the primitive has to cap it and that the two-line block
// actually overflows. The marker is what the assertion reads: a tail, not a prefix.
const NEWEST = 'NEWEST-DELTA';
const LONG_THINKING = `${'The notes are in the working tree, so read the file and run the chat tests. '.repeat(150)}${NEWEST}`;

const readJson = (req) => new Promise((resolve) => {
  let body = '';
  req.setEncoding('utf8');
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    try { resolve(JSON.parse(body)); } catch { resolve({}); }
  });
});

// One synthetic worker answering the routes the relay proxies to it. Both surfaces read the same one, so the two tests
// below describe one pod.
function activityFixture() {
  const chat = { turnId: undefined, frame: { id: 'queued', reply: { status: 'pending', activity: 'queued' } } };
  const task = {
    id: TASK_ID,
    row: {
      id: TASK_ID, title: 'Summarise the build notes', status: 'running', scheduled: false,
      blueprint: { id: 'review' }, createdAt: '2026-01-01T08:00:00.000Z',
    },
    live: undefined,
    // The test sets these; the worker records every answer it gave, so a test can tell that the page has been served the
    // frame it is asserting on rather than still showing the one before it.
    frame: 'none',
  };
  const served = { chat: [], task: [] };
  function handler(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;
    let payload;
    const reply = () => {
      res.writeHead(payload ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload ?? { error: 'not_found' }));
    };
    if (req.headers['x-manolo-owner'] !== 'owner') return reply();
    if (path === '/v1/conversations') payload = { turns: [] };
    else if (path === '/v1/sessions') payload = { sessions: [] };
    else if (path === '/v1/tasks/events') payload = { events: [] };
    else if (path === '/v1/tasks') payload = { active: [task.row], history: [], blueprints: ['review'] };
    else if (/^\/v1\/turns\/[A-Za-z0-9_-]+$/.test(path) && req.method === 'PUT') {
      return readJson(req).then((body) => {
        chat.turnId = body.clientId ?? path.split('/').at(-1);
        served.chat.push(chat.frame.id);
        payload = chat.frame.reply;
        reply();
      });
    } else if (chat.turnId && path === `/v1/turns/${chat.turnId}` && req.method === 'GET') {
      served.chat.push(chat.frame.id);
      payload = chat.frame.reply;
    } else if (path === `/v1/tasks/${TASK_ID}`) {
      if (url.searchParams.get('details') === '1') payload = { entries: [] };
      else {
        served.task.push(task.frame);
        payload = {
          task: { ...task.row, input: 'Do the work.', items: [], progress: [] },
          transcript: [{ role: 'user', text: 'Do the work.' }],
          ...(task.live !== undefined && { live: task.live }),
        };
      }
    }
    return reply();
  }
  return { chat, task, served, handler };
}

// The relay the workspace is served from: the repository's own `src/relay.mjs`, with the export on disk and one synthetic
// agent behind it. Same fixture shape as the other Next-workspace browser tests; kept here so this file owns what it serves.
async function startRelay(t, { dir, workerRoute }) {
  const dataDir = await mkdtemp(join(tmpdir(), 'manolo-activity-relay-'));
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
    if (port) return { base: `http://127.0.0.1:${port}`, logs: () => logs };
    await sleep(25);
  }
  assert.fail(`Relay did not listen: ${logs}`);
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

const skip = !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export';

// One browser on the built workspace, with the owner's demo header installed as a request header (the relay's own auth).
async function openWorkspace(t, { base }) {
  const { command, run, security } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await command('Page.navigate', { url: `${base}/` });
  const wait = async (expression, label, tries = 240) => {
    for (let attempt = 0; attempt < tries; attempt++) {
      if (await run(expression)) return;
      await sleep(50);
    }
    const seen = await run(`(() => document.body.innerText.slice(-1200))()`).catch(() => '');
    assert.fail(`${label}; on screen: ${seen}`);
  };
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the workspace did not load');
  return { command, run, security, wait };
}

// The keyboard's own path to a disclosure: focus the summary, then Enter. Nothing here calls `click()` on a summary, so
// the focus assertions below are about the keyboard the owner actually uses.
async function key(command, type, name, code, virtualKeyCode) {
  await command('Input.dispatchKeyEvent', {
    type, key: name, code, windowsVirtualKeyCode: virtualKeyCode, nativeVirtualKeyCode: virtualKeyCode,
    ...(type === 'keyDown' && { text: name.length === 1 ? name : '\r' }),
  });
}

async function pressEnter(command) {
  await key(command, 'keyDown', 'Enter', 'Enter', 13);
  await key(command, 'keyUp', 'Enter', 'Enter', 13);
}

// The live region an element *effectively* belongs to, as a browser computes it: the nearest ancestor-or-self that sets
// aria-live wins, and a log or status role implies a polite region when none is set. Asserting only that the trace carries no
// aria-live attribute would pass while the Chat transcript's role="log" announced every delta.
const effectiveLive = (selector) => `(() => {
  let node = ${selector};
  while (node) {
    const live = node.getAttribute?.('aria-live');
    if (live) return live;
    const role = node.getAttribute?.('role');
    if (role === 'log' || role === 'status' || role === 'alert') return 'polite';
    node = node.parentElement;
  }
  return 'none';
})()`;

test('Chat keeps the finished round through the gap, then shows a labelled, bounded thinking tail', { timeout: 90_000, skip }, async (t) => {
  assert.ok(existsSync(join(builtDir, 'index.html')), `MANOLO_NEXT_WORKSPACE_DIR (${builtDir}) has no index.html; build web/out first`);
  const fixture = activityFixture();
  const { base } = await startRelay(t, { dir: builtDir, workerRoute: fixture.handler });
  const { command, run, security, wait } = await openWorkspace(t, { base });

  const line = `document.querySelector('#chat-panel [data-activity-line]')`;
  const summary = `${line}?.querySelector(':scope > summary')`;
  const label = `${line}?.dataset.activityLabel`;
  const summaryText = `${line}?.dataset.activitySummary`;
  const thinkingLabel = `${line}?.querySelector('[data-thinking-label]')`;
  const thinkingText = `${line}?.querySelector('[data-thinking-text]')`;

  await run(`document.querySelector('#chat-panel textarea').focus()`);
  await command('Input.insertText', { text: 'Summarise the build notes' });
  await run(`document.querySelector('#chat-panel button[type="submit"]').click()`);
  await wait(`(${label}) === 'Queued'`, 'the submitted turn did not start as queued');

  // 1. A finished round is on the line: its own word, and the call that finished last.
  const finished = {
    name: 'read', status: 'ok', args: JSON.stringify({ path: 'docs/local-development.md' }),
    // Long enough that the row's own output pane overflows: the unfold-to-the-end rule needs something to scroll.
    output: `${Array.from({ length: 120 }, (_, index) => `read line ${index + 1}`).join('\n')}\n`, durationMs: 90,
  };
  const shell = {
    name: 'shell', status: 'ok', args: JSON.stringify({ command: 'npm test' }),
    output: 'test one\ntest two\n', durationMs: 5_200,
  };
  fixture.chat.frame = {
    id: 'finished',
    reply: { status: 'pending', activity: 'running', live: { turns: 1, attempt: 0, tools: [finished, shell] } },
  };
  await wait(`(${label}) === 'Succeeded'`, 'the finished round did not reach the line');
  const finishedSummary = await run(summaryText);
  assert.match(finishedSummary, /shell/, 'the finished round must keep the call that finished last');

  // 2. The defect: the relay clears the round before the next generation streams. The line must keep exactly what it was
  //    showing - no bare "Running" - and the assertion waits until the page has been served the gap frame.
  fixture.chat.frame = { id: 'gap', reply: { status: 'pending', activity: 'running', live: { turns: 2, attempt: 0 } } };
  for (let attempt = 0; attempt < 120 && !fixture.served.chat.includes('gap'); attempt++) await sleep(50);
  assert.ok(fixture.served.chat.includes('gap'), 'the page never asked for the gap frame');
  await sleep(250);
  assert.equal(await run(label), 'Succeeded', 'the gap between a round and thinking fell back to a bare word');
  assert.equal(await run(summaryText), finishedSummary, 'the gap threw away the last tool result');
  assert.equal(await run(`${line}?.dataset.activityTone`), 'success');
  assert.equal(await run(`(${label}) !== 'Running'`), true);

  // 3. The first thinking delta is the one hand-over: Thinking, with the label that names what this transcript leaves out,
  //    and a tail within the budget.
  fixture.chat.frame = { id: 'thinking', reply: { status: 'pending', activity: 'running', live: { turns: 2, attempt: 0, thinking: LONG_THINKING } } };
  await wait(`(${label}) === 'Thinking'`, 'the thinking frame did not replace the finished round');
  const labelText = await run(`${thinkingLabel}?.textContent ?? ''`);
  assert.match(labelText, /thinking · live, not in this transcript/);
  // The reasoning is persisted (Pi Durable commits the generation's partial; the assistant entry keeps it). Only this
  // transcript leaves it out, and the label may claim exactly that and no more.
  assert.doesNotMatch(labelText, /not saved/);
  const shown = await run(`${thinkingText}?.textContent ?? ''`);
  assert.ok(shown.endsWith(NEWEST), 'the thinking tail must show the newest reasoning');
  // The budget is on the rendered text, the marker included.
  assert.ok(shown.length <= 4_000, `the thinking tail is ${shown.length} characters, over the fixed budget`);
  // The trace sits inside the transcript's role="log", which is implicitly polite; its own effective live region is off, so
  // the reasoning is not announced delta by delta - while it stays on screen and in the accessibility tree.
  assert.equal(await run(`Boolean(${thinkingText}.closest('[role="log"]'))`), true, 'the Chat transcript should still be a log');
  assert.equal(await run(effectiveLive(thinkingText)), 'off', 'the transcript would announce every reasoning delta');
  assert.equal(await run(`Boolean(${thinkingText}.closest('[aria-hidden="true"]'))`), false, 'the trace must stay reachable');

  // 4. Unfolding the line keeps focus on its summary, scrolls the thinking tail to its end, and leaves the row's own
  //    output alone: that pane is still collapsed, so it has no layout box and is not scrolled behind the owner's back.
  const row = `${line}.querySelector('[data-activity-row]')`;
  const rowSummary = `${row}.querySelector('summary')`;
  const output = `${row}.querySelector('[aria-label="Tool output"]')`;
  // A marked pane the browser can lay out but the owner cannot see. It has a box and an overflow, so only a real visibility
  // check keeps the unfold from writing to it - the default checkVisibility answers neither visibility nor content-visibility.
  await run(`(() => {
    const host = document.createElement('div');
    host.id = 'hidden-pane';
    host.setAttribute('data-scroll-end', '');
    host.style.cssText = 'position:absolute;top:0;left:0;width:40px;height:20px;overflow:auto;visibility:hidden';
    host.textContent = Array.from({ length: 40 }, (_, index) => 'hidden line ' + index).join('\\n');
    ${line}.appendChild(host);
    const box = host.getBoundingClientRect();
    return box.height > 0 && host.scrollHeight > host.clientHeight;
  })()`, true, 'the hidden pane needs a box to scroll for this check to mean anything');
  assert.equal(await run(`${line}?.open`), false, 'a live line starts folded');
  assert.equal(await run(`(${output}).checkVisibility()`), false, 'the row output starts collapsed');
  await run(`${summary}?.focus()`);
  await pressEnter(command);
  await wait(`${line}?.open === true`, 'Enter on the line did not unfold it');
  assert.equal(await run(`document.activeElement === ${summary}`), true, 'unfolding the line moved the keyboard');
  const end = await run(`(() => {
    const node = ${thinkingText};
    return { top: node.scrollTop, height: node.clientHeight, scroll: node.scrollHeight };
  })()`);
  assert.ok(end.scroll > end.height, 'the thinking tail has to overflow for the scroll to mean anything');
  assert.ok(end.top + end.height >= end.scroll - 1, `unfolding the line did not reach the end (${end.top}/${end.scroll})`);
  assert.equal(await run(`(${output}).scrollTop`), 0, 'unfolding the line scrolled a row pane that was still collapsed');
  assert.equal(await run(`document.querySelector('#hidden-pane').scrollTop`), 0, 'unfolding the line scrolled a pane the owner cannot see');

  // 5. The reader scrolls the reasoning back to its oldest text. A row opening inside the line is a nested disclosure: it
  //    must not run the line's own unfold rule over panes the reader is reading, and the next delta must not drag them back
  //    to the end either.
  await run(`(${thinkingText}).scrollTop = 0`);
  await sleep(150);
  await run(`(${rowSummary}).focus()`);
  await pressEnter(command);
  await wait(`(${row}).open === true`, 'Enter on a row did not unfold it');
  await sleep(150);
  assert.equal(await run(`document.activeElement === (${rowSummary})`), true, 'unfolding a row moved the keyboard');
  assert.equal(await run(`(${thinkingText}).scrollTop`), 0, 'a nested toggle re-scrolled the line the owner was reading');
  // The row's own output still opens at its end: the scoping removes the ancestor's write, not the row's.
  const outputEnd = await run(`(() => {
    const node = ${output};
    return { top: node.scrollTop, height: node.clientHeight, scroll: node.scrollHeight };
  })()`);
  assert.ok(outputEnd.scroll > outputEnd.height, 'the output has to overflow');
  assert.ok(outputEnd.top + outputEnd.height >= outputEnd.scroll - 1, 'the output did not open at its end');
  // A delta arrives while the reader is up there: the newest reasoning is not allowed to take their place.
  const stillNewest = `${LONG_THINKING} and one more sentence`;
  fixture.chat.frame = { id: 'thinking-again', reply: { status: 'pending', activity: 'running', live: { turns: 2, attempt: 0, thinking: stillNewest } } };
  await wait(`(${thinkingText})?.textContent.endsWith('one more sentence')`, 'the next reasoning delta never arrived');
  await sleep(150);
  assert.equal(await run(`(${thinkingText}).scrollTop`), 0, "a reasoning delta took back the reader's own scroll position");

  // 6. A disclosure scrolls the panes it owns, and only the ones the reader is not holding. The row's output is the row's,
  //    not the line's; and both panes are positions the reader chose in step 5, so unfolding the line around them moves
  //    neither - an unfold is not permission to overrule a reader.
  await run(`(${output}).scrollTop = 0`);
  await sleep(100);
  await run(`(${summary}).focus()`);
  await pressEnter(command);
  await wait(`${line}?.open === false`, 'Enter on the line did not fold it again');
  await pressEnter(command);
  await wait(`${line}?.open === true`, 'Enter on the line did not unfold it again');
  await sleep(250);
  assert.equal(await run(`(${output}).scrollTop`), 0, 'unfolding the line re-scrolled a pane the row owns');
  assert.equal(await run(`(${thinkingText}).scrollTop`), 0, 'unfolding the line took back the position the reader chose');
  // Scrolling back to the end is how the reader asks to follow again: the next delta then keeps the newest text in view.
  await run(`(() => { const node = ${thinkingText}; node.scrollTop = node.scrollHeight; return true; })()`);
  await sleep(150);
  const resumed = `${stillNewest} And the last line of the reasoning.`;
  fixture.chat.frame = { id: 'thinking-resumed', reply: { status: 'pending', activity: 'running', live: { turns: 2, attempt: 0, thinking: resumed } } };
  await wait(`(${thinkingText})?.textContent.endsWith('last line of the reasoning.')`, 'the resumed delta never arrived');
  await sleep(200);
  const followed = await run(`(() => {
    const node = ${thinkingText};
    return { top: node.scrollTop, height: node.clientHeight, scroll: node.scrollHeight };
  })()`);
  assert.ok(followed.top + followed.height >= followed.scroll - 1, `the trace did not follow the newest reasoning again (${followed.top}/${followed.scroll})`);

  // 7. The phone width: the line and the thinking text stay inside the viewport and the text wraps.
  await command('Emulation.setDeviceMetricsOverride', { width: 420, height: 900, deviceScaleFactor: 1, mobile: true });
  assert.equal(await run(`document.documentElement.scrollWidth <= innerWidth`), true, '420 px overflowed horizontally');
  assert.equal(await run(`(() => { const node = ${thinkingText}; return node.scrollWidth <= node.clientWidth + 1; })()`), true,
    'the thinking text widened its own block instead of wrapping');
  assert.deepEqual(security, []);
});

test('the Task detail shows the same line, keeps it through the gap, and unfolds Execution to its end without moving focus', { timeout: 90_000, skip }, async (t) => {
  assert.ok(existsSync(join(builtDir, 'index.html')), `MANOLO_NEXT_WORKSPACE_DIR (${builtDir}) has no index.html; build web/out first`);
  const fixture = activityFixture();
  const { base } = await startRelay(t, { dir: builtDir, workerRoute: fixture.handler });
  const { command, run, security, wait } = await openWorkspace(t, { base });

  // A running Task whose round has just finished: the projection the relay serves carries the calls, settled.
  fixture.task.frame = 'finished';
  fixture.task.live = {
    turns: 1,
    tools: [
      { name: 'read', status: 'ok', args: JSON.stringify({ path: 'docs/local-development.md' }), output: 'a\nb\nc\n', durationMs: 90 },
      { name: 'shell', status: 'ok', args: JSON.stringify({ command: 'npm test' }), output: 'test one\ntest two\n', durationMs: 5_200 },
    ],
  };
  await run(`document.querySelector('#tasks-tab').click()`);
  await wait(`document.querySelectorAll('#tasks-panel [aria-label="Active tasks"] [data-task-id]').length === 1`,
    'the running Task did not reach the list');
  await run(`document.querySelector('#tasks-panel [aria-label="Active tasks"] [data-task-id] button').click()`);
  await wait(`Boolean(document.querySelector('#tasks-panel details[data-execution]'))`, 'the Task detail did not open');

  const execution = `document.querySelector('#tasks-panel details[data-execution]')`;
  const executionSummary = `${execution}.querySelector(':scope > summary')`;
  const line = `${execution}.querySelector('[data-activity-line]')`;
  const label = `${line}?.dataset.activityLabel`;
  const summaryText = `${line}?.dataset.activitySummary`;
  const thinkingLabel = `${line}?.querySelector('[data-thinking-label]')`;
  const thinkingText = `${line}?.querySelector('[data-thinking-text]')`;

  // Unfold Execution with the keyboard; the live line is inside it.
  await run(`${executionSummary}.focus()`);
  await pressEnter(command);
  await wait(`${execution}.open === true`, 'Enter on Execution did not unfold it');
  assert.equal(await run(`document.activeElement === ${executionSummary}`), true, 'unfolding Execution moved the keyboard');
  await wait(`(${label}) === 'Succeeded'`, 'the Task line did not show the finished round');
  const finishedSummary = await run(summaryText);
  assert.match(finishedSummary, /shell/, 'the Task line must keep the call that finished last');

  // The gap: the next poll projects no live round at all. The line keeps the round - no bare "Running", no disappearance.
  fixture.task.frame = 'gap';
  fixture.task.live = undefined;
  for (let attempt = 0; attempt < 160 && !fixture.served.task.includes('gap'); attempt++) await sleep(50);
  assert.ok(fixture.served.task.includes('gap'), 'the detail poll never served the gap frame');
  await sleep(300);
  assert.equal(await run(label), 'Succeeded', 'the Task gap fell back to a bare word');
  assert.equal(await run(summaryText), finishedSummary, 'the Task gap threw away the last tool result');

  // Thinking: the same fold, the same label, the same fixed budget as Chat.
  fixture.task.frame = 'thinking';
  fixture.task.live = { turns: 2, attempt: 0, thinking: LONG_THINKING };
  await wait(`(${label}) === 'Thinking'`, 'the Task line did not show the live reasoning');
  const labelText = await run(`${thinkingLabel}?.textContent ?? ''`);
  assert.match(labelText, /thinking · live, not in this transcript/);
  assert.doesNotMatch(labelText, /not saved/);
  const shown = await run(`${thinkingText}?.textContent ?? ''`);
  assert.ok(shown.endsWith(NEWEST), 'the Task thinking tail must show the newest reasoning');
  assert.ok(shown.length <= 4_000, `the Task thinking tail is ${shown.length} characters, over the fixed budget`);
  // Execution has no log around it, so the trace must still not create one: its own effective live region is off.
  assert.equal(await run(effectiveLive(thinkingText)), 'off', 'the Task trace must not be announced delta by delta');
  assert.equal(await run(`Boolean(${thinkingText}.closest('[aria-hidden="true"]'))`), false, 'the Task trace must stay reachable');

  const opened = await run(`(() => {
    const node = ${thinkingText};
    return { top: node.scrollTop, height: node.clientHeight, scroll: node.scrollHeight };
  })()`);
  assert.ok(opened.scroll > opened.height, 'the thinking tail has to overflow for the scroll to mean anything');
  assert.ok(opened.top + opened.height >= opened.scroll - 1, `unfolding Execution did not reach the end (${opened.top}/${opened.scroll})`);
  // The line's own rows are still collapsed inside the unfolded pane, and their output panes were not scrolled.
  const row = `${line}.querySelector('[data-activity-row]')`;
  const output = `${row}.querySelector('[aria-label="Tool output"]')`;
  assert.equal(await run(`(${output}).checkVisibility()`), false, 'the row output starts collapsed');
  assert.equal(await run(`(${output}).scrollTop`), 0, 'unfolding Execution scrolled a collapsed row pane');

  // The decisive case: fold Execution again, then let the reasoning grow while the pane is closed. A closed pane has no
  // layout box, so nothing may move it to the new end; unfolding it is what reaches the end, and focus does not move with
  // the scroll.
  await run(`(${executionSummary}).focus()`);
  await pressEnter(command);
  await wait(`(${execution}).open === false`, 'Enter on Execution did not fold it again');
  const SECOND_NEWEST = 'SECOND-NEWEST-DELTA';
  fixture.task.frame = 'thinking-longer';
  fixture.task.live = {
    turns: 2,
    attempt: 0,
    // Both tails hit the character cap. Force extra lines: reflowing more prose can leave the
    // scroll height unchanged on a runner with different fonts, even when the scroll never moved.
    thinking: `${LONG_THINKING}\n${'Another line while closed.\n'.repeat(100)}${SECOND_NEWEST}`,
  };
  await wait(`(${thinkingText})?.textContent.endsWith(${JSON.stringify(SECOND_NEWEST)})`,
    'the closed pane never received the longer reasoning');
  const closed = await run(`(() => {
    const node = ${thinkingText};
    return { top: node.scrollTop, height: node.clientHeight, scroll: node.scrollHeight, visible: node.checkVisibility() };
  })()`);
  assert.equal(closed.visible, false, 'the folded pane still showed its live content');
  assert.ok(closed.scroll > opened.scroll, 'the closed pane fixture must grow beyond the old end');
  // Chrome lays a closed disclosure's content out even though it does not paint it, so the rule cannot be a size check
  // alone: the block must still be short of the *new* end. The proof that unfolding does the work is below - the reopened
  // pane is at the end of the longer reasoning, not at the old one it was left on.
  assert.ok(closed.top + closed.height < closed.scroll, 'a closed pane was scrolled to its new end');
  await run(`(${executionSummary}).focus()`);
  await pressEnter(command);
  await wait(`(${execution}).open === true`, 'Enter on Execution did not unfold it again');
  await sleep(150);
  assert.equal(await run(`document.activeElement === (${executionSummary})`), true, 'reopening Execution moved the keyboard');
  const reopened = await run(`(() => {
    const node = ${thinkingText};
    return { top: node.scrollTop, height: node.clientHeight, scroll: node.scrollHeight };
  })()`);
  assert.ok(reopened.top + reopened.height >= reopened.scroll - 1,
    `reopening Execution did not reach the newest reasoning (${reopened.top}/${reopened.scroll})`);

  // 420 px: the detail and its line stay inside the viewport.
  await command('Emulation.setDeviceMetricsOverride', { width: 420, height: 900, deviceScaleFactor: 1, mobile: true });
  assert.equal(await run(`document.documentElement.scrollWidth <= innerWidth`), true, '420 px overflowed horizontally');
  assert.equal(await run(`(${line}).getBoundingClientRect().right <= innerWidth`), true, 'the activity line ran off the phone');
  assert.equal(await run(`(() => { const node = ${thinkingText}; return node.scrollWidth <= node.clientWidth + 1; })()`), true,
    'the thinking text widened its own block instead of wrapping');
  assert.deepEqual(security, []);
});
