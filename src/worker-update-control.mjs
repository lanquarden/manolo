// The image launcher talks to its own worker over an inherited IPC channel, never over the worker HTTP API.
import { setTimeout as sleep } from 'node:timers/promises';
import { withAbortSignal } from '@earendil-works/chord/context';

export function connectWorkerUpdate({ maintenance, startWork, startup, taskLoop, harness, context }) {
  if (!maintenance) return () => {};
  let draining;
  const send = message => {
    if (process.connected) process.send(message, () => {});
  };
  process.on('message', async message => {
    if (message?.type === 'enable' && !maintenance.enabled) {
      maintenance.enabled = true;
      maintenance.paused = false;
      startWork();
      send({ type: 'enabled' });
      return;
    }
    if (!maintenance.enabled) return;
    if (message?.type === 'resume') {
      draining?.abort();
      maintenance.paused = false;
      return;
    }
    if (message?.type !== 'drain' || maintenance.paused) return;
    const attempt = new AbortController();
    draining = attempt;
    const timer = setTimeout(() => attempt.abort(), message.timeout);
    try {
      maintenance.paused = true;
      // A paused worker serves no feed: the streams it was holding are ended now, so no tab sits `live` over a process that
      // has stopped answering, and the relay's own clients reconnect (into the refusal below) instead of waiting a rotation.
      maintenance.closeFeeds?.();
      await startup();
      await taskLoop.idle();
      attempt.signal.throwIfAborted();
      while (maintenance.writes || maintenance.inbox) await sleep(50, undefined, { signal: attempt.signal });
      await harness.waitForIdle(withAbortSignal(attempt.signal, context));
      attempt.signal.throwIfAborted();
      send({ type: 'drained', id: message.id });
    } catch {
      if (draining === attempt) maintenance.paused = false;
      send({ type: 'drain-refused', id: message.id });
    } finally {
      clearTimeout(timer);
      if (draining === attempt) draining = undefined;
    }
  });
  process.channel.unref();
  return port => send({ type: 'ready', port });
}
