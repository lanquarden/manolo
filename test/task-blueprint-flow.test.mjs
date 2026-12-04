import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { ownerHeaders, RELAY_ENV, workerEnv } from '../fixtures/admission.mjs';
import { OMITTED_PAYLOAD_ARGUMENT } from '../src/tool-transcript.mjs';

// Every string anywhere in a projection that holds a marker, with the path it sits at: a failure names the field.
function markerPaths(value, marker, path = 'response') {
  if (typeof value === 'string') return value.includes(marker) ? [path] : [];
  if (Array.isArray(value)) return value.flatMap((entry, index) => markerPaths(entry, marker, `${path}[${index}]`));
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, entry]) => markerPaths(entry, marker, `${path}.${key}`));
  }
  return [];
}

const cwd = new URL('../', import.meta.url);
const exec = promisify(execFile);
const secret = () => randomBytes(24).toString('hex');
const addr = port => `http://127.0.0.1:${port}`;
const basic = (user, pw) => ({ authorization: `Basic ${Buffer.from(`${user}:${pw}`).toString('base64')}` });
const mutation = { 'x-manolo-request': '1' };
const fixtureTool = (name, args) => `fixture-tool:${JSON.stringify({ name, args })}`;
const request = (url, path, auth, method = 'GET', body, extra = {}) => fetch(`${url}${path}`, {
  method, headers: { ...auth, ...(body && { 'content-type': 'application/json' }), ...extra },
  body: body && JSON.stringify(body), signal: AbortSignal.timeout(5000),
});

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function until(check, label) {
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(50);
  }
  throw new Error(`Timed out: ${label}`);
}

function start(t, filename, env) {
  // A worker verifies admission with the published public keys, a relay mints with the private half.
  const role = filename === 'relay' ? RELAY_ENV : workerEnv();
  const child = spawn(process.execPath, [`src/${filename}.mjs`], {
    cwd, env: { PATH: process.env.PATH, ...role, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', chunk => { log += chunk; });
  child.stderr.on('data', chunk => { log += chunk; });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  const closed = once(child, 'exit');
  return {
    log: () => log,
    async port(re) {
      return until(() => {
        assert.equal(child.exitCode, null, log);
        return Number(re.exec(log)?.[1]) || null;
      }, `listener for ${filename}`);
    },
    async end(signal = 'SIGKILL') {
      child.kill(signal);
      await closed;
    },
  };
}

async function seedRemote(root) {
  const source = join(root, 'source');
  await mkdir(source, { recursive: true });
  await exec('git', ['init', '-b', 'main'], { cwd: source });
  await exec('git', ['config', 'user.email', 'test@example.invalid'], { cwd: source });
  await exec('git', ['config', 'user.name', 'Test'], { cwd: source });
  await writeFile(join(source, 'README.md'), 'base\n');
  await writeFile(join(source, 'pixel.bmp'), Buffer.from('Qk1GAAAAAAAAADYAAAAoAAAAAgAAAAIAAAABABgAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAD/AP8AAAD/AAD///8AAA==', 'base64'));
  await exec('git', ['add', 'README.md', 'pixel.bmp'], { cwd: source });
  await exec('git', ['commit', '-m', 'base'], { cwd: source });
  const remote = join(root, 'remote.git');
  await exec('git', ['clone', '--bare', source, remote]);
  return remote;
}

test('Blueprint snapshots pin profiles and tools; model/reasoning reach the request; bare finals get one corrective turn', { timeout: 120_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'manolo-blueprint-flow-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const remote = await seedRemote(root);
  const bundles = join(root, 'bundles');
  await mkdir(bundles, { recursive: true });
  await writeFile(join(bundles, 'IDENTITY.md'), 'You are a Task agent for this repository.\n');
  await writeFile(join(bundles, 'AGENTS.md'), 'Keep commits small.\n');
  await writeFile(join(bundles, 'manifest.json'), JSON.stringify({
    version: 1,
    profiles: {
      deep: { description: 'Deep reasoning', model: 'fixture-deep', thinkingLevel: 'high' },
      fast: { description: 'Fast reasoning', model: 'fixture-fast', thinkingLevel: 'low' },
    },
    repositories: { sample: { remote, base: 'main', handoff: remote } },
    blueprints: {
      general: { description: 'Generic Task', role: 'task', profile: 'deep', files: ['IDENTITY.md'], tools: ['finish', 'post_inbox', 'report_progress'] },
      repo: { description: 'Repository Task', role: 'task', profile: 'deep', repository: 'sample',
        files: ['IDENTITY.md', 'AGENTS.md'], tools: ['bash', 'read', 'write', 'edit', 'finish', 'post_inbox', 'report_progress'] },
    },
  }));

  const token = secret();
  const password = secret();
  const workerData = join(root, 'worker');
  const relayData = join(root, 'relay');
  const configPath = join(root, 'relay.json');
  // The worker starts before the relay is configured, so it reaches the relay's internal listener through a stable
  // local forwarder whose target is filled in once the relay is up.
  let internal = 'http://127.0.0.1:1';
  const proxy = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    try {
      const response = await fetch(internal + req.url, {
        method: req.method,
        headers: Object.fromEntries(Object.entries(req.headers)
          .filter(([name]) => ['authorization', 'content-type', 'idempotency-key', 'x-manolo-owner', 'x-manolo-admission'].includes(name))),
        body: Buffer.concat(chunks),
      });
      res.writeHead(response.status, { 'content-type': 'application/json' });
      res.end(await response.text());
    } catch {
      res.writeHead(503).end();
    }
  }).listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => proxy.close());
  const worker = start(t, 'worker', {
    MANOLO_AGENT_ID: 'canary', MANOLO_AGENT_TOKEN: token, MANOLO_DATA_DIR: workerData,
    MANOLO_MODE: 'fixture', MANOLO_CODING_TOOLS: '1', MANOLO_FIXTURE_TOOLS: '1', PORT: '0',
    MANOLO_BLUEPRINTS_DIR: bundles, MANOLO_RELAY_URL: addr(proxy.address().port),
  });
  const workerUrl = addr(await worker.port(/worker listening on (\d+)/));
  await writeFile(configPath, JSON.stringify({
    agents: { canary: { url: workerUrl, tokenEnv: 'CANARY_TOKEN' } },
    owners: { owner: { agent: 'canary', passwordEnv: 'OWNER_PASSWORD' } }, routes: [], inbox: [],
  }));
  const relay = start(t, 'relay', {
    CANARY_TOKEN: token, OWNER_PASSWORD: password, MANOLO_RELAY_CONFIG: configPath,
    MANOLO_DATA_DIR: relayData, MANOLO_WORK_SESSION_AGENT: 'canary', PORT: '0', MANOLO_INTERNAL_PORT: '0',
  });
  const web = addr(await relay.port(/web listening on .*:(\d+)/));
  internal = addr(await relay.port(/internal listening on .*:(\d+)/));
  const auth = basic('owner', password);
  const tasksOf = async () => {
    const response = await request(web, '/api/tasks', auth);
    assert.equal(response.status, 200, await response.clone().text());
    const payload = await response.json();
    return [...payload.active, ...payload.history];
  };
  const createTask = async (id, args) => {
    const response = await request(web, '/api/turns', auth, 'POST', { id, text: fixtureTool('create_task', args) }, mutation);
    assert.equal(response.status, 200, await response.clone().text());
  };
  const settled = async (title, status = 'done') => until(async () => {
    const row = (await tasksOf()).find(entry => entry.title === title);
    return row?.status === status && row;
  }, `${title} ${status}`);

  const settings = async () => {
    const r = await request(web, '/api/chat/settings', auth);
    assert.equal(r.status, 200, await r.clone().text());
    return r.json();
  };
  const select = (profile, headers = mutation) => request(web, '/api/chat/settings', auth, 'PUT', { profile }, headers);
  const chat = async (id, text) => {
    const response = await request(web, '/api/turns', auth, 'POST', { id, text }, mutation);
    assert.equal(response.status, 200, await response.clone().text());
    return until(async () => {
      const state = await (await request(web, `/api/turns/${id}`, auth)).json();
      return state.status === 'done' && state;
    }, id);
  };
  const initial = await settings();
  assert.equal(initial.profile, null);
  assert.deepEqual(initial.profiles.map(({ id }) => id).sort(), ['deep', 'fast']);
  assert.equal(initial.context.tokens, 0);
  assert.equal((await select('fast', {})).status, 403);
  assert.equal((await select('not-configured')).status, 409);
  assert.equal((await select('fast')).status, 200);
  assert.equal((await settings()).profile, 'fast');
  assert.deepEqual(JSON.parse((await chat('switch-probe', 'fixture:model')).text), { model: 'fixture-fast', reasoning: 'low' });
  const tester = { authorization: `Bearer ${token}`, ...ownerHeaders('tester') };
  assert.equal((await request(workerUrl, '/v1/turns/switch-probe/usage', tester)).status, 404);
  const otherSettings = await (await request(workerUrl, '/v1/chat/settings', tester)).json();
  assert.equal(otherSettings.profile, null);
  assert.equal(otherSettings.usage, undefined);
  const firstUsage = await (await request(web, '/api/turns/switch-probe/usage', auth)).json();
  assert.equal(firstUsage.steps[0].model, 'manolo-fixture/fixture-fast');
  assert.ok(firstUsage.usage.input > 0 && firstUsage.usage.output > 0);
  assert.deepEqual((await settings()).usage, firstUsage.usage);
  assert.equal((await select(null)).status, 200);
  assert.deepEqual(JSON.parse((await chat('switch-probe', 'fixture:model')).text), { model: 'fixture-fast', reasoning: 'low' }, 'a retry retains its original model');
  assert.deepEqual(JSON.parse((await chat('history-probe', 'fixture:history')).text), ['fixture:model'], 'switching keeps the same model context');
  assert.ok((await settings()).context.tokens > 0);
  // The Task still pins the model from its own Blueprint, not this Chat preference.
  assert.equal((await select('fast')).status, 200);

  // The profile is applied to the actual model request, not just recorded as metadata.
  await createTask('profile-one', { title: 'Profile probe', task: 'fixture:finish', blueprint: 'general' });
  const profiled = await settled('Profile probe');
  assert.equal(profiled.outcome, 'selected:fixture-deep:high');
  assert.equal(profiled.blueprint.id, 'general');

  // A profile can be pinned without a Blueprint.
  await createTask('profile-two', { title: 'Profile only', task: 'fixture:finish', profile: 'fast' });
  const fast = await settled('Profile only');
  assert.equal(fast.outcome, 'selected:fixture-fast:low');
  assert.deepEqual(fast.profile, { id: 'fast', model: 'fixture-fast', thinkingLevel: 'low' });

  // One bare final turn is corrected in the same Task and session.
  await createTask('bare-one', { title: 'Bare then finish', task: 'fixture:bare', blueprint: 'general' });
  const corrected = await settled('Bare then finish');
  assert.equal(corrected.outcome, 'corrective finish');
  const readDetails = async id => {
    const response = await request(web, `/api/tasks/${id}?details=1`, auth);
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const correctedDetails = await readDetails(corrected.id);
  assert.equal(correctedDetails.model, 'manolo-fixture/fixture-deep');
  assert.ok(correctedDetails.context.tokens > 0 && correctedDetails.context.window > 0);
  assert.ok(correctedDetails.usage.output > 0);
  assert.ok(correctedDetails.entries.filter(entry => entry.step?.usage).length >= 2);
  assert.equal(correctedDetails.truncated, false);
  assert.equal(correctedDetails.entries.filter(entry => entry.role === 'user').length, 2,
    'the transcript covers both admitted submissions in the same conversation');
  assert.ok(correctedDetails.entries.some(entry => entry.tools?.some(tool => tool.name === 'finish' && tool.status === 'ok')));
  assert.equal((await request(web, `/api/tasks/${'f'.repeat(32)}?details=1`, auth)).status, 404);

  // A second bare final fails the Task instead of restarting it.
  await createTask('bare-two', { title: 'Bare forever', task: 'fixture:bare-forever', blueprint: 'general' });
  const failed = await settled('Bare forever', 'failed');
  assert.match(failed.failure, /without calling its finish tool after one corrective turn/);

  // A repository Task runs in its own worktree and hands off a verified branch before finish is accepted.
  const command = [
    'git config user.email test@example.invalid',
    'git config user.name Test',
    'echo work > work.txt',
    'printf transcript-marker',
    'sleep 2',
    'git add work.txt',
    'git commit -m task-work',
    `git push ${remote} HEAD:refs/heads/$(git rev-parse --abbrev-ref HEAD)`,
  ].join(' && ');
  await createTask('repo-one', { title: 'Repo task', task: fixtureTool('bash', { command }), blueprint: 'repo' });
  const started = await until(async () => {
    const row = (await tasksOf()).find(entry => entry.title === 'Repo task');
    return row?.status === 'running' && row;
  }, 'repository task starts');
  const liveTool = await until(async () => {
    const response = await request(web, `/api/tasks/${started.id}?live=1`, auth);
    assert.equal(response.status, 200);
    const slot = (await response.json()).live?.tools?.find(tool => tool.name === 'bash');
    return slot?.output?.includes('transcript-marker') && slot;
  }, 'repository task emits live tool output');
  assert.equal(liveTool.status, 'running');
  assert.match(liveTool.args, /printf transcript-marker/);
  assert.ok(liveTool.startedAt > Date.now() - 10_000 && liveTool.startedAt <= Date.now());
  assert.equal((await (await request(web, `/api/tasks/${started.id}`, auth)).json()).live, undefined);
  const repoTask = await settled('Repo task');
  assert.equal((await (await request(web, `/api/tasks/${repoTask.id}?live=1`, auth)).json()).live, undefined);
  assert.equal(repoTask.status, 'done');
  const summary = await (await request(web, `/api/tasks/${repoTask.id}`, auth)).json();
  assert.deepEqual(summary.transcript.map(entry => entry.role), ['user', 'assistant']);
  assert.ok(summary.transcript.every(entry => !entry.tools));
  const repoDetails = await readDetails(repoTask.id);
  const bash = repoDetails.entries.flatMap(entry => entry.tools ?? []).find(tool => tool.name === 'bash');
  assert.equal(bash.status, 'ok');
  assert.match(bash.args, /printf transcript-marker/);
  assert.match(bash.output, /transcript-marker/);
  const other = { authorization: `Bearer ${token}`, 'x-manolo-owner': 'other' };
  assert.equal((await request(workerUrl, `/v1/tasks/${repoTask.id}?details=1`, other)).status, 404);
  assert.equal((await request(workerUrl, `/v1/tasks/${repoTask.id}?live=1`, other)).status, 404);
  const head = (await exec('git', ['--git-dir', remote, 'rev-parse', `refs/heads/task/${repoTask.id}`])).stdout.trim();
  assert.match(head, /^[0-9a-f]{40,64}$/);
  const files = (await exec('git', ['--git-dir', remote, 'ls-tree', '--name-only', `task/${repoTask.id}`])).stdout;
  assert.match(files, /work\.txt/);
  // Terminal cleanup removed the clean worktree but kept the branch and a tombstone.
  const meta = await until(async () => {
    const value = JSON.parse(await readFile(join(workerData, 'task-worktrees', `${repoTask.id}.json`), 'utf8'));
    return value.kind === 'cleaned' && value;
  }, 'repository worktree cleanup');
  assert.equal(repoTask.handoff.commit, head);
  assert.equal(repoTask.handoff.branch, `task/${repoTask.id}`);
  assert.match(repoTask.handoff.handoff, /remote\.git$/);

  await createTask('repo-image', { title: 'Image task', task: fixtureTool('read', { path: 'pixel.bmp' }), blueprint: 'repo' });
  const imageTask = await settled('Image task');
  const imageDetails = await readDetails(imageTask.id);
  const images = imageDetails.entries.flatMap(entry => entry.tools ?? []).find(tool => tool.name === 'read')?.images;
  assert.equal(images?.[0].mimeType, 'image/png', JSON.stringify(imageDetails));
  assert.equal(images[0].data, undefined, 'image bytes are fetched separately');
  const selector = `?image=${images[0].entryId}.${images[0].index}`;
  const image = await request(web, `/api/tasks/${imageTask.id}${selector}`, auth);
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.ok((await image.arrayBuffer()).byteLength > 0);
  assert.equal((await request(workerUrl, `/v1/tasks/${imageTask.id}${selector}`, other)).status, 404);
  assert.equal((await request(web, `/api/tasks/${repoTask.id}${selector}`, auth)).status, 404);

  // A review Task binds the exact handed-off commit and base, in its own worktree, and exposes that evidence.
  await createTask('review-one', { title: 'Review task', task: 'fixture:finish', blueprint: 'repo', reviewOf: repoTask.id });
  const reviewTask = await settled('Review task');
  assert.equal(reviewTask.review.commit, head);
  assert.equal(reviewTask.review.baseSha, repoTask.handoff.base);
  assert.equal(reviewTask.review.sourceTaskId, repoTask.id);
  assert.equal(reviewTask.handoff.commit, head);
  assert.equal(reviewTask.handoff.base, repoTask.handoff.base);
  const reviewMeta = await until(async () => {
    const value = JSON.parse(await readFile(join(workerData, 'task-worktrees', `${reviewTask.id}.json`), 'utf8'));
    return value.kind === 'cleaned' && value;
  }, 'review worktree cleanup');
  assert.equal(reviewMeta.previousHead, head);

  // A configured bundle is not an ungoverned delegate_work child.
  assert.equal((await request(web, '/api/turns', auth, 'POST', {
    id: 'delegate-new-bundle', text: fixtureTool('delegate_work', { title: 'Ungoverned', task: 'Do it.', blueprint: 'general' }),
  }, mutation)).status, 200);
  const delegated = await until(async () => {
    const row = await (await request(web, '/api/turns/delegate-new-bundle', auth)).json();
    return row.status === 'done' && row;
  }, 'delegate_work turn');
  assert.equal(delegated.text, 'Fixture tool failed');
  assert.equal(delegated.tools.find(tool => tool.name === 'delegate_work')?.status, 'error');

  // A lost worktree blocks on resume rather than terminal-failing or recreating a workspace.
  await createTask('repo-wait', {
    title: 'Worktree loss', task: fixtureTool('post_inbox', { kind: 'question', prompt: 'Continue?' }), blueprint: 'repo',
  });
  const waiting = await until(async () => {
    const row = (await tasksOf()).find(entry => entry.title === 'Worktree loss');
    return row?.status === 'waiting' && row;
  }, 'repository Task waits in Inbox');
  const inbox = await (await request(web, '/api/inbox', auth)).json();
  const item = inbox.taskItems.find(entry => entry.taskId === waiting.id);
  // An item that never had a mockup is a plain item: no reference on the card, and the payload route is a 404.
  assert.equal('preview' in item, false);
  assert.equal((await request(web, `/api/tasks/${waiting.id}/inbox/${item.id}/preview`, auth)).status, 404);
  await rm(join(workerData, 'task-worktrees', waiting.id), { recursive: true, force: true });
  const responded = await request(web, `/api/tasks/${waiting.id}/inbox/${item.id}/respond`, auth, 'POST', { answer: 'yes' }, mutation);
  assert.equal(responded.status, 200, await responded.clone().text());
  const blocked = await until(async () => {
    const row = (await tasksOf()).find(entry => entry.id === waiting.id);
    return row?.blocked && row;
  }, 'lost worktree blocks recoverably');
  assert.equal(blocked.status, 'running');
  assert.match(blocked.blocked, /worktree|workspace/i);

  // A Task can attach a small static mockup to its report. The Inbox card carries the reference only, a routine read carries
  // no blocks, the payload is its own owner-scoped read, and the Task resumes with the owner's answer exactly as a plain
  // report does. This is the whole path through the real worker and the real relay, not a projection of it. One block holds a
  // unique benign marker, so "no part of the payload in a routine read" is a fact about this response and not about a shape.
  const MARK = 'K7RELAYPAYLOADMARKER';
  await createTask('preview-report', {
    title: 'Mockup report',
    task: fixtureTool('post_inbox', {
      kind: 'report', prompt: 'Compare the two frames.',
      preview: { title: 'Billing panel', caption: 'One invoice, then two.', frames: [
        { label: 'Before', blocks: [{ kind: 'heading', text: 'Billing' }, { kind: 'text', text: 'One invoice.' }, { kind: 'button', label: 'Save' }] },
        { label: 'After', blocks: [{ kind: 'panel', title: 'Saved', text: 'Two invoices.' }, { kind: 'list', items: ['March', 'April'] },
          { kind: 'text', text: MARK }] },
      ] },
    }),
    blueprint: 'general',
  });
  const awaitingReview = await until(async () => {
    const row = (await tasksOf()).find(entry => entry.title === 'Mockup report');
    return row?.status === 'waiting' && row;
  }, 'report with a preview waits in Inbox');
  const previewInbox = await (await request(web, '/api/inbox', auth)).json();
  const previewItem = previewInbox.taskItems.find(entry => entry.taskId === awaitingReview.id);
  assert.equal(previewItem.prompt, 'Compare the two frames.');
  assert.deepEqual(previewItem.preview, { version: 1, frames: 2, title: 'Billing panel' });
  assert.equal(JSON.stringify(previewItem).includes('blocks'), false, 'a routine Inbox read carries no preview payload');
  assert.deepEqual(markerPaths(previewInbox, MARK), [], 'an Inbox read carries no string of the payload');

  const previewRead = await request(web, `/api/tasks/${awaitingReview.id}/inbox/${previewItem.id}/preview`, auth);
  assert.equal(previewRead.status, 200, await previewRead.clone().text());
  const preview = (await previewRead.json()).preview;
  assert.deepEqual(preview.frames.map(frame => frame.label), ['Before', 'After']);
  assert.equal(preview.caption, 'One invoice, then two.');
  assert.deepEqual(preview.frames[1].blocks[1].items, ['March', 'April']);
  assert.equal(preview.frames[1].blocks[2].text, MARK, 'the scoped read is where the payload lives');

  // The Task detail names the same reference, and nothing more. A Task's own `input` is its recorded input - here the fixture
  // text that asks for the report, which names the same strings - so what is checked is every projection of the *preview*:
  // the item rows, the active item and the progress notes.
  const previewDetail = await (await request(web, `/api/tasks/${awaitingReview.id}`, auth)).json();
  assert.deepEqual(previewDetail.task.activeItem.preview, previewItem.preview);
  assert.equal(JSON.stringify(previewDetail.task.items).includes('"blocks"'), false);
  for (const field of ['items', 'activeItem', 'progress']) {
    assert.deepEqual(markerPaths(previewDetail.task[field], MARK), [], `the Task detail's ${field} carries no string of the payload`);
  }

  // The execution history is a routine read of the same call. It names the call and the call's own prompt, and the argument
  // the payload lives in is replaced by one fixed note - the relay forwards what the pod projected, and nothing re-adds it.
  const details = await (await request(web, `/api/tasks/${awaitingReview.id}?details=1`, auth)).json();
  const calls = details.entries.flatMap(entry => entry.tools ?? []).filter(tool => tool.name === 'post_inbox');
  assert.ok(calls.length >= 1, 'the execution history still shows the call');
  assert.deepEqual(markerPaths(details.entries.flatMap(entry => entry.tools ?? []), MARK), [],
    'no tool row of the execution history carries a string of the payload');
  assert.ok(calls.some(tool => tool.args.includes('Compare the two frames.')));
  assert.ok(calls.some(tool => tool.args.includes(OMITTED_PAYLOAD_ARGUMENT)));

  // Only the owner's own pair (task, item) resolves: another owner's assertion is a 404 on the worker's own route, and a
  // mismatched or invented pair is a 404 through the relay.
  assert.equal((await request(workerUrl, `/v1/tasks/${awaitingReview.id}/inbox/${previewItem.id}/preview`,
    { authorization: `Bearer ${token}`, ...ownerHeaders('tester') })).status, 404);
  assert.equal((await request(web, `/api/tasks/${awaitingReview.id}/inbox/${'0'.repeat(32)}/preview`, auth)).status, 404);
  assert.equal((await request(web, `/api/tasks/${'0'.repeat(32)}/inbox/${previewItem.id}/preview`, auth)).status, 404);
  // The route is a read, and says so.
  assert.equal((await request(workerUrl, `/v1/tasks/${awaitingReview.id}/inbox/${previewItem.id}/preview`,
    { authorization: `Bearer ${token}`, ...ownerHeaders('owner'), ...mutation }, 'POST', {})).status, 405);

  // The owner's answer resumes the same Task, and the preview stays readable on the answered item, which is what a Task
  // detail shows after the review is over.
  const reviewAnswered = await request(web, `/api/tasks/${awaitingReview.id}/inbox/${previewItem.id}/respond`, auth, 'POST',
    { answer: 'The after frame is better.' }, mutation);
  assert.equal(reviewAnswered.status, 200, await reviewAnswered.clone().text());
  const reviewed = await settled('Mockup report');
  assert.equal(reviewed.outcome, 'Fixture tool succeeded');
  const reopened = await request(web, `/api/tasks/${awaitingReview.id}/inbox/${previewItem.id}/preview`, auth);
  assert.equal(reopened.status, 200);
  assert.equal((await reopened.json()).preview.frames.length, 2);

  // An active repository workspace that disappears mid-run blocks recoverably: the execution is not failed and its one
  // corrective turn is not spent. Restoring the exact recorded path continues the same Task and execution.
  await createTask('repo-active-loss', {
    title: 'Active worktree loss', task: fixtureTool('bash', { command: 'mv "$PWD" "$PWD.lost"' }), blueprint: 'repo',
  });
  const active = await until(async () => {
    const row = (await tasksOf()).find(entry => entry.title === 'Active worktree loss');
    return row?.blocked && row;
  }, 'active worktree loss blocks recoverably');
  assert.equal(active.status, 'running');
  assert.match(active.blocked, /worktree|workspace/i);
  const activePath = join(workerData, 'task-worktrees', active.id);
  await rename(`${activePath}.lost`, activePath);
  // The Task ledger is the pod's own database now (design §4/S2): a test that wants the scheduler to try immediately moves
  // the row's retry horizon in the worker's file, not in a relay copy that no longer exists.
  const ledgerDb = new DatabaseSync(join(workerData, 'harness.sqlite'));
  ledgerDb.exec('PRAGMA busy_timeout = 5000');
  ledgerDb.prepare('UPDATE task_ledger SET next_at=0 WHERE id=?').run(active.id);
  ledgerDb.close();
  const continued = await until(async () => {
    const row = (await tasksOf()).find(entry => entry.id === active.id);
    return row?.status === 'done' && row;
  }, 'restored workspace continues the same Task');
  assert.equal(continued.id, active.id);
  assert.equal(continued.failure, undefined);
  assert.equal(continued.blocked, undefined, 'the healthy continuation clears the block');
  assert.equal(continued.outcome, 'corrective finish', 'the block did not consume the corrective turn');

  // A required pull request fails closed without structured evidence and succeeds with a URL bound to the exact commit.  // A required pull request fails closed without structured evidence and succeeds with a URL bound to the exact commit.
  await createTask('review-pr', {
    title: 'Review PR task', task: 'fixture:finish-pr', blueprint: 'repo', reviewOf: repoTask.id, requiresPullRequest: true,
  });
  const prTask = await settled('Review PR task');
  assert.equal(prTask.handoff.pullRequest.commit, head);
  assert.match(prTask.handoff.pullRequest.url, /^https:\/\/github\.com\/lanquarden\/manolo\/pull\/1$/);
  await createTask('review-pr-missing', {
    title: 'Missing PR proof', task: 'fixture:finish', blueprint: 'repo', reviewOf: repoTask.id, requiresPullRequest: true,
  });
  const missingPr = await settled('Missing PR proof', 'failed');
  assert.match(missingPr.failure, /finish tool after one corrective turn/);
  assert.equal(missingPr.handoff, undefined);

  await relay.end();
  await worker.end();
  assert.doesNotMatch(worker.log(), /Task request failed|Unhandled|AssertionError/);
});

test('a workspace lost on resume blocks the delivery and then resumes the same execution with the answer', { timeout: 120_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'manolo-blueprint-resume-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const remote = await seedRemote(root);
  const bundles = join(root, 'bundles');
  await mkdir(bundles, { recursive: true });
  await writeFile(join(bundles, 'IDENTITY.md'), 'You are a Task agent for this repository.\n');
  await writeFile(join(bundles, 'manifest.json'), JSON.stringify({
    version: 1,
    profiles: { deep: { description: 'Deep reasoning', model: 'fixture-deep', thinkingLevel: 'high' } },
    repositories: { sample: { remote, base: 'main', handoff: remote } },
    blueprints: {
      repo: { description: 'Repository Task', role: 'task', profile: 'deep', repository: 'sample',
        files: ['IDENTITY.md'], tools: ['bash', 'read', 'write', 'edit', 'finish', 'post_inbox', 'report_progress'] },
    },
  }));
  const token = secret();
  const password = secret();
  const workerData = join(root, 'worker');
  const relayData = join(root, 'relay');
  const configPath = join(root, 'relay.json');
  let internal = 'http://127.0.0.1:1';
  const proxy = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    try {
      const response = await fetch(internal + req.url, {
        method: req.method,
        headers: Object.fromEntries(Object.entries(req.headers)
          .filter(([name]) => ['authorization', 'content-type', 'idempotency-key', 'x-manolo-owner', 'x-manolo-admission'].includes(name))),
        body: Buffer.concat(chunks),
      });
      res.writeHead(response.status, { 'content-type': 'application/json' });
      res.end(await response.text());
    } catch {
      res.writeHead(503).end();
    }
  }).listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => proxy.close());
  const worker = start(t, 'worker', {
    MANOLO_AGENT_ID: 'canary', MANOLO_AGENT_TOKEN: token, MANOLO_DATA_DIR: workerData,
    MANOLO_MODE: 'fixture', MANOLO_CODING_TOOLS: '1', MANOLO_FIXTURE_TOOLS: '1', PORT: '0',
    MANOLO_BLUEPRINTS_DIR: bundles, MANOLO_RELAY_URL: addr(proxy.address().port),
  });
  const workerUrl = addr(await worker.port(/worker listening on (\d+)/));
  await writeFile(configPath, JSON.stringify({
    agents: { canary: { url: workerUrl, tokenEnv: 'CANARY_TOKEN' } },
    owners: { owner: { agent: 'canary', passwordEnv: 'OWNER_PASSWORD' } }, routes: [], inbox: [],
  }));
  const relay = start(t, 'relay', {
    CANARY_TOKEN: token, OWNER_PASSWORD: password, MANOLO_RELAY_CONFIG: configPath,
    MANOLO_DATA_DIR: relayData, MANOLO_WORK_SESSION_AGENT: 'canary', PORT: '0', MANOLO_INTERNAL_PORT: '0',
  });
  const web = addr(await relay.port(/web listening on .*:(\d+)/));
  internal = addr(await relay.port(/internal listening on .*:(\d+)/));
  const auth = basic('owner', password);
  const tasksOf = async () => {
    const response = await request(web, '/api/tasks', auth);
    assert.equal(response.status, 200, await response.clone().text());
    const payload = await response.json();
    return [...payload.active, ...payload.history];
  };
  const detailOf = async id => (await (await request(web, `/api/tasks/${id}`, auth)).json()).task;
  // The Task ledger is the pod's (design §4/S2): a second connection to the worker's own database is how an operator reads
  // and, in a test, moves a retry horizon.
  const ledger = () => {
    const db = new DatabaseSync(join(workerData, 'harness.sqlite'), { readOnly: true });
    try { return db.prepare('SELECT id, status, execution_id, execution_kind, resume_item_id, blocked_reason, failure FROM task_ledger').all(); }
    finally { db.close(); }
  };
  const nudge = id => {
    const db = new DatabaseSync(join(workerData, 'harness.sqlite'));
    db.exec('PRAGMA busy_timeout = 5000');
    db.prepare('UPDATE task_ledger SET next_at=0 WHERE id=?').run(id);
    db.close();
  };

  assert.equal((await request(web, '/api/turns', auth, 'POST', {
    id: 'post-answer', text: fixtureTool('create_task', {
      title: 'Post-answer loss', task: fixtureTool('post_inbox', { kind: 'question', prompt: 'Proceed?' }), blueprint: 'repo',
    }),
  }, mutation)).status, 200);
  const waiting = await until(async () => (await tasksOf()).find(row => row.title === 'Post-answer loss' && row.status === 'waiting'), 'repository Task waits in Inbox');
  const item = (await (await request(web, '/api/inbox', auth)).json()).taskItems.find(entry => entry.taskId === waiting.id);
  const firstExecution = ledger().find(row => row.id === waiting.id).execution_id;
  assert.match(firstExecution, /^[0-9a-f]{32}$/);

  // The owner answers while the worktree is gone. The answer stays owed: the execution cannot be resumed in a workspace that
  // is not there, so the delivery blocks instead of being delivered to anything.
  const path = join(workerData, 'task-worktrees', waiting.id);
  await rename(path, `${path}.lost`);
  assert.equal((await request(web, `/api/tasks/${waiting.id}/inbox/${item.id}/respond`, auth, 'POST', { answer: 'Yes' }, mutation)).status, 200);
  const blocked = await until(async () => {
    const row = (await tasksOf()).find(entry => entry.id === waiting.id);
    return row?.blocked && row;
  }, 'the lost worktree blocks the delivery');
  assert.equal(blocked.status, 'running');
  assert.match(blocked.blocked, /worktree|workspace/i);
  const blockedRow = ledger().find(row => row.id === waiting.id);
  assert.equal(blockedRow.execution_id, firstExecution, 'the block keeps the delivery execution');
  assert.equal(blockedRow.resume_item_id, item.id, 'the answer is still owed, not dropped');
  assert.equal((await detailOf(waiting.id)).items[0].deliveredAt, undefined, 'nothing was delivered to a workspace that is not there');

  // Restoring the exact recorded path resumes the SAME execution and delivers the same answer once.
  await rename(`${path}.lost`, path);
  nudge(waiting.id);
  const recovered = await until(async () => {
    const row = (await tasksOf()).find(entry => entry.id === waiting.id);
    return row?.status === 'done' && row;
  }, 'the restored workspace resumes the same execution');
  assert.equal(recovered.id, waiting.id);
  assert.equal(recovered.failure, undefined);
  assert.equal(recovered.blocked, undefined, 'the healthy continuation clears the block');
  const finalRow = ledger().find(row => row.id === waiting.id);
  assert.equal(finalRow.execution_id, firstExecution, 'the answer was never delivered to a replacement execution');
  assert.equal(finalRow.resume_item_id, null, 'a delivered answer leaves no resume obligation behind');
  const finalDetail = await detailOf(waiting.id);
  assert.ok(finalDetail.items[0].deliveredAt, 'the answer reached the child');
  assert.equal(finalDetail.items.length, 1, 'the answer was not delivered again');

  await relay.end();
  await worker.end();
  assert.doesNotMatch(worker.log(), /Task request failed|Unhandled|AssertionError/);
});

test('an Orchestrator Task launched from a Conversation delegates to a child Task, and every refusal holds', { timeout: 180_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'manolo-orchestrator-flow-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bundles = join(root, 'bundles');
  await mkdir(bundles, { recursive: true });
  await writeFile(join(bundles, 'IDENTITY.md'), 'You are a Task agent.\n');
  await writeFile(join(bundles, 'manifest.json'), JSON.stringify({
    version: 1,
    blueprints: {
      general: {
        description: 'Generic Task', role: 'task', files: ['IDENTITY.md'],
        tools: ['finish', 'post_inbox', 'report_progress'],
      },
      orchestrator: {
        description: 'Orchestrator Task', role: 'task', orchestrator: true, files: ['IDENTITY.md'],
        tools: ['create_task', 'finish', 'post_inbox', 'report_progress'],
      },
    },
  }));

  const token = secret();
  const password = secret();
  const workerData = join(root, 'worker');
  const relayData = join(root, 'relay');
  const configPath = join(root, 'relay.json');
  // The worker starts first, so it reaches the relay's internal listener through a stable local forwarder whose target is
  // filled in once the relay is up.
  let internal = 'http://127.0.0.1:1';
  const proxy = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    try {
      const response = await fetch(internal + req.url, {
        method: req.method,
        headers: Object.fromEntries(Object.entries(req.headers)
          .filter(([name]) => ['authorization', 'content-type', 'idempotency-key', 'x-manolo-owner', 'x-manolo-admission'].includes(name))),
        body: Buffer.concat(chunks),
      });
      res.writeHead(response.status, { 'content-type': 'application/json' });
      res.end(await response.text());
    } catch {
      res.writeHead(503).end();
    }
  }).listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => proxy.close());
  const worker = start(t, 'worker', {
    MANOLO_AGENT_ID: 'canary', MANOLO_AGENT_TOKEN: token, MANOLO_DATA_DIR: workerData,
    MANOLO_MODE: 'fixture', PORT: '0', MANOLO_BLUEPRINTS_DIR: bundles,
    MANOLO_RELAY_URL: addr(proxy.address().port), MANOLO_FIXTURE_TOOLS: '1',
  });
  const workerUrl = addr(await worker.port(/worker listening on (\d+)/));
  await writeFile(configPath, JSON.stringify({
    agents: { canary: { url: workerUrl, tokenEnv: 'CANARY_TOKEN' } },
    owners: { owner: { agent: 'canary', passwordEnv: 'OWNER_PASSWORD' } }, routes: [], inbox: [],
  }));
  const relay = start(t, 'relay', {
    CANARY_TOKEN: token, OWNER_PASSWORD: password, MANOLO_RELAY_CONFIG: configPath,
    MANOLO_DATA_DIR: relayData, MANOLO_WORK_SESSION_AGENT: 'canary', PORT: '0', MANOLO_INTERNAL_PORT: '0',
  });
  const web = addr(await relay.port(/web listening on .*:(\d+)/));
  internal = addr(await relay.port(/internal listening on .*:(\d+)/));
  const auth = basic('owner', password);
  const ledger = () => {
    const db = new DatabaseSync(join(workerData, 'harness.sqlite'));
    db.exec('PRAGMA busy_timeout = 5000');
    try { return db.prepare('SELECT * FROM task_ledger').all(); } finally { db.close(); }
  };
  const tasksOf = async () => {
    const response = await request(web, '/api/tasks', auth);
    assert.equal(response.status, 200, await response.clone().text());
    const payload = await response.json();
    return [...payload.active, ...payload.history];
  };
  const launch = async (id, args) => {
    const response = await request(web, '/api/turns', auth, 'POST', { id, text: fixtureTool('create_task', args) }, mutation);
    assert.equal(response.status, 200, await response.clone().text());
  };
  const named = async title => (await tasksOf()).find(entry => entry.title === title);

  // Root Conversation -> Orchestrator Task -> a normal child Task. The child's own model turn names a Blueprint and finishes.
  await launch('orchestrated-root', {
    title: 'Orchestrated', blueprint: 'orchestrator',
    task: fixtureTool('create_task', { title: 'Child work', task: 'fixture:finish', blueprint: 'general' }),
  });
  const child = await until(async () => (await named('Child work'))?.status === 'done' && named('Child work'), 'the delegated child finishes');
  const parent = await until(async () => named('Orchestrated'), 'the Orchestrator Task exists');
  assert.equal(child.id !== parent.id, true);
  const rows = ledger();
  const parentRow = rows.find(row => row.id === parent.id);
  const childRow = rows.find(row => row.id === child.id);
  // The two relations are distinct and exact: the parent came from a Conversation and owns its own Pi session, and the
  // child names that session, not the Conversation, as its parent.
  assert.ok(parentRow.parent_session_id, 'a root Task records the Conversation it came from');
  assert.ok(parentRow.task_session_id, 'the Orchestrator Task bound its own conversation');
  assert.notEqual(parentRow.parent_session_id, parentRow.task_session_id);
  assert.equal(childRow.parent_session_id, parentRow.task_session_id);
  // The child inherits the parent's recorded origin (the relay-scoped turn key) instead of inventing one.
  assert.equal(childRow.origin_turn_id, parentRow.origin_turn_id);
  assert.ok(childRow.origin_turn_id);
  assert.equal(childRow.blueprint_id, 'general');

  // An ordinary Task cannot delegate: its Blueprint never gains the orchestrator extension, so the call is not offered and
  // no row is written for the title it asked for.
  await launch('ordinary-root', {
    title: 'Ordinary delegate', blueprint: 'general',
    task: fixtureTool('create_task', { title: 'Must not exist', task: 'fixture:finish', blueprint: 'general' }),
  });
  await until(async () => ['done', 'failed'].includes((await named('Ordinary delegate'))?.status) && named('Ordinary delegate'), 'the ordinary Task ends');
  assert.equal(await named('Must not exist'), undefined);

  // An Orchestrator Task may not start another Orchestrator: the ledger refuses, and nothing is queued.
  await launch('nested-root', {
    title: 'Nested orchestrator', blueprint: 'orchestrator',
    task: fixtureTool('create_task', { title: 'Nested child', task: 'fixture:finish', blueprint: 'orchestrator' }),
  });
  await until(async () => ['done', 'failed'].includes((await named('Nested orchestrator'))?.status) && named('Nested orchestrator'), 'the nested attempt ends');
  assert.equal(await named('Nested child'), undefined);
  // Two roots were pinned as Orchestrators (one per web turn) and the refused attempt added no third.
  assert.equal(ledger().filter(row => row.blueprint_id === 'orchestrator').length, 2);
  assert.equal(ledger().some(row => row.title === 'Nested child'), false);

  await relay.end();
  await worker.end();
  assert.doesNotMatch(worker.log(), /Unhandled|AssertionError/);
});
