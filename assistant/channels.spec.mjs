import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { PI_WORKSPACE, SelectionList, Workspace } from '@earendil-works/pi-roam/v1';
import { ChannelRows, channels, markChannels, createChannel, createProject, taskAccess } from './plugin/channels.ts';

const project = 'pi.coding.project';
const session = 'pi.sessions.session';
const instructions = 'pi.prompt.instructions';
const granted = new Set(['present', 'make']);
const input = {
  workspace: 'tg',
  channel: 'Telegram',
  name: ' Family ',
  instructions: 'Ask before responding.\nNo bookings.',
};

// Model the followed cumulative window, deliberately putting children ahead of their projects.
test('one caller Selection, full window, no agent holds, no transcript or failure detail', async () => {
  const summary = { run: 'failed', busy: 1, answeredAt: 123, main: '1', reason: 'sensitive' };
  const row = { row: 'one', kind: session, name: 'Nolan', parent: 'tg', summary };
  const list = {
    value: { rows: [row], moreAfter: true },
    watch(caller) {
      assert.equal(caller, ctx);
      return {
        start() {
          watching = true;
        },
        stop() {
          watching = false;
        },
      };
    },
  };
  let watching = false;
  const ctx = {
    get(type, params) {
      if (type === Workspace) {
        assert.ok(['tg', 'wa'].includes(params.workspace));
        return {
          granted,
          makes: { value: [session] },
          info: { value: { present: true, kind: project, private: true } },
        };
      }
      assert.equal(type, SelectionList);
      assert.equal(params.selection, ChannelRows.name);
      assert.equal(params.workspace, PI_WORKSPACE);
      return {
        list,
        more(caller) {
          assert.equal(caller, ctx);
          assert.equal(watching, true);
          list.value = {
            rows: [
              { ...row, name: 'Renamed' },
              { ...row, row: 'two', name: 'Family', summary: null },
              { ...row, row: 'three', name: 'Other', parent: 'not-a-project' },
              { row: 'wa', kind: project, name: 'WhatsApp' },
              { row: 'tg', kind: project, name: 'Telegram' },
            ],
            moreAfter: false,
          };
        },
      };
    },
  };
  assert.deepEqual(await channels(ctx), [
    {
      workspace: 'tg',
      name: 'Telegram',
      task: 'ready',
      sessions: [
        { session: 'two', name: 'Family', run: 'unknown', busy: 0, answeredAt: 0 },
        { session: 'one', name: 'Renamed', run: 'failed', busy: 1, answeredAt: 123 },
      ],
    },
    { workspace: 'wa', name: 'WhatsApp', task: 'ready', sessions: [] },
  ]);
  assert.equal(watching, false);
});

test('failed pagination releases the watch instead of showing an incomplete snapshot', async () => {
  let stopped = false;
  const list = {
    watch: () => ({
      start() {},
      stop() {
        stopped = true;
      },
    }),
    value: { moreAfter: true },
  };
  await assert.rejects(
    channels({
      get: () => ({
        list,
        more() {
          throw Error('offline');
        },
      }),
    }),
    /offline/,
  );
  assert.equal(stopped, true);
});

function places(entries) {
  return {
    get(type, { workspace }) {
      assert.equal(type, Workspace);
      assert.ok(Object.hasOwn(entries, workspace), 'unexpected workspace hold');
      return { granted, ...entries[workspace] };
    },
  };
}

test('create one private session and attach instructions only there, without a submission', async () => {
  const writes = [];
  const ctx = places({
    tg: {
      info: { value: { kind: project } },
      makeWorkspace(args, caller) {
        writes.push(args);
        assert.equal(caller, ctx);
        return { workspace: 'new' };
      },
    },
    new: {
      makeThing(args, caller) {
        writes.push(args);
        assert.equal(caller, ctx);
      },
    },
  });
  assert.deepEqual(await createChannel(ctx, input), { session: 'new', configured: true });
  assert.deepEqual(writes, [
    { kind: session, name: 'Telegram · Family', input: { shared: false } },
    { kind: instructions, name: 'Conversation instructions', input: { text: input.instructions } },
  ]);
});

test('reject bad names, empty instructions, non-project parents and denied makes before writes', async () => {
  for (const bad of [
    { name: '\n' },
    { name: 'a'.repeat(101) },
    { instructions: ' ' },
    { instructions: 'b'.repeat(4001) },
  ]) {
    await assert.rejects(createChannel(places({}), { ...input, ...bad }), { code: 'invalid' });
  }
  for (const tg of [{ granted: new Set() }, { info: { value: { kind: session } } }]) {
    await assert.rejects(createChannel(places({ tg }), input), { code: 'forbidden' });
  }
});

test('instructions failure returns the committed session without recreating it', async () => {
  let made = 0;
  const ctx = places({
    tg: {
      info: { value: { kind: project } },
      makeWorkspace() {
        return { workspace: String(++made) };
      },
    },
    1: {
      makeThing() {
        throw Error('denied');
      },
    },
  });
  assert.deepEqual(await createChannel(ctx, input), { session: '1', configured: false });
  assert.equal(made, 1);
});

test('private projects use new folders under the trusted home, never paths derived from names', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'channels-'));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const root = { makes: { value: [project] } };
  const ctx = places({ [PI_WORKSPACE]: root });
  const name = '../Telegram';
  root.makeWorkspace = ({ kind, name: title, input }, caller) => {
    assert.equal(kind, project);
    assert.equal(title, name);
    assert.equal(caller, ctx);
    assert.equal(input.private, true);
    assert.equal(dirname(input.folder), home);
    assert.ok(statSync(input.folder).isDirectory());
    return { workspace: 'tg' };
  };
  assert.deepEqual(await createProject(ctx, name, home), { workspace: 'tg' });
  const first = readdirSync(home);
  assert.equal(first.length, 1);
  assert.match(first[0], /^manolo-/);
  root.makes.value = [];
  await assert.rejects(createProject(ctx, name, home), { code: 'forbidden' });
  root.makes.value = [project];
  root.makeWorkspace = () => {
    throw Error('refused');
  };
  await assert.rejects(createProject(ctx, name, home), /refused/);
  assert.deepEqual(readdirSync(home), first);
  root.makeWorkspace = ({ input }) => {
    writeFileSync(join(input.folder, 'keep'), 'mine');
    throw Error('refused');
  };
  await assert.rejects(createProject(ctx, name, home), /refused/);
  assert.equal(readdirSync(home).length, 2);
});

test('directory tags both channel scopes and legacy labels without losing internal or disguised task rows', () => {
  const sessions = [
    'Telegram · DM · Sam',
    'WhatsApp · Group · Club',
    'Telegram · Family',
    'WhatsApp · Test task',
    'Manolo',
    'Other · Sam',
    'Telegram',
    'Research Telegram · DM · Sam',
  ].map((name, i) => ({ session: String(i), name }));
  const original = structuredClone(sessions);
  markChannels([{ sessions }], (id) => id === '3');
  assert.deepEqual(
    sessions.filter((row) => row.channel).map((row) => row.session),
    ['0', '1', '2'],
  );
  assert.deepEqual(
    sessions.map(({ session, name }) => ({ session, name })),
    original,
  );
});


test('project task eligibility reports shared, missing session permission and unavailable projects', async () => {
  const states = {
    ready: { granted, makes: { value: [session] }, info: { value: { present: true, kind: project, private: true } } },
    shared: { granted, makes: { value: [session] }, info: { value: { present: true, kind: project, private: false } } },
    deny: { granted, makes: { value: [] }, info: { value: { present: true, kind: project, private: true } } },
    gone: { granted, info: { value: { present: false } } },
    workspace: { granted, info: { value: { present: true, kind: session, private: true } } },
  };
  const ctx = { get: (_type, { workspace }) => states[workspace] };
  assert.equal(await taskAccess(ctx, 'ready'), 'ready');
  assert.equal(await taskAccess(ctx, 'shared'), 'shared');
  assert.equal(await taskAccess(ctx, 'deny'), 'no-access');
  states.deny.info.value.private = false;
  assert.equal(await taskAccess(ctx, 'deny'), 'no-access');
  assert.equal(await taskAccess(ctx, 'gone'), 'unavailable');
  assert.equal(await taskAccess(ctx, 'workspace'), 'unavailable');
});
