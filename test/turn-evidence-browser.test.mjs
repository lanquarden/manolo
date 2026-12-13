import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { workspaceChromium } from '../fixtures/workspace-chromium.mjs';

// #104/#90's Conversation entry point, over the built Next export a person opens: a finished turn carries an optional
// Evidence disclosure that reads that turn's own authorized detail (`GET /api/turns/:id?evidence=1`) once, when the owner
// opens it - and shows nothing at all when the read is refused.
//
// The claims this file makes, because the unit parser alone cannot: the disclosure asks for nothing before it is opened and
// nothing on a turn that has not settled; the request names the exact turn ID the row holds; the facts it draws are the
// same composition digests and attempt facts the Task detail draws; closing and reopening it is a second read rather than a
// cached one; a failed read leaves no earlier reading on screen; and the same disclosure is reachable and legible at phone
// width. Opt-in on MANOLO_NEXT_WORKSPACE_DIR, like the other production-export checks: building one needs Next.

const chromium = process.env.CHROMIUM_BIN ?? 'chromium';
const missingChromium = spawnSync(chromium, ['--version']).error?.code === 'ENOENT';
const builtDir = process.env.MANOLO_NEXT_WORKSPACE_DIR;
const skip = builtDir ? false : 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export';

test('a finished Chat turn reads its own evidence on demand, and fails closed when it cannot', { timeout: 180_000, skip }, async t => {
  // Opt-in is the only skip: once the variable is set, a missing browser or export is a failure, not a pass.
  assert.ok(!missingChromium, `MANOLO_NEXT_WORKSPACE_DIR is set but ${chromium} is not available`);
  assert.ok(existsSync(join(builtDir, 'index.html')), `MANOLO_NEXT_WORKSPACE_DIR (${builtDir}) has no index.html; build web/out first`);

  const repo = fileURLToPath(new URL('../', import.meta.url));
  const demo = spawn(process.execPath, ['scripts/demo.mjs'], {
    cwd: repo, env: { ...process.env, MANOLO_NEXT_WORKSPACE_DIR: builtDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(demo, 'close');
  t.after(async () => {
    demo.kill('SIGTERM');
    await closed;
  });
  let log = '';
  for (const stream of [demo.stdout, demo.stderr]) stream.on('data', chunk => { log += chunk; });
  let base;
  for (let attempt = 0; attempt < 400; attempt++) {
    base = /Manolo offline demo: (http:\/\/127\.0\.0\.1:\d+)/.exec(log)?.[1];
    if (base || demo.exitCode !== null) break;
    await sleep(50);
  }
  assert.ok(base, log);

  const { command, run, requests, sessionId, intercept } = await workspaceChromium(t);
  // The relay's own demo login, installed as the browser's cookie: the page's API reads then authenticate exactly as they
  // do after a browser sign-in, with no test-only header.
  const login = await fetch(`${base}/login`, {
    method: 'POST', redirect: 'manual', body: new URLSearchParams({ username: 'owner', password: 'owner' }),
  });
  assert.equal(login.status, 303);
  const cookie = login.headers.get('set-cookie')?.match(/^([^=]+)=([^;]+)/);
  assert.ok(cookie);
  assert.equal((await command('Network.setCookie', {
    url: base, name: cookie[1], value: cookie[2], httpOnly: true, sameSite: 'Strict',
  })).success, true);
  await command('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await command('Page.navigate', { url: `${base}/` });

  const wait = async (expression, label, tries = 300) => {
    for (let attempt = 0; attempt < tries; attempt++) {
      if (await run(expression)) return;
      await sleep(50);
    }
    const seen = await run(`(() => document.body?.innerText?.slice(-1200) ?? '')()`).catch(() => '');
    assert.fail(`${label}; on screen: ${seen}\n${log}`);
  };
  const evidenceReads = () => requests.filter(entry => /\/api\/turns\/[^/]+\?evidence=1$/.test(entry.url));
  const turnIds = () => run(`[...document.querySelectorAll('[data-turn-id]')].map(node => node.getAttribute('data-turn-id'))`);
  const disclosure = id => `document.querySelector('[data-turn-evidence="${id}"]')`;
  const openEvidence = async id => {
    await run(`(() => { const node = ${disclosure(id)}; node.open = true; node.dispatchEvent(new Event('toggle')); })()`);
  };
  const closeEvidence = async id => {
    await run(`(() => { const node = ${disclosure(id)}; node.open = false; node.dispatchEvent(new Event('toggle')); })()`);
  };
  const send = async text => {
    // The composer is a controlled textarea: clear any retained DOM value first, so a second test prompt cannot ride on the
    // first one and the assertion below is about exactly the text that was submitted.
    await run(`(() => { const area = document.querySelector('textarea'); area.focus(); area.select(); })()`);
    await command('Input.insertText', { text });
    await wait(`document.querySelector('textarea').value === ${JSON.stringify(text)}`, 'the composer did not take the prompt');
    await run(`document.querySelector('#chat-panel button[type="submit"]').click()`);
  };
  // A row is settled when its own prompt is the text that was sent and the fixture reply for it is on screen: a substring
  // match would accept a concatenated prompt from a composer that did not clear.
  const waitTurn = async (index, text) => wait(`(() => {
    const row = document.querySelectorAll('[data-turn-id]')[${index}];
    if (!row) return false;
    const prompt = row.querySelector('p');
    return Boolean(prompt) && prompt.innerText === ${JSON.stringify(text)}
      && row.innerText.includes(${JSON.stringify(`Fixture: ${text}`)});
  })()`, `turn ${index} did not settle as submitted`);

  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the built export never signed in');
  await run(`document.querySelector('#chat-tab').click()`);

  // --- A settled turn, unopened. ----------------------------------------------------------------
  const FIRST = 'Turn evidence desktop';
  await send(FIRST);
  await waitTurn(0, FIRST);
  await wait(`document.querySelectorAll('[data-turn-evidence]').length === 1`, 'a finished turn has no Evidence disclosure');
  const [first] = await turnIds();
  assert.ok(first, 'the settled row carries its own turn ID');

  // Closed by default, and the summary claims nothing about the execution before it is read.
  assert.equal(await run(`${disclosure(first)}.open`), false, 'the Evidence disclosure is closed by default');
  assert.equal(await run(`${disclosure(first)}.querySelector('summary').innerText.includes('Evidence')`), true);
  assert.equal(await run(`${disclosure(first)}.getAttribute('data-turn-evidence-state')`), 'idle');
  assert.equal(evidenceReads().length, 0, 'nothing read the evidence before the disclosure was opened');

  // The disclosure is operable from the keyboard: its summary is a focusable control inside a native `<details>`.
  await run(`${disclosure(first)}.querySelector('summary').focus()`);
  assert.equal(await run(`document.activeElement === ${disclosure(first)}.querySelector('summary')`), true,
    'the Evidence summary is not reachable by keyboard');

  // --- Opened: one read of this turn's own detail. ----------------------------------------------
  await openEvidence(first);
  await wait(`Boolean(${disclosure(first)}.querySelector('[data-execution-evidence-body]'))`, 'the evidence body did not render');
  const readsAfterOpen = evidenceReads();
  assert.equal(readsAfterOpen.length, 1, 'one open is one read');
  assert.equal(readsAfterOpen[0].url, `${base}/api/turns/${encodeURIComponent(first)}?evidence=1`,
    'the read addresses the row’s own turn ID, not a neighbouring message’s');
  assert.equal(readsAfterOpen[0].method, 'GET');

  const state = await run(`${disclosure(first)}.getAttribute('data-turn-evidence-state')`);
  assert.equal(state, 'ready');
  const summary = await run(`${disclosure(first)}.querySelector('summary').innerText`);
  assert.match(summary, /Evidence/);
  assert.match(summary, /Available/);

  const body = await run(`${disclosure(first)}.querySelector('[data-execution-evidence-body]').innerText`);
  assert.match(body, /COMPOSITION/i);
  assert.match(body, /[0-9a-f]{64}/, 'the composition or prompt fingerprint is on screen');
  assert.match(body, /REQUESTS AND ATTEMPTS/i);
  assert.match(body, /Prepared before any provider was involved\./);
  assert.match(body, /EVALUATION/i);
  assert.match(body, /Unmeasured/, 'a missing evaluation reads as unmeasured, not passed');
  // The evidence is digests and numbers: the turn's own prompt and reply stay in the transcript beside it.
  assert.equal(await run(`${disclosure(first)}.innerText.includes(${JSON.stringify(FIRST)})`), false,
    'the owner’s prompt text is not part of the evidence');
  assert.equal(await run(`${disclosure(first)}.innerText.includes('Fixture:')`), false,
    'the reply text is not part of the evidence');
  // Facts, not controls: this read offers no send, retry, cancel or new slot.
  assert.equal(await run(`${disclosure(first)}.querySelectorAll('button, a, input, select, textarea').length`), 0);

  // --- Closing drops it; reopening is a second read, not a cached pane. -------------------------
  await closeEvidence(first);
  assert.equal(await run(`${disclosure(first)}.getAttribute('data-turn-evidence-state')`), 'idle');
  assert.equal(await run(`Boolean(${disclosure(first)}.querySelector('[data-execution-evidence-body]'))`), false,
    'a closed disclosure keeps no reading');
  await openEvidence(first);
  await wait(`Boolean(${disclosure(first)}.querySelector('[data-execution-evidence-body]'))`, 'the reopened body did not render');
  assert.equal(evidenceReads().length, 2, 'reopening asks again rather than reusing a stale reading');
  await closeEvidence(first);

  // --- A hidden document drops the reading; returning is a fresh open. --------------------------
  // The shell keeps a visited panel mounted behind another tab, and a background tab is a hidden but running document.
  // Hiding either must not leave a private reading on a pane nobody is looking at, and coming back must wait for this
  // activation's own authorized answer instead of painting the one it made while it was away.
  await openEvidence(first);
  await wait(`Boolean(${disclosure(first)}.querySelector('[data-execution-evidence-body]'))`, 'the third open did not render');
  const beforeHide = evidenceReads().length;
  await command('Page.setWebLifecycleState', { state: 'frozen' });
  await sleep(250);
  await command('Page.setWebLifecycleState', { state: 'active' });
  await wait(`document.visibilityState === 'hidden'`, 'the document did not report itself hidden');
  await wait(`(${disclosure(first)}.getAttribute('data-turn-evidence-state') === 'idle')`,
    'a hidden document kept its evidence reading');
  assert.equal(await run(`${disclosure(first)}.open`), false, 'a hidden document left the disclosure open');
  assert.equal(await run(`Boolean(${disclosure(first)}.querySelector('[data-execution-evidence-body]'))`), false,
    'a hidden document kept the evidence body');
  assert.equal(evidenceReads().length, beforeHide, 'a hidden document read evidence by itself');
  // Showing it again is the browser's own visible transition: the disclosure stays closed and reads nothing until it is
  // opened, and that open is one more read rather than the reading it made while hidden.
  await command('Emulation.setFocusEmulationEnabled', { enabled: true });
  await wait(`document.visibilityState === 'visible'`, 'the document did not come back on screen');
  assert.equal(await run(`${disclosure(first)}.getAttribute('data-turn-evidence-state')`), 'idle',
    'showing it again restored the reading it made while hidden');
  assert.equal(await run(`${disclosure(first)}.open`), false, 'showing it again reopened a disclosure nobody opened');
  assert.equal(evidenceReads().length, beforeHide, 'showing the document read evidence without an open');
  await openEvidence(first);
  await wait(`Boolean(${disclosure(first)}.querySelector('[data-execution-evidence-body]'))`,
    'the re-shown document did not read again');
  assert.equal(evidenceReads().length, beforeHide + 1, 'returning asks again rather than reusing the hidden reading');
  await closeEvidence(first);

  // --- Switching away from the Chat tab drops the reading; returning is a fresh open. ----------
  await openEvidence(first);
  await wait(`Boolean(${disclosure(first)}.querySelector('[data-execution-evidence-body]'))`,
    'the open before switching tabs did not render');
  const beforeTabSwitch = evidenceReads().length;
  await run(`document.querySelector('#tasks-tab').click()`);
  await wait(`document.querySelector('#chat-panel').hidden === true`, 'switching to Tasks did not hide the Chat panel');
  await wait(`(${disclosure(first)}.getAttribute('data-turn-evidence-state') === 'idle')`,
    'switching away from Chat kept its evidence reading');
  assert.equal(await run(`${disclosure(first)}.open`), false, 'switching away from Chat left the disclosure open');
  assert.equal(await run(`Boolean(${disclosure(first)}.querySelector('[data-execution-evidence-body]'))`), false,
    'switching away from Chat kept the evidence body');
  assert.equal(evidenceReads().length, beforeTabSwitch, 'a hidden Chat panel read evidence by itself');
  await run(`document.querySelector('#chat-tab').click()`);
  await wait(`document.querySelector('#chat-panel').hidden === false`, 'switching back did not show the Chat panel');
  assert.equal(await run(`${disclosure(first)}.getAttribute('data-turn-evidence-state')`), 'idle',
    'returning to Chat restored the reading dropped while hidden');
  assert.equal(await run(`${disclosure(first)}.open`), false, 'returning to Chat reopened a disclosure nobody opened');
  assert.equal(evidenceReads().length, beforeTabSwitch, 'returning to Chat read evidence without an open');
  await openEvidence(first);
  await wait(`Boolean(${disclosure(first)}.querySelector('[data-execution-evidence-body]'))`,
    'reopening after returning to Chat did not read again');
  assert.equal(evidenceReads().length, beforeTabSwitch + 1, 'returning to Chat asks again rather than reusing stale evidence');
  await closeEvidence(first);

  // --- A refused read shows nothing, not the previous turn’s facts. -----------------------------
  const SECOND = 'Turn evidence refused';
  await send(SECOND);
  await waitTurn(1, SECOND);
  await wait(`document.querySelectorAll('[data-turn-evidence]').length === 2`, 'the second finished turn has no Evidence disclosure');
  const [, second] = await turnIds();
  assert.ok(second && second !== first, 'the second row has its own turn ID');

  const tap = await intercept(sessionId, command, { urlPattern: `*${encodeURIComponent(second)}?evidence=1*`, hold: 1 });
  t.after(() => tap.stop());
  await openEvidence(second);
  const paused = await tap.next();
  await tap.release(paused, { fail: true });
  await wait(`Boolean(${disclosure(second)}.querySelector('[data-turn-evidence-refusal]'))`, 'the refused read did not fail closed');
  const refusal = await run(`${disclosure(second)}.querySelector('[data-turn-evidence-refusal]').innerText`);
  assert.match(refusal, /Could not read this turn’s evidence|Could not read this turn's evidence/);
  assert.match(refusal, /Nothing from another turn/, 'the refusal says nothing was substituted');
  assert.equal(await run(`${disclosure(second)}.querySelectorAll('[data-execution-evidence-body]').length`), 0,
    'a refused read rendered no evidence body');
  assert.equal(await run(`${disclosure(second)}.querySelectorAll('[data-evidence-composition]').length`), 0);
  assert.equal(await run(`${disclosure(second)}.getAttribute('data-turn-evidence-state')`), 'refused');
  await tap.stop();
  await closeEvidence(second);

  // --- Phone width: the same disclosure, an adequate target, no horizontal overflow. ------------
  await command('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await command('Page.navigate', { url: `${base}/` });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the phone export never signed in');
  await wait(`document.querySelectorAll('[data-turn-evidence]').length === 2`, 'history did not restore both finished turns');
  await wait(`Boolean(${disclosure(first)}.querySelector('summary'))`, 'the restored turn has no Evidence summary');
  // Restoring the transcript from history reads no evidence: the disclosures come back closed and idle. The seven reads so
  // far are the first open, its reopen, the hidden document's open, the open after it came back, the tab-switch open, the
  // open after returning to Chat, and the second turn's refused read; history adds none.
  assert.equal(evidenceReads().length, 7, 'a reloaded transcript read evidence before any disclosure was opened');
  assert.equal(await run(`${disclosure(first)}.getAttribute('data-turn-evidence-state')`), 'idle');
  const target = await run(`(() => { const box = ${disclosure(first)}.querySelector('summary').getBoundingClientRect();
    return { height: box.height, width: box.width, right: box.right }; })()`);
  assert.ok(target.height >= 44, `the Evidence summary is a ${target.height}px touch target at 390px`);
  assert.ok(target.right <= 390, 'the Evidence summary runs off the phone');
  await openEvidence(first);
  await wait(`Boolean(${disclosure(first)}.querySelector('[data-execution-evidence-body]'))`, 'the evidence did not render at phone width');
  const phone = await run(`(() => {
    const pane = ${disclosure(first)};
    return { page: document.documentElement.scrollWidth, inner: window.innerWidth, right: pane.getBoundingClientRect().right,
      text: pane.querySelector('[data-execution-evidence-body]').innerText };
  })()`);
  assert.equal(phone.page <= phone.inner, true, `the page overflowed at 390px (${phone.page} > ${phone.inner})`);
  assert.equal(phone.right <= phone.inner, true, 'the evidence pane ran off the phone');
  assert.match(phone.text, /COMPOSITION/i);
  await closeEvidence(first);

  // --- A revoked session fails closed and drops already-open disclosures. ----------------------
  // The relay's answer to a read whose session is no longer valid is a 401. It is answered here rather than by clearing
  // cookies because the assertion is about this pane's reaction to that answer, not about the relay's cookie handling.
  // An earlier turn's already-open disclosure must close and drop its body when another request discovers the session ended,
  // while the disclosure whose own read failed keeps its refusal message.
  await openEvidence(first);
  await wait(`Boolean(${disclosure(first)}.querySelector('[data-execution-evidence-body]'))`,
    'the first disclosure did not render before session expiry');
  assert.equal(await run(`${disclosure(first)}.getAttribute('data-turn-evidence-state')`), 'ready');
  const revokedTap = await intercept(sessionId, command, { urlPattern: `*${encodeURIComponent(second)}?evidence=1*`, hold: 1 });
  t.after(() => revokedTap.stop());
  await openEvidence(second);
  const revokedPaused = await revokedTap.next();
  const unauthenticated = Buffer.from(JSON.stringify({ error: 'unauthenticated' })).toString('base64');
  await command('Fetch.fulfillRequest', {
    requestId: revokedPaused.requestId, responseCode: 401,
    responseHeaders: [{ name: 'content-type', value: 'application/json' }], body: unauthenticated,
  });
  await wait(`(${disclosure(second)}.getAttribute('data-turn-evidence-state') === 'refused')`,
    'a revoked read did not fail closed');
  await wait(`(${disclosure(first)}.getAttribute('data-turn-evidence-state') === 'idle')`,
    'an open disclosure kept its reading after session expiry');
  assert.equal(await run(`${disclosure(first)}.open`), false,
    'an open disclosure stayed open after session expiry');
  assert.equal(await run(`${disclosure(first)}.querySelectorAll('[data-execution-evidence-body]').length`), 0,
    'an open disclosure kept its evidence body after session expiry');
  const revoked = await run(`${disclosure(second)}.querySelector('[data-turn-evidence-refusal]').innerText`);
  assert.match(revoked, /Your Manolo sign-in expired/);
  assert.equal(await run(`${disclosure(second)}.querySelectorAll('[data-execution-evidence-body]').length`), 0,
    'a revoked read rendered no evidence body');
  await revokedTap.stop();

  // --- A locally settled row asks the relay for nothing. ---------------------------------------
  // The status-check 404 is the relay answering that it holds no such turn, and this screen settles the row so the composer
  // reopens. That row is not a turn the relay ever answered for, so it must not draw an Evidence disclosure: opening one
  // would read `/api/turns/<local id>?evidence=1` for an answer that can only be a refusal. The row here is the one a reload
  // restores from the browser's own record of a send, which is exactly the local row this screen can hold.
  const scope = await (await fetch(`${base}/api/session`, { headers: { cookie: `${cookie[1]}=${cookie[2]}` } })).json();
  const localId = 'local-unconfirmed-1';
  await run(`localStorage.setItem(${JSON.stringify(`manolo.pending-turn.v1.${scope.user}.${scope.agent}`)},
    JSON.stringify({ id: ${JSON.stringify(localId)}, text: 'This send was never admitted' }))`);
  await command('Page.navigate', { url: `${base}/` });
  await wait(`Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the reloaded page never signed in');
  await run(`document.querySelector('#chat-tab').click()`);
  const localRow = `document.querySelector('[data-turn-id="${localId}"]')`;
  await wait(`Boolean(${localRow})`, 'the reloaded page did not restore the unconfirmed send');
  await run(`(() => { const button = [...${localRow}.querySelectorAll('button')]
    .find(node => /Check status/i.test(node.textContent ?? '')); button.click(); })()`);
  await wait(`(${localRow}.innerText.includes('Manolo has no record of that turn.'))`,
    'the status check did not settle the row on the relay’s own answer');
  assert.equal(await run(`${localRow}.querySelectorAll('[data-turn-evidence]').length`), 0,
    'a row the relay never confirmed offered an Evidence disclosure');
  assert.equal(evidenceReads().filter(entry => entry.url.includes(encodeURIComponent(localId))).length, 0,
    'a row the relay never confirmed asked it for evidence');
  assert.equal(await run(`${localRow}.innerText.includes('Evidence')`), false, 'the locally settled row names no evidence');
});
