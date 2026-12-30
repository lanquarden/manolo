import { connect } from 'node:net';
import { lstatSync, realpathSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { check } from './protocol.mjs';

export const runtime = '/run/status-probe/owner';
export function privatePath(dir) {
  const info = lstatSync(dir);
  check(
    info.isDirectory() &&
      info.uid === process.getuid() &&
      (info.mode & 0o777) === 0o700 &&
      realpathSync(dir) === dir,
  );
  return dir + '/ready.sock';
}
export function environment() {
  check(
    !process.execArgv.length &&
      !Object.keys(process.env).some(
        (k) =>
          /^(NODE_OPTIONS|NODE_DEBUG.*|NODE_V8_COVERAGE|NODE_COMPILE_CACHE|NODE_EXTRA_CA_CERTS|NODE_TLS_REJECT_UNAUTHORIZED|OPENSSL_CONF|SSLKEYLOGFILE|LD_.*|.*_PROXY)$/i.test(
            k,
          ) && process.env[k],
      ),
  );
}
// Mode 0700 on the private directory is the boundary, not the nonce. Never
// expose this volume, exec or shared UID to sibling workloads or agents.
export async function probe(dir = runtime) {
  const deadline = performance.now() + 1800;
  const path = privatePath(dir);
  const st = lstatSync(path);
  check(st.isSocket() && st.uid === process.getuid() && (st.mode & 0o077) === 0);
  const nonce = randomBytes(16);
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    const timer = setTimeout(() => socket.destroy(Error()), 1800);
    let reply = Buffer.alloc(0);
    socket.on('connect', () => socket.write(nonce));
    socket.on('data', (data) => {
      if (reply.length + data.length > nonce.length) socket.destroy(Error());
      else reply = Buffer.concat([reply, data]);
    });
    socket.on('error', () => reject(Error()));
    socket.on('end', () => (performance.now() < deadline && reply.equals(nonce) ? resolve() : reject(Error())));
    socket.on('close', () => {
      clearTimeout(timer);
      reject(Error());
    });
  });
}
if (import.meta.main) {
  try {
    environment();
    check(process.argv.length === 2);
    await probe();
    process.exit(0);
  } catch {
    process.exit(1);
  }
}
