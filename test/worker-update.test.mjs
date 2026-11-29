import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { ownerHeaders, turnHeaders, workerEnv } from '../fixtures/admission.mjs';
import { request } from '../tools/manolo-update.mjs';
import { openReleases, stageRelease } from '../tools/worker-releases.mjs';

const app = resolve(import.meta.dirname, '..');
const agent = 'dev';
const token = 'development-worker-fixture-token';
const owner = 'owner';

function temp(t) {
  const path = mkdtempSync(join(tmpdir(), 'manolo-up-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function upstream(t) {
  const repo = temp(t);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8', env: { PATH: process.env.PATH, HOME: repo, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  cpSync(join(app, 'src'), join(repo, 'src'), { recursive: true });
  cpSync(join(app, 'package-lock.json'), join(repo, 'package-lock.json'));
  const commit = message => { git('add', '.'); git('commit', '-m', message); return git('rev-parse', 'HEAD'); };
  const base = commit('Image baseline');
  const workerRuntime = join(repo, 'src/worker-runtime.mjs');
  const before = readFileSync(workerRuntime, 'utf8');
  assert.match(before, /Fixture: /);
  writeFileSync(workerRuntime, before.replace('Fixture: ', 'Updated fixture: '));
  const candidate = commit('Worker-only change');
  const worker = join(repo, 'src/worker.mjs');
  writeFileSync(worker, `${readFileSync(worker, 'utf8')}\nprocess.exit(42);\n`);
  const broken = commit('Syntax okay but does not start');
  writeFileSync(join(repo, 'package-lock.json'), '{}\n');
  const dependencies = commit('Needs a new image');
  git('checkout', '-b', 'review', candidate);
  writeFileSync(join(repo, 'src/feature.mjs'), 'export const unreviewed = true;\n');
  const unreviewed = commit('Not merged');
  // Even after a normal merge, a branch commit is not a first-parent release of main.
  git('checkout', 'main');
  git('merge', '--no-ff', 'review');
  return { repo, base, candidate, broken, dependencies, unreviewed };
}

async function until(check, label, timeout = 7_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await check();
    if (result) return result;
    await sleep(20);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

async function launch(t, data, base, { drainMs, fixtureDelay }) {
  const store = openReleases(app, data, base);
  const source = `import { supervise } from ${JSON.stringify(new URL('../tools/manolo-update.mjs', import.meta.url).href)};
    import { openReleases } from ${JSON.stringify(new URL('../tools/worker-releases.mjs', import.meta.url).href)};
    await supervise(openReleases(${JSON.stringify(app)}, process.env.MANOLO_DATA_DIR, ${JSON.stringify(base)}), { drainMs: ${drainMs} });`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', source], {
    stdio: ['ignore', 'pipe', 'pipe'], env: {
      PATH: process.env.PATH, MANOLO_MODE: 'fixture', HOST: '127.0.0.1', PORT: '0', MANOLO_DATA_DIR: data,
      MANOLO_AGENT_ID: agent, MANOLO_AGENT_TOKEN: token, MANOLO_FIXTURE_DELAY_MS: String(fixtureDelay), ...workerEnv(),
    },
  });
  let logs = '';
  child.stdout.on('data', b => { logs += b; });
  child.stderr.on('data', b => { logs += b; });
  const exit = once(child, 'close');
  const control = (action, revision) => request(store.socket, { action, revision });
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 8_000);
    try { return await exit; } finally { clearTimeout(timer); }
  };
  t.after(stop);
  const initial = await until(async () => {
    assert.equal(child.exitCode, null, logs);
    const s = await control('status').catch(() => undefined);
    return s && !s.busy && s.port ? s : undefined;
  }, 'launcher readiness');
  return { store, control, stop, initial, logs: () => logs };
}

async function turn(port, id, text) {
  const response = await fetch(`http://127.0.0.1:${port}/v1/turns/${id}`, {
    method: text ? 'PUT' : 'GET', signal: AbortSignal.timeout(2_000), headers: {
      authorization: `Bearer ${token}`, 'content-type': 'application/json', ...ownerHeaders(owner),
      ...(text && turnHeaders({ turn: id, owner, agent, input: text })),
    }, ...(text && { body: JSON.stringify({ sessionId: 'same-session', text }) }),
  });
  return { code: response.status, body: await response.json() };
}

const answer = (port, id) => until(async () => {
  const result = await turn(port, id);
  return result.body.status === 'done' && result.body.text;
}, `completed turn ${id}`);

test('stage accepts only reviewed compatible main snapshots; does not execute candidate code', t => {
  const fixture = upstream(t);
  const { base, repo, candidate, broken, dependencies, unreviewed } = fixture;
  const store = openReleases(app, temp(t), base);
  assert.throws(() => stageRelease(store, 'main', repo), /full reviewed/);
  assert.throws(() => stageRelease(store, unreviewed, repo), /first-parent history/);
  assert.throws(() => stageRelease(store, dependencies, repo), /normal deployment.*package-lock.json/);
  assert.equal(store.available(dependencies), false);
  stageRelease(store, candidate, repo);
  stageRelease(store, broken, repo);
  assert.equal(store.available(broken), true);
  assert.match(readFileSync(join(store.checkout(candidate), 'src/worker-runtime.mjs'), 'utf8'), /Updated fixture:/);
  assert.deepEqual(store.read(), { active: 'image', previous: 'image' });
  assert.equal(openReleases(app, resolve(store.root, '..'), candidate).available(candidate), false);
});

test('in-place activation drains a real worker, preserves the turn, persists the commit, and recovers from a bad start', { timeout: 40_000 }, async t => {
  const { base, repo, candidate, broken } = upstream(t);
  const data = temp(t);
  const options = { drainMs: 5_000, fixtureDelay: 850 };
  const { store, control, stop, initial, logs } = await launch(t, data, base, options);
  stageRelease(store, candidate, repo);
  stageRelease(store, broken, repo);
  assert.equal((await control('status')).pid, initial.pid, 'staging alone did not restart the worker');
  assert.equal((await turn(initial.port, 'before', 'keep this')).code, 202);
  const switching = control('activate', candidate);
  void switching.catch(() => {});
  await until(async () => (await turn(initial.port, 'too-early', 'later')).code === 503, 'admissions to pause');
  await assert.rejects(control('activate', broken), /in progress/);
  const live = await switching.catch(error => { throw new Error(logs(), { cause: error }); });
  assert.equal(live.active, candidate);
  assert.notEqual(live.pid, initial.pid);
  assert.equal(await answer(live.port, 'before'), 'Fixture: keep this');
  assert.equal((await turn(live.port, 'after', 'new code')).code, 202);
  assert.equal(await answer(live.port, 'after'), 'Updated fixture: new code');
  assert.deepEqual(await stop(), [0, null]);

  const restarted = await launch(t, data, base, options);
  assert.equal(restarted.initial.active, candidate);
  await assert.rejects(restarted.control('activate', broken), /Switch failed; running/);
  assert.equal((await restarted.control('status')).active, candidate);
  const rolled = await restarted.control('rollback', 'image');
  assert.equal(rolled.active, 'image');
  assert.equal(rolled.previous, candidate);
  assert.equal(await answer(rolled.port, 'after'), 'Updated fixture: new code');
  assert.equal((await turn(rolled.port, 'rolled', 'image again')).code, 202);
  assert.equal(await answer(rolled.port, 'rolled'), 'Fixture: image again');
});

test('a drain timeout leaves the running worker and its admitted turn alone, then reopens admissions', { timeout: 20_000 }, async t => {
  const { base, repo, candidate } = upstream(t);
  const { store, control, initial } = await launch(t, temp(t), base, { drainMs: 400, fixtureDelay: 1_500 });
  stageRelease(store, candidate, repo);
  assert.equal((await turn(initial.port, 'slow', 'do not interrupt')).code, 202);
  await assert.rejects(control('activate', candidate), /did not drain/);
  const stillRunning = await control('status');
  assert.equal(stillRunning.pid, initial.pid);
  assert.equal(stillRunning.active, 'image');
  assert.equal((await turn(initial.port, 'later', 'admitted again')).code, 202);
  assert.equal(await answer(initial.port, 'slow'), 'Fixture: do not interrupt');
  assert.equal(await answer(initial.port, 'later'), 'Fixture: admitted again');
});
