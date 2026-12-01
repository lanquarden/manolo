import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readCapabilities } from '../src/capabilities.mjs';
import { loadWorkBlueprints } from '../src/work-blueprints.mjs';

// The same Chromium-driven helper the other web tests use: this file only needs a page, not chat recovery.
const chromium = process.env.CHROMIUM_BIN ?? 'chromium';
const { spawnSync } = await import('node:child_process');
const missingChromium = spawnSync(chromium, ['--version']).error?.code === 'ENOENT';
const { spawn } = await import('node:child_process');
const { mkdtemp, rm } = await import('node:fs/promises');
const { tmpdir } = await import('node:os');
const { join } = await import('node:path');
const { setTimeout: sleep } = await import('node:timers/promises');

async function openBrowser(t) {
  const profile = await mkdtemp(join(tmpdir(), 'manolo-render-test-'));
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
    return { run, reload: () => send('Page.reload', {}, sessionId), resize: (width, height) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, sessionId) };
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
      // A reload replaces the document; an evaluation can land before the new one exists. Retry it.
      lastError = error;
    }
    await sleep(50);
  }
  assert.fail(`Browser did not reach: ${expression}\n  ${await pageState(run, lastError)}`);
}

const MARKDOWN = [
  '## Deploy notes',
  '',
  'The relay is **healthy** and the worker answered.',
  '',
  '- first item',
  '- second item',
  '',
  '| host | state |',
  '| --- | --- |',
  '| beast | ready |',
  '',
  '```js',
  `const ok = true; // ${"wide ".repeat(120)}`,
  '```',
  '',
  '```mermaid',
  'stateDiagram-v2',
  '  [*] --> Idle',
  '  Idle --> Busy: start',
  '  Busy --> Idle: done',
  '```',
  '',
  '<script>window.__pwned = true;</script>',
  '',
  '[click me](javascript:alert(1))',
  '',
  '![remote pixel](https://evil.example/pixel.png)',
  '',
  '```mermaid',
  'stateDiagram-v2',
  '  [*] --> X: </text><script>window.__pwned2 = true;</script>',
  '```',
  '',
  '```mermaid',
  'sankey-beta',
  '',
  'Solar,House,8',
  'Grid,House,5',
  'Grid,Car,3',
  '```',
].join('\n');

async function workspaceAssets() {
  return new Map(await Promise.all([
    ['/', 'index.html', 'text/html'], ['/app.js', 'app.js', 'text/javascript'],
    ['/style.css', 'style.css', 'text/css'], ['/theme.js', 'theme.js', 'text/javascript'],
    ['/markdown.mjs', 'markdown.mjs', 'text/javascript'],
    // app.js imports the pending-turn record it keeps across a reload.
    ['/pending-turn.mjs', 'pending-turn.mjs', 'text/javascript'],
  ].map(async ([path, file, type]) => [path, { type, body: await readFile(new URL(`../src/web/${file}`, import.meta.url)) }])));
}

test('model markdown, Mermaid, the theme picker and the capabilities review render in the workspace', { skip: missingChromium && 'chromium unavailable (set CHROMIUM_BIN)', timeout: 60_000 }, async t => {
  const assets = await workspaceAssets();
  const vendor = new Map([
    ['/vendor/markdown-it.min.js', await readFile(new URL('../node_modules/markdown-it/dist/markdown-it.min.js', import.meta.url))],
    ['/vendor/pele.js', await readFile(new URL('../node_modules/pele/dist/pele.js', import.meta.url))],
  ]);
  const turns = [{ id: 'saved', text: 'Write the deploy notes', createdAt: 1, status: 'done', reply: MARKDOWN }];
  // The rendered list is driven by the repository's own example bundle, not a hand-written stand-in: the id, role,
  // profile, tools, repository and file sizes all come from examples/blueprints/manolo plus the profile the worker
  // would resolve. Skills and AGENTS.md are workspace facts, so those two keep their fixture values.
  const bundleDir = fileURLToPath(new URL('../examples/blueprints/manolo', import.meta.url));
  const loaded = loadWorkBlueprints(undefined, { dir: bundleDir });
  const resolvedProfiles = new Map([...loaded.profiles].map(([id, profile]) => [id, {
    id, description: profile.description,
    model: { provider: profile.provider ?? 'model-proxy', modelId: profile.model }, thinkingLevel: profile.thinkingLevel,
  }]));
  const capabilities = await readCapabilities({
    workspaceDir: bundleDir,
    registry: { snapshot: () => ({ tools: () => [{ extension: { name: 'coding-tools' }, tool: { name: 'bash', description: 'Run a shell command' } }] }) },
    cfg: { agentId: 'primary', instructions: 'You are Manolo, a private assistant.' },
    blueprints: new Map([...loaded.blueprints].filter(([, blueprint]) => blueprint.role === 'task')),
    profiles: resolvedProfiles,
  });
  capabilities.skills = [{ name: 'statechart', description: 'Draw a system as a Mermaid statechart', path: '.agents/skills/statechart/SKILL.md', source: 'workspace' }];
  capabilities.agentsFiles = [{ path: 'AGENTS.md', bytes: 42 }];
  const identityBytes = Buffer.byteLength(await readFile(new URL('../examples/blueprints/manolo/IDENTITY.md', import.meta.url), 'utf8'));
  const prior = { revision: 4, digest: 'a'.repeat(64), spec: { title: 'Prior overview', widgets: [] } };
  const draft = { revision: 5, digest: 'b'.repeat(64), spec: { title: 'New overview', widgets: [] } };
  const dashboardWrites = [];
  let dashboard = { current: prior, draft, history: [] };
  const server = createServer(async (req, res) => {
    const { url, method } = req;
    const json = (body, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    const asset = assets.get(url);
    if (asset) {
      res.writeHead(200, { 'content-type': asset.type, 'cache-control': 'no-store' });
      return res.end(asset.body);
    }
    if (vendor.has(url)) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      return res.end(vendor.get(url));
    }
    if (url === '/api/session') return json({ user: 'owner', agent: 'primary', via: 'cookie', browser: false });
    if (url === '/api/dashboard') return json(dashboard);
    if (method === 'POST' && (url === '/api/dashboard/publish' || url === '/api/dashboard/rollback')) {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      dashboardWrites.push({ url, body: JSON.parse(raw) });
      dashboard = url.endsWith('/publish')
        ? { current: draft, draft: null, history: [prior] }
        : { current: { ...prior, revision: 6 }, draft: null, history: [draft, prior] };
      return json(dashboard);
    }
    if (url === '/api/inbox') return json({ messages: [], questions: [] });
    if (url === '/api/sessions') return json({ sessions: [] });
    if (url === '/api/mcp') return json({ servers: [], error: null, config: '{"mcpServers":{}}' });
    if (url === '/api/capabilities') return json(capabilities);
    if (url === '/api/turns' && method === 'GET') return json({ turns });
    return json({}, 404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });

  const openTab = await openBrowser(t);
  const { run, reload } = await openTab(`http://127.0.0.1:${server.address().port}/`);
  await waitFor(run, `document.querySelectorAll('#chat-log > li').length === 1`);

  // Markdown: headings, emphasis, lists, tables and fenced code become real elements, not literal text.
  await waitFor(run, `!!document.querySelector('#chat-log h2')`);
  assert.equal(await run(`document.querySelector('#chat-log h2').textContent`), 'Deploy notes');
  assert.equal(await run(`document.querySelectorAll('#chat-log .markdown ul li').length`), 2);
  assert.equal(await run(`document.querySelector('#chat-log .markdown strong').textContent`), 'healthy');
  assert.equal(await run(`document.querySelectorAll('#chat-log table th').length`), 2);
  assert.match(await run(`document.querySelector('#chat-log pre code').textContent.trim()`), /^const ok = true;/);
  assert.ok(await run(`['#chat-transcript', '#chat-log pre'].every(selector => {
    const style = getComputedStyle(document.querySelector(selector));
    return style.scrollbarWidth === 'thin' && style.scrollbarColor.endsWith('rgba(0, 0, 0, 0)');
  })`), 'chat and code scrollbars use narrow thumbs and transparent tracks');
  assert.ok(await run(`(() => {
    const code = document.querySelector('#chat-log pre');
    code.scrollLeft = 100;
    return code.scrollLeft > 0;
  })()`), 'long Markdown code lines remain horizontally scrollable');
  // Raw HTML in model text must never become markup, a javascript: link never becomes a link, and no remote image is
  // fetched: the reply is text plus safe elements.
  assert.equal(await run(`document.querySelectorAll('#chat-log script').length`), 0);
  assert.equal(await run(`window.__pwned === undefined && window.__pwned2 === undefined`), true);
  assert.equal(await run(`document.querySelectorAll('#chat-log img').length`), 0);
  assert.equal(await run(`[...document.querySelectorAll('#chat-log a')].every(a => /^https?:|^mailto:/.test(a.getAttribute('href')))`), true);
  assert.equal(await run(`document.querySelector('#chat-log').textContent.includes('window.__pwned')`), true);
  assert.equal(await run(`[...document.querySelectorAll('#chat-log a')].every(a => a.rel === 'noopener noreferrer' && a.target === '_blank')`), true);
  // Renamed ids must still resolve: a diagram whose paint attributes point at url(#…) keeps every reference local.
  await waitFor(run, `document.querySelectorAll('.md-diagram svg').length >= 3`);
  assert.equal(await run(`[...document.querySelectorAll('.md-diagram svg')].every(svg => {
    const ids = new Set([...svg.querySelectorAll('[id]')].map(node => node.getAttribute('id')));
    const refs = [...svg.querySelectorAll('*')].flatMap(node => [...node.attributes]
      .filter(attribute => attribute.value.includes('url('))
      .flatMap(attribute => [...attribute.value.matchAll(/url\\(\\s*['"]?#([^)'"]+)/g)].map(match => match[1])));
    return refs.every(id => ids.has(id));
  })`), true);

  // Mermaid: the fence is drawn as SVG by Pele, with the source available underneath.
  await waitFor(run, `!!document.querySelector('.md-diagram svg.pele')`);
  assert.ok(await run(`document.querySelector('.md-diagram svg').querySelectorAll('*').length > 3`));
  assert.equal(await run(`document.querySelector('.md-diagram svg').getAttribute('style')`), null);
  assert.equal(await run(`document.querySelector('.md-diagram details pre').textContent.includes('stateDiagram-v2')`), true);

  // Theme: Solarized Light applies through a data attribute and survives a reload.
  assert.equal(await run(`document.documentElement.dataset.theme`), 'dark');
  await run(`document.getElementById('theme-select').value = 'solarized-light'; document.getElementById('theme-select').dispatchEvent(new Event('change'))`);
  assert.equal(await run(`document.documentElement.dataset.theme`), 'solarized-light');
  assert.equal(await run(`getComputedStyle(document.body).backgroundColor`), 'rgb(253, 246, 227)');
  assert.equal(await run(`localStorage.getItem('manolo.theme')`), 'solarized-light');
  await reload();
  await waitFor(run, `document.documentElement.dataset.theme === 'solarized-light'`);
  // The attribute is applied by the pre-paint theme script; the picker is set later, when the workspace module evaluates.
  // Waiting for it keeps this an assertion about the reloaded state rather than a race with the module graph.
  await waitFor(run, `document.getElementById('theme-select')?.value === 'solarized-light'`);
  assert.equal(await run(`document.getElementById('theme-select').value`), 'solarized-light');

  // Dashboard confirmation sends the exact version the browser displayed, including the current publication.
  await run(`document.getElementById('dashboard-tab').click()`);
  await waitFor(run, `document.querySelector('#draft-dashboard h3')?.textContent === 'New overview'`);
  await run(`document.getElementById('publish-dashboard').click()`);
  await waitFor(run, `document.querySelector('#published-dashboard h3')?.textContent === 'New overview'`);
  await run(`document.querySelector('#dashboard-history button').click()`);
  await waitFor(run, `document.querySelector('#published-dashboard h3')?.textContent === 'Prior overview'`);
  assert.deepEqual(dashboardWrites, [
    { url: '/api/dashboard/publish', body: { revision: draft.revision, digest: draft.digest, currentRevision: prior.revision } },
    { url: '/api/dashboard/rollback', body: { revision: prior.revision, digest: prior.digest, currentRevision: draft.revision } },
  ]);

  // Capabilities: one collapsed row per Task Blueprint, plus the agent prompt and workspace facts.
  await run(`document.getElementById('capabilities-tab').click()`);
  await waitFor(run, `document.getElementById('capability-instructions').textContent.includes('You are Manolo')`);
  assert.equal(await run(`document.getElementById('capabilities-panel').hidden`), false);
  assert.equal(await run(`document.querySelectorAll('#capability-blueprints .blueprint-row').length`), 2);
  assert.equal(await run(`document.querySelectorAll('#capability-blueprints details[open]').length`), 0, 'rows start collapsed');
  assert.equal(await run(`document.getElementById('capability-blueprints').textContent.includes('general')`), true);
  assert.equal(await run(`document.getElementById('capability-blueprints').textContent.includes('manolo-repo')`), true);
  // The summary line carries the id, the role and the model profile, which is what the owner scans for.
  assert.equal(await run(`document.querySelector('#capability-blueprints .blueprint-row summary').textContent.includes('task')`), true);
  assert.equal(await run(`document.querySelector('#capability-blueprints .blueprint-row summary').textContent.includes('profile standard')`), true);
  // Expanding the repository Blueprint reveals its resolved configuration and the files with their sizes.
  const repositoryRow = `[...document.querySelectorAll('#capability-blueprints .blueprint-row')].find(row => row.querySelector('summary').textContent.includes('manolo-repo'))`;
  await run(`${repositoryRow}.querySelector('summary').click()`);
  assert.equal(await run(`${repositoryRow}.open`), true);
  assert.equal(await run(`${repositoryRow}.textContent.includes('model-proxy/manolo-default')`), true);
  assert.equal(await run(`${repositoryRow}.textContent.includes('medium')`), true);
  assert.equal(await run(`${repositoryRow}.textContent.includes('base main')`), true);
  assert.equal(await run(`${repositoryRow}.textContent.includes('IDENTITY.md')`), true);
  assert.equal(await run(`${repositoryRow}.textContent.includes('MANOLO.md')`), true);
  assert.equal(await run(`${repositoryRow}.textContent.includes('${identityBytes} B')`), true);
  assert.equal(await run(`[...${repositoryRow}.querySelectorAll('.blueprint-tools .badge')].map(badge => badge.textContent).join(',')`),
    'read,write,edit,bash,report_progress,post_inbox,finish');
  // A refresh replaces the rows; the expanded Blueprint stays expanded.
  await run(`document.getElementById('refresh-capabilities').click()`);
  await waitFor(run, `document.querySelectorAll('#capability-blueprints .blueprint-row').length === 2 && ${repositoryRow}.open === true`);
  // The Tasks view says plainly that its Blueprint selector filters History rather than listing the creation catalog.
  assert.equal(await run(`document.body.textContent.includes('These filters narrow History only')`), true);
  assert.equal(await run(`document.getElementById('capability-skills').textContent.includes('.agents/skills/statechart/SKILL.md')`), true);
  assert.equal(await run(`document.getElementById('capability-agents-files').textContent.includes('AGENTS.md')`), true);
});

test('owner Global context drafts save, restore, and survive failed writes in Capabilities', { skip: missingChromium && 'chromium unavailable (set CHROMIUM_BIN)', timeout: 60_000 }, async t => {
  const assets = await workspaceAssets();
  const files = { 'AGENTS.md': '<strong data-format-probe>literal owner text</strong>', '.agents/skills/foo/SKILL.md': '# Imported skill' };
  const revisions = new Map();
  let state = { revision: null, previous: null, files: {} };
  let available = false;
  let writeError = 0;
  let reads = 0;
  const writes = [];
  const server = createServer(async (req, res) => {
    const { url, method } = req;
    const json = (body, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (assets.has(url)) {
      const { type, body } = assets.get(url);
      res.writeHead(200, { 'content-type': type });
      return res.end(body);
    }
    if (url === '/api/session') return json({ user: 'owner', agent: 'secondary', browser: false });
    if (url === '/api/turns') return json({ turns: [] });
    if (url === '/api/dashboard') return json({ current: null, draft: null, history: [] });
    if (url === '/api/capabilities') return json({
      skills: [{ name: 'local', source: 'workspace' }, { name: 'foo', source: 'global' }],
      agentsFiles: [{ path: 'AGENTS.md', bytes: 64, source: 'global' }],
    });
    if (url === '/api/global-context' && method === 'GET') {
      reads += 1;
      return available ? json(state) : json({}, 404);
    }
    if ((url === '/api/global-context' && method === 'PUT') || (url === '/api/global-context/rollback' && method === 'POST')) {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      writes.push({ method, body, request: req.headers['x-manolo-request'] });
      if (writeError) return json({}, writeError);
      if (body.revision !== state.revision) return json({}, 409);
      const revision = method === 'PUT' ? `r${revisions.size + 1}` : body.target;
      if (method === 'PUT') revisions.set(revision, body.files);
      state = { revision, previous: state.revision, files: revisions.get(revision) };
      return json(state);
    }
    return json({}, 404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });

  const openTab = await openBrowser(t);
  const { run } = await openTab(`http://127.0.0.1:${server.address().port}/`);
  await waitFor(run, `document.getElementById('session-user')?.textContent === 'owner'`);
  await run(`globalThis.gc = name => document.getElementById('global-context-' + name);`);
  async function input(name, value) {
    await run(`gc('${name}').value = ${JSON.stringify(value)}; gc('${name}').dispatchEvent(new Event('input'))`);
  }
  const openCapabilities = () => run(`document.getElementById('capabilities-tab').click()`);
  const refresh = () => run(`document.getElementById('refresh-capabilities').click()`);
  const status = (text) => waitFor(run, `gc('status').textContent.includes(${JSON.stringify(text)}) && !gc('controls').disabled`);
  const click = (name) => run(`gc('${name}').click()`);
  const paths = () => run(`[...gc('files').options].map(option => option.value)`);

  assert.equal(reads, 0, 'Chat does not fetch the owner bundle');
  await openCapabilities();
  await status('unavailable on this worker');
  assert.equal(await run(`gc('controls').hidden`), true);
  await waitFor(run, `document.querySelector('#capability-agents-files .badge') && !document.getElementById('refresh-capabilities').disabled`);
  assert.deepEqual(await run(`[...document.querySelectorAll('#capability-skills li')].map(item => [...item.querySelectorAll('.badge')].map(badge => badge.textContent))`), [['SKILL.md'], ['SKILL.md', 'Global context']]);
  assert.equal(await run(`document.querySelector('#capability-agents-files li').textContent.includes('Global context')`), true);

  available = true;
  await refresh();
  await waitFor(run, `!gc('controls').hidden && !gc('controls').disabled`);
  assert.equal(await run(`gc('text').disabled && gc('undo').disabled`), true);
  await input('path', 'AGENTS.md');
  await run(`gc('add').requestSubmit()`);
  await input('text', files['AGENTS.md']);
  await run(`gc('controls').querySelector('summary').click()`);
  await input('json', '{');
  await click('import');
  await status('Paste a JSON object');
  assert.equal(await run(`gc('json').value`), '{');
  const skill = '.agents/skills/foo/SKILL.md';
  await input('json', JSON.stringify({ files: { [skill]: files[skill] } }));
  await click('import');
  assert.deepEqual(await paths(), [skill, 'AGENTS.md']);
  assert.equal(await run(`gc('text').value`), files['AGENTS.md']);
  assert.equal(await run(`document.querySelector('[data-format-probe]') === null`), true);
  await run(`document.getElementById('chat-tab').click()`);
  assert.equal(await run(`document.getElementById('capabilities-panel').hidden && !document.getElementById('chat-panel').innerHTML.includes('literal owner text')`), true);
  await openCapabilities();
  assert.equal(reads, 2, 'Changing tabs does not reload a dirty draft');
  await click('save');
  await status('Global context saved');
  assert.deepEqual(writes[0], { method: 'PUT', body: { revision: null, files }, request: '1' });

  await input('text', 'Second revision');
  await run(`gc('files').value = ${JSON.stringify(skill)}; gc('files').dispatchEvent(new Event('change'))`);
  assert.equal(await run(`gc('text').value`), files[skill]);
  await click('remove');
  assert.equal(await run(`gc('text').value`), 'Second revision');
  assert.equal(await run(`gc('undo').disabled`), true, 'Restoring cannot overwrite an unsaved draft');
  writeError = 500;
  await click('save');
  await status('Request failed (500)');
  assert.equal(await run(`gc('text').value`), 'Second revision');
  assert.deepEqual(await paths(), ['AGENTS.md']);
  assert.equal(await run(`!gc('dirty').hidden`), true);
  writeError = 0;
  await click('save');
  await status('Global context saved');
  assert.deepEqual(writes[2].body, { revision: 'r1', files: { 'AGENTS.md': 'Second revision' } });
  await click('undo');
  await status('Previous revision restored');
  assert.deepEqual(writes[3], { method: 'POST', body: { revision: 'r2', target: 'r1' }, request: '1' });
  assert.deepEqual(await paths(), [skill, 'AGENTS.md']);
  assert.equal(await run(`gc('text').value`), files['AGENTS.md']);

  state = { revision: 'remote', previous: 'r1', files: { 'AGENTS.md': 'Changed in another tab' } };
  await input('text', 'Unpublished owner text');
  await click('save');
  await status('The saved revision changed');
  assert.equal(writes[4].body.revision, 'r1');
  await waitFor(run, `!document.getElementById('refresh-capabilities').disabled`);
  await refresh();
  assert.equal(await run(`gc('text').value`), 'Unpublished owner text');
  assert.equal(reads, 2, 'Inventory refresh never rebases a dirty draft');
  await run(`window.confirm = () => true`);
  available = false;
  await click('reload');
  await status('unavailable on this worker');
  assert.equal(await run(`gc('text').value`), 'Unpublished owner text');
  available = true;
  await click('reload');
  await status('Saved files reloaded');
  assert.equal(await run(`gc('text').value`), 'Changed in another tab');
  assert.equal(await run(`gc('dirty').hidden && gc('save').disabled`), true);
});
