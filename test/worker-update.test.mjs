import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { ownerHeaders, RELAY_ENV, turnHeaders, workerEnv } from '../fixtures/admission.mjs';
import { workspaceChromium } from '../fixtures/workspace-chromium.mjs';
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

// One scratch upstream at the image's own build commit. Every release below is a commit on `main` of this repository, so
// `stageRelease` reviews the same first-parent history it reviews in production.
function repository(t) {
  const repo = temp(t);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8', env: { PATH: process.env.PATH, HOME: repo, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  cpSync(join(app, 'src'), join(repo, 'src'), { recursive: true });
  cpSync(join(app, 'package-lock.json'), join(repo, 'package-lock.json'));
  cpSync(join(app, 'package.json'), join(repo, 'package.json'));
  const commit = message => { git('add', '.'); git('commit', '-m', message); return git('rev-parse', 'HEAD'); };
  return { repo, git, commit, base: commit('Image baseline') };
}

function upstream(t, workspace = false) {
  const { repo, git, commit, base } = repository(t);
  if (workspace) {
    // A worker-releasable change: nothing the update control owns (the relay, the controls, the release tooling) moved,
    // so this commit can be staged and activated in place. The UI is no longer a file under `src/` at all - it is a signed
    // Next build - so this fixture no longer has to touch one to be releasable.
    const runtime = join(repo, 'src/worker-runtime.mjs');
    writeFileSync(runtime, `${readFileSync(runtime, 'utf8')}\n// release-shaped change\n`);
    const release = commit('Worker-releasable change');
    const login = join(repo, 'src/relay-web/login.html');
    writeFileSync(login, `${readFileSync(login, 'utf8')}\n<!-- needs a relay deployment -->\n`);
    return { repo, base, release, relayChange: commit('Relay-owned login change') };
  }
  const workerRuntime = join(repo, 'src/worker-runtime.mjs');
  const before = readFileSync(workerRuntime, 'utf8');
  assert.match(before, /Fixture: /);
  writeFileSync(workerRuntime, before.replace('Fixture: ', 'Updated fixture: '));
  const candidate = commit('Worker-only change');
  const worker = join(repo, 'src/worker.mjs');
  writeFileSync(worker, `${readFileSync(worker, 'utf8')}\nprocess.exit(42);\n`);
  const broken = commit('Syntax okay but does not start');
  mkdirSync(join(repo, 'archive/pi/helm/manolo'), { recursive: true });
  writeFileSync(join(repo, 'archive/pi/helm/manolo/values.yaml'), 'replicas: 2\n');
  const archivedDeployment = commit('Archived deployment change');
  writeFileSync(join(repo, 'package-lock.json'), '{}\n');
  const dependencies = commit('Needs a new image');
  git('checkout', '-b', 'review', candidate);
  writeFileSync(join(repo, 'src/feature.mjs'), 'export const unreviewed = true;\n');
  const unreviewed = commit('Not merged');
  // Even after a normal merge, a branch commit is not a first-parent release of main.
  git('checkout', 'main');
  git('merge', '--no-ff', 'review');
  return { repo, base, candidate, archivedDeployment, broken, dependencies, unreviewed };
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

async function launch(t, data, base, { drainMs, fixtureDelay, port = 0, uiKey }) {
  const store = openReleases(app, data, base);
  const source = `import { supervise } from ${JSON.stringify(new URL('../tools/manolo-update.mjs', import.meta.url).href)};
    import { openReleases } from ${JSON.stringify(new URL('../tools/worker-releases.mjs', import.meta.url).href)};
    await supervise(openReleases(${JSON.stringify(app)}, process.env.MANOLO_DATA_DIR, ${JSON.stringify(base)}), { drainMs: ${drainMs} });`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', source], {
    stdio: ['ignore', 'pipe', 'pipe'], env: {
      PATH: process.env.PATH, MANOLO_MODE: 'fixture', HOST: '127.0.0.1', PORT: String(port), MANOLO_DATA_DIR: data,
      ...(uiKey && { MANOLO_WORKSPACE_PUBLIC_KEY: uiKey }),
      MANOLO_AGENT_ID: agent, MANOLO_AGENT_TOKEN: token, MANOLO_FIXTURE_DELAY_MS: String(fixtureDelay), ...workerEnv(),
    },
  });
  let logs = '';
  child.stdout.on('data', b => { logs += b; });
  child.stderr.on('data', b => { logs += b; });
  const exit = once(child, 'close');
  const control = (action, revision, uiApproval) => request(store.socket, { action, revision, uiApproval });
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

// A release whose only difference from the image is the delegated owner-workspace implementation. That is the one file
// the workspace compatibility fingerprint leaves out, so this is the exact change an in-place switch is allowed to make
// without a UI release. The control is a valid count, not a new field: `reports` moves by one, so the wire shape and the
// relay's own projection are untouched and the number the browser reads is the only thing that changes.
function delegatedUpstream(t) {
  const { repo, git, commit, base } = repository(t);
  const implementation = join(repo, 'src/owner-workspace.mjs');
  const before = readFileSync(implementation, 'utf8');
  const anchor = /reports: items\.reports,(?! \+)/;
  assert.match(before, anchor, `the delegated reports aggregate moved; update this fixture anchor: ${anchor}`);
  writeFileSync(implementation, before.replace(anchor, 'reports: items.reports + 1,'));
  const candidate = commit('Delegated owner-workspace implementation change');
  assert.equal(git('diff', '--name-only', base, candidate), 'src/owner-workspace.mjs',
    'the candidate snapshot must change only the delegated implementation');
  return { repo, base, candidate };
}

// One real relay pointed at one fixed worker port, so a worker code switch on that port is observed through the browser
// surface that never restarted: the relay process, its agent credential and its owner session all stay put.
async function serve(t, { root, port, uiKey, password, workSessions = false }) {
  const cfg = join(root, 'relay.json');
  writeFileSync(cfg, JSON.stringify({
    agents: { [agent]: { url: `http://127.0.0.1:${port}`, tokenEnv: 'DEV_TOKEN' } },
    owners: { [owner]: { agent, passwordEnv: 'OWNER_PASSWORD' } }, routes: [], inbox: [],
  }));
  const relay = spawn(process.execPath, ['src/relay.mjs'], {
    cwd: app, stdio: ['ignore', 'pipe', 'pipe'], env: {
      PATH: process.env.PATH, ...RELAY_ENV, MANOLO_RELAY_CONFIG: cfg, MANOLO_DATA_DIR: join(root, 'relay'),
      ...(uiKey && { MANOLO_WORKSPACE_PUBLIC_KEY: uiKey }), DEV_TOKEN: token, OWNER_PASSWORD: password,
      ...(workSessions && { MANOLO_WORK_SESSION_AGENT: agent }),
      HOST: '127.0.0.1', PORT: '0', MANOLO_INTERNAL_PORT: '0',
    },
  });
  let logs = '';
  relay.stdout.on('data', b => { logs += b; });
  relay.stderr.on('data', b => { logs += b; });
  const exited = once(relay, 'exit');
  t.after(async () => { relay.kill('SIGKILL'); await exited; });
  const url = await until(() => {
    assert.equal(relay.exitCode, null, logs);
    const webPort = /web listening on 127\.0\.0\.1:(\d+)/.exec(logs)?.[1];
    return webPort && `http://127.0.0.1:${webPort}`;
  }, 'relay readiness');
  const authorization = `Basic ${Buffer.from(`${owner}:${password}`).toString('base64')}`;
  const get = (path, authenticated = true) => fetch(`${url}${path}`, {
    headers: authenticated ? { authorization } : {}, signal: AbortSignal.timeout(4_000),
  });
  return { relay, url, authorization, get, logs: () => logs };
}

test('stage accepts only reviewed compatible main snapshots; does not execute candidate code', t => {
  const fixture = upstream(t);
  const { base, repo, candidate, archivedDeployment, broken, dependencies, unreviewed } = fixture;
  const store = openReleases(app, temp(t), base);
  assert.throws(() => stageRelease(store, 'main', repo), /full reviewed/);
  assert.throws(() => stageRelease(store, unreviewed, repo), /first-parent history/);
  assert.throws(() => stageRelease(store, dependencies, repo), /normal deployment.*package-lock.json/);
  assert.throws(() => stageRelease(store, archivedDeployment, repo), /normal deployment.*archive\/pi\/helm\/manolo\/values.yaml/);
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

test('a signed Next release switches and rolls back at / on the same relay and worker listener', { timeout: 35_000 }, async t => {
  const { repo, base, release, relayChange } = upstream(t, true);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const uiKey = publicKey.export({ format: 'jwk' }).x;
  const root = temp(t);
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const { port } = reservation.address();
  await new Promise(resolve => reservation.close(resolve));
  const { store, initial, control } = await launch(t, root, base, { drainMs: 5_000, fixtureDelay: 1_500, port, uiKey });
  assert.equal(initial.port, port);
  const workerUrl = `http://127.0.0.1:${port}`;
  const password = 'test-workspace-password-is-long-enough';
  const { relay, url, authorization, get, logs } = await serve(t, { root, port, uiKey, password });

  // A source checkout with no image bundle and no selection has no page: `/` says so, on every read, and never falls back
  // to a renderer that no longer exists.
  const closedRoot = () => {
    const page = get('/');
    return page;
  };
  assert.equal((await closedRoot()).status, 503);
  assert.equal(await (await closedRoot()).text(), 'Manolo workspace is unavailable. Refresh in a moment.');
  // Sign-in and the API do not depend on there being a page.
  assert.equal((await get('/login', false)).status, 200);
  assert.equal((await get('/style.css', false)).status, 200);
  assert.equal((await get('/api/session')).status, 200);

  // The signed release itself: a next-v2 artifact whose backend is the one this checkout reports, signed by the key the
  // relay and the worker both hold the public half of.
  const { approveNextWorkspace, nextWorkspaceBundle } = await import('../src/workspace-release.mjs');
  const { signWorkspaceManifest, workspaceBackendOnDisk } = await import('../src/workspace-artifact.mjs');
  const revision = 'a'.repeat(40);
  const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Manolo</title></head><body>` +
    '<div id="root"></div><script src="/workspace-next/' + revision + '/_next/static/chunks/app.js"></script></body></html>';
  const { id, ...bundle } = nextWorkspaceBundle(revision, {
    'index.html': Buffer.from(page),
    '_next/static/chunks/app.js': Buffer.from('self.release="approved";'),
  });
  const manifest = { format: bundle.format, revision, backend: workspaceBackendOnDisk(app), bundleId: id };
  const artifact = {
    ...bundle, manifest, approval: approveNextWorkspace(id, privateKey), signature: signWorkspaceManifest(manifest, privateKey),
  };
  const assetPath = `/workspace-next/${revision}/_next/static/chunks/app.js`;

  // A release that changes the relay's own sign-in page is not something this control may stage, and an unsigned or
  // foreign artifact is refused before it can reach an owner.
  assert.throws(() => stageRelease(store, relayChange, repo), /normal deployment.*relay-web\/login.html/);
  await assert.rejects(request(store.socket, { action: 'ui-activate', revision, artifact: { ...artifact, signature: undefined } }),
    /Invalid Next workspace artifact shape/);
  await assert.rejects(request(store.socket, { action: 'ui-activate', revision, artifact: { ...artifact, approval: approveNextWorkspace(id, generateKeyPairSync('ed25519').privateKey) } }),
    /is not approved/);
  assert.equal((await closedRoot()).status, 503, 'a refused activation did not change what `/` serves');
  assert.equal((await control('status')).pid, initial.pid, 'refusals must not interrupt the worker');

  assert.equal((await turn(port, 'before-ui-switch', 'keep working')).code, 202);
  const activated = await request(store.socket, { action: 'ui-activate', revision, artifact });
  assert.equal(activated.active?.revision, revision);
  assert.equal((await control('status')).pid, initial.pid, 'a UI switch must not restart the worker');
  assert.equal((await turn(port, 'before-ui-switch')).body.status, 'pending');

  // The browser's own path now answers the release: the page at `/`, its chunk under the revision namespace, and the
  // chunk still behind owner auth.
  const live = await get('/');
  assert.equal(live.status, 200, logs());
  assert.match(live.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal(await live.text(), page);
  assert.equal((await get(assetPath, false)).status, 401);
  assert.equal(await (await get(assetPath)).text(), 'self.release="approved";');
  // The retired namespace is not revived by a release that used to be published there.
  assert.equal((await get('/workspace/' + 'e'.repeat(64) + '/app.js')).status, 404);
  assert.equal((await get('/app.js', false)).status, 401, 'the shell assets are gone with the shell');

  assert.equal((await control('ui-rollback')).active, 'bundled');
  assert.equal((await closedRoot()).status, 503, 'rollback returns to the image page, which this checkout does not have');
  assert.equal((await get(assetPath)).status, 200, 'an already-open page can finish loading its release');
  assert.equal(relay.exitCode, null, 'the original relay process is still serving requests');
  assert.equal((await control('status')).pid, initial.pid);
  assert.equal(await answer(port, 'before-ui-switch'), 'Fixture: keep working');
  assert.equal(url.startsWith('http://127.0.0.1:'), true);

  const nextDir = process.env.MANOLO_SIGNED_NEXT_WORKSPACE_DIR;
  const nextRevision = process.env.MANOLO_SIGNED_NEXT_WORKSPACE_REVISION;
  await t.test('a signed Next production export activates and rolls back without restarting either process', {
    skip: !nextDir && !nextRevision && 'set MANOLO_SIGNED_NEXT_WORKSPACE_DIR and MANOLO_SIGNED_NEXT_WORKSPACE_REVISION',
  }, async nextTest => {
    assert.ok(nextDir, 'point MANOLO_SIGNED_NEXT_WORKSPACE_DIR at the built export');
    assert.match(nextRevision ?? '', /^[0-9a-f]{40}$/);
    const { approveNextWorkspace, nextWorkspaceBundle } = await import('../src/workspace-release.mjs');
    const { signWorkspaceManifest, workspaceBackendOnDisk } = await import('../src/workspace-artifact.mjs');
    const { readNextExport } = await import('../tools/workspace-artifact.mjs');
    const { id, ...bundle } = nextWorkspaceBundle(nextRevision, Object.fromEntries(readNextExport(nextDir, nextRevision)));
    const manifest = { format: bundle.format, revision: nextRevision, backend: workspaceBackendOnDisk(app), bundleId: id };
    const artifact = { ...bundle, manifest, approval: approveNextWorkspace(id, privateKey),
      signature: signWorkspaceManifest(manifest, privateKey) };
    const cli = (verb, ...args) => JSON.parse(execFileSync(process.execPath,
      [join(app, 'tools/manolo-update.mjs'), 'ui', verb, ...args], {
        env: { ...process.env, MANOLO_DATA_DIR: root }, encoding: 'utf8',
        ...(verb === 'activate' && { input: JSON.stringify(artifact) }),
      }));

    assert.equal((await get('/')).status, 503, 'this checkout has no image bundle, and no release is selected yet');
    const longTurn = 'during-next-hotswitch';
    assert.equal((await turn(port, longTurn, 'keep this turn running')).code, 202);
    assert.equal(cli('activate', nextRevision).active.bundleId, id);
    assert.equal((await control('status')).pid, initial.pid);
    assert.equal((await turn(port, longTurn)).body.status, 'pending');
    const page = await get('/');
    assert.equal(page.status, 200, logs());
    assert.match(page.headers.get('content-security-policy'), /'sha256-/);
    assert.doesNotMatch(page.headers.get('content-security-policy'), /unsafe-inline|unsafe-eval/);
    const body = await page.text();
    const asset = [...body.matchAll(/src="([^"]+\.js)"/g)]
      .map(match => match[1]).find(path => path.startsWith(`/workspace-next/${nextRevision}/_next/static/`));
    assert.ok(asset, 'the built HTML uses this release’s versioned asset path');
    assert.equal((await get(asset)).status, 200);
    assert.equal((await get(asset, false)).status, 401);

    const { command, run, security } = await workspaceChromium(nextTest);
    await command('Network.setExtraHTTPHeaders', { headers: { authorization } });
    await command('Page.navigate', { url: `${url}/` });
    const ready = await until(() => run(`document.querySelector('[data-testid="next-workspace-ready"]')?.innerText`),
      'the signed production export to hydrate and read the authenticated session');
    assert.match(ready, /Signed in as owner.*agent dev/);
    assert.deepEqual(security, [], 'the signed page must hydrate under the relay CSP');

    assert.equal(cli('rollback').active, 'bundled');
    assert.equal((await get('/')).status, 503, 'rolling back to the image leaves a checkout with no page');
    assert.equal((await get(asset)).status, 200, 'an already-open page can finish loading its release');
    assert.equal(relay.exitCode, null, 'the original relay process is still serving requests');
    assert.equal((await control('status')).pid, initial.pid);
    assert.equal(await answer(port, longTurn), 'Fixture: keep this turn running');
  });

  // The worker release half of this control is unchanged: a relay-owned change still needs a deployment, and a
  // release-shaped one still stages, activates in place and rolls back to the image.
  assert.throws(() => stageRelease(store, relayChange, repo), /normal deployment.*relay-web\/login.html/);
  stageRelease(store, release, repo);
  assert.equal((await control('status')).pid, initial.pid, 'staging alone does not restart the worker');
  const active = await control('activate', release);
  assert.equal(active.active, release);
  assert.equal(active.port, port);
  // A worker switch never restarts the relay, and it never changes what `/` is: the page is the UI selection's, not the
  // worker's.
  assert.equal(relay.exitCode, null);
  assert.equal((await control('rollback', 'image')).active, 'image');
});

// The delegated workspace read is what lets the pod change in place: the browser asks this relay, this relay asks the
// worker's `/v2/owner-workspace/counts`, and the answer is the worker's own. So the proof is one relay process, one owner
// session and one worker listener held still while only the worker's code changes - and the same public route reports a
// different count before, during and after the switch.
test('an in-place switch of the delegated workspace implementation keeps one relay answering counts, and rollback restores them', {
  timeout: 60_000,
}, async t => {
  const { base, repo, candidate } = delegatedUpstream(t);
  const root = temp(t);
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const { port } = reservation.address();
  await new Promise(resolve => reservation.close(resolve));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const uiKey = publicKey.export({ format: 'jwk' }).x;
  const password = 'delegated-workspace-password-is-long-enough';
  const { store, control, initial } = await launch(t, root, base, { drainMs: 5_000, fixtureDelay: 1_500, port, uiKey });
  assert.equal(initial.port, port, 'the worker listens where the relay is configured to reach it');
  const { relay, get } = await serve(t, { root, port, uiKey, password, workSessions: true });
  const relayPid = relay.pid;

  // The browser's own read, over the relay, as the owner: the delegated surface is the one the workspace uses, and the
  // relay forwards the worker's own document rather than a projection of its own.
  const counts = async () => {
    const response = await get('/api/agent-workspace/v2/counts');
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const baseline = { tasks: { running: 0, paused: 0 }, inbox: { questions: 0, reports: 0 } };
  const changed = { tasks: { running: 0, paused: 0 }, inbox: { questions: 0, reports: 1 } };
  assert.deepEqual(await counts(), baseline);
  const fingerprint = (await control('ui-status')).backend;
  assert.match(fingerprint, /^[0-9a-f]{64}$/);

  // Staging copies a reviewed first-parent candidate without running it: same worker, same answer.
  stageRelease(store, candidate, repo);
  assert.equal((await control('status')).pid, initial.pid, 'staging alone does not restart the worker');
  assert.deepEqual(await counts(), baseline);

  // The controlled switch. The supervisor drains and restarts the worker on the same port; the relay never notices.
  const switched = await control('activate', candidate);
  assert.equal(switched.active, candidate);
  assert.equal(switched.port, port, 'the relay keeps reaching the same worker listener');
  assert.notEqual(switched.pid, initial.pid, 'the worker is a new process');
  assert.equal(relay.exitCode, null, 'the relay process was never restarted');
  assert.equal(relay.pid, relayPid);
  // The one changed number is the whole point: the same route, owner and relay now answer with the candidate's count.
  assert.deepEqual(await counts(), changed);

  // An implementation-only change is exactly what the compatibility fingerprint leaves out, so a UI signed for the image
  // is still this worker's UI and still activates without a new approval.
  assert.equal((await control('ui-status')).backend, fingerprint);
  // A signed Next release for a revision on this worker: the manifest names this worker's backend, which an
  // implementation-only change leaves alone, so the release activates without a redeploy.
  const { approveNextWorkspace, nextWorkspaceBundle } = await import('../src/workspace-release.mjs');
  const { signWorkspaceManifest } = await import('../src/workspace-artifact.mjs');
  const page = `<!doctype html><html><body><div id="root"></div>` +
    `<script src="/workspace-next/${base}/_next/static/chunks/app.js"></script></body></html>`;
  const { id, ...bundle } = nextWorkspaceBundle(base, {
    'index.html': Buffer.from(page),
    '_next/static/chunks/app.js': Buffer.from('void 0;'),
  });
  const manifest = { format: bundle.format, revision: base, backend: fingerprint, bundleId: id };
  const signed = {
    ...bundle, manifest, approval: approveNextWorkspace(id, privateKey), signature: signWorkspaceManifest(manifest, privateKey),
  };
  const activated = await request(store.socket, { action: 'ui-activate', revision: base, artifact: signed });
  assert.equal(activated.backend, fingerprint);
  assert.equal(activated.active?.revision, base, 'a UI signed for the image is compatible with the switched worker');
  assert.equal((await control('status')).pid, switched.pid, 'a UI activation never restarts the worker');

  // Rollback is the same path in reverse: another worker process, the image's own count again, the same relay.
  const rolled = await control('rollback', 'image');
  assert.equal(rolled.active, 'image');
  assert.equal(rolled.previous, candidate);
  assert.notEqual(rolled.pid, switched.pid, 'rollback is a worker restart, not a selection flip');
  assert.equal(rolled.port, port);
  assert.equal(relay.exitCode, null, 'the relay served every one of these reads from one process');
  assert.equal(relay.pid, relayPid);
  assert.deepEqual(await counts(), baseline);
  assert.equal((await control('ui-status')).backend, fingerprint, 'rollback is a compatible change too');
  // The legacy projections keep their own named routes and their own relay-side shape check.
  const legacy = await get('/api/workspace/counts');
  assert.equal(legacy.status, 200);
  assert.deepEqual(await legacy.json(), baseline);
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
