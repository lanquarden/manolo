/**
 * The worker's side of the freshness feed: one internal, authenticated stream per owner, fed by the revisions that the Task
 * ledger, the Task Inbox and the Chat question store commit.
 *
 * The endpoint is not browser-facing. Only the relay calls it, with its own agent credential and the owner it asserted, and
 * the relay opens one upstream per owner+agent rather than one per tab. The worker therefore sees at most one subscriber
 * per active owner, and the cap here is defence in depth for a relay that misbehaves or one that is rolled back to a build
 * without a shared upstream.
 *
 * The worker owns no cadence of its own: a `ready` when the subscription attaches, a `dirty` when a committed revision
 * moved, a heartbeat while nothing happens, and a rotation that ends the stream so the relay re-authenticates rather than
 * holding an open request for a credential it can no longer check.
 */
import {
  MAX_WORKER_STREAMS, MAX_WORKER_STREAMS_PER_SCOPE, STREAM_HEARTBEAT_MS, STREAM_ROTATE_MS, WORKER_DIRTY_WINDOW_MS,
} from './workspace-events-contract.mjs';
import { createStreamHub } from './workspace-events-stream.mjs';

export function createWorkerEvents({
  feed, revisions, heartbeatMs = STREAM_HEARTBEAT_MS, rotateMs = STREAM_ROTATE_MS, dirtyWindowMs = WORKER_DIRTY_WINDOW_MS,
  timers,
}) {
  const hub = createStreamHub({
    maxPerScope: MAX_WORKER_STREAMS_PER_SCOPE, maxTotal: MAX_WORKER_STREAMS,
    heartbeatMs, rotateMs, dirtyWindowMs, ...(timers && { timers }),
  });
  // The feed publishes only after a commit, and only for the scope the writer named. A listener that detaches leaves
  // nothing behind: the revision is durable and the next `ready` reports it.
  const detachFeed = feed.subscribe(({ scope, topics }) => hub.publish(scope, topics));
  return {
    /**
     * Attach one response. The caller has already authenticated it (bearer + asserted owner) and applied its own scope
     * gate; this only admits it against the caps and writes the stream. A refusal is capacity: the caller answers 429.
     */
    attach({ req, res, scope, onClose }) {
      return hub.attach({ req, res, scope, cursor: () => revisions.read(scope), epoch: feed.epoch, onClose });
    },
    closeAll(reason) {
      hub.closeAll(reason);
    },
    size() {
      return hub.size();
    },
    scopes() {
      return hub.scopes();
    },
    dispose() {
      hub.closeAll('drain');
      detachFeed();
    },
  };
}
