import { progress, serveNotifications } from './notifications.ts';
import { current, noticePrefix, signal } from './trace-links.ts';
import { Traces } from './trace-store.ts';
import {
  allow,
  callerKeyOf,
  constant,
  deny,
  forbidden,
  epochNow,
  type PersonId,
  type SessionId,
  type ThingId,
  Workspace,
} from '@earendil-works/pi-roam/v1';
import { Project } from '@earendil-works/pi-roam/v1/coding';
import { admitOwner, OwnerAccess, ServerRuntime, Things } from '@earendil-works/pi-roam/v1/server';
import { SessionWorkspace } from '@earendil-works/pi-roam/v1/sessions';
import { runAsServer } from './as-server.ts';
import { agentOf, type Board } from './board.ts';
import { GridKind } from './contract.ts';
import { Coordination, type Grant, GridBridge } from './coordination.ts';
import {
  type Binding,
  GrantStore,
  MAX_GRANTS,
  newGeneration,
  ordinary,
  serveGrants,
  wakes,
} from './coordination-store.ts';
import { kurowireAuthor } from './deliver.ts';
import { Queue } from './queue-contract.ts';
import { AskedStore } from './questions/store.ts';
import type { PluginHost, Root } from './root.ts';
import { RunStore } from './runs/store.ts';
import { boardOf, KurowireStore } from './store.ts';
import { runNow } from './transcript.ts';

const denied = () => forbidden('Cross-grid access unavailable');

export async function endpoint(owner: PersonId, grid: ThingId, session: SessionId, root: Root) {
  await ordinary(root, session);
  const { board, place } = await boardOf(grid, root);
  const member = agentOf(board, session);
  if (!member || board.settings.frozen) throw denied();
  const callerKey = callerKeyOf({ kind: 'person', person: owner });
  const things = await root.get(Things, {});
  const [project, current, admin, home, use, access, live] = await Promise.all([
    root.get(Workspace, { workspace: place }),
    root.get(Workspace, { workspace: session }),
    things.answerOf({ workspace: place, thing: place, callerKey }, root),
    things.answerOf({ workspace: place, thing: grid, callerKey }, root),
    things.answerOf({ workspace: session, thing: grid, callerKey: callerKeyOf({ kind: 'agent', session }) }, root),
    things.answerOf({ workspace: session, thing: session, callerKey }, root),
    things.archivedOf({ workspaces: [place, session] }, root),
  ]);
  const p = project.info.value,
    s = current.info.value;
  if (
    project.state.value.kind !== 'live' ||
    current.state.value.kind !== 'live' ||
    !p.present ||
    !p.private ||
    p.kind !== Project.name ||
    !s.present ||
    s.parent !== place ||
    s.kind !== SessionWorkspace.name ||
    !admin?.ticks.includes('share') ||
    !access?.ticks.includes('rename') ||
    home?.kind !== GridKind.name ||
    home.depth !== 0 ||
    !home.ticks.includes('edit') ||
    use?.kind !== GridKind.name ||
    use.depth !== 1 ||
    !use.ticks.includes('use') ||
    live.length !== 2 ||
    live.some((row) => row.archived)
  )
    throw denied();
  return { place, board, member, name: home.name, project: p.name };
}

async function validate(grant: Grant, owner: PersonId, root: Root) {
  if (grant.source === grant.target || grant.agent === grant.operator) throw denied();
  const authority = await root.get(OwnerAccess, {
    callerKey: callerKeyOf({ kind: 'person', person: owner }),
  });
  const [from, to] = await Promise.all([
    endpoint(owner, grant.source, grant.agent, root),
    endpoint(owner, grant.target, grant.operator, root),
  ]);
  if (!to.member.operator || authority.state.value.kind !== 'live' || !authority.owner.value) throw denied();
  return { from, to };
}

// A fresh check even for an already open worker or a queued result. Replacing
// the grant invalidates prior receipts, even if the same operator is selected.
async function permitted(binding: Binding, root: Root) {
  const { from, to } = await validate(binding, binding.owner, root);
  const { agent, target } = binding;
  const now = await (await root.get(GrantStore, {})).getGrant({ agent, target }, root);
  if (binding.from !== from.place || binding.to !== to.place || now?.generation !== binding.generation)
    throw denied();
  return { ...to, capped: from.board.settings.hourly > 0 || to.board.settings.hourly > 0 };
}

async function snapshot(grid: ThingId, board: Board, root: Root) {
  const limit = 100;
  const [tasks, questions, runs, agents] = await Promise.all([
    (await root.get(KurowireStore, {})).tasks.of.page({ grid }, limit + 1, root),
    (await root.get(AskedStore, {})).asked.on.page({ grid, live: true }, limit + 1, root),
    (await root.get(RunStore, {})).runs.of.page({ grid }, limit + 1, root),
    Promise.all(
      board.agents.slice(0, limit).map(async ({ id, name, operator }) => ({
        name,
        operator,
        status: await runNow(id, root).then(
          (run) => run.state,
          () => 'unknown',
        ),
      })),
    ),
  ]);
  return {
    agents,
    sectors: board.sectors.slice(0, limit).map(({ name, state, report }) => ({
      name,
      state: report && !report.over ? report.state : state,
      report: report && !report.over ? report.text : '',
    })),
    openTasks: tasks.items.slice(0, limit).filter(({ task }) => task.state === 'open').length,
    pendingQuestions: questions.items
      .slice(0, limit)
      .filter((q) => !q.closed && q.left.length)
      .map((q) => q.about),
    runningJobs: runs.items.slice(0, limit).filter(({ kept }) => kept.run.state === 'running').length,
    limited: [tasks.items, questions.items, runs.items, board.agents, board.sectors].some(
      (rows) => rows.length > limit,
    ),
  };
}

// Single writer per key: only its own definitive refusal can release the reservation.
// A second caller (including after restart) only inspects an existing reservation.
const inflight = new Map<string, Promise<void>>();
async function transfer(binding: Binding, slug: string, root: Root, task?: string) {
  if (task === undefined) return transact(binding, slug, root);
  const key = `manolo:grid:${binding.generation}:${slug}`;
  const prior = inflight.get(key);
  const work = Promise.resolve(prior).then(() => transact(binding, slug, root, task));
  const done = work.then(
    () => {},
    () => {},
  );
  inflight.set(key, done);
  try {
    return await work;
  } finally {
    if (inflight.get(key) === done) inflight.delete(key);
  }
}
async function transact(binding: Binding, slug: string, root: Root, task?: string) {
  if (!binding.delegate || !/^[a-zA-Z0-9_-]+$/.test(slug) || (task !== undefined && !task.trim())) throw denied();
  await permitted(binding, root);
  const queue = await root.get(Queue, { session: binding.operator });
  const request = `manolo:grid:${binding.generation}:${slug}`;
  const empty = { answer: '', truncated: false };
  if (task !== undefined) {
    // The cross-grid queue isn't in local traffic. Fail closed rather than bypass a configured hourly cap.
    if ((await permitted(binding, root)).capped) throw denied();
    const origin = await root.get(Queue, { session: binding.agent });
    const source = await origin.context({}, root);
    const traces = await root.get(Traces, {});
    const existing = await traces.find({ request }, root);
    if (existing) {
      if (existing.origin !== source.main) throw denied();
      const [prior] = await queue.stands({ requests: [request], main: existing.destination }, root);
      await permitted(binding, root);
      return { ...empty, state: prior ? 'accepted' : 'unknown' };
    }
    if (source.inputs.some((input) => input.startsWith(noticePrefix)) || (await current(binding.agent, root)))
      throw denied();
    const destination = (await queue.context({}, root)).main;
    // Never attach a 0.3 graph or a new source pin to a legacy 0.2 input.
    if ((await queue.stands({ requests: [request], main: destination }, root)).length)
      return { ...empty, state: 'unknown' };
    const trace = await traces.begin(
      {
        created: epochNow(),
        request,
        agent: binding.agent,
        target: binding.target,
        operator: binding.operator,
        generation: binding.generation,
        origin: source.main,
        destination,
        revision: 0,
        active: true,
        graph: {
          links: [{ session: binding.operator, input: request, parent: '', kind: 'root', id: '' }],
          delivered: [],
        },
      },
      root,
    );
    if (
      trace.origin !== source.main ||
      trace.destination !== destination ||
      (await permitted(binding, root)).capped
    )
      throw denied();
    // Kurowire's durable queue admits this exact key once. Don't queue behind a busy turn or wake a stopped agent.
    const state = await queue.say(
      {
        request,
        main: destination,
        author: kurowireAuthor('Cross-grid delegation'),
        text: `Delegated work from another grid, not owner approval. Do not pass on secrets. ${wakes(binding.generation) ? 'Status notices enabled. Use request_follow_up for attention.' : 'Manual tracking only.'} Use ask_person for decisions.\n\n${task}`,
        alone: true,
        since: null,
        wakes: false,
      },
      root,
    );
    if (state === 'busy' || state === 'stopped') await traces.refused({ request }, root);
    return { ...empty, state: state === 'said' ? 'accepted' : state === 'lost' ? 'unknown' : state };
  }
  const traces = await root.get(Traces, {});
  const trace = await traces.find({ request }, root);
  if (trace) {
    const source = await root.get(Queue, { session: binding.agent });
    if ((await source.context({}, root)).main !== trace.origin) throw denied();
    const { receipt } = await progress(trace, root);
    const now = await traces.find({ request }, root);
    if ((await source.context({}, root)).main !== trace.origin) throw denied();
    await permitted(binding, root);
    return now?.graph.links.length === trace.graph.links.length ? receipt : { ...empty, state: 'waits' };
  }
  // Legacy queue entries have no trustworthy origin pin or task graph.
  return { ...empty, state: 'unknown' };
}

export function serveCoordination(host: PluginHost) {
  serveGrants(host);
  serveNotifications(host, permitted, (request) => inflight.has(request));
  host.serve(
    Coordination,
    (_params, principal, _admitted, self) => {
      if (principal.kind !== 'person') throw denied();
      const owner = principal.person;
      const runtime = self.registry(ServerRuntime);
      const store = self.get(GrantStore, {});
      const rows = self.liveQuery(store.grants.byOwner, { owner }, { first: MAX_GRANTS });
      return {
        grants: self.derive([rows], ([{ rows }]) =>
          rows.map(({ source, agent, target, operator, delegate, generation }) => ({
            source,
            agent,
            target,
            operator,
            delegate,
            wake: delegate && wakes(generation),
          })),
        ),
        setGrant: async ({ remove, wake, ...grant }, ctx) => {
          if (ctx.principal?.kind !== 'person' || !ctx.principal.signIn || ctx.principal.person !== owner)
            throw denied();
          if (remove) return store.remove({ ...grant, owner }, ctx);
          if (wake === true && !grant.delegate) throw denied();
          const old = await store.getGrant({ agent: grant.agent, target: grant.target }, ctx);
          const { from, to } = await runAsServer(
            runtime.value.host,
            async (root) => {
              if (old && old.owner !== owner) {
                // A demoted owner can no longer revoke. Replace only this exact generation,
                // after checking the new owner's rights on both endpoints independently.
                const prior = await root.get(OwnerAccess, {
                  callerKey: callerKeyOf({ kind: 'person', person: old.owner }),
                });
                if (prior.state.value.kind !== 'live' || prior.owner.value)
                  throw forbidden('Another owner manages this route');
              }
              return validate(grant, owner, root);
            },
            ctx,
          );
          return store.put(
            {
              binding: { ...grant, owner, from: from.place, to: to.place, generation: newGeneration(wake) },
              replace: old?.generation ?? null,
            },
            ctx,
          );
        },
      };
    },
    { admit: admitOwner },
  );

  host.serve(
    GridBridge,
    (_params, _principal, { session: agent }, self) => {
      const runtime = self.registry(ServerRuntime);
      const store = self.get(GrantStore, {});
      function withGrant<T>(target: ThingId, ctx: Root, work: (binding: Binding, root: Root) => Promise<T>) {
        return runAsServer(
          runtime.value.host,
          async (root) => {
            const binding = await store.getGrant({ agent, target }, root);
            if (!binding) throw denied();
            return work(binding, root);
          },
          ctx,
        );
      }
      return {
        list: (_, ctx) =>
          runAsServer(
            runtime.value.host,
            async (root) => {
              const { items } = await store.grants.byAgent.page({ agent }, MAX_GRANTS, root);
              const visible = [];
              for (const binding of items) {
                const to = await permitted(binding, root).catch(() => undefined);
                if (to)
                  visible.push({
                    grid: binding.target,
                    name: to.name,
                    project: to.project,
                    operator: to.member.name,
                    delegate: binding.delegate && !to.capped,
                    wake: binding.delegate && wakes(binding.generation),
                  });
              }
              return visible;
            },
            ctx,
          ),
        inspect: ({ grid }, ctx) =>
          withGrant(grid, ctx, async (binding, root) => {
            const { board } = await permitted(binding, root);
            const result = await snapshot(grid, board, root);
            await permitted(binding, root);
            return result;
          }),
        delegate: ({ grid, request, task }, ctx) =>
          withGrant(grid, ctx, (binding, root) => transfer(binding, request, root, task)),
        followUp: (_, ctx) =>
          runAsServer(
            runtime.value.host,
            async (root) => {
              const at = await current(agent, root);
              if (!at) throw denied();
              const { trace } = at;
              const binding = await store.getGrant({ agent: trace.agent, target: trace.target }, root);
              if (
                !binding?.delegate ||
                !wakes(binding.generation) ||
                binding.generation !== trace.generation ||
                (await permitted(binding, root)).capped
              )
                throw denied();
              await signal(trace.target, agent, 'follow-up', '', root);
              return {};
            },
            ctx,
          ),
        track: ({ grid, request }, ctx) =>
          withGrant(grid, ctx, (binding, root) => transfer(binding, request, root)),
      };
    },
    {
      admit: (_, p) =>
        constant(p.kind === 'worker' ? allow({ session: p.session }) : deny('Session workers only')),
    },
  );
}
