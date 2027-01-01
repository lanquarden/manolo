import {
  arr,
  bool,
  EpochMs,
  int,
  isChordError,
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
export const RECEIPT_LIMIT = 'audit-receipt-capacity';
export const atReceiptLimit = (error: unknown) =>
  isChordError(error) && error.code === 'forbidden' && error.details === RECEIPT_LIMIT;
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
const receiptFields = {
  grant,
  scope: obj(fields),
  issued: EpochMs,
  revoked: bool(),
  attempts: int(),
  authorized: arr(EpochMs),
};
// The two already published version-one shapes. Keep both immutable.
export const Receipt658 = obj(receiptFields);
export const AuditReceipt = obj({
  ...receiptFields,
  investigation: opt(
    obj({
      range: oneOf('whole', 'since', 'custom'),
      lower: int(),
      reader: opt(SessionId),
      extended: bool(),
      contentEntry: opt(int()),
      batches: int(),
      scanned: int(),
      gaps: bool(),
      completed: opt(EpochMs),
    }),
  ),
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

// A separate owner action; a coordination grant or v1 receipt is never enough.
const subjects = {
  agent: SessionId,
  source: ThingId,
  operator: SessionId,
  target: ThingId,
  conversation: ConversationKey,
};
const exact = {
  entry: int({ min: 1, max: Number.MAX_SAFE_INTEGER - 1 }),
  requestId: str({ min: 1, max: 200 }),
};
const selection = {
  ...subjects,
  range: oneOf('whole', 'since', 'custom'),
  start: opt(EpochMs),
  end: opt(EpochMs),
  kinds: arr(kind, { min: 1, max: 8 }),
};
const approval = { ticket: grant, reader: SessionId, upper: int(), lower: int() };
const review = obj({ ...approval, name: str() });
export type ReaderReview = Static<typeof review>;
const plan = obj({
  readerApproval: opt(obj(approval)),
  ...selection,
  extended: opt(bool()),
  content: opt(obj({ ...exact, approvedText: str({ min: 1, max: 500 }) })),
});
export type Plan = Static<typeof plan>;
const checkpoint = obj({
  ...selection,
  grant,
  upper: int(),
  lower: int(),
  scanned: int(),
  page: int(),
  gaps: bool(),
  more: bool(),
  extended: bool(),
  expires: EpochMs,
  summary: str(),
  contentEntry: opt(int()),
  renewable: opt(bool()),
  reader: opt(SessionId),
  reason: oneOf('ready', 'scanning', 'exhausted', 'cancelled', 'expired', 'retired', 'failed', 'awaiting'),
});
export type Progress = Static<typeof checkpoint>;
const candidate = obj({ grid: ThingId, session: SessionId });
export const InvestigationOwner = kurowirePlugin.remote('investigation-owner', {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({}),
  methods: {
    reviewReader: method(obj(selection), review),
    eligible: method(
      obj({ includeInherited: opt(bool()), candidates: arr(candidate, { max: 32 }) }),
      arr(candidate),
    ),
    preview: method(obj({ ...subjects, ...exact }), str({ max: 500 })),
    start: method(plan, obj({ grant, upper: int() })),
    cancel: method(obj({ grant })),
    renew: method(obj({ grant }), obj({ grant, upper: int() })),
    resume: method(obj({ grant }), obj({ requestId: grant, page: int() })),
    progress: method(obj({}), arr(checkpoint)),
  },
});
const batch = { grant, page: int({ min: 1, max: Number.MAX_SAFE_INTEGER - 1 }), entry: opt(exact.entry) };
export const InvestigationQuery = obj(batch);
export const InvestigationPage = obj({
  more: bool(),
  gaps: bool(),
  scanned: int(),
  upper: int(),
  summary: str(),
  events: arr(event),
  excerpt: opt(str({ max: 500 })),
  untrusted: opt(bool()),
});
export const Investigation = kurowirePlugin.remote('investigation', {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({ session: SessionId }),
  methods: {
    page: method(obj({ ...batch, nonce: grant }), InvestigationPage),
    acknowledge: method(obj({ grant, page: int(), nonce: grant })),
  },
});
