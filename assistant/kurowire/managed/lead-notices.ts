import { arr, bool, int, method, obj, oneOf, Server, SessionId, str, ThingId, type Static } from '@earendil-works/pi-roam/v1';
import { kurowirePlugin } from './plugin.ts';

export const proactiveAuthor = 'Lead inbox status';
export const route = { source: ThingId, agent: SessionId, target: ThingId, operator: SessionId };
export const Configure = obj({ ...route, expected: str(), mode: oneOf('off', 'manual', 'wake') });
export const Pair = Configure;
export const NoticeCategory = oneOf('blocker', 'coordination', 'improvement', 'dependency', 'result');
export const Compose = obj({ key: str({ min: 1, max: 64 }), category: NoticeCategory, text: str({ min: 1, max: 400 }) });
export type Compose = Static<typeof Compose>;
const id = str({ min: 36, max: 36 });
export const Stored = obj({ id, persisted: bool(), wakeAdmitted: bool(), acknowledged: bool() });
export const Pending = arr(obj({ id, category: NoticeCategory, text: str(), at: int(), wakeAdmitted: bool(), receipt: id }));
export const Acknowledge = obj({ id, receipt: id });
const nonce = str({ min: 36, max: 36 });
export const noticeCall = (action: string, grid: string, value?: Compose | { id: string; receipt: string }) =>
  JSON.stringify([action, grid, value && ('key' in value ? [value.key, value.category, value.text] : [value.id, value.receipt])]);

export const LeadNoticeOwner = kurowirePlugin.remote('lead-notice-owner', {
  version: 1, params: {}, hostAddress: () => Server(), admission: obj({}),
  methods: { pairs: method(obj({}), arr(Pair)), configure: method(Configure) },
});
export const LeadNoticeWorker = kurowirePlugin.remote('lead-notice-worker', {
  version: 1, params: {}, hostAddress: () => Server(), admission: obj({ session: SessionId }),
  methods: {
    send: method(obj({ item: Compose, nonce }), Stored),
    read: method(obj({ nonce }), Pending),
    acknowledge: method(obj({ id, receipt: id, nonce }), Stored),
  },
});
