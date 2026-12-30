import {
  arr,
  bool,
  int,
  obj,
  Server,
  SessionId,
  ThingId,
  WorkspaceId,
  type Static,
} from '@earendil-works/pi-roam/v1';
import { AskedId } from './questions/kept.ts';
import { kurowirePlugin } from './plugin.ts';

// A revision of the native question, not a second decision record.
export const Expected = obj({ id: AskedId, session: SessionId, grid: ThingId, left: arr(int(), { max: 6 }) });
export type Expected = Static<typeof Expected>;
export const DecisionAccess = kurowirePlugin.remote('decision-access', {
  version: 1,
  hostAddress: () => Server(),
  params: { project: WorkspaceId, grid: ThingId, session: SessionId },
  admission: obj({}),
  state: { allowed: bool(), writable: bool() },
});

// Native request IDs are UUIDs. Keep the draft table format rollback-safe;
// an older build cannot mistake a revision-qualified draft for its own.
export function draftKey(id: string, left: readonly number[]) {
  return JSON.stringify([id, left]);
}
