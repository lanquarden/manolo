import { fork } from 'node:child_process';
import { mkdirSync, lstatSync, unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createServer, connect } from 'node:net';
import { lock, retained } from './retained.mjs';
import { environment, privatePath, runtime } from './ready.mjs';
import { check } from './protocol.mjs';

// Only under the exclusive runtime lock. Never displace a listening peer,
// even one not using the protocol. A stale inode is not positive evidence.
async function clearStale(path) {
  const prior = lstatSync(path, { throwIfNoEntry: false });
  if (!prior) return;
  check(prior.isSocket() && prior.uid === process.getuid());
  const socket = connect(path);
  const code = await new Promise((resolve) => {
    socket.once('connect', () => resolve('live'));
    socket.once('error', (e) => resolve(e.code));
  });
  socket.destroy();
  const now = lstatSync(path);
  check(code === 'ECONNREFUSED' && prior.dev === now.dev && prior.ino === now.ino);
  unlinkSync(path);
}

// One child, no retries. A fresh IPC round trip (never a cached timestamp)
// gates each probe. The watchdog also operates without an external probe.
export async function supervise(dir, file, run = runtime) {
  process.umask(0o077);
  let child,
    closing = false,
    pending,
    online = false;
  // Linux CLOCK_MONOTONIC is shared by the child in this PID/time namespace.
  const now = () => Number(process.hrtime.bigint() / 1000000n);
  const startBy = now() + 8000;
  const probes = new Set();
  const server = createServer((socket) => {
    if (!online || probes.size >= 4) {
      socket.destroy();
      return;
    }
    probes.add(socket);
    const timeout = setTimeout(() => socket.destroy(), 1600);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      clearTimeout(timeout);
      probes.delete(socket);
    });
    let nonce = Buffer.alloc(0);
    socket.on('data', (data) => {
      if (nonce.length + data.length > 16) return socket.destroy();
      nonce = Buffer.concat([nonce, data]);
      if (nonce.length === 16) ask(socket, nonce);
    });
  });
  function stop(code = 1) {
    if (closing) return;
    online = false;
    closing = true;
    server.close();
    for (const socket of probes) socket.destroy();
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) process.exit(code);
    child.once('exit', () => process.exit(code));
    child.kill('SIGTERM');
    setTimeout(() => child.kill('SIGKILL'), 300);
    setTimeout(() => process.exit(1), 1000);
  }
  const fail = () => stop(1);
  function ask(socket, nonce) {
    if (closing) return;
    // A concurrent heartbeat cannot answer a later probe. Queue one extra
    // round trip per waiting client, bounded by the connection limit.
    if (pending) {
      if (socket) pending.wait.push([socket, nonce]);
      return;
    }
    const id = randomBytes(16).toString('hex');
    pending = {
      id,
      socket,
      nonce,
      wait: [],
      deadline: online ? now() + 1200 : Math.min(startBy, now() + 1200),
      timer: setTimeout(fail, 1200),
    };
    if (!child.connected || !child.send({ id, deadline: pending.deadline })) fail();
  }
  process.on('SIGTERM', () => stop(0)).on('SIGINT', () => stop(0));
  process.on('uncaughtException', fail).on('unhandledRejection', fail);
  server.on('error', fail);
  const startup = setTimeout(fail, 8000);
  try {
    mkdirSync(run, { mode: 0o700, recursive: true });
    const path = privatePath(run);
    const runtimeLock = lock(run, true),
      ledgerLock = lock(file);
    check(retained(file, ledgerLock));
    await clearStale(path);
    server.listen(path, () => {
      const endpoint = lstatSync(path);
      child = fork(new URL('./server.mjs', import.meta.url), [dir, file], {
        execArgv: [],
        env: {},
        stdio: ['ignore', 'ignore', 'ignore', 'ipc', ledgerLock, runtimeLock],
      });
      child.on('error', fail).on('disconnect', fail).on('exit', fail);
      let bound = false;
      child.on('message', (message) => {
        if (closing) return;
        if (!bound) {
          check(message === 'bound');
          bound = true;
          ask();
          return;
        }
        const live = lstatSync(path);
        check(live.dev === endpoint.dev && live.ino === endpoint.ino && server.listening && child.connected);
        check(pending && now() < pending.deadline);
        if (!pending.ack) {
          check(message === pending.id);
          pending.ack = true;
          check(child.send('activate:' + pending.id));
          return;
        }
        check(message === 'active:' + pending.id);
        const { timer, socket, nonce, wait } = pending;
        clearTimeout(timer);
        pending = undefined;
        if (!online) {
          clearTimeout(startup);
          online = true;
          setInterval(() => ask(), 750);
          process.send?.('ready');
        }
        if (socket && !socket.destroyed) socket.end(nonce);
        for (const [client, value] of wait) if (!client.destroyed) ask(client, value);
      });
    });
  } catch {
    fail();
  }
}
if (import.meta.main) {
  try {
    environment();
    const [dir, file] = process.argv.slice(2);
    check(
      process.argv.length === 4 && dir === '/run/manolo-status' && file === '/var/lib/status-v1/ledger.sqlite',
    );
    await supervise(dir, file);
  } catch {
    process.exit(1);
  }
}
