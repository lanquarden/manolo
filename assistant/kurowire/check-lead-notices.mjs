import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BACKGROUND_CONTEXT as ctx, callerKeyOf, withAbortSignal, withTicks, Workspace } from '@earendil-works/pi-roam/v1';
import { inputAuthor } from '@earendil-works/pi-roam/v1/harness';
import { SessionAccess } from '@earendil-works/pi-roam/v1/server';
import { AgentConversation, AgentKind, ROOT_MAIN } from '@earendil-works/pi-roam/v1/sessions';
import { callAnswer, owner, testModelProvider, testServer, TEST_MODEL_PROVIDER, thingsStore } from '@earendil-works/pi-roam/v1/testing';
import { kurowireArtifact } from '../../updates/scripts/kurowire.mjs';

const base = resolve(import.meta.dirname, '../..');
await mkdir(join(base, '.check'), { recursive: true });
const temp = await mkdtemp(join(base, '.check/lead-inbox-'));
const socket = await mkdtemp(join(process.env.TMPDIR ?? '/tmp', 'kwn-'));
process.env.TMPDIR = process.env.XDG_RUNTIME_DIR = socket;
process.env.MANOLO_DM_DIR = process.env.MANOLO_DISCORD_DIR = process.env.MANOLO_STATUS_DIR = join(socket, 'off');
process.env.MANOLO_STATUS_V1 = process.env.MANOLO_AUDITOR_V1 = 'disabled';
const component = await kurowireArtifact(base);
const dir = join(temp, component.name), fake = join(temp, 'fake');
let server;
const turnWork = new Set();
const prefix = 'manolo:notice:lead-inbox:';
const legacyPrefix = 'manolo:lead-inbox:';
const assignedTaskStatus = 'manolo:notice:manolo:grid:wake-v1.fixture:lead-inbox:lead-v1-complete:1';
const isProactiveKey = key => key.startsWith(prefix) || key.startsWith(legacyPrefix);
assert.equal(isProactiveKey(assignedTaskStatus), false);
const wakeProbe = callAnswer('bash', { command:'printf wake-fence-probe' });
const wakeHold = join(temp, 'hold-wake-generation');
const useLegacy = join(temp, 'fixture-legacy-key');
const parked = join(temp, 'parked-wake-tool');
const code = (tool, args) => callAnswer('codemode', { code: `return await tools.manolo__kurowire__grid__${tool}(${JSON.stringify(args)})` });
const send = item => code('send_lead_notice', item);
const read = code('read_lead_inbox', {});
const newMain = callAnswer('bash', { command:'printf notice-alternate' });
const item = (name, category) => ({ key: 'fixture-event', category, text: `Synthetic ${name} fixture finding` });
const md = item('MD', 'blocker'), homeOps = item('Home Ops', 'dependency'), brand = item('Personal Brand', 'result');
const spoolGate = join(temp, 'wake-enabled');
const lostReply = join(temp, 'wake-reply-lost');
const readBarrier = join(temp, 'hold-read');
const readArrived = join(temp, 'read-arrived');
const readRelease = join(temp, 'read-release');
const workerUnavailable = join(temp, 'worker-unavailable');
async function until(label, fn) {
  for (let i = 0; i < 300; i++) {
    const result = await fn();
    if (result) return result;
    await delay(65);
  }
  throw Error(`Missing ${label}`);
}
try {
  for (const { path, content } of component.files) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), Buffer.from(content, 'base64'));
  }

  // Preserve the actual durable queue. Inject an unavailable receiver followed
  // by a lost RPC reply after a positive native admission.
  const queuePath = join(dir, 'queue.ts');
  let queueSource = await readFile(queuePath, 'utf8');
  const start = 'return sayIn(at.durable, at.id, asked, ctx, runtime.value.dir, () => {';
  const end = '    });\n\t\t\t\t},\n\t\t\t\tstands:';
  assert.equal(queueSource.split(start).length, 2);
  assert.equal(queueSource.split(end).length, 2);
  queueSource = queueSource.replace(start, () => `const notice = asked.request.startsWith(${JSON.stringify(prefix)});
    if (notice && existsSync(${JSON.stringify(useLegacy)})) asked = { ...asked,
      author: { ...asked.author, name: 'Lead inbox status' },
      request: ${JSON.stringify(legacyPrefix)} + asked.request.slice(${prefix.length}) };
    if (notice && !existsSync(${JSON.stringify(spoolGate)})) return 'busy';
    const result = await sayIn(at.durable, at.id, asked, ctx, runtime.value.dir, () => {`)
    .replace(end, () => `    });
    if (notice && result === 'said' && (!existsSync(${JSON.stringify(lostReply)}) || existsSync(${JSON.stringify(useLegacy)}))) {
      appendFileSync(${JSON.stringify(lostReply)}, asked.request);
      throw Error('Fixture: lost wake admission reply');
    }
    return result;
        },
        stands:`);
  const verifyMain = 'context: async ({mark,report}, ctx) => {';
  assert.equal(queueSource.split(verifyMain).length, 2);
  queueSource = queueSource.replace(verifyMain, () => `${verifyMain}
    if (existsSync(${JSON.stringify(workerUnavailable)}) &&
        readFileSync(${JSON.stringify(workerUnavailable)}, 'utf8') === runtime.value.session)
      throw Error('Fixture: worker pin verification unavailable');`);
  await writeFile(queuePath, `import { existsSync, appendFileSync, readFileSync } from 'node:fs';\n` + queueSource);
  const noticePath = join(dir, 'lead-notice-server.ts');
  const noticeSource = await readFile(noticePath, 'utf8');
  const collected = '          if (out.length === 8) break;';
  const snapshot = '        check(await store.verifyNoticeRead({ pairs: checked.map(pin) }, root));';
  assert.equal(noticeSource.split(snapshot).length, 2);
  assert.equal(noticeSource.split(collected).length, 2);
  const blockRead = (stage, condition) => `
      if (existsSync(${JSON.stringify(readBarrier)}) &&
          readFileSync(${JSON.stringify(readBarrier)}, 'utf8') === '${stage}' && (${condition})) {
        writeFileSync(${JSON.stringify(readArrived)}, '${stage}');
        while (!existsSync(${JSON.stringify(readRelease)}) && !root.abortSignal?.aborted)
          await sleep(20, root);
      }
`;
  await writeFile(noticePath, "import { existsSync, readFileSync, writeFileSync } from 'node:fs';\n" +
    noticeSource.replace(collected, () => blockRead('collected', `rows.some(r => r.text === ${JSON.stringify(homeOps.text)})`) + collected)
      .replace(snapshot, () => blockRead('final-snapshot', 'out.length > 1') + snapshot));
  const workerPath = join(dir, 'worker.ts');
  const worker = await readFile(workerPath, 'utf8');
  assert.equal(worker.split('[noticeLock(host)]').length, 2);
  await writeFile(workerPath, `import { alternateMain } from './fixture-alternate.ts';
    import { defineExtension, hook, ToolTask } from '@earendil-works/pi-roam/v1/worker';
    import { existsSync, writeFileSync } from 'node:fs';
    const parkWakeTool = defineExtension({name:'manolo.kurowire.fixture-park',hooks:[hook(ToolTask,{
      beforeTool(call, api) {
        if (call.name !== 'bash' || call.arguments.command !== 'printf wake-fence-probe' ||
            !existsSync(${JSON.stringify(wakeHold)})) return;
        writeFileSync(${JSON.stringify(parked)}, 'parked');
        return { sleep: { until: api.now() + 3500 } };
      },
    })]});
` + worker.replace('[noticeLock(host)]', '[parkWakeTool, noticeLock(host), alternateMain(host)]'));
  await writeFile(join(dir, 'fixture-alternate.ts'), `
    import { contribute } from '@earendil-works/pi-roam/v1';
    import { conversationKey } from '@earendil-works/pi-roam/v1/harness';
    import { defineExtension, hook, ToolTask } from '@earendil-works/pi-roam/v1/worker';
    import { SessionHarness } from '@earendil-works/pi-roam/v1/worker/harness';
    export function alternateMain(host) {
      let harness;
      contribute(host, 'manolo.kurowire.fixture-alternate', self => { harness = self.registry(SessionHarness); });
      return defineExtension({name:'manolo.kurowire.fixture-alternate-tool', hooks:[hook(ToolTask, {
        afterTool: async (call, result, _api, ctx) => {
          if (call.name !== 'bash' || call.arguments.command !== 'printf notice-alternate') return;
          const alt = await harness.value.durable.commit(tx => tx.createConversation({ownership:{kind:'ownerless'}}), ctx);
          return {...result, output:[{type:'text', text:'Inbox alternate: ' + conversationKey(alt.id)}]};
        },
      })]});
    }`);
  await cp(TEST_MODEL_PROVIDER, fake, { recursive: true });
  const fakeWorker = join(fake, 'worker.ts');
  const fakeSource = await readFile(fakeWorker, 'utf8');
  const marker = 'faux.setResponses([answerOf(script[Math.min(answered, script.length - 1)] ?? "ok")]);';
  assert.equal(fakeSource.split(marker).length, 2);
  await writeFile(fakeWorker, fakeSource.replace(marker, () => `
    const latest = context.messages.findLast(m => m.role==='user');
    const text = JSON.stringify(latest?.content ?? '');
    const done = context.messages.at(-1)?.role === 'toolResult';
    let action;
    if (text.includes('Fixture make alternate')) action = ${JSON.stringify(newMain)};
    else if (text.includes('Fixture ordinary tool') || text.includes('Lead inbox status only.')) action = ${JSON.stringify(wakeProbe)};
    else if (text.includes('Fixture publish')) action = text.includes('conflict') ? script[1] : script[0];
    else if (text.includes('Fixture read')) action = script[0];
    else if (text.includes('Fixture ack')) {
      const args = /Fixture ack ([a-f0-9-]{36}) ([a-f0-9-]{36})/.exec(text);
      action = { ...${JSON.stringify(code('acknowledge_lead_notice', {}))} };
      if (args) action = ${JSON.stringify(code('acknowledge_lead_notice', { id: 'TESTID', receipt: 'TESTRECEIPT' }))};
      if (args) action = JSON.parse(JSON.stringify(action).replace('TESTID', args[1]).replace('TESTRECEIPT', args[2]));
    }
    faux.setResponses([answerOf(done || !action ? 'Fixture done' : action)]);`));
  const { GridKind } = await import(join(dir, 'contract.ts'));
  const { Coordination } = await import(join(dir, 'coordination.ts'));
  const { LeadNoticeOwner, LeadNoticeWorker } = await import(join(dir, 'lead-notices.ts'));
  const { GrantStore } = await import(join(dir, 'coordination-store.ts'));
  const { live, serializeNoticeBoards } = await import(join(dir, 'lead-notice-store.ts'));
  const { KurowireStore } = await import(join(dir, 'store.ts'));
  const { Traces } = await import(join(dir, 'trace-store.ts'));
  const { Queue } = await import(join(dir, 'queue-contract.ts'));
  server = await testServer({ plugins: [dir], shipped: [fake] }, ctx);
  const by = await owner(server, ctx);
  let person = await server.client(by, ctx);
  const { pi } = await thingsStore(server.host, ctx);
  const settings = () => person.get(LeadNoticeOwner, {}, ctx);
  const grants = () => person.get(Coordination, {}, ctx);
  async function board(name) {
    const home = withTicks(await person.get(Workspace, { workspace: pi }, ctx), 'make');
    const { workspace } = await home.makeWorkspace({kind:'pi.coding.project', name, input:{folder:temp, private:true}}, ctx);
    const { thing } = await withTicks(await person.get(Workspace, { workspace }, ctx), 'make').makeThing({kind:GridKind.name, name, input:{}}, ctx);
    return { workspace, thing, grid: withTicks(await person.get(GridKind.contract, { workspace, thing }, ctx), 'edit') };
  }
  async function agent(board, name, script, operator = true) {
    const provider = await testModelProvider(server, {workspace:board.workspace, by, name, script}, ctx);
    return (await board.grid.addAgent({name, operator, model:{provider, model:'faux-1', thinking:'off'}}, ctx)).id;
  }
  let serial = 0;
  const conversation = (session, main = ROOT_MAIN) => person.get(AgentConversation, {session, conversation:main}, ctx);
  const entries = async (session, main) => (await withTicks(await conversation(session, main), 'read').entries({order:'ascending', limit:100}, ctx)).items;
  const turn = (session, text, main) => {
    const work = (async () => {
      const old = await entries(session, main);
      await withTicks(await conversation(session, main), 'send').submit({ parts: [text], to:'agent', whenBusy:'followUp', requestId:`fixture-${++serial}` }, ctx);
      const fresh = await until(`owner turn ${text}`, async () => {
        const rows = (await entries(session, main)).slice(old.length);
        return rows.some(e => JSON.stringify(e.model).includes('Fixture done')) && rows;
      });
      return JSON.stringify(fresh);
    })();
    turnWork.add(work);
    void work.then(() => turnWork.delete(work), () => turnWork.delete(work));
    return work;
  };
  const source = await board('Coordinator');
  const coordinator = await agent(source, 'Coordinator', [read, read]);
  const wrong = await agent(source, 'Wrong recipient', [read, read], false);
  async function route(name, payload) {
    const target = await board(name);
    const operator = await agent(target, name, [send(payload), send({...payload, text:'Different fixture event'})]);
    const grant = {source:source.thing, agent:coordinator, target:target.thing, operator, delegate:true, wake:true, remove:false};
    await (await grants()).setGrant(grant, ctx);
    return { target, operator, grant };
  }
  const m = await route('MD', md), h = await route('Home Ops', homeOps), b = await route('Personal Brand', brand);
  const nonLead = await agent(m.target, 'Other MD operator', [send(md)], true);
  // Exercise the packaged fence directly with fixture-only holds. No model,
  // queue timing, permission changes, or extra grid routes are needed.
  {
    const scope = withAbortSignal(AbortSignal.timeout(6000), ctx);
    const abort = new AbortController();
    const canceledScope = withAbortSignal(abort.signal, scope);
    const [a, bKey, c] = [source.thing, h.target.thing, b.target.thing];
    const release = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const pairEntered = Promise.withResolvers();
    const releasePair = Promise.withResolvers();
    const events = [];
    const failure = new Error('fixture effect threw');
    const first = serializeNoticeBoards([a], scope, async () => {
      events.push('first entered');
      entered.resolve();
      await release.promise;
      events.push('first threw');
      throw failure;
    });
    const failed = assert.rejects(first, error => error === failure);
    let forward, reverse;
    try {
      await entered.promise;
      const contend = (keys, name) => serializeNoticeBoards(keys, scope, async () => {
        events.push(name);
        pairEntered.resolve(name);
        await releasePair.promise;
      });
      forward = contend([a, bKey], 'forward entered');
      reverse = contend([bKey, a], 'reverse entered');
      const canceled = serializeNoticeBoards([bKey, a], canceledScope, async () => { events.push('canceled entered'); });
      const cancellation = assert.rejects(canceled, /fixture waiter canceled/);
      abort.abort(new Error('fixture waiter canceled'));
      await cancellation;
      // Neither overlapping waiter may lock its free half while queued.
      await serializeNoticeBoards([bKey, c], scope, async () => { events.push('disjoint entered'); });
      assert.deepEqual(events, ['first entered', 'disjoint entered']);
      release.resolve();
      const winner = await Promise.race([pairEntered.promise, forward, reverse]);
      // Let the other awakened contender run while the winner still holds both.
      await serializeNoticeBoards([c], scope, async () => {});
      assert.deepEqual(events, ['first entered', 'disjoint entered', 'first threw', winner]);
    } finally {
      release.resolve();
      releasePair.resolve();
      await Promise.allSettled([failed, forward, reverse]);
    }
    await Promise.all([failed, forward, reverse]);
    assert.deepEqual(events.slice(0, 3), ['first entered', 'disjoint entered', 'first threw']);
    assert.deepEqual(events.slice(3).sort(), ['forward entered', 'reverse entered']);
  }
  {
    const scope = withAbortSignal(AbortSignal.timeout(6000), ctx);
    const grid = b.target.thing;
    const boardStore = fn => server.host.root(async root => fn(await root.get(KurowireStore, {}), root), scope);
    const before = await boardStore((store, root) => store.read({ grid }, root));
    const stale = await boardStore((store, root) => store.write({ grid, revision:before.revision + 1,
      board:{ ...before.board, agents:before.board.agents.map(member =>
        member.id === b.operator ? { ...member, brief:'stale write must not land' } : member) } }, root));
    assert.deepEqual(stale, { written:false, elsewhere:[] });
    assert.deepEqual(await boardStore((store, root) => store.read({ grid }, root)), before);
    const brief = 'fresh write after stale board revision';
    await b.target.grid.updateAgent({ id:b.operator, brief }, scope);
    const after = await boardStore((store, root) => store.read({ grid }, root));
    assert.equal(after.revision, before.revision + 1);
    assert.equal(after.board.agents.find(member => member.id === b.operator).brief, brief);
  }
  console.log('PASS packaged board fence: reverse-order contention, cancellation, throw release, disjoint progress, stale native write and fresh follow-up');
  const pair = async route => (await (await settings()).pairs({}, ctx)).find(p => p.target === route.target.thing);
  const consent = async (route, mode) => (await settings()).configure({ ...await pair(route), mode }, ctx);
  const ledger = fn => server.host.root(async root => fn(await root.get(GrantStore, {}), root), ctx);
  const rows = () => ledger((store, root) => store.pairs({}, root));
  const audit = requests => server.host.root(async root => (await (await root.get(Queue, {session:coordinator}))
    .auditSubmission({ conversation: ROOT_MAIN, requests }, root)), ctx);
  const wakeEntries = async () => (await entries(coordinator)).filter(e => inputAuthor(e)?.kind === 'plugin' &&
    JSON.stringify(e.model).includes('Lead inbox status only.'));
  const restart = async () => { server = await server.restart(ctx); person = await server.client(by, ctx); };
  assert.equal((await pair(m)).mode, 'off');
  assert.match(await turn(m.operator, 'Fixture publish off'), /Lead notice access unavailable/);
  assert.deepEqual(await rows(), []);
  const neverConfiguredHome = await pair(h);
  assert.equal(neverConfiguredHome.mode, 'off');
  await consent(m, 'wake'); await consent(h, 'manual'); await consent(b, 'manual');
  assert.match(await turn(nonLead, 'Fixture publish nonlead'), /Lead notice access unavailable/);
  await h.target.grid.updateAgent({ id: h.operator, operator: false }, ctx);
  assert.doesNotMatch(await turn(h.operator, 'Fixture publish demoted'), /persisted/);
  await h.target.grid.updateAgent({ id: h.operator, operator: true }, ctx);
  const alternateGrant = { ...m.grant, agent: wrong };
  await source.grid.updateAgent({ id: wrong, operator: true }, ctx);
  await (await grants()).setGrant(alternateGrant, ctx);
  const alternative = (await (await settings()).pairs({}, ctx)).find(p => p.agent === wrong);
  await assert.rejects((await settings()).configure({ ...alternative, mode:'manual' }, ctx), /Lead notice access unavailable/);
  await (await grants()).setGrant({ ...alternateGrant, remove:true }, ctx);
  assert.match(await turn(wrong, 'Fixture read wrong recipient'), /Lead notice access unavailable/);
  const bypass = await server.client({kind:'worker', session:m.operator}, ctx);
  await assert.rejects((await bypass.get(LeadNoticeWorker, {}, ctx)).send({item:md, nonce:'00000000-0000-0000-0000-000000000000'}, ctx), /Lead notice access unavailable/);
  await bypass.close(ctx);
  for (const [session, probe] of [[m.operator, 'Fixture publish wrong main'], [coordinator, 'Fixture read wrong main']]) {
    const probeMain = await turn(session, 'Fixture make alternate');
    const alt = /Inbox alternate: ([0-9]+)/.exec(probeMain)?.[1];
    assert.ok(alt && alt !== ROOT_MAIN);
    const thing = await server.host.root(async root => (await root.get(SessionAccess, {
      session, callerKey:callerKeyOf({kind:'person', person:by.person}),
    })).answer.value.agentThing, ctx);
    const control = withTicks(await person.get(AgentKind.contract, {thing, workspace:session}, ctx), 'setMain');
    const switchTo = async main => {
      await control.setMain({conversation:main}, ctx);
      await until('exact changed main', () => server.host.root(async root =>
        (await (await root.get(Queue, {session})).context({}, root)).main === main, ctx));
    };
    await switchTo(alt);
    assert.match(await turn(session, probe, alt), /Lead notice access unavailable/);
    await switchTo(ROOT_MAIN);
  }
  await writeFile(workerUnavailable, coordinator);
  const unavailableSend = await turn(m.operator, 'Fixture publish with unavailable worker');
  assert.match(unavailableSend, /worker pin verification unavailable/);
  assert.doesNotMatch(unavailableSend, /persisted|wakeAdmitted/);
  const beforeAvailable = (await rows()).find(p => p.operator === m.operator);
  assert.deepEqual(await ledger((store, root) => store.pending({ generation:beforeAvailable.generation,
    permission:beforeAvailable.permission }, root)), []);
  await rm(workerUnavailable);
  const sent = await turn(m.operator, 'Fixture publish MD');
  assert.match(sent, /persisted/);
  const duplicate = await turn(m.operator, 'Fixture publish MD retry');
  const ids = text => [...new Set(text.match(/[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/g))];
  const mPair = (await rows()).find(p => p.operator === m.operator);
  const mPending = await ledger((store, root) => store.pending({ generation: mPair.generation, permission: mPair.permission }, root));
  assert.equal(mPending.length, 1);
  assert.ok(ids(sent).includes(mPending[0].id) && ids(duplicate).includes(mPending[0].id));
  assert.match(await turn(m.operator, 'Fixture publish conflict'), /event key already used/);
  assert.match(await turn(h.operator, 'Fixture publish Home Ops'), /persisted/);
  assert.match(await turn(b.operator, 'Fixture publish Personal Brand'), /persisted/);
  assert.equal((await wakeEntries()).length, 0);
  await writeFile(workerUnavailable, coordinator);
  await restart();
  const duringDowntime = await ledger((store, root) => store.pending({ generation:mPair.generation,
    permission:mPair.permission }, root));
  assert.deepEqual(duringDowntime.map(r => [r.id, r.phase]), [[mPending[0].id, 'pending']]);
  assert.equal((await wakeEntries()).length, 0);
  await writeFile(wakeHold, 'hold');
  await writeFile(spoolGate, 'available');
  await rm(workerUnavailable);
  await until('one metadata-only wake', async () => (await wakeEntries()).length === 1);
  const exactWake = `${prefix}${mPending[0].id}`;
  assert.equal(await readFile(lostReply, 'utf8'), exactWake);
  const [wake] = await wakeEntries();
  assert.equal(await audit([exactWake]), wake.id);
  assert.equal(await audit([`${legacyPrefix}${mPending[0].id}`]), 0);
  assert.equal(inputAuthor(wake)?.name, 'Cross-grid status');
  assert.doesNotMatch(JSON.stringify(wake), /Synthetic|fixture-event/);
  await until('retained status tool parked', () => readFile(parked).catch(() => undefined));
  const afterWake = (await entries(coordinator)).filter(e => e.id > wake.id);
  assert.ok(afterWake.some(e => e.model?.some(m => m.role === 'assistant' && m.content.some(c => c.type === 'toolCall'))));
  assert.ok(!afterWake.some(e => e.model?.some(m => m.role === 'toolResult')));
  const lockPath = join(dir, 'notice-lock.ts');
  const currentLock = await readFile(lockPath, 'utf8');
  // Exact prior hook bytes; only adapt the export shape in the worker caller.
  const oldLock = await readFile(new URL('./fixtures/canary-667-notice-lock.ts', import.meta.url));
  assert.equal(createHash('sha256').update(oldLock).digest('hex'), 'dc26816a74ff5609fb4a45ad9d315143f53560f0ec0470403984c305a140ec41');
  const currentWorker = await readFile(workerPath, 'utf8');
  const fixtureHooks = '[parkWakeTool, noticeLock(host), alternateMain(host)]';
  assert.equal(currentWorker.split(fixtureHooks).length, 2);
  await server.stop(ctx);
  await writeFile(lockPath, oldLock);
  await writeFile(workerPath, currentWorker.replace(fixtureHooks, '[noticeLock]'));
  await rm(wakeHold);
  await restart();
  // Wake the worker without adding an input. An independent owner submit could
  // mask a failure to resume the retained turn.
  await audit([exactWake]);
  const blocked = await until('667 retained status tool blocked', async () =>
    (await entries(coordinator)).find(e => e.id > wake.id && /Status-only wakeup/.test(JSON.stringify(e.model))));
  assert.ok(blocked.model.some(m => m.role === 'toolResult' && m.toolName === 'bash'));
  await until('retained status settled', async () =>
    (await entries(coordinator)).some(e => e.id > blocked.id && /Fixture done/.test(JSON.stringify(e.model))));
  const ordinary = JSON.parse(await turn(coordinator, 'Fixture ordinary tool'));
  assert.ok(ordinary.some(e => e.model?.some(m => m.role === 'toolResult' &&
    m.toolName === 'bash' && !m.isError && /wake-fence-probe/.test(JSON.stringify(m.content)))));
  assert.deepEqual((await wakeEntries()).map(e => e.id), [wake.id]);
  console.log('PASS retained proactive input: exact 667 hook blocked pending bash; next ordinary owner bash succeeded');
  await server.stop(ctx);
  await writeFile(lockPath, currentLock);
  await writeFile(workerPath, currentWorker);
  await restart();
  const inbox = await turn(coordinator, 'Fixture read inbox');
  for (const event of [md, homeOps, brand]) assert.ok(inbox.includes(event.text), event.text);
  const readItems = JSON.parse(inbox).flatMap(e => e.model ?? []).filter(m => m.role === 'toolResult')
    .flatMap(m => m.content).flatMap(p => [...(p.text ?? '').matchAll(/\{[^{}]*\}/g)].flatMap(([s]) => {
      try { return [JSON.parse(s)]; } catch { return []; }
    }));
  const notice = readItems.find(r => r.text === md.text);
  assert.equal(notice.wakeAdmitted, true);
  assert.ok(notice.receipt);
  assert.equal(readItems.find(r => r.text === homeOps.text).wakeAdmitted, false);
  assert.equal(readItems.find(r => r.text === brand.text).wakeAdmitted, false);
  const wrongToken = '00000000-0000-0000-0000-000000000000';
  assert.match(await turn(coordinator, `Fixture ack ${notice.id} ${wrongToken}`), /Lead notice access unavailable/);
  assert.match(await turn(coordinator, `Fixture ack ${notice.id} ${notice.receipt}`), /acknowledged/);
  assert.match(await turn(coordinator, `Fixture ack ${notice.id} ${notice.receipt}`), /acknowledged/);
  assert.ok(!(await turn(coordinator, 'Fixture read after ack')).includes(md.text));
  assert.equal((await wakeEntries()).length, 1);
  const refuse = /Lead notice access unavailable/;
  const demotion = process.argv.find(arg => arg.startsWith('--demote='))?.split('=')[1];
  for (const [label, board, session] of [['lead', h.target, h.operator], ['coordinator', source, coordinator]]) {
    if (demotion && label !== demotion) continue;
    await writeFile(readBarrier, 'final-snapshot');
    const operatorGrid = withTicks(await person.get(GridKind.contract, {workspace:board.workspace, thing:board.thing}, ctx), 'edit');
    const racingRead = turn(coordinator, `Fixture read during ${label} demotion`);
    try {
      await until(`worker proofs complete before ${label} demotion`, () => readFile(readArrived).catch(() => undefined));
      await operatorGrid.updateAgent({ id:session, operator:false }, ctx);
    } finally { await writeFile(readRelease, 'continue'); }
    const denied = await racingRead;
    assert.ok(!denied.includes(homeOps.text), `${label} demotion must suppress in-flight Home Ops content`);
    assert.match(denied, refuse);
    const deniedSend = await turn(h.operator, `Fixture publish during ${label} demotion`);
    assert.doesNotMatch(deniedSend, /persisted/);
    const home = readItems.find(r => r.text === homeOps.text);
    assert.match(await turn(coordinator, `Fixture ack ${home.id} ${home.receipt}`), refuse);
    await operatorGrid.updateAgent({ id:session, operator:true }, ctx);
    await rm(readBarrier); await rm(readArrived); await rm(readRelease);
    assert.ok((await turn(coordinator, `Fixture read after ${label} restoration`)).includes(homeOps.text));
  }
  if (demotion) assert.ok(['lead', 'coordinator'].includes(demotion));
  const save = async (setting, mode) => (await settings()).configure({ ...setting, mode }, ctx);
  const activeRows = async () => (await rows()).filter(p => live(p, p.permission));
  const homeNotice = readItems.find(r => r.text === homeOps.text);
  const old = await pair(h);
  const oldHomePair = (await activeRows()).find(p => p.operator === h.operator);
  const oldHomePin = { generation:oldHomePair.generation, permission:oldHomePair.permission };
  await writeFile(readBarrier, 'collected');
  const reading = turn(coordinator, 'Fixture read with concurrent revoke');
  try {
    await until('first permission rows collected', () => readFile(readArrived).catch(() => undefined));
    await save(old, 'off');
  } finally { await writeFile(readRelease, 'continue'); }
  const interruptedRead = await reading;
  assert.ok(!interruptedRead.includes(homeOps.text), 'retired content must not leave the in-flight read');
  assert.match(interruptedRead, refuse, 'one retired contributing pair denies the entire reply');
  const revoked = await pair(h);
  assert.equal(revoked.mode, 'off');
  // Regression: the token from before this route's first opt-in must not
  // come back after revocation, even though both views display 'off'.
  await assert.rejects(save(neverConfiguredHome, 'wake'), refuse,
    'never-configured token must not authorize wake after revocation');
  assert.notEqual(revoked.expected, neverConfiguredHome.expected);
  await assert.rejects(save(old, 'manual'), refuse);
  await assert.rejects(save(old, 'off'), refuse, 'duplicate revoke with old revision');
  await assert.rejects(ledger((store, root) => store.read({ ...oldHomePin, limit:8 }, root)), refuse);
  const retired = (await rows()).find(p => p.operator === h.operator);
  assert.equal(retired.expires, 0);
  assert.equal(retired.origin, '');
  assert.equal(retired.destination, '');
  assert.equal(retired.wake, false);
  await assert.rejects(ledger((store, root) => store.persist({ generation:retired.generation,
    permission:retired.permission, item:homeOps }, root)), refuse, 'off revision is not a delivery permission');
  assert.match(await turn(h.operator, 'Fixture publish after off'), refuse);
  assert.match(await turn(coordinator, `Fixture ack ${homeNotice.id} ${homeNotice.receipt}`), refuse);
  assert.ok(!(await turn(coordinator, 'Fixture read with Home Ops revoked')).includes(homeOps.text));
  await restart();
  assert.deepEqual(await pair(h), revoked);
  await assert.rejects(save(neverConfiguredHome, 'wake'), refuse);
  await assert.rejects(save(old, 'manual'), refuse);
  // A fresh revision permits precisely one competing update. Even a retry
  // of the winner's exact request needs a newly fetched revision.
  const sameToken = await settings();
  const competitors = await Promise.allSettled(['manual', 'wake'].map(mode =>
    sameToken.configure({ ...revoked, mode }, ctx)));
  assert.equal(competitors.filter(r => r.status === 'fulfilled').length, 1);
  assert.match(competitors.find(r => r.status === 'rejected').reason.message, refuse);
  const mode = competitors[0].status === 'fulfilled' ? 'manual' : 'wake';
  assert.equal((await pair(h)).mode, mode);
  await assert.rejects(save(revoked, mode), refuse);
  assert.match(await turn(coordinator, `Fixture ack ${homeNotice.id} ${homeNotice.receipt}`), refuse);
  // Choose manual on a new revision before sending; regardless of race order
  // the real three-Lead fixture still has exactly one metadata wake.
  await consent(h, 'manual');
  const resent = await turn(h.operator, 'Fixture publish after new consent');
  assert.match(resent, /persisted/);
  assert.ok(!ids(resent).includes(homeNotice.id), 'fresh consent must not reuse a retired event ID');
  await rm(readArrived);
  await rm(readRelease);
  await writeFile(readBarrier, 'final-snapshot');
  const finalRead = turn(coordinator, 'Fixture read with revoke after worker proofs');
  try {
    await until('all worker proofs complete before final snapshot', () => readFile(readArrived).catch(() => undefined));
    await consent(h, 'off');
  } finally { await writeFile(readRelease, 'continue'); }
  const deniedAtSnapshot = await finalRead;
  assert.match(deniedAtSnapshot, refuse, 'snapshot must fail after a revoke following all worker proofs');
  assert.ok(!deniedAtSnapshot.includes(homeOps.text));
  const bSetting = await pair(b);
  await (await grants()).setGrant(b.grant, ctx);
  const bReplaced = await pair(b);
  assert.equal(bReplaced.mode, 'off');
  assert.notEqual(bReplaced.expected, bSetting.expected);
  await assert.rejects(save(bSetting, 'manual'), refuse);
  await (await grants()).setGrant({...b.grant, remove:true}, ctx);
  const before = await server.host.root(async root => (await root.get(Traces, {})).pending.all.page({}, 64, root), ctx);
  assert.equal(before.items.length, 0);
  // Recreate pre-correction admission in this synthetic workspace only. The
  // runtime must recover that exact old key, never issue the replacement key,
  // and still block the original author label under the corrected hook.
  const mdPin = { generation:mPair.generation, permission:mPair.permission };
  const persistMD = key => ledger((store, root) => store.persist({ ...mdPin, item: { ...md, key } }, root));
  const phaseOf = async id => (await ledger((store, root) => store.read({ ...mdPin, limit:8 }, root)))
    .find(row => row.id === id)?.phase;
  await writeFile(useLegacy, 'legacy');
  const prior = await persistMD('legacy-admitted');
  const oldKey = `${legacyPrefix}${prior.id}`;
  await until('legacy wake positively recovered', async () => await phaseOf(prior.id) === 'admitted');
  assert.equal(await readFile(lostReply, 'utf8'), exactWake + oldKey);
  await rm(useLegacy);
  const legacyEntry = await audit([oldKey]);
  assert.ok(legacyEntry > 0);
  assert.equal(await audit([`${prefix}${prior.id}`]), 0);
  assert.equal(inputAuthor((await entries(coordinator)).find(e => e.id === legacyEntry))?.name, 'Lead inbox status');
  await until('legacy status tool blocked by current hook', async () => (await entries(coordinator))
    .some(e => e.id > legacyEntry && /Status-only wakeup/.test(JSON.stringify(e.model))));
  await until('legacy status settled', async () => (await entries(coordinator))
    .some(e => e.id > legacyEntry && /Fixture done/.test(JSON.stringify(e.model))));

  // A historical claim without a corresponding queue input stays manual.
  // First gate the receiver, then persist and claim without a submission.
  await writeFile(workerUnavailable, coordinator);
  const missing = await persistMD('legacy-unproven');
  assert.equal((await ledger((store, root) => store.phase({ ...mdPin, id:missing.id, op:'claim' }, root)))?.phase, 'claiming');
  await restart();
  await rm(workerUnavailable);
  await until('unproven claim retired from wake retries', async () => await phaseOf(missing.id) === 'uncertain');
  assert.equal(await audit([`${prefix}${missing.id}`, `${legacyPrefix}${missing.id}`]), 0);
  await restart();
  assert.deepEqual((await wakeEntries()).map(e => e.id), [wake.id, legacyEntry]);
  assert.equal(await audit([`${prefix}${prior.id}`]), 0);
  assert.equal(await phaseOf(missing.id), 'uncertain');
  console.log('PASS legacy author and exact key recovery, no replay of admitted or unproven claims');
  await consent(m, 'off');
  assert.deepEqual(await activeRows(), []);
  assert.equal((await rows()).length, 2);
  // Simulate older artifact activation without the inbox service. This does
  // not simulate installer rollback, a signed release, or storage restoration.
  const coordinationPath = join(dir, 'coordination-server.ts');
  const extension = await readFile(coordinationPath, 'utf8');
  // Disable exactly the new service while retaining the same store. This
  // is a service rollback/re-enable, not the managed installer path.
  const startService = extension.indexOf('  serveLeadNotices(host,');
  const endService = extension.indexOf('  if (process.env.MANOLO_AUDITOR_V1', startService);
  assert.ok(startService >= 0 && endService > startService);
  await server.stop(ctx);
  await writeFile(coordinationPath, extension.slice(0, startService) + extension.slice(endService));
  await restart();
  await assert.rejects(async () => {
    const deadline = withAbortSignal(AbortSignal.timeout(1200), ctx);
    return (await person.get(LeadNoticeOwner, {}, deadline)).pairs({}, deadline);
  });
  await server.stop(ctx);
  await writeFile(coordinationPath, extension);
  await restart();
  assert.deepEqual(await activeRows(), []);
  await assert.rejects(save(neverConfiguredHome, 'wake'), refuse);
  assert.match(await turn(m.operator, 'Fixture publish after rollback'), /Lead notice access unavailable/);
  assert.equal((await wakeEntries()).length, 2);
  console.log('PASS stale settings CAS, revoke during read, both endpoint demotions with healthy restoration, and unavailable worker refusals. MD: default off, exact dedup, offline wake, lost reply recovery, exact explicit ack; Home Ops: manual, no wake, explicit revoke; Personal Brand: manual, no wake, route removal; no task trace; no revoked access after capability return');
} finally {
  await Promise.allSettled([...turnWork]);
  await server?.close(ctx);
  await rm(socket, {recursive:true, force:true});
  await rm(temp, {recursive:true, force:true});
}
