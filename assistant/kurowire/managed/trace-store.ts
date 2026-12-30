import {
  arr,
  EpochMs,
  bool,
  eq,
  epochNow,
  forbidden,
  int,
  json,
  method,
  nullable,
  obj,
  opt,
  oneOf,
  queries,
  query,
  type RequestId,
  SessionId,
  type Static,
  str,
  ThingId,
} from '@earendil-works/pi-roam/v1';
import { Milestone } from './coordination.ts';
import { Channels, wakes } from './coordination-store.ts';
import { AskedId } from './questions/kept.ts';
import { kurowirePlugin } from './plugin.ts';
import type { PluginHost } from './root.ts';

// A server-only outbox. No task text, answers, reports or person replies are copied here.
const Link = obj({ session: SessionId, input: str(), parent: str(), kind: str(), id: str() });
export type Link = Static<typeof Link>;
const Graph = obj({ links: arr(Link), delivered: arr(str()) });
const fields = {
  request: str(),
  agent: SessionId,
  target: ThingId,
  generation: str(),
  operator: SessionId,
  created: EpochMs,
  origin: str(),
  destination: str(),
  revision: int(),
  active: bool(),
};
const Trace = obj({ ...fields, graph: Graph });
export type Trace = Static<typeof Trace>;
const Table = kurowirePlugin.table('delegations', {
  version: 1,
  columns: { ...fields, graph: json(Graph, { version: 1 }) },
  key: ['request'],
  indexes: { by_active: ['active'] },
});
// Separate server-only payload table, never selected into a live query.
// A missing ticket means an older, already attempted dispatch, NOT queued.
const Phase = oneOf('queued', 'claiming', 'accepted', 'cancelled', 'stopped', 'expired');
const Tickets = kurowirePlugin.table('delegation-tickets', {
  version: 1,
  columns: {
    request: str(),
    sequence: int(),
    phase: json(Phase, { version: 1 }),
    task: str(),
    claimed: EpochMs,
  },
  key: ['request'],
});
const Counters = kurowirePlugin.table('delegation-counters', {
  version: 1,
  columns: { operator: SessionId, sequence: int() },
  key: ['operator'],
});
// Absence, including tickets from before the upgrade, means no deadline.
const Deadlines = kurowirePlugin.table('delegation-deadlines', {
  version: 1,
  columns: { request: str(), expires: EpochMs },
  key: ['request'],
});
// Only new native registrations are indexed. Never guess historical provenance
// from timestamps, sessions or a search of unbounded settled graph history.
const QuestionClaims = kurowirePlugin.table('delegation-questions', {
  version: 1,
  columns: { id: AskedId, request: str(), session: SessionId, input: str() },
  key: ['id'],
});
// A job can never be reassigned, even after settlement or revocation.
const Jobs = kurowirePlugin.table('delegation-jobs', {
  version: 1,
  columns: { id: str(), request: str() },
  key: ['id'],
});
// Reports never enter the graph, live queries or the notice body. Their
// immutable one-based ordinal is the only link to this private receipt.
const Reports = kurowirePlugin.table('delegation-reports', {
  version: 1,
  columns: { request: str(), reports: json(arr(Milestone), { version: 1 }) },
  key: ['request'],
});
export const leadPrefix = 'lead-v1-';
export const milestoneKind = leadPrefix + 'milestone';
export const MAX_WAITING = 8;
export const MAX_ACTIVE = 128;
const active = () => query(Table).where((row) => eq(row.active, true));
const key = { request: str() };
export const Traces = kurowirePlugin.local('delegation-store', {
  version: 1,
  params: {},
  members: {
    pending: queries(Trace, { all: obj({}) }),
    forQuestion: method(obj({ id: AskedId }), nullable(Trace)),
    job: method(obj({ id: str() }), nullable(str())),
    find: method(obj(key), nullable(Trace)),
    reserveDM: method(obj({ session: SessionId })),
    begin: method(
      obj({
        ...fields,
        graph: Graph,
        queueMinutes: opt(int({ min: 1, max: 10_080 })),
        task: opt(str({ min: 1, max: 4000 })),
      }),
      Trace,
    ),
    sweep: method(obj({ stopped: opt(SessionId) })),
    status: method(obj(key), nullable(obj({ phase: Phase, claimed: EpochMs, expires: opt(EpochMs) }))),
    head: method(obj({ operator: SessionId }), nullable(str())),
    claim: method(obj({ ...key, now: EpochMs }), nullable(str())),
    resolve: method(obj({ ...key, phase: Phase, task: opt(str()) }), bool()),
    refused: method(obj(key)),
    reports: method(obj(key), arr(Milestone)),
    report: method(obj({ ...key, size: int(), parent: str(), report: Milestone })),
    append: method(obj({ ...key, size: opt(int()), links: arr(Link) })),
    settle: method(obj({ ...key, revision: int(), delivered: arr(str()), finished: bool() })),
  },
});
export function serveTraces(host: PluginHost) {
  host.serve(Traces, (_, self) => {
    const table = self.table(Table),
      reports = self.table(Reports),
      jobs = self.table(Jobs),
      questions = self.table(QuestionClaims),
      deadlines = self.table(Deadlines),
      tickets = self.table(Tickets),
      counters = self.table(Counters);
    // Chord tables belong to one local object: keep this exclusion beside
    // the graph so it serializes with both root creation and child links.
    const channels = self.table(Channels);
    return {
      pending: self.queries(
        table,
        { map: (row) => ({ ...row }), reads: [...Object.keys(fields), 'graph'] as (keyof Trace)[] },
        { all: (_args: Record<never, never>) => active() },
      ),
      forQuestion: (key, ctx) =>
        self.tx(async (tx) => {
          const claim = await tx.get(questions, key);
          if (!claim) return null;
          const row = await tx.get(table, { request: claim.request });
          const links = row?.graph.links.filter((l) => l.kind === 'question' && l.id === key.id);
          const link = links?.[0];
          return row &&
            links?.length === 1 &&
            link?.session === claim.session &&
            link.input === claim.input &&
            link.parent === claim.input
            ? row
            : null;
        }, ctx),
      job: (key, ctx) => self.tx(async (tx) => (await tx.get(jobs, key))?.request ?? null, ctx),
      find: (key, ctx) => self.tx(async (tx) => (await tx.get(table, key)) ?? null, ctx),
      reserveDM: ({ session }, ctx) =>
        self.tx(async (tx) => {
          for await (const row of tx.rows(table, active())) {
            if (
              row.agent === session ||
              row.operator === session ||
              row.graph.links.some((l) => l.session === session)
            )
              throw forbidden('Pending delegation');
          }
          tx.put(channels, { session });
          return null;
        }, ctx),
      begin: ({ task, queueMinutes, ...trace }, ctx) =>
        self.tx(async (tx) => {
          for (const session of new Set([
            trace.agent,
            trace.operator,
            ...trace.graph.links.map((l) => l.session),
          ]))
            if (await tx.get(channels, { session })) throw forbidden('Private channel');
          const existing = await tx.get(table, { request: trace.request });
          if (existing) return existing;
          const { request, operator, created } = trace;
          let count = 0,
            waiting = 0;
          for await (const row of tx.rows(table, active())) {
            if (task && row.operator === operator) {
              const prior = await tx.get(tickets, { request: row.request });
              if ((prior?.phase === 'queued' || prior?.phase === 'claiming') && ++waiting >= MAX_WAITING)
                throw forbidden('Operator queue full');
            }
            if (++count >= MAX_ACTIVE) throw forbidden('Too many pending delegations');
          }
          if (task) {
            const sequence = ((await tx.get(counters, { operator }))?.sequence ?? 0) + 1;
            if (queueMinutes !== undefined)
              tx.put(deadlines, { request, expires: (created + queueMinutes * 60_000) as EpochMs });
            tx.put(counters, { operator, sequence });
            tx.put(tickets, { request, sequence, phase: 'queued', task, claimed: created });
          }
          tx.put(table, trace);
          return trace;
        }, ctx),
      // Independent of eligibility and RPC availability. Never label an
      // uncertain claim cancelled, expired or stopped based on its age.
      sweep: ({ stopped }, ctx) =>
        self.tx(async (tx) => {
          const now = epochNow();
          const retire = [];
          for await (const row of tx.rows(table, active())) {
            const expired = now >= ((await tx.get(deadlines, { request: row.request }))?.expires ?? Infinity);
            if (!expired && row.operator !== stopped) continue;
            const ticket = await tx.get(tickets, { request: row.request });
            if (ticket?.phase === 'queued') retire.push({ row, ticket, expired });
          }
          for (const { row, ticket, expired } of retire) {
            tx.put(tickets, { ...ticket, phase: expired ? 'expired' : 'stopped', task: '' });
            tx.put(table, { ...row, revision: row.revision + 1, active: expired && wakes(row.generation) });
          }
          return null;
        }, ctx),
      status: (key, ctx) =>
        self.tx(async (tx) => {
          const ticket = await tx.get(tickets, key);
          const deadline = await tx.get(deadlines, key);
          return ticket
            ? { phase: ticket.phase, claimed: ticket.claimed, ...(deadline && { expires: deadline.expires }) }
            : null;
        }, ctx),
      head: ({ operator }, ctx) =>
        self.tx(async (tx) => {
          let first: { request: string; sequence: number } | undefined;
          for await (const row of tx.rows(table, active())) {
            if (row.operator !== operator) continue;
            const ticket = await tx.get(tickets, { request: row.request });
            if (
              ticket &&
              (ticket.phase === 'claiming' || ticket.phase === 'queued') &&
              (!first || ticket.sequence < first.sequence)
            )
              first = ticket;
          }
          return first?.request ?? null;
        }, ctx),
      claim: ({ request, now }, ctx) =>
        self.tx(async (tx) => {
          const row = await tx.get(table, { request });
          const ticket = await tx.get(tickets, { request });
          if (
            !row?.active ||
            epochNow() >= ((await tx.get(deadlines, { request }))?.expires ?? Infinity) ||
            ticket?.phase !== 'queued'
          )
            return null;
          for await (const other of tx.rows(table, active())) {
            if (other.operator !== row.operator) continue;
            const before = await tx.get(tickets, { request: other.request });
            if (
              before &&
              before.sequence < ticket.sequence &&
              (before.phase === 'queued' || before.phase === 'claiming')
            )
              return null;
          }
          // Scrub before the worker RPC. Restorable only before send or on explicit busy.
          tx.put(tickets, { ...ticket, phase: 'claiming', task: '', claimed: now });
          return ticket.task;
        }, ctx),
      resolve: ({ request, phase, task }, ctx) =>
        self.tx(async (tx) => {
          const row = await tx.get(table, { request });
          const ticket = await tx.get(tickets, { request });
          if (!row?.active || !ticket || ticket.phase !== (phase === 'cancelled' ? 'queued' : 'claiming'))
            return false;
          if (phase === 'expired' || phase === 'claiming' || (phase === 'queued' && !task)) return false;
          const cancelling = phase === 'cancelled';
          if (
            (phase === 'queued' || cancelling) &&
            epochNow() >= ((await tx.get(deadlines, { request }))?.expires ?? Infinity)
          )
            phase = 'expired';
          tx.put(tickets, { ...ticket, phase, task: phase === 'queued' ? task! : '' });
          if (phase !== 'queued')
            tx.put(table, {
              ...row,
              revision: row.revision + 1,
              active: phase === 'accepted' || (phase === 'expired' && wakes(row.generation)),
            });
          return !cancelling || phase === 'cancelled';
        }, ctx),
      refused: (key, ctx) =>
        self.tx(async (tx) => {
          const row = await tx.get(table, key);
          if (row?.revision === 0 && !(await tx.get(tickets, key))) tx.delete(table, key);
          return null;
        }, ctx),
      reports: (key, ctx) => self.tx(async (tx) => (await tx.get(reports, key))?.reports ?? [], ctx),
      report: ({ request, size, parent, report }, ctx) =>
        self.tx(async (tx) => {
          const row = await tx.get(table, { request });
          if (!row?.active || (await tx.get(channels, { session: row.operator })))
            throw forbidden('Inactive delegation');
          const { links } = row.graph;
          if (links.some((l) => l.kind === leadPrefix + 'complete' && l.input === parent))
            throw forbidden('Completion already reported');
          const prior = (await tx.get(reports, { request }))?.reports ?? [];
          const same = prior.find((r) => r.milestone === report.milestone);
          if (same && (same.outcome !== report.outcome || same.evidence !== report.evidence || same.next !== report.next))
            throw forbidden('Milestone already used');
          if (prior.some((r) => r.outcome.toLowerCase() === report.outcome.toLowerCase())) return null;
          if (links.length !== size || links.length >= 512 || prior.length >= 8)
            throw forbidden('Delegation changed or full');
          const link = { session: row.operator, input: parent, parent, kind: milestoneKind, id: String(prior.length + 1) };
          tx.put(reports, { request, reports: [...prior, report] });
          tx.put(table, { ...row, revision: row.revision + 1, graph: { ...row.graph, links: [...links, link] } });
          return null;
        }, ctx),
      append: ({ request, links, size }, ctx) =>
        self.tx(async (tx) => {
          const row = await tx.get(table, { request });
          if (!row?.active || links.some((l) => l.kind === milestoneKind)) throw forbidden('Inactive delegation');
          for (const session of new Set(links.map((l) => l.session)))
            if (await tx.get(channels, { session })) throw forbidden('Private channel');
          const claims = links.filter((link) => link.kind === 'job');
          for (const { id } of claims) {
            const prior = await tx.get(jobs, { id });
            if (prior && prior.request !== request) throw forbidden('Job already assigned');
          }
          const forms = new Map<string, Link>();
          for (const link of links) {
            if (link.kind !== 'question') continue;
            const { id, session, input, parent } = link;
            const prior = await tx.get(questions, { id: id as RequestId });
            const other = forms.get(id);
            if (
              !id ||
              !input ||
              input !== parent ||
              (prior && (prior.request !== request || prior.session !== session || prior.input !== input)) ||
              (other && (other.session !== session || other.input !== input))
            )
              throw forbidden('Conflicting question claim');
            forms.set(id, link);
          }
          for (const { id, session, input } of forms.values())
            tx.put(questions, { id: id as RequestId, request, session, input });
          for (const { id } of claims) tx.put(jobs, { id, request });
          const all = [...row.graph.links];
          for (const link of links) {
            if (
              // A completion displaced by a later link is invalid. The Lead
              // can explicitly correct it; adjacent retries still coalesce.
              !(link.kind === leadPrefix + 'complete' ? all.slice(-1) : all).some(
                (l) =>
                  l.input === link.input &&
                  l.session === link.session &&
                  l.kind === link.kind &&
                  l.id === link.id,
              )
            )
              all.push(link);
          }
          // Admission acknowledgements and unrelated delivered notices can bump
          // revision while a tool runs. Only new graph links change lineage.
          if (size !== undefined && size !== row.graph.links.length && all.length !== row.graph.links.length)
            throw forbidden('Delegation changed');
          if (all.length > 512) throw forbidden('Delegation too large');
          if (all.length !== row.graph.links.length)
            tx.put(table, { ...row, revision: row.revision + 1, graph: { ...row.graph, links: all } });
          return null;
        }, ctx),
      settle: ({ request, revision, delivered, finished }, ctx) =>
        self.tx(async (tx) => {
          const row = await tx.get(table, { request });
          if (row?.active && row.revision === revision) {
            const ticket = await tx.get(tickets, { request });
            if (finished && ticket?.phase === 'queued')
              tx.put(tickets, { ...ticket, phase: 'cancelled', task: '' });
            tx.put(table, {
              ...row,
              revision: revision + 1,
              active: !finished,
              graph: { ...row.graph, delivered },
            });
          }
          return null;
        }, ctx),
    };
  });
}
