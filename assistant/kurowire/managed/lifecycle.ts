import {
  arr,
  bool,
  int,
  method,
  obj,
  oneOf,
  Server,
  SessionId,
  ThingId,
  WorkspaceId,
  type Static,
} from '@earendil-works/pi-roam/v1';
import { kurowirePlugin } from './plugin.ts';
import { Id } from './shapes.ts';

// Only aggregate counts and closed vocabularies cross the boundary. Never return
// prompts, paths, branch names, reasons, task text, or git command output.
const Evidence = obj({
  sampled: int(),
  created: int(),
  members: int(),
  working: int(),
  unknownActivity: int(),
  attention: int(),
  assignments: int(),
  returns: int(),
  decisions: int(),
  answers: int(),
  unseen: int(),
  jobs: int(),
  wakes: int(),
  daemons: int(),
  delegations: int(),
  limited: bool(),
  location: oneOf('shared', 'overlap', 'unverified'),
});
export type Evidence = Static<typeof Evidence>;
export const Lifecycle = kurowirePlugin.remote('sector-preview', {
  version: 1,
  hostAddress: () => Server(),
  params: { project: WorkspaceId, grid: ThingId },
  admission: obj({}),
  state: { revision: int() },
  methods: {
    preview: method(obj({ sector: Id, revision: int(), members: arr(SessionId, { max: 64 }) }), Evidence),
  },
});
