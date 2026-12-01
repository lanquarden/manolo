#!/usr/bin/env node
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { PROTOCOL_VERSION } from '../src/protocol.mjs';
import { approvedWorkspace, workspaceBundle, workspacePublicKey } from '../src/workspace-release.mjs';
import { COMMIT, IMAGE, openReleases, stageRelease } from './worker-releases.mjs';
import { WORKSPACE_ARTIFACT_LIMIT, openWorkspaceSelection, workspaceBackendOnDisk } from '../src/workspace-artifact.mjs';

// A single, bounded JSON line on a socket accessible only inside this dev worker's filesystem.
function readLine(socket, max, timeout) {
  return new Promise((resolve, reject) => {
    let line = '';
    const timer = setTimeout(() => done(new Error('Update control timed out.')), timeout);
    const done = (error, value) => {
      clearTimeout(timer);
      socket.off('data', data);
      socket.off('close', closed);
      if (error) reject(error);
      else resolve(value);
    };
    const data = chunk => {
      line += chunk;
      if (line.length > max) return done(new Error('Invalid update control message.'));
      const end = line.indexOf('\n');
      if (end >= 0) done(undefined, line.slice(0, end));
    };
    const closed = () => done(new Error('Update control socket closed.'));
    socket.setEncoding('utf8').on('data', data).once('close', closed);
  });
}

export async function request(socketPath, command) {
  const socket = createConnection(socketPath);
  try {
    const reply = await Promise.race([
      new Promise((_, reject) => socket.once('error', reject)),
      readLine(socket, 8192, 95_000),
      new Promise((_, reject) => socket.once('connect', () => {
        try { socket.write(`${JSON.stringify(command)}\n`); } catch (error) { reject(error); }
      })),
    ]);
    const result = JSON.parse(reply);
    if (result.error) throw new Error(result.error);
    return result;
  } finally { socket.destroy(); }
}

function messageFrom(child, accept, timeout, send) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => done(new Error('Worker did not respond in time.')), timeout);
    const done = (error, value) => {
      clearTimeout(timer);
      child.off('message', message);
      child.off('exit', exited);
      if (error) reject(error);
      else resolve(value);
    };
    const message = value => { if (accept(value)) done(undefined, value); };
    const exited = () => done(new Error('Worker exited before responding.'));
    child.on('message', message).once('exit', exited);
    if (send) child.send(send, error => { if (error) done(error); });
  });
}

export async function supervise(store, { drainMs = 45_000, bootMs = 8_000 } = {}) {
  if (process.env.MANOLO_RUNTIME_AGENT) throw new Error('In-place updates are not supported on the paired runtime worker.');
  const uiKey = workspacePublicKey(process.env.MANOLO_WORKSPACE_PUBLIC_KEY);
  const bundleId = release => workspaceBundle(name => readFileSync(join(store.checkout(release), 'src', 'web', name))).id;
  const bakedWorkspace = uiKey ? bundleId(IMAGE) : undefined;
  function checkWorkspace(release, approval) {
    if (!uiKey) {
      if (approval !== undefined) throw new Error('Workspace signing is not configured for this worker.');
      return;
    }
    const id = bundleId(release);
    const file = join(store.releases, `workspace-${id}.sig`);
    if (approval !== undefined) {
      if (!approvedWorkspace(id, approval, uiKey)) throw new Error('Workspace approval does not match this release.');
      const temp = `${file}-${randomUUID()}`;
      try {
        writeFileSync(temp, approval, { flag: 'wx', mode: 0o600 });
        renameSync(temp, file);
      } finally { rmSync(temp, { force: true }); }
    }
    if (id === bakedWorkspace) return;
    let signature;
    try { signature = readFileSync(file, 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!approvedWorkspace(id, signature, uiKey)) throw new Error('This release needs a workspace approval before activation.');
  }

  let child;
  let backend;
  let port;
  let active = IMAGE;
  let previous = IMAGE;
  let busy = true;
  let stopping = false;

  async function stop() {
    const worker = child;
    if (!worker) return false;
    worker.stopped ??= (async () => {
      if (worker.pid && worker.exitCode === null && worker.signalCode === null) {
        const killed = setTimeout(() => worker.kill('SIGKILL'), 6_000);
        worker.kill('SIGTERM');
        try { await worker.exited; } finally { clearTimeout(killed); }
      }
      if (child === worker) child = undefined;
      return worker.exitCode === 0;
    })();
    return worker.stopped;
  }

  async function launch(revision) {
    if (stopping) throw new Error('Launcher is stopping.');
    if (!store.available(revision)) throw new Error('Staged revision is missing.');
    checkWorkspace(revision);
    const checkout = store.checkout(revision);
    const nextBackend = uiKey ? workspaceBackendOnDisk(checkout, store.app) : '';
    const worker = fork(join(checkout, 'src/worker.mjs'), [], {
      cwd: store.app, execArgv: [], env: {
        ...process.env, MANOLO_WORKER_SUPERVISED: '1', MANOLO_WORKSPACE_APPROVAL_DIR: uiKey ? store.releases : '',
        MANOLO_WORKSPACE_PREVIEW_BACKEND: nextBackend,
      },
    });
    child = worker;
    worker.exited = new Promise(resolve => worker.once('close', resolve));
    worker.on('error', error => console.error(`Manolo worker process error: ${error.code ?? error.message}`));
    worker.once('exit', () => {
      if (child === worker && !busy && !stopping) {
        console.error(`Manolo worker ${active} exited unexpectedly.`);
        process.exit(1);
      }
    });
    try {
      const ready = await messageFrom(worker, value => value?.type === 'ready', bootMs);
      if (!Number.isInteger(ready.port) || ready.port < 1 || ready.port > 65535) throw new Error('Invalid worker port.');
      // Check the listener as well as the child's IPC handshake. No live turns or credentials are used in the probe.
      const response = await fetch(`http://127.0.0.1:${ready.port}/healthz`, { signal: AbortSignal.timeout(1_500) });
      const health = await response.json();
      if (!response.ok || health.status !== 'ok' || health.component !== 'worker' || health.protocol !== PROTOCOL_VERSION ||
          worker.exitCode !== null || worker.signalCode !== null) {
        throw new Error('Worker health check failed.');
      }
      port = ready.port;
      active = revision;
      backend = nextBackend;
    } catch (error) {
      await stop();
      throw error;
    }
  }

  async function enable() {
    if (stopping) throw new Error('Launcher is stopping.');
    await messageFrom(child, value => value?.type === 'enabled', 2_000, { type: 'enable' });
  }

  const status = () => ({ active, previous, imageRevision: store.base, pid: child?.pid, port, busy });
  async function control({ action, revision, uiApproval, artifact }) {
    if (action === 'status') return status();
    if (['ui-status', 'ui-activate', 'ui-rollback'].includes(action)) {
      if (!uiKey) throw new Error('Workspace signing is not configured for this worker.');
      if (busy || stopping) throw new Error('Worker startup or update is in progress.');
      const selection = openWorkspaceSelection(store.releases, backend, uiKey);
      if (action === 'ui-status') return { backend, ...selection.status() };
      if (action === 'ui-rollback') return { backend, ...selection.rollback() };
      if (typeof revision !== 'string' || !COMMIT.test(revision)) throw new Error('UI activation needs a full commit SHA.');
      return { backend, ...selection.activate(artifact, revision) };
    }
    if (!['activate', 'rollback'].includes(action)) throw new Error('Invalid update command.');
    if (busy || stopping) throw new Error('Worker startup or update is in progress.');
    const next = action === 'rollback' ? (revision === IMAGE ? IMAGE : previous) : revision;
    if (action === 'activate' && (typeof next !== 'string' || !COMMIT.test(next))) throw new Error('activate needs a full staged commit SHA.');
    if (!store.available(next)) throw new Error('Revision has not been staged for this image.');
    checkWorkspace(next, uiApproval);
    if (next === active) return status();
    busy = true;
    const old = active;
    const oldPrevious = previous;
    try {
      const id = randomUUID();
      try {
        const answer = await messageFrom(child, value => value?.id === id, drainMs + 1_000, { type: 'drain', id, timeout: drainMs });
        if (answer.type !== 'drained') throw new Error('Drain refused.');
      } catch {
        if (child?.connected) child.send({ type: 'resume' }, () => {});
        if (child?.exitCode !== null || child?.signalCode !== null) await recoverOrExit(old, oldPrevious);
        throw new Error('Worker did not drain; update abandoned. Check active work and try again.');
      }
      try {
        if (!await stop()) throw new Error('Worker shutdown was not clean.');
        await launch(next);
        store.select(next, old);
        await enable();
        previous = old;
      } catch (error) {
        console.error(`Manolo could not switch to worker ${next}: ${error.message}`);
        await stop();
        await recoverOrExit(old, oldPrevious);
        throw new Error(`Switch failed; running ${active} instead.`);
      }
    } finally { busy = false; }
    return status();
  }

  async function recoverOrExit(preferred, fallback) {
    if (stopping) throw new Error('Launcher is stopping.');
    for (const revision of new Set([preferred, fallback, IMAGE])) {
      try {
        await launch(revision);
        previous = revision === preferred ? fallback : IMAGE;
        store.select(revision, previous);
        await enable();
        return;
      } catch (error) {
        await stop();
        console.error(`Manolo could not start worker ${revision}: ${error.message}`);
      }
    }
    console.error('Neither the selected worker nor the image worker could start.');
    process.exit(1);
  }

  const server = createServer(async socket => {
    socket.on('error', () => socket.destroy());
    let answer;
    try { answer = await control(JSON.parse(await readLine(socket, WORKSPACE_ARTIFACT_LIMIT + 256, 2_000))); }
    catch (error) { answer = { error: error.message }; }
    socket.end(`${JSON.stringify(answer)}\n`);
  });
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    server.close();
    await stop();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown).on('SIGINT', shutdown);

  // On an unclean container exit the socket file can outlive the server on the PVC. Never unlink a live supervisor.
  try {
    if (!lstatSync(store.socket).isSocket()) throw new Error('Update control path is not a socket.');
    const live = await new Promise((resolve, reject) => {
      const probe = createConnection(store.socket);
      probe.once('connect', () => { probe.destroy(); resolve(true); });
      probe.once('error', error => { if (error.code === 'ECONNREFUSED') resolve(false); else reject(error); });
    });
    if (live) throw new Error('An update launcher is already running.');
    rmSync(store.socket);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  await new Promise((resolve, reject) => server.once('error', reject).listen(store.socket, resolve));
  chmodSync(store.socket, 0o600);

  let saved = { active: IMAGE, previous: IMAGE };
  try { saved = store.read(); } catch { console.error('Invalid worker selection; starting the image worker.'); }
  await recoverOrExit(saved.active, saved.previous);
  busy = false;
}

async function main([action, revision, ...rest]) {
  const usage = 'Usage: manolo-update status | stage <commit> | activate <commit> [--ui-approval-stdin] | rollback [image]\n' +
    '       manolo-update ui status | ui activate <commit> (artifact on stdin) | ui rollback';
  if (action === '--help' || action === '-h') { console.log(usage); return; }
  if (action === 'ui') {
    const [sha] = rest;
    if (revision === 'activate' ? rest.length !== 1 || !COMMIT.test(sha) : !['status', 'rollback'].includes(revision) || rest.length) {
      throw new Error(usage);
    }
    let artifact;
    if (revision === 'activate') {
      let input = '';
      let size = 0;
      process.stdin.setEncoding('utf8');
      for await (const chunk of process.stdin) {
        size += Buffer.byteLength(chunk);
        // One byte of slack for the trailing newline a generated artifact carries; the artifact itself is bounded here
        // by the larger of the two format limits, and again against its own format's limit by the supervisor.
        if (size > WORKSPACE_ARTIFACT_LIMIT + 1) throw new Error('Workspace artifact is too large.');
        input += chunk;
      }
      artifact = JSON.parse(input);
    }
    const socket = resolve(process.env.MANOLO_DATA_DIR || '/data', '.manolo-update/control.sock');
    console.log(JSON.stringify(await request(socket, { action: `ui-${revision}`, revision: sha, artifact }), null, 2));
    return;
  }
  const readApproval = action === 'activate' && rest.length === 1 && rest[0] === '--ui-approval-stdin';
  if ((rest.length && !readApproval) || !['status', 'stage', 'activate', 'rollback', 'supervise'].includes(action) ||
      (['status', 'supervise'].includes(action) && revision !== undefined) ||
      (action === 'rollback' && revision !== undefined && revision !== IMAGE) ||
      (['stage', 'activate'].includes(action) && !COMMIT.test(revision ?? ''))) throw new Error(usage);
  const app = resolve(import.meta.dirname, '..');
  const base = readFileSync(join(import.meta.dirname, 'build-revision'), 'utf8').trim();
  const store = openReleases(app, process.env.MANOLO_DATA_DIR || '/data', base);
  if (action === 'supervise') return supervise(store);
  if (action === 'stage') {
    await request(store.socket, { action: 'status' });
    try { stageRelease(store, revision); }
    catch (error) {
      // A subprocess error can include unbounded/implementation-specific diagnostics; retain the operation and exit code.
      if (error.cmd || error.stderr) throw new Error(`Could not stage ${revision}; check GitHub connectivity and the worker’s disk space.`, { cause: error });
      throw error;
    }
    console.log(`Staged ${revision}. It is not running yet.`);
    return;
  }
  let uiApproval;
  if (readApproval) {
    let input = '';
    for await (const chunk of process.stdin) {
      input += chunk;
      if (input.length > 128) throw new Error('Invalid workspace approval.');
    }
    uiApproval = input.trim();
    if (!/^[A-Za-z0-9_-]{86}$/.test(uiApproval)) throw new Error('Invalid workspace approval.');
  }
  console.log(JSON.stringify(await request(store.socket, { action, revision, uiApproval }), null, 2));
}

if (import.meta.main) main(process.argv.slice(2)).catch(error => {
  console.error(error.code === 'ENOENT' && error.syscall === 'connect' ? 'No update launcher on this worker.' : error.message);
  process.exit(1);
});
