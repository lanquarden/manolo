import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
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

// The mixed-version proof: a **new** worker and the **built** workspace, served by the relay that is deployed today.
//
// The relay this test starts is not this checkout's `src/relay.mjs` and not a fake of it. It is the tree at
// `BASELINE_RELAY_COMMIT`, extracted from this repository's own history and run unmodified - the commit the owner's
// deployment is on, whose route table predates this feature entirely (it has no Inbox preview route, and no notion of a
// preview asset). The worker is this checkout's real worker with a real ledger; the browser is the built `web/out` export.
// What is asserted is therefore the thing a deployment needs: the preview's two reads are answered by a relay that has
// never heard of them, because they live under the delegated `/api/agent-workspace/v1/…` prefix that relay forwards and
// whose routes the worker owns.
//
// Two halves, because they fail for different reasons:
//   - the reads themselves over real HTTP through that relay (payload, one picture per read, scoping and refusals);
//   - the built UI drawing them, when an export is available (`MANOLO_NEXT_WORKSPACE_DIR`), since only a browser can say
//     that the CSP the deployed relay sets allows the picture to be drawn at all.
//
// Everything is benign synthetic data: two flat-colour 4x3 PNGs and one two-node flowchart, all from the repository's own
// fixtures. Nothing here touches a deployment, a registry, a cluster or a real credential.

// The relay the owner's deployment is on: "Delegate workspace counts and Task lists to the agent worker (#48)". It is the
// keep-out baseline for this change - the version that does not know the preview's payload route, its picture route or its
// schema, and that must not have to be updated for the workspace to draw one.
const BASELINE_RELAY_COMMIT = '721b2c0d7beddf8fe3c22f9ee895bd5553f255d0';
const app = fileURLToPath(new URL('../', import.meta.url));
const workerPath = fileURLToPath(new URL('../src/worker.mjs', import.meta.url));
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

// The baseline relay's own source tree, extracted from history rather than copied: `git archive` writes exactly the tree
// that commit names, so what runs below is that revision's relay and nothing of this checkout's. `node_modules` is the one
// thing symlinked in, because the image's dependencies are not part of a source tree - and they are unchanged by this
// change (`package.json` and `package-lock.json` are byte-identical between the two revisions).
function baselineRelayTree() {
  const prepared = process.env.MANOLO_BASELINE_RELAY_DIR;
  if (prepared) {
    assert.ok(existsSync(join(prepared, 'src/relay.mjs')), 'MANOLO_BASELINE_RELAY_DIR must hold the baseline relay tree');
    return prepared;
  }
  try {
    execFileSync('git', ['cat-file', '-e', `${BASELINE_RELAY_COMMIT}^{commit}`], { cwd: app, stdio: 'ignore' });
  } catch {
    return undefined;
  }
  const dir = execFileSync('mktemp', ['-d'], { encoding: 'utf8' }).trim();
  try {
    const archive = execFileSync('git', ['archive', '--format=tar', BASELINE_RELAY_COMMIT], { cwd: app, maxBuffer: 256 * 1024 * 1024 });
    execFileSync('tar', ['-x', '-C', dir], { input: archive });
    execFileSync('ln', ['-s', join(app, 'node_modules'), join(dir, 'node_modules')]);
  } catch (error) {
    execFileSync('rm', ['-rf', dir]);
    throw error;
  }
  return dir;
}

const tree = baselineRelayTree();
const noBaseline = tree === undefined &&
  `the deployed baseline relay (${BASELINE_RELAY_COMMIT}) is not in this clone; fetch it or set MANOLO_BASELINE_RELAY_DIR`;

// One Task mid-run, holding one report whose mockup names a labelled pair of real PNGs and an ordinary two-node Mermaid
// flowchart. Written the way the scheduler writes it.
function seedWorker(dir, bodyMarkdown) {
  const store = openTaskStore(new DatabaseSync(join(dir, 'harness.sqlite')));
  const task = store.create({
    owner: 'owner', agent: agentId, scope: scopeOf('owner'), originTurnId: 'turn-origin', title: 'Checkout review',
    input: 'Compare the two stages', finishRequired: false, key: 'seed-baseline', now: 1_700_000_000_000,
  });
  const claimed = store.claim(Date.now());
  assert.equal(claimed.id, task.id);
  const submissionId = `submission-${task.id}`;
  store.recordAdmission({ taskId: task.id, executionId: claimed.execution_id, submissionId, now: Date.now() });
  const before = store.putPreviewAsset({ taskId: task.id, bytes: pngBytes(4, 3, [40, 120, 60]), now: Date.now() });
  const after = store.putPreviewAsset({ taskId: task.id, bytes: pngBytes(4, 3, [40, 60, 180]), now: Date.now() });
  const preview = {
    title: 'Checkout review',
    caption: 'One step, then the same step after the change.',
    frames: [{
      label: 'Before',
      blocks: [
        { kind: 'text', text: 'The first step is one panel.' },
        // A diagram is bounded source text; the workspace draws it with its own renderer from the relay's pinned vendor
        // script, exactly as Chat does.
        { kind: 'mermaid', title: 'Flow', source: 'flowchart LR\n  A[Start] --> B[End]' },
      ],
      images: {
        before: { asset: before.assetId, alt: 'Checkout panel before the change' },
        after: { asset: after.assetId, alt: 'Checkout panel after the change' },
      },
    }],
  };
  const parked = store.park({
    taskId: task.id, executionId: claimed.execution_id, kind: 'report', prompt: 'Compare the two stages, then answer.',
    preview, key: 'park-baseline', submissionId, now: Date.now(),
    ...(bodyMarkdown && {
      body: normaliseInboxBody(bodyMarkdown),
      readImage: () => pngBytes(5, 4, [20, 40, 100]),
    }),
  });
  store.db.close();
  return {
    taskId: task.id, itemId: parked.itemId, preview,
    bytes: new Map([[before.assetId, pngBytes(4, 3, [40, 120, 60])], [after.assetId, pngBytes(4, 3, [40, 60, 180])]]),
  };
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

// Normally the baseline relay run from its own tree, configured for this test's one agent and one owner. `MANOLO_DEMO` and
// `MANOLO_NEXT_WORKSPACE_DIR` are the relay's own long-standing local-export posture: they let it serve a built export
// under `/next-workspace/` behind the same owner check and the same CSP, so the browser half needs nothing the deployed
// relay does not already do.
async function startRelay(t, workerUrl, relayTree = tree) {
  const dataDir = await mkdtemp(join(tmpdir(), 'manolo-baseline-relay-data-'));
  t.after(() => rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const config = join(dataDir, 'relay.json');
  await writeFile(config, JSON.stringify({
    // The baseline relay allows one browser owner per agent, and it refuses a credential two entries share, so this test has
    // one owner at the relay. The cross-owner case is asserted against the pod itself below, where the scope is derived.
    agents: { primary: { url: workerUrl, tokenEnv: 'PRIMARY_TOKEN' } },
    owners: { owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } },
    routes: [], inbox: [],
  }));
  const child = spawn(process.execPath, [join(relayTree, 'src/relay.mjs')], {
    cwd: relayTree, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, ...RELAY_ENV, MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: dataDir,
      MANOLO_DEMO: '1', MANOLO_COOKIE_SECURE: '0', MANOLO_WORK_SESSION_AGENT: 'primary',
      ...(builtDir ? { MANOLO_NEXT_WORKSPACE_DIR: builtDir } : {}),
      PRIMARY_TOKEN, OWNER_PASSWORD: PASSWORD, TESTER_PASSWORD: TESTER_PASSWORD, PORT: '0', MANOLO_INTERNAL_PORT: '0',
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

// The browser's own two read paths, spelled exactly as `web/features/inbox/preview-model.ts` spells them: under the
// delegated prefix, with the Inbox item as the one query parameter.
const payloadPath = (taskId, itemId) => `/api/agent-workspace/v1/inbox/${taskId}/preview?item=${itemId}`;
const picturePath = (taskId, itemId, assetId) => `/api/agent-workspace/v1/inbox/${taskId}/preview/${assetId}?item=${itemId}`;

test('the preview reads through the deployed baseline relay, unmodified', {
  timeout: 120_000,
  skip: noBaseline,
}, async t => {
  // The tree really is the baseline: it knows a preview *payload* route but no picture route, and its own preview contract is
  // the one from before this feature (no before/after pairs, no Mermaid block). That is what makes the checks below a
  // compatibility proof rather than a second copy of the current relay.
  const baselineRelay = execFileSync('cat', [join(tree, 'src/relay.mjs')], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const baselinePreview = execFileSync('cat', [join(tree, 'src/inbox-preview.mjs')], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert.equal(baselineRelay.includes('/preview\\/([0-9a-f]{32})'), false,
    'the baseline relay has no picture route of its own');
  assert.equal(baselinePreview.includes('mermaid'), false, 'and its preview contract predates the diagram block');
  assert.match(baselineRelay, /AGENT_WORKSPACE_MAX_SEGMENTS = 4/, 'the delegated prefix is forwarded as four canonical segments');

  const dir = await mkdtemp(join(tmpdir(), 'manolo-baseline-worker-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const seeded = seedWorker(dir);
  const { url } = launchWorker(t, dir);
  const worker = await url();
  const { base } = await startRelay(t, worker);

  const get = (path, headers = basic) => fetch(`${base}${path}`, { headers, signal: AbortSignal.timeout(10_000) });

  // The routes the workspace used before this change do not answer the shape it needs now: the baseline relay has no picture
  // route at all (404), and its payload route validates against the *old* contract, so a payload with a pair and a diagram is
  // refused by the relay itself (503). This is the reason the reads moved onto the delegated prefix.
  assert.equal((await get(`/api/tasks/${seeded.taskId}/inbox/${seeded.itemId}/preview/${[...seeded.bytes.keys()][0]}`)).status, 404,
    'the deployed relay has no preview picture route');
  const oldPayload = await get(`/api/tasks/${seeded.taskId}/inbox/${seeded.itemId}/preview`);
  assert.equal(oldPayload.status, 503, 'the deployed relay refuses a payload its own preview contract does not know');

  // The payload, through the delegated prefix the baseline relay already forwards: the worker's own answer, as JSON, with
  // the relay's own no-store and CSP around it.
  const payload = await get(payloadPath(seeded.taskId, seeded.itemId));
  assert.equal(payload.status, 200);
  assert.match(payload.headers.get('content-type'), /^application\/json/);
  assert.equal(payload.headers.get('cache-control'), 'no-store');
  assert.match(payload.headers.get('content-security-policy'), /img-src 'self'/);
  assert.deepEqual(await payload.json(), { preview: seeded.preview });

  // One picture per read: a JSON envelope the baseline relay forwarded unchanged, whose bytes are the capture's.
  for (const [assetId, expected] of seeded.bytes) {
    const picture = await get(picturePath(seeded.taskId, seeded.itemId, assetId));
    assert.equal(picture.status, 200);
    assert.match(picture.headers.get('content-type'), /^application\/json/);
    assert.equal(picture.headers.get('cache-control'), 'no-store');
    const { asset } = await picture.json();
    assert.deepEqual([asset.mime, asset.width, asset.height, asset.bytes], ['image/png', 4, 3, expected.length]);
    assert.deepEqual(Buffer.from(asset.data, 'base64'), expected);
    // The envelope is a document, not an image body: the relay's generic passthrough is what carries it, and it fits.
    const envelope = JSON.stringify({ asset });
    assert.ok(envelope.length < 1_048_576, 'one picture stays inside the relay\'s answer cap');
  }

  // The scoping the ledger does still holds through two processes: another item, another Task's id with this item's, and an
  // id this item never named are the same 404 the browser words as "could not be loaded", and a write is refused by the
  // relay's own vocabulary before it reaches the pod.
  for (const path of [
    payloadPath(seeded.taskId, id()),
    payloadPath(id(), seeded.itemId),
    picturePath(seeded.taskId, seeded.itemId, 'f'.repeat(32)),
    picturePath(seeded.taskId, id(), [...seeded.bytes.keys()][0]),
  ]) {
    assert.equal((await get(path)).status, 404, path);
  }
  const write = await fetch(`${base}${payloadPath(seeded.taskId, seeded.itemId)}`, { method: 'POST', headers: basic });
  assert.equal(write.status, 405);
  assert.equal(write.headers.get('allow'), 'GET');

  // Another owner is another *scope* in the worker, and the baseline relay allows only one browser owner per agent, so that
  // half is asserted against the pod the relay forwards to: the same delegated path, the same bearer, a different asserted
  // owner, and the same 404 the owner's own read gives for an item that is not theirs.
  const theirHeaders = { authorization: `Bearer ${PRIMARY_TOKEN}`, 'x-manolo-owner': 'tester' };
  for (const path of [
    `${worker}/v1/owner-workspace/inbox/${seeded.taskId}/preview?item=${seeded.itemId}`,
    `${worker}/v1/owner-workspace/inbox/${seeded.taskId}/preview/${[...seeded.bytes.keys()][0]}?item=${seeded.itemId}`,
  ]) {
    const answer = await fetch(path, { headers: theirHeaders, signal: AbortSignal.timeout(10_000) });
    assert.equal(answer.status, 404, 'another owner’s read of this item is the same 404 as a missing one');
  }
});

test('the built workspace draws the payload, its pair and its diagram through the baseline relay', {
  timeout: 120_000,
  skip: (!builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export') || noBaseline,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-baseline-browser-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const seeded = seedWorker(dir);
  const { url } = launchWorker(t, dir);
  const { base } = await startRelay(t, await url());
  const { command, run, security, requests } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: basic });
  await command('Emulation.setDeviceMetricsOverride', { width: 900, height: 1200, deviceScaleFactor: 1, mobile: false });
  await command('Page.navigate', { url: `${base}/next-workspace/` });
  const wait = async (js, label) => {
    for (let attempt = 0; attempt < 240; attempt++) {
      if (await run(js)) return;
      await sleep(50);
    }
    assert.fail(label);
  };
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the workspace did not load');
  await run(`document.querySelector('#inbox-tab').click()`);
  await wait(`document.querySelectorAll('#inbox-panel [data-list="reports"] > li').length === 1`, 'the report card did not load');

  const card = `document.querySelector('#inbox-panel [data-card="task:${seeded.itemId}"]')`;
  const preview = `${card}.querySelector('details[data-preview-frames]')`;
  const summary = `${preview}.querySelector(':scope > summary')`;
  assert.equal(await run(`${preview}?.dataset.previewFrames`), '1');
  // The card's own reference is the one field the baseline relay's projection owns, and it predates the pair count: it drops
  // the optional `images` field rather than refusing the row, so the card says "1 frame" and nothing more. That is the
  // additive compatibility the contract promises, and it is why a missing count is asserted rather than a wrong one.
  assert.equal(await run(`${preview}?.dataset.previewImages`), '0', 'the baseline relay\'s summary has no pair count to carry');
  assert.match(await run(`${summary}.textContent`), /Preview[\s\S]*1 frame/);

  // Open the card, then the preview: the payload read is the delegated one, and nothing was read before the owner asked.
  await run(`(() => { const disclosure = ${card}.querySelector(':scope > details');
    if (!disclosure.open) disclosure.querySelector(':scope > summary').click(); })()`);
  await wait(`${card}.querySelector(':scope > details').open`, 'the report card did not open');
  const before = requests.filter(entry => entry.url.includes('/preview')).length;
  await run(`${summary}.click()`);
  await wait(`Boolean(${preview}.querySelector('figure'))`, 'the preview did not open');

  // The picture is drawn from the JSON envelope, because the CSP the *baseline* relay sets is `img-src 'self'` and a blob:
  // URL is refused by it. The canvas is the evidence: the pixels the pod captured, and no CSP violation in the browser log.
  const stage = `${preview}.querySelector('figure > [role="group"]')`;
  await wait(`(() => {
    const pictures = [...${stage}.querySelectorAll('canvas[data-preview-picture]')];
    return pictures.length === 2 && pictures.every(picture => !picture.hidden && picture.width === 4 && picture.height === 3);
  })()`, 'the stage’s pair did not draw');
  assert.deepEqual(await run(`[...${stage}.querySelectorAll('canvas[data-preview-picture]')].map(picture => {
    const [r, g, b, a] = picture.getContext('2d').getImageData(1, 1, 1, 1).data;
    return [r, g, b, a];
  })`), [[40, 120, 60, 255], [40, 60, 180, 255]], 'the pixels are the two captures the payload names');
  assert.deepEqual(await run(`[...${stage}.querySelectorAll('canvas[data-preview-picture]')].map(picture => picture.getAttribute('aria-label'))`),
    ['Checkout panel before the change', 'Checkout panel after the change']);

  // The Mermaid block is drawn by the workspace's own renderer, from the pinned vendor script the baseline relay serves.
  await wait(`Boolean(${stage}.querySelector('svg[role="img"]'))`, 'the diagram did not render');
  assert.match(await run(`${stage}.querySelector('svg[role="img"]').textContent`), /Start[\s\S]*End/);
  assert.match(await run(`${stage}.innerText`), /Mermaid source/);
  assert.deepEqual(requests.filter(entry => entry.url.endsWith('/vendor/pele.js')).length, 1,
    'the renderer is the relay image\'s pinned one, imported once');

  // What the browser asked for, by path: the delegated payload and the two pictures, and nothing the baseline relay would
  // have had to know. Nothing left the origin, and the page's CSP was never violated.
  const paths = requests.map(entry => new URL(entry.url).pathname).filter(path => path.includes('/preview'));
  assert.deepEqual(paths.sort(), [
    `/api/agent-workspace/v1/inbox/${seeded.taskId}/preview`,
    `/api/agent-workspace/v1/inbox/${seeded.taskId}/preview/${[...seeded.bytes.keys()][0]}`,
    `/api/agent-workspace/v1/inbox/${seeded.taskId}/preview/${[...seeded.bytes.keys()][1]}`,
  ].sort());
  assert.ok(before === 0, 'an unopened preview read nothing');
  assert.deepEqual(requests.filter(entry => !entry.url.startsWith(base)), [], 'the preview loads nothing outside this origin');
  assert.deepEqual(security, [], 'the baseline relay\'s CSP was not violated by the picture or the diagram');
});

test('the current relay serves a Task’s Markdown body and records its anchored review from the real workspace', {
  timeout: 120_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-body-browser-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const seeded = seedWorker(dir, '## Follow-up\n\nCheck the **p95 latency**.\n\n![Latency chart](./chart.png)');
  const { url } = launchWorker(t, dir);
  const { base } = await startRelay(t, await url(), app);
  const inbox = await fetch(`${base}/api/inbox`, { headers: basic });
  assert.equal(inbox.status, 200);
  const inboxData = await inbox.json();
  assert.equal(inboxData.taskItems.find(item => item.id === seeded.itemId)?.hasBody, true);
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
  assert.equal(answered.hasBody, true);
  assert.match(answered.response, /p95 latency[\s\S]*Show one more sample\./);
  assert.match(answered.response, /Latency chart[\s\S]*Label the vertical axis\./);
  assert.equal(requests.filter(entry => entry.url.endsWith(`/inbox/${seeded.itemId}/respond`)).length, 1);
  assert.deepEqual(security, []);
});
