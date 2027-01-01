import { randomUUID } from 'node:crypto';
import {
  bool,
  eq,
  epochNow,
  epochPlus,
  forbidden,
  method,
  NO_TIME,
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
import { NoticePermissions, NoticeItems, Permission, forPermission, itemOf, leadNoticeMethods, live, MAX_EVENTS, MAX_PAIRS, MAX_WAKES, receipt, unavailable, type Item } from './lead-notice-store.ts';
import { MINUTE } from './time.ts';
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
    ...leadNoticeMethods,
    configureNotice: method(obj({ pair: Permission, expected: nullable(str()), off: bool() })),
    put: method(obj({ binding: Binding, replace: nullable(str()) })),
    remove: method(obj({ ...endpoints, owner: PersonId })),
  },
});
// Serialize permission/route retirement against a metadata wake in this host.
// This is not a distributed transaction with a worker, nor does it undo an
// admission the worker already committed.
const noticeOperations = new Map<string, Promise<unknown>>();
export async function serializeLeadNotice<T>(generation: string, operation: () => Promise<T>): Promise<T> {
  const prior = noticeOperations.get(generation);
  const next = prior ? prior.catch(() => {}).then(operation) : operation();
  noticeOperations.set(generation, next);
  try { return await next; }
  finally { if (noticeOperations.get(generation) === next) noticeOperations.delete(generation); }
}

export function serveGrants(host: PluginHost) {
  host.serve(GrantStore, (_params, self) => {
    const table = self.table(Table);
    const channels = self.table(Channels);
    const sources = self.table(DiscordSources);
    const home = self.table(ChannelHome);
    const noticePairs = self.table(NoticePermissions);
    const noticeItems = self.table(NoticeItems);
    const byId = (id: string) => query(NoticeItems).where(r => eq(r.id, id));
    type Tx = Parameters<Parameters<typeof self.tx>[0]>[0];
    async function validPermission(tx: Tx, generation: string, permission: string) {
      const p = await tx.get(noticePairs, { generation });
      if (!p || !live(p, permission)) return undefined;
      const g = await tx.get(table, { agent: p.agent, target: p.target });
      if (!g || g.generation !== generation || g.owner !== p.owner || g.source !== p.source ||
          g.operator !== p.operator || g.from !== p.from || g.to !== p.to ||
          await tx.get(channels, { session: p.agent }) || await tx.get(channels, { session: p.operator })) return undefined;
      return p;
    }
    async function retire(tx: Tx, generation: string) {
      const p = await tx.get(noticePairs, { generation });
      if (!p) return;
      const keys: string[] = [];
      for await (const row of tx.rows(noticeItems, forPermission(p.permission))) keys.push(row.key);
      for (const key of keys) tx.delete(noticeItems, { permission: p.permission, key });
      tx.delete(noticePairs, { generation });
    }
    return {
      pairs: (_, ctx) => self.tx(async tx => {
        const result: Permission[] = [];
        for await (const p of tx.rows(noticePairs, query(NoticePermissions))) result.push(p);
        return result;
      }, ctx),
      persist: ({ generation, permission, item }, ctx) => self.tx(async tx => {
        const p = await validPermission(tx, generation, permission);
        if (!p) throw unavailable();
        const prior = await tx.get(noticeItems, { permission, key: item.key });
        if (prior) {
          if (prior.category !== item.category || prior.text !== item.text) throw forbidden('Lead notice event key already used');
          return itemOf(prior);
        }
        let count = 0, wakes = 0;
        for await (const row of tx.rows(noticeItems, forPermission(permission))) {
          count++;
          if (row.phase !== 'manual') wakes++;
        }
        if (count >= MAX_EVENTS) throw forbidden('Lead notice quota reached');
        const at = epochNow();
        const row = { ...item, id: randomUUID(), permission, at, until: epochPlus(at, 30 * MINUTE),
          phase: p.wake && wakes < MAX_WAKES ? 'pending' as const : 'manual' as const,
          acknowledged: false };
        tx.put(noticeItems, row);
        return row;
      }, ctx),
      pending: ({ generation, permission }, ctx) => self.tx(async tx => {
        if (!(await validPermission(tx, generation, permission))) return [];
        const result: Item[] = [];
        for await (const row of tx.rows(noticeItems, forPermission(permission)))
          if ((row.phase === 'pending' && row.until > epochNow() && !row.acknowledged) || row.phase === 'claiming') result.push(itemOf(row));
        return result;
      }, ctx),
      verifyNoticeRead: ({ pairs }, ctx) => self.tx(async tx => {
        for (const { generation, permission } of pairs)
          if (!(await validPermission(tx, generation, permission))) return false;
        return true;
      }, ctx),
      read: ({ generation, permission, limit }, ctx) => self.tx(async tx => {
        if (!(await validPermission(tx, generation, permission))) throw unavailable();
        const result: Item[] = [];
        for await (const row of tx.rows(noticeItems, forPermission(permission))) {
          if (!row.acknowledged) result.push(itemOf({ ...row }));
          if (result.length === limit) break;
        }
        for (const row of result) {
          if (!row.receipt) {
            row.receipt = randomUUID();
            tx.put(noticeItems, row);
          }
        }
        return result;
      }, ctx),
      acknowledge: ({ generation, permission, id, receipt: token }, ctx) => self.tx(async tx => {
        if (!(await validPermission(tx, generation, permission))) throw unavailable();
        for await (const row of tx.rows(noticeItems, byId(id))) {
          if (row.permission !== permission || row.receipt !== token) throw unavailable();
          const next = { ...row, acknowledged: true };
          if (!row.acknowledged) tx.put(noticeItems, next);
          return receipt(itemOf(next));
        }
        throw unavailable();
      }, ctx),
      phase: ({ generation, permission, id, op }, ctx) => self.tx(async tx => {
        const p = await validPermission(tx, generation, permission);
        if (!p?.wake) return null;
        for await (const row of tx.rows(noticeItems, byId(id))) {
          if (row.permission !== permission) break;
          if (op === 'claim' ? row.phase !== 'pending' || row.acknowledged || row.until <= epochNow() : row.phase !== 'claiming') break;
          const phase = op === 'claim' ? 'claiming' : op === 'retry' ? 'pending' : op;
          const next = { ...row, phase };
          tx.put(noticeItems, next);
          return itemOf(next);
        }
        return null;
      }, ctx),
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
      configureNotice: ({ pair, expected, off }, ctx) => self.tx(async tx => {
        const { agent, target, generation } = pair;
        const g = await tx.get(table, { agent, target });
        if (!g || g.generation !== generation || g.owner !== pair.owner || g.source !== pair.source ||
            g.operator !== pair.operator || g.from !== pair.from || g.to !== pair.to) throw unavailable();
        const old = await tx.get(noticePairs, { generation });
        if ((old?.permission ?? null) !== expected) throw unavailable();
        let count = 0;
        for await (const p of tx.rows(noticePairs, query(NoticePermissions))) {
          if (++count > MAX_PAIRS || (!old && count >= MAX_PAIRS) ||
              (!off && p.generation !== generation && live(p, p.permission) && p.operator === pair.operator))
            throw unavailable();
        }
        await retire(tx, generation);
        // Do not return this route to its never-configured CAS token. A fresh
        // off revision survives restart but is already expired and has no pins
        // or wake consent. Delete old rows in this same transaction.
        tx.put(noticePairs, off ? { ...pair, origin: '', destination: '', wake: false, expires: NO_TIME } : pair);
        return null;
      }, ctx),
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
          if (old) await retire(tx, old.generation);
          tx.put(table, binding);
          return null;
        }, ctx),
      remove: ({ owner, source, agent, target, operator }, ctx) =>
        self.tx(async (tx) => {
          const old = await tx.get(table, { agent, target });
          if (old?.owner === owner && old.source === source && old.operator === operator) {
            await retire(tx, old.generation);
            tx.delete(table, { agent, target });
          }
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
