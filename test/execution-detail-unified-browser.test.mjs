import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { RELAY_ENV, workerEnv } from '../fixtures/admission.mjs';
import { workspaceChromium } from '../fixtures/workspace-chromium.mjs';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai';
import { createRegistry, Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { ContextCutBaseline, ContextCutEntry } from '../src/conversation-context-extension.mjs';
import { openTaskStore } from '../src/task-store.mjs';
import { openTurnStore } from '../src/turn-store.mjs';
import { Sessions } from '../src/worker.mjs';
import {
  cancelBranch, createProvider, newParent, openHarness, publishBranch, quickBranch, revokeBranchTraceAccess,
} from '../pilots/fork/pilot.mjs';

const workerPath = fileURLToPath(new URL('../src/worker.mjs', import.meta.url));
const relayPath = fileURLToPath(new URL('../src/relay.mjs', import.meta.url));
const builtDir = process.env.MANOLO_NEXT_WORKSPACE_DIR;

const AGENT = 'primary';
const TOKEN = 't'.repeat(32);
const OWNER = 'owner';
const OTHER = 'other';
const REVOKED = 'revoked';
const PASSWORD_FOR = (user) => `${user}-password-${'x'.repeat(24)}`.slice(0, 32);

const basicFor = (user) => ({ authorization: `Basic ${Buffer.from(`${user}:${PASSWORD_FOR(user)}`).toString('base64')}` });
const derive = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const scopeOf = (owner) => derive('web-session', owner, AGENT);

const DESKTOP = { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false };
const MOBILE = { width: 390, height: 844, deviceScaleFactor: 2, mobile: true };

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

async function createBlueprintBundle(dir) {
  const bundleDir = join(dir, 'blueprints');
  await mkdir(bundleDir, { recursive: true });
  await writeFile(join(bundleDir, 'REVIEW.md'), 'You are the review Task agent.\n');
  await writeFile(join(bundleDir, 'CONVERSATION.md'), 'You are the primary conversation.\n');
  await writeFile(join(bundleDir, 'manifest.json'), JSON.stringify({
    version: 1,
    profiles: {
      deep: { description: 'Deep profile', model: 'fixture', thinkingLevel: 'high' },
    },
    blueprints: {
      review: {
        description: 'Review and verify changes',
        role: 'task',
        profile: 'deep',
        files: ['REVIEW.md'],
        tools: ['report_progress', 'post_inbox', 'finish'],
      },
      main: {
        description: 'Main conversation',
        role: 'conversation',
        files: ['CONVERSATION.md'],
      },
    },
  }));
  return bundleDir;
}

function startWorker(t, dir, { blueprintsDir, owners = [OWNER, OTHER], port = 0, taskTickMs = 25, extraEnv = {} } = {}) {
  const child = spawn(process.execPath, [workerPath], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH,
      ...workerEnv(owners),
      MANOLO_DATA_DIR: dir,
      MANOLO_MODE: 'fixture',
      MANOLO_AGENT_ID: AGENT,
      MANOLO_AGENT_TOKEN: TOKEN,
      MANOLO_CODING_TOOLS: '0',
      MANOLO_TASK_TICK_MS: String(taskTickMs),
      MANOLO_INBOX_DRAIN_MS: '50',
      ...(blueprintsDir ? { MANOLO_BLUEPRINTS_DIR: blueprintsDir } : {}),
      PORT: String(port),
      ...extraEnv,
    },
  });
  let log = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { log += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { log += chunk; });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGKILL');
      await once(child, 'close').catch(() => {});
    }
  });
  return {
    logs: () => log,
    async waitListening() {
      const boundPort = await until(() => {
        assert.equal(child.exitCode, null, `worker exited early:\n${log}`);
        return /Manolo worker listening on (\d+)/.exec(log)?.[1];
      }, 'worker listener');
      return { port: Number(boundPort), url: `http://127.0.0.1:${boundPort}` };
    },
    async stop() {
      if (child.exitCode !== null) return;
      child.kill('SIGTERM');
      await once(child, 'close');
    },
  };
}

async function startRelay(t, { dataDir, workerUrl, owners = [OWNER], workSessions = true }) {
  const config = join(dataDir, 'relay.json');
  const passwordEnvFor = (name) => `${name.toUpperCase()}_PASSWORD`;
  const ownersConfig = Object.fromEntries(owners.map((name) => [name, { agent: AGENT, passwordEnv: passwordEnvFor(name) }]));
  await writeFile(config, JSON.stringify({
    agents: { [AGENT]: { url: workerUrl, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: ownersConfig,
    routes: [],
    inbox: [],
  }));
  const passwordEnvs = Object.fromEntries(owners.map((name) => [passwordEnvFor(name), PASSWORD_FOR(name)]));
  const child = spawn(process.execPath, [relayPath], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH,
      ...RELAY_ENV,
      MANOLO_RELAY_CONFIG: config,
      MANOLO_DATA_DIR: dataDir,
      MANOLO_DEMO: '1',
      MANOLO_COOKIE_SECURE: '0',
      MANOLO_NEXT_WORKSPACE_DIR: builtDir,
      MANOLO_WORK_SESSION_AGENT: workSessions ? AGENT : '',
      PRIMARY_TOKEN: TOKEN,
      ...passwordEnvs,
      PORT: '0',
      MANOLO_INTERNAL_PORT: '0',
    },
  });
  let log = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { log += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { log += chunk; });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGKILL');
      await once(child, 'close').catch(() => {});
    }
  });
  const port = await until(() => {
    assert.equal(child.exitCode, null, `relay exited early:\n${log}`);
    return /web listening on .*:(\d+)/.exec(log)?.[1];
  }, 'relay web listener');
  return { base: `http://127.0.0.1:${port}`, logs: () => log };
}

async function createPageWait(run) {
  return async (js, label, attempts = 300) => {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (await run(js)) return;
      await sleep(50);
    }
    const seen = await run(`document.body?.innerText?.slice(0, 1200) ?? ''`).catch(() => '');
    assert.fail(`${label}; seen on screen:\n${seen}`);
  };
}

async function openExecutionAndEvidence(run, wait, panelSelector) {
  const execSummary = `${panelSelector} [data-execution="true"] > summary`;
  await wait(`Boolean(document.querySelector(${JSON.stringify(execSummary)}))`, `Execution disclosure missing in ${panelSelector}`);
  await run(`(() => {
    const details = document.querySelector(${JSON.stringify(`${panelSelector} [data-execution="true"]`)});
    if (details && !details.open) details.querySelector(':scope > summary')?.click();
    return true;
  })()`);
  await wait(
    `Boolean(document.querySelector(${JSON.stringify(`${panelSelector} [aria-label="Detailed execution transcript"]`)}))`,
    `Detailed execution transcript did not load in ${panelSelector}`,
  );
  await wait(
    `Boolean(document.querySelector(${JSON.stringify(`${panelSelector} [data-execution-evidence="true"]`)}))`,
    `Evidence disclosure did not render in ${panelSelector}`,
  );
  await run(`(() => {
    const ev = document.querySelector(${JSON.stringify(`${panelSelector} [data-execution-evidence="true"]`)});
    if (ev && !ev.open) ev.querySelector(':scope > summary')?.click();
    return true;
  })()`);
  await wait(
    `Boolean(document.querySelector(${JSON.stringify(`${panelSelector} [data-evidence-composition="true"]`)}))`,
    `Prompt evidence composition did not render in ${panelSelector}`,
  );
}

async function readUnifiedDetailSnapshot(run, panelSelector) {
  return run(`(() => {
    const panel = document.querySelector(${JSON.stringify(panelSelector)});
    const title = panel?.querySelector('[data-task-heading]')?.textContent?.trim() ?? '';
    const state = panel?.querySelector('[data-detail-state]')?.textContent?.trim() ?? '';
    const executionId = panel?.querySelector('[data-task-execution-id]')?.dataset.taskExecutionId ?? '';
    const blueprintLink = panel?.querySelector('[data-blueprint-link]');
    const blueprintId = blueprintLink?.dataset.blueprintLink ?? '';
    const blueprintHref = blueprintLink?.getAttribute('href') ?? '';
    const factsText = panel?.querySelector('[data-task-facts]')?.innerText ?? '';
    const transcriptEntries = [...(panel?.querySelectorAll('[aria-label="Detailed execution transcript"] > li') ?? [])]
      .map(el => el.innerText.trim());
    const compositionId = panel?.querySelector('[data-evidence-composition="true"] code')?.textContent?.trim() ?? '';
    const promptFingerprint = panel?.querySelectorAll('[data-evidence-composition="true"] code')?.[1]?.textContent?.trim() ?? '';
    const receipt = panel?.querySelector('[data-decision-receipt="true"]');
    const receiptId = receipt?.dataset.receiptId ?? '';
    const planId = panel?.querySelector('[data-plan-view="true"]')?.dataset.planId ?? '';
    const search = location.search;
    return {
      title,
      state,
      executionId,
      blueprintId,
      blueprintHref,
      factsText,
      transcriptCount: transcriptEntries.length,
      transcriptText: transcriptEntries.join('\\n'),
      compositionId,
      promptFingerprint,
      receiptId,
      planId,
      search,
    };
  })()`);
}

test('Activity opens a granted #102 fork without a Task and drops it on revocation', { timeout: 90_000, skip }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'manolo-104-branches-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const file = join(root, 'harness.sqlite');
  // No production dispatch: bind the pilot's real Pi origin to the exact session the worker reads.
  const provider = createProvider();
  const harness = await openHarness(file, provider.provider);
  const reader = scopeOf(OWNER);
  let published;
  let branch;
  try {
    const parent = await newParent(harness);
    await harness.commit(async tx => {
      Object.assign(await tx.doc(Sessions, reader, null), { conversationId: parent.id, isRoom: false, workSessions: true });
    }, BACKGROUND_CONTEXT);
    provider.answers.set('BRANCH:FIRST', `Private fork answer ${TOKEN}`);
    ({ branch } = await quickBranch(harness, provider, parent, 'FIRST'));
    published = await publishBranch(harness, {
      branchId: branch.branchId, outcomeRevision: 1, summary: `First result ${TOKEN}`, reader,
    });
    const second = await quickBranch(harness, provider, parent, 'SECOND');
    await publishBranch(harness, { branchId: second.branch.branchId, outcomeRevision: 1, summary: 'Second result', reader });
    await cancelBranch(harness, second.branch.branchId);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
  let worker = startWorker(t, root);
  const listening = await worker.waitListening();
  const relayFor = async owner => {
    const dataDir = join(root, owner);
    await mkdir(dataDir);
    return startRelay(t, { dataDir, workerUrl: listening.url, owners: [owner] });
  };
  const relay = await relayFor(OWNER);
  const other = await relayFor(OTHER);
  const path = '/api/agent-workspace/v2/branches';
  const detail = `${path}/${published.traceEntryId}`;
  assert.deepEqual(await (await fetch(other.base + path, { headers: basicFor(OTHER) })).json(), { branches: [] });
  assert.equal((await fetch(other.base + detail, { headers: basicFor(OTHER) })).status, 404);
  for (const suffix of ['?owner=other', '?before=0', '?before=1&before=2', '?before=9007199254740992']) {
    assert.equal((await fetch(relay.base + path + suffix, { headers: basicFor(OWNER) })).status, 400);
  }
  const list = await (await fetch(relay.base + path, { headers: basicFor(OWNER) })).json();
  assert.deepEqual(list.branches.map(row => row.summary), ['Second result', 'First result [redacted]']);
  assert.doesNotMatch(JSON.stringify(list), /Private fork answer|entries|forkConversationId/);
  const { command, run, security } = await workspaceChromium(t);
  const wait = await createPageWait(run);
  await command('Network.setExtraHTTPHeaders', { headers: basicFor(OWNER) });
  const click = async label => {
    const button = `[...document.querySelectorAll('#activity-panel button')].find(b => b.textContent.trim().startsWith('${label}'))`;
    await wait(`Boolean(${button})`, `missing ${label}`);
    await run(`${button}.click()`);
  };
  const content = "document.querySelector('#activity-panel')?.innerText";
  for (const size of [DESKTOP, MOBILE]) {
    await command('Emulation.setDeviceMetricsOverride', size);
    await command('Page.navigate', { url: `${relay.base}/?section=activity` });
    await click('Quick branches');
    await wait(`${content}?.includes('Second result')`, 'no branch list');
    assert.doesNotMatch(await run(content), /Private fork answer/);
    await run(`(() => {
      const field = document.querySelector('#activity-panel select');
      field.value = 'published'; field.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await wait(`!${content}.includes('Second result')`, 'status filter');
    const since = value => run(`(() => {
      const field = document.querySelector('#activity-panel input[type=date]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, '${value}');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await since('2999-01-01');
    await wait(`${content}.includes('No branches match')`, 'time filter');
    await since('');
    await click('First result');
    await wait(`${content}.includes('Private fork answer [redacted]')`, 'exact execution transcript');
    assert.ok((await run(content)).includes(branch.executionId));
    assert.doesNotMatch(await run(content), new RegExp(`SECOND|${TOKEN}`));
    assert.equal(await run("document.querySelector('#activity-panel article').scrollWidth <= document.querySelector('#activity-panel article').clientWidth"), true);
    if (size === DESKTOP) {
      await click('Back to branches');
      await wait(`${content}.includes('First result')`, 'return to filtered page');
      assert.doesNotMatch(await run(content), /Second result|Private fork answer/);
      await click('Task activity');
    }
  }
  await worker.stop();
  const reopened = await openHarness(file, provider.provider);
  try {
    await revokeBranchTraceAccess(reopened, branch.branchId);
  } finally {
    await reopened.close(BACKGROUND_CONTEXT);
  }
  worker = startWorker(t, root, { port: listening.port });
  await worker.waitListening();
  await click('Refresh');
  await wait(`${content}.includes('access was withdrawn')`, 'revoked trace was not cleared');
  assert.doesNotMatch(await run(content), /Private fork answer|First result/);
  assert.deepEqual(security, []);
});

test('owner authorizes one real quick branch in Chat and revokes its Activity execution', { skip, timeout: 90_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'quick-web-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const extraEnv = { MANOLO_QUICK_BRANCH_OWNER: OWNER, MANOLO_TASK_SLOTS: '1' };
  let worker = startWorker(t, root, { extraEnv });
  const { url, port } = await worker.waitListening();
  const dataDir = join(root, 'relay');
  await mkdir(dataDir);
  const relay = await startRelay(t, { dataDir, workerUrl: url });
  const otherDir = join(root, 'other');
  await mkdir(otherDir);
  const other = await startRelay(t, { dataDir: otherDir, workerUrl: url, owners: [OTHER] });
  const headers = { ...basicFor(OWNER), 'x-manolo-request': '1', 'content-type': 'application/json' };
  const path = relay.base + '/api/turns/quick/quick-branch';
  const fetchView = async () => (await fetch(path, { headers })).json();
  const submit = await fetch(relay.base + '/api/turns', {
    headers, method: 'POST', body: JSON.stringify({ id: 'quick', text: 'Consider my request' }),
  });
  assert.equal(submit.status, 200);
  const preview = await until(async () => {
    const view = await fetchView();
    return view.state === 'ready' && view;
  }, 'branch preview');
  const checkHint = async (enabled, base = relay.base, owner = OWNER) => {
    const read = async suffix => (await fetch(base + '/api/turns' + suffix, { headers: basicFor(owner) })).json();
    for (const turn of [await read('/quick'), (await read('')).turns.find(row => row.id === 'quick')]) {
      assert.equal(turn.status, 'done');
      assert.equal(Object.hasOwn(turn, 'quickBranch'), enabled);
      if (enabled) assert.equal(turn.quickBranch, true);
    }
  };
  await checkHint(true);
  const noWorkDir = join(root, 'no-work');
  await mkdir(noWorkDir);
  const noWork = await startRelay(t, { dataDir: noWorkDir, workerUrl: url, workSessions: false });
  await checkHint(false, noWork.base);
  const otherHeaders = { ...headers, ...basicFor(OTHER) };
  assert.equal((await fetch(other.base + '/api/turns', {
    headers: otherHeaders, method: 'POST', body: JSON.stringify({ id: 'quick', text: 'Another owner' }),
  })).status, 200);
  await until(async () => (await (await fetch(other.base + '/api/turns/quick', { headers: otherHeaders })).json()).status === 'done',
    'other owner completed turn');
  await checkHint(false, other.base, OTHER);
  const body = JSON.stringify({ action: 'authorize', digest: preview.digest });
  assert.equal((await fetch(path.replace(relay.base, other.base), { headers: basicFor(OTHER) })).status, 404);
  assert.equal((await fetch(path, { headers: basicFor(OWNER), method: 'POST', body })).status, 403);
  assert.equal((await fetch(path, { headers, method: 'POST', body: body.replace(preview.digest, 'a'.repeat(64)) })).status, 409);
  const activity = relay.base + '/api/agent-workspace/v2/branches';
  const list = async () => (await (await fetch(activity, { headers })).json()).branches;
  assert.deepEqual(await list(), []);
  const { command, run, security } = await workspaceChromium(t);
  const wait = await createPageWait(run);
  await command('Network.setExtraHTTPHeaders', { headers: basicFor(OWNER) });
  const click = async label => {
    const element = `[...document.querySelectorAll('summary,button')].find(e => e.innerText.trim().startsWith('${label}'))`;
    await wait(`Boolean(${element})`, 'missing ' + label);
    await run(`${element}.click()`);
  };
  await command('Emulation.setDeviceMetricsOverride', DESKTOP);
  await command('Page.navigate', { url: relay.base + '/' });
  await click('Quick branch');
  await click('Authorize and run');
  const published = await until(async () => {
    const result = await fetchView();
    assert.ok(['ready', 'running', 'published'].includes(result.state), JSON.stringify(result) + worker.logs());
    return result.state === 'published' && result;
  }, 'branch publication');
  const [row] = await list();
  assert.equal(published.executionId, row.executionId);
  assert.equal(published.entryId, row.entryId);
  assert.equal(published.summary, row.summary);
  await click('Refresh branch');
  await click('Open branch execution');
  const execution = `document.body.innerText.includes('${row.executionId}')`;
  await wait(execution, 'Chat trace');
  await worker.stop();
  worker = startWorker(t, root, { port });
  await worker.waitListening();
  assert.equal((await fetch(path, { headers })).status, 404, 'off by default');
  await checkHint(false);
  const disclosure = `[...document.querySelectorAll('summary')].some(e => e.textContent.trim() === 'Quick branch')`;
  await click('Refresh history');
  await wait(`!(${disclosure}) && !!document.querySelector('[data-turn-evidence="quick"]')`, 'history removes branch action');
  await run('window.beforeReload = true');
  await command('Page.reload');
  await wait(`!window.beforeReload && document.body?.innerText.includes('Consider my request') &&
    !!document.querySelector('[data-turn-evidence="quick"]')`, 'reloaded completed Chat turn');
  assert.equal(await run(disclosure), false);
  assert.deepEqual(await run(`performance.getEntriesByType('resource').filter(e => e.name.endsWith('/quick-branch'))`), []);
  assert.equal((await fetch(activity + '/' + row.entryId, { headers })).status, 404);
  assert.deepEqual(await list(), []);
  await worker.stop();
  worker = startWorker(t, root, { port, extraEnv });
  await worker.waitListening();
  await command('Emulation.setDeviceMetricsOverride', MOBILE);
  await command('Page.navigate', { url: relay.base + '/?section=activity' });
  await click('Quick branches');
  await wait("!!document.querySelector('#activity-panel li button')", 'published Activity');
  await run("document.querySelector('#activity-panel li button').click()");
  await wait(execution, 'same Activity trace after restart');
  await command('Page.navigate', { url: relay.base + '/' });
  await click('Quick branch');
  await click('Open branch execution');
  await wait(execution, 'mobile Chat trace');
  await click('Revoke trace');
  await wait(`!${execution} && document.body.innerText.includes('access withdrawn')`, 'revocation');
  assert.deepEqual(await list(), []);
  assert.equal((await fetch(activity + '/' + row.entryId, { headers })).status, 404);
  assert.equal((await fetch(path, { headers, method: 'POST', body })).status, 409);
  assert.deepEqual(await fetchView(), { state: 'unavailable' });
  assert.deepEqual(security, []);
});

test(
  'Acceptance #1 & #3: Conversation, Work & Activity resolve identical #104 execution detail across restart, Inbox resume, context cut, and desktop/mobile links',
  { timeout: 180_000, skip },
  async (t) => {
    assert.ok(existsSync(join(builtDir, 'index.html')), `MANOLO_NEXT_WORKSPACE_DIR (${builtDir}) has no index.html; build web/out first`);
    const root = await mkdtemp(join(tmpdir(), 'manolo-104-unified-'));
    const workerDir = join(root, 'worker');
    const relayDir = join(root, 'relay');
    await mkdir(workerDir, { recursive: true });
    await mkdir(relayDir, { recursive: true });
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

    const blueprintsDir = await createBlueprintBundle(root);
    let worker = startWorker(t, workerDir, { blueprintsDir, owners: [OWNER, OTHER] });
    const listening = await worker.waitListening();
    const relay = await startRelay(t, { dataDir: relayDir, workerUrl: listening.url, owners: [OWNER] });

    // Submit a real Chat turn that creates a durable Task running `post_inbox` then `finish`.
    const taskScriptPath = join(root, 'task-script.json');
    await writeFile(taskScriptPath, JSON.stringify({
      steps: [
        {
          name: 'post_inbox',
          args: {
            kind: 'question',
            title: 'Approve rollout window',
            body: 'Should we proceed with canary rollout first?',
            choices: [
              { id: 'canary', label: 'Canary first', recommended: true },
              { id: 'full', label: 'Full rollout' },
            ],
          },
        },
        {
          name: 'finish',
          args: {
            summary: 'Rollout approved and completed.',
          },
        },
      ],
    }));
    const createScriptPath = join(root, 'create-script.json');
    await writeFile(createScriptPath, JSON.stringify({
      steps: [
        {
          name: 'create_task',
          args: {
            title: 'Unified execution task',
            blueprint: 'review',
            task: `fixture-tool-script:${taskScriptPath}`,
          },
        },
      ],
    }));
    const createTurnId = 'turn-unified-create-1';
    const submitRes = await fetch(`${relay.base}/api/turns`, {
      method: 'POST',
      headers: {
        ...basicFor(OWNER),
        'content-type': 'application/json',
        'x-manolo-request': '1',
      },
      body: JSON.stringify({ id: createTurnId, text: `fixture-tool-script:${createScriptPath}` }),
    });
    assert.equal(submitRes.status, 200);

    // Wait for the Task to be created, claimed, parked on Inbox (`waiting`), and emit its Chat notice.
    let createdTask;
    await until(async () => {
      const res = await fetch(`${relay.base}/api/agent-workspace/v2/tasks`, { headers: basicFor(OWNER) });
      if (!res.ok) return false;
      const body = await res.json();
      const found = body.active.find((row) => row.title === 'Unified execution task');
      if (found && found.status === 'waiting' && found.inboxItem?.status === 'open') {
        createdTask = found;
        return true;
      }
      return false;
    }, 'created task did not reach waiting on Inbox item');
    const taskId = createdTask.id;

    // Open Chromium on DESKTOP (1280x800).
    const { command, run, security } = await workspaceChromium(t);
    const wait = await createPageWait(run);
    await command('Network.setExtraHTTPHeaders', { headers: basicFor(OWNER) });
    await command('Emulation.setDeviceMetricsOverride', DESKTOP);

    // 1. Entry point A: CONVERSATION (Chat -> View task notice).
    await command('Page.navigate', { url: `${relay.base}/` });
    await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'workspace did not load');
    await wait(
      `Boolean([...document.querySelectorAll('#chat-panel button')].find(b => b.textContent?.trim() === 'View task'))`,
      'Chat View task notice button never appeared',
    );
    await run(`([...document.querySelectorAll('#chat-panel button')].find(b => b.textContent?.trim() === 'View task')).click()`);
    await wait(`document.querySelector('#tasks-panel [data-task-heading]')?.textContent?.includes('Unified execution task')`, 'Conversation View task did not open detail');
    await openExecutionAndEvidence(run, wait, '#tasks-panel');
    const fromConversation = await readUnifiedDetailSnapshot(run, '#tasks-panel');
    assert.match(fromConversation.executionId, /^[0-9a-f]{32}$/);
    assert.equal(fromConversation.blueprintId, 'review');
    assert.match(fromConversation.blueprintHref, /^\?section=capabilities&blueprint=review&revision=[0-9a-f]{64}$/);
    assert.match(fromConversation.compositionId, /^[0-9a-f]{64}$/);
    assert.match(fromConversation.promptFingerprint, /^[0-9a-f]{64}$/);
    assert.ok(fromConversation.transcriptCount >= 1, 'expected retained execution transcript entries');
    assert.match(fromConversation.search, new RegExp(`task=${taskId}`));

    // 2. Entry point B: WORK (Tasks list -> click row).
    await run(`[...document.querySelectorAll('#tasks-panel button')].find(b => b.textContent?.trim() === 'Back to tasks')?.click()`);
    await wait(`Boolean(document.querySelector('#tasks-panel [data-task-id="${taskId}"]'))`, 'Back to tasks did not return to list');
    await run(`document.querySelector('#tasks-panel [data-task-id="${taskId}"] [data-task-title]')?.click()`);
    await wait(`document.querySelector('#tasks-panel [data-task-heading]')?.textContent?.includes('Unified execution task')`, 'Work row did not open detail');
    await openExecutionAndEvidence(run, wait, '#tasks-panel');
    const fromWork = await readUnifiedDetailSnapshot(run, '#tasks-panel');
    assert.equal(fromWork.executionId, fromConversation.executionId);
    assert.equal(fromWork.blueprintHref, fromConversation.blueprintHref);
    assert.equal(fromWork.compositionId, fromConversation.compositionId);
    assert.equal(fromWork.promptFingerprint, fromConversation.promptFingerprint);
    assert.equal(fromWork.transcriptCount, fromConversation.transcriptCount);

    // Disable scheduling while still parked. The browser can submit a real answer,
    // but no scheduler tick can consume it before we inspect the stopped worker's ledger.
    await worker.stop();
    worker = startWorker(t, workerDir, { blueprintsDir, port: listening.port, taskTickMs: 0 });
    await worker.waitListening();

    // 3. Entry point C: ACTIVITY (?section=activity direct link -> click row).
    await command('Page.navigate', { url: `${relay.base}/?section=activity` });
    await wait(`document.querySelector('#activity-tab')?.getAttribute('aria-selected') === 'true'`, '?section=activity did not select Activity tab');
    await wait(`Boolean(document.querySelector('#activity-panel [data-task-id="${taskId}"]'))`, 'Activity feed did not list the task');
    await run(`document.querySelector('#activity-panel [data-task-id="${taskId}"] [data-task-title]')?.click()`);
    await wait(`document.querySelector('#activity-panel [data-task-heading]')?.textContent?.includes('Unified execution task')`, 'Activity row did not open detail');
    await openExecutionAndEvidence(run, wait, '#activity-panel');
    const fromActivity = await readUnifiedDetailSnapshot(run, '#activity-panel');
    assert.equal(fromActivity.executionId, fromConversation.executionId);
    assert.equal(fromActivity.blueprintHref, fromConversation.blueprintHref);
    assert.equal(fromActivity.compositionId, fromConversation.compositionId);
    assert.equal(fromActivity.promptFingerprint, fromConversation.promptFingerprint);
    assert.equal(fromActivity.transcriptCount, fromConversation.transcriptCount);
    assert.match(fromActivity.search, new RegExp(`section=activity.*task=${taskId}|task=${taskId}.*section=activity`));

    // 4. Answer the Inbox decision right in Task detail, then RESTART the worker on the same volume & port,
    //    wait for resume -> done, AND record a Conversation context cut.
    await run(`document.querySelector('#activity-panel [data-choice-input="canary"]')?.click()`);
    await run(`(() => {
      const textarea = document.querySelector('#activity-panel form textarea');
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      set.call(textarea, 'Proceed with canary window.');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await run(`([...document.querySelectorAll('#activity-panel button[type="submit"]')].find(b => b.textContent?.includes('Submit')))?.click()`);
    await wait(`Boolean(document.querySelector('#activity-panel [data-decision-receipt="true"]'))`, 'Decision receipt did not render after submit');

    const answered = await readUnifiedDetailSnapshot(run, '#activity-panel');
    assert.equal(answered.executionId, fromConversation.executionId);
    assert.match(answered.receiptId, /^[0-9a-f]{32}$/);

    await worker.stop();
    const ledger = new DatabaseSync(join(workerDir, 'harness.sqlite'), { readOnly: true });
    try {
      const queued = ledger.prepare(`
        SELECT t.status, t.execution_kind, t.execution_id, t.resume_item_id, r.receipt_id, r.status AS decision, r.choice_id
        FROM task_ledger t
        JOIN task_inbox_items i ON i.task_id = t.id AND i.id = t.resume_item_id
        JOIN task_inbox_receipts r ON r.receipt_id = i.receipt_id AND r.item_id = i.id
          AND r.task_id = t.id AND r.execution_id = t.execution_id
        WHERE t.id = ?
      `).get(taskId);
      assert.deepEqual({ ...queued }, {
        status: 'queued',
        execution_kind: 'resume',
        execution_id: answered.executionId,
        resume_item_id: createdTask.inboxItem.id,
        receipt_id: answered.receiptId,
        decision: 'answered',
        choice_id: 'canary',
      });
    } finally {
      ledger.close();
    }

    // Only this restart enables scheduling again.
    worker = startWorker(t, workerDir, { blueprintsDir, owners: [OWNER, OTHER], port: listening.port });
    await worker.waitListening();

    const settled = await until(async () => {
      const res = await fetch(`${relay.base}/api/tasks/${taskId}`, { headers: basicFor(OWNER) });
      if (!res.ok) return false;
      const body = await res.json();
      return body.task?.status === 'done' && body.task;
    }, 'resumed task did not settle done after worker restart');
    assert.equal(settled.executionId, answered.executionId);
    assert.equal(settled.activeItem.id, createdTask.inboxItem.id);
    assert.equal(settled.activeItem.decision.receiptId, answered.receiptId);

    // Apply a Conversation context cut (commit durable `pi.system` head entry on the Chat conversation) and restart worker again.
    await worker.stop();
    const storage = await openNodeSqliteStorage(join(workerDir, 'harness.sqlite'));
    const cutHarness = await Harness.open(
      storage,
      { registry: createRegistry([]), models: createModels() },
      BACKGROUND_CONTEXT,
    );
    try {
      const sessionDoc = await cutHarness.snapshot(Sessions, scopeOf(OWNER), BACKGROUND_CONTEXT);
      const convId = sessionDoc?.conversationId;
      assert.ok(convId, 'Chat session must have a Pi conversationId');
      const page = await storage.readEntries({ conversationId: convId, order: 'ascending' }, 50);
      const entries = page.items ?? [];
      const latestTurnEntry = entries.findLast((entry) => entry.kind === 'pi.user');
      if (latestTurnEntry) {
        await cutHarness.commit(async (tx) => {
          await tx.appendEntry(ContextCutEntry, convId, {
            head: latestTurnEntry.id,
            model: [{ role: 'system', content: 'Context cut carried system prompt.' }],
            data: { cut: true },
          });
          await tx.appendEntry(ContextCutBaseline, convId, { model: [] });
        }, BACKGROUND_CONTEXT);
      }
    } finally {
      await cutHarness.close(BACKGROUND_CONTEXT).catch(() => {});
      await storage.close().catch(() => {});
    }
    worker = startWorker(t, workerDir, { blueprintsDir, owners: [OWNER, OTHER], port: listening.port });
    await worker.waitListening();
    const postCutRes = await fetch(`${relay.base}/api/turns`, {
      method: 'POST',
      headers: {
        ...basicFor(OWNER),
        'content-type': 'application/json',
        'x-manolo-request': '1',
      },
      body: JSON.stringify({ id: 'turn-after-context-cut', text: 'fixture:post-cut-check' }),
    });
    assert.equal(postCutRes.status, 200);

    // Verify all 3 entry points STILL resolve the same settled execution detail, receipt, and evidence after restart + resume + context cut!
    await command('Page.navigate', { url: `${relay.base}/` });
    await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'workspace did not reload after restart + context cut');
    await wait(
      `document.querySelector('#chat-panel')?.innerText.includes('turn-after-context-cut') || document.querySelector('#chat-panel')?.innerText.includes('post-cut-check')`,
      'post-cut Chat turn missing',
    );
    await wait(
      `Boolean([...document.querySelectorAll('#chat-panel button')].find(b => b.textContent?.trim() === 'View task'))`,
      'Chat View task notice missing after context cut and restart',
    );
    await run(`([...document.querySelectorAll('#chat-panel button')].find(b => b.textContent?.trim() === 'View task')).click()`);
    await wait(`document.querySelector('#tasks-panel [data-detail-state]')?.textContent?.includes('Done')`, 'settled Done state missing from Conversation entry');
    await openExecutionAndEvidence(run, wait, '#tasks-panel');
    const postRestartConversation = await readUnifiedDetailSnapshot(run, '#tasks-panel');
    assert.equal(postRestartConversation.executionId, fromConversation.executionId, 'restart+resume must preserve exact executionId');
    assert.equal(postRestartConversation.receiptId, answered.receiptId);
    assert.match(postRestartConversation.compositionId, /^[0-9a-f]{64}$/);

    // Same from Work after restart + context cut:
    await run(`[...document.querySelectorAll('#tasks-panel button')].find(b => b.textContent?.trim() === 'Back to tasks')?.click()`);
    await wait(`Boolean(document.querySelector('#tasks-panel [aria-label="Task scope"]'))`, 'Task scope did not return');
    await run(`([...document.querySelectorAll('#tasks-panel [aria-label="Task scope"] button')].find(b => b.textContent?.trim() === 'History'))?.click()`);
    await wait(`Boolean(document.querySelector('#tasks-panel [data-task-id="${taskId}"]'))`, 'History row missing after restart');
    await run(`document.querySelector('#tasks-panel [data-task-id="${taskId}"] [data-task-title]')?.click()`);
    await wait(`document.querySelector('#tasks-panel [data-detail-state]')?.textContent?.includes('Done')`, 'Work History detail did not open');
    await openExecutionAndEvidence(run, wait, '#tasks-panel');
    const postRestartWork = await readUnifiedDetailSnapshot(run, '#tasks-panel');
    assert.equal(postRestartWork.executionId, postRestartConversation.executionId);
    assert.equal(postRestartWork.receiptId, postRestartConversation.receiptId);
    assert.equal(postRestartWork.compositionId, postRestartConversation.compositionId);

    // Same from Activity after restart + context cut:
    await command('Page.navigate', { url: `${relay.base}/?section=activity` });
    await wait(`Boolean(document.querySelector('#activity-panel [data-task-id="${taskId}"]'))`, 'Activity row missing after restart');
    await run(`document.querySelector('#activity-panel [data-task-id="${taskId}"] [data-task-title]')?.click()`);
    await wait(`document.querySelector('#activity-panel [data-detail-state]')?.textContent?.includes('Done')`, 'Activity detail did not open after restart');
    await openExecutionAndEvidence(run, wait, '#activity-panel');
    const postRestartActivity = await readUnifiedDetailSnapshot(run, '#activity-panel');
    assert.equal(postRestartActivity.executionId, postRestartConversation.executionId);
    assert.equal(postRestartActivity.receiptId, postRestartConversation.receiptId);
    assert.equal(postRestartActivity.compositionId, postRestartConversation.compositionId);

    // 4b. While Chat is hidden (browser is on Activity), create another Task so a `tasks` freshness invalidation lands off-tab,
    //     then switch back to #chat-tab and confirm Chat flushes refreshNotices() and displays the new notice immediately.
    const hiddenNoticeScriptPath = join(root, 'hidden-notice.fixture.json');
    await writeFile(hiddenNoticeScriptPath, JSON.stringify({
      steps: [
        {
          name: 'create_task',
          args: {
            title: 'Deferred notice task',
            blueprint: 'review',
            task: 'fixture:finish',
          },
        },
      ],
    }));
    const hiddenTurnRes = await fetch(`${relay.base}/api/turns`, {
      method: 'POST',
      headers: {
        ...basicFor(OWNER),
        'content-type': 'application/json',
        'x-manolo-request': '1',
      },
      body: JSON.stringify({ id: 'turn-hidden-notice', text: `fixture-tool-script:${hiddenNoticeScriptPath}` }),
    });
    assert.equal(hiddenTurnRes.status, 200);
    await until(async () => {
      const evRes = await fetch(`${relay.base}/api/tasks/events`, { headers: basicFor(OWNER) });
      if (!evRes.ok) return false;
      const body = await evRes.json();
      return Array.isArray(body.events) && body.events.some((row) => typeof row.text === 'string' && row.text.includes('Deferred notice task'));
    }, 'deferred task notice was not recorded while on Activity');
    await sleep(300);
    await run(`document.querySelector('#chat-tab')?.click()`);
    await wait(
      `document.querySelector('#chat-panel')?.innerText.includes('Deferred notice task')`,
      'Chat did not flush deferred Task notice after returning from Activity tab',
    );

    // 5. MOBILE (390x844) direct links (?task=, ?section=activity, ?section=capabilities&blueprint=) + Back round-trip + no horizontal overflow.
    await command('Emulation.setDeviceMetricsOverride', MOBILE);
    await command('Page.navigate', { url: `${relay.base}/?task=${taskId}` });
    await wait(`document.querySelector('#tasks-panel [data-task-heading]')?.textContent?.includes('Unified execution task')`, 'Mobile direct ?task= link failed');
    const mobileTaskMetrics = await run(`(() => {
      const back = [...document.querySelectorAll('#tasks-panel button')].find(b => b.textContent?.trim() === 'Back to tasks');
      const rect = back?.getBoundingClientRect();
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        backVisible: Boolean(rect && rect.width > 0 && rect.height >= 44 && rect.right <= window.innerWidth),
        listHidden: getComputedStyle(document.querySelector('#tasks-panel [data-task-list-pane]')).display === 'none',
      };
    })()`);
    assert.equal(mobileTaskMetrics.backVisible, true, 'Mobile Back button must be visible and >= 44px');
    assert.equal(mobileTaskMetrics.listHidden, true, 'Mobile list pane should hide when detail is open');
    assert.ok(mobileTaskMetrics.scrollWidth <= mobileTaskMetrics.innerWidth, `Mobile detail overflowed: ${JSON.stringify(mobileTaskMetrics)}`);

    // Mobile Capabilities deep link from Task detail + browser Back round-trip:
    await run(`document.querySelector('#tasks-panel [data-blueprint-link="review"]')?.click()`);
    await wait(`Boolean(document.querySelector('#capabilities-panel [data-targeted-blueprint="true"][open]'))`, 'Mobile Capabilities deep link did not open target Blueprint');
    assert.match(await run('location.search'), /^\?section=capabilities&blueprint=review/);
    await run(`history.back()`);
    await wait(`document.querySelector('#tasks-panel [data-task-heading]')?.textContent?.includes('Unified execution task')`, 'Browser Back from Capabilities did not return to Task detail');

    // Mobile Back button returns to list:
    await run(`([...document.querySelectorAll('#tasks-panel button')].find(b => b.textContent?.trim() === 'Back to tasks'))?.click()`);
    await wait(`Boolean(document.querySelector('#tasks-panel [data-task-id="${taskId}"]') || document.querySelector('#tasks-panel [aria-label="Task scope"]'))`, 'Mobile Back button did not return to Tasks list');

    // Mobile ?section=activity direct link + drill-in + Back to activity:
    await command('Page.navigate', { url: `${relay.base}/?section=activity` });
    await wait(`document.querySelector('#activity-tab')?.getAttribute('aria-selected') === 'true'`, 'Mobile ?section=activity did not select Activity');
    await wait(`Boolean(document.querySelector('#activity-panel [data-task-id="${taskId}"]'))`, 'Mobile Activity feed did not render task');
    await run(`document.querySelector('#activity-panel [data-task-id="${taskId}"] [data-task-title]')?.click()`);
    await wait(`document.querySelector('#activity-panel [data-task-heading]')?.textContent?.includes('Unified execution task')`, 'Mobile Activity drill-in failed');
    await run(`([...document.querySelectorAll('#activity-panel button')].find(b => b.textContent?.trim() === 'Back to activity'))?.click()`);
    await wait(`!document.querySelector('#activity-panel [data-task-heading]')`, 'Mobile Back to activity did not close detail');
    assert.equal(await run(`document.querySelector('#activity-tab')?.getAttribute('aria-selected')`), 'true');

    // Mobile ?section=capabilities&blueprint=review direct link:
    await command('Page.navigate', { url: `${relay.base}/?section=capabilities&blueprint=review` });
    await wait(`Boolean(document.querySelector('#capabilities-panel [data-targeted-blueprint="true"][open]'))`, 'Mobile direct ?section=capabilities&blueprint=review failed');
    assert.deepEqual(security, [], `Unexpected security/CSP issues: ${JSON.stringify(security)}`);
  },
);

test(
  'Acceptance #2 & #3: Server-side auth/redaction and explicit UI states for revoked access (403), unavailable worker (503), legacy metadata, and expired artifacts (404/410)',
  { timeout: 180_000, skip },
  async (t) => {
    assert.ok(existsSync(join(builtDir, 'index.html')), `MANOLO_NEXT_WORKSPACE_DIR (${builtDir}) has no index.html; build web/out first`);
    const root = await mkdtemp(join(tmpdir(), 'manolo-104-edge-'));
    const workerDir = join(root, 'worker');
    const relayDir = join(root, 'relay');
    await mkdir(workerDir, { recursive: true });
    await mkdir(relayDir, { recursive: true });
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

    const blueprintsDir = await createBlueprintBundle(root);
    // Seed:
    // 1. Owner's active task with an expired Inbox preview asset (created_at past retention window) + tool image ref in transcript
    // 2. Owner's legacy task (no blueprint, no snapshot, no plan, no execution, no evidence)
    // 3. Foreign owner's private task with secret text (must never be reachable by OWNER)
    const now = Date.now();
    const expiredIso = new Date(now - 30 * 86_400_000).toISOString();
    const setup = openTaskStore(new DatabaseSync(join(workerDir, 'harness.sqlite')));
    const turnSetup = openTurnStore(join(workerDir, 'harness.sqlite'));
    let ownerTaskId;
    let legacyTaskId;
    let foreignTaskId;
    let ownerSessionId;
    let expiredAssetId;
    let reportItemId;
    try {
      const ownerTask = setup.create({
        key: 'edge-owner-task',
        owner: OWNER,
        agent: AGENT,
        scope: scopeOf(OWNER),
        originTurnId: 'origin-edge',
        title: 'Owner active report task',
        input: 'fixture:finish',
        finishRequired: true,
        now,
      });
      ownerTaskId = ownerTask.id;
      const claimed = setup.claim(now + 1);
      assert.equal(claimed.id, ownerTaskId);
      ownerSessionId = `task-session-${ownerTaskId}`;
      setup.bindTaskSession({ taskId: ownerTaskId, executionId: claimed.execution_id, sessionId: ownerSessionId, now: now + 2 });
      setup.recordAdmission({ taskId: ownerTaskId, executionId: claimed.execution_id, submissionId: 'sub-edge-1', now: now + 3 });

      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2Z0AAAAASUVORK5CYII=',
        'base64',
      );
      const parked = setup.park({
        taskId: ownerTaskId,
        executionId: claimed.execution_id,
        submissionId: 'sub-edge-1',
        kind: 'report',
        title: 'Report with expired preview',
        body: '![Expired chart](./chart.png)',
        readImage: (source) => (source === './chart.png' ? png : undefined),
        key: 'park-expired-asset',
        now: now + 4,
      });
      reportItemId = parked.itemId;
      // Backdate the asset so it is past PREVIEW_ASSET_TTL_MS and expires on read (`404`).
      setup.db.prepare('UPDATE task_preview_assets SET created_at=? WHERE task_id=?').run(expiredIso, ownerTaskId);

      // Seed a legacy standalone task with no Blueprint, no snapshot, no plan, no execution, no evidence.
      const legacy = setup.create({
        key: 'edge-legacy-task',
        owner: OWNER,
        agent: AGENT,
        scope: scopeOf(OWNER),
        originTurnId: 'origin-legacy',
        title: 'Legacy standalone record',
        input: 'Run legacy check without Blueprint or plan.',
        finishRequired: false,
        now: now + 5,
      });
      legacyTaskId = legacy.id;
      setup.db.prepare(
        "UPDATE task_ledger SET status='done', outcome='Completed legacy work.', execution_id=NULL WHERE id=?",
      ).run(legacyTaskId);

      // Seed 26 done tasks (> HISTORY_PAGE=25) so History/Activity render a pagination cursor ("Load more history").
      for (let i = 0; i < 26; i += 1) {
        const pagedItem = setup.create({
          key: `edge-paged-task-${i}`,
          owner: OWNER,
          agent: AGENT,
          scope: scopeOf(OWNER),
          originTurnId: `origin-paged-${i}`,
          title: `Paged history task ${i}`,
          input: 'Done legacy item.',
          finishRequired: false,
          now: now - (30 - i) * 1000,
        });
        setup.db.prepare("UPDATE task_ledger SET status='done', outcome='Done.' WHERE id=?").run(pagedItem.id);
      }

      // Seed a foreign owner's task with sensitive marker text.
      const foreign = setup.create({
        key: 'edge-foreign-task',
        owner: OTHER,
        agent: AGENT,
        scope: scopeOf(OTHER),
        originTurnId: 'origin-foreign',
        title: 'FOREIGN_SECRET_TITLE',
        input: 'FOREIGN_SECRET_PROMPT_CREDENTIAL',
        finishRequired: false,
        now: now + 6,
      });
      foreignTaskId = foreign.id;

      turnSetup.admit({
        owner: OTHER,
        agent: AGENT,
        clientId: 'foreign-turn-1',
        piTurn: derive('web', OTHER, AGENT, 'foreign-turn-1'),
        text: 'FOREIGN_SECRET_TURN',
      });
    } finally {
      setup.db.close();
      turnSetup.db.close();
    }

    const otherRelayDir = join(root, 'relay-other');
    const revokedRelayDir = join(root, 'relay-revoked');
    await mkdir(otherRelayDir, { recursive: true });
    await mkdir(revokedRelayDir, { recursive: true });
    let worker = startWorker(t, workerDir, { blueprintsDir, owners: [OWNER, OTHER], taskTickMs: 0 });
    const listening = await worker.waitListening();
    const relay = await startRelay(t, { dataDir: relayDir, workerUrl: listening.url, owners: [OWNER] });
    const otherRelay = await startRelay(t, { dataDir: otherRelayDir, workerUrl: listening.url, owners: [OTHER] });
    const revokedRelay = await startRelay(t, { dataDir: revokedRelayDir, workerUrl: listening.url, owners: [REVOKED] });

    // A. Server-side authorization & redaction across ALL routes:
    //    1) Foreign owner (OTHER vs OWNER) isolation -> 404, zero secret leaks.
    for (const path of [
      `/api/tasks/${foreignTaskId}`,
      `/api/tasks/${foreignTaskId}?details=1`,
      `/api/agent-workspace/v2/tasks/${foreignTaskId}`,
      `/api/turns/foreign-turn-1`,
      `/api/sessions/nonexistent-foreign`,
    ]) {
      const res = await fetch(`${relay.base}${path}`, { headers: basicFor(OWNER) });
      assert.equal(res.status, 404, `expected 404 for foreign resource ${path}, got ${res.status}`);
      const text = await res.text();
      assert.equal(text.includes('FOREIGN_SECRET'), false, `foreign secret leaked on ${path}`);
    }
    const otherReadingOwner = await fetch(`${otherRelay.base}/api/tasks/${ownerTaskId}`, { headers: basicFor(OTHER) });
    assert.equal(otherReadingOwner.status, 404, 'OTHER must get 404 on OWNER task');
    for (const listPath of ['/api/tasks', '/api/agent-workspace/v2/tasks', '/api/sessions', '/api/turns', '/api/tasks/events']) {
      const res = await fetch(`${relay.base}${listPath}`, { headers: basicFor(OWNER) });
      assert.equal(res.status, 200, `list route ${listPath} failed`);
      const text = await res.text();
      assert.equal(text.includes('FOREIGN_SECRET'), false, `foreign secret leaked in ${listPath}`);
    }

    //    2) Revoked membership (`REVOKED` not in worker's owners set) -> 403 membership_revoked across ALL endpoints!
    for (const path of [
      '/api/tasks',
      `/api/tasks/${ownerTaskId}`,
      `/api/tasks/${ownerTaskId}?details=1`,
      `/api/tasks/${ownerTaskId}?image=1.0`,
      '/api/agent-workspace/v2/tasks',
      '/api/agent-workspace/v2/branches',
      '/api/agent-workspace/v2/branches/1',
      `/api/agent-workspace/v2/tasks/${ownerTaskId}`,
      '/api/sessions',
      '/api/turns',
      '/api/turns/any-turn',
      '/api/turn-image/any-turn/0',
      '/api/tasks/events',
    ]) {
      const res = await fetch(`${revokedRelay.base}${path}`, { headers: basicFor(REVOKED) });
      assert.equal(res.status, 403, `expected 403 for revoked principal on ${path}, got ${res.status}`);
      const body = await res.json();
      assert.equal(body.code, 'membership_revoked', `expected membership_revoked code on ${path}, got ${JSON.stringify(body)}`);
    }

    // B. Chromium UI checks for Legacy Metadata, Expired Artifacts, Revoked Access (403), and Unavailable Worker (503):
    const { command, run, security } = await workspaceChromium(t);
    const wait = await createPageWait(run);
    await command('Network.setExtraHTTPHeaders', { headers: basicFor(OWNER) });
    await command('Emulation.setDeviceMetricsOverride', DESKTOP);

    // 1. Missing legacy metadata: no Blueprint, no snapshot, no plan, no execution, no evidence -> explicit unavailable notices.
    await command('Page.navigate', { url: `${relay.base}/?task=${legacyTaskId}` });
    await wait(`document.querySelector('#tasks-panel [data-task-heading]')?.textContent?.includes('Legacy standalone record')`, 'Legacy task did not open');
    const legacyState = await run(`(() => {
      const p = document.querySelector('#tasks-panel');
      return {
        blueprintLegacy: p?.querySelector('[data-blueprint-legacy="true"]')?.textContent ?? '',
        planUnavailable: p?.querySelector('[data-plan-metadata="unavailable"]')?.textContent ?? '',
        execUnavailable: p?.querySelector('[data-execution-metadata="unavailable"]')?.textContent ?? '',
        hasBlueprintLink: Boolean(p?.querySelector('[data-blueprint-link]')),
        hasPlanView: Boolean(p?.querySelector('[data-plan-view="true"]')),
      };
    })()`);
    assert.match(legacyState.blueprintLegacy, /Blueprint metadata unavailable/);
    assert.match(legacyState.planUnavailable, /no declarative plan metadata recorded/);
    assert.match(legacyState.execUnavailable, /Execution: not yet admitted|Execution metadata unavailable/);
    assert.equal(legacyState.hasBlueprintLink, false);
    assert.equal(legacyState.hasPlanView, false);

    // Open Execution -> Evidence on legacy task -> explicitly says Unavailable (not passed/empty).
    await run(`document.querySelector('#tasks-panel [data-execution="true"] > summary')?.click()`);
    await wait(`Boolean(document.querySelector('#tasks-panel [data-execution-evidence="true"]'))`, 'Evidence disclosure missing on legacy task');
    const legacyEvidenceSummary = await run(`document.querySelector('#tasks-panel [data-execution-evidence="true"] > summary')?.textContent ?? ''`);
    assert.match(legacyEvidenceSummary, /Unavailable/);

    // 2. Expired artifact in Inbox report image (real expired asset returning 404 -> explicit expired-artifact notice):
    await command('Page.navigate', { url: `${relay.base}/?inbox=task:${reportItemId}` });
    await wait(`Boolean(document.querySelector('#inbox-panel [data-inbox-picture="0"][data-artifact-state="expired"]'))`, 'Expired Inbox picture did not render explicit expired notice');
    const expiredPictureText = await run(`document.querySelector('#inbox-panel [data-inbox-picture="0"]')?.textContent ?? ''`);
    assert.match(expiredPictureText, /expired or is no longer available/);

    // Also verify Execution tool image returning 410 shows explicit expired notice instead of broken image icon:
    await command('Page.navigate', { url: `${relay.base}/?task=${ownerTaskId}` });
    await wait(`document.querySelector('#tasks-panel [data-task-heading]')?.textContent?.includes('Owner active report task')`, 'Owner active report task did not open');
    await run(`(() => {
      const origFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input?.url ?? '';
        if (url.includes('details=1')) {
          return new Response(JSON.stringify({
            entries: [{
              role: 'assistant',
              text: 'Generated preview artifact.',
              tools: [{
                name: 'render_mockup',
                status: 'ok',
                images: [{ entryId: 1, index: 0, mimeType: 'image/png' }],
              }],
            }],
            truncated: false,
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (url.includes('image=1.0')) {
          return new Response(JSON.stringify({ error: 'expired' }), { status: 410, headers: { 'content-type': 'application/json' } });
        }
        return origFetch(input, init);
      };
      return true;
    })()`);
    await run(`document.querySelector('#tasks-panel [data-execution="true"] > summary')?.click()`);
    await wait(`Boolean(document.querySelector('#tasks-panel details.tool-activity > summary'))`, 'Tool activity disclosure did not render');
    await run(`document.querySelector('#tasks-panel details.tool-activity > summary')?.click()`);
    await wait(`Boolean(document.querySelector('#tasks-panel details.tool-card > summary'))`, 'Tool card disclosure did not render');
    await run(`document.querySelector('#tasks-panel details.tool-card > summary')?.click()`);
    await wait(`Boolean(document.querySelector('#tasks-panel [data-artifact-state="expired"]'))`, 'Expired execution tool image did not show explicit expired notice');
    assert.match(
      await run(`document.querySelector('#tasks-panel [data-artifact-state="expired"]')?.textContent ?? ''`),
      /expired or no longer available/i,
    );

    // 3. Revoked access (403 membership_revoked): load History with pagination ("Load more history"), then restart worker
    //    without OWNER and click a History row (triggers applyDetail without loadTasks) -> must clear stale detail, rows, AND Load more history!
    await command('Page.navigate', { url: `${relay.base}/?section=tasks` });
    await wait(`Boolean(document.querySelector('#tasks-panel [aria-label="Task scope"]'))`, 'Tasks panel did not open');
    await run(`([...document.querySelectorAll('#tasks-panel [aria-label="Task scope"] button')].find(b => b.textContent?.trim() === 'History'))?.click()`);
    await wait(
      `Boolean([...document.querySelectorAll('#tasks-panel button')].find(b => b.textContent?.includes('Load more history')))`,
      'Load more history button did not appear for 26+ done tasks',
    );
    await worker.stop();
    worker = startWorker(t, workerDir, { blueprintsDir, owners: [OTHER], port: listening.port, taskTickMs: 0 });
    await worker.waitListening();
    await run(`document.querySelector('#tasks-panel [data-task-list-pane] [data-task-id] [data-task-title]')?.click()`);
    await wait(`Boolean(document.querySelector('#tasks-panel [data-task-forbidden="true"][data-forbidden-code="membership_revoked"]'))`, '403 membership_revoked banner did not appear');
    const afterRevoked = await run(`(() => {
      const p = document.querySelector('#tasks-panel');
      return {
        heading: p?.querySelector('[data-task-heading]')?.textContent?.trim() ?? '',
        hasDetailState: Boolean(p?.querySelector('[data-detail-state]')),
        hasExecutionId: Boolean(p?.querySelector('[data-task-execution-id]')),
        listRowCount: p?.querySelectorAll('[data-task-list-pane] [data-task-id]').length ?? 0,
        hasLoadMore: Boolean([...(p?.querySelectorAll('button') ?? [])].find(b => b.textContent?.includes('Load more history') || b.textContent?.includes('Load older activity'))),
        taskForbidden: p?.querySelector('[data-task-forbidden="true"]')?.textContent ?? '',
        tasksForbidden: p?.querySelector('[data-tasks-forbidden="true"]')?.textContent ?? '',
      };
    })()`);
    assert.equal(afterRevoked.hasDetailState, false, '403 must clear stale detail state');
    assert.equal(afterRevoked.hasExecutionId, false, '403 must clear stale executionId');
    assert.equal(afterRevoked.listRowCount, 0, '403 membership_revoked must clear stale list rows');
    assert.equal(afterRevoked.hasLoadMore, false, '403 membership_revoked in applyDetail must clear Load more history pagination');
    assert.match(afterRevoked.taskForbidden, /Access revoked \(403\)/);
    assert.match(afterRevoked.tasksForbidden, /Access revoked \(403\)/);

    // 4. Unavailable worker (503): stop worker completely so real relay returns 503 across Tasks, Activity, Task detail, and Inbox!
    await worker.stop();
    await command('Page.navigate', { url: `${relay.base}/?task=${ownerTaskId}` });
    await wait(`Boolean(document.querySelector('#tasks-panel [data-worker-unavailable="true"]'))`, 'Worker unavailable banner did not appear on 503');
    const tasks503 = await run(`document.querySelector('#tasks-panel')?.innerText ?? ''`);
    assert.match(tasks503, /Worker unavailable/);
    assert.equal(tasks503.includes('No active tasks.'), false, '503 outage must not read as empty list');
    assert.equal(tasks503.includes('This task is no longer available.'), false, '503 outage must not read as 404');

    // Activity on 503:
    await command('Page.navigate', { url: `${relay.base}/?section=activity` });
    await wait(`Boolean(document.querySelector('#activity-panel [data-worker-unavailable="true"]'))`, 'Activity did not show Worker unavailable on 503');
    const activity503 = await run(`document.querySelector('#activity-panel')?.innerText ?? ''`);
    assert.match(activity503, /Worker unavailable/);
    assert.equal(activity503.includes('No task activity loaded yet.'), false, '503 outage in Activity must not read as empty');

    // Inbox on 503:
    await run(`document.querySelector('#inbox-tab')?.click()`);
    await wait(`Boolean(document.querySelector('#inbox-panel [data-worker-unavailable="true"]'))`, 'Inbox did not show Worker unavailable on 503');
    const inbox503 = await run(`document.querySelector('#inbox-panel')?.innerText ?? ''`);
    assert.match(inbox503, /Worker unavailable/);
    assert.equal(inbox503.includes('This relay does not list questions or Task items'), false, '503 outage in Inbox must not claim relay lacks feature');
    assert.deepEqual(security, [], `Unexpected security/CSP issues: ${JSON.stringify(security)}`);
  },
);
