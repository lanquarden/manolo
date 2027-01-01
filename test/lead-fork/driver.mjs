import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT as ctx, withTicks, Workspace, callerKeyOf } from '@earendil-works/pi-roam/v1';
import { AgentConversation, AgentKind, ROOT_MAIN } from '@earendil-works/pi-roam/v1/sessions';
import { SessionAccess } from '@earendil-works/pi-roam/v1/server';
import { TEST_MODEL_PROVIDER, testModelProvider, owner, thingsStore } from '@earendil-works/pi-roam/v1/testing';
import { startServer } from './fork/apps/roam/src/server.ts';
import { PLUGINS, WORKER } from './fork/apps/roam/src/install.ts';
import { builtInRoot, omittedNames } from './fork/apps/roam/src/api/v1/testing/test-server.ts';
import { HOST_EXPORTS } from './fork/apps/roam/src/api/v1/testing/host-exports.ts';
import { harnessBuiltIns } from './fork/apps/roam/test/support.ts';
import { configPlaces, NO_ADMIN } from './fork/apps/roam/src/config/places.ts';
import { openConfig } from './fork/apps/roam/src/config/config-reader.ts';
import { NO_PLUGIN_POLICY } from './fork/apps/roam/src/plugin-policy.ts';
import { inOneDirectory } from './fork/apps/roam/src/files.ts';
import { GridKind } from './shipped/grid/contract.ts';
import { emptyWindow, read, save } from './policy.ts';

const base = import.meta.dirname, scope = process.argv[2];
assert.ok(['MD', 'Home Ops', 'Personal Brand'].includes(scope));
const file = name => join(base, name);

const fixture = file('shipped/primary'), data = file('data'), home = file('home');
mkdirSync(home); mkdirSync(data);
writeFileSync(file('events'), '');
cpSync(TEST_MODEL_PROVIDER, fixture, { recursive: true });
cpSync(file('observer.ts'), join(fixture, 'observer.ts'));
const worker = join(fixture, 'worker.ts');
const original = readFileSync(worker, 'utf8');
const match = 'export default defineFacet((_host, self) => {';
assert.equal(original.split(match).length, 2);
writeFileSync(worker, `import { observe } from './observer.ts';\n` + original.replace(match,
  `${match}\n  observe(_host, ${JSON.stringify(base)});`));
const calls = [];
let reply = { answer: 'ack' };
const receiver = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST'); assert.equal(req.url, '/target');
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    const parsed = JSON.parse(body); assert.equal(parsed.model, 'faux-1');
    assert.ok(parsed.messages.length);
    calls.push({ text: body, bytes: Buffer.byteLength(body) });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply));
    if (reply.action) reply = { answer: 'assigned' };
  } catch { res.writeHead(400); res.end(); }
});
receiver.listen(0, '127.0.0.1'); await once(receiver, 'listening');
const endpoint = `http://127.0.0.1:${receiver.address().port}/target`;
let server;
const errors = [];
const leaveOut = harnessBuiltIns('runner', 'mentions', 'coding');
async function start() {
  server = await startServer({ dirs: inOneDirectory(data), home,
    config: await openConfig(await configPlaces(data, NO_ADMIN), ctx), policy: NO_PLUGIN_POLICY,
    shipped: [await builtInRoot(PLUGINS, leaveOut, ctx), { path: file('shipped') }],
    omitted: await omittedNames(PLUGINS, leaveOut), bases: { kind: 'installed' }, port: 0, host: '127.0.0.1',
    version: 'test', worker: { ...WORKER, entry: file('entry.ts') }, workerIdleMs: 120000, hostExports: HOST_EXPORTS,
    supervised: false, failedStarts: [], modelCatalogOrigin: null,
    onStop() {}, onError(error) { errors.push(error.kind); },
  }, ctx);
}
try {
  await start();
  const by = await owner(server.runtime, ctx);
  const person = fn => server.runtime.host.root(fn, ctx, { principal: by });
  const pi = (await thingsStore(server.runtime.host, ctx)).pi;
  let workspace, thing, provider, alternate, target, sibling, reviewer;
  await person(async c => {
    ({ workspace } = await withTicks(await c.get(Workspace, { workspace: pi }), 'make').makeWorkspace({
      kind: 'pi.coding.project', name: 'Private synthetic project', input: { folder: base, private: true },
    }, c));
    provider = await testModelProvider(server.runtime, { workspace, by, script: ['STOCK_ANSWER'] }, c);
    alternate = await testModelProvider(server.runtime, { workspace, by, name: 'Alternate', script: ['ALT_ANSWER'] }, c);
    ({ thing } = await withTicks(await c.get(Workspace, { workspace }), 'make').makeThing({ kind: GridKind.name, name: 'Synthetic grid', input: {} }, c));
    const grid = withTicks(await c.get(GridKind.contract, { workspace, thing }), 'edit');
    const add = async (name, p) => (await grid.addAgent({ name, model: { provider: p, model: 'faux-1', thinking: 'off' } }, c)).id;
    const reviewProvider = await testModelProvider(server.runtime, { workspace, by, name: 'Reviewer model', script: ['LATE_SENTINEL'] }, c);
    target = await add('Lead', provider); sibling = await add('Sibling', alternate); reviewer = await add('Reviewer', reviewProvider);
    await grid.updateAgent({ id: target, operator: true }, c);
    await grid.link({ a: target, b: reviewer }, c);
  });
  const binding = { session: target, provider, scope, endpoint };
  const baseTarget = file(target); mkdirSync(baseTarget);
  const roster = join(baseTarget, 'roster.json'), evidence = join(baseTarget, 'completed.json');
  save(file('catalog.json'), { target: binding, stock: [sibling, reviewer] });
  save(roster, { binding, revision: 1 });
  save(evidence, { session: target, scope, sequence: 0, completed: [], refused: [] });
  save(join(baseTarget, 'cursor.json'), emptyWindow());
  const log = () => readFileSync(file('events'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  const wait = async fn => {
    for (let n = 0; n < 180; n++) { const hit = fn(); if (hit) return hit; await sleep(50); }
    throw Error('Fixture did not settle (' + errors.join(',') + ')');
  };
  let seq = 0;
  const feed = (id, fn, tick = 'send') => person(async c => fn(withTicks(await c.get(AgentConversation,
    { session: id, conversation: ROOT_MAIN }), tick), c));
  const entries = id => feed(id, (f, c) => f.entries({ limit: 100 }, c), 'read');
  function record(end) {
    const state = read(evidence);
    assert.equal(end.session, target);
    assert.ok(Number.isSafeInteger(end.first) && end.first > (state.completed.at(-1) ?? 0));
    state.completed.push(end.first); state.sequence++;
    save(evidence, state);
  }
  let lastEnd;
  async function turn(id, text, count = 1, reason = 'answer') {
    const from = calls.length, index = log().length;
    await feed(id, (f, c) => f.submit({ parts: [text], requestId: `fixture-${++seq}`, whenBusy: 'followUp' }, c));
    const end = await wait(() => log().slice(index).find(e => e.session === id && e.event === 'end'));
    assert.equal(end.reason, reason);
    assert.equal(calls.length - from, count);
    if (id === target) { record(end); lastEnd = end; }
    return calls.slice(from);
  }
  await turn(sibling, 'STOCK_ONLY', 0);
  assert.match(JSON.stringify(await entries(sibling)), /ALT_ANSWER/);
  for (let n = 1; n <= 9; n++) {
    reply = { answer: `PAST${n} ` + 'x'.repeat(30000) };
    await turn(target, `OWNER_KEEP ${n}`);
  }
  reply = { answer: 'ack' };
  let [projected] = await turn(target, 'SHORT');
  assert.ok(projected.text.includes('OWNER_KEEP 1') && !projected.text.includes('PAST1'));
  assert.match(JSON.stringify(await entries(target)), /PAST1/);
  await server.close(ctx); await start();
  [projected] = await turn(target, 'AFTER_RESTART');
  assert.ok(projected.text.includes('OWNER_KEEP 1') && !projected.text.includes('PAST1'));
  await turn(target, 'FOREIGN_REGISTRY');
  assert.deepEqual(log().find(e => e.event === 'foreign'), { session: target, event: 'foreign', factoriesDenied: true,
    loadDenied: true, denied: true, empty: true });
  reply = { action: 'assign' };
  const assigned = await turn(target, 'DELEGATE', 2);
  assert.match(assigned[1].text, /case_one/);
  assert.match(assigned[1].text, /toolResult/);
  await wait(() => log().find(e => e.session === reviewer && e.event === 'held'));
  const delayedFrom = log().length, wiresBeforeRelease = calls.length;
  writeFileSync(file('late-fault'), '', { flag: 'wx' });
  writeFileSync(file('release'), '', { flag: 'wx' });
  const delayed = await wait(() => log().slice(delayedFrom).find(e => e.session === target && e.event === 'end'));
  assert.equal(delayed.reason, 'model_error');
  assert.equal(calls.length, wiresBeforeRelease);
  record(delayed);
  unlinkSync(file('late-fault'));
  const [recovered] = await turn(target, 'AFTER_DELAYED_RETURN');
  assert.match(recovered.text, /LATE_SENTINEL/);
  assert.match(recovered.text, /case_one/);
  await server.close(ctx); await start();
  assert.match((await turn(target, 'AFTER_RETURN_RESTART'))[0].text, /LATE_SENTINEL/);
  assert.match(JSON.stringify(await entries(target)), /LATE_SENTINEL/);
  const beforeCompact = calls.length;
  await assert.rejects(() => feed(target, (f, c) => f.compact({}, c), 'configure'), /compaction|request policy|host policy/i);
  assert.equal(calls.length, beforeCompact);
  await turn(target, 'HOOK_THROW', 0, 'model_error');
  await turn(target, 'HOOK_REWRITE', 0, 'model_error');
  const setModel = p => person(async c => {
    const a = (await c.get(SessionAccess, { session: target, callerKey: callerKeyOf(by) })).answer.value;
    await withTicks(await c.get(AgentKind.contract, { workspace: target, thing: a.agentThing }), 'setModel').setModel({
      conversation: ROOT_MAIN, model: { provider: p, model: 'faux-1', thinking: 'off' },
    }, c);
  });
  await setModel(alternate); await turn(target, 'ALTERNATE_TARGET', 0, 'model_error'); await setModel(provider);
  renameSync(roster, roster + '.held');
  await server.close(ctx); await start();
  await turn(target, 'MISSING_ROSTER', 0, 'model_error');
  await turn(sibling, 'STOCK_AFTER_MISSING', 0);
  renameSync(roster + '.held', roster);
  const stateBeforeDrift = read(evidence);
  save(evidence, { ...stateBeforeDrift, scope: scope === 'MD' ? 'Home Ops' : 'MD' });
  await turn(target, 'CROSS_SCOPE_EVIDENCE', 0, 'model_error');
  save(evidence, { ...read(evidence), scope });
  for (let i = 1; i <= 12; i++) await turn(target, `PIN-${i} ` + 'x'.repeat(31000));
  const raw = 'CASE_13_DEFINITIVE_FIXTURE_INPUT';
  const inputText = raw + ' ' + 'x'.repeat(75000);
  const requestId = `fixture-${seq + 1}`;
  save(join(baseTarget, 'pending-proof.json'), { owner: by.person, inputText, requestId, session: target, scope, revision: 1 });
  await turn(target, inputText, 0, 'model_error');
  const definitive = read(join(baseTarget, 'no-start.json'));
  assert.deepEqual(definitive, { session: target, scope, revision: 1, first: lastEnd.first, taskId: lastEnd.taskId, requestId });
  assert.ok(!existsSync(join(baseTarget, 'pending-proof.json')));
  await turn(target, 'SHORT_BEFORE_PROOF', 0, 'model_error');
  const stateWithReceipt = read(evidence);
  save(evidence, { ...stateWithReceipt, refused: [definitive.first] });
  await turn(target, 'SHORT_UNSETTLED_PROOF', 0, 'model_error');
  save(join(baseTarget, 'settled-proof.json'), definitive);
  const [afterProof] = await turn(target, 'SHORT_AFTER_PROOF');
  assert.ok(!afterProof.text.includes(raw));
  assert.match(JSON.stringify(await entries(target)), new RegExp(raw));
  await turn(target, 'PIN_EXHAUSTION ' + 'x'.repeat(540000), 0, 'model_error');
  await turn(target, 'SHORT_CANNOT_ERASE_PIN', 0, 'model_error');
  assert.match(JSON.stringify(await entries(target)), /SHORT_CANNOT_ERASE_PIN/);
  assert.ok(calls.every(({ text }) => !text.includes('STOCK_ONLY') && !text.includes('STOCK_AFTER_MISSING')));
  console.log(JSON.stringify({ scope, calls: calls.length, projectedBytes: projected.bytes, stock: true,
    restart: true, history: true, delayedReturn: true, missingRoster: 'no-start', pinExhaustion: 'no-start', errors }));
} finally { await server?.close(ctx); receiver.closeAllConnections(); receiver.close(); }
