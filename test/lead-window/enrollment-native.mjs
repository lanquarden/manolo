// Only the explicit disposable rehearsal loads Roam. See docs/lead-enrollment.md.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { initializeEnrollment, openEnrollment } from '../../assistant/kurowire/managed/lead-enrollment.ts';

if (import.meta.main && process.argv[2] === 'run') {
  const dir = mkdtempSync('/tmp/enr.');
  try {
    const child = spawnSync(process.execPath, ['--import', '@earendil-works/pi-roam/v1/testing/register',
      fileURLToPath(import.meta.url), 'child'], { timeout: 60000, stdio: 'inherit',
      env: { HOME: dir, TMPDIR: dir, XDG_RUNTIME_DIR: dir, PATH: '/usr/bin:/bin' } });
    if (child.error) throw child.error;
    assert.equal(child.status, 0);
  } finally { rmSync(dir, { recursive: true }); }
}
if (import.meta.main && process.argv[2] === 'child') {
  const dir = process.env.HOME;
  assert.ok(dir.startsWith('/tmp/enr.') && dir === process.env.TMPDIR);
  const { BACKGROUND_CONTEXT: ctx, Workspace, withTicks, callerKeyOf, plugin, defineFacet, Server, method, obj, int, deny, constant } = await import('@earendil-works/pi-roam/v1');
  const { OwnerAccess, SessionAccess, Gives, admitOwner } = await import('@earendil-works/pi-roam/v1/server');
  const { AgentKind, ROOT_MAIN, ConversationChoice } = await import('@earendil-works/pi-roam/v1/sessions');
  const { testServer, owner, person, testModelProvider, thingsStore, TEST_MODEL_PROVIDER } = await import('@earendil-works/pi-roam/v1/testing');
  const { GridKind } = await import('kurowire/contract');
  const source = fileURLToPath(new URL('.', import.meta.resolve('kurowire/contract')));
  // No identity, route, permission or scope field crosses this test RPC.
  const Control = plugin('fixture.enrollment').remote('control', {
    version: 1, params: {}, hostAddress: () => Server(), admission: obj({}),
    methods: { enroll: method(obj({ generation: int() }), int()), withdraw: method(obj({ generation: int() }), int()) },
  });
  let control;
  const facet = defineFacet(host => host.serve(Control, (_, caller) => {
    const action = op => ({ generation }, request) => {
      const p = request.principal;
      if (p?.kind !== 'person' || !p.signIn || p.person !== caller.person || p.signIn !== caller.signIn) throw Error('denied');
      return control(op, p, generation);
    };
    return { enroll: action('enroll'), withdraw: action('withdraw') };
  }, { admit: (args, p, self) => p.kind === 'person' && p.signIn ? admitOwner(args, p, self) : constant(deny('denied')) }));
  const server = await testServer({ plugins: [source, TEST_MODEL_PROVIDER], dataDir: join(dir, 'server'),
    facets: [{ name: 'fixture.enrollment', facet }] }, ctx);
  let client, stranger;
  try {
    const by = await owner(server, ctx);
    client = await server.client(by, ctx);
    stranger = await server.client(await person(server, { name: 'Offline stranger' }, ctx), ctx);
    const store = await thingsStore(server.host, ctx);
    const pi = withTicks(await client.get(Workspace, { workspace: store.pi }, ctx), 'make');
    const { workspace } = await pi.makeWorkspace({ kind: 'pi.coding.project', name: 'Offline', input: { folder: dir, private: true } }, ctx);
    const project = withTicks(await client.get(Workspace, { workspace }, ctx), 'make');
    const provider = await testModelProvider(server, { workspace, by }, ctx);
    const { thing } = await project.makeThing({ kind: GridKind.name, name: 'Not a scope', input: {} }, ctx);
    const grid = withTicks(await client.get(GridKind.contract, { workspace, thing }, ctx), 'edit');
    const model = { provider, model: 'faux-1', thinking: 'off' };
    const { id: session } = await grid.addAgent({ name: 'Untrusted label', model }, ctx);
    await grid.updateAgent({ id: session, operator: true }, ctx);
    await store.setPrivate({ workspace: session, private: true }, ctx);
    const api = await client.get(Control, {}, ctx);
    await server.host.root(async root => {
      const callerKey = callerKeyOf({ kind: 'person', person: by.person });
      const access = await root.get(OwnerAccess, { callerKey });
      const rights = await root.get(SessionAccess, { callerKey, session });
      const agentThing = rights.answer.value.agentThing;
      const agent = withTicks(await root.get(AgentKind.contract, { workspace: session, thing: agentThing }), 'read');
      const place = await root.get(Workspace, { workspace: session });
      const parent = await root.get(Workspace, { workspace });
      const board = withTicks(await root.get(GridKind.contract, { workspace, thing }), 'read');
      const choice = await root.get(ConversationChoice, { session, conversation: ROOT_MAIN });
      const grants = await root.get(Gives, { callerKey, workspace });
      const worker = await root.get(Gives, { callerKey: callerKeyOf({ kind: 'agent', session }), workspace: session });
      const home = 'fixture';
      const binding = { scope: 'MD', session, grid: thing, workspace, provider, model: 'faux-1', endpoint: 'http://127.0.0.1:23456/v1' };
      let revision = 1, admitted;
      const options = { path: join(dir, 'private.sqlite'), home, ownerId: by.person, now: Date.now,
        stock: [], targets: [binding],
        owner: p => p && p === admitted && access.state.value.kind === 'live' && access.owner.value === true ? p.person : null,
        live(id) {
          if (root.abortSignal?.aborted || id !== session || !access.owner.value ||
            ![access, rights, agent, place, parent, board, choice, grants, worker].every(r => r.state.value.kind === 'live')) return null;
          const person = rights.answer.value, use = worker.answers.value[thing], edit = grants.answers.value[thing];
          const s = place.info.value, p = parent.info.value;
          if (person?.agentThing !== agentThing || !person.ticks.includes('send') || !person.ticks.includes('read') ||
              !s.present || s.parent !== workspace || !p.present || board.settings.value.frozen || choice.archived.value ||
              use?.depth !== 1 || use.kind !== GridKind.name || !use.ticks.includes('use') || edit?.depth !== 0 ||
              !edit.ticks.includes('edit') || !grants.answers.value[workspace]?.ticks.includes('share')) return null;
          const members = board.agents.value.filter(a => a.id === session);
          return { ...binding, home, owner: by.person, workspace: s.parent, session: s.workspace,
            main: agent.main.value, provider: choice.model.value?.provider, model: choice.model.value?.model,
            revision: String(revision), private: p.private && s.private,
            member: members.length === 1, operator: members[0]?.operator === true };
        },
      };
      let db = initializeEnrollment(options);
      control = (op, actor, generation) => {
        admitted = actor;
        try { return db[op](actor, session, generation, Date.now() + 60000).generation; }
        finally { admitted = undefined; }
      };
      const prepare = () => db.prepare(session, ROOT_MAIN);
      const route = { ...binding, conversation: ROOT_MAIN };
      let sent = 0;
      const dispatch = pin => db.dispatch(pin.permit, route, () => ++sent);
      await assert.rejects(async () => (await stranger.get(Control, {}, ctx)).enroll({ generation: 0 }, ctx));
      assert.throws(() => db.enroll({ ...by, signIn: 'spoof' }, session, 0, Date.now() + 60000));
      assert.equal(await api.enroll({ generation: 0 }, ctx), 1);
      assert.equal(dispatch(prepare()), 1);
      const before = prepare();
      await grid.updateAgent({ id: session, operator: false }, ctx);
      assert.throws(() => dispatch(before));
      await grid.updateAgent({ id: session, operator: true }, ctx);
      revision++;
      assert.equal(prepare().kind, 'denied');
      assert.equal(await api.enroll({ generation: 1 }, ctx), 2);
      db.close(); db = openEnrollment(options);
      assert.equal(dispatch(prepare()), 2);
      const privatePin = prepare();
      await store.setPrivate({ workspace: session, private: false }, ctx);
      assert.throws(() => dispatch(privatePin));
      assert.equal(prepare().kind, 'denied');
      assert.equal(await api.withdraw({ generation: 2 }, ctx), 3);
      db.close(); db = openEnrollment(options);
      assert.equal(prepare().kind, 'denied');
      assert.equal(sent, 2);
      db.close();
      console.log('PASS native signed-in owner, operator loss, revision, private audience, withdrawal and reopen');
    }, ctx);
  } finally { await stranger?.close(ctx); await client?.close(ctx); await server.close(ctx); }
}
