import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';

import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { RELAY_ENV, workerEnv } from '../fixtures/admission.mjs';
import { workspaceChromium } from '../fixtures/workspace-chromium.mjs';
import { renderPanes } from '../fixtures/inbox-comparison/render.mjs';
import { buildScript, normaliseScript } from '../fixtures/inbox-comparison/script.mjs';
import { startPaneServer } from '../fixtures/inbox-comparison/serve.mjs';
import { MAX_PREVIEW_BYTES, normaliseInboxPreview } from '../src/inbox-preview.mjs';
import { MAX_PREVIEW_TASK_ASSETS, MAX_PREVIEW_TASK_BYTES, rasterSize, sniffRaster } from '../src/preview-image.mjs';

// The whole of #50 in one test: a fresh, browser-equipped Task captures both sides of every one of #44's sixteen
// captured Chat stages with its own browser, posts them as one real Inbox report, and the real built workspace draws
// that report's comparison - a labelled shared stage selector and, per stage, Current and Proposed pictures side by
// side at desktop width and stacked at narrow width.
//
// What is real here: the worker process, its Chromium sidecar, the Blueprint and its tool entitlement, the ledger, every
// `preview_image`, `browser_open` and `post_inbox` call, the relay, the relay's owner-scoped preview and picture routes,
// the built `web/out` export and the browser drawing it. What is fixture: the model (a scripted sequence of tool calls,
// `MANOLO_MODE=fixture`), the two panes the Task captures (rendered by `fixtures/inbox-comparison/` from #44's own
// capture, all synthetic content), and the Task assignment that names the script.
//
// Opt-in on MANOLO_NEXT_WORKSPACE_DIR, like the other built-workspace tests: the export is what the owner would see.
// `MANOLO_TURN_STAGE_FRAMES` may point at an existing `fixtures/chat-turn-stages/run.mjs --out` directory; without it the
// test runs that fixture itself (about forty seconds on top of the captures).

const repo = fileURLToPath(new URL('../', import.meta.url));
const builtDir = process.env.MANOLO_NEXT_WORKSPACE_DIR;
const workerPath = join(repo, 'src', 'worker.mjs');
const relayPath = join(repo, 'src', 'relay.mjs');
const chromium = process.env.CHROMIUM_BIN ?? 'chromium';
const PASSWORD = 'fixture-password';
const TOKEN = 't'.repeat(32);
const authorization = `Basic ${Buffer.from(`owner:${PASSWORD}`).toString('base64')}`;
const DESKTOP = { width: 1280, height: 1000 };
const NARROW = { width: 420, height: 1200 };
// A captured pane is a 1280x900 screen; JPEG at the pod's own quality is a few tens of kilobytes, so thirty-two of them
// are expected to sit far inside the Task's 6 MiB budget. The test measures it rather than assuming it.
const CAPTURE_VIEWPORT = { width: 1280, height: 900 };
// A `live` worker needs a provider, a model and a key before it will start; entitlement is about which tools exist, so the
// values only have to be well-formed and nothing here calls them. The mode, not the model, is what the test is about.
const LIVE_MODEL_ENV = Object.freeze({
  MANOLO_PROVIDER: 'openai', MANOLO_MODEL: 'gpt-4o-mini', MANOLO_THINKING_LEVEL: 'off',
  OPENAI_API_KEY: 'sk-fixture-not-used',
});

// A relay port the worker can be pointed at before the relay exists: a worker's own tools are only offered in relay
// mode, so its environment has to name one at spawn. The probe listener is closed immediately and the relay binds it next.
const reservePort = async () => {
  const probe = createServer();
  await new Promise((ready) => probe.listen(0, '127.0.0.1', ready));
  const { port } = probe.address();
  await new Promise((done) => probe.close(done));
  return port;
};

const until = async (check, label, { attempts = 600, every = 50 } = {}) => {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const value = await check();
    if (value) return value;
    await sleep(every);
  }
  assert.fail(`Timed out: ${label}`);
};

const json = async (response) => {
  const text = await response.text();
  try { return JSON.parse(text); } catch { return { error: text.slice(0, 200) }; }
};

// The pod's own browser: a throwaway profile, no system proxy, and this test's viewport. It is the browser the worker's
// `browser_open` and `preview_image` drive; nothing else is ever opened in it.
async function startBrowser(t, { width, height }) {
  const profile = await mkdtemp(join(tmpdir(), 'manolo-comparison-profile-'));
  const child = spawn(chromium, [
    '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--no-first-run', '--disable-gpu',
    '--disable-background-networking', '--disable-component-update', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    `--window-size=${width},${height}`, '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await closed;
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  for (let attempt = 0; attempt < 200; attempt++) {
    const port = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderr)?.[1];
    if (port) return `http://127.0.0.1:${port}`;
    assert.equal(child.exitCode, null, stderr);
    await sleep(50);
  }
  assert.fail(`Chromium did not open a DevTools endpoint: ${stderr}`);
}

function launchWorker(t, dir, env) {
  const child = spawn(process.execPath, [workerPath], {
    cwd: repo, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, MANOLO_DATA_DIR: dir, MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: 'primary',
      MANOLO_AGENT_TOKEN: TOKEN, PORT: '0', MANOLO_FIXTURE_TOOLS: '1', ...env,
    },
  });
  let logs = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { logs += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { logs += chunk; });
  const closed = once(child, 'close');
  t.after(async () => { child.kill('SIGKILL'); await closed; });
  return async () => {
    for (let attempt = 0; attempt < 400; attempt++) {
      assert.equal(child.exitCode, null, logs);
      const port = /Manolo worker listening on (\d+)/.exec(logs)?.[1];
      if (port) return { url: `http://127.0.0.1:${port}`, logs: () => logs };
      await sleep(25);
    }
    assert.fail(`worker did not listen: ${logs}`);
  };
}

function launchRelay(t, { dataDir, workerUrl, dir, port }) {
  const config = join(dataDir, 'relay.json');
  return (async () => {
    await mkdir(dataDir, { recursive: true });
    await writeFile(config, JSON.stringify({
      agents: { primary: { url: workerUrl, tokenEnv: 'PRIMARY_TOKEN' } },
      owners: { owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } }, routes: [], inbox: [],
    }));
    const child = spawn(process.execPath, [relayPath], {
      cwd: repo, stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH, MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: dataDir, MANOLO_DEMO: '1',
        MANOLO_COOKIE_SECURE: '0', MANOLO_NEXT_WORKSPACE_DIR: dir, MANOLO_WORK_SESSION_AGENT: 'primary',
        PRIMARY_TOKEN: TOKEN, OWNER_PASSWORD: PASSWORD, PORT: String(port), MANOLO_INTERNAL_PORT: '0', ...RELAY_ENV,
      },
    });
    let logs = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { logs += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { logs += chunk; });
    const closed = once(child, 'close');
    t.after(async () => { child.kill('SIGKILL'); await closed; });
    for (let attempt = 0; attempt < 400; attempt++) {
      assert.equal(child.exitCode, null, logs);
      const port = /web listening on .*:(\d+)/.exec(logs)?.[1];
      if (port) return { base: `http://127.0.0.1:${port}`, logs: () => logs };
      await sleep(25);
    }
    assert.fail(`relay did not listen: ${logs}`);
  })();
}

// A Blueprint that lists the capture tool, which is the entitlement a Task needs for `preview_image`: the worker offers
// the tool only when it has a browser sidecar, and the Blueprint must name it exactly.
async function writeBlueprint(dir) {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'COMPARISON.md'), [
    'Capture both sides of every comparison stage with the shared browser and post them as one Inbox report.',
    'Open each pane with browser_open, capture it with preview_image, and name both asset ids in one preview frame.',
  ].join('\n'));
  await writeFile(join(dir, 'manifest.json'), `${JSON.stringify({
    version: 1,
    blueprints: {
      comparison: {
        description: 'Chat comparison capture: opens a fixture pane and captures it for an Inbox report.',
        role: 'task',
        files: ['COMPARISON.md'],
        tools: ['browser_open', 'preview_image', 'report_progress', 'post_inbox', 'finish'],
      },
    },
  }, null, 2)}\n`);
}

test('the full sixteen-stage Chat comparison is captured by a browser-equipped Task and drawn in the real Inbox', {
  timeout: 600_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async (t) => {
  const work = await mkdtemp(join(tmpdir(), 'manolo-inbox-comparison-'));
  t.after(() => rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  // 1. The sixteen stages, captured from the real Chat code by #44's fixture (or a directory a previous run left).
  const framesDir = process.env.MANOLO_TURN_STAGE_FRAMES ?? join(work, 'chat-turn-stages');
  if (!process.env.MANOLO_TURN_STAGE_FRAMES) {
    const run = spawn(process.execPath, [join(repo, 'fixtures/chat-turn-stages/run.mjs'), '--out', framesDir, '--no-build'], {
      cwd: repo, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env },
    });
    let logs = '';
    run.stdout.setEncoding('utf8').on('data', (chunk) => { logs += chunk; });
    run.stderr.setEncoding('utf8').on('data', (chunk) => { logs += chunk; });
    const [code] = await once(run, 'close');
    assert.equal(code, 0, `the Chat stage fixture failed:\n${logs.slice(-2000)}`);
  }
  // 2. One pane page per stage and side, plus the manifest the report is built from.
  const panes = await renderPanes({ framesDir, outDir: join(work, 'comparison'), root: repo });
  assert.equal(panes.stages.length, 16, 'the fixture captured sixteen stages');
  assert.deepEqual(panes.illustrative, [16], 'exactly the last stage is the illustrative payload');
  assert.match(panes.baseline.revision ?? '', /^[0-9a-f]{40}$/, 'the captured baseline revision is recorded');

  // 3. Serve the panes to the pod's browser, and write the script the Task follows.
  const paneServer = await startPaneServer({ dir: join(work, 'comparison') });
  t.after(() => paneServer.close());
  const script = normaliseScript(buildScript({ manifest: panes, base: paneServer.origin }));
  assert.ok(script.bytes <= MAX_PREVIEW_BYTES, `the assembled preview is ${script.bytes} bytes`);
  assert.equal(script.steps.length, 32 * 2 + 1, 'one open and one capture per pane, then the report');
  assert.equal(script.preview.frames.length, 16);
  assert.ok(script.preview.frames.every((frame) => frame.images?.before && frame.images?.after));
  const scriptPath = join(work, 'tool-script.json');
  await writeFile(scriptPath, `${JSON.stringify({ prompt: script.prompt, steps: script.steps }, null, 2)}\n`);

  // 4. A fresh, browser-equipped pod: the Blueprint that lists the tool, a real Chromium sidecar, a real worker and a
  //    real relay. The Task is created the normal way, through an owner turn that delegates it.
  const blueprints = join(work, 'blueprints');
  await writeBlueprint(blueprints);
  const dataDir = join(work, 'pod');
  await mkdir(dataDir, { recursive: true });
  const browser = await startBrowser(t, CAPTURE_VIEWPORT);
  const relayPort = await reservePort();
  const worker = await launchWorker(t, dataDir, {
    MANOLO_BROWSER_CDP: browser, MANOLO_BLUEPRINTS_DIR: blueprints, MANOLO_THINKING_LEVEL: 'medium',
    MANOLO_RELAY_URL: `http://127.0.0.1:${relayPort}`, ...workerEnv(),
  })();
  const relay = await launchRelay(t, { dataDir: join(work, 'relay'), workerUrl: worker.url, dir: builtDir, port: relayPort });
  const on = (path, init = {}) => fetch(new URL(path, relay.base), {
    ...init,
    headers: { authorization, 'x-manolo-request': '1', ...(init.body && { 'content-type': 'application/json' }), ...init.headers },
  });

  // The orchestrator's turn names the Blueprint and the assignment; the assignment carries the script path.
  const submitted = await on('/api/turns', {
    method: 'POST',
    body: JSON.stringify({
      id: 'turn-comparison',
      text: `fixture-tool:${JSON.stringify({
        name: 'create_task',
        args: { title: 'Chat comparison, sixteen stages', task: `fixture-tool-script:${scriptPath}`, blueprint: 'comparison' },
      })}`,
    }),
  });
  assert.equal(submitted.status, 200, await submitted.clone().text());

  // The Task appears in the owner's own Task list, and parks on its report once all thirty-two captures are attached.
  const task = await until(async () => {
    const list = await json(await on('/api/tasks?status=history'));
    const active = [...(list.active ?? [])];
    return active.find((entry) => entry.title === 'Chat comparison, sixteen stages');
  }, 'the delegated Task to appear');
  const detail = await until(async () => {
    const body = await json(await on(`/api/tasks/${task.id}`));
    return body.task?.items?.length ? body : undefined;
  }, 'the report item to be written', { attempts: 2400, every: 50 });
  const item = detail.task.items[0];
  assert.equal(item.kind, 'report');
  // What a routine read carries: counts, a title, and no asset id, alt text or byte.
  assert.equal(item.preview.version, 1);
  assert.equal(item.preview.frames, 16);
  assert.equal(item.preview.images, 16);
  assert.equal(JSON.stringify(detail.task).includes('"asset"'), false);

  // 5. The payload, through the relay's own owner-scoped route, is the report the script asked for.
  const payload = await on(`/api/tasks/${task.id}/inbox/${item.id}/preview`);
  assert.equal(payload.status, 200);
  const preview = normaliseInboxPreview((await json(payload)).preview);
  assert.equal(preview.frames.length, 16);
  assert.ok(preview.frames.every((frame) => frame.images && frame.label?.length > 0 && frame.blocks.length > 0));
  const ids = preview.frames.flatMap((frame) => [frame.images.before.asset, frame.images.after.asset]);
  assert.equal(ids.length, 32);
  assert.equal(new Set(ids).size, 32, 'thirty-two distinct captures');
  // Every stage still resolves after the payload was attached: all thirty-two pictures are served, in both roles, and
  // every one is one of the three inert raster types with dimensions inside the per-picture caps.
  const assets = [];
  for (const [position, assetId] of ids.entries()) {
    const response = await on(`/api/tasks/${task.id}/inbox/${item.id}/preview/${assetId}`);
    assert.equal(response.status, 200, `picture ${position + 1} is served`);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    const bytes = Buffer.from(await response.arrayBuffer());
    const mime = sniffRaster(bytes);
    assert.equal(response.headers.get('content-type'), mime, 'the type served is the type read from the bytes');
    assert.ok(['image/png', 'image/jpeg', 'image/webp'].includes(mime));
    const size = rasterSize(bytes, mime);
    assert.ok(size && size.width <= 2400 && size.height <= 2400 && size.width * size.height <= 2_400_000,
      `picture ${position + 1} is inside the pixel caps: ${JSON.stringify(size)}`);
    assets.push({ assetId, bytes: bytes.length, mime, ...size });
  }
  const totalBytes = assets.reduce((sum, asset) => sum + asset.bytes, 0);
  assert.ok(assets.length <= MAX_PREVIEW_TASK_ASSETS, `${assets.length} captures fit the per-Task count`);
  assert.ok(totalBytes <= MAX_PREVIEW_TASK_BYTES, `${totalBytes} bytes fit the per-Task byte budget`);
  process.stdout.write(`inbox comparison: ${assets.length} pictures, ${totalBytes} bytes, ` +
    `${assets[0].width}x${assets[0].height} ${assets[0].mime}, payload ${script.bytes} bytes\n`);
  // A picture of another item, another Task or nothing at all is the same 404: the route is scoped by all three.
  for (const foreign of ['0'.repeat(32), ids[0].toUpperCase(), 'not-an-id']) {
    const response = await on(`/api/tasks/${task.id}/inbox/${item.id}/preview/${foreign}`).catch(() => undefined);
    assert.ok(!response || response.status === 404, `a foreign id is not served (${foreign})`);
  }
  // The same payload and the same pictures are served under the delegated prefix the workspace uses now, which is the
  // read path a relay deployed before this feature already forwards: the payload comes back byte for byte, and one
  // picture comes back as the bounded JSON envelope the browser decodes.
  const delegated = await on(`/api/agent-workspace/v1/inbox/${task.id}/preview?item=${item.id}`);
  assert.equal(delegated.status, 200);
  const delegatedPayload = await json(delegated);
  assert.equal(JSON.stringify(delegatedPayload.preview), JSON.stringify(preview));
  const delegatedAsset = await json(await on(`/api/agent-workspace/v1/inbox/${task.id}/preview/${ids[0]}?item=${item.id}`));
  assert.deepEqual([delegatedAsset.asset.mime, delegatedAsset.asset.bytes], [assets[0].mime, assets[0].bytes]);
  assert.deepEqual([delegatedAsset.asset.width, delegatedAsset.asset.height], [assets[0].width, assets[0].height]);
  const answered = await (await on(`/api/tasks/${task.id}/inbox/${item.id}/preview/${ids[0]}`)).arrayBuffer();
  assert.deepEqual(Buffer.from(delegatedAsset.asset.data, 'base64'), Buffer.from(answered), 'the envelope carries the same bytes');

  // 6. The real built workspace draws it. The owner's browser is this test's own Chromium; the page is the export the
  //    relay serves, and every picture it shows came back through the relay's routes above.
  const { command, run, security, requests } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
  await command('Emulation.setDeviceMetricsOverride', { width: DESKTOP.width, height: DESKTOP.height, deviceScaleFactor: 1, mobile: false });
  await command('Page.navigate', { url: `${relay.base}/next-workspace/` });
  const wait = async (js, label) => {
    for (let attempt = 0; attempt < 300; attempt++) {
      if (await run(js)) return;
      await sleep(50);
    }
    assert.fail(label);
  };
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the workspace did not load');
  await run(`document.querySelector('#inbox-tab').click()`);
  // A card is keyed by the *item*, not the Task: one Task can open several items in turn.
  const card = `document.querySelector('#inbox-panel [data-card="task:${item.id}"]')`;
  await wait(`Boolean(${card})`, 'the report card did not load');
  const disclosure = `${card}.querySelector(':scope > details')`;
  await run(`(() => { const node = ${disclosure}; if (node && !node.open) node.querySelector(':scope > summary').click(); })()`);
  await wait(`${disclosure}?.open === true`, 'the report card did not open');
  const panel = `${card}.querySelector('details[data-preview-frames]')`;
  assert.equal(await run(`${panel}?.dataset.previewFrames`), '16');
  assert.equal(await run(`${panel}?.dataset.previewImages`), '16');
  assert.match(await run(`${panel}.querySelector(':scope > summary').textContent`), /16 frames[\s\S]*16 before\/after pairs/);
  assert.equal(await run(`Boolean(${panel}.querySelector('canvas'))`), false, 'an unopened preview holds no picture');
  await run(`${panel}.querySelector(':scope > summary').click()`);
  await wait(`Boolean(${panel}.querySelector('figure'))`, 'the preview did not open');

  const figure = `${panel}.querySelector('figure')`;
  const stage = `${figure}.querySelector('[role="group"]')`;
  const pair = `${stage}.querySelectorAll('figure[data-preview-image]')`;
  // The shared selector: sixteen stages, chosen by one labelled control, not by sixteen separate pairs of buttons.
  const select = `${figure}.querySelector('select')`;
  assert.ok(await run(`Boolean(${select})`), 'sixteen stages are chosen with the labelled select');
  assert.equal(await run(`${figure}.querySelector('label[for]')?.textContent.trim()`), 'Stage');
  assert.equal(await run(`[...${select}.options].length`), 16);
  assert.equal(await run(`${select}.value`), '0');
  const loaded = `([...${pair}].length === 2 && [...${pair}].every((element) => {
    const picture = element.querySelector('canvas[data-preview-picture]');
    return picture && !picture.hidden && picture.width > 0 && picture.height > 0;
  }))`;
  await wait(loaded, 'the first stage’s pair did not draw');
  assert.deepEqual(await run(`[...${pair}].map((element) => element.dataset.previewImage)`), ['before', 'after']);
  assert.deepEqual(await run(`[...${pair}].map((element) => element.querySelector('figcaption').textContent)`), ['Current', 'Proposed']);
  assert.ok((await run(`[...${pair}].map((element) => element.querySelector('canvas[data-preview-picture]').getAttribute('aria-label'))`))
    .every((alt) => alt.length > 20));
  const layout = `(() => {
    const [left, right] = [...${pair}].map((element) => element.getBoundingClientRect());
    return { sideBySide: Math.abs(left.top - right.top) < 4 && left.right <= right.left + 1, stacked: right.top >= left.bottom - 1 };
  })()`;
  assert.deepEqual(await run(layout), { sideBySide: true, stacked: false }, 'desktop: the pair is side by side');
  // Every one of the sixteen stages is reachable through the one selector, and each stage's own pair loads when it is
  // drawn - including the illustrative last one, whose label says so.
  for (let index = 0; index < 16; index++) {
    await run(`(() => { const element = ${select}; element.value = '${index}';
      element.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await wait(`${stage}.getAttribute('aria-label')?.startsWith('Frame ${index + 1}:')`, `stage ${index + 1} did not render`);
    await wait(loaded, `the pair of stage ${index + 1} did not draw`);
  }
  assert.match(await run(`${select}.options[15].textContent`), /illustrative/i, 'the illustrative stage is labelled');
  await run(`(() => { const element = ${select}; element.value = '15';
    element.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await wait(loaded, 'the last stage’s pair did not draw again');
  await command('Emulation.setDeviceMetricsOverride', { width: NARROW.width, height: NARROW.height, deviceScaleFactor: 1, mobile: false });
  await wait(`innerWidth === ${NARROW.width}`, 'the narrow viewport did not apply');
  // An owner reviewing this can keep the two screenshots the test itself saw: the same page, at both widths.
  if (process.env.MANOLO_COMPARISON_SHOT) {
    const shot = async (name) => {
      const data = await command('Page.captureScreenshot', { format: 'png' });
      const file = process.env.MANOLO_COMPARISON_SHOT.replace(/\.png$/i, `-${name}.png`);
      await writeFile(file, Buffer.from(data.data, 'base64'));
      t.diagnostic(`screenshot ${file}`);
    };
    await run(`${figure}.scrollIntoView({ block: 'start' })`);
    await shot('narrow');
    await command('Emulation.setDeviceMetricsOverride', { width: DESKTOP.width, height: 1400, deviceScaleFactor: 1, mobile: false });
    await wait(`innerWidth === ${DESKTOP.width}`, 'the desktop viewport did not apply');
    await run(`${figure}.scrollIntoView({ block: 'start' })`);
    await sleep(200);
    await shot('desktop');
    await command('Emulation.setDeviceMetricsOverride', { width: NARROW.width, height: NARROW.height, deviceScaleFactor: 1, mobile: false });
    await wait(`innerWidth === ${NARROW.width}`, 'the narrow viewport did not come back');
  }
  assert.deepEqual(await run(layout), { sideBySide: false, stacked: true }, 'narrow: the pair stacks');
  assert.deepEqual(security, []);
  assert.deepEqual(requests.filter((entry) => !entry.url.startsWith(relay.base)), [], 'the card loads nothing outside this origin');

  // The pictures the browser drew are the bytes the pod stored: same pixel size, and the same reads through the item's
  // own delegated picture route. The workspace fetches one bounded JSON envelope per picture and paints it on a canvas
  // (the relay's CSP is `img-src 'self'`, which refuses a blob: image URL), so the browser's own request list is what says
  // which route carried which capture.
  const drawn = await run(`[...${pair}].map((element) => {
    const picture = element.querySelector('canvas[data-preview-picture]');
    return { width: picture.width, height: picture.height };
  })`);
  assert.deepEqual(drawn.map((picture) => `${picture.width}x${picture.height}`),
    [`${assets[30].width}x${assets[30].height}`, `${assets[31].width}x${assets[31].height}`]);
  const drawnPaths = requests
    .map((entry) => new URL(entry.url).pathname)
    .filter((path) => path.startsWith(`/api/agent-workspace/v1/inbox/${task.id}/preview/`));
  assert.ok(drawnPaths.length >= 32, `${drawnPaths.length} picture reads for sixteen stages`);
  for (const path of drawnPaths) {
    assert.match(path, new RegExp(`^/api/agent-workspace/v1/inbox/${task.id}/preview/[0-9a-f]{32}$`));
  }
});

// Discovery and entitlement, without a browser or a built workspace, so this half runs in the ordinary `npm test` gate.
// Two gates decide whether `preview_image` exists at all, and the worker's own capability inventory is where an operator
// (and a Blueprint author) can see both before writing a Blueprint that lists it: the pod must have a browser sidecar, and
// it must be a **fixture** pod - the only mode whose browser is a disposable process a test owns. A live pod's sidecar is
// the agent's own signed-in browser, shared with the desktop view, so a display feature never captures it: a Blueprint that
// lists the tool there fails closed rather than taking a picture of the owner's browser.
test('preview_image is a fixture-only capture: a live pod never offers it, and a Blueprint names it', { timeout: 90_000 }, async (t) => {
  const preset = await mkdtemp(join(tmpdir(), 'manolo-entitlement-'));
  t.after(() => rm(preset, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const blueprints = join(preset, 'blueprints');
  await writeBlueprint(blueprints);
  // A stand-in relay: the worker's own tools are only offered in relay mode, so its environment names one. Nothing here
  // calls it.
  const relay = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('[]');
  });
  await new Promise((ready) => relay.listen(0, '127.0.0.1', ready));
  t.after(() => { relay.closeAllConnections(); return new Promise((done) => relay.close(done)); });
  const relayUrl = `http://127.0.0.1:${relay.address().port}`;

  const tools = async (dir, env) => {
    const worker = await launchWorker(t, dir, { MANOLO_RELAY_URL: relayUrl, MANOLO_FIXTURE_TOOLS: '1', ...workerEnv(), ...env })();
    const response = await fetch(`${worker.url}/v1/capabilities`, {
      headers: { authorization: `Bearer ${TOKEN}`, 'x-manolo-owner': 'owner' },
    });
    assert.equal(response.status, 200, await response.clone().text());
    return (await json(response)).tools;
  };
  // A fixture pod with a sidecar: the capture tool is offered, on the Task worker extension, beside the browser tools it
  // captures from.
  const withBrowser = await tools(join(preset, 'with'), { MANOLO_BROWSER_CDP: 'http://127.0.0.1:9', MANOLO_BLUEPRINTS_DIR: blueprints });
  const preview = withBrowser.find((tool) => tool.name === 'preview_image');
  assert.ok(preview, `a browser-equipped fixture pod offers preview_image (it offers ${withBrowser.length} tools)`);
  assert.equal(preview.source, 'manolo-task-worker');
  assert.match(preview.description, /asset id/);
  // Without a sidecar: no browser tools and no capture tool at all - a Blueprint listing it fails closed rather than
  // running without the picture it was asked for.
  const withoutBrowser = await tools(join(preset, 'without'), { MANOLO_BLUEPRINTS_DIR: blueprints });
  assert.equal(withoutBrowser.some((tool) => tool.name === 'preview_image'), false);
  assert.equal(withoutBrowser.some((tool) => tool.name.startsWith('browser_')), false);
  // A **live** pod with the very same sidecar: its browser tools are unchanged, and the capture tool does not exist. This is
  // the fail-closed half that matters for a deployment - the owner's signed-in browser is not a capture surface for a
  // display-only feature - and it is why the comparison above runs under `MANOLO_MODE=fixture` with a throwaway browser.
  const live = await tools(join(preset, 'live'), {
    MANOLO_MODE: 'live', MANOLO_BROWSER_CDP: 'http://127.0.0.1:9', MANOLO_BLUEPRINTS_DIR: blueprints,
    ...LIVE_MODEL_ENV,
  });
  assert.equal(live.some((tool) => tool.name === 'preview_image'), false, 'a live pod offers no capture, browser or not');
  assert.equal(live.some((tool) => tool.name === 'browser_open'), true, 'and its browser tools are untouched');
  // The Blueprint the comparison Task runs under names the tool exactly, which is what makes it resolvable.
  const manifest = JSON.parse(await readFile(join(blueprints, 'manifest.json'), 'utf8'));
  assert.ok(manifest.blueprints.comparison.tools.includes('preview_image'));
});
