import { useLocalPlanner } from './local-planner-fixture.mjs';
// A real Chromium, Roam files and worker, and the stock OpenAI-compatible adapter. No external model calls.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { BACKGROUND_CONTEXT as context, SIGN_IN_STORAGE, withTicks } from '@earendil-works/pi-roam/v1';
import { SignIns } from '@earendil-works/pi-roam/v1/server/sign-in';
import { AgentKind, AgentConversation, ROOT_MAIN } from '@earendil-works/pi-roam/v1/sessions';
import { owner, person as makePerson, testServer, thingsStore } from '@earendil-works/pi-roam/v1/testing';
import { Supervision } from './plugin/supervision.ts';
import { ClipboardChat, Dashboard, Orchestration } from './plugin/contract.ts';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('Today and steering isolate pasted drafts and deliver image bytes to the selected private session and vision model', { timeout: 120000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'manolo-clipboard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const plugin = join(dir, 'manolo.assistant');
  cpSync(join(import.meta.dirname, 'plugin'), plugin, { recursive: true });
  const requests = [];
  let rejectModel = false;
  const model = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const user = body.messages.filter(({ role }) => role === 'user').at(-1);
      const parts = Array.isArray(user?.content) ? user.content : [{ type: 'text', text: user?.content }];
      // Do not store/log image contents or dump provider requests on assertion failure.
      requests.push({
        model: body.model,
        hasText: parts.some((part) => part.text?.includes('Research this screenshot')),
        images: parts.flatMap((part) => {
          const parsed = part.type === 'image_url' && /^data:image\/png;base64,(.+)$/.exec(part.image_url.url);
          return parsed ? [digest(Buffer.from(parsed[1], 'base64'))] : [];
        }),
      });
      if (rejectModel) {
        return res.writeHead(400, { 'content-type': 'application/json' })
          .end(JSON.stringify({ error: { message: 'Fixture model rejected request', type: 'invalid_request_error' } }));
      }
      const text = `Local provider response ${requests.length}`;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [delta, finish_reason] of [[{ role: 'assistant', content: text }, null], [{}, 'stop']]) {
        res.write(`data: ${JSON.stringify({ id: 'clipboard-test-' + requests.length, usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 }, object: 'chat.completion.chunk', created: 1,
          model: body.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
      }
      res.end('data: [DONE]\n\n');
    } catch {
      res.writeHead(400).end();
    }
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => new Promise(resolve => model.close(resolve)));
  writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: { 'clipboard-fixture': {
    baseUrl: `http://127.0.0.1:${model.address().port}/v1`, api: 'openai-completions', apiKey: '!printf fixture-key',
    models: [
      { id: 'clipboard-text', name: 'Clipboard Text', input: ['text'] },
      { id: 'clipboard-vision', name: 'Clipboard Vision', input: ['text', 'image'] },
    ],
  } } }));
  const server = await testServer({ plugins: [plugin], admin: { folder: dir } }, context);
  t.after(() => server.close(context));
  const principal = await owner(server, context);
  const settings = await server.client(principal, context);
  try {
    await useLocalPlanner(await settings.get(Orchestration, {}, context), context);
  } finally { await settings.close(context); }
  const guest = await makePerson(server, { name: 'Clipboard guest' }, context);
  const signIn = await server.host.root(async (ctx) => (await ctx.get(SignIns, {})).issue({
    person: principal.person, name: principal.name, provider: 'test', subject: principal.person, label: 'test', kind: 'browser',
  }, ctx), context);
  const executablePath = execFileSync('which', [process.env.CHROMIUM_BIN ?? 'chrome-headless-shell'], { encoding: 'utf8' }).trim();
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const browserContext = await browser.newContext({ viewport: { width: 390, height: 844 }, permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await browserContext.newPage();
  let interruptSubmit = false;
  let interrupted = false;
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (browserSocket) => {
    const upstream = browserSocket.connectToServer();
    browserSocket.onMessage((frame) => {
      // For this short native RPC the wire contains both the followUp flag and the generated file label.
      // Drop the link before forwarding the submission, not the preflight or either upload.
      if (interruptSubmit && frame.includes('followUp') && frame.includes('pasted-')) {
        interruptSubmit = false;
        interrupted = true;
        browserSocket.close();
        upstream.close();
      } else {
        upstream.send(frame);
      }
    });
  });
  page.setDefaultTimeout(18000);
  const origin = `http://127.0.0.1:${server.port}`;
  const today = `${origin}/?app=manolo.assistant.overview`;
  await page.goto(`${origin}/_pi-roam/signed-in`);
  await page.evaluate(([key, token]) => localStorage.setItem(key, token), [SIGN_IN_STORAGE, signIn.token]);
  await page.goto(today);
  const app = page.locator('[data-manolo]');
  // Check the actual Today surface, not just the standalone renderer.
  const portrait = app.getByRole('button', { name: 'Inspect activity' }).locator('canvas');
  const rendered = mode => portrait.and(page.locator(`[data-motion="${mode}"]`)).waitFor();
  await rendered('animated');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  // Visibility, sizing and media changes are asynchronous. Start the observation
  // window only after Orbit has painted in reduced-motion mode, not at mount.
  await rendered('still');
  const still = await portrait.evaluate(canvas => canvas.toDataURL());
  await page.waitForTimeout(250);
  assert.ok(await portrait.evaluate((canvas, image) =>
    canvas.dataset.motion === 'still' && canvas.toDataURL() === image, still),
    'Today portrait moved while reduced motion was enabled');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await rendered('animated');
  await page.waitForFunction(([canvas, image]) => canvas.toDataURL() !== image, [await portrait.elementHandle(), still]);
  const chat = app.locator('[data-manolo-chat]');
  const input = chat.getByRole('textbox', { name: 'Message' });
  const send = chat.getByRole('button', { name: 'Send', exact: true });
  const previews = chat.getByRole('list', { name: 'Pasted images' });
  const picture = previews.getByRole('img');
  const choose = async (label, current = 'Choose a model') => {
    await chat.getByText(current, { exact: true }).first().click();
    await page.getByRole('option', { name: new RegExp(label) }).click();
    await chat.getByText(label, { exact: true }).first().waitFor();
  };
  // Generate fixtures in-browser; only SHA256 digests leave the in-memory test (apart from the normal uploads).
  const fixtures = {};
  for (const color of ['red', 'green', 'blue']) {
    fixtures[color] = await page.evaluate((color) => {
      const canvas = document.createElement('canvas');
      canvas.width = 16;
      canvas.height = 9;
      const draw = canvas.getContext('2d');
      draw.fillStyle = color;
      draw.fillRect(0, 0, 16, 9);
      return canvas.toDataURL();
    }, color);
  }
  const hash = (color) => digest(Buffer.from(fixtures[color].split(',')[1], 'base64'));
  const paste = async (files) => input.evaluate((el, files) => {
    const data = new DataTransfer();
    for (const { url, type = 'image/png', size } of files) {
      const bytes = size ? new Uint8Array(size) : Uint8Array.from(atob(url.split(',')[1]), c => c.charCodeAt(0));
      data.items.add(new File([bytes], 'clipboard-file', { type }));
    }
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, files);
  // Exercise native keyboard pasting of both image and text (not just synthetic events).
  await input.focus();
  await page.evaluate(() => {
    // Chromium can re-encode clipboard PNGs. Hash the bytes from the real paste event, not the source encoding.
    window.nativePasteHash = new Promise((resolve) => document.addEventListener('paste', async (event) => {
      const image = event.clipboardData.files[0];
      const value = await crypto.subtle.digest('SHA-256', await image.arrayBuffer());
      resolve(Array.from(new Uint8Array(value), (byte) => byte.toString(16).padStart(2, '0')).join(''));
    }, { once: true, capture: true }));
  });
  await page.evaluate(async (data) => {
    const blob = new Blob([Uint8Array.from(atob(data.split(',')[1]), c => c.charCodeAt(0))], { type: 'image/png' });
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
  }, fixtures.red);
  await input.press('ControlOrMeta+V');
  await picture.nth(0).waitFor();
  const keyboardImage = await page.evaluate(() => window.nativePasteHash);
  assert.equal(await input.inputValue(), '');
  await input.press('Enter'); // first use sets up only, even for an image-only draft
  await chat.getByText(/private conversation is ready/).waitFor();
  await picture.nth(0).waitFor();
  await chat.getByText('Clipboard Vision',{exact:true}).first().waitFor();
  await choose('Clipboard Text','Clipboard Vision');
  await page.waitForFunction(() => !document.querySelector('[data-manolo-chat] textarea')?.readOnly);
  await input.fill('Research this screenshot');
  await input.press('ControlOrMeta+A');
  await input.press('ControlOrMeta+C');
  await input.fill('');
  await input.press('ControlOrMeta+V');
  await page.waitForFunction(() => document.querySelector('[data-manolo-chat] textarea')?.value === 'Research this screenshot');
  await paste([{ url: fixtures.green, type: 'image/gif' }, { size: 8 * 1024 * 1024 + 1 }]);
  await chat.getByText(/Paste a PNG, JPEG or WebP image.*at most 8 MiB/).waitFor();
  assert.equal(await picture.count(), 1);
  await paste([fixtures.green, fixtures.blue, fixtures.blue, fixtures.blue].map(url => ({ url })));
  await chat.getByText(/up to 4 images/).waitFor();
  await picture.nth(3).waitFor();
  for (const n of [4, 3]) await chat.getByRole('button', { name: `Remove image ${n}` }).click();
  let puts = 0;
  let failSecondUpload = true;
  // Never print or retain a native upload URL (it holds a scoped credential).
  await page.route(/\/x\/pi\.files\/upload\//, async (route) => {
    puts++;
    if (failSecondUpload && puts === 2) await route.fulfill({ status: 503, body: '' });
    else await route.continue();
  });
  await send.click();
  await chat.getByText(/This model does not accept images/).waitFor();
  assert.equal(puts, 0);
  assert.equal(requests.length, 0);
  assert.equal(await input.inputValue(), 'Research this screenshot');
  assert.equal(await picture.count(), 2);
  await choose('Clipboard Vision', 'Clipboard Text');
  await send.click();
  await chat.getByText(/An image failed to upload/).waitFor();
  assert.equal(puts, 2);
  assert.equal(requests.length, 0);
  assert.equal(await input.inputValue(), 'Research this screenshot');
  assert.equal(await picture.count(), 2);
  await app.getByRole('button', { name: 'Schedule', exact: true }).click();
  await app.getByRole('button', { name: 'Ask Manolo on Today' }).click();
  assert.equal(await input.inputValue(), 'Research this screenshot');
  await picture.nth(1).waitFor();
  failSecondUpload = false;
  interruptSubmit = true;
  await send.click();
  await chat.getByText(/Could not confirm delivery/).waitFor();
  assert.ok(interrupted);
  assert.equal(puts, 3);
  assert.equal(requests.length, 0);
  assert.equal(await input.inputValue(), 'Research this screenshot');
  assert.equal(await picture.count(), 2);
  await send.click();
  await chat.getByText('Local provider response 1', { exact: true }).waitFor();
  assert.equal(puts, 3, 'an unchanged retry reuses the successful upload');
  assert.deepEqual(requests[0], { model: 'clipboard-vision', hasText: true, images: [keyboardImage, hash('green')] });
  assert.equal(await input.inputValue(), '');
  assert.equal(await picture.count(), 0);
  assert.equal(await app.getByText('Edit task', { exact: true }).count(), 0, 'image prompts bypass local task parsing');

  await paste([{ url: fixtures.blue }]);
  await picture.nth(0).waitFor();
  await send.click();
  await chat.getByText('Local provider response 2', { exact: true }).waitFor();
  assert.deepEqual(requests[1], { model: 'clipboard-vision', hasText: false, images: [hash('blue')] });
  assert.equal(puts, 4);
  assert.equal(await picture.count(), 0);

  const client = await server.client(principal, context);
  const outsider = await server.client(guest, context);
  const { main } = await (await client.get(Orchestration, {}, context)).read(context);
  const target = { session: main.session, conversation: ROOT_MAIN };
  await assert.rejects(outsider.get(Dashboard, {}, context));
  await assert.rejects(outsider.get(ClipboardChat, {}, context));
  await assert.rejects(outsider.get(AgentConversation, target, context));
  const feed = withTicks(await client.get(AgentConversation, target, context), 'read');
  const entries = (await feed.entries({ limit: 30 }, context)).items;
  const inputs = entries.filter((entry) => entry.kind === 'pi.harness.input' && entry.data.author.kind === 'person');
  assert.equal(inputs.length, 2);
  assert.ok(inputs.every(({ data }) => data.author.person === principal.person));
  const stored = [];
  for (const { id, model, data } of inputs) {
    assert.ok(data.mentions.every((mention) => mention.outcome === 'expanded'));
    for (const [part, block] of model[0].content.entries()) {
      if (block.emptied?.type === 'image') {
        stored.push(digest(await feed.image({ kind: 'entry', entry: id, message: 0, part }, context)));
      }
    }
  }
  assert.deepEqual(stored.sort(), [keyboardImage, hash('green'), hash('blue')].sort());
  // The persisted native file mentions reopen real pictures after a reload; not a draft-only visual.
  await page.reload();
  await chat.getByRole('button', { name: 'Show chat' }).click();
  const attachments = chat.locator('[data-mention-look]');
  await attachments.nth(2).waitFor();
  assert.equal(await attachments.count(), 3);
  const visibleColors = [];
  for (const attachment of await attachments.all()) {
    await attachment.click();
    const viewer = page.locator('[data-files-viewer]');
    const img = viewer.locator('img').first();
    await img.waitFor();
    visibleColors.push(await img.evaluate(async (el) => {
      await el.decode();
      const draw = document.createElement('canvas').getContext('2d');
      draw.drawImage(el, 0, 0);
      return Array.from(draw.getImageData(0, 0, 1, 1).data).join(',');
    }));
    await viewer.getByRole('button', { name: /close/i }).click();
    await viewer.waitFor({ state: 'hidden' });
  }
  assert.deepEqual(visibleColors.sort(), ['0,0,255,255', '0,128,0,255', '255,0,0,255']);

  // A new task has its own model, private root and revision. Never reuse the coordinator's uploads.
  await input.fill('Compare transport');
  await send.click();
  await app.getByRole('button',{name:'Revise'}).click();
  await app.getByLabel('Brief to send').fill('Compare scripted trains');
  const picker = app.locator('select').filter({ hasText: 'Auto · recommend' });
  const option = picker.locator('option').filter({ hasText: 'clipboard-vision' }).first();
  await option.waitFor({ state: 'attached' });
  await picker.selectOption(await option.getAttribute('value'));
  await app.getByRole('button', { name: 'Prepare plan' }).click();
  await app.getByRole('button',{name:/Review updated v2/}).click();
  await app.getByRole('button',{name:'Approve & Build'}).click();
  await app.getByText(/See Tasks for progress/).waitFor();
  const orbitKey = app.getByRole('group', { name: 'Task activity and selected models' });
  await page.waitForFunction(()=>document.querySelector('[aria-label="Task activity and selected models"]')?.textContent.includes('clipboard-vision'));
  if (!await orbitKey.isVisible()) await app.getByRole('button',{name:'− Minimize'}).click();
  await orbitKey.getByText('clipboard-vision', { exact: true }).waitFor();
  assert.doesNotMatch(await orbitKey.innerText(), /Compare scripted trains/);
  await page.waitForFunction(() => !document.querySelector('[data-manolo-chat] textarea')?.readOnly);
  await paste([{ url: fixtures.green }]);
  await picture.first().waitFor();
  await app.getByRole('button', { name: 'Tasks', exact: true }).click();
  const board = app.locator('[data-task-board]');
  await board.getByRole('button', { name: /Compare transport/ }).click();
  await board.getByText('Session activity observed').first().waitFor();
  await board.getByRole('button', { name: 'Steer task' }).click();
  await chat.getByText(/Steer · Compare transport/).waitFor();
  assert.equal(await picture.count(), 0);
  await paste([{ url: fixtures.blue }]);
  await picture.first().waitFor();
  await chat.getByRole('button', { name: 'Cancel' }).click();
  await picture.first().waitFor();
  await app.getByRole('button', { name: 'Tasks', exact: true }).click();
  await board.getByRole('button', { name: /Compare transport/ }).click();
  await board.getByRole('button', { name: 'Steer task' }).click();
  await chat.getByText(/Steer · Compare transport/).waitFor();
  assert.equal(await picture.count(), 0);
  assert.equal(puts, 4);
  await paste([{ url: fixtures.red }]);
  await picture.first().waitFor();
  await input.fill('Research this screenshot');
  await chat.getByRole('button', { name: 'Send guidance' }).click();
  await app.getByText('Guidance sent to the task session.').waitFor();
  await picture.first().waitFor(); // restored coordinator draft
  assert.equal(puts, 5);
  const { runs } = await (await client.get(Orchestration, {}, context)).read(context);
  const task = { session: runs[0].session, conversation: ROOT_MAIN };
  assert.notEqual(task.session, main.session);
  await assert.rejects(outsider.get(AgentConversation, task, context));
  const worker = withTicks(await client.get(AgentConversation, task, context), 'read');
  for (let n = 0; requests.length < 4 && n < 100; n++) await page.waitForTimeout(100);
  assert.deepEqual(requests[3], { model: 'clipboard-vision', hasText: true, images: [hash('red')] });
  const messages = async (conversation) => (await conversation.entries({ limit: 30 }, context)).items
    .filter((entry) => entry.kind === 'pi.harness.input' && entry.data.author.kind === 'person');
  const guidance = await messages(worker);
  assert.equal(guidance.length, 2);
  assert.ok(guidance.some(({ data }) => data.mentions?.some(m => m.outcome === 'expanded')));
  assert.equal((await messages(feed)).length, 2);
  const detail = await (await client.get(Supervision, {}, context)).detail({ id: runs[0].id, before: 0 }, context);
  assert.equal(detail.initial.brief, 'Compare scripted trains');
  const check = await client.get(ClipboardChat, {}, context);
  const preflight = {
    ...task, task: { id: runs[0].id, revision: detail.task.revision },
    model: { provider: detail.initial.provider, model: detail.initial.model, thinking: 'off' },
  };
  assert.equal(await check.check(preflight, context), 'ready');
  assert.equal(await check.check({ ...preflight, session: main.session }, context), 'changed');
  assert.equal(await check.check({ ...preflight, task: { ...preflight.task, revision: 0 } }, context), 'changed');
  for (let i=0; i<100; i++) {
    const entries = (await worker.entries({limit:30}, context)).items;
    if (entries.filter(e => e.kind === 'pi.assistant').length >= 2) break;
    await page.waitForTimeout(100);
  }
  // A selected-model change is not a request, a task replacement or a rewrite of historical usage.
  const store = await thingsStore(server.host, context);
  const agent = (await store.placesIn(task.session, context)).find(r => r.kind === AgentKind.name);
  const config = withTicks(await client.get(AgentKind.contract, { workspace: task.session, thing: agent.thing }, context), 'configure');
  await page.waitForFunction(()=>document.querySelector('[aria-label="Task activity and selected models"]')?.textContent.includes('clipboard-vision'));
  if (!await orbitKey.isVisible()) await app.getByRole('button',{name:'− Minimize'}).click();
  await orbitKey.getByText('clipboard-vision', { exact: true }).waitFor();
  const identity = await orbitKey.locator('strong').innerText();
  await config.setModel({ conversation: ROOT_MAIN, model: { ...preflight.model, model: 'clipboard-text' } }, context);
  await orbitKey.getByText('clipboard-text', { exact: true }).waitFor();
  assert.equal(await orbitKey.locator('strong').innerText(), identity);
  assert.equal(requests.length, 4);
  await app.getByRole('button', { name: 'Usage', exact: true }).click();
  const usage = app.locator('[data-usage]');
  await usage.getByText('Daily tokens').waitFor();
  await usage.locator('strong').filter({hasText:/^640$/}).waitFor();
  const coverage = (await (await client.get(Dashboard, {}, context)).usage(context)).attemptCoverage;
  assert.ok(coverage && coverage.sessions >= 2, 'Expected attempt evidence from both native sessions');
  assert.deepEqual([coverage.attempts, coverage.generations, coverage.repeatedAttempts, coverage.unlinkedAttempts], [4, 4, 0, 0]);
  assert.match(await usage.locator('[data-usage-attempts]').innerText(), /4 recorded attempts · 4 linked generations · 0 repeats · 0 unlinked/);
  for (const [name, session] of [['Manolo', main.session], ['general', task.session]]) {
    await usage.getByRole("button", {name: new RegExp(`^${name}.*320`)}).click();
    await usage.getByText(`Session · ${session.slice(-8)} — 320 tokens`, {exact:true}).waitFor();
    assert.equal(await usage.getByText(/Session · .*320 tokens/).count(), 1);
  }
  const models = usage.locator('[data-model-ranking]');
  assert.match(await models.innerText(), /clipboard-vision — 640 tokens · 100.0%/);
  await usage.getByText(/Session · .*320 tokens/).first().click();
  await usage.getByText(/clipboard-vision — 320 tokens/).first().waitFor();
  await usage.getByText(/Session · .*320 tokens/).first().click();
  assert.doesNotMatch(await usage.innerText(), /Research this screenshot|Compare scripted trains/);
  await usage.getByRole('button', {name:'90 days'}).click();
  assert.equal(await usage.getByRole('button', {name:/Filter to/}).count(),90);
  await usage.getByRole('button', {name:'30 days'}).click();
  // The explorer narrows one snapshot, not the date-only summaries or the live model.
  const explorer = usage.getByRole('region', {name:'Usage and outcomes'});
  const by = explorer.getByRole('combobox', {name:'Group by'});
  const pickUsage = name => explorer.getByRole('button', {name}).click();
  const selected = explorer.locator('[data-usage-selection]');
  assert.match(await selected.innerText(), /4 answered · 640 tokens/);
  await by.selectOption('requested');
  await pickUsage(/^Filter Requested model: .*clipboard-vision/);
  await by.selectOption('workspace');
  await pickUsage(/^Filter Project: general ·/);
  const forward = await selected.innerText();
  assert.match(forward, /2 answered · 320 tokens/);
  await by.selectOption('session');
  await explorer.getByRole('button', {name:`Filter Session: ${task.session}`, exact:true}).waitFor();
  await pickUsage('Clear filters');
  await by.selectOption('workspace');
  await pickUsage(/^Filter Project: general ·/);
  await by.selectOption('requested');
  await pickUsage(/^Filter Requested model: .*clipboard-vision/);
  assert.equal(await selected.innerText(), forward);
  await pickUsage(/^Remove Project: general/);
  assert.match(await selected.innerText(), /4 answered · 640 tokens/);
  await by.selectOption('effort');
  // The scripted provider reports no native effort. Pi's request must not fill it in.
  await pickUsage('Filter Provider effort: Unknown');
  await by.selectOption('requestedEffort');
  await explorer.getByRole('button', {name:/^Filter Requested effort:/}).first().click();
  assert.match(await explorer.innerText(), /Provider effort: 0/);
  await by.selectOption('outcome');
  await pickUsage('Filter Verified outcome: Unknown');
  await pickUsage('Compare previous period');
  const comparison = explorer.locator('[data-usage-comparison]');
  assert.match(await comparison.innerText(), /0 matched groups/);
  assert.match(await comparison.innerText(), /Unknown is never matched/);
  assert.match(await models.innerText(), /clipboard-vision — 640 tokens/);
  assert.doesNotMatch(await usage.innerText(), /clipboard-text|Research this screenshot|Compare scripted trains/);
  assert.equal(requests.length, 4);
  for (const width of [390, 1180]) {
    await page.setViewportSize({width, height: 1600});
    await page.waitForTimeout(300);
    assert.ok(await usage.evaluate(el => el.scrollWidth <= el.clientWidth));
    if (process.env.USAGE_PREVIEW) await app.locator(':scope > div').first().screenshot({path: `assistant/usage-${width}.png`});
  }

  await usage.getByRole('button', {name:'90 days'}).click();
  assert.ok(await explorer.getByRole('button', {name:'Compare previous period'}).isDisabled());
  assert.equal(await comparison.count(), 0);
  await usage.getByRole('button', {name:'Refresh', exact:true}).click();
  await explorer.getByRole('button', {name:/^Filter Requested model:/}).first().waitFor();
  assert.ok(await explorer.getByRole('button', {name:'Clear filters'}).isDisabled());
  assert.match(await selected.innerText(), /4 answered · 640 tokens/);
  assert.equal(requests.length, 4);

  // The provider can fail after acceptance. Never mistake a dispatch receipt for a result.
  const sender = withTicks(await client.get(AgentConversation, task, context), 'send');
  rejectModel = true;
  await sender.submit({ parts: ['Exercise provider rejection'], whenBusy: 'followUp', requestId: 'reject-model' }, context);
  const errors = async () => (await worker.entries({ limit: 30 }, context)).items
    .filter(e => e.kind === 'pi.assistant' && e.model[0]?.stopReason === 'error');
  for (let i = 0; i < 100 && !(await errors()).length; i++) await page.waitForTimeout(100);
  assert.equal((await errors()).length, 1);
  assert.equal(requests.length, 5);
  assert.equal((await messages(worker)).length, 3);
  assert.deepEqual((await (await client.get(Orchestration, {}, context)).read(context)).runs, runs);
  // End this disposable browser sign-in while the loaded snapshot is visible.
  // The already rendered report must disappear without another manual read.
  await explorer.waitFor();
  assert.equal(await server.host.root(async ctx => (await ctx.get(SignIns, {})).revoke({
    person: principal.person, signIn: signIn.signIn,
  }, ctx), context), true);
  await explorer.waitFor({state:'detached'});
  assert.equal(await models.count(), 0);
  assert.equal(requests.length, 5);
});
