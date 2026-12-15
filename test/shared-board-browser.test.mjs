import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { workspaceChromium } from '../fixtures/workspace-chromium.mjs';
import { basic, builtDir, launchWorker, until } from '../fixtures/workspace-freshness.mjs';
import { root, secret, sharedRelay } from '../fixtures/shared-board.mjs';

const optIn = { timeout: 60_000, skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export' };
const panel = 'document.querySelector("#shared-panel:not([hidden])")';
const detail = '/?section=shared&board=team&sharedTask=2';

async function open(t, address = '/', { narrow = false, disabled = false, alternate = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'shared-browser-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const worker = launchWorker(t, dir);
  const relay = await sharedRelay(t, { alternate, workerUrl: await worker.url(), workAgents: ['primary'],
    ...(disabled && { sharedBoards: undefined }) });
  const page = await workspaceChromium(t);
  const { command, run, requests } = page;
  await command('Network.setExtraHTTPHeaders', { headers: basic });
  if (narrow) await command('Emulation.setDeviceMetricsOverride', { width: 375, height: 800, mobile: true, deviceScaleFactor: 1 });
  await command('Page.navigate', { url: relay.base + address });
  const wait = (code, message) => until(() => run(code), message, 8000);
  const visible = text => wait(`${panel}?.innerText.includes(${JSON.stringify(text)})`, text);
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'workspace ready');
  const safe = async () => {
    const html = await run('document.documentElement.outerHTML');
    for (const marker of [secret, relay.token, relay.url, 'pilot:user:', 'private.invalid']) assert.equal(html.includes(marker), false);
    assert.deepEqual(requests.map(r => r.url).filter(url => url.startsWith(relay.url) || /\/api\/tasks\/(?!events(?:\?|$))[^/?]+/.test(url)), []);
    assert.ok(requests.filter(r => r.url.includes('/api/shared/')).every(r => r.method === 'GET'));
    assert.equal(await run(`Boolean(${panel}?.querySelector('form,textarea,[href*="section=tasks"],[href*="section=chat"]'))`), false);
  };
  return { ...relay, ...page, wait, visible, safe };
}

test('Shared is opt-in: the personal workspace stays the default; page, filter and follow only Board links', optIn, async t => {
  const { state, run, wait, visible, safe } = await open(t);
  assert.equal(await run(`document.querySelector('#chat-tab').getAttribute('aria-selected')`), 'true');
  assert.equal(state.requests.length, 0);
  state.rows = Array.from({ length: 26 }, (_, index) => root(String(index + 1), index === 1 ? 'review' : 'impl'));
  await run("document.querySelector('#shared-tab').click()");
  await visible('Next page');
  assert.equal(await run(`${panel}.querySelectorAll('li').length`), 25);
  await run(`${panel}.querySelector('nav a').click()`);
  await visible('Board task #26');
  assert.equal(state.requests.at(-1).query.after, '25');
  await run(`(() => {
    const filter = [...${panel}.querySelectorAll('select')].find(el => [...el.options].some(option => option.value === 'review'));
    filter.value = 'review'; filter.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await visible('Board task #2');
  assert.equal(state.requests.at(-1).query.label, 'manolo.blueprint=review');
  assert.equal(state.requests.at(-1).query.after, undefined);
  assert.deepEqual(await run(`[...${panel}.querySelectorAll('li a')].map(a => a.getAttribute('href'))`), [detail]);
  await run(`${panel}.querySelector('li a').click()`);
  await wait(`${panel}?.querySelector('h2')?.textContent === 'Board task #2'`, 'linked detail');
  await visible('passed');
  await safe();
  await run('history.back()');
  await wait(`${panel}?.querySelectorAll('li').length === 1 && location.search.includes('blueprint=review')`, 'Back restores the filter');
  await run("document.querySelector('#chat-tab').click()");
  await wait(`!document.querySelector('#shared-panel li') && !location.search.includes('shared')`, 'leaving clears the Board');
});

test('direct mobile inspection drops hidden data and checks revocation before showing it again', optIn, async t => {
  const { state, run, command, visible, wait, safe } = await open(t, detail, { narrow: true });
  await visible('passed');
  await visible('ada');
  await safe();
  assert.ok(await run('document.documentElement.scrollWidth <= innerWidth'));
  await command('Page.setWebLifecycleState', { state: 'frozen' });
  await command('Page.setWebLifecycleState', { state: 'active' });
  await wait(`document.hidden && !document.querySelector('#shared-panel article')`, 'hidden details discarded');
  state.status = 403;
  await command('Emulation.setFocusEmulationEnabled', { enabled: true });
  await visible('do not have access');
  assert.equal(await run(`${panel}.innerText.includes("passed")`), false);
  assert.equal(state.requests.at(-1).pathname, '/api/board/me');
  await safe();
  const refresh = () => run(`[...${panel}.querySelectorAll('button')].find(b => b.innerText === 'Refresh').click()`);
  state.status = 503;
  await refresh();
  await visible('unavailable');
  state.status = 200;
  state.rows[0].task.result = 'changes_requested';
  await refresh();
  await visible('changes_requested');
  assert.equal(await run(`${panel}.innerText.includes("passed")`), false);
  await safe();
});

test('switching Boards drops the old detail even when both Boards have task #2', optIn, async t => {
  const { state, run, wait, visible, safe } = await open(t, detail, { alternate: true });
  await visible('passed');
  const gate = Promise.withResolvers();
  state.delay = gate.promise;
  const before = state.requests.length;
  try {
    await run(`[...${panel}.querySelectorAll('button')].find(b => b.innerText === 'Refresh').click()`);
    await until(() => state.requests.length >= before + 2, 'delayed old Board read', 1800);
    await wait(`!${panel}.querySelector('article')`, 'refresh clears prior card');
    await run(`(() => {
      const board = ${panel}.querySelector('select');
      board.value = 'second'; board.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await visible('rejected');
  } finally { gate.resolve(); }
  await run(`${panel}.querySelector('li a').click()`);
  await wait(`${panel}?.querySelector('article')?.innerText.includes('rejected')`, 'other Board detail');
  assert.equal(await run('location.search'), '?section=shared&board=second&sharedTask=2');
  assert.equal(await run(`${panel}.innerText.includes('passed')`), false);
  await safe();
});

test('malformed and disabled Shared addresses cannot fall back to a Board or private Task read', optIn, async t => {
  const bad = await open(t, detail + '&sharedTask=3');
  await bad.visible('Invalid');
  assert.equal(bad.state.requests.length, 0);
  await bad.safe();
  const mixed = detail + '&task=' + 'f'.repeat(32);
  await bad.run(`history.pushState(null, '', '${mixed}'); window.dispatchEvent(new PopStateEvent('popstate'))`);
  await bad.wait(`${panel}?.innerText.includes('Invalid') && document.querySelector('#tasks-tab').getAttribute('aria-selected') === 'false'`, 'no mixed navigation');
  await bad.safe();
  const off = await open(t, mixed, { disabled: true });
  assert.equal(await off.run("document.querySelector('#chat-tab').getAttribute('aria-selected')"), 'true');
  assert.equal(await off.run("Boolean(document.querySelector('#shared-tab'))"), false);
  assert.equal(off.state.requests.length, 0);
  await off.safe();
});
