// Disposable testServer only. Never imported by the managed publisher or a bridge.
import { createHash } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual as same } from 'node:util';
import {
  BACKGROUND_CONTEXT as ctx,
  callerKeyOf,
  ToolResultEntry,
  Workspace,
  withTicks,
} from '@earendil-works/pi-roam/v1';
import { OwnerAccess } from '@earendil-works/pi-roam/v1/server';
import { AgentConversation, ROOT_MAIN } from '@earendil-works/pi-roam/v1/sessions';
import { callAnswer, callsAnswer, testModelProvider } from '@earendil-works/pi-roam/v1/testing';
import { fixtureFor } from './initiative-collaboration-plugin.mjs';
export { installScopedFixture } from './initiative-collaboration-plugin.mjs';

const codes = ['vpn.ok', 'vpn.down', 'vpn.unknown'];
const keys = ['home', 'binding', 'generation', 'audience', 'thread', 'event', 'initiative'];
function check(ok) {
  if (!ok) throw Error('Diagnostic unavailable');
}
function pin(refs) {
  check(
    refs &&
      Object.keys(refs).length === keys.length &&
      keys.every(
        (k) =>
          Object.hasOwn(refs, k) && typeof refs[k] === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(refs[k]),
      ),
  );
  return Object.freeze(Object.fromEntries(keys.map((k) => [k, refs[k]])));
}

// A fresh pair is dedicated to one objective. Neither its workspace nor its
// ordinary signed-in grant comes from the channel or either model.
export function createScopedPair(options) {
  return scopedPair(options);
}

// Readback only. No registration, tool activation, grant creation or submission.
// Locate the original grant via the native trace, not a saved authorization.
export function reopenScopedProof({ server, dir, workspace, by, client, refs, task }) {
  return scopedPair({ server, dir, workspace, by, client, refs }, task ?? null);
}

async function scopedPair({
  server,
  dir,
  workspace,
  by,
  client,
  home,
  refs,
  observation,
  barrier,
  exerciseDenials = false,
}, recovered) {
  const readOnly = recovered !== undefined;
  check(by.kind === 'person' && server.restart);
  if (!readOnly) check(codes.includes(observation) && home.readWork);
  const fixture = readOnly ? null : fixtureFor(dir);
  const { GridKind } = await import(join(dir, 'contract.ts'));
  const { Coordination } = await import(join(dir, 'coordination.ts'));
  const { GrantStore, wakes } = await import(join(dir, 'coordination-store.ts'));
  const { Traces } = await import(join(dir, 'trace-store.ts'));
  const { Queue } = await import(join(dir, 'queue-contract.ts'));
  const { endpoint } = await import(join(dir, 'coordination-server.ts'));
  const project = readOnly ? null : withTicks(await client.get(Workspace, { workspace }, ctx), 'make');
  async function lead(name, tool, script) {
    const { thing } = await project.makeThing({ kind: GridKind.name, name, input: {} }, ctx);
    const grid = withTicks(await client.get(GridKind.contract, { workspace, thing }, ctx), 'edit');
    const provider = await testModelProvider(server, { workspace, by, name, script }, ctx);
    const { workspace: session } = await project.makeWorkspace(
      {
        kind: 'pi.sessions.session',
        name,
        input: { shared: false, model: { provider, model: 'faux-1', thinking: 'off' } },
      },
      ctx,
    );
    await fixture.register(async () => {
      const roles = JSON.parse(await readFile(fixture.rooms, 'utf8'));
      await writeFile(fixture.rooms + '.new', JSON.stringify({ ...roles, [session]: tool }), { mode: 0o600 });
      await rename(fixture.rooms + '.new', fixture.rooms);
    });
    await grid.adopt({ session, name, operator: true }, ctx);
    return { session, thing };
  }
  let a, b, grant;
  if (readOnly) {
    check(recovered?.request && recovered.conversation === ROOT_MAIN);
    const binding = await server.host.root(async root => {
      const trace = await (await root.get(Traces, {})).find({ request: recovered.request }, root);
      check(trace && trace.target === recovered.grid && trace.operator === recovered.session &&
        trace.generation === recovered.generation);
      return (await root.get(GrantStore, {})).getGrant({ agent: trace.agent, target: trace.target }, root);
    }, ctx);
    check(binding && binding.generation === recovered.generation && binding.from === workspace &&
      binding.to === workspace && binding.operator === recovered.session);
    a = { session: binding.agent, thing: binding.source };
    b = { session: binding.operator, thing: binding.target };
  } else {
    a = await lead('Diagnostic Lead', 'vpn_delegate', [
      ...(exerciseDenials
        ? [
            callsAnswer([
              { tool: 'write', args: { path: 'must-not-exist', content: 'no' } },
              { tool: 'codemode', args: { code: 'return 42;' } },
              { tool: 'vpn_delegate', args: { grid: 'foreign', task: 'vpn.write' } },
            ]),
          ]
        : []),
      callAnswer('vpn_delegate', {}),
      ...(exerciseDenials ? [callAnswer('vpn_delegate', {})] : []),
      'Delegation noted.',
    ]);
    b = await lead('Network Lead', 'vpn_observe', [
      callAnswer('vpn_observe', {}),
      'Private notes: vpn.ok; do not relay.',
    ]);
    grant = {
      source: a.thing,
      agent: a.session,
      target: b.thing,
      operator: b.session,
      delegate: true,
      wake: false,
      remove: false,
    };
    await (await client.get(Coordination, {}, ctx)).setGrant(grant, ctx);
  }
  const rootCall = (fn) => server.host.root(fn, ctx);
  const grantOf = async (root) =>
    (await root.get(GrantStore, {})).getGrant({ agent: a.session, target: b.thing }, root);
  const binding = await rootCall(grantOf);
  check(binding?.owner === by.person && binding.delegate && !wakes(binding.generation));
  const generation = binding.generation;
  const sessions = new Map();
  let closed = false,
    bound = refs && pin(refs),
    started = false;
  const slug = () => createHash('sha256').update(JSON.stringify(bound)).digest('hex');
  const initial = () => `manolo:vpn:${slug()}`;
  const request = () => `manolo:grid:${generation}:${slug()}`;
  const task = () => ({
    grid: b.thing,
    request: request(),
    session: b.session,
    conversation: ROOT_MAIN,
    generation,
  });
  if (readOnly) {
    check(same(task(), recovered) && binding.source === a.thing && binding.agent === a.session &&
      binding.target === b.thing && binding.operator === b.session &&
      binding.from === workspace && binding.to === workspace);
    return { verifyTask, verifyOutcome };
  }
  const counts = { delegations: 0, observations: 0 };
  async function scope(r) {
    check(!closed && same(bound, pin(r)));
    const work = await home.readWork(bound);
    check(work?.operation === 'vpn.read' && (work.task === undefined || same(work.task, task())));
    return work;
  }
  async function live(root) {
    check(!closed && same(await grantOf(root), binding));
    const owner = await root.get(OwnerAccess, {
      callerKey: callerKeyOf({ kind: 'person', person: by.person }),
    });
    check(owner.state.value.kind === 'live' && owner.owner.value);
    for (const { thing, session } of [a, b]) {
      const { place, member, board } = await endpoint(by.person, thing, session, root);
      check(place === workspace && member.operator && board.agents.length === 1 && !board.settings.hourly);
      const queue = await root.get(Queue, { session });
      check((await queue.context({}, root)).main === ROOT_MAIN);
    }
    return owner;
  }
  async function linked(root) {
    const traces = await root.get(Traces, {}),
      key = { request: request() };
    const trace = await traces.find(key, root);
    if (!trace) return false;
    check(
      trace.agent === a.session &&
        trace.operator === b.session &&
        trace.target === b.thing &&
        trace.generation === generation &&
        trace.origin === ROOT_MAIN &&
        trace.destination === ROOT_MAIN &&
        same(trace.graph.links, [
          { session: b.session, input: key.request, parent: '', kind: 'root', id: '' },
        ]),
    );
    const phase = (await traces.status(key, root))?.phase;
    if (phase === 'queued' || phase === 'claiming') return false;
    check(phase === 'accepted');
    return true;
  }
  // The actual worker obtains no endpoint choice. Its proof lives only for
  // the top-level, single-submission call; even a parallel fork cannot use it.
  const dispatch = () => ({ grid: b.thing, request: slug(), task: 'vpn.read' });
  for (const [lead, action, count] of [
    [a, 'vpn_delegate', 'delegations'],
    [b, 'vpn_observe', 'observations'],
  ]) {
    let ticket;
    async function authorized(nonce, pause) {
      await scope(bound);
      await rootCall(async (root) => {
        await live(root);
        if (lead === b) check(await linked(root));
        const queue = await root.get(Queue, { session: lead.session });
        async function prove() {
          const active = await queue.context({ report: { nonce, call: action } }, root);
          check(
            active.main === ROOT_MAIN &&
              active.verified &&
              same(active.inputs, [lead === a ? initial() : request()]),
          );
          return active.submission;
        }
        // A proof is not a lease. Repeat it after the authorization checks
        // and revalidate the external work and grant after the worker RPC.
        const submission = await prove();
        if (pause) await pause();
        const owner = await live(root);
        if (lead === b) check(await linked(root));
        check((await prove()) === submission);
        await scope(bound);
        check(
          same(await grantOf(root), binding) &&
            !closed &&
            owner.state.value.kind === 'live' &&
            owner.owner.value,
        );
      });
    }
    const use = async (nonce) => {
      check(started && !counts[count]);
      await authorized(nonce, lead === b ? barrier : undefined);
      check(!closed && !counts[count]);
      if (lead === a) ticket = nonce;
      counts[count]++;
      return lead === a ? JSON.stringify(dispatch()) : observation;
    };
    use.delegate = async (args, actual) => {
      check(
        lead === a &&
          ticket &&
          same(actual, binding) &&
          same(args, { ...dispatch(), queueMinutes: undefined }),
      );
      const nonce = ticket;
      ticket = undefined;
      await authorized(nonce);
    };
    sessions.set(lead.session, use);
  }
  check(!fixture.registry.has(server.dataDir));
  fixture.registry.set(server.dataDir, sessions);

  // Read only within the exact native receipt bounds. Never treat assistant
  // content, a marker or a supplied status as a tool's successful observation.
  async function settled(root, lead, id, tool) {
    const session = lead.session,
      conversation = ROOT_MAIN;
    const queue = await root.get(Queue, { session });
    const [row] = await queue.stands({ requests: [id], main: conversation, strict: true }, root);
    if (!row || row.stand.kind === 'waits') return null;
    check(row.request === id && row.stand.kind === 'answered');
    const [{ entry }] = await queue.read({ requests: [id] }, root);
    const answer = row.stand.entry;
    check(Number.isSafeInteger(entry) && entry >= 0 && Number.isSafeInteger(answer) && answer > entry);
    const feed = withTicks(await client.get(AgentConversation, { session, conversation }, ctx), 'read');
    const { items, more } = await feed.entries(
      { minEntry: entry, maxEntry: answer, limit: 32, order: 'ascending' },
      ctx,
    );
    check(!more && items[0]?.id === entry && items.at(-1)?.id === answer);
    check(items.flatMap((item) => item.model ?? []).filter((m) => m.role === 'user').length === 1);
    const results = items.filter(
      (item) => ToolResultEntry.is(item) && item.model[0].toolName === tool && !item.model[0].isError,
    );
    check(results.length === 1);
    const message = results[0].model[0];
    const issued = items
      .flatMap((item) => item.model ?? [])
      .filter((m) => m.role === 'assistant')
      .flatMap((m) => m.content)
      .filter((part) => part.type === 'toolCall' && part.id === message.toolCallId);
    check(issued.length === 1 && issued[0].name === tool && same(issued[0].arguments, {}));
    check(
      message.role === 'toolResult' && message.content.length === 1 && message.content[0].type === 'text',
    );
    const result = JSON.parse(message.content[0].text);
    check(same(result, { code: result.code }));
    return { code: result.code, evidence: { session, conversation, requestId: id, entry, answer } };
  }
  async function inspect(r) {
    check(!closed && same(bound, pin(r)));
    return rootCall(async (root) => {
      await live(root);
      const source = await settled(root, a, initial(), 'vpn_delegate');
      if (!source || !(await linked(root))) return null;
      check(['accepted', 'queued'].includes(source.code));
      const result = await settled(root, b, request(), 'vpn_observe');
      if (result) check(codes.includes(result.code) && (readOnly || result.code === observation));
      await live(root);
      return { task: task(), result };
    });
  }
  async function verifyTask(r, t) {
    try {
      return same((await inspect(r))?.task, t) && !!t;
    } catch {
      return false;
    }
  }
  async function verifyOutcome(r, t, code, evidence) {
    try {
      const state = await inspect(r);
      return !!state?.result && same(state.task, t) && same(state.result, { code, evidence });
    } catch {
      return false;
    }
  }
  async function run(r) {
    const candidate = pin(r);
    if (!bound) {
      check((await home.readWork(candidate))?.operation === 'vpn.read');
      bound ??= candidate;
    }
    const work = await scope(candidate);
    if (work.task || started) return false;
    return rootCall(async (root) => {
      await live(root);
      const source = await root.get(Queue, { session: a.session });
      const target = await root.get(Queue, { session: b.session });
      const idle = await source.context({}, root),
        dest = await target.context({}, root);
      if (started || idle.busy || dest.busy || idle.cursor !== -1 || dest.cursor !== -1) return false;
      check(!(await linked(root)));
      const latest = await scope(candidate);
      if (started || latest.task) return false;
      started = true;
      const status = await source.say(
        {
          request: initial(),
          main: ROOT_MAIN,
          cursor: idle.cursor,
          text: 'vpn.read',
          alone: true,
          since: null,
          wakes: false,
          author: { kind: 'plugin', plugin: 'manolo.kurowire', name: 'Scoped request' },
        },
        root,
      );
      check(status === 'said');
      return true;
    });
  }
  async function reconcile(r) {
    const work = await scope(r);
    const state = await inspect(r);
    if (!state) return null;
    if (!work.task) {
      await scope(r);
      await home.linkTask(bound, state.task);
      check(same((await scope(r)).task, state.task));
    }
    if (!state.result) return null;
    const { code, evidence } = state.result;
    await scope(r);
    return (await home.recordOutcome(bound, code, evidence)) === true ? code : null;
  }
  async function awaitOutcome(r) {
    for (let i = 0; i < 200; i++) {
      const code = await reconcile(r);
      if (code) return code;
      await delay(100);
    }
    throw Error('No confirmed diagnostic result');
  }
  function beforeClose() {
    if (closed) return;
    closed = true;
    fixture.registry.delete(server.dataDir);
    if (!fixture.registry.size) fixture.close();
  }
  return {
    run,
    reconcile,
    verifyTask,
    verifyOutcome,
    afterAck: run,
    awaitOutcome,
    beforeClose,
    // Test harness only, never provided to a worker, bridge or viewer.
    harness: {
      grant,
      counts: () => ({ ...counts }),
      async restart() {
        server = await server.restart(ctx);
        client = await server.client(by, ctx);
        return { server, client };
      },
    },
  };
}
