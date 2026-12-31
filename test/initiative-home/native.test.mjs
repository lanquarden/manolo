// Standalone native receipt fixture for #300. Scope is deliberately narrow:
// it demonstrates that a disposable real testServer/testHarness session yields
// genuine completed Durable submission receipts, that the home index re-reads
// and matches exact numeric entry/answer IDs, request IDs, session/conversation
// and plugin-authored input entries, and that no prompt/answer text enters the
// index. It does NOT prove the sealed DM channel's seal/sole-admission policy,
// the Kurowire delegation root/target binding, or that the outcome code came
// from a fixed observation tool result. Those remain the #301/#302 integration
// gate; the typed code here is the fixture's expected standalone observation.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { accessSync, constants, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual as same } from 'node:util';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/pi-roam/v1';
import {
  TEST_MODEL_PROVIDER,
  owner,
  testHarness,
  testServer,
} from '@earendil-works/pi-roam/v1/testing';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { initiativeHome } from './index.mjs';

const ROOT_MAIN = '1';

// Pi Roam's unrelated built-in relay/SSH sockets still bind under TMPDIR and
// cannot use XDG_RUNTIME_DIR short links. Prefer a short trusted base so an
// ambient long worktree TMPDIR cannot make those sockets exceed the OS path
// limit; normal CI/short TMPDIR stays first.
function shortTrustedTemp() {
  const candidates = [tmpdir(), '/dev/shm', '/tmp', '/var/tmp'];
  const tried = new Set();
  for (const base of candidates) {
    let real;
    try {
      real = realpathSync(base);
      if (real.length > 32 || tried.has(real)) continue;
      tried.add(real);
      const stat = statSync(real);
      const othersWrite = (stat.mode & 0o002) !== 0;
      const stickyRoot = (stat.mode & 0o1000) !== 0 && stat.uid === 0;
      if (othersWrite && !stickyRoot) continue;
      accessSync(real, constants.W_OK | constants.X_OK);
      return mkdtempSync(join(real, 'in-'));
    } catch {}
  }
  return mkdtempSync(join(tmpdir(), 'in-'));
}

test('real Durable receipts prove exact standalone native/evidence IDs (narrow scope)', async t => {
  process.umask(0o077);
  const dir = shortTrustedTemp();
  const envKeys = [
    'TMPDIR', 'HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME',
    'XDG_RUNTIME_DIR', 'MANOLO_DM_DIR', 'MANOLO_DISCORD_DIR', 'MANOLO_STATUS_DIR', 'MANOLO_STATUS_V1',
  ];
  const savedEnv = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
  const isolated = join(dir, 'env');
  const runtime = join(dir, 'r');
  mkdirSync(isolated, { mode: 0o700 });
  mkdirSync(runtime, { mode: 0o700 });
  process.env.TMPDIR = dir;
  process.env.HOME = isolated;
  process.env.XDG_CONFIG_HOME = join(isolated, 'config');
  process.env.XDG_DATA_HOME = join(isolated, 'data');
  process.env.XDG_STATE_HOME = join(isolated, 'state');
  process.env.XDG_CACHE_HOME = join(isolated, 'cache');
  process.env.XDG_RUNTIME_DIR = runtime;
  process.env.MANOLO_DM_DIR = join(isolated, 'no-dm');
  process.env.MANOLO_DISCORD_DIR = join(isolated, 'no-discord');
  process.env.MANOLO_STATUS_DIR = join(isolated, 'no-status');
  process.env.MANOLO_STATUS_V1 = 'disabled';
  t.after(() => {
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    rmSync(dir, { recursive: true, force: true });
  });

  let server, channelHarness, analystHarness, home;
  t.after(async () => {
    home?.close();
    await analystHarness?.close(ctx).catch(() => {});
    await channelHarness?.close(ctx).catch(() => {});
    await server?.close(ctx).catch(() => {});
  });

  server = await testServer({ plugins: [TEST_MODEL_PROVIDER] }, ctx);
  const by = await owner(server, ctx);
  assert.equal(by.kind, 'person');
  channelHarness = await testHarness(server, { plugins: [] }, ctx);
  analystHarness = await testHarness(server, { plugins: [] }, ctx);
  assert.notEqual(channelHarness.session, analystHarness.session);

  channelHarness.respond([fauxAssistantMessage('Received; checking availability')]);
  analystHarness.respond([fauxAssistantMessage('Synthetic read-only observation complete')]);

  const origin = {
    home: 'home-a',
    binding: 'binding-a',
    generation: 'generation-1',
    audience: 'audience-a',
    thread: 'thread-a',
    event: 'event-a',
  };
  const channelAuthor = { kind: 'plugin', plugin: 'pi.test-model-provider', name: 'Channel fixture author' };
  const channelRequestId = `personal-dm:${origin.event}`;
  const channelOpen = await channelHarness.harness(ctx);
  const channelSubmission = await channelOpen.submit(undefined, {
    text: 'Please check my VPN.',
    requestId: channelRequestId,
    author: channelAuthor,
  }, ctx);
  const channelReceipt = await (await channelOpen.durable.submission(channelSubmission, ctx)).wait(ctx);
  assert.equal(channelReceipt.status, 'done');
  assert.equal(channelReceipt.requestId, channelRequestId);
  assert.equal(Number.isSafeInteger(channelReceipt.entry), true);
  assert.equal(Number.isSafeInteger(channelReceipt.answer), true);
  assert.ok(channelReceipt.answer > channelReceipt.entry);

  async function currentSubmission(harness, id) {
    const open = await harness.harness(ctx);
    const handle = await open.durable.submission(id, ctx);
    const receipt = handle ? await handle.wait(ctx) : null;
    if (!receipt) return { receipt: null, entries: [] };
    const root = await open.durable.root(ctx);
    const page = await root.entries({}, 100, undefined, ctx);
    return { receipt, entries: page.items };
  }

  const native = {
    session: channelHarness.session,
    conversation: ROOT_MAIN,
    requestId: channelRequestId,
    entry: channelReceipt.entry,
    answer: channelReceipt.answer,
  };
  const generation = 'grant-generation-1';
  const verified = { grant: true, outcome: true };
  let expectedInit = null;
  let task = null;
  let evidence = null;
  const witnessCalls = [];
  const dbPath = join(dir, 'home.sqlite');
  const openHome = () =>
    initiativeHome({
      home: origin.home,
      db: dbPath,
      authorize: async (refs, context) => {
        if (!verified.grant || context.home !== origin.home || refs.home !== origin.home) return false;
        if (refs.initiative === undefined) return same(refs, origin);
        return expectedInit !== null && same(refs, { ...origin, initiative: expectedInit });
      },
      authorizeOwner: async (viewer, _initiative, scopeHome) =>
        verified.grant && viewer === 'owner-a' && scopeHome === origin.home,
      verifyNative: async (refs, value) => {
        if (!verified.grant || value.session !== channelHarness.session || value.conversation !== ROOT_MAIN)
          return false;
        const { receipt, entries } = await currentSubmission(channelHarness, channelReceipt.id);
        if (receipt?.type !== 'input' || receipt.status !== 'done') return false;
        if (receipt.requestId !== value.requestId || receipt.entry !== value.entry || receipt.answer !== value.answer)
          return false;
        if (!(value.answer > value.entry)) return false;
        const input = entries.find(entry => entry.id === value.entry);
        const answer = entries.find(entry => entry.id === value.answer);
        const inputs = entries.filter(entry => entry.kind === 'pi.harness.input');
        return same(input?.data?.author, channelAuthor) &&
          inputs.length === 1 &&
          answer?.kind === 'pi.assistant';
      },
      verifyTask: async (refs, value) => {
        if (!verified.grant || !task) return false;
        return same(value, task);
      },
      verifyOutcome: async (refs, linkedTask, code, value) => {
        if (!verified.grant || !verified.outcome || !task || !evidence) return false;
        if (!same(linkedTask, task) || !same(value, evidence) || code !== 'vpn.down') return false;
        if (value.session !== analystHarness.session || value.conversation !== ROOT_MAIN) return false;
        const { receipt, entries } = await currentSubmission(analystHarness, analystSubmission);
        if (receipt?.type !== 'input' || receipt.status !== 'done') return false;
        if (receipt.requestId !== value.requestId || receipt.entry !== value.entry || receipt.answer !== value.answer)
          return false;
        const input = entries.find(entry => entry.id === value.entry);
        const answer = entries.find(entry => entry.id === value.answer);
        return same(input?.data?.author, analystAuthor) && answer?.kind === 'pi.assistant';
      },
      verifySettlement: function verifySettlement(refs, phase, state, code) {
        witnessCalls.push({ phase, state, code, argc: arguments.length });
        if (phase === 'ack') return arguments.length === 3 && code === undefined && state === 'sent';
        return arguments.length === 4 && phase === 'result' && state === 'sent' && code === 'vpn.down';
      },
    });

  home = openHome();
  const claimed = await home.claimOrigin(origin);
  expectedInit = claimed.initiative;
  const refs = { home: origin.home, binding: origin.binding, generation: origin.generation,
    audience: origin.audience, thread: origin.thread, event: origin.event, initiative: claimed.initiative };

  // Build the #302-shaped task and evidence for this exact canonical refs tuple.
  const slug = createHash('sha256').update(JSON.stringify(refs)).digest('hex');
  task = {
    grid: 'thing-b',
    request: `manolo:grid:${generation}:${slug}`,
    session: analystHarness.session,
    conversation: ROOT_MAIN,
    generation,
  };
  const analystAuthor = { kind: 'plugin', plugin: 'pi.test-model-provider', name: 'Observation fixture author' };
  const analystOpen = await analystHarness.harness(ctx);
  const analystSubmission = await analystOpen.submit(undefined, {
    text: 'Read-only synthetic observation.',
    requestId: task.request,
    author: analystAuthor,
  }, ctx);
  const analystReceipt = await (await analystOpen.durable.submission(analystSubmission, ctx)).wait(ctx);
  assert.equal(analystReceipt.status, 'done');
  assert.equal(analystReceipt.requestId, task.request);
  assert.ok(analystReceipt.answer > analystReceipt.entry);
  evidence = {
    session: analystHarness.session,
    conversation: ROOT_MAIN,
    requestId: task.request,
    entry: analystReceipt.entry,
    answer: analystReceipt.answer,
  };

  // Tampered native refs never verify against the real completed receipt.
  for (const bad of [
    { ...native, entry: native.entry + 1 },
    { ...native, answer: native.answer + 1 },
    { ...native, requestId: 'another-request' },
    { ...native, conversation: '2' },
    { ...native, session: analystHarness.session },
  ]) {
    assert.equal(await home.linkNative(refs, bad), false);
  }
  assert.equal(await home.linkNative(refs, native), true);
  assert.equal(await home.claimDelivery(refs, 'ack'), true);
  assert.equal(await home.settleDelivery(refs, 'ack', 'sent'), true);
  assert.equal(await home.reserveWork(refs, 'vpn.read'), true);

  // Swapped/mismatched task and evidence shapes are rejected by the ledger.
  for (const badTask of [
    { ...task, grid: task.request, request: 'task-request-1' },
    { ...task, request: `manolo:grid:${generation}:${'A'.repeat(64)}` },
    { ...task, request: `manolo:grid:other:${slug}` },
  ]) {
    assert.equal(await home.linkTask(refs, badTask), false);
  }
  assert.equal(await home.linkTask(refs, task), true);
  for (const badEvidence of [
    { ...evidence, entry: evidence.entry + 1 },
    { ...evidence, requestId: `${task.request}:other` },
    { ...evidence, session: channelHarness.session },
    { ...evidence, conversation: '2' },
  ]) {
    assert.equal(await home.recordOutcome(refs, 'vpn.down', badEvidence), false);
  }
  assert.equal(await home.recordOutcome(refs, 'vpn.down', evidence), true);
  assert.equal(await home.recordOutcome(refs, 'vpn.ok', evidence), false);

  // Restart the home store before result delivery; live proof is collected again.
  home.close();
  home = openHome();
  assert.equal(await home.claimDelivery(refs, 'result', 'vpn.ok'), false);
  assert.equal(await home.claimDelivery(refs, 'result', 'vpn.down'), true);
  assert.equal(await home.settleDelivery(refs, 'result', 'sent'), false);
  assert.equal(await home.settleDelivery(refs, 'result', 'sent', 'vpn.down'), true);
  assert.equal(await home.settleDelivery(refs, 'result', 'sent', 'vpn.down'), false);
  assert.deepEqual(await home.readWork(refs), { operation: 'vpn.read', task });
  assert.deepEqual(await home.projectWork('owner-a', claimed.initiative), {
    initiative: claimed.initiative,
    operation: 'vpn.read',
    status: 'complete',
    outcome: 'vpn.down',
  });
  assert.deepEqual(
    witnessCalls.map(call => [call.phase, call.state, call.code, call.argc]),
    [['ack', 'sent', undefined, 3], ['result', 'sent', 'vpn.down', 4]],
  );

  // Revoking current authorization hides owner projection; no text entered the index.
  verified.grant = false;
  assert.equal(await home.projectWork('owner-a', claimed.initiative), null);
  verified.grant = true;
  assert.equal((await home.projectWork('owner-a', claimed.initiative)).outcome, 'vpn.down');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
  const dump = tables.map(({ name }) => JSON.stringify(db.prepare(`SELECT * FROM ${name}`).all())).join('\n');
  db.close();
  assert.doesNotMatch(dump, /Please check my VPN|Synthetic read-only observation|Received; checking availability/);
  assert.equal(server.errors.length, 0);
});
