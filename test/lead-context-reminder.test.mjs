// Real disposable Roam workers with the built-in scripted provider. No network model or production roster.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/pi-roam/v1';
import { inputDraft } from '@earendil-works/pi-roam/v1/harness';
import { fauxAssistantMessage } from '@earendil-works/pi-roam/v1/worker';
import { TEST_MODEL_PROVIDER, owner, testHarness, testServer } from '@earendil-works/pi-roam/v1/testing';
import { readBindings, REMINDER } from '../pilots/lead-context-reminder/plugin/reminder.ts';

const plugin = new URL('../pilots/lead-context-reminder/plugin/', import.meta.url).pathname;
const env = 'MANOLO_LEAD_CONTEXT_REMINDER';
const normal = 'Please continue the synthetic continuity exercise.';
const high = 'Please implement the synthetic exercise. ' + 'ordinary synthetic work '.repeat(450);
const hint = messages => messages.filter(message => message.role === 'system' && message.content === REMINDER);

function binding(session = 'synthetic-lead', owner = 'synthetic-person', overrides = {}) {
  return JSON.stringify([{ lead: 'Manolo', session, main: '1', owner, ...overrides }]);
}

test('deny by default; only the three named roster slots accept exact private bindings', () => {
  for (const raw of [undefined, '', '{}', 'true', '[]', '{', binding('', 'owner'), binding('lead', ''),
    binding('lead', 'owner', { lead: 'worker' }), binding('lead', 'owner', { main: '*' }),
    ...[0, 1, '0.5', null, -1].map(threshold => binding('lead', 'owner', { threshold }))]) {
    assert.deepEqual(readBindings(raw), []);
  }
  const rows = ['Manolo', 'MD', 'HO'].flatMap(lead => JSON.parse(binding('session-' + lead, 'owner', { lead })));
  assert.deepEqual(readBindings(JSON.stringify(rows)), rows.map(row => ({ ...row, threshold: 0.5 })));
  assert.deepEqual(readBindings(JSON.stringify([rows[0], rows[0]])), []);
  assert.deepEqual(readBindings(JSON.stringify([rows[0], { ...rows[1], session: rows[0].session }])), []);
  assert.equal(readBindings(binding('lead', 'owner', { threshold: 0.65 }))[0].threshold, 0.65);
});

test('request-only hint follows fresh usage and an ordinary owner turn, then deduplicates until a new native head', async t => {
  // Short, private paths for Roam's Unix sockets. Restore everything before leaving this worker.
  const dir = mkdtempSync(join(tmpdir(), 'lcr-'));
  const keys = [env, 'HOME', 'TMPDIR', 'XDG_RUNTIME_DIR', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME'];
  const old = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  for (const key of keys.slice(1)) process.env[key] = dir;
  delete process.env[env];
  let server, active, unrelated;
  t.after(async () => {
    try {
      await active?.close(ctx);
      await unrelated?.close(ctx);
      await server?.close(ctx);
    } finally {
      for (const key of keys) if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key];
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const continuation = join(dir, 'continuation');
  mkdirSync(continuation);
  writeFileSync(join(continuation, 'plugin.json'), JSON.stringify({
    name: 'fixture.continuation', title: 'Synthetic onYield continuation', description: 'Disposable test fixture.', version: '0.1.0',
  }));
  writeFileSync(join(continuation, 'worker.ts'), `
    import { defineFacet } from '@earendil-works/pi-roam/v1';
    import { defineExtension, GenerationTask, hook } from '@earendil-works/pi-roam/v1/worker';
    import { HarnessPlugins } from '@earendil-works/pi-roam/v1/worker/harness';
    export default defineFacet((_host, self) => self.contribute(HarnessPlugins, [defineExtension({
      name: 'fixture.continuation', hooks: [hook(GenerationTask, {
        onYield(answer) {
          if (answer.content.some(part => part.type === 'text' && part.text === 'Continue this fixture'))
            return { kind: 'continue', continue: ${JSON.stringify(high)} };
        },
      })],
    })]));
  `);
  server = await testServer({ plugins: [plugin, continuation, TEST_MODEL_PROVIDER] }, ctx);
  active = await testHarness(server, { plugins: [plugin, continuation] }, ctx);
  const by = await owner(server, ctx);
  assert.equal(by.kind, 'person');
  const seen = new Map();
  const counts = new Map();
  const step = (key, options) => ({ messages }, _opts, state) => {
    seen.set(key, messages);
    counts.set(key, state.callCount);
    return fauxAssistantMessage(options?.fixtureYield ? 'Continue this fixture' : 'Synthetic answer', options);
  };
  const ask = async (target, key, text, count = 0) => {
    target.respond([step(key)]);
    assert.equal((await target.ask(text, ctx)).status, 'done');
    assert.equal(hint(seen.get(key)).length, count, key);
  };
  const root = async h => (await h.harness(ctx)).durable.root(ctx);
  await ask(active, 'default-off', high);
  await ask(active, 'off-with-usage', normal);
  // In the faux 128k window use a low mark so no huge prompt or native compaction is needed.
  process.env[env] = binding(active.session, by.person, { threshold: 0.016 });
  await active.restart(ctx);
  unrelated = await testHarness(server, { plugins: [plugin] }, ctx);
  await ask(unrelated, 'other-session-baseline', high);
  await ask(unrelated, 'other-session-over-mark', normal);
  const conversation = await root(active);
  const open = await active.harness(ctx);
  const sibling = await open.durable.createConversation({ ownership: { kind: 'ownerless' } }, ctx);
  async function submit(at, author, text) {
    return (await at.submit(inputDraft(author, text, []), ctx)).wait(ctx);
  }
  const person = { kind: 'person', person: by.person, name: 'Synthetic person' };
  const statusAuthor = { kind: 'plugin', plugin: 'test.notice', name: 'Synthetic status' };
  async function typed(at, author, key, text) {
    active.respond([step(key)]);
    assert.equal((await submit(at, author, text)).status, 'done');
    assert.equal(hint(seen.get(key)).length, 0, key);
  }
  // A sibling of an opted-in main conversation gets its own busy history; the hook must leave it alone.
  await sibling.configure({ model: (await conversation.agent(ctx)).model }, ctx);
  await typed(sibling, person, 'sibling-baseline', high);
  await typed(sibling, person, 'sibling-over-mark', normal);
  await typed(conversation, statusAuthor, 'plugin-status', normal);
  await typed(conversation, { ...person, person: 'another-person' }, 'other-person', normal);
  await ask(active, 'person-status', 'Status only: what is happening?');
  await ask(active, 'person-terse', 'Reply in one sentence with what happened.');
  const uncertain = ['Where do things stand right now?', 'Return a table with columns A and B.',
    'Can you tell me what is happening?', 'Please continue, but use a table.',
    'Please check where things stand right now.', 'Thanks for looking into that.'];
  for (const [index, text] of uncertain.entries()) await ask(active, `uncertain-${index}`, text);

  // A normal request gets the hint. The same turn's actual Durable retry doesn't, nor does the next run.
  active.respond([step('first-hint', { stopReason: 'error', errorMessage: '503 Service Unavailable' }), step('retry')]);
  assert.equal((await active.ask(normal, ctx)).status, 'done');
  assert.equal(hint(seen.get('first-hint')).length, 1);
  assert.equal(hint(seen.get('retry')).length, 0);
  assert.equal(counts.get('retry'), counts.get('first-hint') + 1);
  await ask(active, 'next-run', normal);
  assert.equal(counts.get('next-run'), counts.get('retry') + 1);
  assert.equal(hint((await conversation.context(ctx)).messages).length, 0);
  assert.equal((await conversation.entries({}, 100, undefined, ctx)).items.some(entry => JSON.stringify(entry).includes(REMINDER)), false);

  await active.restart(ctx);
  await ask(active, 'after-worker-restart', normal);
  assert.equal(counts.get('after-worker-restart'), counts.get('next-run') + 1);
  const restarted = await root(active);
  // This is a fixture-driven reset, not an action the extension can take.
  await restarted.reset(undefined, ctx);
  await ask(active, 'post-head-no-measurement', 'Please start a fresh synthetic continuity exercise.');
  await ask(active, 'below-threshold', normal);
  await ask(active, 'trailing-threshold', high, 1);
  await ask(active, 'after-second-head-claim', normal);
  assert.equal(hint((await restarted.context(ctx)).messages).length, 0);

  // First threshold crossing in this cycle is on an onYield UserEntry, not the owner input still held by the run.
  await restarted.reset(undefined, ctx);
  active.respond([step('before-yield', { fixtureYield: true }), step('on-yield-continuation')]);
  assert.equal((await active.ask(normal, ctx)).status, 'done');
  assert.equal(hint(seen.get('before-yield')).length, 0);
  assert.equal(seen.get('on-yield-continuation').findLast(message => message.role !== 'system').content, high);
  assert.equal(hint(seen.get('on-yield-continuation')).length, 0, 'synthetic continuation must not claim');
  await ask(active, 'owner-after-yield', normal, 1);
  assert.equal(counts.get('owner-after-yield'), counts.get('before-yield') + 2);
  assert.deepEqual(active.errors, []);
  assert.deepEqual(unrelated.errors, []);
});
