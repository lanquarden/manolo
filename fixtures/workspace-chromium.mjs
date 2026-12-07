import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A production-export test must run a browser when explicitly requested, not skip if Chromium is missing.
export async function workspaceChromium(t) {
  const profile = await mkdtemp(join(tmpdir(), 'manolo-next-profile-'));
  const browser = spawn(process.env.CHROMIUM_BIN ?? 'chromium', [
    '--headless', '--no-sandbox', '--disable-dev-shm-usage', '--no-first-run',
    '--disable-background-networking', '--disable-component-update', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    `--user-data-dir=${profile}`, '--remote-debugging-pipe',
  // MANOLO_CHROMIUM_DEBUG forwards the browser's own diagnostics: a run that dies mid-command has to say why.
  ], { stdio: ['ignore', 'ignore', process.env.MANOLO_CHROMIUM_DEBUG ? 'inherit' : 'ignore', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => browser.once('close', resolve));
  t.after(async () => {
    browser.kill();
    await closed;
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const waiting = new Map();
  const security = [];
  const requests = [];
  // One Fetch-domain handler per attached session, for the tests that need to hold a request open (a read that was stale
  // before a receipt landed) or to fail one *after* the server applied it (a lost receipt). Everything else about the
  // fixture is unchanged: interception exists only where a test asks for it.
  const taps = new Map();
  let nextId = 0;
  let buffer = '';
  let stopped;
  const stop = error => {
    stopped ??= error;
    for (const reply of waiting.values()) reply(stopped);
    waiting.clear();
  };
  browser.on('error', stop);
  browser.on('close', () => stop(new Error('Chromium closed during a CDP command.')));
  browser.stdio[3].on('error', stop);
  browser.stdio[4].setEncoding('utf8').on('data', chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\0')) !== -1) {
      const { id, result, error, method, params, sessionId: eventSession } = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (method === 'Log.entryAdded' && params?.entry?.source === 'security') security.push(params.entry.text);
      if (method === 'Fetch.requestPaused') taps.get(eventSession)?.(params);
      // Every request the page made, as the browser saw it. A test that claims "nothing left this origin" needs the
      // browser's own list, not a promise the page's code keeps.
      if (method === 'Network.requestWillBeSent' && typeof params?.request?.url === 'string') {
        // The session id is kept: two tabs are two sessions, and "this tab opened a stream" is a question about one of them.
        // The method is kept because "exactly one POST" is an assertion about how many writes the page made, not how many
        // URLs match a pattern.
        requests.push({
          url: params.request.url, type: params.type ?? params.initiator?.type, method: params.request.method,
          sessionId: eventSession, at: Date.now(),
        });
      }
      waiting.get(id)?.(error ? new Error(error.message) : null, result);
      waiting.delete(id);
    }
  });
  const send = (method, params, sessionId) => new Promise((resolve, reject) => {
    if (stopped) return reject(stopped);
    const id = ++nextId;
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error(`Chromium did not answer ${method}.`));
    }, 7_000);
    waiting.set(id, (error, result) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result);
    });
    browser.stdio[3].write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
  });
  await once(browser, 'spawn');
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const command = (method, params = {}) => send(method, params, sessionId);
  await command('Log.enable');
  await command('Network.enable');
  const run = async expression => {
    const { result, exceptionDetails } = await command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    assert.ok(!exceptionDetails, result?.description ?? 'page exception');
    return result.value;
  };
  // A second tab in the same browser: the same profile, the same cookies, its own page and its own stream. `activate`
  // makes one of them the foreground tab, which is what decides `document.visibilityState` for the other.
  const openTab = async () => {
    const created = await send('Target.createTarget', { url: 'about:blank' });
    const attached = await send('Target.attachToTarget', { targetId: created.targetId, flatten: true });
    const tabCommand = (method, params = {}) => send(method, params, attached.sessionId);
    await tabCommand('Log.enable');
    await tabCommand('Network.enable');
    return {
      targetId: created.targetId,
      sessionId: attached.sessionId,
      command: tabCommand,
      activate: () => send('Target.activateTarget', { targetId: created.targetId }),
      run: async expression => {
        const { result, exceptionDetails } = await tabCommand('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        assert.ok(!exceptionDetails, result?.description ?? 'page exception');
        return result.value;
      },
    };
  };
  const activate = () => send('Target.activateTarget', { targetId });
  // Pause the requests one tab makes on one route, and answer each one by hand. `requestStage: 'Response'` is what makes a
  // snapshot *stale*: the server has already answered, so the body is the one from before whatever the test commits next.
  const intercept = async (session, sessionCommand, { urlPattern = '*', method: only, stage = 'Request', hold = 1 } = {}) => {
    const paused = [];
    const waiters = [];
    const continueOne = params => sessionCommand(stage === 'Response' ? 'Fetch.continueResponse' : 'Fetch.continueRequest',
      { requestId: params.requestId });
    const tap = params => {
      if (only && params.request.method !== only) { void continueOne(params).catch(() => {}); return; }
      if (paused.length >= hold) { void continueOne(params).catch(() => {}); return; }
      paused.push(params);
      for (const waiter of waiters.splice(0)) waiter();
    };
    taps.set(session, tap);
    await sessionCommand('Fetch.enable', { patterns: [{ urlPattern, requestStage: stage }] });
    return {
      paused,
      async next(timeoutMs = 8_000) {
        const deadline = Date.now() + timeoutMs;
        while (paused.length === 0) {
          if (Date.now() > deadline) assert.fail(`nothing was paused on ${urlPattern} (${stage})`);
          await new Promise(resolve => {
            waiters.push(resolve);
            setTimeout(resolve, 50);
          });
        }
        return paused.at(-1);
      },
      // The bytes the server actually wrote for a paused response. A test that claims "this answer was stale" can then read
      // the evidence rather than infer it: the body is the snapshot from before the mutation, and the assertion about what
      // the page must not render is an assertion about *this* text.
      async body(params) {
        const { body: text, base64Encoded } = await sessionCommand('Fetch.getResponseBody', { requestId: params.requestId });
        return base64Encoded ? Buffer.from(text, 'base64').toString('utf8') : text;
      },
      async release(params, { fail, errorReason = 'ConnectionReset' } = {}) {
        const at = paused.indexOf(params);
        if (at !== -1) paused.splice(at, 1);
        if (fail) await sessionCommand('Fetch.failRequest', { requestId: params.requestId, errorReason });
        else await continueOne(params);
      },
      async stop() {
        taps.delete(session);
        for (const params of paused.splice(0)) await continueOne(params).catch(() => {});
        await sessionCommand('Fetch.disable').catch(() => {});
      },
    };
  };
  return {
    command, run, security, requests, openTab, activate, sessionId, intercept,
    // This tab's own requests, in order.
    requestsOf: session => requests.filter(entry => entry.sessionId === session),
  };
}
