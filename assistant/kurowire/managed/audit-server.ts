import { AuditReceipts, serveReceipts } from './audit-receipts.ts';
import { randomUUID } from 'node:crypto';
import {
  allow,
  bool,
  SessionId,
  ThingId,
  callerKeyOf,
  constant,
  deny,
  epochNow,
  forbidden,
  Workspace,
  withTicks,
} from '@earendil-works/pi-roam/v1';
import { admitOwner, OwnerAccess, ServerRuntime, SessionAccess } from '@earendil-works/pi-roam/v1/server';
import { AgentConversation, AgentKind, ROOT_MAIN } from '@earendil-works/pi-roam/v1/sessions';
import { AuditOwner, Auditor, WINDOW, LOOKBACK, TTL, type Scope, type Event } from './auditor.ts';
import { inWindow, scan } from './audit-events.ts';
import { GrantStore, MAX_GRANTS, ordinary, type Binding } from './coordination-store.ts';
import { requestsOf } from './deliver.ts';
import { kurowirePlugin } from './plugin.ts';
import { Queue } from './queue-contract.ts';
import type { PluginHost, Root } from './root.ts';
import { KurowireStore } from './store.ts';
import { Traces } from './trace-store.ts';
import { transcriptPage } from './transcript.ts';

const denied = () => forbidden('Lead audit unavailable');
function check(ok: unknown): asserts ok {
  if (!ok) throw denied();
}
type Permit = (binding: Binding, root: Root) => Promise<{ capped: boolean }>;
type Consent = {
  binding: Binding;
  scope: Scope;
  issued: ReturnType<typeof epochNow>;
  deadline: number;
  revoked: boolean;
  released: ReturnType<typeof epochNow>[];
  before?: number;
  gaps: boolean;
  finished: boolean;
};

// A ledger row alone is session-wide. Only join exact native return links
// in the selected delegation, never guess parentage from time or task text.
async function tasks({ scope: s, binding: b }: Consent, root: Root) {
  const events: Event[] = [];
  if (!s.request) return events;
  const request = `manolo:grid:${b.generation}:${s.request}`;
  const traces = await root.get(Traces, {});
  const t = await traces.find({ request }, root);
  check(
    t &&
      t.operator === s.operator &&
      t.target === s.target &&
      t.destination === s.conversation &&
      t.agent === s.agent &&
      t.generation === b.generation &&
      t.origin === ROOT_MAIN,
  );
  check((await traces.status({ request }, root))?.phase === 'accepted');
  await ordinary(root, ...t.graph.links.map((l) => l.session));
  const ids = new Set(
    t.graph.links.filter((l) => l.session === s.operator && l.kind === 'return').map((l) => l.id),
  );
  check(ids.size <= 32);
  const store = await root.get(KurowireStore, {});
  for (const id of ids) {
    const row = await store.task({ id }, root);
    if (!row || row.grid !== s.target || row.task.from !== s.operator || !/^[a-z0-9]{3,8}$/.test(id))
      continue;
    const exact = requestsOf(row.task);
    const link = t.graph.links.find(
      (l) =>
        l.kind === 'task' &&
        l.id === id &&
        l.session === row.task.to &&
        l.input === exact.task &&
        l.parent === request,
    );
    if (
      !link ||
      !t.graph.links.some(
        (l) =>
          l.parent === request &&
          l.id === id &&
          l.session === s.operator &&
          l.kind === 'return' &&
          exact.back.includes(l.input),
      )
    )
      continue;
    const { at, endedAt, state } = row.task;
    if (s.kinds.includes('delegation') && inWindow(s, at)) events.push({ kind: 'delegation', at, task: id });
    if (s.kinds.includes('return') && state !== 'open' && endedAt !== null && inWindow(s, endedAt))
      events.push({ kind: 'return', at: endedAt, task: id, state });
  }
  return events;
}

// Keep both boards subscribed while the worker proves the current invocation.
const Boards = kurowirePlugin.local('audit-boards', {
  version: 1,
  params: { agent: SessionId, operator: SessionId, source: ThingId, target: ThingId },
  members: { eligible: bool() },
});
export function serveAudit(host: PluginHost, permit: Permit) {
  host.serve(Boards, ({ agent, operator, source, target }, self) => {
    const boards = self.get(KurowireStore, {}).boards.one;
    const from = self.liveQuery(boards, { grid: source }, { first: 1 });
    const to = self.liveQuery(boards, { grid: target }, { first: 1 });
    return {
      eligible: self.derive([from, to], ([a, b]) => {
        const start = a.rows[0]?.board,
          end = b.rows[0]?.board;
        return (
          !!start &&
          !!end &&
          !start.settings.frozen &&
          !end.settings.frozen &&
          !start.settings.hourly &&
          !end.settings.hourly &&
          start.agents.some((x) => x.id === agent) &&
          end.agents.some((x) => x.id === operator && x.operator)
        );
      }),
    };
  });
  serveReceipts(host);
  // Restart retires authority; receipts alone can never authorize a page.
  const grants = new Map<string, Consent>();
  async function live(e: Consent, root: Root) {
    const { binding: b, scope: s } = e;
    check(!(await permit(b, root)).capped);
    const boards = await root.get(Boards, {
      agent: s.agent,
      operator: s.operator,
      source: s.source,
      target: s.target,
    });
    const callerKey = callerKeyOf({ kind: 'person', person: b.owner });
    const authority = await root.get(OwnerAccess, { callerKey });
    const projects = await Promise.all([b.from, b.to].map((workspace) => root.get(Workspace, { workspace })));
    const guards = await Promise.all(
      [s.agent, s.operator].map(async (session) => {
        const access = await root.get(SessionAccess, { session, callerKey });
        const thing = access.answer.value?.agentThing;
        check(thing);
        const agent = withTicks(await root.get(AgentKind.contract, { workspace: session, thing }), 'read');
        return () =>
          check(
            access.state.value.kind === 'live' &&
              access.answer.value?.agentThing === thing &&
              access.answer.value?.ticks.includes('read') &&
              agent?.state.value.kind === 'live' &&
              agent.main.value === ROOT_MAIN,
          );
      }),
    );
    return () => {
      check(boards.state.value.kind === 'live' && boards.eligible.value);
      check(authority.state.value.kind === 'live' && authority.owner.value);
      for (const p of projects)
        check(p.state.value.kind === 'live' && p.info.value.present && p.info.value.private);
      for (const guard of guards) guard();
      check(
        !root.abortSignal?.aborted &&
          !e.revoked &&
          !e.finished &&
          epochNow() >= e.issued &&
          epochNow() < s.expires &&
          performance.now() < e.deadline,
      );
    };
  }
  host.serve(
    AuditOwner,
    (_, principal, __, self) => {
      check(principal.kind === 'person' && principal.signIn);
      const owner = principal.person;
      const runtime = self.registry(ServerRuntime);
      const receipts = self.get(AuditReceipts, {});
      function signed(ctx: Root) {
        check(ctx.principal?.kind === 'person' && ctx.principal.signIn && ctx.principal.person === owner);
      }
      return {
        authorize: (scope, ctx) => {
          signed(ctx);
          return runtime.value.host.root(async (root) => {
            const { agent, target, source, operator, start, end, expires, kinds, request } = scope;
            const issued = epochNow();
            check(
              agent !== operator &&
                scope.conversation === ROOT_MAIN &&
                start < end &&
                end <= issued &&
                start >= issued - LOOKBACK &&
                end - start <= WINDOW &&
                (scope.upper === undefined || (scope.historical && request === undefined)) &&
                expires > issued &&
                expires - issued <= TTL,
            );
            check(
              new Set(kinds).size === kinds.length &&
                kinds.some((k) => k === 'delegation' || k === 'return') === (request !== undefined) &&
                (!request || /^[a-zA-Z0-9_-]+$/.test(request)),
            );
            const binding = await (await root.get(GrantStore, {})).getGrant({ agent, target }, root);
            check(
              binding &&
                binding.owner === owner &&
                binding.operator === operator &&
                binding.source === source,
            );
            const e: Consent = {
              binding,
              scope,
              issued,
              deadline: performance.now() + expires - issued,
              revoked: false,
              released: [],
              gaps: false,
              finished: false,
            };
            (await live(e, root))();
            const grant = randomUUID();
            const { request: _slug, ...metadata } = scope;
            await (
              await root.get(AuditReceipts, {})
            ).issue(
              {
                owner,
                record: { grant, scope: metadata, issued, attempts: 0, authorized: [], revoked: false },
              },
              root,
            );
            (await live(e, root))();
            grants.set(grant, e);
            setTimeout(() => grants.delete(grant), expires - issued).unref();
            return { grant };
          }, ctx);
        },
        revoke: ({ grant }, ctx) => {
          signed(ctx);
          const e = grants.get(grant);
          check(e?.binding.owner === owner);
          e.revoked = true;
          return receipts.change({ owner, grant, op: 'revoke', page: 0 }, ctx);
        },
        history: async (_, ctx) => {
          signed(ctx);
          return (await receipts.history({ owner }, ctx)).map((record) => ({
            record,
            retired: !grants.has(record.grant) || !!grants.get(record.grant)?.finished,
          }));
        },
      };
    },
    {
      admit: (args, p, self) =>
        p.kind === 'person' && p.signIn ? admitOwner(args, p, self) : constant(deny('Sign in first')),
    },
  );
  host.serve(
    Auditor,
    (_, __, { session }, self) => {
      const runtime = self.registry(ServerRuntime);
      const routes = self.liveQuery(
        self.get(GrantStore, {}).grants.byAgent,
        { agent: session },
        { first: MAX_GRANTS },
      );
      return {
        page: async ({ grid, grant, page, nonce }, ctx) => {
          try {
            const e = grants.get(grant);
            check(
              e &&
                ctx.principal?.kind === 'worker' &&
                ctx.principal.session === session &&
                session === e.scope.agent &&
                grid === e.scope.target,
            );

            return await runtime.value.host.root(async (root) => {
              const receipts = await root.get(AuditReceipts, {});
              const key = { grant, owner: e.binding.owner, page };
              await receipts.change({ ...key, op: 'attempt' }, root);
              const queue = await root.get(Queue, { session });
              const proof = {
                nonce,
                main: ROOT_MAIN,
                owner: e.binding.owner,
                call: JSON.stringify(['audit', grant, grid, String(page), 0]),
              };
              const validate = async () => {
                const valid = await live(e, root);
                check(await queue.proveQuestion(proof, root));
                return () => {
                  check(
                    routes.value.rows.some(
                      (row) =>
                        row.generation === e.binding.generation &&
                        row.owner === e.binding.owner &&
                        row.target === grid,
                    ),
                  );
                  valid();
                  check(page === e.released.length + 1 && !ctx.abortSignal?.aborted);
                };
              };
              check(
                page === e.released.length + 1 && !e.revoked && !e.finished && epochNow() < e.scope.expires,
              );
              (await validate())();
              const events = page === 1 ? await tasks(e, root) : [];
              const { operator, conversation, kinds } = e.scope;
              const anchored = e.scope.upper !== undefined;
              let more = false,
                truncated = false,
                gaps = e.gaps,
                before = e.before;
              if (kinds.some((k) => k !== 'delegation' && k !== 'return')) {
                const feed = withTicks(
                  await root.get(AgentConversation, { session: operator, conversation }),
                  'read',
                );
                check(feed);
                // No native time seek. An owner may pin an inclusive entry ceiling;
                // only the server advances it. Never infer time from entry order.
                if (page === 1 && e.scope.upper !== undefined) before = e.scope.upper + 1;
                const batch = await scan(e.scope, page, before, async (cursor) => {
                  (await validate())();
                  return transcriptPage(feed, cursor, root);
                });
                events.push(...batch.events);
                before = batch.before;
                more = batch.more;
                truncated = batch.truncated;
                gaps ||= batch.gaps;
              }
              (await validate())();
              // Commit before release. On any uncertainty refuse the page, never replay it.
              await receipts.change({ ...key, op: 'authorize' }, root);
              const canRelease = await validate();
              canRelease();
              check(
                !e.revoked && !e.finished && page === e.released.length + 1 && epochNow() < e.scope.expires,
              );
              e.released.push(epochNow());
              e.finished = !more;
              if (more) e.before = before!;
              e.gaps = gaps;
              return { events, more, truncated, anchored, gaps };
            }, ctx);
          } catch {
            throw denied();
          }
        },
      };
    },
    { admit: (_, p) => constant(p.kind === 'worker' ? allow({ session: p.session }) : deny('Workers only')) },
  );
}
