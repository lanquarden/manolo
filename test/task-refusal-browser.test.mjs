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

// One retained refusal, in a real browser against the built export and the real relay. The Task detail's Execution pane is
// the authorized read, and this file is the claim about what a person can see there:
//
//   - a refused call carries its retained facts - code, rule, measured values and the bounded moves that remain - as text
//     only: no control, no link and no action the browser could take for the model that was refused;
//   - the model's JSON, and the diagnostic that repeated it, are not on the page;
//   - a row whose `refusal` is not exactly one `src/refusals.mjs` contract (another build's field, an untyped action,
//     nonsense) is dropped by the relay and shown as the failed call it was, never as half a refusal;
//   - the same read without the owner's session is the relay's 401 and carries no facts.
//
// Opt-in on MANOLO_NEXT_WORKSPACE_DIR, like the other production-export checks: building one needs the Next toolchain.

const relayPath = fileURLToPath(new URL('../src/relay.mjs', import.meta.url));
const builtDir = process.env.MANOLO_NEXT_WORKSPACE_DIR;
const PASSWORD = 'p'.repeat(32);
const authorization = `Basic ${Buffer.from(`owner:${PASSWORD}`).toString('base64')}`;
const TASK_ID = 'a'.repeat(32);
const MARK = 'K7BROWSERREFUSAL';

// The contract the worker would have projected, and a row that only looks like one.
const facts = {
  code: 'invalid_arguments',
  rule: 'create_task.arguments',
  parameters: ['title'],
  faults: [{ code: 'not_text', parameter: 'title', error: 'title must be plain text.' }],
  observed: { titleShape: 'object', titleLength: 3 },
  passes: ['task'],
  actions: [{ type: 'retry', parameters: ['title'] }, { type: 'inspect', target: 'create_task' }],
  error: 'title must be plain text.',
};
const forged = {
  code: 'INVALID', rule: 'not a rule', parameters: 'title', faults: [{ code: 'x', error: `A ${MARK} fault.` }],
  observed: { title: { nested: MARK } }, passes: [], actions: [{ type: 'grant_admin' }], error: `A ${MARK} sentence.`,
};
// The wait and post-yield boundaries now return their refusals through the same producer helper, so the relay's
// tool-to-rule binding is exercised for them too, not only for create_task.
const waitFacts = {
  code: 'wait_round_shared', rule: 'wait_for_children.round', parameters: [],
  faults: [{ code: 'round_shared', error: 'wait_for_children must be the only tool call of this round for this Task.' }],
  observed: { roundCalls: 2 }, passes: [], actions: [{ type: 'retry' }],
  error: 'wait_for_children must be the only tool call of this round for this Task.',
};
const yieldFacts = {
  code: 'execution_yielded', rule: 'report_progress.yield', parameters: [],
  faults: [{ code: 'already_yielded', error: 'This execution already yielded; no progress was recorded.' }],
  observed: {}, passes: ['note'], actions: [],
  error: 'This execution already yielded; no progress was recorded.',
};

function fixture() {
  const row = {
    id: TASK_ID, title: 'Fix the build notes', status: 'failed', scheduled: false, createdAt: '2026-01-01T08:00:00.000Z',
  };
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
    else if (url.pathname === '/v1/tasks') payload = { active: [], history: [row], blueprints: ['general'] };
    else if (url.pathname === `/v1/tasks/${TASK_ID}`) {
      if (url.searchParams.get('details') === '1') {
        payload = {
          truncated: false,
          entries: [
            { entryId: 7, role: 'user', text: 'Fix the build notes' },
            {
              entryId: 8, role: 'assistant', text: '',
              tools: [
                // The worker's own projection: the facts, the call's timing, and no copy of the persisted text.
                { name: 'create_task', status: 'error', args: JSON.stringify({ title: 'Notes' }), durationMs: 12, refusal: facts },
                // A whole contract on the wrong call: `read` raises no `create_task` rule, so the relay drops it and the
                // failed call keeps its own text.
                { name: 'read', status: 'error', output: 'file notes.json is not readable.', refusal: facts },
                // Not a contract at all: dropped too, and the failed call as it was.
                { name: 'create_task', status: 'error', output: `<harness>\n[error] ${MARK} raw\n</harness>`, refusal: forged },
                // The two returned producer refusals this slice converts: a wait round and a post-yield progress denial.
                { name: 'wait_for_children', status: 'error', args: '{}', durationMs: 3, refusal: waitFacts },
                { name: 'report_progress', status: 'error', args: JSON.stringify({ note: 'a note' }), durationMs: 2, refusal: yieldFacts },
              ],
            },
          ],
        };
      } else {
        payload = { task: { ...row, input: 'Fix the build notes', items: [], progress: [] }, transcript: [] };
      }
    }
    return reply();
  }
  return { handler };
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
  const dataDir = await mkdtemp(join(tmpdir(), 'manolo-refusal-relay-'));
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

const skip = !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export';

test('a retained refusal is shown as typed facts in the Task detail, and nothing that is not one is shown at all', { timeout: 90_000, skip }, async (t) => {
  assert.ok(existsSync(join(builtDir, 'index.html')), `MANOLO_NEXT_WORKSPACE_DIR (${builtDir}) has no index.html; build web/out first`);
  const { base } = await startRelay(t, { dir: builtDir, workerRoute: fixture().handler });

  // The read the pane makes is authorized by the owner's session. The same path without one is the relay's own refusal, and
  // carries none of the facts.
  const anonymous = await fetch(`${base}/api/tasks/${TASK_ID}?details=1`);
  assert.equal(anonymous.status, 401, await anonymous.clone().text());
  const denied = await anonymous.text();
  assert.equal(denied.includes('invalid_arguments'), false);
  const authorized = await fetch(`${base}/api/tasks/${TASK_ID}?details=1`, { headers: { authorization } });
  assert.equal(authorized.status, 200);
  const served = await authorized.json();
  const rows = served.entries.flatMap((entry) => entry.tools ?? []);
  assert.deepEqual(rows[0].refusal, facts, 'the relay forwards a whole contract unchanged');
  assert.equal(rows[0].output, undefined);
  assert.equal(rows[1].refusal, undefined, 'the relay drops a contract bound to another tool');
  assert.equal(rows[1].output, 'file notes.json is not readable.', 'the failed read keeps its own error');
  assert.equal(rows[2].refusal, undefined, 'the relay drops a refusal that is not one of ours');
  assert.match(rows[2].output, /K7BROWSERREFUSAL raw/, 'the failed call keeps the text it had');
  assert.deepEqual(rows[3].refusal, waitFacts, 'the wait rule is bound in the producer table the relay sees');
  assert.deepEqual(rows[4].refusal, yieldFacts, 'the post-yield rule is bound too');

  const { command, run } = await workspaceChromium(t);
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
  await run(`document.querySelector('#tasks-tab').click()`);
  // A finished Task is History's, not Active's: the row is read the way the panel already reads it.
  await run(`[...document.querySelectorAll('#tasks-panel [aria-label="Task scope"] button')].find(button => button.textContent.trim() === 'History').click()`);
  await wait(`Boolean(document.querySelector('#tasks-panel [data-task-id="${TASK_ID}"]'))`, 'the Task row did not render');
  await run(`document.querySelector('#tasks-panel [data-task-id="${TASK_ID}"] [data-task-title]').click()`);
  await wait(`Boolean(document.querySelector('#tasks-panel [data-execution]'))`, 'the Task detail did not render');

  // Unfold Execution, then the round, then the refused card. Every step is the owner's own disclosure.
  const execution = `document.querySelector('#tasks-panel [data-execution]')`;
  await run(`${execution}.open = true; ${execution}.dispatchEvent(new Event('toggle'))`);
  await wait(`Boolean(${execution}.querySelector('[data-status="error"]'))`, 'the retained transcript did not render');
  const cards = `[...${execution}.querySelectorAll('details[data-status="error"]')]`;
  assert.equal(await run(`(${cards}).length`), 5, 'all five failed calls are still shown');
  // Unfold the round and the two cards inside it: a closed disclosure renders no text, and this is the pane an owner opens.
  await run(`[...${execution}.querySelectorAll('details')].forEach(node => { node.open = true; })`);
  await wait(`(${cards})[0].getClientRects().length > 0`, 'the refused card did not unfold');

  // The first is a refusal: its sentence, code, rule, measured values and the moves that remain, as text.
  const refusal = `${cards}[0].querySelector('[aria-label="Refusal"]')`;
  await wait(`Boolean(${refusal})`, 'the retained refusal did not render');
  const text = await run(`${refusal}.innerText`);
  assert.match(text, /title must be plain text\./);
  assert.match(text, /invalid_arguments/);
  assert.match(text, /create_task\.arguments/);
  assert.match(text, /titleShape: object/);
  assert.match(text, /Retry the call, correcting title\./);
  assert.match(text, /Read the description of create_task\./);
  // Noninteractive: an owner reads the caller's options, and no control acts on them.
  assert.equal(await run(`(${refusal}).querySelectorAll('button, a, input, select, textarea').length`), 0,
    'a refusal offers facts, never a control');
  // The model's JSON, and the diagnostic that repeated it, are not on the page.
  assert.equal(await run(`document.body.innerText.includes('"code":')`), false, 'the persisted contract JSON is not rendered');
  assert.equal(await run(`(${refusal}).innerText.includes('<harness>')`), false, 'the refusal card never shows the harness block');

  // The second is a whole contract on the wrong call, and the third is not a contract at all: neither is rendered as facts,
  // and each keeps the failed call it was.
  assert.equal(await run(`Boolean(${cards}[1].querySelector('[aria-label="Refusal"]'))`), false,
    'a contract bound to another tool is not rendered as this call’s refusal');
  assert.match(await run(`(${cards}[1]).innerText`), /file notes\.json is not readable\./);
  assert.equal(await run(`Boolean(${cards}[2].querySelector('[aria-label="Refusal"]'))`), false,
    'a row that is not one of our refusals is never half-rendered');
  assert.match(await run(`(${cards}[2]).innerText`), /K7BROWSERREFUSAL raw/);

  // The wait and post-yield rows are the returned producer path this slice adds: the relay forwards the whole contract and
  // the pane renders the same typed facts, with no control.
  const waitRefusal = `${cards}[3].querySelector('[aria-label="Refusal"]')`;
  await wait(`Boolean(${waitRefusal})`, 'the retained wait refusal did not render');
  const waitText = await run(`${waitRefusal}.innerText`);
  assert.match(waitText, /wait_round_shared/);
  assert.match(waitText, /wait_for_children\.round/);
  assert.match(waitText, /roundCalls: 2/);
  assert.match(waitText, /Retry the call\./);
  assert.equal(await run(`(${waitRefusal}).querySelectorAll('button, a, input, select, textarea').length`), 0);
  const yieldRefusal = `${cards}[4].querySelector('[aria-label="Refusal"]')`;
  await wait(`Boolean(${yieldRefusal})`, 'the retained post-yield refusal did not render');
  const yieldText = await run(`${yieldRefusal}.innerText`);
  assert.match(yieldText, /execution_yielded/);
  assert.match(yieldText, /report_progress\.yield/);
  assert.match(yieldText, /This execution already yielded; no progress was recorded\./);
  assert.equal(await run(`(${yieldRefusal}).querySelectorAll('button, a, input, select, textarea').length`), 0);
});
