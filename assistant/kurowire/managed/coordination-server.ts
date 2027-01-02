import { serveLeadNotices } from './lead-notice-server.ts';
import { serveAudit } from './audit-server.ts';
import { serveQuestionAccess } from './question-access-server.ts';
import { admit, currentDecision, progress, serveNotifications } from './notifications.ts';
import { current, linkedTurn, isNoticeInput, noticeInput, statusEvent } from './trace-links.ts';
import { leadPrefix, milestoneKind, Traces } from './trace-store.ts';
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
import { Coordination, type Grant, type Milestone, GridBridge, reportCall, statusTrackCall } from './coordination.ts';
import {
  type Binding,
  GrantStore,
  MAX_GRANTS,
  newGeneration,
  ordinary,
  serveGrants,
  serializeLeadNotice,
  wakes,
  wakesQuestions,
  wakesMilestones,
} from './coordination-store.ts';
import { serializeNoticeBoards } from './lead-notice-store.ts';
import { Queue } from './queue-contract.ts';
import { AskedStore } from './questions/store.ts';
import type { PluginHost, Root } from './root.ts';
import { RunStore } from './runs/store.ts';
import { boardOf, KurowireStore } from './store.ts';
import { runNow } from './transcript.ts';

const denied = () => forbidden('Cross-grid access unavailable');

// No arbitrary links or attached worker material. Reject rather than
// silently truncate or mutate a finding. This is not a DLP guarantee.
export function cleanReport(input: Milestone): Milestone {
  function line(text: string) {
    const value = text.normalize('NFKC').replace(/ +/g, ' ').trim();
    if (!value || /[\p{C}\p{Zl}\p{Zp}]/u.test(text) ||
        /[<>@`{}\\=]|:\/\/|\b(?:www\.|bearer\b|password|passphrase|secret|token|authorization|cookie|api[-_ ]?key|private key|gh[pousr]_|github_pat_|sk-|AKIA)|[\w+/-]{28,}/i.test(value))
      throw denied();
    return value;
  }
  const milestone = line(input.milestone).toLowerCase();
  const outcome = line(input.outcome);
  const next = line(input.next);
  const evidence = input.evidence;
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(milestone) || outcome.length > 320 || next.length > 200 ||
      !/^(?:#[1-9]\d{0,9}|[a-f0-9]{7,40}|(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)+(?::[1-9]\d{0,6})?)$/.test(evidence) ||
      (!/^[a-f0-9]{7,40}$/.test(evidence) && (line(evidence) !== evidence || /\.(?:pem|key|env|p12|pfx)(?:$|:)/i.test(evidence))))
    throw denied();
  return { milestone, outcome, evidence, next };
}

export async function endpoint(
  owner: PersonId,
  grid: ThingId,
  session: SessionId,
  root: Root,
  allowFrozen = false,
) {
  await ordinary(root, session);
  const { board, place } = await boardOf(grid, root);
  const member = agentOf(board, session);
  if (!member || (!allowFrozen && board.settings.frozen)) throw denied();
  const callerKey = callerKeyOf({ kind: 'person', person: owner });
  const things = await root.get(Things, {});
  const [project, current, admin, home, use, access, live] = await Promise.all([
    root.get(Workspace, { workspace: place }),
    root.get(Workspace, { workspace: session }),
    things.answerOf({ workspace: place, thing: place, callerKey }, root),
    things.answerOf({ workspace: place, thing: grid, callerKey }, root),
    things.answerOf(
      { workspace: session, thing: grid, callerKey: callerKeyOf({ kind: 'agent', session }) },
      root,
    ),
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

async function validate(grant: Grant, owner: PersonId, root: Root, cancel = false) {
  if (grant.source === grant.target || grant.agent === grant.operator) throw denied();
  const authority = await root.get(OwnerAccess, {
    callerKey: callerKeyOf({ kind: 'person', person: owner }),
  });
  const [from, to] = await Promise.all([
    endpoint(owner, grant.source, grant.agent, root),
    endpoint(owner, grant.target, grant.operator, root, cancel),
  ]);
  if (!to.member.operator || authority.state.value.kind !== 'live' || !authority.owner.value) throw denied();
  return { from, to };
}

// A fresh check even for an already open worker or a queued result. Replacing
// the grant invalidates prior receipts, even if the same operator is selected.
async function permitted(binding: Binding, root: Root, cancel = false) {
  const { from, to } = await validate(binding, binding.owner, root, cancel);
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
      .map(() => 'pending'),
    runningJobs: runs.items.slice(0, limit).filter(({ kept }) => kept.run.state === 'running').length,
    limited: [tasks.items, questions.items, runs.items, board.agents, board.sectors].some(
      (rows) => rows.length > limit,
    ),
  };
}

// Coalesce simultaneous retries through the first admission attempt.
// A second caller (including after restart) only inspects an existing reservation.
const inflight = new Map<string, Promise<void>>();
async function transfer(binding: Binding, slug: string, root: Root, task?: string, queueMinutes?: number) {
  if (task === undefined) return transact(binding, slug, root);
  const key = `manolo:grid:${binding.generation}:${slug}`;
  const prior = inflight.get(key);
  const work = Promise.resolve(prior).then(() => transact(binding, slug, root, task, false, queueMinutes));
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
async function transact(
  binding: Binding,
  slug: string,
  root: Root,
  task?: string,
  cancel = false,
  queueMinutes?: number,
) {
  if (!binding.delegate || !/^[a-zA-Z0-9_-]+$/.test(slug) || (task !== undefined && !task.trim()))
    throw denied();
  await permitted(binding, root, cancel);
  const request = `manolo:grid:${binding.generation}:${slug}`;
  const empty = { answer: '', truncated: false };
  const traces = await root.get(Traces, {});
  const origin = await root.get(Queue, { session: binding.agent });
  const source = await origin.context({}, root);
  const existing = await traces.find({ request }, root);
  if (existing && (existing.origin !== source.main || existing.operator !== binding.operator)) throw denied();
  if (cancel) {
    if (source.inputs.some(isNoticeInput) || (await current(binding.agent, root)))
      throw denied();
    // A frozen target may still lose a pending prompt. No target queue
    // access or receipt reads under this exception.
    await permitted(binding, root, true);
    if (existing && (await traces.resolve({ request, phase: 'cancelled' }, root)))
      return { ...empty, state: 'cancelled' };
    await permitted(binding, root);
  }
  const queue = await root.get(Queue, { session: binding.operator });
  if (task !== undefined && !existing) {
    if ((await permitted(binding, root)).capped) throw denied();
    if (source.inputs.some(isNoticeInput) || (await current(binding.agent, root)))
      throw denied();
    const destination = (await queue.context({}, root)).main;
    // Never attach a 0.3 graph or a new source pin to a legacy 0.2 input.
    if ((await queue.stands({ requests: [request], main: destination }, root)).length)
      return { ...empty, state: 'unknown' };
    const trace = await traces.begin(
      {
        task,
        ...(queueMinutes === undefined ? {} : { queueMinutes }),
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
    if (trace.origin !== source.main || trace.destination !== destination) throw denied();
    await admit(trace, binding, permitted, root);
  }
  const trace = await traces.find({ request }, root);
  if (trace) {
    const status = await traces.status({ request }, root);
    if ((await origin.context({}, root)).main !== trace.origin) throw denied();
    await permitted(binding, root);
    if (status && ['queued', 'cancelled', 'stopped', 'expired'].includes(status.phase))
      return { ...empty, state: status.phase };
    if (task !== undefined || cancel) {
      const [prior] = await queue.stands({ requests: [request], main: trace.destination }, root);
      return { ...empty, state: prior ? 'accepted' : 'unknown' };
    }
    const { receipt, lineage } = await progress(trace, root);
    const reports = await traces.reports({ request }, root);
    const markers = trace.graph.links.filter((l) => l.kind === milestoneKind);
    const valid = reports.length === markers.length && markers.every((l, index) =>
      l.session === trace.operator && l.input === l.parent && lineage.has(l.input) && l.id === String(index + 1));
    const now = await traces.find({ request }, root);
    const live = await queue.context({}, root);
    if ((await origin.context({}, root)).main !== trace.origin) throw denied();
    await permitted(binding, root);
    if (live.main !== trace.destination) return { ...empty, state: 'unknown' };
    if (now?.graph.links.length !== trace.graph.links.length) return { ...empty, state: 'waits' };
    const running = receipt.state === 'waits' && live.inputs.length === 1 && live.inputs[0] === request;
    return {
      ...receipt,
      state: running ? 'running' : receipt.state,
      ...(valid && reports.length && !['unknown', 'ended', 'stopped'].includes(receipt.state)
        ? { milestones: reports } : {}),
    };
  }
  // Legacy queue entries have no trustworthy origin pin or task graph.
  return { ...empty, state: 'unknown' };
}

// A status read uses the original trace and a fresh worker proof, never the
// rendered update. Its result exposes no report, form, or action capability.
async function trackStatus(binding: Binding, slug: string, nonce: string, root: Root) {
  if (!binding.delegate || !wakes(binding.generation) || !/^[a-zA-Z0-9_-]+$/.test(slug)) throw denied();
  return serializeLeadNotice(binding.generation, () => serializeNoticeBoards([binding.source, binding.target], root, async () => {
    const request = `manolo:grid:${binding.generation}:${slug}`;
    const key = { request };
    const traces = await root.get(Traces, {});
    const trace = await traces.find(key, root);
    if (!trace || trace.agent !== binding.agent || trace.generation !== binding.generation ||
        trace.target !== binding.target || trace.operator !== binding.operator ||
        (await traces.status(key, root))?.phase !== 'accepted') throw denied();
    const source = await root.get(Queue, { session: trace.agent });
    const destination = await root.get(Queue, { session: trace.operator });
    const prove = () => source.proveStatus({
      main: trace.origin, nonce, prefix: noticeInput(request, ''),
      call: statusTrackCall({ grid: binding.target, request: slug }),
    }, root);
    const check = async () => {
      if ((await permitted(binding, root)).capped || (await destination.context({}, root)).main !== trace.destination)
        throw denied();
    };
    await check();
    const eventKey = await prove();
    const event = statusEvent(eventKey);
    if (!event) throw denied();
    const { events, receipt } = await progress(trace, root);
    if (events.get(eventKey) !== trace.operator || !['answered', 'waits'].includes(receipt.state)) throw denied();
    await check();
    // Acknowledgement can advance revision without changing lineage. Check
    // the append-only links after async reads, and prove the same live input.
    if (await prove() !== eventKey || (event === 'decision' && !(await currentDecision(trace, eventKey, root))) ||
        (await traces.find(key, root))?.graph.links.length !== trace.graph.links.length) throw denied();
    return { state: receipt.state, statusUpdate: event, answer: '', truncated: false };
  }));
}

export function serveCoordination(host: PluginHost) {
  serveGrants(host);
  serveLeadNotices(host, async (binding, root) => {
    const { from, to } = await validate(binding, binding.owner, root);
    if (!from.member.operator || from.place === to.place || from.place !== binding.from ||
        to.place !== binding.to || from.board.settings.hourly > 0 || to.board.settings.hourly > 0)
      throw denied();
  });
  if (process.env.MANOLO_AUDITOR_V1 === 'enabled') serveAudit(host, permitted);
  const useQuestion = serveQuestionAccess(host, permitted);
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
            ...(delegate && wakesMilestones(generation) ? { milestoneWake: true } : {}),
            ...(delegate && wakesQuestions(generation) ? { questionWake: true } : {}),
          })),
        ),
        setGrant: async ({ remove, wake, milestoneWake, questionWake, ...grant }, ctx) => {
          if (ctx.principal?.kind !== 'person' || !ctx.principal.signIn || ctx.principal.person !== owner)
            throw denied();
          if (remove) {
            const old = await store.getGrant({ agent: grant.agent, target: grant.target }, ctx);
            if (!old) return null;
            return serializeLeadNotice(old.generation, async () => {
              const current = await store.getGrant({ agent: grant.agent, target: grant.target }, ctx);
              if (current?.generation !== old.generation) throw denied();
              return store.remove({ ...grant, owner }, ctx);
            });
          }
          if ((wake && !grant.delegate) || ((questionWake || milestoneWake) && !wake)) throw denied();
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
          const put = () => store.put(
            {
              binding: {
                ...grant,
                owner,
                from: from.place,
                to: to.place,
                generation: newGeneration({wake, milestoneWake, questionWake}),
              },
              replace: old?.generation ?? null,
            },
            ctx,
          );
          return old ? serializeLeadNotice(old.generation, put) : put();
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
      function report(outcome: string, nonce: string, ctx: Root, workerSignal = false, item?: Milestone) {
        const proof = { nonce, call: reportCall(workerSignal ? 'worker-follow-up' : outcome, item) };
        const milestone = item && cleanReport(item);
        return runAsServer(
          runtime.value.host,
          async (root) => {
            const at = await current(agent, root, undefined, proof);
            if (!at) throw denied();
            const { trace, parent } = at;
            const binding = await store.getGrant({ agent: trace.agent, target: trace.target }, root);
            if (
              !binding?.delegate ||
              (!milestone && !wakes(binding.generation)) ||
              binding.generation !== trace.generation ||
              binding.operator !== trace.operator ||
              (await permitted(binding, root)).capped
            )
              throw denied();
            const status = await progress(trace, root);
            const lead = agent === trace.operator && status.lineage.has(parent);
            if (!lead && !workerSignal) throw denied();
            if (outcome === 'complete' && !status.canFinish(parent)) throw denied();
            const id = outcome === 'decision' ? status.decisions.get(parent)?.at(-1) : '';
            if (id === undefined) throw denied();
            const origin = await root.get(Queue, { session: trace.agent });
            if ((await origin.context({}, root)).main !== trace.origin) throw denied();
            const now = await current(agent, root, undefined, proof);
            if (
              now?.trace.request !== trace.request ||
              now.parent !== parent ||
              (await permitted(binding, root)).capped
            )
              throw denied();
            if (milestone) {
              await (await root.get(Traces, {})).report(
                { request: trace.request, size: trace.graph.links.length, parent, report: milestone }, root,
              );
              return {};
            }
            const kind = lead ? leadPrefix + outcome : 'follow-up';
            await (
              await root.get(Traces, {})
            ).append(
              {
                request: trace.request,
                size: trace.graph.links.length,
                links: [{ session: agent, input: parent, parent, kind, id }],
              },
              root,
            );
            return {};
          },
          ctx,
        );
      }
      return {
        getQuestion: (args, ctx) =>
          runtime.value.host.root((root) => useQuestion(agent, args, 'read', ctx, root), ctx),
        recommendQuestion: (args, ctx) =>
          runtime.value.host.root((root) => useQuestion(agent, args, 'recommend', ctx, root), ctx),
        answerQuestion: async () => ({ status: 'owner-required' as const }),
        linkedTurn: (origin, ctx) => runAsServer(runtime.value.host, (root) => linkedTurn(agent, origin, root), ctx),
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
                    ...(binding.delegate && wakesQuestions(binding.generation) ? { questionWake: true } : {}),
                    ...(binding.delegate && wakesMilestones(binding.generation) ? { milestoneWake: true } : {}),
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
        delegate: ({ grid, request, task, queueMinutes }, ctx) =>
          withGrant(grid, ctx, (binding, root) => transfer(binding, request, root, task, queueMinutes)),
        cancel: ({ grid, request }, ctx) =>
          withGrant(grid, ctx, (binding, root) => transact(binding, request, root, undefined, true)),
        milestone: ({ item, nonce }, ctx) => report('milestone', nonce, ctx, false, item),
        outcome: ({ item, nonce }, ctx) => report(item.outcome, nonce, ctx),
        followUp: ({ nonce }, ctx) => report('follow-up', nonce, ctx, true),
        track: ({ grid, request, nonce }, ctx) =>
          withGrant(grid, ctx, (binding, root) => nonce
            ? trackStatus(binding, request, nonce, root)
            : transfer(binding, request, root)),
      };
    },
    {
      admit: (_, p) =>
        constant(p.kind === 'worker' ? allow({ session: p.session }) : deny('Session workers only')),
    },
  );
}
