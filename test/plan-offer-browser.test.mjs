import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { openTaskStore } from '../src/task-store.mjs';
import { workspaceChromium } from '../fixtures/workspace-chromium.mjs';
import { basic, builtDir, launchWorker, startRelay, until } from '../fixtures/workspace-freshness.mjs';

const turn = 'original-private-turn';
const offers = `/api/turns/${turn}/plan-offers`;
const grant = {
  owner: 'owner', agent: 'primary', planAgent: 'pilot:user:ada', board: 'private/plan',
  canPost: true, canLabel: true, maxTasks: 3, allowedBlueprints: ['implementation', 'review'],
};
const tasks = [
  { key: 'first', blueprint: 'implementation', assignment: 'Write the scoped change' },
  { key: 'second', blueprint: 'review', assignment: 'Review the commit', needs: ['first'], inputs: { reviewOf: 'first.handoff' } },
  { key: 'last', blueprint: 'implementation', assignment: 'Summarize the result', needs: ['second'], requires: { 'second.verdict': ['go', 'go_with_nits'] } },
];

async function fixture(t, target, privateGrant = grant, inspectSetup = false) {
  const dir = await mkdtemp(join(tmpdir(), 'manolo-offer-browser-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const bundle = join(dir, 'bundle');
  await mkdir(bundle);
  const instructions = join(bundle, 'IDENTITY.md');
  await writeFile(instructions, 'Private instructions for this test.\n');
  await writeFile(join(bundle, 'manifest.json'), JSON.stringify({
    version: 1,
    profiles: { standard: { description: 'Test profile', model: 'fixture-deep', thinkingLevel: 'medium' } },
    repositories: { project: { remote: '/private/fixture-project', base: 'main' } },
    blueprints: Object.fromEntries(grant.allowedBlueprints.map(id => [id, {
      description: id, role: 'task', profile: 'standard', files: ['IDENTITY.md'],
      tools: ['report_progress', 'post_inbox', 'finish'], repository: 'project',
    }])),
  }));

  let worker;
  async function start(enabled = true) {
    if (worker) {
      worker.child.kill('SIGKILL');
      await once(worker.child, 'close');
    }
    worker = launchWorker(t, dir, { env: {
      PATH: process.env.PATH, MANOLO_BLUEPRINTS_DIR: bundle,
      MANOLO_RELAY_URL: 'http://127.0.0.1:1', MANOLO_FIXTURE_TOOLS: '1',
      ...(inspectSetup && { MANOLO_FIXTURE_INSPECT_SETUP: '1' }),
      ...(target && { MANOLO_TASK_TICK_MS: '5000', MANOLO_TASK_SLOTS: '1',
        MANOLO_SHARED_PLAN_GRANT: JSON.stringify(target), MANOLO_SHARED_PLAN_TOKEN: 'x'.repeat(40) }),
      ...(enabled && { MANOLO_PRIVATE_PLAN_GRANT: JSON.stringify(privateGrant) }),
    } });
    return (await startRelay(t, { workerUrl: await worker.url() })).base;
  }
  let base = await start();
  async function api(path, body) {
    const response = await fetch(base + path, {
      headers: { ...basic, 'content-type': 'application/json', 'x-manolo-request': '1' },
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
    });
    const text = await response.text();
    assert.equal(response.status, 200, `${path}: ${text}`);
    return JSON.parse(text);
  }
  await api('/api/turns', { id: turn, text: 'fixture:hello' });
  await until(async () => (await api('/api/turns/' + turn)).status === 'done', 'turn completes');
  const save = async offerId => {
    await api(offers, { offerId, declaration: { board: grant.board, idempotencyKey: 'key-' + offerId, tasks } });
    return api(offers + '/' + offerId);
  };
  const db = new DatabaseSync(join(dir, 'harness.sqlite'), { readOnly: true });
  t.after(() => db.close());
  const counts = () => ['task_plan_decisions', 'task_plans', 'task_ledger'].map(table =>
    db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n);
  return { base, api, save, counts, start, instructions, dir,
    async restart(enabled) { base = await start(enabled); },
  };
}

function finishReview(dir, verdict, commit = 'a'.repeat(40)) {
  const db = new DatabaseSync(join(dir, 'harness.sqlite'));
  try {
    const ledger = openTaskStore(db);
    const finish = fields => {
      const claimed = ledger.claim(Date.now());
      const ids = { taskId: claimed.id, executionId: claimed.execution_id, submissionId: 'sub-' + claimed.id };
      ledger.recordAdmission(ids);
      ledger.acceptFinish({ ...ids, summary: 'private finish', key: 'finish-' + claimed.id, ...fields });
      ledger.settle({ ...ids, outcome: 'done', summary: 'private finish', key: 'done-' + claimed.id });
    };
    if (verdict === 'failed') {
      const task = ledger.claim(Date.now());
      ledger.reclaimLost({ taskId: task.id, executionId: task.execution_id, reason: 'private failure' });
      return;
    }
    finish({ evidence: { repository: '/private/fixture-project', base: 'b'.repeat(40), commit } });
    finish({ verdict });
  } finally { db.close(); }
}

test('a private bound handoff releases review without a Pi steer; only a carrying turn pays the notice', async t => {
  const { dir, api, save, restart } = await fixture(t, undefined, grant, true);
  const { digest } = await save('handoff');
  await api(offers + '/handoff/decision', { digest, decision: 'approve' });
  finishReview(dir, 'no_go');
  const db = new DatabaseSync(join(dir, 'harness.sqlite'), { readOnly: true });
  t.after(() => db.close());
  const events = () => db.prepare('SELECT * FROM task_events ORDER BY seq').all();
  const [handoff, review] = events();
  assert.deepEqual(events().map(e => e.kind), ['plan_handoff', 'outcome']);
  assert.ok(!handoff.text.includes('private finish'));
  assert.equal(db.prepare('SELECT review_source_id FROM task_ledger WHERE id=?').get(review.task_id).review_source_id,
    handoff.task_id);
  const updates = () => db.prepare("SELECT id, json_extract(record,'$.requestId') AS request FROM submissions WHERE request LIKE 'manolo.task-update:%'").all();
  await restart(true);
  await until(() => db.prepare('SELECT submission_id FROM task_conversation_receipts WHERE seq=?').get(review.seq)?.submission_id,
    'review steer accepted');
  assert.deepEqual(updates().map(row => row.request), ['manolo.task-update:outcome:' + review.seq]);
  assert.equal(events()[0].submission_id, null);
  const visible = (await api('/api/tasks/events')).events.find(e => e.taskId === handoff.task_id);
  assert.equal(visible?.text, handoff.text);
  assert.equal(events()[0].submission_id, null, 'inspection is not consumption');
  await api('/api/turns', { id: 'carry-handoff', text: 'fixture:instructions' });
  await until(async () => (await api('/api/turns/carry-handoff')).status === 'done', 'next owner turn settles');
  const carrying = await api('/api/turns/carry-handoff');
  assert.ok(carrying.text.includes(handoff.text));
  const paid = events()[0];
  assert.equal(paid.turn_id, 'carry-handoff');
  assert.ok(db.prepare('SELECT id FROM submissions WHERE id=?').get(paid.submission_id));
  await restart(true);
  await api('/api/turns', { id: 'later', text: 'fixture:hello' });
  assert.deepEqual(events()[0], paid);
  assert.equal(db.prepare('SELECT count(*) n FROM turn_notices WHERE seq=?').get(handoff.seq).n, 1);
  assert.equal(updates().length, 1);
});

test('private blocked outcomes are one durable report per step on the placed turn only', async t => {
  const { dir, api, save, restart, counts } = await fixture(t);
  const approve = async id => {
    const { digest } = await save(id);
    return api(offers + '/' + id + '/decision', { digest, decision: 'approve' });
  };
  await api('/api/turns', { id: 'other', text: 'fixture:hello' });
  await until(async () => (await api('/api/turns/other')).status === 'done', 'other settles');
  const reports = async () => {
    const { turns } = await api('/api/turns');
    assert.equal(turns.length, 2);
    assert.equal(turns.find(row => row.id === 'other').planReports, undefined);
    return turns.find(row => row.id === turn).planReports;
  };
  const db = new DatabaseSync(join(dir, 'harness.sqlite'));
  t.after(() => db.close());
  const entries = () => db.prepare("SELECT record FROM entries WHERE json_extract(record,'$.kind')='manolo.plan-exception'")
    .all().map(row => JSON.parse(row.record));
  await approve('rejected');
  assert.equal(await reports(), undefined);
  finishReview(dir, 'no_go');
  const submissionCount = () => db.prepare('SELECT count(*) n FROM submissions').get().n;
  const before = submissionCount();
  const [first, concurrent] = await Promise.all([reports(), reports()]);
  assert.deepEqual(first, concurrent);
  assert.equal(first?.length, 1);
  assert.deepEqual(first, [{ taskId: first[0].taskId, revision: first[0].revision, step: 'last', reasons: ['no_go'] }]);
  assert.match(first[0].revision, /^[a-f0-9]{64}$/);
  assert.deepEqual((await api('/api/turns/' + turn)).planReports, first);
  assert.equal(submissionCount(), before);
  await restart(true);
  const resumed = submissionCount();
  assert.deepEqual(await reports(), first);
  assert.equal(entries().length, 1);
  const origin = db.prepare('SELECT origin_turn_id, parent_session_id FROM task_plan_offers WHERE offer_id=?').get('rejected');
  assert.equal(entries()[0].data.origin.turnRequestId, origin.origin_turn_id);
  assert.equal(String(entries()[0].data.origin.conversationId), origin.parent_session_id);
  assert.equal(entries()[0].model, undefined);
  assert.deepEqual(entries()[0].data.report, first[0]);
  assert.equal(submissionCount(), resumed);
  await approve('silent');
  finishReview(dir, undefined, 'c'.repeat(40));
  const blocked = await reports();
  assert.equal(blocked.length, 2);
  assert.deepEqual(blocked[1].reasons, ['unstated']);
  assert.notEqual(blocked[1].revision, first[0].revision);
  await restart(false);
  assert.equal(await reports(), undefined);
  await restart(true);
  await approve('corrected');
  finishReview(dir, 'go', 'd'.repeat(40));
  assert.deepEqual(await reports(), blocked);
  assert.deepEqual(counts(), [3, 3, 9]);
  assert.equal(entries().length, 2);
  assert.equal(db.prepare("SELECT count(*) n FROM task_ledger WHERE status='queued'").get().n, 1);
  db.prepare("UPDATE task_ledger SET parent_session_id='wrong' WHERE id=?").run(first[0].taskId);
  assert.deepEqual(await reports(), blocked.slice(1));
  db.prepare("UPDATE task_ledger SET agent='wrong' WHERE id=?").run(blocked[1].taskId);
  assert.equal(await reports(), undefined);
  assert.equal(entries().length, 2);
});

test('cold recovery remains responsive and receipts both batches of outstanding root outcomes', { timeout: 60000 }, async t => {
  const { dir, api, save, restart } = await fixture(t);
  // No periodic tick. Produce two full batches before recovery: one startup pass, then its first tick.
  for (let i = 0; i < 16; ++i) {
    const id = 'root-' + i;
    const { digest } = await save(id);
    await api(offers + '/' + id + '/decision', { digest, decision: 'approve' });
    finishReview(dir, 'failed');
  }
  const db = new DatabaseSync(join(dir, 'harness.sqlite'), { readOnly: true });
  t.after(() => db.close());
  const receipts = () => db.prepare('SELECT seq,submission_id FROM task_conversation_receipts ORDER BY seq').all();
  assert.equal(receipts().length, 0);
  await restart(true);
  const history = await api('/api/turns');
  assert.equal(history.turns.find(row => row.id === turn).planReports?.length, 16);
  await until(() => receipts().length === 16, 'both batches delivered');
  const accepted = receipts();
  assert.equal(new Set(accepted.map(row => row.submission_id)).size, 16);
  for (const { seq, submission_id } of accepted) {
    assert.ok(submission_id);
    const admissions = db.prepare("SELECT id FROM submissions WHERE json_extract(record,'$.requestId')=?")
      .all('manolo.task-update:outcome:' + seq);
    assert.deepEqual(admissions.map(row => String(row.id)), [String(submission_id)]);
  }
  await restart(true);
  await api('/api/turns');
  assert.deepEqual(receipts(), accepted);
});

test('more than one page of blocked outcomes reaches the original turn across restart', { timeout: 90000 }, async t => {
  const { dir, api, restart } = await fixture(t, undefined, { ...grant, maxTasks: 100 });
  // The page boundary splits a single offer. Each root failure blocks all of its dependents.
  for (const [id, count] of [['one', 51], ['two', 50]]) {
    const steps = [tasks[0], ...Array.from({ length: count }, (_, i) =>
      ({ ...tasks[0], key: 'dependent-' + i, needs: ['first'] }))];
    const { digest } = await api(offers, { offerId: id, declaration: {
      board: grant.board, idempotencyKey: 'key-' + id, tasks: steps,
    } });
    await api(offers + '/' + id + '/decision', { digest, decision: 'approve' });
    finishReview(dir, 'failed');
  }
  const db = new DatabaseSync(join(dir, 'harness.sqlite'), { readOnly: true });
  t.after(() => db.close());
  const count = () => db.prepare("SELECT count(*) n FROM entries WHERE json_extract(record,'$.kind')='manolo.plan-exception'").get().n;
  const read = async () => (await api('/api/turns')).turns.find(row => row.id === turn).planReports;
  const first = await read();
  assert.equal(first.length, 100);
  assert.equal(count(), 100);
  await restart(true);
  const next = await read();
  assert.equal(count(), 101);
  assert.equal(new Set([...first, ...next].map(r => r.revision)).size, 101);
  assert.deepEqual(await read(), first);
  assert.equal(count(), 101);
});

test('a failed prerequisite reports the blocked step without the private failure text', async t => {
  const { dir, api, save } = await fixture(t);
  const { digest } = await save('failed');
  await api(offers + '/failed/decision', { digest, decision: 'approve' });
  finishReview(dir, 'failed');
  const read = async () => (await api('/api/turns/' + turn)).planReports;
  const reports = await read();
  assert.equal(reports.length, 1);
  assert.equal(reports[0].step, 'second');
  assert.deepEqual(reports[0].reasons, ['prerequisite_failed']);
  assert.doesNotMatch(JSON.stringify(reports), /private failure/);
  assert.deepEqual(await read(), reports);
  // A dangling receipt is not permission to append a replacement.
  const db = new DatabaseSync(join(dir, 'harness.sqlite'));
  t.after(() => db.close());
  const remove = db.prepare("DELETE FROM entries WHERE json_extract(record,'$.kind')='manolo.plan-exception'");
  assert.equal(remove.run().changes, 1);
  assert.equal(await read(), undefined);
  assert.equal(remove.run().changes, 0);
});

const optIn = { timeout: 90_000, skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export' };

async function browser(t) {
  const page = await workspaceChromium(t);
  const { command, run, requests } = page;
  await command('Network.setExtraHTTPHeaders', { headers: basic });
  const panel = 'document.querySelector("[data-plan-offer]")';
  const visible = text => until(() => run(`${panel}?.innerText.includes(${JSON.stringify(text)})`), text, 8_000);
  const click = async label => {
    const button = `[...${panel}.querySelectorAll('button')].find(b => !b.disabled && b.innerText === ${JSON.stringify(label)})`;
    assert.equal(await run(`Boolean(${button})`), true, label);
    await run(`${button}.click()`);
  };
  const writes = () => requests.filter(r => r.method === 'POST' && r.url.endsWith('/decision'));
  const locked = async () => assert.equal(await run(`[...${panel}.querySelectorAll('button')].some(b => /Approve|Decline/.test(b.innerText))`), false);
  const open = async (base, offerId) => {
    const url = `${base}/?section=tasks&planOffer=${turn}:${offerId}`;
    await command('Page.navigate', { url });
    await until(() => run(`location.href === ${JSON.stringify(url)} && !!${panel}`), 'plan review opens', 6_000);
  };
  return { open, ...page, panel, visible, click, writes, locked };
}

test('shared review link: a lost Board acknowledgement allows only the same approval until linked', optIn, async t => {
  const principal = grant.planAgent;
  const profile = 'plans';
  const actor = principal + '+' + profile;
  const channel = 'team/work';
  const batches = [];
  const server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/me') return res.end(JSON.stringify({
      principal, profile, actor, kind: 'agent', can: { [channel]: ['read', 'post', 'label'] },
    }));
    if (req.url === '/tasks/batch') {
      let body = '';
      for await (const chunk of req) body += chunk;
      batches.push(JSON.parse(body));
      if (batches.length === 1) return res.destroy();
    } else if (!req.url.startsWith('/tasks/batch/')) {
      res.writeHead(503);
      return res.end();
    }
    res.end(JSON.stringify({ tasks: [{
      channel, id: '1', deleted: false, re: null, text: batches[0].tasks[0].text,
      task: { owner: principal, by: actor, for: actor, epoch: 0, claim: null, state: 'ready', needs: [] },
    }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const board = 'shared/engineering';
  const { base, api, counts } = await fixture(t, {
    owner: grant.owner, agent: grant.agent, principal, profile, board, channel, exclusiveWriter: true, instance: 'a'.repeat(64),
    maxTasks: 1, allowedBlueprints: ['implementation'], url: 'http://127.0.0.1:' + server.address().port,
  });
  const offerId = 'shared-offer';
  const { digest } = await api(offers, { offerId, declaration: {
    board, channel, idempotencyKey: 'secret-key', tasks: [tasks[0]],
  } });
  const page = await browser(t);
  const { panel, run, visible, click, locked, writes, command, sessionId, intercept } = page;
  await page.open(base, offerId);
  await visible('Approve plan');
  const body = await run(`${panel}.innerText`);
  for (const value of [board, channel, digest, tasks[0].assignment, 'operator-configured Board profile',
    'claim', 'opaque finish', 'stay private', 'Only the owner', 'Discussion is not approval.', 'merge or deploy']) {
    assert.ok(body.includes(value), value);
  }
  assert.doesNotMatch(body, /Review private|127\.0\.0\.1|secret-key|fixture-project/);
  assert.equal(writes().length, 0);
  assert.equal(batches.length, 0);

  await click('Approve plan');
  await visible('Check decision');
  assert.equal(batches.length, 1);
  assert.deepEqual(counts(), [0, 0, 0]);
  const pending = await api(offers + '/' + offerId);
  assert.equal(pending.decision, 'approve');
  assert.equal(pending.filing, 'pending');

  const held = await intercept(sessionId, command, { urlPattern: '*/plan-offers/shared-offer', method: 'GET', stage: 'Response' });
  await click('Check decision');
  const read = await held.next();
  await command('Fetch.fulfillRequest', { requestId: read.requestId, responseCode: 200,
    body: Buffer.from(JSON.stringify({ ...pending, digest: '0'.repeat(64) })).toString('base64') });
  await held.stop();
  await visible('Cannot retry filing');
  await locked();
  await click('Read again');
  await visible('Retry filing');
  await locked();
  assert.doesNotMatch(await run(`${panel}.innerText`), /Tasks filed|Tasks linked/);
  assert.equal(writes().length, 1);
  async function reloadReview(status) {
    const reads = () => page.requests.filter(r => r.method === 'GET' && r.url.endsWith(offers + '/' + offerId)).length;
    const before = reads();
    await command('Page.reload');
    await until(() => reads() > before, 'new review read');
    await visible(status);
  }
  await reloadReview('Filing pending');
  assert.equal(writes().length, 1);
  await click('Retry filing');
  await visible('Board Tasks linked');
  await locked();
  assert.deepEqual(counts(), [1, 1, 1]);
  assert.equal(batches.length, 2);
  assert.deepEqual(batches[1], batches[0]);
  assert.equal(writes().length, 2);
  assert.equal((await api(offers + '/' + offerId)).filing, 'linked');
  await reloadReview('Board Tasks linked');
  await locked();
  assert.doesNotMatch(await run(`${panel}.innerText`), /Retry filing/);
});

test('Chat links a real Conversation proposal to the exact owner review after reload', optIn, async t => {
  const { base, api, counts, dir } = await fixture(t);
  const { command, run, visible, click, panel, writes } = await browser(t);
  await command('Page.navigate', { url: base + '/' });
  const area = '#chat-panel textarea';
  await until(() => run(`!!document.querySelector('${area}:enabled')`), 'ready to chat');
  await run(`document.querySelector('${area}').focus()`);
  const text = 'fixture-tool:' + JSON.stringify({ name: 'propose_plan', args: { tasks } });
  await command('Input.insertText', { text });
  await until(() => run(`document.querySelector('${area}').value === ${JSON.stringify(text)}`), 'prompt entered');
  await run(`document.querySelector('#chat-panel button[type="submit"]').click()`);
  const link = `document.querySelector('[data-turn-id] a[href*="planOffer="]')`;
  await until(() => run(`${link}?.innerText === 'Review private plan'`), 'proposal link in settled reply');
  const id = await run(`${link}.closest('[data-turn-id]').dataset.turnId`);
  assert.notEqual(id, turn);
  const { planOfferId } = await api('/api/turns/' + id);
  const href = '/?section=tasks&planOffer=' + id + ':' + planOfferId;
  assert.equal(await run(`${link}.getAttribute('href')`), href);
  assert.deepEqual(counts(), [0, 0, 0]);
  await command('Page.reload');
  await until(() => run(`${link}?.getAttribute('href') === ${JSON.stringify(href)}`), 'proposal survives reload');
  await run(`${link}.click()`);
  await visible('Approve plan');
  const review = await api('/api/turns/' + id + '/plan-offers/' + planOfferId);
  const body = await run(`${panel}.innerText`);
  for (const value of [review.digest, ...tasks.map(step => step.assignment), 'first.handoff', 'second.verdict']) {
    assert.ok(body.includes(value), value);
  }
  assert.equal(writes().length, 0);
  assert.deepEqual(counts(), [0, 0, 0]);
  await click('Approve plan');
  await until(() => counts()[0] === 1, 'recorded owner approval');
  assert.equal(writes().length, 1);
  assert.deepEqual(counts(), [1, 1, 3]);
  finishReview(dir, 'no_go');
  const [report] = (await api('/api/turns/' + id)).planReports;
  await command('Page.navigate', { url: base + '/' });
  const blocked = `document.querySelectorAll('[data-turn-id] a[href="/?task=${report.taskId}"]')`;
  await until(() => run(`${blocked}.length === 1`), 'one report on reload');
  assert.equal(await run(`${blocked}[0].closest('[data-turn-id]').dataset.turnId`), id);
  assert.match(await run(`${blocked}[0].parentElement.innerText`), /last blocked: no_go/);
  assert.equal(writes().length, 1);
});

test('owner reviews the exact private plan before filing, recovers a lost reply by reading, and cannot decide twice', optIn, async t => {
  const { base, save, counts } = await fixture(t);
  const review = await save('lost-reply');
  const page = await browser(t);
  const { visible, run, panel, command, writes, click, locked } = page;
  await page.open(base, review.offerId);
  await visible('Approve plan');
  assert.equal(await run(`document.activeElement?.innerText`), 'Close');
  const text = await run(`${panel}.innerText`);
  for (const value of [
    review.offerId, review.digest, review.board, ...tasks.map(task => task.assignment),
    'After success: first', 'After success: second',
    'first.handoff', 'second.verdict', 'go_with_nits', 'project', 'fixture-deep', 'standard', 'medium', 'report_progress',
    ...review.steps.flatMap(step => [step.key, step.blueprint, step.snapshotRevision, step.catalogRevision]),
  ]) assert.ok(text.includes(value), value);
  assert.doesNotMatch(text, /Private instructions|fixture-project/);
  assert.deepEqual(counts(), [0, 0, 0]);
  assert.equal(writes().length, 0);

  const lost = await page.intercept(page.sessionId, command, { urlPattern: '*/plan-offers/*/decision', method: 'POST', stage: 'Response' });
  await click('Approve plan');
  const receipt = await lost.next();
  assert.equal(receipt.responseStatusCode, 200);
  assert.deepEqual(JSON.parse(receipt.request.postData), { decision: 'approve', digest: review.digest });
  assert.deepEqual(counts(), [1, 1, 3]);
  await lost.release(receipt, { fail: true });
  await lost.stop();
  await visible('Check decision');
  await locked();
  await click('Check decision');
  await visible('Approved');
  await locked();
  assert.deepEqual(counts(), [1, 1, 3]);
  assert.equal(writes().length, 1);
});

test('decline creates no work; a conflicting approval requires a fresh read of the recorded decision', optIn, async t => {
  const { base, api, save, counts } = await fixture(t);
  const page = await browser(t);
  await page.command('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: true });
  const review = await save('decline');
  await page.open(base, review.offerId);
  await page.visible('Decline');
  assert.equal(await page.run(`${page.panel}.scrollWidth <= ${page.panel}.clientWidth && ${page.panel}.getBoundingClientRect().right <= innerWidth`), true);
  await page.click('Decline');
  await page.visible('Declined');
  await page.locked();
  assert.deepEqual(counts(), [1, 0, 0]);
  assert.equal((await api(offers + '/decline')).decision, 'decline');

  const other = await save('conflict');
  await page.open(base, other.offerId);
  await page.visible('Approve plan');
  await api(offers + '/conflict/decision', { digest: other.digest, decision: 'decline' });
  await page.click('Approve plan');
  await page.visible('Check decision');
  await page.locked();
  await page.click('Check decision');
  await page.visible('Declined');
  await page.locked();
  assert.deepEqual(counts(), [2, 0, 0]);
  assert.equal(page.writes().length, 2);
});

test('a review link never decides; navigation drops stale reads, and close returns to the filed Tasks', optIn, async t => {
  const { base, api, save, counts } = await fixture(t);
  const old = await save('previous');
  const current = await save('current');
  const { run, sessionId, command, intercept, panel, open, visible, click, locked, writes, requests } = await browser(t);
  const navigate = search => run(`history.pushState(history.state, "", ${JSON.stringify(search)}); dispatchEvent(new PopStateEvent("popstate"))`);
  const target = `?section=tasks&planOffer=${turn}:current`;
  const held = await intercept(sessionId, command, { urlPattern: '*/plan-offers/previous', method: 'GET', stage: 'Response' });
  await open(base, old.offerId);
  const previous = await held.next();
  await navigate(target + '&decision=approve&digest=' + old.digest);
  await visible(current.digest);
  await held.release(previous).catch(() => {}); // The old request may already have been aborted.
  await held.stop();
  assert.equal(await run(`${panel}.innerText.includes("${old.digest}")`), false);
  await click('Close');
  await until(() => run(`!${panel} && !new URLSearchParams(location.search).has('planOffer')`), 'link dismissed');
  assert.equal(writes().length, 0);
  assert.deepEqual(counts(), [0, 0, 0]);

  const reads = () => requests.filter(r => r.url.includes('/plan-offers/')).length;
  const before = reads();
  for (const bad of [target + '&planOffer=other:offer', target + '%2Fdecision', target + ':extra']) {
    await navigate(bad);
    await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    assert.equal(await run(`!!${panel}`), false);
  }
  assert.equal(reads(), before);
  await navigate(target);
  await visible('Approve plan');
  await click('Approve plan');
  await visible('Approved');
  await locked();
  assert.equal((await api(offers + '/current')).decision, 'approve');
  assert.equal((await api(offers + '/previous')).decision, null);
  assert.deepEqual(counts(), [1, 1, 3]);
  await click('Close');
  await until(() => run(`!${panel} && document.querySelector('#tasks-panel [data-task-id]') !== null`), 'filed Tasks appear');
  assert.equal(writes().length, 1);
});

test('hiding the page clears the review; returning reads a decision made elsewhere', optIn, async t => {
  const { base, api, save } = await fixture(t);
  const review = await save('hidden');
  const page = await browser(t);
  await page.open(base, review.offerId);
  await page.visible('Approve plan');
  await page.command('Page.setWebLifecycleState', { state: 'frozen' });
  await page.command('Page.setWebLifecycleState', { state: 'active' });
  await until(() => page.run(`document.hidden && !document.body.textContent.includes("${review.digest}")`), 'hidden review cleared', 5_000);
  await api(offers + '/hidden/decision', { digest: review.digest, decision: 'decline' });
  await page.command('Emulation.setFocusEmulationEnabled', { enabled: true });
  await page.visible('Declined');
  await page.locked();
  assert.equal(page.writes().length, 0);
});

test('a disabled grant and changed Blueprint pins never expose an actionable review', optIn, async t => {
  const { save, counts, start, instructions } = await fixture(t);
  const offer = await save('stale');
  const page = await browser(t);
  await page.open(await start(false), offer.offerId);
  await page.visible('unavailable');
  await page.locked();
  await writeFile(instructions, 'Changed instructions.\n');
  await page.open(await start(), offer.offerId);
  await page.visible('changed');
  await page.locked();
  assert.equal(page.writes().length, 0);
  assert.deepEqual(counts(), [0, 0, 0]);
});
