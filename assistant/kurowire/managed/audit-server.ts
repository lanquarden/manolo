import { AuditReceipts, serveReceipts } from './audit-receipts.ts';
import { randomUUID } from 'node:crypto';
import {
  allow,
  bool,
  type PersonId,
  PI_WORKSPACE,
  NO_THING,
  ShareList,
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
import {
  Gives,
  RolePersons,
  admitOwner,
  OwnerAccess,
  ServerRuntime,
  SessionAccess,
} from '@earendil-works/pi-roam/v1/server';
import { AgentConversation, AgentKind, ROOT_MAIN } from '@earendil-works/pi-roam/v1/sessions';
import {
  atReceiptLimit,
  InvestigationOwner,
  Investigation,
  type Progress,
  type Plan,
  AuditOwner,
  Auditor,
  WINDOW,
  LOOKBACK,
  TTL,
  type Scope,
  type Event,
} from './auditor.ts';
import {
  startInventory,
  addInventoryPage,
  inventorySummary,
  inventory,
  excerpt,
  projectContent,
  type Inventory,
  inWindow,
  scan,
} from './audit-events.ts';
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
  const investigations = serveInvestigations(host);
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
            retired: record.investigation
              ? !investigations(record.grant)
              : !grants.has(record.grant) || !!grants.get(record.grant)?.finished,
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

import { endpoint } from './coordination-server.ts';
import { GridKind } from './contract.ts';
import { inputAuthor } from '@earendil-works/pi-roam/v1/harness';

// Unlike v1 there is no coordination row and no operator privilege. Check
// tombstones as live subscriptions as well as ordinary() at every barrier.
const SessionFence = kurowirePlugin.local('investigation-fence', {
  version: 1,
  params: { session: SessionId, grid: ThingId },
  members: { eligible: bool() },
});
// Read the entire native share list of the agent thing, not workspace
// privacy flags or just locally-set rows. The list includes inherited roles
// and elevations, including grants to agents not in a Kurowire grid.
// A person can get ticks through combined group membership. Cover the whole
// installation, not just direct rows in this session. Keep all answers alive
// and compare the complete sorted roster again after the last await.
// Never accept a client-supplied identity as evidence of readership. Derive
// the existing agent from native effective shares and verify the deciding
// Admin row is at Pi itself, not a local grant or temporary elevation.
const ReaderFence = kurowirePlugin.local('investigation-reader-fence', {
  version: 1,
  params: { session: SessionId },
  members: { ordinary: bool() },
});
type AudienceBinding = { reader?: SessionId; name?: string; prints: Map<SessionId, string> };
async function audienceGuard(
  owner: PersonId,
  session: SessionId,
  thing: ThingId,
  root: Root,
  binding?: AudienceBinding,
) {
  const audience = await root.get(ShareList, { workspace: session, thing });
  await audience.list.watch(root);
  const pi = binding ? await root.get(Workspace, { workspace: PI_WORKSPACE }) : undefined;
  const third = binding
    ? audience.list.value.rows.find(({ party }) => party.kind === 'agent' && party.session !== session)?.party
    : undefined;
  const id = third?.kind === 'agent' ? third.session : undefined;
  if (binding) check(id);
  const seal = id ? await root.get(ReaderFence, { session: id }) : undefined;
  const sessionRoles = id ? await root.get(ShareList, { workspace: session, thing: NO_THING }) : undefined;
  if (sessionRoles) await sessionRoles.list.watch(root);
  const inherited = id
    ? await root.get(SessionAccess, { session, callerKey: callerKeyOf({ kind: 'agent', session: id }) })
    : undefined;
  const visible = id
    ? await root.get(SessionAccess, {
        session: id,
        callerKey: callerKeyOf({ kind: 'person', person: owner }),
      })
    : undefined;
  function exclusive() {
    const rows = audience.list.value.rows;
    if (binding) {
      const actor = rows.find(({ party }) => party.kind === 'agent' && party.session === id);
      check(
        id &&
          pi &&
          inherited &&
          visible &&
          seal &&
          seal.ordinary.value &&
          sessionRoles &&
          [pi, inherited, visible, seal, sessionRoles].every((x) => x.state.value.kind === 'live') &&
          pi.info.value.present &&
          pi.info.value.parent === null &&
          actor &&
          actor.from === pi.info.value.workspace &&
          sessionRoles.list.value.rows.some(
            (row) =>
              row.party.kind === 'agent' &&
              row.party.session === id &&
              !row.rowHere &&
              row.elevation === null &&
              row.role === 'admin' &&
              row.from === pi.info.value.workspace,
          ) &&
          actor.role === 'admin' &&
          actor.set === 'admin' &&
          !actor.rowHere &&
          !actor.unnamed &&
          actor.name.trim() &&
          rows.every((r) => r.elevation === null) &&
          visible.answer.value?.ticks.includes('read') &&
          inherited.answer.value?.agentThing === thing &&
          inherited.answer.value.ticks.includes('read'),
      );
      const print = JSON.stringify([
        thing,
        rows,
        sessionRoles.list.value.rows.filter((r) => r.party.kind === 'agent' && r.party.session === id),
        inherited.answer.value,
        visible.answer.value,
      ]);
      if (!binding.reader) {
        binding.reader = id;
        binding.name = actor.name;
      }
      check(binding.reader === id && binding.name === actor.name);
      if (!binding.prints.has(session)) binding.prints.set(session, print);
      check(binding.prints.get(session) === print);
    }
    return (
      rows.length === (binding ? 3 : 2) &&
      rows.some(({ party }) => party.kind === 'person' && party.person === owner) &&
      rows.some(({ party }) => party.kind === 'agent' && party.session === session)
    );
  }
  const roster = await root.get(RolePersons, { workspace: PI_WORKSPACE });
  await roster.persons.watch(root);
  const people = [...roster.persons.value];
  check(people.includes(owner) && people.length <= 64 && exclusive());
  const others = await Promise.all(
    people
      .filter((person) => person !== owner)
      .map((person) =>
        root.get(SessionAccess, { session, callerKey: callerKeyOf({ kind: 'person', person }) }),
      ),
  );
  return () => {
    const now = roster.persons.value;
    check(
      audience.state.value.kind === 'live' &&
        exclusive() &&
        roster.state.value.kind === 'live' &&
        now.length === people.length &&
        now.every((person, i) => person === people[i]) &&
        others.every(
          (access) => access.state.value.kind === 'live' && !access.answer.value?.ticks.includes('read'),
        ),
    );
  };
}
type Pair = Pick<Plan, 'agent' | 'source' | 'operator' | 'target' | 'conversation'>;
type Run = {
  owner: PersonId;
  plan: Plan;
  binding?: AudienceBinding;
  progress: Progress;
  state: Inventory;
  launch: string;
  issued: number;
  deadline: number;
  busy: boolean;
  acknowledgement?: string;
};
const duration = (extended: boolean) => (extended ? 86400000 : 15 * 60000);
const cancelled = (r: Run) => r.progress.reason === 'cancelled';
const active = (r: Run) =>
  ['ready', 'scanning', 'awaiting'].includes(r.progress.reason) &&
  epochNow() >= r.issued &&
  epochNow() < r.progress.expires &&
  performance.now() < r.deadline;
async function scopeGuard(owner: PersonId, p: Pair, root: Root, binding?: AudienceBinding) {
  check(
    p.agent !== p.operator &&
      /^[1-9]\d*$/.test(p.conversation) &&
      Number.isSafeInteger(Number(p.conversation)),
  );
  const key = callerKeyOf({ kind: 'person', person: owner });
  const authority = await root.get(OwnerAccess, { callerKey: key });
  const checks = await Promise.all(
    (
      [
        [p.agent, p.source],
        [p.operator, p.target],
      ] as const
    ).map(async ([session, grid]) => {
      const { place } = await endpoint(owner, grid, session, root);
      const fence = await root.get(SessionFence, { session, grid });
      const project = await root.get(Workspace, { workspace: place });
      const workspace = await root.get(Workspace, { workspace: session });
      const admin = await root.get(Gives, { workspace: place, callerKey: key });
      const rights = await root.get(Gives, { workspace: session, callerKey: key });
      const worker = await root.get(Gives, {
        workspace: session,
        callerKey: callerKeyOf({ kind: 'agent', session }),
      });
      const access = await root.get(SessionAccess, { session, callerKey: key });
      const thing = access.answer.value?.agentThing;
      check(thing);
      const exclusive = await audienceGuard(owner, session, thing, root, binding);
      exclusive();
      const agent = withTicks(await root.get(AgentKind.contract, { workspace: session, thing }), 'read');
      check(agent);
      return () => {
        exclusive();
        const w = workspace.info.value,
          pro = project.info.value,
          ticks = access.answer.value?.ticks;
        const board = admin.answers.value[grid],
          use = worker.answers.value[grid];
        check(
          [workspace, project, admin, rights, worker, agent, access, fence].every(
            (x) => x.state.value.kind === 'live',
          ) &&
            fence.eligible.value &&
            w.present &&
            w.private &&
            w.parent === place &&
            pro.present &&
            pro.private &&
            admin.answers.value[place]?.ticks.includes('share') &&
            rights.answers.value[session]?.ticks.includes('rename') &&
            board?.kind === GridKind.name &&
            board.depth === 0 &&
            board.ticks.includes('edit') &&
            use?.kind === GridKind.name &&
            use.depth === 1 &&
            use.ticks.includes('use') &&
            access.answer.value?.agentThing === thing &&
            ticks?.includes('read') &&
            (session !== p.agent || (ticks.includes('send') && agent.main.value === ROOT_MAIN)),
        );
      };
    }),
  );
  return () => {
    check(!root.abortSignal?.aborted && authority.state.value.kind === 'live' && authority.owner.value);
    for (const guard of checks) guard();
  };
}
async function reader(p: Pair, root: Root) {
  const feed = withTicks(
    await root.get(AgentConversation, { session: p.operator, conversation: p.conversation }),
    'read',
  );
  check(feed);
  return feed;
}
async function exactRow(p: Pair, id: number, root: Root) {
  const feed = await reader(p, root);
  const { items } = await feed.entries(
    { minEntry: id as never, maxEntry: id as never, order: 'descending', limit: 1 },
    root,
  );
  const row = items[0] as
    { id: number; conversationId: number; kind: string; model?: { timestamp: number }[] } | undefined;
  check(row?.id === id && String(row.conversationId) === p.conversation);
  return row;
}
async function recorded(
  owner: PersonId,
  p: Pair,
  choice: { entry: number; requestId: string; approvedText?: string },
  root: Root,
) {
  const { entry, requestId, approvedText } = choice;
  check(p.conversation === ROOT_MAIN && /^[a-zA-Z0-9_-]+$/.test(requestId));
  const queue = await root.get(Queue, { session: p.operator });
  check(
    (await queue.auditSubmission(
      { conversation: p.conversation, requests: [`sessions:${owner}:${requestId}`] },
      root,
    )) === entry,
  );
  const row = await exactRow(p, entry, root),
    author = inputAuthor(row),
    at = row.model?.[0]?.timestamp;
  check(
    author?.kind === 'person' &&
      author.person === owner &&
      at !== undefined &&
      Number.isSafeInteger(at) &&
      at >= 0 &&
      at < Number.MAX_SAFE_INTEGER,
  );
  const scope = {
    entry,
    conversation: p.conversation,
    owner,
    session: p.operator,
    start: at,
    end: at + 1,
    mode: 'content',
    kind: 'instruction',
  };
  const text =
    approvedText === undefined
      ? excerpt(row, scope)
      : projectContent(
          { ...scope, approvedText },
          { session: p.operator, conversation: p.conversation, owner, provenance: 'owner-only' },
          row,
        )?.text;
  check(text);
  return { text, at };
}

// Only the native assign_task result can name ledger rows. An exact native
// submission link proves a return reached this conversation, not that it was read.
async function taskEvents(items: unknown[], r: Run, root: Root) {
  const { operator, target, kinds, conversation } = r.plan;
  const events: Event[] = [];
  let gaps = false;
  if (!kinds.includes('delegation') && !kinds.includes('return')) return { events, gaps };
  const store = await root.get(KurowireStore, {}),
    queue = await root.get(Queue, { session: operator });
  const inRange = (t: number) =>
    Number.isSafeInteger(t) && t >= (r.plan.start ?? 0) && t < (r.plan.end ?? Number.MAX_SAFE_INTEGER);
  let remaining = 100;
  for (const row of items as {
    kind: string;
    id: number;
    conversationId: number;
    model?: {
      toolName: string;
      role: string;
      isError: boolean;
      content?: { type: string; text: string }[];
      timestamp: number;
    }[];
  }[]) {
    const m = row.model?.[0];
    if (
      row.kind !== 'pi.tool-result' ||
      String(row.conversationId) !== conversation ||
      m?.role !== 'toolResult' ||
      m.toolName !== 'assign_task' ||
      m.isError !== false
    )
      continue;
    const body = m.content?.[0];
    if (
      !inRange(m.timestamp) ||
      m.content?.length !== 1 ||
      body?.type !== 'text' ||
      typeof body.text !== 'string' ||
      !/^\{"tasks":\["[a-z0-9]{3,8}"(?:,"[a-z0-9]{3,8}"){0,49}\]\}$/.test(body.text)
    ) {
      gaps = true;
      continue;
    }
    for (const id of new Set<string>(JSON.parse(body.text).tasks)) {
      if (remaining-- <= 0) {
        gaps = true;
        continue;
      }
      const found = await store.task({ id }, root);
      if (!found || found.grid !== target || found.task.from !== operator || found.task.id !== id) {
        gaps = true;
        continue;
      }
      const task = found.task;
      await ordinary(root, task.to);
      if (kinds.includes('delegation') && inRange(task.at))
        events.push({ entry: row.id, kind: 'delegation', at: task.at, task: id });
      if (
        kinds.includes('return') &&
        task.state !== 'open' &&
        task.endedAt !== null &&
        inRange(task.endedAt)
      ) {
        const at = await queue.auditSubmission({ conversation, requests: [...requestsOf(task).back] }, root);
        if (at <= row.id || at > r.progress.upper) {
          gaps = true;
          continue;
        }
        events.push({ entry: row.id, kind: 'return', at: task.endedAt, task: id, state: task.state });
      }
    }
  }
  return { events, gaps };
}
function serveInvestigations(host: PluginHost) {
  host.serve(ReaderFence, ({ session }, self) => {
    const sealed = self.liveQuery(self.get(GrantStore, {}).seals.one, { session }, { first: 1 });
    return { ordinary: self.derive([sealed], ([rows]) => rows.rows.length === 0) };
  });
  host.serve(SessionFence, ({ session, grid }, self) => {
    const boards = self.liveQuery(self.get(KurowireStore, {}).boards.one, { grid }, { first: 1 });
    const sealed = self.liveQuery(self.get(GrantStore, {}).seals.one, { session }, { first: 1 });
    return {
      eligible: self.derive([boards, sealed], ([a, b]) => {
        const board = a.rows[0]?.board;
        return (
          b.rows.length === 0 &&
          !!board &&
          !board.settings.frozen &&
          !board.settings.hourly &&
          board.agents.some((x) => x.id === session)
        );
      }),
    };
  });
  const runs = new Map<string, Run>();
  // Retain a bounded, volatile metadata checkpoint, never the consented input,
  // after timeout. A fresh signed approval must mint a different grant.
  const keep = (r: Run) => {
    const grant = r.progress.grant;
    runs.set(grant, r);
    setTimeout(
      () => {
        if (runs.get(grant) !== r) return;
        delete r.plan.content;
        if (['ready', 'scanning'].includes(r.progress.reason)) r.progress.reason = 'expired';
        if (r.progress.reason === 'awaiting') r.progress.reason = 'failed';
        delete r.acknowledgement;
      },
      Math.max(1, r.progress.expires - epochNow()),
    ).unref();
  };
  const prune = async (owner: PersonId, root: Root) => {
    const records = await (await root.get(AuditReceipts, {})).history({ owner }, root);
    const retained = new Set(records.map((x) => x.grant));
    for (const [grant, r] of runs)
      if (r.owner === owner && !active(r) && !retained.has(grant)) runs.delete(grant);
  };
  const renewable = (r: Run) =>
    !r.busy &&
    !r.binding &&
    !r.progress.contentEntry &&
    r.progress.more &&
    (r.progress.reason === 'expired' || (!active(r) && ['ready', 'scanning'].includes(r.progress.reason))) &&
    epochNow() >= r.progress.expires;
  host.serve(
    InvestigationOwner,
    (_, principal, __, self) => {
      check(principal.kind === 'person' && principal.signIn);
      const owner = principal.person,
        runtime = self.registry(ServerRuntime),
        receipts = self.get(AuditReceipts, {});
      const signed = (ctx: Root) =>
        check(
          ctx.principal?.kind === 'person' &&
            ctx.principal.signIn &&
            ctx.principal.person === owner &&
            !ctx.abortSignal?.aborted,
        );
      // One outstanding review per signed owner object, volatile and burned
      // synchronously before any await. The ticket is never a worker grant.
      let pending:
        | {
            signIn: string;
            ticket: string;
            scope: string;
            binding: AudienceBinding;
            until: number;
            upper: number;
            lower: number;
          }
        | undefined;
      const keyOf = (p: Plan) =>
        JSON.stringify([
          p.agent,
          p.operator,
          p.source,
          p.target,
          p.conversation,
          p.range,
          p.start,
          p.end,
          p.kinds,
        ]);
      async function baseline(p: Plan, root: Root, binding?: AudienceBinding) {
        const { agent, operator, source, target, conversation, kinds, range } = p;
        const store = await root.get(AuditReceipts, {});
        let lower = 0;
        if (range === 'since') {
          const prior = (await store.history({ owner }, root))
            .filter((row) => {
              const s = row.scope,
                v = row.investigation;
              return (
                v?.completed !== undefined &&
                v.reader === binding?.reader &&
                v.range !== 'custom' &&
                !row.revoked &&
                s.agent === agent &&
                s.operator === operator &&
                s.source === source &&
                s.target === target &&
                s.conversation === conversation &&
                s.kinds.length === kinds.length &&
                kinds.every((k) => s.kinds.includes(k))
              );
            })
            .sort((a, b) => b.investigation!.completed! - a.investigation!.completed!)[0];
          check(prior);
          lower = prior.scope.upper ?? 0;
        }

        return lower;
      }
      return {
        reviewReader: async (p, ctx) => {
          signed(ctx);
          pending = undefined;
          check(ctx.principal?.kind === 'person' && ctx.principal.signIn);
          const signIn = ctx.principal.signIn;
          try {
            return await runtime.value.host.root(async (root) => {
              const binding: AudienceBinding = { prints: new Map() };
              const guard = await scopeGuard(owner, p, root, binding);
              guard();
              const lower = await baseline(p, root, binding);
              const feed = await reader(p, root);
              guard();
              const head = await feed.entries({ order: 'descending', limit: 1 }, root);
              const upper = head.items.length ? (head.items[0] as { id: number }).id : 0;
              check(Number.isSafeInteger(upper) && upper >= lower && upper < Number.MAX_SAFE_INTEGER);
              guard();
              signed(ctx);
              check(binding.reader && binding.name && binding.prints.size === 2);
              const ticket = randomUUID();
              pending = {
                signIn,
                ticket,
                scope: keyOf(p),
                binding,
                until: performance.now() + 120000,
                upper,
                lower,
              };
              return { ticket, reader: binding.reader, name: binding.name, upper, lower };
            }, ctx);
          } catch {
            throw denied();
          }
        },
        eligible: async ({ candidates, includeInherited }, ctx) => {
          signed(ctx);
          return runtime.value.host.root(async (root) => {
            const allowed = [];
            for (const candidate of candidates) {
              const { session, grid } = candidate;
              try {
                await endpoint(owner, grid, session, root);
                const w = await root.get(Workspace, { workspace: session });
                const fence = await root.get(SessionFence, { session, grid });
                if (w.info.value.present && w.info.value.private && fence.eligible.value) {
                  const access = await root.get(SessionAccess, {
                    session,
                    callerKey: callerKeyOf({ kind: 'person', person: owner }),
                  });
                  const thing = access.answer.value?.agentThing;
                  check(thing && access.answer.value?.ticks.includes('read'));
                  (
                    await audienceGuard(
                      owner,
                      session,
                      thing,
                      root,
                      includeInherited ? { prints: new Map() } : undefined,
                    )
                  )();
                  allowed.push(candidate);
                }
              } catch {
                /* Ineligible or uncertain: never offer it. */
              }
            }
            signed(ctx);
            return allowed;
          }, ctx);
        },
        preview: async (p, ctx) => {
          signed(ctx);
          try {
            return await runtime.value.host.root(async (root) => {
              (await scopeGuard(owner, p, root))();
              const { text } = await recorded(owner, p, p, root);
              (await scopeGuard(owner, p, root))();
              signed(ctx);
              return text;
            }, ctx);
          } catch {
            throw denied();
          }
        },
        start: async (p, ctx) => {
          signed(ctx);
          const { readerApproval, ...approved } = p;
          const review = readerApproval ? pending : undefined;
          if (readerApproval) {
            pending = undefined;
            check(
              review &&
                ctx.principal?.kind === 'person' &&
                ctx.principal.signIn === review.signIn &&
                !p.extended &&
                !p.content &&
                review.until > performance.now() &&
                review.scope === keyOf(p) &&
                review.ticket === readerApproval.ticket &&
                review.binding.reader === readerApproval.reader &&
                review.upper === readerApproval.upper &&
                review.lower === readerApproval.lower,
            );
          }
          const binding = review?.binding;
          try {
            return await runtime.value.host.root(async (root) => {
              const { agent, operator, source, target, conversation, kinds, range } = p;
              const extended = p.extended === true,
                issued = epochNow(),
                expires = (issued + duration(extended)) as typeof issued;
              const deadline = performance.now() + duration(extended);
              check(new Set(kinds).size === kinds.length && (!p.content || !extended));
              if (range === 'custom')
                check(p.start !== undefined && p.end !== undefined && p.start < p.end && p.end <= issued);
              else check(p.start === undefined && p.end === undefined);
              (await scopeGuard(owner, p, root, binding))();
              const store = await root.get(AuditReceipts, {});
              const lower = await baseline(p, root, binding);
              const feed = await reader(p, root);
              (await scopeGuard(owner, p, root, binding))();
              const head = await feed.entries({ order: 'descending', limit: 1 }, root);
              const upper = head.items.length ? (head.items[0] as { id: number }).id : 0;
              check(Number.isSafeInteger(upper) && upper >= lower && upper < Number.MAX_SAFE_INTEGER);
              if (review) check(review.upper === upper && review.lower === lower);
              const grant = randomUUID(),
                state = startInventory(upper, kinds);
              const contentEntry = p.content?.entry;
              if (p.content) {
                check(p.content.entry > lower && p.content.entry <= upper);
                const { at } = await recorded(owner, p, p.content, root);
                check(at >= (p.start ?? 0) && at < (p.end ?? Number.MAX_SAFE_INTEGER));
              }
              const meta = {
                ...(binding?.reader ? { reader: binding.reader } : {}),
                range,
                extended,
                lower,
                scanned: 0,
                gaps: false,
                ...(contentEntry === undefined ? {} : { contentEntry }),
              };
              const scope = {
                agent,
                operator,
                source,
                target,
                conversation,
                kinds,
                start: p.start ?? (0 as typeof issued),
                end: p.end ?? issued,
                expires,
                ...(upper ? { upper } : {}),
              };
              await store.issue(
                {
                  owner,
                  record: {
                    grant,
                    scope,
                    issued,
                    revoked: false,
                    attempts: 0,
                    authorized: [],
                    investigation: { ...meta, batches: 0 },
                  },
                },
                root,
              );
              (await scopeGuard(owner, p, root, binding))();
              signed(ctx);
              check(epochNow() < expires);
              const { content: _content, ...safe } = approved;
              const progress: Progress = {
                ...safe,
                ...meta,
                upper,
                expires,
                grant,
                page: 1,
                more: upper > lower,
                summary: '',
                reason: 'ready',
              };
              await prune(owner, root);
              (await scopeGuard(owner, p, root, binding))();
              signed(ctx);
              check(!review || performance.now() < review.until);
              keep({
                owner,
                plan: approved,
                ...(binding ? { binding } : {}),
                issued,
                deadline,
                launch: grant,
                state,
                progress,
                busy: false,
              });

              return { grant, upper };
            }, ctx);
          } catch (error) {
            if (atReceiptLimit(error)) throw error;
            throw denied();
          }
        },
        renew: async ({ grant: old }, ctx) => {
          signed(ctx);
          const previous = runs.get(old);
          check(previous?.owner === owner && renewable(previous));
          previous.busy = true;
          try {
            return await runtime.value.host.root(async (root) => {
              const guard = await scopeGuard(owner, previous.plan, root);
              guard();
              const store = await root.get(AuditReceipts, {});
              const record = (await store.history({ owner }, root)).find((row) => row.grant === old);
              check(
                record?.investigation &&
                  !record.revoked &&
                  !record.investigation.completed &&
                  record.investigation.scanned === previous.state.scanned,
              );
              const grant = randomUUID(),
                issued = epochNow(),
                expires = (issued + duration(false)) as typeof issued;
              const plan = { ...previous.plan, extended: false };
              const progress = {
                ...previous.progress,
                grant,
                expires,
                extended: false,
                page: 1,
                reason: 'ready' as const,
              };
              await store.issue(
                {
                  owner,
                  record: {
                    grant,
                    issued,
                    scope: { ...record.scope, expires },
                    revoked: false,
                    attempts: 0,
                    authorized: [],
                    investigation: { ...record.investigation, batches: 0, extended: false },
                  },
                },
                root,
              );
              await prune(owner, root);
              guard();
              signed(ctx);
              check(previous.progress.reason !== 'cancelled' && epochNow() < expires);
              previous.progress.reason = 'retired';
              keep({
                owner,
                plan,
                progress,
                state: previous.state,
                launch: grant,
                issued,
                deadline: performance.now() + duration(false),
                busy: false,
              });
              return { grant, upper: progress.upper };
            }, ctx);
          } finally {
            previous.busy = false;
          }
        },
        resume: async ({ grant }, ctx) => {
          signed(ctx);
          const r = runs.get(grant);
          check(r?.owner === owner && !r.binding && active(r) && r.progress.reason !== 'awaiting' && !r.busy);
          return runtime.value.host.root(async (root) => {
            (await scopeGuard(owner, r.plan, root))();
            signed(ctx);
            check(active(r) && r.progress.reason !== 'awaiting' && !r.busy);
            r.launch = randomUUID();
            return { requestId: r.launch, page: r.progress.page };
          }, ctx);
        },
        cancel: async ({ grant }, ctx) => {
          signed(ctx);
          const r = runs.get(grant);
          check(r?.owner === owner && active(r));
          r.progress.reason = 'cancelled';
          delete r.plan.content;
          return receipts.change({ owner, grant, op: 'revoke', page: 0 }, ctx);
        },
        progress: async (_, ctx) => {
          signed(ctx);
          const rows = await receipts.history({ owner }, ctx);
          signed(ctx);
          const out: Progress[] = [];
          for (const row of rows) {
            const v = row.investigation;
            if (!v) continue;
            const r = runs.get(row.grant);
            if (r?.owner === owner) {
              out.push({
                ...r.progress,
                renewable: renewable(r),
                ...(!active(r) && ['ready', 'scanning'].includes(r.progress.reason)
                  ? { reason: 'expired' as const }
                  : {}),
              });
              continue;
            }
            const { agent, source, operator, target, conversation, kinds, start, end, expires } = row.scope;
            out.push({
              grant: row.grant,
              agent,
              source,
              operator,
              target,
              conversation,
              kinds,
              expires,
              upper: row.scope.upper ?? 0,
              lower: v.lower,
              ...(v.reader ? { reader: v.reader } : {}),
              range: v.range,
              ...(v.range === 'custom' ? { start, end } : {}),
              ...(v.contentEntry ? { contentEntry: v.contentEntry } : {}),
              scanned: v.scanned,
              gaps: v.gaps,
              extended: v.extended,
              page: v.batches + 1,
              more: !v.completed,
              summary: '',
              reason: row.revoked
                ? 'cancelled'
                : v.completed
                  ? 'exhausted'
                  : expires <= epochNow()
                    ? 'expired'
                    : 'retired',
            });
          }
          return out;
        },
      };
    },
    {
      admit: (args, p, self) =>
        p.kind === 'person' && p.signIn ? admitOwner(args, p, self) : constant(deny('Sign in first')),
    },
  );
  host.serve(
    Investigation,
    (_, __, { session }, self) => {
      const runtime = self.registry(ServerRuntime);
      return {
        acknowledge: async ({ grant, page, nonce }, ctx) => {
          const r = runs.get(grant);
          check(
            r &&
              ctx.principal?.kind === 'worker' &&
              ctx.principal.session === session &&
              session === r.plan.agent &&
              active(r) &&
              !r.busy &&
              r.progress.reason === 'awaiting' &&
              r.progress.page === page + 1 &&
              r.acknowledgement === nonce,
          );
          r.busy = true;
          try {
            return await runtime.value.host.root(async (root) => {
              const live = await scopeGuard(r.owner, r.plan, root, r.binding);
              const queue = await root.get(Queue, { session });
              const receipts = await root.get(AuditReceipts, {});
              check(
                await queue.proveQuestion(
                  {
                    nonce,
                    main: ROOT_MAIN,
                    owner: r.owner,
                    direct: true,
                    ...(r.progress.extended ? {} : { launch: r.launch }),
                    call: JSON.stringify(['investigate', grant, '', String(page), 0]),
                  },
                  root,
                ),
              );
              live();
              check(active(r) && !ctx.abortSignal?.aborted && r.acknowledgement === nonce);
              await receipts.change({ owner: r.owner, grant, page, op: 'complete' }, root);
              // The receipt transaction is the sole decision point. A clock
              // tick after its commit cannot turn a committed acknowledgment
              // into a denial. Explicit cancellation still wins independently.
              if (!cancelled(r)) r.progress.reason = 'exhausted';
              return null;
            }, ctx);
          } catch {
            if (active(r)) r.progress.reason = 'failed';
            throw denied();
          } finally {
            delete r.acknowledgement;
            r.busy = false;
          }
        },
        page: async ({ grant, page, nonce, entry }, ctx) => {
          const r = runs.get(grant);
          check(
            r &&
              ctx.principal?.kind === 'worker' &&
              ctx.principal.session === session &&
              session === r.plan.agent &&
              active(r) &&
              r.progress.reason !== 'awaiting' &&
              !r.busy &&
              page === r.progress.page,
          );
          r.busy = true;
          let committing = false;
          try {
            return await runtime.value.host.root(async (root) => {
              const { owner, plan, progress } = r;
              const receipts = await root.get(AuditReceipts, {}),
                key = { owner, grant, page };
              const queue = await root.get(Queue, { session });
              const proof = {
                nonce,
                main: ROOT_MAIN,
                owner,
                direct: true,
                ...(progress.extended ? {} : { launch: r.launch }),
                call: JSON.stringify(['investigate', grant, '', String(page), entry ?? 0]),
              };
              const validate = async () => {
                const live = await scopeGuard(owner, plan, root, r.binding);
                check(await queue.proveQuestion(proof, root));
                return () => {
                  live();
                  check(
                    active(r) &&
                      r.progress.page === page &&
                      !ctx.abortSignal?.aborted &&
                      runs.get(grant) === r,
                  );
                };
              };
              (await validate())();
              await receipts.change({ ...key, op: 'attempt' }, root);
              const before = r.state.before;
              const drill = entry !== undefined;
              if (drill) check(entry > progress.lower && entry <= progress.upper);
              const feed = await reader(plan, root);
              (await validate())();
              const batch = drill
                ? { items: [await exactRow(plan, entry, root)], more: false }
                : before <= progress.lower + 1
                  ? { items: [], more: false }
                  : await transcriptPage(feed, before, root);
              const rows = batch.items as { id: number; conversationId: number }[];
              check(
                rows.length <= 100 &&
                  (!batch.more || rows.length > 0) &&
                  rows.every(
                    (row, i) =>
                      Number.isSafeInteger(row.id) &&
                      row.id > 0 &&
                      row.id < (drill ? progress.upper + 1 : before) &&
                      (!i || row.id > rows[i - 1]!.id),
                  ),
              );
              const items = rows.filter((row) => row.id > progress.lower);
              const next = items[0]?.id ?? progress.lower + 1;
              const more = batch.more && next > progress.lower + 1 && items.length === rows.length;
              const projection = inventory(items, {
                conversation: plan.conversation,
                start: plan.start ?? 0,
                end: plan.end ?? Number.MAX_SAFE_INTEGER,
                kinds: plan.kinds,
              });
              const linked = await taskEvents(items, r, root);
              const events = [...projection.events, ...linked.events].sort((a, b) => b.entry! - a.entry!);
              const gaps = projection.gaps || linked.gaps;
              const state = drill
                ? r.state
                : addInventoryPage(r.state, { before, next, more, gaps, scanned: items.length, events });
              const summary = JSON.stringify(inventorySummary(state));
              const pending = drill || state.more;
              const content =
                plan.content && items.some((row) => row.id === plan.content?.entry)
                  ? await recorded(owner, plan, plan.content, root)
                  : undefined;
              (await validate())();
              committing = true;
              await receipts.change({ ...key, op: 'batch', scanned: state.scanned, gaps: state.gaps }, root);

              const release = await validate();
              release();
              if (!pending) r.acknowledgement = nonce;
              if (content || !pending) delete plan.content;
              r.state = state;
              r.progress = {
                ...progress,
                summary,
                scanned: state.scanned,
                gaps: state.gaps,
                page: page + 1,
                more: pending,
                reason: pending ? 'scanning' : 'awaiting',
              };
              return {
                upper: progress.upper,
                more: pending,
                scanned: state.scanned,
                gaps: state.gaps || gaps,
                summary,
                events,
                ...(content ? { excerpt: content.text, untrusted: true } : {}),
              };
            }, ctx);
          } catch {
            if (committing && active(r)) {
              r.progress.reason = 'failed';
              delete r.plan.content;
            }
            throw denied();
          } finally {
            r.busy = false;
          }
        },
      };
    },
    { admit: (_, p) => constant(p.kind === 'worker' ? allow({ session: p.session }) : deny('Workers only')) },
  );
  return (grant: string) => {
    const r = runs.get(grant);
    return !!r && active(r);
  };
}
