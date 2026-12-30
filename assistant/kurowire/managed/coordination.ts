import {
  arr,
  bool,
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
import { kurowirePlugin } from './plugin.ts';

export const endpoints = {
  source: ThingId,
  agent: SessionId,
  target: ThingId,
  operator: SessionId,
  delegate: bool(),
};
const consent = { wake: opt(bool()), milestoneWake: opt(bool()) };
export const Grant = obj({ ...endpoints, ...consent });
export type Grant = Static<typeof Grant>;
export const Coordination = kurowirePlugin.remote('coordination', {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({}),
  state: { grants: arr(Grant) },
  methods: { setGrant: method(obj({ ...endpoints, ...consent, remove: bool() })) },
});

export const Destination = obj({ grid: ThingId });
export const Directory = arr(
  obj({ grid: ThingId, name: str(), project: str(), operator: str(), delegate: bool(), wake: bool(), milestoneWake: opt(bool()) }),
);
export const Snapshot = obj({
  agents: arr(obj({ name: str(), operator: bool(), status: str() })),
  sectors: arr(obj({ name: str(), state: str(), report: str() })),
  openTasks: int(),
  pendingQuestions: arr(str()),
  runningJobs: int(),
  limited: bool(),
});
// A request is scoped to the current grant generation. Never accept a raw queue key.
const Request = str({ min: 1, max: 64 });
export const Ticket = obj({ grid: ThingId, request: Request });
export const Dispatch = obj({
  grid: ThingId,
  request: Request,
  task: str({ min: 1, max: 4000 }),
  queueMinutes: opt(int({ min: 1, max: 10_080 })),
});
export const Outcome = obj({ outcome: oneOf('complete', 'blocked', 'decision', 'follow-up') });
export const Milestone = obj({
  milestone: str({ min: 1, max: 32 }),
  outcome: str({ min: 1, max: 320 }),
  evidence: str({ min: 1, max: 120 }),
  next: str({ min: 1, max: 200 }),
});
export type Milestone = Static<typeof Milestone>;
export const Receipt = obj({
  milestones: opt(arr(Milestone)),
  state: str(),
  answer: str(),
  truncated: bool(),
  signals: opt(arr(obj({ event: str(), reporter: SessionId }))),
});
export const GridBridge = kurowirePlugin.remote('grid-bridge', {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({ session: SessionId }),
  methods: {
    list: method(obj({}), Directory),
    inspect: method(Destination, Snapshot),
    delegate: method(Dispatch, Receipt),
    milestone: method(Milestone, obj({})),
    outcome: method(Outcome, obj({})),
    followUp: method(obj({}), obj({})),
    cancel: method(Ticket, Receipt),
    track: method(Ticket, Receipt),
  },
});
