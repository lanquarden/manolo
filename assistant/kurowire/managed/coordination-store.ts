import { randomUUID } from 'node:crypto';
import {
  eq,
  forbidden,
  method,
  nullable,
  obj,
  PersonId,
  queries,
  query,
  SessionId,
  type Static,
  str,
  ThingId,
  WorkspaceId,
} from '@earendil-works/pi-roam/v1';
import { kurowirePlugin } from './plugin.ts';
import { endpoints } from './coordination.ts';
import type { PluginHost } from './root.ts';

// One operator per source agent and destination. Nothing is granted by a display name.
const columns = { ...endpoints, owner: PersonId, from: WorkspaceId, to: WorkspaceId, generation: str() };
const Binding = obj(columns);
export type Binding = Static<typeof Binding>;

// The server alone mints generation IDs. Old UUIDs and omitted consent
// remain manual even after upgrade; no migration or separate mutable flag.
const WAKE = 'wake-v1.';
export const newGeneration = (wake?: boolean) => (wake === true ? WAKE : '') + randomUUID();
export const wakes = (generation: string) => generation.startsWith(WAKE);
const Table = kurowirePlugin.table('grid-grants', {
  version: 1,
  columns,
  key: ['agent', 'target'],
  indexes: { by_owner: ['owner'] },
});
export const MAX_GRANTS = 64;
const byOwner = ({ owner }: { owner: PersonId }) => query(Table).where((row) => eq(row.owner, owner));
export const GrantStore = kurowirePlugin.local('grant-store', {
  version: 1,
  params: {},
  members: {
    grants: queries(Binding, { byOwner: obj({ owner: PersonId }), byAgent: obj({ agent: SessionId }) }),
    getGrant: method(obj({ agent: SessionId, target: ThingId }), nullable(Binding)),
    put: method(obj({ binding: Binding, replace: nullable(str()) })),
    remove: method(obj({ ...endpoints, owner: PersonId })),
  },
});
export function serveGrants(host: PluginHost) {
  host.serve(GrantStore, (_params, self) => {
    const table = self.table(Table);
    return {
      grants: self.queries(
        table,
        { map: (row) => ({ ...row }), reads: Object.keys(columns) as (keyof Binding)[] },
        {
          byOwner,
          byAgent: ({ agent }: { agent: SessionId }) => query(Table).where((row) => eq(row.agent, agent)),
        },
      ),
      getGrant: (key, ctx) => self.tx(async (tx) => (await tx.get(table, key)) ?? null, ctx),
      put: ({ binding, replace }, ctx) =>
        self.tx(async (tx) => {
          const { agent, target, owner } = binding;
          const old = await tx.get(table, { agent, target });
          if ((old?.generation ?? null) !== replace) throw forbidden('Grant changed. Refresh and try again.');
          if (old?.owner !== owner) {
            let count = 0;
            for await (const _ of tx.rows(table, byOwner({ owner }))) {
              if (++count >= MAX_GRANTS) throw forbidden('Remove a grant before adding another');
            }
          }
          tx.put(table, binding);
          return null;
        }, ctx),
      remove: ({ owner, source, agent, target, operator }, ctx) =>
        self.tx(async (tx) => {
          const old = await tx.get(table, { agent, target });
          if (old?.owner === owner && old.source === source && old.operator === operator)
            tx.delete(table, { agent, target });
          return null;
        }, ctx),
    };
  });
}
