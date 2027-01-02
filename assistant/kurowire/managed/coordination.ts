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
import { drawnInput, type InputAuthor } from '@earendil-works/pi-roam/v1/harness';
import { kurowirePlugin } from './plugin.ts';

export const endpoints = {
  source: ThingId,
  agent: SessionId,
  target: ThingId,
  operator: SessionId,
  delegate: bool(),
};
const consent = { wake: opt(bool()), milestoneWake: opt(bool()), questionWake: opt(bool()) };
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
  obj({
    grid: ThingId,
    name: str(),
    project: str(),
    operator: str(),
    delegate: bool(),
    wake: bool(),
    milestoneWake: opt(bool()),
    questionWake: opt(bool()),
  }),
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
// Keep the old author so retained updates stay tool-free on downgrade.
export const statusAuthor = 'Cross-grid status';
export const statusEntry = { kind: kurowirePlugin.id('task-status'), data: 1 } as const;
export const isStatusEntry = (entry: Parameters<typeof drawnInput>[0], author?: InputAuthor) =>
  author?.kind === 'plugin' && author.plugin === kurowirePlugin.name && author.name === statusAuthor &&
  entry?.kind === statusEntry.kind && drawnInput(entry)?.data === statusEntry.data;
// Distinct from the legacy script tool: an older worker cannot replay an
// interrupted direct read using its less-restricted script implementation.
export const trackTaskTool = 'track_task';
export const statusTrackCall = ({ grid, request }: Static<typeof Ticket>) => JSON.stringify(['track-status', grid, request]);
export const StatusEvent = oneOf('complete', 'blocked', 'decision');
export function isStatusEvent(event: string): event is Static<typeof StatusEvent> {
  return event === 'complete' || event === 'blocked' || event === 'decision';
}
export const Outcome = obj({ outcome: oneOf('complete', 'blocked', 'decision', 'follow-up') });
export const Milestone = obj({
  milestone: str({ min: 1, max: 32 }),
  outcome: str({ min: 1, max: 320 }),
  evidence: str({ min: 1, max: 120 }),
  next: str({ min: 1, max: 200 }),
});
export type Milestone = Static<typeof Milestone>;
export const reportCall = (action: string, item?: Milestone) =>
  JSON.stringify([action, item?.milestone, item?.outcome, item?.evidence, item?.next]);
export const Receipt = obj({
  statusUpdate: opt(StatusEvent),
  milestones: opt(arr(Milestone)),
  state: str(),
  answer: str(),
  truncated: bool(),
  reason: opt(str()),
  signals: opt(arr(obj({ event: str(), reporter: SessionId }))),
});
const reference = { grid: ThingId, request: Request, grant: str({ min: 36, max: 36 }) };
export const QuestionRef = obj(reference);
const nonce = str({ min: 36, max: 36 });
export const Advice = obj({ ...reference, choice: int({ min: 1, max: 6 }) });
export const Disclosure = obj({ revision: str(), matter: str() });
export const AdviceReceipt = obj({ status: oneOf('nonbinding-only') });
export const OwnerRequired = obj({ status: oneOf('owner-required') });
export const GridBridge = kurowirePlugin.remote('grid-bridge', {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({ session: SessionId }),
  methods: {
    getQuestion: method(obj({ ...reference, nonce }), Disclosure),
    recommendQuestion: method(obj({ ...reference, nonce, choice: int({ min: 1, max: 6 }) }), AdviceReceipt),
    answerQuestion: method(QuestionRef, OwnerRequired),
    linkedTurn: method(obj({ main: str(), submission: str() }), bool()),
    list: method(obj({}), Directory),
    inspect: method(Destination, Snapshot),
    delegate: method(Dispatch, Receipt),
    milestone: method(obj({ item: Milestone, nonce }), obj({})),
    outcome: method(obj({ item: Outcome, nonce }), obj({})),
    followUp: method(obj({ nonce }), obj({})),
    cancel: method(Ticket, Receipt),
    track: method(obj({ grid: ThingId, request: Request, nonce: opt(nonce) }), Receipt),
  },
});
