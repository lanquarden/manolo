import {
  arr,
  EpochMs,
  int,
  method,
  obj,
  oneOf,
  Server,
  SessionId,
  type Static,
  str,
  ThingId,
  WorkspaceId,
} from '@earendil-works/pi-roam/v1';
import { Expected } from './decision.ts';
import { kurowirePlugin } from './plugin.ts';

export const Purpose = oneOf('read', 'recommend');
export type Purpose = Static<typeof Purpose>;
const grant = str({ min: 36, max: 36 });
const selection = { project: WorkspaceId, expected: Expected };
export const Review = obj({ grant, text: str({ max: 32000 }) });
export type Review = Static<typeof Review>;
export const Record = obj({
  grant,
  action: Purpose,
  state: str(),
  expires: EpochMs,
  agent: SessionId,
  grid: ThingId,
  request: str(),
  question: str(),
  choice: int(),
});
export type Record = Static<typeof Record>;
export const QuestionOwner = kurowirePlugin.remote('question-owner', {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({}),
  state: { revoked: arr(str()) },
  methods: {
    review: method(obj({ ...selection, action: Purpose }), Review),
    authorize: method(Review, Record),
    revoke: method(obj({ grant }), Record),
    history: method(obj({}), arr(Record)),
    advice: method(obj(selection), arr(Record)),
  },
});
