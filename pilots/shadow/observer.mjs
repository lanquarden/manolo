import { promptFingerprint } from '../../src/prompt-evidence.mjs';

// Synthetic caller grants, not a discovery mechanism. Only public fixture IDs may enter evidence.
const grants = new Map([
  ['author', ['implement', 'document']],
  ['reader', ['document']],
]);

function classify(reply, options) {
  if (typeof reply !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(reply)) return { reason: 'schema' };
  if (reply === 'abstain') return { outcome: 'abstained', reason: 'explicit' };
  if (!options.includes(reply)) return { reason: 'out-of-set' };
  return { outcome: 'answered', value: reply, reason: 'choice' };
}

async function ask(model, messages, options, signal, timeoutMs) {
  if (signal?.aborted) return { reason: 'cancelled' };
  if (!model) return { reason: 'no-model' };
  const controller = new AbortController();
  let timer, cancel;
  const deadline = performance.now() + timeoutMs;
  const stopped = new Promise(resolve => {
    const stop = reason => {
      resolve({ reason });
      controller.abort();
    };
    cancel = () => stop('cancelled');
    signal?.addEventListener('abort', cancel, { once: true });
    timer = setTimeout(() => stop('timeout'), timeoutMs);
  });
  try {
    const reply = Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return model(messages, controller.signal);
    })
      .then(value => classify(value, options), () => ({ reason: 'provider' }));
    const result = await Promise.race([stopped, reply]);
    // A synchronous fixture can delay timer delivery.
    if (!controller.signal.aborted && performance.now() >= deadline) {
      controller.abort();
      return { reason: 'timeout' };
    }
    return result;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

export function composition(caller, input) {
  const options = grants.get(caller);
  const question = {
    type: 'choice', version: 1, abstain: 'abstain',
    instructions: 'Return one listed Blueprint ID or abstain. No explanation.',
    criteria: 'Choose the best fit for the requested work. Abstain if unclear or no fit.',
    options: [...options],
  };
  const messages = [
    { role: 'system', content: JSON.stringify(question), timestamp: 0 },
    { role: 'user', content: input, timestamp: 0 },
  ];
  const fingerprint = promptFingerprint(messages);
  return { messages, fingerprint, question };
}

// Called only by pilot runners, with an already committed acknowledgement.
// No Task, tools, catalog references, or ledger handles cross the fixture boundary.
export async function observe(ack, request, { model, signal, timeoutMs = 100, live = false } = {}) {
  const { caller, input, blueprint, blueprintRevision, profile, model: pin } = request;
  const options = grants.get(caller);
  if (ack?.status !== 'queued' || !options || [blueprint, blueprintRevision, profile, pin].some(v => v != null)) return;
  const start = performance.now();
  const { question, messages, fingerprint } = composition(caller, input);
  const bound = live ? 30_000 : Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 1000 ? timeoutMs : 100;
  const verdict = await ask(model, messages, options, signal, bound);
  return {
    caller, contract: 'suggest-blueprint', version: question.version,
    servedFingerprint: fingerprint.id, options: [...options],
    ...(!live && { source: 'fixture', model: model ? 'scripted-v1' : null, additionalUsd: 0 }),
    outcome: 'failed', value: question.abstain, ...verdict,
    timeoutMs: bound, latencyMs: performance.now() - start,
  };
}
