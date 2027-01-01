import { arr, awaitWithContext, bool, type Context, eq, EpochMs, epochNow, epochPlus, forbidden, int, method, nullable, obj, oneOf, opt, PersonId, query, str, WorkspaceId, type Static } from '@earendil-works/pi-roam/v1';
import { randomUUID } from 'node:crypto';
import { kurowirePlugin } from './plugin.ts';
import { Compose, NoticeCategory, route, Stored } from './lead-notices.ts';
import { DAY } from './time.ts';

const MAX_PAIRS = 64;
export const MAX_EVENTS = 24;
export const MAX_WAKES = 6;
export const newPermission = () => ({ permission: randomUUID(), expires: epochPlus(epochNow(), 7 * DAY) });
const pairColumns = {
  ...route, owner: PersonId, from: WorkspaceId, to: WorkspaceId, generation: str(),
  permission: str(), origin: str(), destination: str(), wake: bool(), expires: EpochMs,
};
export const Permission = obj(pairColumns);
export type Permission = Static<typeof Permission>;
const Phase = oneOf('manual', 'pending', 'claiming', 'admitted', 'uncertain');
const noticeColumns = {
  id: str(), permission: str(), key: str(), category: str(), text: str(),
  at: EpochMs, until: EpochMs, phase: str(),
  acknowledged: bool(), receipt: opt(str()),
};
const Item = obj({ ...noticeColumns, category: NoticeCategory, phase: Phase });
const ItemRow = obj(noticeColumns);
type Row = Static<typeof ItemRow>;
export const itemOf = (row: Row) => row as Item; // Only schema-validated writes below reach this table.
export type Item = Static<typeof Item>;
export const NoticePermissions = kurowirePlugin.table('lead-notice-permissions', {
  version: 1, columns: pairColumns, key: ['generation'], indexes: { by_permission: ['permission'] },
});
export const NoticeItems = kurowirePlugin.table('lead-notice-items', {
  version: 1, columns: noticeColumns, key: ['permission', 'key'], indexes: { by_id: ['id'] },
});
export const forPermission = (permission: string) => query(NoticeItems).where(r => eq(r.permission, permission));
export const unavailable = () => forbidden('Lead notice access unavailable');
export const live = (p: Permission | undefined | null, permission: string) => !!p && p.permission === permission && !!p.origin && !!p.destination && p.expires > epochNow();
const Pinned = { generation: str(), permission: str() };
const Exact = { ...Pinned, id: str() };
const receipt = ({ id, phase, acknowledged }: Item) => ({ id, persisted: true, wakeAdmitted: phase === 'admitted', acknowledged });

export const leadNoticeMethods = {
  pairs: method(obj({}), arr(Permission)),
  persist: method(obj({ ...Pinned, item: Compose }), Item),
  pending: method(obj(Pinned), arr(Item)),
  verifyNoticeRead: method(obj({ pairs: arr(obj(Pinned), { min: 1, max: MAX_PAIRS }) }), bool()),
  read: method(obj({ ...Pinned, limit: int({ min: 1, max: 8 }) }), arr(Item)),
  acknowledge: method(obj({ ...Exact, receipt: str() }), Stored),
  phase: method(obj({ ...Exact, op: oneOf('claim', 'admitted', 'retry', 'uncertain') }), nullable(Item)),
};
export { MAX_PAIRS, receipt };

// A board writer takes its one grid; notice effects take both at once.
// This helper never calls out or holds a partial pair while waiting. The
// only cross-lock order is grant generation -> boards -> storage/worker.
const boardEffects = new Map<string, Promise<void>>();
export async function serializeNoticeBoards<T>(grids: readonly string[], ctx: Context, effect: () => Promise<T>) {
  const keys = [...new Set(grids)];
  for (;;) {
    ctx.abortSignal?.throwIfAborted();
    const busy = keys.flatMap(grid => boardEffects.get(grid) ?? []);
    if (!busy.length) break;
    await awaitWithContext(Promise.all(busy), ctx);
  }
  let release!: () => void;
  const done = new Promise<void>(resolve => { release = resolve; });
  for (const grid of keys) boardEffects.set(grid, done);
  try { return await effect(); }
  finally {
    for (const grid of keys) boardEffects.delete(grid);
    release();
  }
}
