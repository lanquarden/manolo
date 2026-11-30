import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

const chromium = process.env.CHROMIUM_BIN ?? 'chromium';
const missingChromium = spawnSync(chromium, ['--version']).error?.code === 'ENOENT';

async function openBrowser(t) {
  const profile = await mkdtemp(join(tmpdir(), 'manolo-tasks-web-'));
  const child = spawn(chromium, [
    '--headless', '--no-sandbox', '--disable-dev-shm-usage', '--no-first-run',
    '--disable-background-networking', '--disable-component-update', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    `--user-data-dir=${profile}`, '--remote-debugging-pipe',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await closed;
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  let nextId = 0;
  let buffer = '';
  const awaiting = new Map();
  child.stdio[4].setEncoding('utf8').on('data', (chunk) => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\0')) !== -1) {
      const { id, result, error } = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      awaiting.get(id)?.(error ? new Error(error.message) : null, result);
      awaiting.delete(id);
    }
  });
  child.once('close', () => {
    for (const reply of awaiting.values()) reply(new Error('Chromium closed during CDP command'));
  });
  const send = (method, params, sessionId) => new Promise((resolve, reject) => {
    const id = ++nextId;
    awaiting.set(id, (error, result) => error ? reject(error) : resolve(result));
    child.stdio[3].write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
  });
  return async function openTab(url) {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const run = async (expression) => {
      const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
      assert.ok(!exceptionDetails, result?.description ?? 'page exception');
      return result.value;
    };
    await send('Page.navigate', { url }, sessionId);
    return { run, resize: (width, height) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, sessionId) };
  };
}

// A failing wait has to say what it saw: the next red run should make it obvious whether the page was still loading,
// had navigated elsewhere, or was simply showing another view. `document.body.innerText` is collapsed and sliced so the
// message stays one readable line.
async function pageState(run, lastError) {
  try {
    const seen = await run(`JSON.stringify({ readyState: document.readyState, url: location.href,
      text: (document.body?.innerText ?? '').replace(/\\s+/g, ' ').slice(0, 200) })`);
    return `page: ${seen}${lastError ? `\n  last error: ${lastError.message.split('\n')[0]}` : ''}`;
  } catch (error) {
    return `page: unavailable (${error.message.split('\n')[0]})`;
  }
}

async function waitFor(run, expression) {
  let lastError;
  for (let attempt = 0; attempt < 200; attempt++) {
    try {
      if (await run(expression)) return;
    } catch (error) {
      // An evaluation can land while the document is being replaced. Retry on the same or the new one.
      lastError = error;
    }
    await sleep(50);
  }
  assert.fail(`Browser did not reach: ${expression}\n  ${await pageState(run, lastError)}`);
}

const revision = 'a'.repeat(64);
const notBefore = new Date(Date.now() + 3_600_000).toISOString();
const active = [
  { id: '1'.repeat(32), title: 'Quarterly review', status: 'queued', scheduled: true, notBefore,
    createdAt: '2026-01-01T08:00:00.000Z', blueprint: { id: 'review', revision }, originTurnId: 'turn-1' },
  { id: '2'.repeat(32), title: 'Kitchen inventory', status: 'queued', scheduled: false,
    createdAt: '2026-01-01T09:00:00.000Z', originTurnId: 'turn-2' },
  { id: '3'.repeat(32), title: 'Draft the lease summary', status: 'running', scheduled: false,
    createdAt: '2026-01-01T10:00:00.000Z', blueprint: { id: 'review', revision }, originTurnId: 'turn-3',
    progress: 'Read three of five pages', blocked: 'The Task worktree is missing. Restore it; the Task will resume.' },
  { id: '4'.repeat(32), title: 'Pick a moving date', status: 'waiting', scheduled: false,
    createdAt: '2026-01-01T11:00:00.000Z', blueprint: { id: 'moving', revision }, originTurnId: 'turn-4',
    inboxItem: { id: 'b'.repeat(32), kind: 'question', prompt: 'Which weekday suits you?', status: 'open' } },
];
const history = [];
for (let index = 0; index < 30; index++) {
  history.push({
    id: (index + 16).toString(16).padStart(32, '0'),
    title: `Finished ${index}`,
    status: index % 3 === 0 ? 'failed' : index % 3 === 1 ? 'cancelled' : 'done',
    scheduled: false,
    createdAt: `2026-01-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`,
    blueprint: index % 2 === 0 ? { id: 'review', revision } : undefined,
    ...(index % 3 === 2 ? { outcome: `Outcome ${index}` } : {}),
    ...(index % 3 === 0 ? { failure: 'Something failed.' } : {}),
  });
}
history[1].abortPending = true;
history[2].title = 'Old report';
history[2].outcome = 'Sent the summary.';
history[2].status = 'done';
const events = [
  { taskId: '4'.repeat(32), kind: 'inbox', text: 'Task “Pick a moving date” is waiting for input: Which weekday suits you?', createdAt: '2026-01-01T11:01:00.000Z' },
  { taskId: history[2].id, kind: 'outcome', text: 'Task “Old report” finished.', createdAt: '2026-01-01T11:02:00.000Z' },
];
const responses = [];
const sentTurns = [];
const cancellations = [];
const listRequests = [];
const detailedRequests = [];

test('the Tasks view groups active work, filters and pages history, answers the newest Task item, shows durable notices, and sends a pasted image', {
  skip: missingChromium && 'chromium unavailable (set CHROMIUM_BIN)', timeout: 50_000,
}, async (t) => {
  const assets = new Map(await Promise.all([
    ['/', 'index.html', 'text/html'], ['/app.js', 'app.js', 'text/javascript'], ['/style.css', 'style.css', 'text/css'],
    // app.js imports the pending-turn record it keeps across a reload, so a harness that serves the shell has to serve it too.
    ['/pending-turn.mjs', 'pending-turn.mjs', 'text/javascript'],
    ['/theme.js', 'theme.js', 'text/javascript'],
  ].map(async ([path, file, type]) => [path, { type, body: await readFile(new URL(`../src/web/${file}`, import.meta.url)) }])));
  let historyPageGate;
  const server = createServer(async (req, res) => {
    const { url, method } = req;
    const json = (body, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    const asset = assets.get(url);
    if (asset) {
      res.writeHead(200, { 'content-type': asset.type, 'cache-control': 'no-store' });
      res.end(asset.body);
      return;
    }
    if (url === '/api/session') return json({ user: 'owner', agent: 'browser', via: 'cookie', browser: false });
    if (url === '/api/dashboard') return json({ history: [] });
    // One finished turn between the two Task events, so the timeline has something to interleave with.
    if (url === '/api/turns' && method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      sentTurns.push(JSON.parse(body));
      return json({ id: sentTurns.at(-1).id, status: 'done', text: 'Got the picture.' });
    }
    if (url === '/api/turns') {
      return json({ turns: [{ id: 'c'.repeat(32), text: 'Start the summary.', status: 'done', reply: 'On it.',
        createdAt: '2026-01-01T11:01:30.000Z' }] });
    }
    if (url === '/api/inbox') {
      return json({
        messages: [],
        taskItems: [{ id: 'b'.repeat(32), taskId: '4'.repeat(32), taskTitle: 'Pick a moving date', kind: 'question',
          prompt: 'Which weekday suits you?', createdAt: '2026-01-01T11:01:00.000Z' }],
      });
    }
    if (url === '/api/tasks/events') return json({ events });
    if (url.startsWith('/api/tasks?')) {
      const query = new URL(url, 'http://local.invalid').searchParams;
      listRequests.push(Object.fromEntries(query));
      const status = query.get('status') ?? 'history';
      const blueprint = query.get('blueprint') ?? '';
      const text = query.get('text') ?? '';
      const cursor = query.get('cursor');
      if (cursor && historyPageGate) await historyPageGate;
      const matches = row => (blueprint ? row.blueprint?.id === blueprint : true) &&
        (text ? `${row.title} ${row.progress ?? ''} ${row.outcome ?? ''}`.toLowerCase().includes(text.toLowerCase()) : true);
      const filtered = history.filter(row => (status === 'history' ? true : row.status === status) && matches(row));
      const page = cursor ? filtered.slice(Number(cursor)) : filtered;
      const rows = page.slice(0, 25);
      const next = Number(cursor ?? 0) + rows.length;
      return json({
        active,
        history: rows,
        ...(next < filtered.length && { historyCursor: String(next) }),
        blueprints: ['moving', 'review'],
      });
    }
    const respond = /^\/api\/tasks\/([0-9a-f]{32})\/inbox\/([0-9a-f]{32})\/respond$/.exec(url);
    if (respond && method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      responses.push({ taskId: respond[1], itemId: respond[2], body: JSON.parse(body), headers: req.headers });
      return json({ itemId: respond[2], taskId: respond[1], status: 'answered', taskStatus: 'queued' });
    }
    const cancel = /^\/api\/tasks\/([0-9a-f]{32})\/cancel$/.exec(url);
    if (cancel && method === 'POST') {
      cancellations.push({ taskId: cancel[1], headers: req.headers });
      const task = active.find(row => row.id === cancel[1]);
      task.status = 'cancelled';
      task.abortPending = true;
      delete task.progress;
      active.splice(active.indexOf(task), 1);
      history.unshift(task);
      return json(task);
    }
    const detail = /^\/api\/tasks\/([0-9a-f]{32})(\?details=1)?$/.exec(url);
    if (detail && method === 'GET') {
      if (detail[2]) {
        detailedRequests.push(detail[1]);
        return json({ entries: [{ role: 'assistant', text: 'Checked the dates.', tools: [
          { name: 'bash', status: 'ok', args: '{"command":"date"}', output: '<b>Tuesday</b>', durationMs: 12 },
        ] }] });
      }
      const task = [...active, ...history].find(row => row.id === detail[1]);
      if (!task) return json({}, 404);
      const items = task.id === '4'.repeat(32)
        ? [
          { id: 'b'.repeat(32), kind: 'question', prompt: 'Which weekday suits you?', status: 'open', createdAt: '2026-01-01T11:05:00.000Z' },
          { id: 'a'.repeat(32), kind: 'question', prompt: 'Which month?', status: 'answered', response: 'May', createdAt: '2026-01-01T11:01:00.000Z' },
        ]
        : task.inboxItem ? [{ ...task.inboxItem, createdAt: '2026-01-01T11:01:00.000Z' }] : [];
      return json({
        task: { ...task, input: 'Do the work.', items,
          activeItem: items.find(item => item.status === 'open') ?? items[0],
          progress: task.progress ? [{ note: task.progress, at: '2026-01-01T10:05:00.000Z' }] : [] },
        transcript: [{ role: 'user', text: 'Do the work.' }],
      });
    }
    if (url.startsWith('/api/runtimes') || url.startsWith('/api/mcp') || url.startsWith('/api/capabilities')) return json({}, 404);
    return json({}, 404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${server.address().port}/`;
  const openTab = await openBrowser(t);
  const { run } = await openTab(url);
  await waitFor(run, `document.querySelector('#session-user')?.dataset.state === 'signed-in'`);
  await waitFor(run, `document.querySelectorAll('#chat-log > .task-notice').length === 2 && document.querySelectorAll('#chat-log > .chat-turn').length === 1`);

  // 1. A durable Task notice takes its place in the conversation by time, with a way into the Task, not a synthetic
  // user turn and not a strip above the composer.
  assert.deepEqual(await run(`[...document.querySelectorAll('#chat-log > li')].map(node => node.classList.contains('task-notice') ? 'notice' : 'turn')`),
    ['notice', 'turn', 'notice']);
  assert.deepEqual(await run(`[...document.querySelectorAll('#chat-log > .task-notice .plain-text')].map(node => node.textContent)`), [
    'Task “Pick a moving date” is waiting for input: Which weekday suits you?',
    'Task “Old report” finished.',
  ]);
  assert.deepEqual(await run(`[...document.querySelectorAll('#chat-log > .task-notice time')].map(time => time.getAttribute('datetime'))`),
    ['2026-01-01T11:01:00.000Z', '2026-01-01T11:02:00.000Z']);

  // 2. The Tasks tab: active groups, then blueprint groups, then titles.
  await run(`document.getElementById('tasks-tab').click()`);
  await waitFor(run, `document.querySelectorAll('#task-tree .task-group').length === 4`);
  assert.deepEqual(await run(`[...document.querySelectorAll('#task-tree .task-group > h2 > span:first-child')].map(node => node.textContent)`),
    ['Scheduled', 'Queued', 'Running', 'Waiting for input']);
  assert.deepEqual(await run(`[...document.querySelectorAll('#task-tree .task-group')].map(group => [group.dataset.group,
    [...group.querySelectorAll('.task-blueprint > h3')].map(node => node.textContent),
    [...group.querySelectorAll('.task-link')].map(node => node.textContent)])`), [
    ['scheduled', ['review'], ['Quarterly review']],
    ['queued', ['No blueprint'], ['Kitchen inventory']],
    ['running', ['review'], ['Draft the lease summary']],
    ['waiting', ['moving'], ['Pick a moving date']],
  ]);
  assert.ok(await run(`document.querySelector('.task-group[data-group="running"] .task-link').closest('li').textContent.includes('Read three of five pages')`));
  // A recoverable block is visible in the active list, not only in an event transcript.
  assert.ok(await run(`document.querySelector('.task-group[data-group="running"] .task-link').closest('li').textContent.includes('Blocked: The Task worktree is missing. Restore it; the Task will resume.')`));
  assert.ok(await run(`document.querySelector('.task-group[data-group="waiting"] .task-link').closest('li').textContent.includes('Waiting for your answer')`));

  // 3. History is the first terminal page and pages server-side.
  await waitFor(run, `document.querySelectorAll('#task-history .task-link').length === 25`);
  assert.equal(await run(`document.querySelector('#task-history-more').hidden`), false);
  assert.deepEqual(listRequests.at(-1), { status: 'history' });
  const runningLink = `document.querySelector('.task-group[data-group="running"] .task-link')`;
  await run(`window.focusedTaskLink = ${runningLink}; window.focusedTaskLink.focus()`);
  let releasePage;
  historyPageGate = new Promise(resolve => { releasePage = resolve; });
  const beforePaging = listRequests.length;
  try {
    await run(`document.getElementById('task-history-more').click()`);
    await sleep(4200); // Hold the page through the four-second poll deadline.
    assert.deepEqual(listRequests.slice(beforePaging), [{ status: 'history', cursor: '25' }]);
  } finally {
    releasePage();
    historyPageGate = undefined;
  }
  await waitFor(run, `document.querySelectorAll('#task-history .task-link').length === 30`);
  assert.equal(await run(`document.querySelector('#task-history-more').hidden`), true);
  assert.equal(listRequests.at(-1).cursor, '25', 'the next page is requested by cursor');
  assert.ok(await run(`document.activeElement === window.focusedTaskLink && document.activeElement === ${runningLink}`));
  const beforePoll = listRequests.length;
  active.find(row => row.status === 'running').progress = 'New milestone from background refresh';
  history[1].abortPending = false;
  history[1].stopConfirmedAt = '2026-01-02T00:01:00.000Z';
  await waitFor(run, `document.querySelector('#task-tree').textContent.includes('New milestone from background refresh')`);
  assert.ok(await run(`document.activeElement !== window.focusedTaskLink && document.activeElement === ${runningLink}`));
  assert.ok(await run(`document.querySelector('#task-history').textContent.includes('Worker stopped')`));
  assert.ok(listRequests.length > beforePoll);
  assert.equal(await run(`document.querySelectorAll('#task-history .task-link').length`), 30, 'an active poll keeps loaded History pages');
  assert.equal(await run(`document.querySelector('#task-history-more').hidden`), true);

  // 4. Filters are applied by the relay, not by hiding rows in the browser.
  await run(`document.querySelector('#task-filter-status').value = 'failed'; document.querySelector('#task-filter-status').dispatchEvent(new Event('change'))`);
  await waitFor(run, `document.querySelectorAll('#task-history .task-link').length === 10`);
  assert.equal(listRequests.at(-1).status, 'failed');
  await run(`document.querySelector('#task-filter-status').value = 'history'; document.querySelector('#task-filter-status').dispatchEvent(new Event('change'))`);
  await waitFor(run, `document.querySelectorAll('#task-history .task-link').length === 25`);
  await run(`document.querySelector('#task-filter-blueprint').value = 'review'; document.querySelector('#task-filter-blueprint').dispatchEvent(new Event('change'))`);
  await waitFor(run, `document.querySelectorAll('#task-history .task-link').length === 15`);
  assert.equal(listRequests.at(-1).blueprint, 'review');
  await run(`document.querySelector('#task-filter-blueprint').value = ''; document.querySelector('#task-filter-blueprint').dispatchEvent(new Event('change'))`);
  await waitFor(run, `document.querySelectorAll('#task-history .task-link').length === 25`);
  await run(`document.querySelector('#task-filter-text').value = 'Finished 7'; document.querySelector('#task-filter-text').dispatchEvent(new Event('input'))`);
  await waitFor(run, `document.querySelectorAll('#task-history .task-link').length === 1`);
  assert.equal(listRequests.at(-1).text, 'Finished 7');
  await run(`document.querySelector('#task-filter-text').value = ''; document.querySelector('#task-filter-text').dispatchEvent(new Event('input'))`);
  await waitFor(run, `document.querySelectorAll('#task-history .task-link').length === 25`);

  // 5. A waiting Task's detail answers the newest open item, not the oldest one.
  await run(`document.querySelector('.task-group[data-group="waiting"] .task-link').click()`);
  await waitFor(run, `document.getElementById('task-detail').hidden === false && document.getElementById('task-detail-inbox-body').textContent.includes('Which weekday suits you?')`);
  assert.equal(await run(`document.getElementById('task-detail-title').textContent`), 'Pick a moving date');
  assert.equal(await run(`document.activeElement.id`), 'task-detail-title');
  assert.ok(await run(`document.getElementById('task-detail-meta').textContent.includes('Blueprint: moving')`));
  assert.equal(await run(`document.getElementById('task-transcript-details').hidden`), true);
  assert.match(await run(`document.getElementById('task-transcript').textContent`), /Do the work/);
  assert.deepEqual(detailedRequests, []);
  await run(`document.getElementById('task-transcript-toggle').click()`);
  await waitFor(run, `document.querySelector('#task-transcript-entries details.chat-tool')`);
  assert.deepEqual(detailedRequests, ['4'.repeat(32)]);
  assert.equal(await run(`document.getElementById('task-transcript-toggle').getAttribute('aria-expanded')`), 'true');
  assert.equal(await run(`document.querySelector('#task-transcript-entries details.chat-tool').open`), false);
  await run(`document.querySelector('#task-transcript-entries details summary').click()`);
  assert.equal(await run(`document.querySelector('#task-transcript-entries .tool-output').textContent`), '<b>Tuesday</b>');
  assert.equal(await run(`document.querySelector('#task-transcript-entries .tool-output b') === null`), true);
  await run(`document.getElementById('task-transcript-toggle').click()`);
  assert.equal(await run(`document.getElementById('task-transcript-details').hidden`), true);
  await run(`document.querySelector('#task-detail-inbox-form textarea').value = 'Tuesday'`);
  await run(`document.querySelector('#task-detail-inbox-form form').requestSubmit()`);
  await waitFor(run, `document.getElementById('task-detail-status').textContent.includes('Answer sent')`);
  assert.equal(responses.length, 1);
  assert.equal(responses[0].taskId, '4'.repeat(32));
  assert.equal(responses[0].itemId, 'b'.repeat(32), 'the newest open item is answered');
  assert.deepEqual(responses[0].body, { answer: 'Tuesday' });
  assert.equal(responses[0].headers['x-manolo-request'], '1');

  // 6. Cancelling from the detail reports the ledger cancellation and an unconfirmed worker stop.
  await run(`document.getElementById('back-to-tasks').click()`);
  await waitFor(run, `document.getElementById('tasks-list-view').hidden === false`);
  assert.equal(await run(`document.activeElement.id`), 'refresh-tasks');
  await run(`${runningLink}.click()`);
  await waitFor(run, `document.getElementById('cancel-task').hidden === false`);
  assert.equal(await run(`document.querySelector('#task-progress time').dateTime`), '2026-01-01T10:05:00.000Z');
  await run(`document.getElementById('cancel-task').click()`);
  await waitFor(run, `document.getElementById('task-detail-status').textContent.includes('worker stop is not confirmed')`);
  assert.ok(await run(`document.getElementById('task-detail-meta').textContent.includes('Blocked: The Task worktree is missing. Restore it; the Task will resume.')`),
    'the Task detail repeats the recoverable block reason');
  assert.deepEqual(cancellations.map(entry => entry.taskId), ['3'.repeat(32)]);
  assert.equal(cancellations[0].headers['x-manolo-request'], '1');
  await waitFor(run, `document.getElementById('task-detail-meta').textContent.includes('Worker stop not confirmed yet')`);

  // 7. The Inbox tab lists the same Task item and answers it from there.
  await run(`document.getElementById('inbox-tab').click()`);
  await waitFor(run, `document.querySelectorAll('#inbox-tasks .inbox-question').length === 1`);
  assert.ok(await run(`document.getElementById('inbox-tasks').textContent.includes('Pick a moving date')`));
  assert.ok(await run(`document.getElementById('inbox-tasks').textContent.includes('Which weekday suits you?')`));
  await run(`document.querySelector('#inbox-tasks textarea').value = 'Wednesday'`);
  await run(`document.querySelector('#inbox-tasks form').requestSubmit()`);
  await waitFor(run, `document.querySelectorAll('#inbox-tasks .inbox-question').length === 1 && document.querySelector('#inbox-tasks .question-state[role="status"]')?.textContent.includes('Answer sent')`);
  assert.equal(responses.length, 2);
  assert.deepEqual(responses[1].body, { answer: 'Wednesday' });

  // 8. A notice opens its Task even when it is not on the loaded History page.
  await run(`document.getElementById('chat-tab').click()`);
  await run(`[...document.querySelectorAll('#chat-log > .task-notice button')].at(-1).click()`);
  await waitFor(run, `document.getElementById('tasks-panel').hidden === false && document.getElementById('task-detail-title').textContent === 'Old report'`);
  await waitFor(run, `document.getElementById('task-detail-meta').textContent.includes('Outcome: Sent the summary.')`);
  assert.equal(await run(`document.getElementById('cancel-task').hidden`), true);

  // 9. A pasted image becomes a chip in the composer, and the turn it is sent with carries the bytes. The paste is a
  // real ClipboardEvent over a DataTransfer, which is the shape the composer listens for, not a call into its handler.
  await run(`document.getElementById('chat-tab').click()`);
  const claimed = await run(`(() => {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const bytes = Uint8Array.from(atob(png), character => character.charCodeAt(0));
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], 'tiny.png', { type: 'image/png' }));
    const paste = new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true });
    document.getElementById('chat-text').dispatchEvent(paste);
    return paste.defaultPrevented;
  })()`);
  assert.equal(claimed, true, 'the composer takes the pasted image instead of letting it into the textarea');
  await waitFor(run, `document.querySelectorAll('#chat-attachments .chat-attachment').length === 1`);
  assert.equal(await run(`document.getElementById('chat-attachments').hidden`), false);
  assert.equal(await run(`document.querySelector('#chat-attachments .chat-attachment img').src.startsWith('data:image/png;base64,')`), true);
  assert.equal(await run(`document.querySelector('#chat-attachments .chat-attachment-name').textContent`), 'tiny.png');
  await run(`document.getElementById('chat-text').value = 'Look at this'`);
  await run(`document.getElementById('chat-form').requestSubmit()`);
  await waitFor(run, `document.getElementById('chat-log').textContent.includes('Got the picture.')`);
  assert.equal(sentTurns.length, 1);
  assert.equal(sentTurns[0].text, 'Look at this');
  assert.equal(sentTurns[0].images?.length, 1, 'the request body carries the pasted image');
  assert.equal(sentTurns[0].images[0].mimeType, 'image/png');
  assert.equal(Buffer.from(sentTurns[0].images[0].data, 'base64').subarray(1, 4).toString(), 'PNG');
  assert.equal(await run(`document.querySelectorAll('#chat-attachments .chat-attachment').length`), 0, 'the chip is cleared once sent');
  assert.equal(await run(`document.querySelector('#chat-log .chat-prompt-images img').src.startsWith('data:image/png;base64,')`), true,
    'the sent turn previews the bytes this page still holds');
});
