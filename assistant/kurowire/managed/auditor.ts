import {
  arr,
  bool,
  EpochMs,
  int,
  method,
  obj,
  oneOf,
  opt,
  Server,
  SessionId,
  type Static,
  str,
  ThingId,
} from '@earendil-works/pi-roam/v1';
import { ConversationKey } from '@earendil-works/pi-roam/v1/harness';
import { kurowirePlugin } from './plugin.ts';

const kind = oneOf('anchor', 'compaction', 'handoff', 'tool', 'usage', 'failure', 'delegation', 'return');
export const WINDOW = 15 * 60_000;
export const LOOKBACK = 7 * 86400_000;
export const TTL = 5 * 60_000;
const fields = {
  historical: opt(bool()),
  upper: opt(int({ min: 1, max: Number.MAX_SAFE_INTEGER - 1 })),
  agent: SessionId,
  source: ThingId,
  target: ThingId,
  operator: SessionId,
  conversation: ConversationKey,
  start: EpochMs,
  end: EpochMs,
  expires: EpochMs,
  kinds: arr(kind, { min: 1, max: 8 }),
};
const scope = obj({ ...fields, request: opt(str({ min: 1, max: 64 })) });
export type Scope = Static<typeof scope>;
const grant = str({ min: 36, max: 36 });
export const AuditReceipt = obj({
  grant,
  scope: obj(fields),
  issued: EpochMs,
  revoked: bool(),
  attempts: int(),
  authorized: arr(EpochMs),
});
const receipt = obj({ record: AuditReceipt, retired: bool() });
export type Receipt = Static<typeof receipt>;
export const AuditOwner = kurowirePlugin.remote('audit-owner', {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({}),
  methods: {
    authorize: method(scope, obj({ grant })),
    revoke: method(obj({ grant })),
    history: method(obj({}), arr(receipt)),
  },
});
const args = { grant, grid: ThingId, page: int({ min: 1, max: 6 }) };
export const AuditQuery = obj(args);
const event = obj({
  kind,
  at: EpochMs,
  entry: opt(int()),
  anchor: opt(oneOf('input', 'continuation', 'assistant')),
  tool: opt(str()),
  tokens: opt(int()),
  task: opt(str()),
  state: opt(oneOf('done', 'failed', 'cancelled')),
});
export type Event = Static<typeof event>;
export const AuditPage = obj({
  events: arr(event),
  more: bool(),
  truncated: bool(),
  anchored: bool(),
  gaps: bool(),
});
export const Auditor = kurowirePlugin.remote('auditor', {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({ session: SessionId }),
  methods: { page: method(obj({ ...args, nonce: grant }), AuditPage) },
});
