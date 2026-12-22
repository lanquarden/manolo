import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { nextWorkspaceBundle } from '../src/workspace-release.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const password = 'Synthetic-password.never-log-me-207';
const sentinel = 'synthetic-parent-value-never-in-child';
const revision = 'e'.repeat(40);
const chunk = `/workspace-next/${revision}/_next/static/chunk.js`;
const page = `<title>Home fixture</title><script src="${chunk}" defer></script>`;
const bundle = nextWorkspaceBundle(revision, { 'index.html': Buffer.from(page), '_next/static/chunk.js': Buffer.from('void 0;') });

async function fixture(t) {
  const scratch = await mkdtemp(join(tmpdir(), 'manolo-infinitary-launcher-'));
  const app = join(scratch, 'app');
  const profile = join(scratch, 'profile');
  const root = join(scratch, 'state');
  const passwordFile = join(scratch, 'password');
  const axi = join(scratch, 'axi');
  await mkdir(profile, { mode: 0o700 });
  await mkdir(join(app, 'tools'), { recursive: true });
  await cp(join(repo, 'src'), join(app, 'src'), { recursive: true });
  await cp(join(repo, 'tools/infinitary-home.mjs'), join(app, 'tools/infinitary-home.mjs'));
  await symlink(join(repo, 'node_modules'), join(app, 'node_modules'), 'dir');
  await mkdir(join(app, 'workspace'));
  await writeFile(passwordFile, `${password}\r\n`, { mode: 0o600 });
  await writeFile(axi, `#!${process.execPath}
const fs = require('node:fs');
const [operation, channel] = process.argv.slice(2);
if (operation !== 'api' || channel !== 'inf:app:healthcheck') process.exit(1);
fs.writeFileSync(process.env.INFINITARY_DATA + '/worker-pid', String(process.ppid));
console.log(JSON.stringify({channel, value: {ok: true, platform: 'linux', version: '0.8.21-alpha.244', protocolVersion: '16.0.0'}}));
`, { mode: 0o700 });
  const cleanup = [];
  t.after(async () => {
    await Promise.all(cleanup.map(fn => fn()));
    await rm(scratch, { recursive: true, force: true });
  });
  function start(overrides = {}) {
    const env = {
      TMPDIR: process.env.TMPDIR, NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE,
      PORT: '0', INFINITARY_DATA: profile, INFINITARY_AXI: axi, MANOLO_HOME_ROOT: root,
      MANOLO_INFINITARY_OWNER: 'alice', MANOLO_AGENT_ID: 'private-home', MANOLO_PASSWORD_FILE: passwordFile,
      HOST: '0.0.0.0', MANOLO_INTERNAL_HOST: '0.0.0.0', MANOLO_DEMO: '1', MANOLO_DEMO_ALLOW_NETWORK: '1',
      MANOLO_NEXT_WORKSPACE_DIR: sentinel, INFINITARY_AXI_KEY: sentinel, FM3000_AXI_KEY: sentinel,
      MANOLO_AGENT_TOKEN_FILE: sentinel, MANOLO_ADMISSION_PRIVATE_KEY: sentinel, MANOLO_WORKSPACE_PUBLIC_KEY: sentinel,
      MANOLO_TELEGRAM_TOKEN: sentinel, MANOLO_DISCORD_TOKEN: sentinel, HTTP_PROXY: sentinel, NODE_OPTIONS: '--no-warnings',
      ...overrides,
    };
    const child = spawn(process.execPath, [join(app, 'tools/infinitary-home.mjs')], {
      cwd: scratch, env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    child.stdout.on('data', data => { out += data; });
    child.stderr.on('data', data => { err += data; });
    const closed = once(child, 'close');
    cleanup.push(async () => { child.kill('SIGTERM'); await closed; });
    return { child, closed, log: () => ({ out, err }), ready: async () => {
      const port = await Promise.race([new Promise(resolve => {
        child.stdout.on('data', () => {
          const match = /^web listening on 127\.0\.0\.1:(\d+)\n$/.exec(out);
          if (match) resolve(Number(match[1]));
        });
      }), closed.then(() => assert.fail(`launcher exited before readiness: ${err}`))]);
      return `http://127.0.0.1:${port}`;
    } };
  }
  return { scratch, profile, root, passwordFile, start,
    bundle: () => writeFile(join(app, 'workspace/bundled-next.json'), JSON.stringify(bundle)),
    workerPid: async () => Number(await readFile(join(profile, 'worker-pid'), 'utf8')),
  };
}

const get = (base, path, init) => fetch(base + path, { redirect: 'manual', signal: AbortSignal.timeout(3000), ...init });

async function assertRefused(proc, message) {
  assert.deepEqual(await proc.closed, [1, null]);
  const { out, err } = proc.log();
  assert.equal(out, '');
  assert.match(err, message);
  assert.equal(err.includes(password) || err.includes(sentinel), false);
}

test('home launcher refuses missing image and unsafe operator setup before AXI starts', { timeout: 15_000 }, async t => {
  const fx = await fixture(t);
  await assertRefused(fx.start(), /Missing workspace\/bundled-next\.json/);
  await fx.bundle();
  const alias = join(fx.scratch, 'alias');
  await symlink(fx.profile, alias);
  for (const [env, message] of [
    [{ PORT: '65536' }, /PORT must/],
    [{ MANOLO_INFINITARY_OWNER: 'telegram:42' }, /bare identifiers/],
    [{ INFINITARY_AXI: 'relative' }, /INFINITARY_AXI.*absolute/],
    [{ MANOLO_HOME_ROOT: fx.profile }, /must be separate/],
    [{ MANOLO_HOME_ROOT: fx.scratch }, /must be separate/],
    [{ MANOLO_HOME_ROOT: join(alias, 'nested') }, /must be separate/],
    [{ MANOLO_HOME_ROOT: alias }, /not symlinks/],
  ]) await assertRefused(fx.start(env), message);
  await chmod(fx.passwordFile, 0o644);
  await assertRefused(fx.start(), /private 0600/);
  await chmod(fx.passwordFile, 0o600);
  await writeFile(fx.passwordFile, `${password}\nextra`);
  await assertRefused(fx.start(), /one 32–256 character/);
  await assert.rejects(fx.workerPid(), { code: 'ENOENT' });
  await assert.rejects(stat(join(fx.profile, 'nested')), { code: 'ENOENT' });
});

test('home launcher refuses an accessible stock profile without creating or changing it', { timeout: 15_000 }, async t => {
  const fx = await fixture(t);
  await fx.bundle();
  for (const mode of [0o755, 0o750, 0o770, 0o1700]) {
    await chmod(fx.profile, mode);
    await assertRefused(fx.start(), /INFINITARY_DATA must be an existing private 0700 directory owned by the current user/);
    const info = await stat(fx.profile);
    assert.equal(info.mode & 0o7777, mode);
    assert.equal(info.uid, process.getuid());
    await assert.rejects(fx.workerPid(), { code: 'ENOENT' });
    await assert.rejects(stat(fx.root), { code: 'ENOENT' });
  }
  await chmod(fx.profile, 0o700);
  const missing = join(fx.scratch, 'missing-profile');
  await assertRefused(fx.start({ INFINITARY_DATA: missing }), /cannot access launcher files or state/);
  await assert.rejects(stat(missing), { code: 'ENOENT' });
});

test('home launcher connects real worker and relay to the bundled page and cleans up on signal', { timeout: 15_000 }, async t => {
  const fx = await fixture(t);
  await fx.bundle();
  const proc = fx.start();
  const base = await proc.ready();
  const workerPid = await fx.workerPid();
  const children = (await readFile(`/proc/${proc.child.pid}/task/${proc.child.pid}/children`, 'utf8')).trim().split(/\s+/).map(Number);
  const relayPid = children.find(pid => pid !== workerPid);
  assert.equal(children.length, 2);
  assert.ok(children.includes(workerPid) && relayPid);
  const readProc = async (pid, file) => (await readFile(`/proc/${pid}/${file}`, 'utf8')).split('\0').filter(Boolean);
  const [workerArgs, relayArgs, workerEnv, relayEnv] = await Promise.all([
    readProc(workerPid, 'cmdline'), readProc(relayPid, 'cmdline'), readProc(workerPid, 'environ'), readProc(relayPid, 'environ'),
  ]);
  for (const args of [workerArgs, relayArgs]) assert.equal(args.length === 2 && !args.join().includes(password), true);
  const env = entries => Object.fromEntries(entries.map(entry => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)]));
  const worker = env(workerEnv), relay = env(relayEnv);
  assert.equal(workerEnv.join().includes(sentinel) || relayEnv.join().includes(sentinel) || workerEnv.join().includes(password), false);
  for (const vars of [worker, relay]) {
    for (const name of ['HTTP_PROXY', 'NODE_OPTIONS', 'MANOLO_DEMO', 'MANOLO_DEMO_ALLOW_NETWORK', 'MANOLO_NEXT_WORKSPACE_DIR', 'MANOLO_PASSWORD_FILE', 'MANOLO_AGENT_TOKEN_FILE'])
      assert.equal(Object.hasOwn(vars, name), false, name);
    assert.equal(vars.HOST, '127.0.0.1');
  }
  assert.equal(relay.MANOLO_INTERNAL_HOST, '127.0.0.1');
  assert.equal(relay.MANOLO_INTERNAL_PORT, '0');
  assert.equal(worker.PORT, '0');
  assert.equal(worker.MANOLO_AGENT_TOKEN === relay.HOME_AGENT_TOKEN && worker.MANOLO_AGENT_TOKEN?.length >= 32, true);
  assert.equal(Object.hasOwn(worker, 'MANOLO_ADMISSION_PRIVATE_KEY'), false);
  assert.equal(relay.HOME_OWNER_PASSWORD === password, true);
  const publicJwk = JSON.parse(worker.MANOLO_ADMISSION_PUBLIC_KEYS).home;
  assert.equal(publicJwk.crv, 'Ed25519');
  assert.equal(Object.hasOwn(publicJwk, 'd'), false);
  assert.equal(publicJwk.x === JSON.parse(relay.MANOLO_ADMISSION_PRIVATE_KEY).x, true);
  for (const dir of [fx.root, join(fx.root, 'worker'), join(fx.root, 'relay')]) assert.equal((await stat(dir)).mode & 0o777, 0o700);
  assert.equal((await stat(relay.MANOLO_RELAY_CONFIG)).mode & 0o777, 0o600);
  const config = await readFile(relay.MANOLO_RELAY_CONFIG, 'utf8');
  assert.equal([password, worker.MANOLO_AGENT_TOKEN, relay.MANOLO_ADMISSION_PRIVATE_KEY].some(secret => config.includes(secret)), false);
  const routes = JSON.parse(config);
  assert.deepEqual(Object.keys(routes.owners), ['alice']);
  assert.deepEqual(Object.keys(routes.agents), ['private-home']);
  assert.deepEqual(routes.routes, []);
  assert.deepEqual(routes.inbox, []);
  assert.equal((await get(base, '/api/session')).status, 401);
  const login = await get(base, '/login', { method: 'POST', body: new URLSearchParams({ username: 'alice', password }) });
  assert.equal(login.status, 303);
  const headers = { cookie: login.headers.get('set-cookie').split(';', 1)[0] };
  const session = await get(base, '/api/session', { headers });
  assert.deepEqual(await session.json(), { agent: 'private-home', user: 'alice', via: 'cookie', browser: false, workspace: 'infinitary' });
  assert.equal(await (await get(base, '/', { headers })).text(), page);
  assert.equal(await (await get(base, chunk, { headers })).text(), 'void 0;');
  assert.equal((await get(base, '/api/turns', { headers })).status, 200);
  proc.child.kill('SIGTERM');
  assert.deepEqual(await proc.closed, [0, null]);
  const { out, err } = proc.log();
  assert.match(out, /^web listening on 127\.0\.0\.1:\d+\n$/);
  assert.equal(err, '');
  assert.equal(out.includes(password) || out.includes(worker.MANOLO_AGENT_TOKEN), false);
  for (const pid of [workerPid, relayPid]) await assert.rejects(stat(`/proc/${pid}`), { code: 'ENOENT' });
  await assert.rejects(get(base, '/healthz'));
  assert.ok((await readdir(join(fx.root, 'relay'))).some(name => name.endsWith('.sqlite')));
  await assert.rejects(stat(relay.MANOLO_RELAY_CONFIG), { code: 'ENOENT' });

  const restarted = fx.start();
  const restartedBase = await restarted.ready();
  const restartedWorker = await fx.workerPid();
  const newEnv = env(await readProc(restartedWorker, 'environ'));
  assert.equal(newEnv.MANOLO_AGENT_TOKEN !== worker.MANOLO_AGENT_TOKEN, true);
  assert.notEqual(JSON.parse(newEnv.MANOLO_ADMISSION_PUBLIC_KEYS).home.x, publicJwk.x);
  // The launcher must also take down the relay if its worker exits unexpectedly.
  process.kill(restartedWorker, 'SIGTERM');
  assert.deepEqual(await restarted.closed, [1, null]);
  assert.match(restarted.log().err, /infinitary-worker stopped/);
  await assert.rejects(get(restartedBase, '/healthz'));
});

test('home launcher tears down an already-started worker when the requested web port is busy', { timeout: 15_000 }, async t => {
  const fx = await fixture(t);
  await fx.bundle();
  const blocker = createServer().listen(0, '127.0.0.1');
  t.after(() => blocker.close());
  await once(blocker, 'listening');
  await assertRefused(fx.start({ PORT: String(blocker.address().port) }), /relay stopped/);
  await assert.rejects(stat(`/proc/${await fx.workerPid()}`), { code: 'ENOENT' });
  assert.equal((await readdir(join(fx.root, 'relay'))).some(name => name.startsWith('.home-')), false);
});
