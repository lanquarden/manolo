// The freshness fixture: a real relay, a real worker and, in the browser tests, one headless browser on the same loopback.
//
// Every claim the freshness slice makes about the *browser* is measured against these two real processes, in a temporary
// data directory, with an owner, an agent and a ledger this file's callers seed. Nothing here is a mock of the wire: the
// relay is `src/relay.mjs`, the worker is `src/worker.mjs`, and the only thing a test replaces is state (what is in the
// ledger) and time (the heartbeat and rotation constants), never the transport.
//
// It is shared by `test/workspace-freshness-browser.test.mjs` (the measurements) and
// `test/workspace-freshness-evidence.test.mjs` (the receipts, the races and the preserved state), so both files drive the
// same processes with the same constants and neither restates them.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { RELAY_ENV, workerEnv } from './admission.mjs';
import { fileURLToPath } from 'node:url';

export const app = fileURLToPath(new URL('../', import.meta.url));
export const workerPath = fileURLToPath(new URL('../src/worker.mjs', import.meta.url));
export const relayPath = fileURLToPath(new URL('../src/relay.mjs', import.meta.url));
export const builtDir = process.env.MANOLO_NEXT_WORKSPACE_DIR;

export const AGENT = 'primary';
export const PASSWORD = 'p'.repeat(32);
export const PRIMARY_TOKEN = 't'.repeat(32);
export const basic = { authorization: `Basic ${Buffer.from(`owner:${PASSWORD}`).toString('base64')}` };
export const id = () => randomBytes(16).toString('hex');
// The scope a worker keys its revisions by: the same derivation `src/worker.mjs` uses for a web session's owner.
export const scopeOf = (owner, agent = AGENT) =>
  createHash('sha256').update(JSON.stringify(['web-session', owner, agent])).digest('hex');

// Every route the tests count, as a class. Never a URL with an id in it: the numbers these produce are the whole record.
export const ROUTE_CLASSES = [
  ['taskList', path => path === '/api/tasks' || path === '/api/agent-workspace/v2/tasks'],
  ['taskDetail', path => /^\/api\/tasks\/[0-9a-f]{32}$/.test(path)],
  ['counts', path => path === '/api/workspace/counts' || path === '/api/agent-workspace/v2/counts'],
  ['inbox', path => path === '/api/inbox'],
  ['events', path => path === '/api/workspace/events'],
  // A Task item's ID is 32 hex; a Chat question's is 64 (it is a hash of the agent and the idempotency key).
  ['respond', path => /^\/api\/(tasks\/[0-9a-f]{32}\/inbox\/[0-9a-f]{32}\/respond|inbox\/questions\/[0-9a-f]{64}\/respond)$/.test(path)],
  ['cancel', path => /^\/api\/tasks\/[0-9a-f]{32}\/cancel$/.test(path)],
];
export const classify = url => {
  const path = new URL(url).pathname;
  const found = ROUTE_CLASSES.find(([, match]) => match(path));
  return found ? found[0] : undefined;
};
export const countClasses = urls => {
  const counts = { taskList: 0, taskDetail: 0, counts: 0, inbox: 0, events: 0, respond: 0, cancel: 0, other: 0 };
  for (const url of urls) counts[classify(url) ?? 'other'] += 1;
  return counts;
};
export const percentile = (values, fraction) => {
  const sorted = [...values].sort((a, b) => a - b);
  const at = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[at];
};

export async function until(check, label, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(25);
  }
  assert.fail(`Timed out: ${label}`);
}

/**
 * The page-side stopwatch: one evaluate that polls a rendered condition and answers the instant it held, on the same system
 * clock Node reads. The condition is asserted false before it starts, so a match cannot be a stale truth.
 *
 * `armed` settles once that loop is running in the page, and `matched` answers with the instant it held. A watch can then be
 * started *before* the event whose latency it measures and proven running: a watch started after the event races the render
 * it is meant to catch, and can find the condition already true with nothing measured.
 */
export function renderWatch(run) {
  return async (condition, label, timeoutMs = 8_000) => {
    assert.equal(await run(`Boolean(${condition})`), false, `${label}: the condition must not already hold`);
    const started = Date.now();
    const slot = `__renderWatch:${label}`;
    // Cleared and then set by the loop's first statement, so `armed` cannot pass on an earlier watch's flag.
    await run(`window[${JSON.stringify(slot)}] = 0`);
    const matched = run(`(async () => {
      window[${JSON.stringify(slot)}] = 1;
      const deadline = Date.now() + ${timeoutMs};
      while (Date.now() < deadline) {
        if (${condition}) return Date.now();
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      return 0;
    })()`);
    const armed = until(() => run(`window[${JSON.stringify(slot)}] === 1`), `${label}: the watch is armed`);
    return {
      armed,
      matched: (async () => {
        await armed;
        const matchedAt = await matched;
        assert.ok(matchedAt > 0, `${label}: the condition never held (${timeoutMs} ms)`);
        return { matchedAt, issue: started };
      })(),
    };
  };
}

export function launchWorker(t, dir, options = {}) {
  const agent = options.agent ?? AGENT;
  const owners = options.owners ?? ['owner'];
  const child = spawn(process.execPath, [workerPath], {
    env: {
      MANOLO_DATA_DIR: dir, MANOLO_MODE: 'fixture', MANOLO_AGENT_ID: agent,
      MANOLO_AGENT_TOKEN: options.token ?? PRIMARY_TOKEN,
      MANOLO_CODING_TOOLS: '0', PORT: String(options.port ?? 0),
      // No scheduler tick and no Inbox drain: this fixture's state changes only because the test changes it, so every
      // visible change in a run is one the test made.
      MANOLO_INBOX_DRAIN_MS: '0', MANOLO_TASK_TICK_MS: '0',
      MANOLO_EVENTS_HEARTBEAT_MS: '500',
      // The worker's own rotation is the relay's too: 180 s, far outside a 60 s idle window, so a window measures the
      // steady state and not a planned close. The cost of one rotation is asserted deterministically in the coordinator and
      // relay tests, where a fake clock owns the millisecond.
      MANOLO_EVENTS_ROTATE_MS: '180000',
      ...workerEnv(owners),
      ...options.env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { log += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { log += chunk; });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  return {
    logs: () => log,
    child,
    async url() {
      const port = await until(() => {
        assert.equal(child.exitCode, null, log);
        return /Manolo worker listening on (\d+)/.exec(log)?.[1];
      }, 'worker listener', 40_000);
      return `http://127.0.0.1:${port}`;
    },
  };
}

/**
 * The relay in front of one or more workers. `agents` maps a relay agent name to its worker URL and `owners` maps a browser
 * owner to the agent that holds its work sessions, exactly as a deployment's config file does; the defaults are the single
 * owner+agent every measurement uses.
 */
export async function startRelay(t, options = {}) {
  // `agents` is a map of relay agent name to that worker's origin. The relay's own config wants a credential *env var* per
  // agent (`tokenEnv`), so the env names are derived here and filled below: a caller that adds an agent gets its token env
  // without having to remember the shape. This is what the browser test drove when these numbers were taken; the earlier
  // shape (a bare URL) is not a relay config at all, and the relay refuses it at load.
  const agents = options.agents ?? { primary: options.workerUrl };
  const tokenEnvOf = name => `${name.replace(/[^A-Za-z0-9]/g, '_').toUpperCase()}_TOKEN`;
  const owners = options.owners ?? {
    owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' },
  };
  const workAgents = options.workAgents ?? [...new Set(Object.values(owners).map(entry => entry.agent))];
  const agentEnv = Object.fromEntries(Object.keys(agents).map(name => [tokenEnvOf(name), options.tokens?.[name] ?? PRIMARY_TOKEN]));
  const ownerEnv = Object.fromEntries(Object.values(owners).map(entry =>
    [entry.passwordEnv, options.passwords?.[entry.passwordEnv] ?? PASSWORD]));
  const dataDir = await mkdtemp(join(tmpdir(), 'manolo-freshness-browser-data-'));
  t.after(() => rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const config = join(dataDir, 'relay.json');
  await writeFile(config, JSON.stringify({
    agents: Object.fromEntries(Object.entries(agents).map(([name, url]) => [name, { url, tokenEnv: tokenEnvOf(name) }])),
    owners, routes: [], inbox: options.inbox ?? [], sharedBoards: options.sharedBoards,
  }));
  const child = spawn(process.execPath, [relayPath], {
    cwd: app, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, ...RELAY_ENV, MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: dataDir,
      ...agentEnv, ...ownerEnv,
      MANOLO_DEMO: '1', MANOLO_COOKIE_SECURE: '0', MANOLO_WORK_SESSION_AGENT: workAgents.join(','),
      MANOLO_NEXT_WORKSPACE_DIR: builtDir,
      // A rotation is a baseline read by design, so a measurement window has to stay inside one: 180 s here, far longer than
      // the 60 s idle window. Rotation and reconnect are proven deterministically in the stream and relay tests and in the
      // coordinator's own unit test with an injected clock; this fixture measures the steady state.
      MANOLO_EVENTS_HEARTBEAT_MS: '500', MANOLO_EVENTS_ROTATE_MS: '180000',
      ...options.env,
      PORT: '0', MANOLO_INTERNAL_PORT: '0',
    },
  });
  let logs = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { logs += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { logs += chunk; });
  const base = await until(() => {
    assert.equal(child.exitCode, null, logs);
    const port = /web listening on .*:(\d+)/.exec(logs)?.[1];
    return port && `http://127.0.0.1:${port}`;
  }, "the relay listener", 40_000);
  // The relay own agent-facing listener is a second server on its own port: `/v1/*` (a peer agent note, a notification)
  // is answered there and never on the browser own port. A test that plays a peer agent needs it.
  const internal = await until(() => {
    assert.equal(child.exitCode, null, logs);
    const port = /internal listening on .*:(\d+)/.exec(logs)?.[1];
    return port && `http://127.0.0.1:${port}`;
  }, "the relay internal listener", 40_000);
  // Registered here rather than only at a test's own drain: a run that fails before it reaches the drain must still take this
  // process down, or the pipe it shares with the test holds the test file open and a failure looks like a hang.
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  return { base, internal, logs: () => logs, child };
}
