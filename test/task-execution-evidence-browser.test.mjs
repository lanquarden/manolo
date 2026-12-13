import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { RELAY_ENV, workerEnv } from '../fixtures/admission.mjs';
import { workspaceChromium } from '../fixtures/workspace-chromium.mjs';
import { EVAL_EVIDENCE_SCHEMA, recordBehavioralEvaluation } from '../src/eval-evidence.mjs';
import { openTaskStore } from '../src/task-store.mjs';

// #104/#90's owner-visible prompt evidence, end to end: the real worker that composed and dispatched the requests, the real
// relay that re-projects the answer, and the built Next export a person actually opens. This is the claim the unit and
// projection tests cannot make - that the digests, the transport readings and the runtime budget a fixture Task really
// produced survive the whole wire, render as facts, and are still there after a reload. Nothing is injected: a worker fault
// or a relay that drops the field fails this file rather than being papered over with a hand-written DTO.
//
// Opt-in on MANOLO_NEXT_WORKSPACE_DIR, like the other production-export checks: building one needs the Next toolchain.

const workerPath = fileURLToPath(new URL('../src/worker.mjs', import.meta.url));
const relayPath = fileURLToPath(new URL('../src/relay.mjs', import.meta.url));
const builtDir = process.env.MANOLO_NEXT_WORKSPACE_DIR;
const OWNER = 'owner';
const AGENT = 'primary';
const TOKEN = 't'.repeat(32);
const PASSWORD = 'p'.repeat(32);
const MARK = 'EVIDENCE104MARKER';
const authorization = `Basic ${Buffer.from(`${OWNER}:${PASSWORD}`).toString('base64')}`;
// The worker files a browser owner's Task under the turn store's derived web-session key, not under a client-chosen name.
const derive = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const scope = derive('web-session', OWNER, AGENT);
const HEX = /^[0-9a-f]{64}$/;

const skip = !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export';

async function until(check, label, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(25);
  }
  assert.fail(`Timed out: ${label}`);
}

function spawnWorker(t, dir) {
  const child = spawn(process.execPath, [workerPath], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, ...workerEnv([OWNER]), MANOLO_DATA_DIR: dir, MANOLO_MODE: 'fixture',
      MANOLO_AGENT_ID: AGENT, MANOLO_AGENT_TOKEN: TOKEN, MANOLO_CODING_TOOLS: '0', MANOLO_TASK_TICK_MS: '25', PORT: '0',
    },
  });
  let log = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { log += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { log += chunk; });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  return {
    logs: () => log,
    async base() {
      const port = await until(() => {
        assert.equal(child.exitCode, null, log);
        return /Manolo worker listening on (\d+)/.exec(log)?.[1];
      }, 'worker listener');
      return `http://127.0.0.1:${port}`;
    },
  };
}

function spawnRelay(t, { config, dataDir, workspace }) {
  const child = spawn(process.execPath, [relayPath], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, ...RELAY_ENV, MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: dataDir,
      MANOLO_DEMO: '1', MANOLO_COOKIE_SECURE: '0', MANOLO_NEXT_WORKSPACE_DIR: workspace,
      MANOLO_WORK_SESSION_AGENT: AGENT, PRIMARY_TOKEN: TOKEN, OWNER_PASSWORD: PASSWORD, PORT: '0', MANOLO_INTERNAL_PORT: '0',
    },
  });
  let log = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { log += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { log += chunk; });
  t.after(async () => {
    child.kill('SIGKILL');
    await once(child, 'close');
  });
  return {
    logs: () => log,
    async base() {
      const port = await until(() => {
        assert.equal(child.exitCode, null, log);
        return /web listening on .*:(\d+)/.exec(log)?.[1];
      }, 'relay web listener');
      return `http://127.0.0.1:${port}`;
    },
  };
}

test('real dispatched attempts, prompt digests and the runtime budget render and survive a reload', { timeout: 120_000, skip }, async (t) => {
  assert.ok(existsSync(join(builtDir, 'index.html')), `MANOLO_NEXT_WORKSPACE_DIR (${builtDir}) has no index.html; build web/out first`);
  const dir = await mkdtemp(join(tmpdir(), 'manolo-execution-evidence-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  // A Task filed the way a queued execution is, with a marker only the prompt/transcript carry. The fixture provider turns
  // `fixture:finish` into a real finish tool call, so this is a Task the worker really ran, not a transcript fixture.
  const input = `${MARK}\nfixture:finish`;
  const setup = openTaskStore(new DatabaseSync(join(dir, 'harness.sqlite')));
  let taskId;
  try {
    taskId = setup.create({
      key: 'evidence-real', owner: OWNER, agent: AGENT, scope, originTurnId: 'origin-turn',
      title: 'Evidence real task', input, finishRequired: true, now: Date.now(), notBefore: Date.now(),
    }).id;
  } finally { setup.db.close(); }

  const worker = spawnWorker(t, dir);
  const workerBase = await worker.base();
  const relayData = join(dir, 'relay');
  const config = join(dir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: { [AGENT]: { url: workerBase, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { [OWNER]: { agent: AGENT, passwordEnv: 'OWNER_PASSWORD' } }, routes: [], inbox: [],
  }));
  const relay = spawnRelay(t, { config, dataDir: relayData, workspace: builtDir });
  const web = await relay.base();

  // Wait for the execution itself to mail its own settlement; the ledger is the authority, not a UI poll.
  const db = new DatabaseSync(join(dir, 'harness.sqlite'), { readOnly: true });
  t.after(() => db.close());
  await until(() => db.prepare('SELECT status FROM task_ledger WHERE id=?').get(taskId).status === 'done', 'the Task finished', 90_000);
  const submission = db.prepare('SELECT admitted_submission_id FROM task_ledger WHERE id=?').get(taskId).admitted_submission_id;

  // The owner's one authorized read, answered by the real worker and re-projected by the real relay.
  const read = async (id, headers = { authorization }) => {
    const response = await fetch(`${web}/api/tasks/${id}?details=1`, { headers, signal: AbortSignal.timeout(10_000) });
    return [response.status, await response.json()];
  };
  const [status, detail] = await read(taskId);
  assert.equal(status, 200, JSON.stringify(detail));
  const evidence = detail.evidence;
  assert.equal(evidence?.availability, 'available', 'the worker retained this execution’s own composition');
  assert.equal(detail.entries.length >= 2, true, 'the transcript is still the answer the evidence rides on');

  // The plain detail is the same execution read, so the page and the execution view cannot disagree about it.
  const plain = await fetch(`${web}/api/tasks/${taskId}`, { headers: { authorization }, signal: AbortSignal.timeout(10_000) });
  assert.equal(plain.status, 200, await plain.clone().text());
  assert.deepEqual((await plain.json()).evidence, evidence, 'the relay forwards the same evidence on the plain detail');

  // Real dispatch: the worker's own provider entry recorded that a provider object was entered for this execution.
  assert.ok(evidence.requests.length >= 2, 'the finish protocol made more than one prepared request');
  assert.equal(evidence.requests.every(request => request.status === 'prepared'), true);
  assert.ok(evidence.requests.some(request => request.reading === 'dispatched'), 'a request was dispatched, not only prepared');
  assert.ok(evidence.requests.some(request => request.attempts.some(attempt => attempt.reading === 'dispatched')),
    'a real attempt entered a provider object');
  for (const request of evidence.requests) {
    for (const attempt of request.attempts) {
      assert.ok(Number.isSafeInteger(attempt.attempt) && attempt.attempt >= 1);
      assert.equal(typeof attempt.dispatchedAt, 'number');
    }
  }

  // Real prompt digests: SHA-256 over the bytes the worker actually handed the transport, with no text beside them.
  assert.ok(evidence.compositions.length >= 1);
  for (const composition of evidence.compositions) {
    assert.match(composition.id, HEX);
    assert.match(composition.prompt.sha256, HEX);
    assert.match(composition.tools.sha256, HEX);
    assert.ok(composition.prompt.bytes > 0);
    assert.ok(Number.isSafeInteger(composition.tools.count) && composition.tools.count >= 0);
  }

  // Real runtime budget: Pi's estimate over the served request, with the pinned model's own window and the compaction
  // policy a Task execution is actually trimmed by. Absence would be unmeasured, so a missing number here is a regression.
  const current = evidence.requests.at(-1);
  const budget = current.budget;
  assert.ok(budget, 'the prepared request carries its own budget');
  assert.equal(budget.estimated, true);
  assert.ok(Number.isSafeInteger(budget.window) && budget.window > 0);
  assert.ok(Number.isSafeInteger(budget.reserve) && budget.reserve > 0);
  assert.equal(budget.usable, budget.window - budget.reserve);
  assert.equal(budget.fixed, budget.instructions + budget.tools);
  assert.equal(budget.history, budget.usable - budget.fixed);
  assert.equal(budget.trim.policy, 'pi-compaction');
  assert.ok(Number.isSafeInteger(current.model.contextWindow));

  // The evidence member is digests and numbers only: no Task text, prompt section, workspace path or submission id. The
  // transcript beside it is the owner's own record and does carry the Task text, which is why this is asserted on the
  // evidence alone.
  const wire = JSON.stringify(evidence);
  for (const secret of [MARK, 'fixture:finish', 'executing one durable Task', dir, 'Evidence real task']) {
    assert.equal(wire.includes(secret), false, `${secret} must not cross the evidence boundary`);
  }
  if (typeof submission === 'string' && submission.length >= 32) {
    assert.equal(wire.includes(submission), false, 'the Pi submission id must not cross');
  }

  // The same read without the owner's session is refused by the relay itself, and carries none of the digests.
  const anonymous = await fetch(`${web}/api/tasks/${taskId}?details=1`);
  assert.equal(anonymous.status, 401, await anonymous.clone().text());
  const denied = await anonymous.text();
  assert.equal(denied.includes(evidence.compositions[0].prompt.sha256), false);

  // --- The built Next export, in a real browser, over the same authorization. -------------------------------------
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
  const openEvidence = async (label) => {
    await command('Page.navigate', { url: `${web}/?task=${taskId}` });
    await wait(`Boolean(document.querySelector('#tasks-panel [data-execution]'))`, `${label}: the Task detail did not render`);
    const execution = `document.querySelector('#tasks-panel [data-execution]')`;
    await run(`${execution}.open = true; ${execution}.dispatchEvent(new Event('toggle'))`);
    await wait(`(${execution}).open === true`, `${label}: the Execution pane did not open`);
    await wait(`Boolean(${execution}.querySelector('[data-execution-evidence]'))`, `${label}: the Evidence disclosure is absent`);
    const panel = `${execution}.querySelector('[data-execution-evidence]')`;
    await run(`${panel}.open = true; ${panel}.dispatchEvent(new Event('toggle'))`);
    await wait(`Boolean(${panel}.querySelector('[data-evidence-composition]'))`, `${label}: the composition did not render`);
    return panel;
  };

  const promptDigest = evidence.compositions.find(composition => composition.id === current.composition).prompt.sha256;
  const toolsDigest = evidence.compositions.find(composition => composition.id === current.composition).tools.sha256;
  const tokenLabel = value => `${value.toLocaleString('en-US')} tokens`;
  const attemptCount = evidence.requests.reduce((total, request) =>
    total + request.attempts.filter(attempt => attempt.reading === 'dispatched').length, 0);

  const first = await openEvidence('first load');
  const text = await run(`${first}.innerText`);
  assert.match(text, /Available/);
  assert.match(text, /Composition/);
  assert.ok(text.includes(current.composition), 'the composition identity the request names is on screen');
  assert.ok(text.includes(promptDigest), 'the prompt fingerprint the worker committed is on screen');
  assert.ok(text.includes(toolsDigest), 'the tool declaration fingerprint is on screen');
  assert.ok(text.includes(tokenLabel(budget.window)), 'the pinned window is shown');
  assert.ok(text.includes(tokenLabel(budget.usable)), 'the usable input is shown');
  assert.match(text, /History promised/);
  assert.match(text, /Estimated with Pi's own token estimate over the served bytes\. Not billed usage\./);
  assert.match(text, /REQUESTS AND ATTEMPTS/i);
  assert.match(text, /Current request/i);
  assert.match(text, /Prepared before any provider was involved\./);
  assert.match(text, /A provider was asked for this request\./);
  assert.equal(await run(`(${first}).querySelectorAll('[data-attempt-reading="dispatched"]').length`), attemptCount,
    'every dispatched attempt the worker recorded is drawn once');
  assert.ok(await run(`(${first}).querySelectorAll('[data-attempt-reading]').length >= ${attemptCount}`));
  // Facts, never a control: no wake, retry, cancellation or new slot is offered by this read.
  assert.equal(await run(`(${first}).querySelectorAll('button, a, input, select, textarea').length`), 0);
  // The panel shows digests, not the prompt: neither the Task's own text nor a system instruction crosses it.
  assert.equal(await run(`(${first}).innerText.includes('${MARK}')`), false, 'the Task text is not in the evidence');
  assert.equal(await run(`(${first}).innerText.includes('executing one durable Task')`), false, 'no system instruction text is in the evidence');
  assert.equal(await run(`(${first}).innerText.includes(${JSON.stringify(dir)})`), false, 'no workspace path is in the evidence');

  // Chat hides rather than unmounts the Tasks panel. Never retain a private projection there: returning
  // must wait for a new authorized response, even when the previous execution was already terminal.
  await run("document.querySelector('#chat-tab').click()");
  await wait("!document.querySelector('#tasks-panel [data-execution-evidence]')", 'hidden Task retained its evidence');
  await run("document.querySelector('#tasks-tab').click()");
  await wait("Boolean(document.querySelector('#tasks-panel [data-execution-evidence]'))", 'Task evidence was not reloaded');
  await run("document.querySelector('#tasks-panel [data-execution] > summary').click()");
  await wait("!document.querySelector('#tasks-panel [data-execution-evidence]')", 'closed execution retained its evidence');

  // Reload: a fresh page, a fresh authorized read from the durable store, the same facts. This is the guarantee that the
  // evidence is retained rather than remembered by one component's state.
  const second = await openEvidence('after reload');
  const reloaded = await run(`${second}.innerText`);
  assert.equal(reloaded, text, 'the same execution reads back identically after a reload');
  assert.equal(await run(`(${second}).querySelectorAll('[data-attempt-reading="dispatched"]').length`), attemptCount);
  assert.ok(reloaded.includes(promptDigest));
  assert.ok(reloaded.includes(tokenLabel(budget.usable)));
  // A second authorized read after the reload is byte-identical: the evidence is retained, not recomputed from a clock.
  const [, readAgain] = await read(taskId);
  assert.deepEqual(readAgain.evidence, evidence, 'a reloaded page and a second read see the same durable evidence');
});

test('matched behavioral evaluation renders in #104 on the built export and drifted digests fall back to Unmeasured', { timeout: 120_000, skip }, async (t) => {
  assert.ok(existsSync(join(builtDir, 'index.html')), `MANOLO_NEXT_WORKSPACE_DIR (${builtDir}) has no index.html; build web/out first`);
  const dir = await mkdtemp(join(tmpdir(), 'manolo-eval-browser-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  const input = `${MARK}\nfixture:finish`;
  const setup = openTaskStore(new DatabaseSync(join(dir, 'harness.sqlite')));
  let taskId;
  try {
    taskId = setup.create({
      key: 'eval-browser', owner: OWNER, agent: AGENT, scope, originTurnId: 'origin-turn',
      title: 'Eval browser task', input, finishRequired: true, now: Date.now(), notBefore: Date.now(),
    }).id;
  } finally { setup.db.close(); }

  const worker = spawnWorker(t, dir);
  const workerBase = await worker.base();
  const relayData = join(dir, 'relay');
  const config = join(dir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: { [AGENT]: { url: workerBase, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { [OWNER]: { agent: AGENT, passwordEnv: 'OWNER_PASSWORD' } }, routes: [], inbox: [],
  }));
  const relay = spawnRelay(t, { config, dataDir: relayData, workspace: builtDir });
  const web = await relay.base();

  const db = new DatabaseSync(join(dir, 'harness.sqlite'), { readOnly: true });
  t.after(() => db.close());
  await until(() => db.prepare('SELECT status FROM task_ledger WHERE id=?').get(taskId).status === 'done', 'the Task finished', 90_000);

  const response = await fetch(`${web}/api/tasks/${taskId}?details=1`, { headers: { authorization }, signal: AbortSignal.timeout(10_000) });
  assert.equal(response.status, 200);
  const initial = await response.json();
  assert.equal(initial.evidence.evaluation, undefined);

  const req = initial.evidence.requests.at(-1);
  const comp = initial.evidence.compositions.find(item => item.id === req.composition);
  await recordBehavioralEvaluation({
    dataDir: dir,
    at: 1_737_000_050_000,
    baseline: 'reviewed-v1',
    report: {
      schema: 'manolo.behavioral-eval/report/v1',
      status: 'pass',
      model: { provider: req.model.provider, modelId: req.model.modelId, ...(req.model.thinking && { thinkingLevel: req.model.thinking }) },
      profile: 'default',
      baseline: { schema: 'manolo.behavioral-eval/baseline/v1' },
      counts: { pass: 5, fail: 0, unmeasured: 0 },
      scenariosTotal: 5,
      compositions: {
        task: { instructionsSha256: comp.prompt.sha256, toolsSha256: comp.tools.sha256 },
      },
    },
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
  const openEvidence = async (label) => {
    await command('Page.navigate', { url: `${web}/?task=${taskId}` });
    await wait(`Boolean(document.querySelector('#tasks-panel [data-execution]'))`, `${label}: the Task detail did not render`);
    const execution = `document.querySelector('#tasks-panel [data-execution]')`;
    await run(`${execution}.open = true; ${execution}.dispatchEvent(new Event('toggle'))`);
    await wait(`(${execution}).open === true`, `${label}: the Execution pane did not open`);
    await wait(`Boolean(${execution}.querySelector('[data-execution-evidence]'))`, `${label}: the Evidence disclosure is absent`);
    const panel = `${execution}.querySelector('[data-execution-evidence]')`;
    await run(`${panel}.open = true; ${panel}.dispatchEvent(new Event('toggle'))`);
    await wait(`Boolean(${panel}.querySelector('[data-evidence-composition]'))`, `${label}: the composition did not render`);
    return panel;
  };

  const matchedPanel = await openEvidence('matched evaluation');
  assert.equal(await run(`${matchedPanel}.querySelector('[data-evaluation-state]')?.getAttribute('data-evaluation-state')`), 'recorded');
  const matchedText = await run(`${matchedPanel}.innerText`);
  assert.match(matchedText, /Behavioural evaluation · pass/);
  assert.match(matchedText, /5 pass, 0 fail, 0 unmeasured/);
  assert.match(matchedText, /reviewed-v1/);
  assert.ok(matchedText.includes(`${req.model.provider}/${req.model.modelId}`));
  assert.equal(matchedText.includes(MARK), false, 'raw prompt marker must not appear in evidence');
  assert.equal(matchedText.includes('executing one durable Task'), false, 'raw prompt instructions must not appear');

  // Drift the recorded digest in eval-evidence.json and reload: #104 must fail closed to Unmeasured.
  await writeFile(join(dir, 'eval-evidence.json'), JSON.stringify({
    schema: EVAL_EVIDENCE_SCHEMA,
    entries: [{
      type: 'behavioral',
      surface: 'task',
      promptSha256: '0'.repeat(64),
      toolsSha256: '0'.repeat(64),
      status: 'pass',
      model: { provider: req.model.provider, modelId: req.model.modelId },
    }],
  }), 'utf8');

  const driftedPanel = await openEvidence('drifted evaluation');
  assert.equal(await run(`${driftedPanel}.querySelector('[data-evaluation-state]')?.getAttribute('data-evaluation-state')`), 'unmeasured');
  const driftedText = await run(`${driftedPanel}.innerText`);
  assert.match(driftedText, /Unmeasured/);
  assert.match(driftedText, /No evaluation was run for this execution/);
});
