import { randomUUID } from 'node:crypto';
import {
  arr,
  bool,
  callerKeyOf,
  constant,
  deny,
  epochNow,
  eq,
  EpochMs,
  forbidden,
  int,
  method,
  obj,
  oneOf,
  PersonId,
  queries,
  query,
  SessionId,
  type Static,
  str,
  ThingId,
  Workspace,
  withTicks,
  type WorkspaceId,
} from '@earendil-works/pi-roam/v1';
import {
  admitOwner,
  OwnerAccess,
  RequestOutcomeOf,
  ServerRuntime,
  SessionAccess,
} from '@earendil-works/pi-roam/v1/server';
import { AgentKind } from '@earendil-works/pi-roam/v1/sessions';
import { KurowireStore } from './store.ts';
import { GrantStore, type Binding } from './coordination-store.ts';
import { decisionMatter } from './decision-server.ts';
import type { Expected } from './decision.ts';
import { progress } from './notifications.ts';
import { kurowirePlugin } from './plugin.ts';
import { QuestionOwner, type Purpose, type Record } from './question-access.ts';
import { AskedStore } from './questions/store.ts';
import type { Matter, Asked } from './questions/kept.ts';
import { Queue } from './queue-contract.ts';
import type { PluginHost, Root } from './root.ts';
import { noticePrefix } from './trace-links.ts';
import { Traces } from './trace-store.ts';
import { DAY, MINUTE } from './time.ts';

// Only redacted transition records persist. Neither the native body nor a
// low-entropy hash of it belongs in the audit. Restart always loses authority.
const columns = {
  grant: str(),
  owner: PersonId,
  agent: SessionId,
  grid: ThingId,
  question: str(),
  action: str(),
  issued: EpochMs,
  expires: EpochMs,
  consumed: int(),
  revoked: int(),
};
const Audit = obj(columns);
type Audit = Static<typeof Audit>;
const Table = kurowirePlugin.table('question-consents', {
  version: 1,
  columns,
  key: ['grant'],
  indexes: { by_owner: ['owner', 'issued'] },
});
export const Consents = kurowirePlugin.local('question-consents-store', {
  version: 1,
  params: {},
  members: {
    rows: queries(Audit, { byOwner: obj({ owner: PersonId }) }),
    issue: method(Audit),
    change: method(obj({ grant: str(), owner: PersonId, op: oneOf('consume', 'check', 'revoke') }), Audit),
    history: method(obj({ owner: PersonId }), arr(Audit)),
  },
});
function check(ok: unknown): asserts ok {
  if (!ok) throw forbidden('Question access unavailable');
}
// These local subscriptions stay held through the last worker round trip.
const Guard = kurowirePlugin.local('question-guard', {
  version: 1,
  params: {
    agent: SessionId,
    operator: SessionId,
    owner: PersonId,
    source: ThingId,
    target: ThingId,
    generation: str(),
    question: str(),
    version: str(),
  },
  members: { valid: bool() },
});
function serveLedger(host: PluginHost) {
  host.serve(Guard, ({ agent, operator, owner, source, target, generation, question, version }, self) => {
    const routes = self.liveQuery(self.get(GrantStore, {}).grants.byAgent, { agent }, { first: 64 });
    const asked = self.liveQuery(
      self.get(AskedStore, {}).asked.of,
      { session: operator, live: true },
      { first: 500 },
    );
    const boards = self.get(KurowireStore, {}).boards.one;
    const from = self.liveQuery(boards, { grid: source }, { first: 1 });
    const to = self.liveQuery(boards, { grid: target }, { first: 1 });
    const authority = self.get(OwnerAccess, { callerKey: callerKeyOf({ kind: 'person', person: owner }) });
    return {
      valid: self.derive([routes, asked, from, to, authority.owner], ([r, q, a, b, ok]) => {
        const match = q.rows.find((row) => row.id === question);
        const start = a.rows[0]?.board,
          end = b.rows[0]?.board;
        return (
          ok &&
          !!start &&
          !!end &&
          !start.settings.frozen &&
          !end.settings.frozen &&
          !start.settings.hourly &&
          !end.settings.hourly &&
          start.agents.some((x) => x.id === agent) &&
          end.agents.some((x) => x.id === operator && x.operator) &&
          r.rows.some(
            (row) =>
              row.generation === generation && row.target === target && row.owner === owner && row.delegate,
          ) &&
          !!match &&
          !match.closed &&
          !match.sendings.length &&
          match.left.length === 1 &&
          match.left[0] === 0 &&
          match.all === 1 &&
          revision(match) === version
        );
      }),
    };
  });
  host.serve(Consents, (_, self) => {
    const table = self.table(Table);
    const history = (owner: PersonId) =>
      query(Table)
        .where((row) => eq(row.owner, owner))
        .orderBy((row) => row.issued, 'desc');
    return {
      rows: self.queries(
        table,
        { map: (row) => ({ ...row }), reads: Object.keys(columns) as (keyof Audit)[] },
        { byOwner: ({ owner }: { owner: PersonId }) => history(owner) },
      ),
      issue: (row, ctx) =>
        self.tx(async (tx) => {
          check(!(await tx.get(table, { grant: row.grant })));
          let count = 0;
          for await (const old of tx.rows(table, history(row.owner))) {
            if (++count >= 256) {
              check(old.expires <= epochNow());
              tx.delete(table, { grant: old.grant });
            }
          }
          check(row.expires > epochNow());
          tx.put(table, row);
          return null;
        }, ctx),
      history: ({ owner }, ctx) =>
        self.tx(async (tx) => {
          const rows = [];
          for await (const row of tx.rows(table, history(owner))) rows.push(row);
          return rows;
        }, ctx),
      change: ({ owner, grant, op }, ctx) =>
        self.tx(async (tx) => {
          const row = await tx.get(table, { grant });
          check(row && row.owner === owner);
          const at = epochNow();
          if (op === 'revoke') {
            const updated = { ...row, revoked: row.revoked || at };
            tx.put(table, updated);
            return updated;
          }
          check(!row.revoked && row.issued <= at && at < row.expires);
          if (op === 'check') {
            check(row.consumed);
            return row;
          }
          check(!row.consumed);
          const spent = { ...row, consumed: at };
          tx.put(table, spent);
          return spent;
        }, ctx),
    };
  });
}

type Permit = (binding: Binding, root: Root) => Promise<{ capped: boolean }>;
type Target = { project: WorkspaceId; expected: Expected };
type Call = { nonce: string; grant: string; grid: ThingId; request: string; choice?: number };
function revision(q: Asked) {
  check(!q.closed && !q.sendings.length && q.all === 1 && q.left.length === 1 && q.left[0] === 0);
  return JSON.stringify([q.id, q.grid, q.session, q.at, q.task, q.left, q.waits]);
}
async function live(
  owner: PersonId,
  { project, expected }: Target,
  root: Root,
  permit: Permit,
  worker = false,
) {
  const { session, id, grid } = expected;
  const traces = await root.get(Traces, {});
  const trace = await traces.forQuestion({ id }, root);
  check(trace && trace.target === grid && trace.operator === session);
  const { agent, request, generation, origin, destination } = trace;
  const binding = await (await root.get(GrantStore, {})).getGrant({ agent, target: grid }, root);
  check(
    binding?.delegate &&
      binding.operator === session &&
      binding.owner === owner &&
      binding.generation === generation &&
      binding.to === project,
  );
  const slug = request.slice(`manolo:grid:${generation}:`.length);
  check(request === `manolo:grid:${generation}:${slug}` && /^[a-zA-Z0-9_-]{1,64}$/.test(slug));
  check((await traces.status({ request }, root))?.phase === 'accepted');
  const q = (await progress(trace, root)).leadQuestions.get(id);
  check(
    q &&
      q.id === id &&
      q.session === session &&
      q.grid === grid &&
      JSON.stringify(q.left) === JSON.stringify(expected.left),
  );
  const version = revision(q);
  const links = trace.graph.links.filter((l) => l.kind === 'question' && l.id === id);
  check(links.length === 1 && links[0]!.session === session && links[0]!.input === links[0]!.parent);
  const guard = await root.get(Guard, {
    agent,
    operator: session,
    owner,
    source: binding.source,
    target: grid,
    generation,
    question: id,
    version,
  });
  const access = await root.get(SessionAccess, {
    session,
    callerKey: callerKeyOf({ kind: 'person', person: owner }),
  });
  const sourceAccess = await root.get(SessionAccess, {
    session: agent,
    callerKey: callerKeyOf({ kind: 'person', person: owner }),
  });
  const from = await root.get(Workspace, { workspace: binding.from });
  const to = await root.get(Workspace, { workspace: project });
  const sourceThing = sourceAccess.answer.value?.agentThing;
  const targetThing = access.answer.value?.agentThing;
  check(sourceThing && targetThing);
  const sourceAgent = withTicks(
    await root.get(AgentKind.contract, { workspace: agent, thing: sourceThing }),
    'read',
  );
  const targetAgent = withTicks(
    await root.get(AgentKind.contract, { workspace: session, thing: targetThing }),
    'read',
  );
  const outcome = await root.get(RequestOutcomeOf, { request: id });
  const source = await root.get(Queue, { session: agent });
  const target = await root.get(Queue, { session });
  check(!(await permit(binding, root)).capped);
  const [a, b] = await Promise.all([source.context({}, root), target.context({}, root)]);
  check(
    a.main === origin &&
      b.main === destination &&
      (!worker || !a.inputs.some((i) => i.startsWith(noticePrefix))),
  );
  const fresh = await (await root.get(AskedStore, {})).one({ id }, root);
  check(fresh && revision(fresh) === version && epochNow() < q.at + 90 * DAY);
  const valid = () => {
    check(
      sourceAgent?.state.value.kind === 'live' &&
        sourceAgent.main.value === origin &&
        targetAgent?.state.value.kind === 'live' &&
        targetAgent.main.value === destination,
    );
    check(
      sourceAccess.state.value.kind === 'live' &&
        sourceAccess.answer.value?.agentThing === sourceThing &&
        access.answer.value?.agentThing === targetThing,
    );
    for (const project of [from, to])
      check(project.state.value.kind === 'live' && project.info.value.present && project.info.value.private);
    const ticks = access.answer.value?.ticks;
    check(
      guard.state.value.kind === 'live' &&
        guard.valid.value &&
        !root.abortSignal?.aborted &&
        access.state.value.kind === 'live' &&
        ticks?.includes('read') &&
        ticks.includes('send') &&
        outcome.state.value.kind === 'live' &&
        outcome.outcome.value.kind === 'open',
    );
  };
  valid();
  return {
    valid,
    scope: {
      owner,
      sourceProject: binding.from,
      sourceGrid: binding.source,
      agent,
      sourceMain: origin,
      targetProject: project,
      grid,
      operator: session,
      targetMain: destination,
      generation,
      request: slug,
      created: trace.created,
      task: q.task,
      parent: links[0]!.parent,
      question: id,
      asked: q.at,
      left: q.left,
      waits: q.waits,
      heading: q.about,
      revision: version,
    },
  };
}

type Entry = {
  target: Target;
  scope: Awaited<ReturnType<typeof live>>['scope'];
  action: Purpose;
  matter: Matter;
  text: string;
  expires: EpochMs;
  deadline: number;
  state: 'review' | 'authorized' | 'spent';
  choice: number;
};
function record(row: Audit, entry?: Entry): Record {
  const { grant, agent, grid, question, action, expires } = row;
  const state = row.revoked
    ? row.consumed
      ? 'spent then revoked'
      : 'revoked'
    : expires <= epochNow()
      ? row.consumed
        ? 'spent then expired'
        : 'expired'
      : row.consumed
        ? 'spent'
        : entry
          ? 'authorized'
          : 'retired';
  return {
    grant,
    agent,
    grid,
    question,
    action: action as Purpose,
    request: entry?.scope.request ?? '',
    expires,
    state,
    choice: 0,
  };
}
export function serveQuestionAccess(host: PluginHost, permit: Permit) {
  serveLedger(host);
  // Scoped to this server setup, never global or restored from a database.
  const entries = new Map<string, Entry>();
  const instance = randomUUID();
  function current(grant: string) {
    const entry = entries.get(grant);
    check(entry && epochNow() < entry.expires && performance.now() < entry.deadline);
    return entry;
  }
  async function validate(entry: Entry, root: Root, worker = false) {
    const now = await live(entry.scope.owner, entry.target, root, permit, worker);
    check(JSON.stringify(now.scope) === JSON.stringify(entry.scope));
    return now.valid;
  }
  async function capture(owner: PersonId, target: Target, ctx: Root, root: Root) {
    const { expected, project } = target;
    const matter = await decisionMatter(expected.id, expected, project, ctx, root);
    const { scope, valid } = await live(owner, target, root, permit);
    const [one] = matter.questions;
    check(
      matter.questions.length === 1 &&
        one &&
        !one.several &&
        one.choices &&
        new Set(one.choices).size === one.choices.length &&
        !matter.look?.length,
    );
    check(scope.heading === matter.about && scope.waits === (matter.meanwhile === undefined));
    return { matter, scope, valid };
  }
  host.serve(
    QuestionOwner,
    (_, principal, __, self) => {
      check(principal.kind === 'person' && principal.signIn);
      const owner = principal.person;
      const runtime = self.registry(ServerRuntime);
      const rows = self.liveQuery(self.get(Consents, {}).rows.byOwner, { owner }, { first: 256 });
      function run<T>(ctx: Root, work: (root: Root) => Promise<T>) {
        check(ctx.principal?.kind === 'person' && ctx.principal.signIn && ctx.principal.person === owner);
        return runtime.value.host.root(work, ctx);
      }
      return {
        revoked: self.derive([rows], ([{ rows }]) => rows.filter((r) => r.revoked).map((r) => r.grant)),
        review: ({ action, project, expected }, ctx) =>
          run(ctx, async (root) => {
            const target = { project, expected };
            const { matter, scope } = await capture(owner, target, ctx, root);
            check(entries.size < 128);
            const grant = randomUUID(),
              expires = (epochNow() + 2 * MINUTE) as EpochMs;
            const text = JSON.stringify(
              {
                grant,
                instance,
                action,
                uses: 1,
                expires,
                ...scope,
                matter,
                permitted:
                  action === 'read'
                    ? 'Full question only'
                    : { nonbindingChoiceNumbers: matter.questions[0]!.choices!.map((_, i) => i + 1) },
                conditions:
                  'Unchanged private route, both mains, open original, no freeze or cap. No native answer or external authority.',
              },
              null,
              2,
            ).replace(
              /[\u061C\u200B-\u200F\u2028-\u202E\u2066-\u2069\uFEFF]/g,
              (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
            );
            check(text.length <= 32000);
            entries.set(grant, {
              target,
              scope,
              action,
              matter,
              text,
              expires,
              deadline: performance.now() + 2 * MINUTE,
              state: 'review',
              choice: 0,
            });
            setTimeout(() => entries.delete(grant), 2 * MINUTE).unref();
            return { grant, text };
          }),
        authorize: ({ grant, text }, ctx) =>
          run(ctx, async (root) => {
            const e = current(grant);
            check(e.state === 'review' && e.text === text && e.scope.owner === owner);
            const { matter, scope, valid } = await capture(owner, e.target, ctx, root);
            check(
              JSON.stringify(matter) === JSON.stringify(e.matter) &&
                JSON.stringify(scope) === JSON.stringify(e.scope),
            );
            const row = {
              grant,
              owner,
              agent: scope.agent,
              grid: scope.grid,
              question: scope.question,
              action: e.action,
              issued: epochNow(),
              expires: e.expires,
              consumed: 0,
              revoked: 0,
            };
            await (await root.get(Consents, {})).issue(row, root);
            valid();
            check(current(grant) === e);
            e.state = 'authorized';
            return record(row, e);
          }),
        revoke: ({ grant }, ctx) =>
          run(ctx, async (root) => {
            const row = await (await root.get(Consents, {})).change({ grant, owner, op: 'revoke' }, root);
            entries.delete(grant);
            return record(row);
          }),
        history: (_, ctx) =>
          run(ctx, async (root) =>
            (await (await root.get(Consents, {})).history({ owner }, root)).map((row) =>
              record(row, entries.get(row.grant)),
            ),
          ),
        advice: (target, ctx) =>
          run(ctx, async (root) => {
            const found = [...entries].filter(
              ([, e]) => e.choice && e.scope.owner === owner && e.scope.question === target.expected.id,
            );
            if (!found.length) return [];
            const { scope, matter, valid } = await capture(owner, target, ctx, root);
            const ledger = await root.get(Consents, {});
            const rows = [];
            for (const [grant, e] of found) {
              if (
                JSON.stringify(scope) !== JSON.stringify(e.scope) ||
                JSON.stringify(matter) !== JSON.stringify(e.matter)
              )
                continue;
              const row = await ledger.change({ grant, owner, op: 'check' }, root);
              if (current(grant) === e) rows.push({ ...record(row, e), choice: e.choice });
            }
            valid();
            return rows;
          }),
      };
    },
    {
      admit: (args, p, self) =>
        p.kind === 'person' && p.signIn ? admitOwner(args, p, self) : constant(deny('Sign in first')),
    },
  );

  function useQuestion(
    agent: SessionId,
    args: Call,
    action: 'read',
    ctx: Root,
    root: Root,
  ): Promise<{ revision: string; matter: string }>;
  function useQuestion(
    agent: SessionId,
    args: Call,
    action: 'recommend',
    ctx: Root,
    root: Root,
  ): Promise<{ status: 'nonbinding-only' }>;
  async function useQuestion(agent: SessionId, args: Call, action: Purpose, ctx: Root, root: Root) {
    const { grant, grid, request, choice } = args;
    const e = current(grant),
      scope = e.scope;
    check(
      ctx.principal?.kind === 'worker' &&
        ctx.principal.session === agent &&
        agent === scope.agent &&
        grid === scope.grid &&
        request === scope.request &&
        action === e.action &&
        e.state === 'authorized',
    );
    const queue = await root.get(Queue, { session: agent });
    const proof = {
      nonce: args.nonce,
      main: scope.sourceMain,
      owner: scope.owner,
      call: JSON.stringify([action, grant, grid, request, choice ?? 0]),
    };
    check(await queue.proveQuestion(proof, root));
    await validate(e, root, true);
    const ledger = await root.get(Consents, {});
    const key = { grant, owner: scope.owner };
    await ledger.change({ ...key, op: 'consume' }, root);
    e.state = 'spent';
    // Never return data on an uncertain commit or a failed second live check.
    const valid = await validate(e, root, true);
    check(await queue.proveQuestion(proof, root));
    await ledger.change({ ...key, op: 'check' }, root);
    valid();
    check(current(grant) === e && !ctx.abortSignal?.aborted);
    if (action === 'read') {
      entries.delete(grant);
      return { revision: scope.revision, matter: JSON.stringify(e.matter) };
    }
    // Check secret cardinality only after consumption. Identical acknowledgement
    // for an invalid index; no suggestion for it and no second probe.
    if (choice && Number.isInteger(choice) && choice > 0 && choice <= e.matter.questions[0]!.choices!.length)
      e.choice = choice;
    return { status: 'nonbinding-only' as const };
  }
  return useQuestion;
}
