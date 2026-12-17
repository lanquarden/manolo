import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { workspaceChromium } from '../fixtures/workspace-chromium.mjs';

const bundled = process.env.MANOLO_TEST_BUNDLED_NEXT;
const repo = join(import.meta.dirname, '..');
const owner = 'alice';
const agent = 'private-home';
const password = 'synthetic-browser-password-'.repeat(2);
const message = '  Synthetic question\nsecond line  ';
const reply = 'Synthetic reply\n<img data-chat-fixture> [literal link](/should-not-open)';

async function until(check, label) {
  const deadline = Date.now() + 10_000;
  do {
    const result = await check();
    if (result) return result;
    await sleep(50);
  } while (Date.now() < deadline);
  assert.fail(label);
}

async function startHome(t) {
  const root = await mkdtemp(join(tmpdir(), 'manolo-infinitary-browser-'));
  let child;
  let closed;
  t.after(async () => {
    if (child) {
      child.kill('SIGTERM');
      try {
        await waitForExit(closed);
      } catch (error) {
        if (child.pid && child.exitCode === null && child.signalCode === null) process.kill(-child.pid, 'SIGKILL');
        await closed;
        throw error;
      }
    }
  });
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const image = join(root, 'image');
  const profile = join(root, 'profile');
  const home = join(root, 'private-home');
  const binary = join(root, 'fake-axi');
  const passwordFile = join(root, 'browser-password');
  for (const dir of [profile, home, join(image, 'tools'), join(image, 'workspace')]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  await Promise.all([
    cp(join(repo, 'src'), join(image, 'src'), { recursive: true }),
    copyFile(join(repo, 'tools/infinitary-home.mjs'), join(image, 'tools/infinitary-home.mjs')),
    copyFile(bundled, join(image, 'workspace/bundled-next.json')),
    symlink(join(repo, 'node_modules'), join(image, 'node_modules'), 'dir'),
    writeFile(passwordFile, `${password}\n`, { mode: 0o600 }),
    writeFile(binary, `#!${process.execPath}
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join } = require('node:path');
const profile = process.env.INFINITARY_DATA;
const sends = join(profile, 'sends.ndjson');
const [operation, channel, ...args] = process.argv.slice(2);
assert.equal(operation, 'api');
assert.equal(args.pop(), '--json');
let value;
if (channel === 'inf:app:healthcheck') {
  assert.deepEqual(args, []);
  value = {ok: true, platform: 'linux', version: '0.8.20-alpha.208', protocolVersion: '16.0.0'};
} else if (channel === 'inf:converse') {
  assert.equal(args.length, 2);
  assert.equal(args[0], '--input');
  const [text, ...extra] = JSON.parse(fs.readFileSync(args[1], 'utf8'));
  assert.deepEqual(extra, []);
  fs.appendFileSync(sends, JSON.stringify(text) + '\\n');
  value = {ok: true};
} else if (channel === 'inf:conversation:thread') {
  assert.deepEqual(args.map(JSON.parse), [{limit: 30}]);
  const settled = fs.existsSync(join(profile, 'finish'));
  const texts = fs.existsSync(sends) ? fs.readFileSync(sends, 'utf8').trimEnd().split('\\n').map(JSON.parse) : [];
  value = {more: false, rounds: texts.map((you, i) => ({
    kind: 'message', id: 'round-' + i, at: i + 1, you, through: 'command',
    reply: settled ? {eligibility: 'completed', text: 'Not the display text', words: ${JSON.stringify(reply)}} : null,
  })).reverse()};
} else throw new Error('Unsupported synthetic command');
console.log(JSON.stringify({channel, value}));
`, { mode: 0o700 }),
  ]);
  child = spawn(process.execPath, ['tools/infinitary-home.mjs'], {
    cwd: image, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: {
      PATH: process.env.PATH, TMPDIR: tmpdir(),
      ...(process.env.NODE_COMPILE_CACHE && { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE }),
      INFINITARY_DATA: profile, INFINITARY_AXI: binary, MANOLO_HOME_ROOT: home,
      MANOLO_INFINITARY_OWNER: owner, MANOLO_AGENT_ID: agent, MANOLO_PASSWORD_FILE: passwordFile, PORT: '0',
    },
  });
  closed = once(child, 'close');
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log += chunk; });
  const port = await until(() => {
    assert.equal(child.exitCode, null, log);
    return /^web listening on 127\.0\.0\.1:(\d+)$/m.exec(log)?.[1];
  }, 'launcher did not print the web listening address').catch(error => { throw new Error(`${error.message}\n${log}`, { cause: error }); });
  return {
    base: `http://127.0.0.1:${port}`,
    async sends() {
      try { return (await readFile(join(profile, 'sends.ndjson'), 'utf8')).trimEnd().split('\n').map(JSON.parse); }
      catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    },
    finish: () => writeFile(join(profile, 'finish'), ''),
  };
}

async function waitForExit(promise) {
  const controller = new AbortController();
  try {
    return await Promise.race([promise, sleep(25_000, undefined, { signal: controller.signal }).then(() => {
      assert.fail('Infinitary launcher did not stop on SIGTERM');
    })]);
  } finally { controller.abort(); }
}

const button = name => `[...document.querySelectorAll('button')].find(button => button.textContent.trim() === ${JSON.stringify(name)})`;
const ready = `[...document.querySelectorAll('h1,h2,[role="heading"]')].some(heading => heading.textContent.trim() === 'Private chat')`;
const textVisible = text => `document.body?.innerText.includes(${JSON.stringify(text)})`;

async function compose(page, text) {
  await until(() => page.run(`document.querySelector('textarea')?.readOnly === false`), 'Message composer never appeared');
  await page.run(`document.querySelector('textarea').focus()`);
  await page.command('Input.insertText', { text });
  assert.equal(await page.run(`document.querySelector('textarea').value`), text);
  await until(() => page.run(`${button('Send')}?.disabled === false`), 'Send never became enabled');
  await page.run(`${button('Send')}.click()`);
}

function apiRequests(browser, base, session = browser.sessionId) {
  return browser.requestsOf(session).filter(row => row.url.startsWith(`${base}/api/`))
    .map(row => `${row.method} ${row.url.slice(base.length)}`);
}

function assertBound({ request }) {
  assert.equal(new Headers(request.headers).get('X-Manolo-Private-Chat'), JSON.stringify([owner, agent]));
}

function checkPrivateRequests(rows) {
  assert.ok(rows.length > 0);
  let authenticated = false;
  for (const row of rows) {
    if (row === 'GET /api/session') authenticated = true;
    else {
      assert.ok(authenticated, `request before session gate: ${row}`);
      assert.match(row, /^(?:GET \/api\/turns(?:\/[A-Za-z0-9_-]{1,128})?|POST \/api\/turns)$/, `non-chat API request: ${row}`);
    }
  }
}

test('image-bundled Chromium private chat signs in, reconciles without resending and signs out', {
  timeout: 65_000,
  skip: !bundled && 'set MANOLO_TEST_BUNDLED_NEXT to the packaged image bundle',
}, async t => {
  const home = await startHome(t);
  const { base } = home;
  const browser = await workspaceChromium(t);
  const { command, run, sessionId, intercept } = browser;
  const get = (path, cookie) => fetch(`${base}${path}`, {
    redirect: 'manual', signal: AbortSignal.timeout(5_000), headers: cookie ? { cookie } : {},
  });
  assert.equal((await get('/api/session')).status, 401);
  assert.equal((await get('/api/turns')).status, 401);
  await command('Page.navigate', { url: `${base}/?section=tasks&workspace=pi` });
  await until(() => run(`location.pathname === '/login' && Boolean(document.querySelector('#login-form'))`), 'anonymous root did not go to sign-in');

  const gate = await intercept(sessionId, command, { urlPattern: `${base}/api/session`, stage: 'Response' });
  await run(`document.querySelector('#username').value = ${JSON.stringify(owner)};
    document.querySelector('#password').value = ${JSON.stringify(password)};
    document.querySelector('#login-form').requestSubmit()`);
  const session = await gate.next();
  assert.equal(session.responseStatusCode, 200);
  assert.deepEqual(JSON.parse(await gate.body(session)), { user: owner, agent, via: 'cookie', browser: false, workspace: 'infinitary' });
  assert.deepEqual(apiRequests(browser, base), ['GET /api/session'], 'no reads before the authenticated session response');
  assert.equal(await run(ready), false);
  await gate.release(session);
  await gate.stop();
  await until(() => run(`${ready} && ${textVisible(agent)}`), 'the owner did not get their Private chat');
  const { nodes } = await command('Accessibility.getFullAXTree');
  for (const [role, name] of [['heading', 'Private chat'], ['textbox', 'Message'], ['button', 'Send'], ['button', 'Sign out']]) {
    assert.ok(nodes.some(node => !node.ignored && node.role?.value === role && node.name?.value === name), `missing accessible ${role} ${name}`);
  }
  assert.equal(await run(`document.querySelector('[role="tab"], input[type="file"]') === null`), true);

  // Hold a second tab's empty history until the first client has an admitted turn. Its submission must reach the real
  // one-turn home and be refused (not a synthetic 429), even though this client's history is stale.
  const other = await browser.openTab();
  const stale = await intercept(other.sessionId, other.command, { urlPattern: `${base}/api/turns`, method: 'GET', stage: 'Response' });
  await other.command('Page.navigate', { url: `${base}/?section=inbox&workspace=pi` });
  const emptyHistory = await stale.next();
  assert.equal(emptyHistory.responseStatusCode, 200);
  assertBound(emptyHistory);
  const oldSnapshot = await stale.body(emptyHistory);
  assert.deepEqual(JSON.parse(oldSnapshot), { turns: [] });

  await browser.activate();
  const drop = await intercept(sessionId, command, { urlPattern: `${base}/api/turns`, method: 'POST', stage: 'Response' });
  await compose(browser, message);
  const accepted = await drop.next();
  assertBound(accepted);
  assert.equal(accepted.responseStatusCode, 200);
  assert.equal(JSON.parse(await drop.body(accepted)).status, 'pending');
  const sent = JSON.parse(accepted.request.postData);
  assert.match(sent.id, /^[A-Za-z0-9_-]{1,128}$/);
  assert.deepEqual(sent, { id: sent.id, text: message }, 'exact multiline text and bare {id,text} over real relay');
  const detail = `GET /api/turns/${sent.id}`;
  const sends = await until(async () => {
    const rows = await home.sends();
    return rows.length && rows;
  }, 'the real worker never asked fake AXI');
  assert.equal(sends.length, 1);
  const marked = /^(.*)\n\n\[manolo:[0-9a-f-]{36}\]$/s.exec(sends[0]);
  assert.equal(marked?.[1], message.trim(), 'stock receives the trimmed text and a receipt marker');
  await drop.release(accepted, { fail: true });
  await drop.stop();
  await until(() => apiRequests(browser, base).includes(detail), 'losing an accepted POST response did not reconcile by ID');

  await stale.release(emptyHistory);
  await stale.stop();
  const busy = await intercept(other.sessionId, other.command, { urlPattern: `${base}/api/turns`, method: 'POST', stage: 'Response' });
  await compose(other, 'Overlapping synthetic question');
  const refused = await busy.next();
  assert.equal(refused.responseStatusCode, 429);
  const rejectedId = JSON.parse(refused.request.postData).id;
  assert.notEqual(rejectedId, sent.id);
  await busy.release(refused);
  await busy.stop();

  const beforeReload = apiRequests(browser, base).length;
  // Simulate a history snapshot that missed the accepted turn. On reload only the receipt ID survives.
  const behind = await intercept(sessionId, command, { urlPattern: `${base}/api/turns`, method: 'GET' });
  // Deliberately enter a Pi deep link on reload; authentication, not the URL or a route failure, selects the workspace.
  await command('Page.navigate', { url: `${base}/?section=tasks&workspace=pi` });
  const history = await behind.next();
  assertBound(history);
  await command('Fetch.fulfillRequest', { requestId: history.requestId, responseCode: 200,
    responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from(oldSnapshot).toString('base64') });
  behind.paused.splice(0);
  await behind.stop();
  await until(() => apiRequests(browser, base).slice(beforeReload).includes(detail), 'reloading pending chat did not poll by ID');
  const reload = apiRequests(browser, base).slice(beforeReload);
  assert.deepEqual(reload.slice(0, 2), ['GET /api/session', 'GET /api/turns']);
  assert.deepEqual(await home.sends(), sends);
  assert.equal(await run(textVisible(reply)), false, 'AXI acknowledgement did not create an assistant reply');
  await home.finish();
  await until(() => run(textVisible(reply)), 'resolved real worker receipt did not render the exact reply');
  assert.equal(await run(textVisible(`Recovered receipt: ${sent.id}`)), true);
  await run(`${button('Refresh')}.click()`);
  await until(() => run(textVisible(message.trim())), 'fresh history did not recover the question');
  assert.equal(await run(`document.querySelector('img[data-chat-fixture], a[href="/should-not-open"], [role="tab"]') === null`), true);
  assert.equal(await run(`[...document.scripts].some(script => script.src.startsWith(location.origin + '/workspace-next/'))`), true, 'uses the image bundle, not the demo export');

  for (const tab of [sessionId, other.sessionId]) {
    const requests = apiRequests(browser, base, tab);
    checkPrivateRequests(requests);
    assert.equal(requests.filter(row => row === 'POST /api/turns').length, 1, 'never automatically repost on lost ACK, reload, or 429');
    assert.ok(!requests.includes(`GET /api/turns/${rejectedId}`), '429 did not create a pending receipt to poll');
  }
  assert.deepEqual(await home.sends(), sends);

  // A request lost before admission yields no receipt. Recovery must not trap this tab or re-submit the draft.
  const lost = await intercept(sessionId, command, { urlPattern: `${base}/api/turns`, method: 'POST' });
  await compose(browser, 'Synthetic missing receipt');
  const absent = await lost.next();
  await lost.release(absent, { fail: true });
  await lost.stop();
  await until(() => run(`${button('Clear draft')}?.disabled === false`), 'no way to clear a missing receipt');
  assert.ok(apiRequests(browser, base).includes(`GET /api/turns/${JSON.parse(absent.request.postData).id}`));
  await run(`${button('Clear draft')}.click()`);
  await until(() => run(`[...document.querySelectorAll('textarea')].some(row => !row.readOnly && !row.value)`), 'composer stayed locked');
  assert.equal(apiRequests(browser, base).filter(row => row === 'POST /api/turns').length, 2);
  assert.deepEqual(await home.sends(), sends);

  const { cookies } = await command('Network.getCookies', { urls: [base] });
  const priorCookie = cookies.find(cookie => cookie.httpOnly);
  assert.ok(priorCookie, 'browser sign-in established an HttpOnly session');
  const logout = await intercept(sessionId, command, { urlPattern: `${base}/logout` });
  await run(`${button('Sign out')}.click()`);
  const signingOut = await logout.next();
  assertBound(signingOut);
  await logout.release(signingOut);
  await logout.stop();
  await until(() => run(`location.pathname === '/login' && Boolean(document.querySelector('#login-form'))`), 'sign out did not return to login');
  assert.equal(browser.requests.filter(row => row.url === `${base}/logout` && row.method === 'POST').length, 1);
  assert.equal((await get('/api/turns', `${priorCookie.name}=${priorCookie.value}`)).status, 401, 'sign out revokes the existing session');
  assert.equal((await get(`/api/turns/${sent.id}`)).status, 401);
  await other.run(`${button('Refresh')}.click()`);
  await until(() => other.run(`${textVisible('sign-in expired')} && !document.querySelector('textarea')`), 'stale tab did not clear on 401');
  assert.ok(browser.requests.every(row => new URL(row.url).origin === base), 'no browser request left the loopback relay');
});
