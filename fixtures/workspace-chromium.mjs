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
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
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
      const { id, result, error, method, params } = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (method === 'Log.entryAdded' && params?.entry?.source === 'security') security.push(params.entry.text);
      // Every request the page made, as the browser saw it. A test that claims "nothing left this origin" needs the
      // browser's own list, not a promise the page's code keeps.
      if (method === 'Network.requestWillBeSent' && typeof params?.request?.url === 'string') {
        requests.push({ url: params.request.url, type: params.type ?? params.initiator?.type });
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
  return { command, run, security, requests };
}
