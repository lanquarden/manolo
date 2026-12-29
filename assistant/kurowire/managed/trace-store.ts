import {
  arr,
  EpochMs,
  bool,
  eq,
  forbidden,
  int,
  json,
  method,
  nullable,
  obj,
  queries,
  query,
  SessionId,
  type Static,
  str,
  ThingId,
} from '@earendil-works/pi-roam/v1';
import { Channels } from './coordination-store.ts';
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
export const MAX_ACTIVE = 128;
const active = () => query(Table).where((row) => eq(row.active, true));
const key = { request: str() };
export const Traces = kurowirePlugin.local('delegation-store', {
  version: 1,
  params: {},
  members: {
    pending: queries(Trace, { all: obj({}) }),
    find: method(obj(key), nullable(Trace)),
    reserveDM: method(obj({ session: SessionId })),
    begin: method(Trace, Trace),
    refused: method(obj(key)),
    append: method(obj({ ...key, links: arr(Link) })),
    settle: method(obj({ ...key, revision: int(), delivered: arr(str()), finished: bool() })),
  },
});
export function serveTraces(host: PluginHost) {
  host.serve(Traces, (_, self) => {
    const table = self.table(Table);
    // Chord tables belong to one local object: keep this exclusion beside
    // the graph so it serializes with both root creation and child links.
    const channels = self.table(Channels);
    return {
      pending: self.queries(
        table,
        { map: (row) => ({ ...row }), reads: [...Object.keys(fields), 'graph'] as (keyof Trace)[] },
        { all: (_args: Record<never, never>) => active() },
      ),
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
      begin: (trace, ctx) =>
        self.tx(async (tx) => {
          for (const session of new Set([trace.agent, trace.operator, ...trace.graph.links.map((l) => l.session)]))
            if (await tx.get(channels, { session })) throw forbidden('Private channel');
          const existing = await tx.get(table, { request: trace.request });
          if (existing) return existing;
          let count = 0;
          for await (const _ of tx.rows(table, active()))
            if (++count >= MAX_ACTIVE) throw forbidden('Too many pending delegations');
          tx.put(table, trace);
          return trace;
        }, ctx),
      refused: (key, ctx) =>
        self.tx(async (tx) => {
          const row = await tx.get(table, key);
          if (row?.revision === 0) tx.delete(table, key);
          return null;
        }, ctx),
      append: ({ request, links }, ctx) =>
        self.tx(async (tx) => {
          const row = await tx.get(table, { request });
          if (!row?.active) throw forbidden('Inactive delegation');
          for (const session of new Set(links.map((l) => l.session)))
            if (await tx.get(channels, { session })) throw forbidden('Private channel');
          const all = [...row.graph.links];
          for (const link of links) {
            if (
              !all.some(
                (l) =>
                  l.input === link.input && l.session === link.session && l.kind === link.kind && l.id === link.id,
              )
            )
              all.push(link);
          }
          if (all.length > 512) throw forbidden('Delegation too large');
          if (all.length !== row.graph.links.length)
            tx.put(table, { ...row, revision: row.revision + 1, graph: { ...row.graph, links: all } });
          return null;
        }, ctx),
      settle: ({ request, revision, delivered, finished }, ctx) =>
        self.tx(async (tx) => {
          const row = await tx.get(table, { request });
          if (row?.active && row.revision === revision)
            tx.put(table, {
              ...row,
              revision: revision + 1,
              active: !finished,
              graph: { ...row.graph, delivered },
            });
          return null;
        }, ctx),
    };
  });
}
