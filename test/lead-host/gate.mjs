// Worker-local trusted host, one session per fork. See ./proof.md.
import { createHash } from 'node:crypto';
const deny = () => { throw Error('Lead request withheld. Check enrollment and context. Do not replay.'); };
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const equal = (a,b) => ['session','workspace','grid','scope','provider','model','endpoint'].every(k => a[k] && a[k] === b[k]);
export function gate(session, authority) {
  if (!session || typeof session !== 'string') deny();
  const attempts = new WeakMap();
  const stock = () => authority.stock(session) === true;
  function begin(runtime, ref, attempt) {
    if (stock()) return true;
    const { conversationId, signal } = runtime;
    attempts.delete(signal);
    if (conversationId !== 1 || signal.aborted) return false;
    try {
      const d = authority.prepare(session, '1');
      if (d.kind !== 'target' || !Number.isSafeInteger(d.generation) || d.generation < 1 ||
          d.binding.session !== session || d.binding.provider !== ref.provider || d.binding.model !== ref.modelId) return false;
      attempts.set(signal, { d, attempt, phase: 'preparing' });
      return true;
    } catch { return false; }
  }
  function check(signal, phase) {
    const row = attempts.get(signal);
    if (!row || signal.aborted || row.phase !== phase) deny();
    return row;
  }
  const refusals = new Map();
  function overflow(signal, first, person, request) {
    const row = check(signal, 'preparing');
    if (row.attempt !== 1 || !authority.claim?.(session, first, person, request, row.d.generation)) return;
    row.phase = 'overflow';
    row.first = first;
  }
  // Only an actual host veto of this initial attempt can become a rejection.
  // Wait for the post-commit native run-end note before recording it.
  function ended(notes) {
    if (stock()) return;
    for (const {conversationId, end} of notes) {
      if (conversationId !== 1 || !end?.first) continue;
      const rejected = refusals.get(end.taskId) === end.first && end.reason === 'model_error' &&
        end.detail === 'Lead request withheld';
      refusals.delete(end.taskId);
      authority.end(session, conversationId, end.first, rejected);
    }
  }
  function seal(signal, binding, messages, current) {
    const row = check(signal, 'preparing');
    if (!equal(binding, row.d.binding) || !current()) deny();
    Object.assign(row, { phase: 'sealed', hash: digest(messages), current });
  }
  function match(row, model, provider) {
    const b = row.d.binding;
    if (!row.current() || b.provider !== provider || b.model !== model.id || b.endpoint !== model.baseUrl ||
        model.api !== 'openai-completions' || !/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(b.endpoint)) deny();
  }
  function ready(runtime, model, messages) {
    if (stock()) return true;
    try {
      const pending = attempts.get(runtime.signal);
      if (pending?.phase === 'overflow' && pending.attempt === 1 && !runtime.signal.aborted)
        refusals.set(runtime.taskId, pending.first);
      const row = check(runtime.signal, 'sealed');
      match(row, model, model.provider);
      if (digest(messages) !== row.hash) deny();
      row.phase = 'ready';
      return true;
    } catch { return false; }
  }
  const guarded = new WeakSet();
  function primary(provider) { guarded.add(provider.streamSimple); }
  function code(provider) {
    if (!stock() && !guarded.has(provider.streamSimple)) deny();
  }
  const registrations = new WeakSet();
  function register(provider) {
    registrations.add(provider.streamSimple);
    return provider;
  }
  function authorize(provider, model, input, signal) {
    if (stock()) return;
    if (!registrations.has(provider.streamSimple)) deny();
    const row = check(signal, 'ready');
    match(row, model, provider.id);
    if (digest(input.messages) !== row.hash) deny();
    row.phase = 'authorized';
  }
  function held(signal, provider, model, messages) {
    if (stock()) return;
    const row = check(signal, 'authorized');
    match(row, model, provider);
    if (row.hash !== digest(messages)) deny();
    row.phase = 'held';
  }
  function transport(signal, model) {
    const row = check(signal, 'held');
    const { binding, permit } = row.d;
    match(row, model, binding.provider);
    row.phase = 'transport';
    let body;
    return {
      payload(value) {
        if (body !== undefined) deny();
        body = JSON.stringify(value);
      },
      async fetch(url, init) {
        check(signal, 'transport');
        attempts.delete(signal);
        if (!body || init?.method !== 'POST' || String(url) !== binding.endpoint + '/chat/completions' ||
            typeof init.body !== 'string' || JSON.stringify(JSON.parse(init.body)) !== body) deny();
        let pending;
        try {
          authority.dispatch(permit, { ...binding, session, conversation: '1' }, () => {
            match(row, model, binding.provider);
            if (signal.aborted || pending) deny();
            pending = fetch(url, { ...init, redirect: 'error' });
          });
        } catch { deny(); }
        return pending ?? deny();
      },
    };
  }
  return Object.freeze({ stock, begin, seal, ready, overflow, ended, primary, code, register, authorize, held, transport, fault: signal => attempts.delete(signal),
    recovery: (signal, conversationId) => {
      const { d } = check(signal, 'preparing');
      if (conversationId !== 1) deny();
      return authority.recovery?.(session, conversationId, d.generation);
    } });
}
