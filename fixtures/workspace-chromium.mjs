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
  return {
    command, run, security, requests, openTab, activate, sessionId,
    // This tab's own requests, in order.
    requestsOf: session => requests.filter(entry => entry.sessionId === session),
  };
}
