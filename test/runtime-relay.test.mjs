import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { RELAY_ENV, workerEnv } from '../fixtures/admission.mjs';

const token = 'a-private-test-worker-token-1234567890';
const other = 'a-different-test-worker-token-1234567890';
const password = 'owner-test-password-over-32-characters';
const testerPassword = 'different-tester-password-over-32-characters';
const basic = name => `Basic ${Buffer.from(`${name}:${name === 'owner' ? password : testerPassword}`).toString('base64')}`;
const tool = (name, args) => `fixture-tool:${JSON.stringify({ name, args })}`;
const randomKey = () => randomBytes(32).toString('base64url');

async function until(check, label) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(35);
  }
  assert.fail(`Timed out: ${label}`);
}

function launch(t, file, env, args = [], input) {
  // Only the relay mints admissions and only a worker verifies them; a runtime companion gets neither.
  const admission = file === 'src/relay.mjs' ? RELAY_ENV : file === 'src/worker.mjs' ? workerEnv() : {};
  const proc = spawn(process.execPath, [file, ...args], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...admission, ...env }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  proc.stdin.end(input);
  let logs = '';
  proc.stdout.on('data', data => { logs += data; });
  proc.stderr.on('data', data => { logs += data; });
  const exited = once(proc, 'close');
  t.after(async () => { proc.kill('SIGKILL'); await exited; });
  return {
    proc, exited, logs: () => logs,
    async port(pattern) {
      return until(() => {
        assert.equal(proc.exitCode, null, logs);
        return pattern.exec(logs)?.[1];
      }, pattern);
    },
    async stop() { proc.kill(); assert.deepEqual(await exited, [0, null], logs); },
  };
}

const post = (url, authorization, body) => fetch(url, {
  method: 'POST', signal: AbortSignal.timeout(12_000),
  headers: { authorization, 'content-type': 'application/json', 'x-manolo-request': '1' }, body: JSON.stringify(body),
});

function relayEnvironment(dir, config) {
  return { MANOLO_RELAY_CONFIG: config, MANOLO_DATA_DIR: join(dir, 'relay'), MANOLO_RUNTIME_AGENT: 'primary',
    PRIMARY: token, CANARY: other, OWNER: password, TESTER: testerPassword, PORT: '0', MANOLO_INTERNAL_PORT: '0', MANOLO_RUNTIME_PORT: '0' };
}

const relayConfig = (url, routes = [], rooms = []) => ({
  agents: { primary: { url, tokenEnv: 'PRIMARY' }, canary: { url, tokenEnv: 'CANARY' } },
  owners: { owner: { agent: 'primary', passwordEnv: 'OWNER' }, tester: { agent: 'canary', passwordEnv: 'TESTER' } },
  routes, rooms, inbox: [],
});

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-runtime-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// A stand-in for the image's RTK, so the shell rewrite can be asserted on a host that has none and cannot drift with the
// version a developer happens to have installed. It answers the probe and rewrites exactly one command.
const RTK_STUB = `#!/bin/sh
[ "$1" = "--version" ] && { echo "rtk 1.2.1"; exit 0; }
[ "$1" = "rewrite" ] || exit 1
shift
case "$*" in
  hostname) printf 'rtk hostname\\n'; exit 3 ;;
esac
exit 1
`;
async function rtkStub(dir) {
  const bin = join(dir, 'bin');
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'rtk'), RTK_STUB, { mode: 0o755 });
  return bin;
}

test('authenticated web turn executes on a paired machine, reconnects and revokes; pod bash remains local', { timeout: 30_000 }, async t => {
  const dir = await tempDir(t);
  // Reserve the relay's internal port while starting the worker. The worker does not contact it before a remote call.
  const { createServer } = await import('node:net');
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const internalPort = reservation.address().port;
  const internal = `http://127.0.0.1:${internalPort}`;
  // The worker hosts the paired machines now, so the runtime agent is its own id: it serves the pairing registry, the
  // companion's long poll and the in-pod `runtime_exec` tool, and the relay only proxies to it.
  const worker = launch(t, 'src/worker.mjs', { MANOLO_MODE: 'fixture', MANOLO_FIXTURE_INSPECT_SETUP: '1', MANOLO_FIXTURE_TOOLS: '1',
    MANOLO_DATA_DIR: join(dir, 'worker'), MANOLO_AGENT_ID: 'primary', MANOLO_AGENT_TOKEN: token, MANOLO_RUNTIME_AGENT: 'primary',
    // The pod's RTK is a stand-in here (see RTK_STUB), so which commands are rewritten is asserted rather than inherited.
    PATH: `${await rtkStub(dir)}:${process.env.PATH}`,
    // This case exercises command execution, which is gated off by default (design §13.16), so it turns the gate on
    // explicitly. `test/worker-device.test.mjs` asserts the default refusal.
    MANOLO_RUNTIME_EXEC: 'on',
    MANOLO_RELAY_URL: internal, PORT: '0' });
  const workerPort = await worker.port(/Manolo worker listening on (\d+)/);
  const config = join(dir, 'config.json');
  await writeFile(config, JSON.stringify(relayConfig(`http://127.0.0.1:${workerPort}`)));
  await new Promise(resolve => reservation.close(resolve));
  const startRelay = async () => {
    const proc = launch(t, 'src/relay.mjs', { ...relayEnvironment(dir, config), MANOLO_INTERNAL_PORT: String(internalPort) });
    const web = `http://127.0.0.1:${await proc.port(/web listening on .*:(\d+)/)}`;
    const device = `http://127.0.0.1:${await proc.port(/device listening on .*:(\d+)/)}`;
    return { proc, web, device };
  };
  let relay = await startRelay();
  const owner = basic('owner');
  const list = async () => (await (await fetch(`${relay.web}/api/runtimes`, { headers: { authorization: owner } })).json()).runtimes;
  const run = async (id, text) => {
    assert.equal((await post(`${relay.web}/api/turns`, owner, { id, text })).status, 200);
    return until(async () => {
      const response = await fetch(`${relay.web}/api/turns/${id}`, { headers: { authorization: owner } });
      const turn = await response.json();
      return turn.status !== 'pending' && turn;
    }, id);
  };
  const runtimeUrl = path => `${relay.device}/v1/runtime/${path}`;
  assert.equal((await post(`${relay.web}/api/runtimes/enroll`, basic('tester'), {})).status, 404);
  const off = await run('off', 'fixture:setup');
  assert.ok(!JSON.parse(off.text).tools.includes('runtime_exec'));
  const pendingPairings = async () => (await fetch(`${relay.web}/api/runtimes/pending`, { headers: { authorization: owner } })).json();
  const { code } = await (await post(`${relay.web}/api/runtimes/enroll`, owner, {})).json();
  const key = randomKey();
  // A code entitles a companion to ask; the owner decides. The companion's request is parked with the device name and a key
  // fingerprint in the workspace, and nothing is paired - or signed - until that owner confirms it (design §14.22).
  const asked = await post(runtimeUrl('enroll'), '', { code, name: 'beast-test', key });
  assert.equal(asked.status, 428);
  assert.deepEqual(await asked.json(), { status: 'approval_required', pairingId: (await pendingPairings())[0].pairingId });
  const shown = await pendingPairings();
  assert.equal(shown.length, 1);
  assert.deepEqual(Object.keys(shown[0]).sort(), ['expiresAt', 'fingerprint', 'name', 'pairingId']);
  assert.equal(shown[0].name, 'beast-test');
  assert.match(shown[0].fingerprint, /^[0-9a-f]{16}$/);
  assert.ok(!JSON.stringify(shown).includes(key), 'the device key never reaches the browser');
  const approvalPath = `${relay.web}/api/runtimes/pending/${shown[0].pairingId}`;
  const { id, name } = await (await post(`${approvalPath}/approve`, owner, {})).json();
  assert.equal(name, 'beast-test');
  assert.match(id, /^[0-9a-f-]{36}$/);
  // Approving twice is the same pairing, and the device is enrolled exactly once.
  assert.deepEqual(await (await post(`${approvalPath}/approve`, owner, {})).json(), { id, name });
  assert.deepEqual(await pendingPairings(), []);
  assert.deepEqual(await list(), [{ id, name: 'beast-test', online: false }]);
  const bearer = `Bearer ${key}`;
  // The code is spent with the claim: a second device cannot present it, whatever it calls itself.
  assert.equal((await post(runtimeUrl('enroll'), '', { code, name: 'second', key: randomKey() })).status, 401);
  assert.equal((await post(runtimeUrl('poll'), owner, {})).status, 401);
  assert.equal((await post(internal + '/v1/runtime/execute', `Bearer ${other}`, {})).status, 403);
  assert.equal((await post(internal + '/v1/runtime/execute', `Bearer ${token}`, {
    turn: '0'.repeat(64), target: 'beast-test', command: 'hostname',
  })).status, 403);

  // Use a protocol client alongside the real worker and relay to control disconnect/revocation timing.
  const poll = (body = {}) => post(runtimeUrl('poll'), bearer, body);
  await relay.proc.stop();
  relay = await startRelay();
  assert.deepEqual(await list(), [{ id, name: 'beast-test', online: false }]);
  let pending = poll();
  await until(async () => (await list())[0].online, 'paired runtime online after relay restart');
  const visible = await run('on', 'fixture:setup');
  assert.ok(JSON.parse(visible.text).tools.includes('runtime_exec'));
  const remote = run('remote', tool('runtime_exec', { target: 'beast-test', command: 'hostname' }));
  const { job } = await (await pending).json();
  assert.equal(job.command, 'hostname');
  assert.equal((await post(runtimeUrl('result'), bearer, { id: job.id, exitCode: 0, output: `${hostname()}\n`, timedOut: false })).status, 200);
  const turn = await remote;
  assert.equal(turn.text, 'Fixture tool succeeded');
  assert.match(turn.tools[0].output, new RegExp(`\\[beast-test\\].*\\n${hostname().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  // The first dispatch went out as written, because nothing had told the pod this machine has RTK. A companion that reports
  // it on its poll changes that for the next command - and the pod computes the rewrite itself, so a rewritten command
  // costs the machine no extra round trip.
  pending = poll({ rtk: '1.2.1' });
  await until(async () => (await list())[0].online, 'online with an RTK report');
  const rewritten = run('rewritten', tool('runtime_exec', { target: 'beast-test', command: 'hostname' }));
  const { job: rewrittenJob } = await (await pending).json();
  assert.equal(rewrittenJob.command, 'rtk hostname');
  assert.equal((await post(runtimeUrl('result'), bearer, { id: rewrittenJob.id, exitCode: 0, output: 'rtk\n', timedOut: false })).status, 200);
  assert.equal((await rewritten).text, 'Fixture tool succeeded');
  const local = await run('local', tool('bash', { command: 'printf local-bash' }));
  assert.match(local.tools[0].output, /local-bash/);
  pending = poll();
  await until(async () => (await list())[0].online, 'second poll');
  const unknown = run('unknown', tool('runtime_exec', { target: 'beast-test', command: 'hostname', timeoutSeconds: 1 }));
  assert.equal((await (await pending).json()).job.command, 'hostname');
  const uncertain = await unknown;
  assert.equal(uncertain.text, 'Fixture tool failed');
  assert.match(JSON.stringify(uncertain.tools), /outcome unknown/i);
  // The command was handed over and never answered, which is exactly the case a retry could run twice on a household
  // machine. The same origin answers a reconnecting companion with nothing: the invocation is not offered again, by the
  // relay or by the worker behind it.
  assert.deepEqual(await (await poll()).json(), { job: null }, 'an interrupted command is never replayed');
  pending = poll();
  await until(async () => (await list())[0].online, 'before revoke');
  assert.equal((await post(`${relay.web}/api/runtimes/${id}/revoke`, owner, {})).status, 200);
  assert.deepEqual(await (await pending).json(), { job: null });
  assert.equal((await poll()).status, 401);
  assert.ok(!JSON.parse((await run('revoked', 'fixture:setup')).text).tools.includes('runtime_exec'));

  // Exercise the shipped client through the same HTTP path. Its display name is intentionally not the OS hostname.
  const companionEnv = { MANOLO_RUNTIME_STATE: join(dir, 'companion'), MANOLO_RUNTIME_ALLOW_LOOPBACK_HTTP: '1' };
  const secondCode = (await (await post(`${relay.web}/api/runtimes/enroll`, owner, {})).json()).code;
  const paired = launch(t, 'src/runtime-companion.mjs', companionEnv, ['pair', relay.device, 'local-companion'], `${secondCode}\n`);
  // The shipped companion waits for the owner rather than failing on a parked enrolment, so the workspace decides while
  // its request is outstanding - and the companion's own wire is unchanged: it posted a code once and receives `{id, name}`.
  const waiting = await until(async () => (await pendingPairings()).find(item => item.name === 'local-companion'), 'the companion\u2019s pairing claim');
  assert.equal((await post(`${relay.web}/api/runtimes/pending/${waiting.pairingId}/approve`, owner, {})).status, 200);
  assert.deepEqual(await paired.exited, [0, null], paired.logs());
  const companion = launch(t, 'src/runtime-companion.mjs', companionEnv, ['run']);
  await until(async () => (await list())[0].online, 'real companion online');
  const real = await run('real', tool('runtime_exec', { target: 'local-companion', command: 'hostname' }));
  assert.equal(real.text, 'Fixture tool succeeded');
  assert.equal(real.tools[0].output.trim(), `[local-companion] exit status 0\n${hostname()}`);
  await companion.stop();
  await until(async () => !(await list())[0].online, 'real companion went offline');
  await worker.stop();
  await relay.proc.stop();
});

test('relay allows a direct-routed runtime agent and still refuses a demo or room-targeted one', async t => {
  const dir = await tempDir(t);
  const config = join(dir, 'unsafe.json');
  await writeFile(config, JSON.stringify(relayConfig('http://127.0.0.1:4321')));
  const env = relayEnvironment(dir, config);
  // Demo credentials cannot hold execution authority: every visitor would know the password.
  const demo = launch(t, 'src/relay.mjs', { ...env, MANOLO_DEMO: '1' });
  assert.deepEqual(await demo.exited, [1, null]);
  assert.match(demo.logs(), /non-demo authentication, a browser owner, and no room routes/);
  // A room still may not: many participants post there and none is accountable for the turn.
  await writeFile(config, JSON.stringify(relayConfig('http://127.0.0.1:4321', [], [
    { transport: 'telegram', chatId: '-1001234567890', agent: 'primary', wake: 'all', members: ['123'] },
  ])));
  const room = launch(t, 'src/relay.mjs', { ...env, MANOLO_TELEGRAM_BOT_USERNAME: 'Room_Bot' });
  assert.deepEqual(await room.exited, [1, null]);
  assert.match(room.logs(), /no room routes/);
  // A direct route is one pinned transport identity, already trusted with the pod's own shell, so the runtime listener
  // starts for it rather than refusing the pairing outright. The XMPP bridge is unreachable here and retries in the
  // background: what is under test is that startup no longer refuses the route, not the bridge.
  await writeFile(config, JSON.stringify(relayConfig('http://127.0.0.1:4321', [
    { transport: 'telegram', userId: '123', chatId: '123', agent: 'primary' },
  ])));
  const direct = launch(t, 'src/relay.mjs', { ...env, MANOLO_TELEGRAM_MODE: 'xmpp', MANOLO_TELEGRAM_BOT_ID: '123456',
    MANOLO_XMPP_JID: 'manolo@localhost/relay', MANOLO_XMPP_PEER: 'telegram@localhost/bridge',
    MANOLO_XMPP_PASSWORD: 'fixture-relay-password', MANOLO_XMPP_SERVICE: 'xmpps://127.0.0.1:1' });
  const device = `http://127.0.0.1:${await direct.port(/device listening on .*:(\d+)/)}`;
  assert.doesNotMatch(direct.logs(), /no room routes/);
  // No worker is listening here, so the listener's own answer is "upstream unavailable" - the point is that it is serving
  // the runtime route at all, instead of having exited over the agent's route.
  assert.equal((await post(`${device}/v1/runtime/poll`, '', {})).status, 503);
});
