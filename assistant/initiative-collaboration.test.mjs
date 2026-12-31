import { participation } from './initiative-collaboration-policy.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { SessionAccess } from '@earendil-works/pi-roam/v1/server';
import { AgentConversation, AgentKind, ROOT_MAIN } from '@earendil-works/pi-roam/v1/sessions';
import { callerKeyOf, ToolResultEntry } from '@earendil-works/pi-roam/v1';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { BACKGROUND_CONTEXT as ctx, Workspace, withTicks } from '@earendil-works/pi-roam/v1';
import {
  testServer,
  TEST_MODEL_PROVIDER,
  owner,
  thingsStore,
  person,
  callAnswer,
  testModelProvider,
} from '@earendil-works/pi-roam/v1/testing';
import { kurowireArtifact } from '../updates/scripts/kurowire.mjs';
import { createScopedPair, installScopedFixture } from './initiative-collaboration.mjs';

async function policies() {
  const event = {
    id: 'native',
    kind: 'message',
    current: true,
    group: true,
    author: 'owner',
    audience: 'family',
    parent: null,
    quiet: true,
  };
  const member = { id: 'lead', audience: 'family', read: true, send: true, mode: 'decide' };
  let calls = 0;
  const decide = async (hints) => {
    calls++;
    assert.deepEqual(hints, { mention: true, reply: false });
    return 'reply';
  };
  const choose = (patch = {}, mode = 'decide', extra = {}) =>
    participation({
      fresh: true,
      event: { ...event, ...patch },
      participants: [{ ...member, mode }],
      decide,
      ...extra,
    });
  const mention = { mention: member.id };
  for (const mode of ['always', 'disabled', 'listen-only', 'mention', 'direct-reply', 'decide'])
    assert.deepEqual(await choose({}, mode), []);
  for (const patch of [
    { current: false },
    { privateTo: 'lead' },
    { privateTo: 'different' },
    { parent: 'earlier' },
    { author: member.id },
    { audience: 'other' },
    { kind: 'notice' },
  ])
    assert.deepEqual(await choose({ ...mention, ...patch }), []);
  for (const mode of ['disabled', 'listen-only', 'unknown'])
    assert.deepEqual(await choose(mention, mode), []);
  assert.deepEqual(await choose(mention, 'decide', { fresh: false }), []);
  assert.equal(calls, 0);
  const reply = [{ participant: 'lead', action: 'reply' }];
  assert.deepEqual(await choose(mention), reply);
  assert.equal(calls, 1);
  assert.deepEqual(await choose(mention, 'mention'), reply);
  assert.deepEqual(await choose({ quiet: false, directReply: 'lead' }, 'direct-reply'), reply);
  assert.deepEqual(await choose(mention, 'decide', { decide: async () => 'request-help' }), []);
  assert.deepEqual(await choose(mention, 'decide', { decide: async () => 'grant' }), []);
  const peers = [member, { ...member, id: 'peer' }];
  let considered = 0;
  assert.deepEqual(
    await choose({ quiet: false }, 'decide', {
      participants: peers,
      decide: async () => {
        considered++;
        return 'ignore';
      },
    }),
    [],
  );
  assert.equal(considered, 1);
  console.log(
    'PASS quiet until mentioned, listen/direct/self/loop filters, audience and single bounded decision',
  );
}
async function until(fn) {
  for (let i = 0; i < 200; i++) {
    if (await fn()) return;
    await delay(100);
  }
  assert.fail('Expected durable evidence');
}

async function check(denial) {
  if (!denial) await policies();
  const mask = process.umask(0o077);
  const saved = new Map(
    ['TMPDIR', 'MANOLO_STATUS_V1', 'MANOLO_STATUS_DIR', 'MANOLO_DM_DIR', 'MANOLO_DISCORD_DIR'].map((key) => [
      key,
      process.env[key],
    ]),
  );
  const base = join(import.meta.dirname, '..');
  await mkdir(join(base, '.check'), { recursive: true });
  const temp = await mkdtemp(join(base, '.check/collab-'));
  process.env.TMPDIR = temp;
  process.env.MANOLO_STATUS_V1 = 'disabled';
  for (const key of ['MANOLO_STATUS_DIR', 'MANOLO_DM_DIR', 'MANOLO_DISCORD_DIR']) {
    process.env[key] = join(temp, key);
    await mkdir(process.env[key]);
  }
  let server, pair;
  try {
    const component = await kurowireArtifact(base),
      dir = join(temp, component.name);
    for (const { path, content } of component.files) {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), Buffer.from(content, 'base64'), { flag: 'wx' });
    }
    await installScopedFixture(dir);
    server = await testServer({ plugins: [dir, TEST_MODEL_PROVIDER] }, ctx);
    const by = await owner(server, ctx);
    let client = await server.client(by, ctx);
    const store = await thingsStore(server.host, ctx);
    const root = withTicks(await client.get(Workspace, { workspace: store.pi }, ctx), 'make');
    const { workspace } = await root.makeWorkspace(
      { kind: 'pi.coding.project', name: 'Private demo', input: { folder: temp, private: true } },
      ctx,
    );
    const refs = Object.freeze({
      home: 'one',
      binding: 'dm',
      generation: 'gen',
      audience: 'personal',
      thread: 'one',
      event: 'ev',
      initiative: 'opaque',
    });
    let task,
      result,
      permitted = false;
    // Stand-in only for #300's private server API. No second durable state or inbox.

    const home = {
      async readWork(r) {
        assert.deepEqual(r, refs);
        if (task && !(await pair.verifyTask(r, task))) return null;
        return permitted ? { operation: 'vpn.read', task } : null;
      },
      async linkTask(r, t) {
        if (task || !(await pair.verifyTask(r, t))) return false;
        task = t;
        return true;
      },
      async recordOutcome(r, code, evidence) {
        if (!(await pair.verifyOutcome(r, task, code, evidence)) || result) return false;
        result = { code, evidence };
        return true;
      },
    };
    const entered = Promise.withResolvers(),
      release = Promise.withResolvers();
    const barrier = async () => {
      entered.resolve();
      await release.promise;
    };
    pair = await createScopedPair({
      server,
      dir,
      workspace,
      by,
      client,
      home,
      observation: 'vpn.down',
      exerciseDenials: !denial,
      barrier,
    });
    const { grant, counts } = pair.harness;
    const { Coordination } = await import(join(dir, 'coordination.ts'));
    const { GridKind } = await import(join(dir, 'contract.ts'));
    const { Queue } = await import(join(dir, 'queue-contract.ts'));
    const { Scoped } = await import(join(dir, 'test-scoped.ts'));
    const grid = async (thing) =>
      withTicks(await client.get(GridKind.contract, { thing, workspace }, ctx), 'edit');
    const history = async (session) => {
      const feed = withTicks(
        await client.get(AgentConversation, { session, conversation: ROOT_MAIN }, ctx),
        'read',
      );
      return (await feed.entries({ limit: 50, order: 'ascending' }, ctx)).items;
    };
    await assert.rejects(client.get(Scoped, {}, ctx));
    await assert.rejects(pair.run(refs));
    permitted = true;
    await (await grid(grant.target)).setSettings({ frozen: true }, ctx);
    await assert.rejects(pair.run(refs));
    await (await grid(grant.target)).setSettings({ frozen: false }, ctx);
    await assert.rejects(pair.run({ ...refs, operation: 'vpn.write' }));
    assert.equal((await Promise.all([pair.afterAck(refs), pair.run(refs)])).filter(Boolean).length, 1);
    await Promise.race([
      entered.promise,
      delay(20000, undefined, { ref: false }).then(() => assert.fail('No observation')),
    ]);
    assert.equal(await pair.run(refs), false);
    assert.equal(await pair.reconcile(refs), null);
    assert.equal(result, undefined);
    assert.deepEqual(counts(), { delegations: 1, observations: 0 });
    if (denial === 'work') permitted = false;
    if (denial === 'grant') {
      const control = await client.get(Coordination, {}, ctx);
      await control.setGrant({ ...grant, remove: true }, ctx);
      await control.setGrant(grant, ctx); // same route, different generation
    }
    if (denial === 'mixed') {
      // Inject a pending steer after initial authorization but before disclosure.
      await server.host.root(async (root) => {
        const queue = await root.get(Queue, { session: grant.operator });
        assert.equal(
          await queue.say(
            {
              request: 'mixed',
              text: 'foreign input',
              alone: false,
              since: null,
              wakes: false,
              author: { kind: 'plugin', plugin: 'manolo.kurowire', name: 'Test' },
            },
            root,
          ),
          'said',
        );
      }, ctx);
    }
    release.resolve();
    await until(async () =>
      (await history(grant.operator)).some((e) =>
        e.model?.some((m) => m.role === 'assistant' && m.stopReason === 'stop'),
      ),
    );
    if (denial) {
      const transcript = JSON.stringify(await history(grant.operator));
      if (denial === 'mixed') assert.match(transcript, /foreign input/);
      assert.doesNotMatch(transcript, /vpn\.down/);
      assert.deepEqual(counts(), { delegations: 1, observations: 0 });
      await assert.rejects(pair.reconcile(refs));
      assert.equal(result, undefined);
      const agentBeforeReplay = await history(grant.agent);
      permitted = true;
      // Even if authorization returns, no denial path admits a second turn.
      try {
        assert.equal(await pair.run(refs), false);
      } catch (error) {
        assert.equal(error.message, 'Diagnostic unavailable');
      }
      assert.deepEqual(counts(), { delegations: 1, observations: 0 });
      assert.deepEqual(await history(grant.agent), agentBeforeReplay);
      console.log(`PASS delayed ${denial} denial before observation and publication`);
      return;
    }
    // Reopen before publishing a result; the only recovery operation is readback.
    ({ server, client } = await pair.harness.restart());
    assert.equal(await pair.awaitOutcome(refs), 'vpn.down');
    assert.equal(await pair.run(refs), false);
    assert.equal(await pair.reconcile(refs), null);
    assert.deepEqual(counts(), { delegations: 1, observations: 1 });
    const agentHistory = await history(grant.agent),
      targetHistory = await history(grant.operator);
    const results = agentHistory.filter((e) => ToolResultEntry.is(e)).map((e) => e.model[0]);
    assert.equal(results.filter((m) => m.toolName === 'vpn_delegate' && !m.isError).length, 1);
    for (const tool of ['write', 'codemode', 'vpn_delegate'])
      assert.ok(results.some((m) => m.toolName === tool && m.isError));
    assert.equal(targetHistory.filter((e) => ToolResultEntry.is(e)).length, 1);
    assert.match(JSON.stringify(targetHistory), /Private notes: vpn.ok/);
    assert.doesNotMatch(JSON.stringify(agentHistory), /Private notes|vpn.down/);
    const verify = () => pair.verifyOutcome(refs, task, result.code, result.evidence);
    assert.equal(await verify(), true);
    assert.equal(await pair.verifyOutcome(refs, task, 'vpn.ok', result.evidence), false);
    for (const field of Object.keys(result.evidence))
      assert.equal(
        await pair.verifyOutcome(refs, task, result.code, { ...result.evidence, [field]: 'fake' }),
        false,
      );
    assert.equal(
      await pair.verifyOutcome(refs, task, result.code, {
        ...result.evidence,
        answer: result.evidence.answer + 1,
      }),
      false,
    );
    for (const field of Object.keys(task))
      assert.equal(await pair.verifyTask(refs, { ...task, [field]: 'other' }), false);
    for (const field of Object.keys(refs)) await assert.rejects(pair.run({ ...refs, [field]: 'other' }));
    console.log(
      'PASS one native delegated observation, fenced tools, delayed settlement and exact receipts after restart',
    );
    const stranger = await person(server, { name: 'Group observer' }, ctx);
    const other = await server.client(stranger, ctx);
    await assert.rejects(
      other.get(AgentConversation, { session: grant.operator, conversation: ROOT_MAIN }, ctx),
    );
    // A normal grid's worker does not inherit either test capability.
    const project = withTicks(await client.get(Workspace, { workspace }, ctx), 'make');
    const { thing } = await project.makeThing({ kind: GridKind.name, name: 'Personal', input: {} }, ctx);
    const provider = await testModelProvider(
      server,
      { workspace, by, name: 'Web', script: [callAnswer('vpn_observe', {}), 'Web only'] },
      ctx,
    );
    const { id: web } = await (
      await grid(thing)
    ).addAgent({ name: 'Ordinary', model: { provider, model: 'faux-1', thinking: 'off' } }, ctx);
    const say = (session, request, text, alone) =>
      server.host.root(async (root) => {
        const queue = await root.get(Queue, { session });
        assert.equal(
          await queue.say(
            {
              request,
              text,
              alone,
              since: null,
              wakes: false,
              author: { kind: 'plugin', plugin: 'manolo.kurowire', name: 'Test' },
            },
            root,
          ),
          'said',
        );
      }, ctx);
    await say(web, 'unrelated', 'Web sentinel', true);
    await until(async () => JSON.stringify(await history(web)).includes('Web only'));
    assert.ok((await history(web)).some((e) => ToolResultEntry.is(e) && e.model[0].isError));
    assert.doesNotMatch(JSON.stringify(await history(web)), /vpn.down|Private notes/);
    assert.doesNotMatch(JSON.stringify([agentHistory, targetHistory]), /Web sentinel/);
    console.log(
      'PASS unrelated session has no scoped tool or outcome; participant cannot read private native session',
    );
    const access = await server.host.root(
      async (root) =>
        (await root.get(SessionAccess, { session: grant.operator, callerKey: callerKeyOf(by) })).answer.value
          .agentThing,
      ctx,
    );
    const settings = withTicks(
      await client.get(AgentKind.contract, { thing: access, workspace: grant.operator }, ctx),
      'setMain',
    );
    await settings.setMain({ conversation: '2' }, ctx);
    await until(async () => !(await verify()));
    await assert.rejects(pair.reconcile(refs));
    await settings.setMain({ conversation: ROOT_MAIN }, ctx);
    await until(verify);
    await (await grid(grant.source)).setSettings({ frozen: true }, ctx);
    assert.equal(await verify(), false);
    await (await grid(grant.source)).setSettings({ frozen: false }, ctx);
    permitted = false;
    await assert.rejects(pair.reconcile(refs));
    permitted = true;
    const control = await client.get(Coordination, {}, ctx);
    await control.setGrant({ ...grant, remove: true }, ctx);
    assert.equal(await verify(), false);
    await control.setGrant(grant, ctx);
    assert.equal(await verify(), false);
    await assert.rejects(pair.run(refs));
    console.log(
      'PASS switched main, frozen route, stale work and revoked/replaced grant withhold private evidence',
    );
  } finally {
    pair?.beforeClose();
    await server?.close(ctx);
    await rm(temp, { recursive: true, force: true });
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    process.umask(mask);
  }
}
if (import.meta.main) {
  for (const denial of ['mixed', 'work', 'grant']) await check(denial);
  await check();
}
