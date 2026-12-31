import { randomUUID } from 'node:crypto';
import {
  bool,
  eq,
  forbidden,
  method,
  nullable,
  opt,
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
import type { PluginHost, Root } from './root.ts';

// One operator per source agent and destination. Nothing is granted by a display name.
const columns = { ...endpoints, owner: PersonId, from: WorkspaceId, to: WorkspaceId, generation: str() };
const Binding = obj(columns);
export type Binding = Static<typeof Binding>;

// The server alone mints generation IDs. Old UUIDs and omitted consent
// remain manual even after upgrade; no migration or separate mutable flag.
const WAKE = 'wake-v1.';
const MILESTONE = 'wake-v2.';
const QUESTIONS = 'wake-v3.';
const BOTH = 'wake-v4.';
export function newGeneration({
  wake,
  milestoneWake,
  questionWake,
}: {
  wake?: boolean;
  milestoneWake?: boolean;
  questionWake?: boolean;
}) {
  if (wake !== true) {
    if (milestoneWake || questionWake) throw forbidden('Automatic wake consent required');
    return randomUUID();
  }
  const prefix =
    milestoneWake === true
      ? questionWake === true
        ? BOTH
        : MILESTONE
      : questionWake === true
        ? QUESTIONS
        : WAKE;
  return prefix + randomUUID();
}
export const wakesMilestones = (generation: string) =>
  generation.startsWith(MILESTONE) || generation.startsWith(BOTH);
export const wakesQuestions = (generation: string) =>
  generation.startsWith(QUESTIONS) || generation.startsWith(BOTH);
export const wakes = (generation: string) =>
  generation.startsWith(WAKE) || wakesMilestones(generation) || wakesQuestions(generation);
const Table = kurowirePlugin.table('grid-grants', {
  version: 1,
  columns,
  key: ['agent', 'target'],
  indexes: { by_owner: ['owner'] },
});
// A server tombstone, independent of the worker seal and mutable DM consent.
// Reserving a channel and writing either endpoint of a grant serialize here.
export const Channels = kurowirePlugin.table('dm-channels', {
  version: 1,
  columns: { session: SessionId },
  key: ['session'],
});
// A pre-existing channel without this companion row belongs to WhatsApp.
// First reservation serializes both transports, even before a worker is sealed.
const DiscordSources = kurowirePlugin.table('discord-sources', {
  version: 1,
  columns: { session: SessionId, source: str() },
  key: ['session'],
});
// One trusted primary across both transports. A legacy WhatsApp-only
// installation records it on reconfirmation, never by guessing from Discord.
const ChannelHome = kurowirePlugin.table('channel-home', {
  version: 1,
  columns: { id: str(), primary: SessionId },
  key: ['id'],
});
export const MAX_GRANTS = 64;
const byOwner = ({ owner }: { owner: PersonId }) => query(Table).where((row) => eq(row.owner, owner));
export const GrantStore = kurowirePlugin.local('grant-store', {
  version: 1,
  params: {},
  members: {
    seals: queries(obj({session:SessionId}),{one:obj({session:SessionId})}),
    grants: queries(Binding, { byOwner: obj({ owner: PersonId }), byAgent: obj({ agent: SessionId }) }),
    excludeChannel: method(
      obj({ session: SessionId, primary: SessionId, reserve: bool(), discord: opt(str()) }),
    ),
    requireOrdinary: method(obj({ session: SessionId })),
    getGrant: method(obj({ agent: SessionId, target: ThingId }), nullable(Binding)),
    put: method(obj({ binding: Binding, replace: nullable(str()) })),
    remove: method(obj({ ...endpoints, owner: PersonId })),
  },
});
export function serveGrants(host: PluginHost) {
  host.serve(GrantStore, (_params, self) => {
    const table = self.table(Table);
    const channels = self.table(Channels);
    const sources = self.table(DiscordSources);
    const home = self.table(ChannelHome);
    return {
      seals:self.queries(channels,{map:({session})=>({session}),reads:['session']},{one:({session})=>query(Channels).where(row=>eq(row.session,session))}),
      grants: self.queries(
        table,
        { map: (row) => ({ ...row }), reads: Object.keys(columns) as (keyof Binding)[] },
        {
          byOwner,
          byAgent: ({ agent }: { agent: SessionId }) => query(Table).where((row) => eq(row.agent, agent)),
        },
      ),
      requireOrdinary: (key, ctx) =>
        self.tx(async (tx) => {
          if (await tx.get(channels, key)) throw forbidden('Private channel');
          return null;
        }, ctx),
      excludeChannel: ({ session, primary, reserve, discord }, ctx) =>
        self.tx(async (tx) => {
          for await (const row of tx.rows(table, query(Table))) {
            if (row.agent === session || row.operator === session) throw forbidden('Remove cross-grid route');
          }
          const known = await tx.get(home, { id: 'primary' });
          if (
            primary === session ||
            (known && known.primary !== primary) ||
            (await tx.get(channels, { session: primary }))
          )
            throw forbidden('Another primary');
          if (!known && discord !== undefined) {
            for await (const _ of tx.rows(channels, query(Channels)))
              throw forbidden('Reconfirm WhatsApp first');
          }
          const prior = await tx.get(channels, { session });
          const source = await tx.get(sources, { session });
          if ((source || prior) && source?.source !== discord) throw forbidden('Another channel');
          if (reserve) {
            tx.put(home, { id: 'primary', primary });
            tx.put(channels, { session });
            if (discord !== undefined) tx.put(sources, { session, source: discord });
          }
          return null;
        }, ctx),
      getGrant: (key, ctx) => self.tx(async (tx) => (await tx.get(table, key)) ?? null, ctx),
      put: ({ binding, replace }, ctx) =>
        self.tx(async (tx) => {
          const { agent, target, owner } = binding;
          if (
            (await tx.get(channels, { session: agent })) ||
            (await tx.get(channels, { session: binding.operator }))
          )
            throw forbidden('Private channel');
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

export async function ordinary(root: Root, ...sessions: SessionId[]) {
  const grants = await root.get(GrantStore, {});
  for (const session of new Set(sessions)) await grants.requireOrdinary({ session }, root);
}

// No await between recording an agent mutation and checking the reservation.
// A confirmation fences new calls first, then refuses while an earlier one
// could still be changing the worker model or membership on this server.
const mutations = new Map<string, number>();
export async function protect<T>(root: Root, sessions: readonly SessionId[], work: () => Promise<T>) {
  for (const id of sessions) mutations.set(id, (mutations.get(id) ?? 0) + 1);
  try {
    await ordinary(root, ...sessions);
    return await work();
  } finally {
    for (const id of sessions) {
      const left = mutations.get(id)! - 1;
      if (left) mutations.set(id, left);
      else mutations.delete(id);
    }
  }
}
export function changing(session: SessionId) {
  return mutations.has(session);
}
