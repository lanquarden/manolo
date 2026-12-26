import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

// One disposable instance per task. Only the trusted harness gets both ends.
export function controller({ lifetime = 120000, silence = 5000 } = {}) {
  const deadline = performance.now() + lifetime;
  const id = randomUUID();
  let last = performance.now(), mode = 'agent', pending, version = 0;
  function settle(result) {
    pending?.resolve(result);
    pending = undefined;
  }
  function stop() {
    mode = 'stopped';
    clearInterval(timer);
    settle('denied');
  }
  function live() {
    const now = performance.now();
    if (now >= deadline || now - last >= silence) stop();
    return mode !== 'stopped';
  }
  const timer = setInterval(live, 100).unref();
  // No browser handle, generic RPC, URLs, credentials or deferred command queue.
  async function agent(action) {
    if (!live() || mode !== 'agent' || pending || !['open', 'check'].includes(action)) return 'denied';
    return new Promise(resolve => { pending = { action, key: randomUUID(), resolve }; });
  }
  function owner(session, op, epoch, key, result) {
    if (session !== id || !live()) return null;
    if (op === 'stop') { stop(); return { mode }; }
    if (op === 'take' && mode === 'agent' && epoch === version) {
      mode = pending ? 'draining' : 'private';
      version++;
    } else if (op === 'return' && mode === 'private' && epoch === version) {
      mode = 'agent';
      version++;
    } else if (op === 'ack' && pending && key === pending.key) {
      settle(mode === 'draining' ? 'denied' : pending.action === 'open' ? 'opened' : result === 'yes' ? 'signed-in' : 'signed-out');
      if (mode === 'draining') mode = 'private';
    } else if (op !== 'pulse') return null;
    last = performance.now();
    const command = pending && !pending.sent ? { action: pending.action, key: pending.key } : null;
    if (command) pending.sent = true;
    return { mode, version, command };
  }
  return { id, owner, agent, stop };
}
