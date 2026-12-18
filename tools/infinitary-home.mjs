#!/usr/bin/env node
// Start one loopback browser relay and worker beside an already-running stock home.
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, mkdir, open, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { isBrowserOwner } from '../src/principal.mjs';
import { loadBundledNextWorkspace } from '../src/relay-workspace.mjs';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const host = '127.0.0.1';
const env = process.env;
const stop = new AbortController();
const children = [];
let config;

// Only use static diagnostics; never relay child output or raw filesystem errors.
class LauncherError extends Error {}
function requireThat(value, message) {
  if (!value) throw new LauncherError(message);
}
function pathVar(name) {
  const value = env[name];
  requireThat(value && isAbsolute(value) && !value.includes('\0'), `Set ${name} to an absolute path`);
  return resolve(value);
}
function inside(parent, path) {
  const rel = relative(parent, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}
async function privateDir(path) {
  await mkdir(path, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  const info = await lstat(path);
  requireThat(info.isDirectory() && info.uid === process.getuid() && (info.mode & 0o7777) === 0o700,
    'MANOLO_HOME_ROOT and its state directories must be owned private 0700 directories, not symlinks');
  return path;
}
async function readPassword(path) {
  const message = 'MANOLO_PASSWORD_FILE must be an owned private 0600 regular file with one 32–256 character non-space printable ASCII password';
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => { throw new LauncherError(message); });
  try {
    const info = await file.stat();
    requireThat(info.isFile() && info.uid === process.getuid() && (info.mode & 0o7777) === 0o600 && info.size <= 258, message);
    // Match the relay's credential format, and accept a final LF or CRLF from an editor.
    const bytes = Buffer.alloc(259);
    const { bytesRead } = await file.read(bytes);
    const value = bytes.toString('latin1', 0, bytesRead).replace(/\r?\n(?![\s\S])/, '');
    requireThat(/^[!-~]{32,256}(?![\s\S])/.test(value) && bytesRead === info.size, message);
    return value;
  } finally { await file.close(); }
}

function launch(entry, vars, listeners) {
  // AXI gets its own narrower environment from the worker; in particular this
  // launcher never forwards the operator's crew keys, token files or proxy env.
  const childEnv = Object.fromEntries(['TMPDIR', 'NODE_COMPILE_CACHE'].filter(key => env[key] !== undefined)
    .map(key => [key, env[key]]));
  const child = spawn(process.execPath, [`src/${entry}.mjs`], {
    cwd, env: { ...childEnv, HOST: host, ...vars }, stdio: ['ignore', 'pipe', 'ignore'],
  });
  const failed = () => stop.abort(new LauncherError(`${entry} stopped (check the stock home and listener configuration)`));
  child.once('error', failed);
  const closed = new Promise(done => child.once('close', () => { failed(); done(); }));
  children.push({ child, closed });

  const lines = createInterface({ input: child.stdout });
  const bound = new Map();
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(15_000)]);
  let abort;
  return new Promise((ready, fail) => {
    abort = () => fail(stop.signal.aborted ? stop.signal.reason : new LauncherError(`${entry} startup timed out`));
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    lines.on('line', line => {
      const match = /^(.*?) listening on 127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(line);
      if (!match || !listeners.includes(match[1])) return;
      bound.set(match[1], Number(match[2]));
      if (bound.size === listeners.length) ready(bound);
    });
  }).finally(() => {
    signal.removeEventListener('abort', abort);
    lines.close();
    child.stdout.resume();
  });
}

async function run() {
  requireThat(process.platform === 'linux', 'Infinitary home requires Linux');
  const owner = env.MANOLO_INFINITARY_OWNER;
  const agent = env.MANOLO_AGENT_ID;
  requireThat(isBrowserOwner(owner) && isBrowserOwner(agent), 'Set MANOLO_INFINITARY_OWNER and MANOLO_AGENT_ID to bare identifiers');
  const port = env.PORT ?? '8090';
  requireThat(/^(?:0|[1-9][0-9]{0,4})(?![\s\S])/.test(port) && Number(port) <= 65535, 'PORT must be 0–65535');
  const password = await readPassword(pathVar('MANOLO_PASSWORD_FILE'));
  const profile = await realpath(pathVar('INFINITARY_DATA'));
  const binary = await realpath(pathVar('INFINITARY_AXI'));
  const profileInfo = await lstat(profile);
  requireThat(profileInfo.isDirectory() && (await stat(binary)).isFile(), 'INFINITARY_DATA must be a directory and INFINITARY_AXI an executable file');
  requireThat(profileInfo.uid === process.getuid() && (profileInfo.mode & 0o7777) === 0o700,
    'INFINITARY_DATA must be an existing private 0700 directory owned by the current user');
  await access(binary, constants.X_OK).catch(() => { throw new LauncherError('INFINITARY_AXI is not executable'); });
  const requested = pathVar('MANOLO_HOME_ROOT');
  const root = join(await realpath(dirname(requested)), basename(requested));
  requireThat(!inside(profile, root) && !inside(root, profile), 'MANOLO_HOME_ROOT and INFINITARY_DATA must be separate');
  const bundle = (() => {
    try { return loadBundledNextWorkspace(); }
    catch { throw new LauncherError('Invalid bundled Next workspace: use the packaged Manolo build'); }
  })();
  requireThat(bundle, 'Missing workspace/bundled-next.json: use the packaged Manolo build');
  await privateDir(root);
  const workerDir = await privateDir(join(root, 'worker'));
  const relayDir = await privateDir(join(root, 'relay'));
  const token = randomBytes(32).toString('base64url');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  stop.signal.throwIfAborted();
  const worker = await launch('infinitary-worker', {
    PORT: '0', INFINITARY_DATA: profile, INFINITARY_AXI: binary, MANOLO_DATA_DIR: workerDir,
    MANOLO_AGENT_ID: agent, MANOLO_INFINITARY_OWNER: owner, MANOLO_OWNERS: owner,
    MANOLO_AGENT_TOKEN: token, MANOLO_ADMISSION_PUBLIC_KEYS: JSON.stringify({ home: publicKey.export({ format: 'jwk' }) }),
  }, ['infinitary worker']);
  stop.signal.throwIfAborted();
  config = join(relayDir, `.home-${randomUUID()}.json`);
  await writeFile(config, JSON.stringify({
    agents: { [agent]: { url: `http://${host}:${worker.get('infinitary worker')}`, tokenEnv: 'HOME_AGENT_TOKEN' } },
    owners: { [owner]: { agent, passwordEnv: 'HOME_OWNER_PASSWORD' } }, routes: [], inbox: [],
  }), { mode: 0o600, flag: 'wx' });
  stop.signal.throwIfAborted();
  const relay = await launch('relay', {
    PORT: port, MANOLO_INTERNAL_HOST: host, MANOLO_INTERNAL_PORT: '0', MANOLO_DATA_DIR: relayDir,
    MANOLO_RELAY_CONFIG: config, MANOLO_INFINITARY_AGENT: agent, HOME_AGENT_TOKEN: token, HOME_OWNER_PASSWORD: password,
    MANOLO_ADMISSION_KID: 'home', MANOLO_ADMISSION_PRIVATE_KEY: JSON.stringify(privateKey.export({ format: 'jwk' })),
  }, ['web', 'internal']);
  stop.signal.throwIfAborted();
  console.log(`web listening on ${host}:${relay.get('web')}`);
  await new Promise((_, fail) => stop.signal.addEventListener('abort', () => fail(stop.signal.reason), { once: true }));
}

for (const name of ['SIGINT', 'SIGTERM']) process.on(name, () => stop.abort(null));
process.umask(0o077);
try { await run(); }
catch (error) {
  if (error !== null) {
    console.error(`Infinitary home: ${error instanceof LauncherError ? error.message : 'cannot access launcher files or state'}`);
    process.exitCode = 1;
  }
} finally {
  // Let both children close their stores; do not remove durable state on exit.
  for (const { child } of children) child.kill('SIGTERM');
  const deadline = setTimeout(() => { for (const { child } of children) child.kill('SIGKILL'); }, 22_000).unref();
  await Promise.all(children.map(({ closed }) => closed));
  clearTimeout(deadline);
  if (config) await unlink(config).catch(error => {
    if (error.code !== 'ENOENT') { console.error('Infinitary home: could not remove temporary relay config'); process.exitCode = 1; }
  });
}
