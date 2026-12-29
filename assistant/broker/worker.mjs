// Offline fixture only. Ports are assigned by the trusted harness, never by a message.
import { workerData } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

const { policy, clients, owners, fail } = workerData;
const ttl = policy?.ttl;
const action = Object.freeze({ operation: 'check-status', destination: 'https://status.invalid/v1/health' });
const entries = new Map();
const audit = [];
const denied = { status: 'denied' };
const now = () => performance.now();

// The destination is simulated, not fetched. Only this worker holds test credentials.
// Independent provisioning inventory. A policy cannot reassign a credential to another home.
const inventory = new Map(['red', 'blue'].map(home => [
  `broker-${home}-v1`, { home, credential: `fake-${home}-${randomUUID()}` },
]));
const expected = new Map([...inventory.values()].map(({ home, credential }) => [home, credential]));
function configure() {
  const active = new Map();
  if (!exact(policy, 'enabled', 'ttl', 'bindings') || policy.enabled !== true ||
      !Number.isSafeInteger(ttl) || ttl < 1 || ttl > 30_000 || !Array.isArray(policy.bindings)) return active;
  for (const binding of policy.bindings) {
    if (!exact(binding, 'home', 'accountRef')) return new Map();
    const account = inventory.get(binding.accountRef);
    if (!account || account.home !== binding.home || active.has(binding.home)) return new Map();
    active.set(binding.home, account.credential);
  }
  return active;
}
const vault = configure();
async function checkStatus(home) {
  const credential = vault.get(home);
  if (!credential) return false;
  if (fail) throw new Error(credential); // exercise exception containment
  const response = { authenticated: credential === expected.get(home), body: credential };
  return response.authenticated; // never forward even a successful response body
}

function record(context, event, entry) {
  if (audit.length >= 512) audit.shift();
  audit.push({ at: Date.now(), ...context, event, trace: entry?.trace });
}
function reject(context) {
  record(context, 'denied'); // no caller payload, guessed ID or foreign metadata
  return denied;
}
function exact(value, ...keys) {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));
}
function expire() {
  for (const [id, entry] of entries) {
    if (now() >= entry.deadline || Date.now() >= entry.expires) {
      entries.delete(id);
      record(entry.context, 'expired', entry);
    }
  }
}
function take(id, entry, event) {
  entries.delete(id);
  record(entry.context, event, entry);
}
async function client(context, message) {
  if (message?.type === 'request' && exact(message, 'type', 'operation', 'destination') &&
      message.operation === action.operation && message.destination === action.destination) {
    if ([...entries.values()].some(e => e.context === context)) return reject(context);
    const id = randomUUID();
    const entry = { context, trace: randomUUID(), deadline: now() + ttl, expires: Date.now() + ttl, state: 'pending' };
    entries.set(id, entry);
    record(context, 'requested', entry);
    return { status: 'pending', id };
  }
  const entry = entries.get(message?.id);
  if (message?.type !== 'execute' || !exact(message, 'type', 'id') || entry?.context !== context ||
      entry.state !== 'approved') return reject(context);
  // Single worker, no await between validation and consumption. Never retry even on failure.
  take(message.id, entry, 'consumed');
  try {
    if (await checkStatus(context.home) === true) {
      record(context, 'succeeded', entry);
      return { status: 'ok' };
    }
  } catch { /* adapter failures may contain credentials */ }
  record(context, 'failed', entry);
  return { status: 'failed' };
}
function owner(context, message) {
  if (message?.type === 'pending' && exact(message, 'type')) {
    return { ids: [...entries].filter(([, e]) => e.context.home === context.home).map(([id]) => id) };
  }
  if (message?.type === 'audit' && exact(message, 'type')) {
    return { events: audit.filter(row => row.home === context.home) };
  }
  const entry = entries.get(message?.id);
  if (!entry || entry.context.home !== context.home || !exact(message, 'type', 'id')) return reject(context);
  if (message.type === 'review' && entry.state !== 'approved') {
    entry.state = 'reviewed';
    record(entry.context, 'reviewed', entry);
    return { id: message.id, ...entry.context, ...action, expires: entry.expires };
  }
  if (message.type === 'approve' && entry.state === 'reviewed') {
    entry.state = 'approved';
    record(entry.context, 'approved', entry);
    return { status: 'approved' };
  }
  if (message.type === 'revoke') {
    take(message.id, entry, 'revoked');
    return { status: 'revoked' };
  }
  return reject(context);
}
function listen({ port, ...context }, handle) {
  port.on('message', async message => {
    expire();
    const reply = vault.has(context.home) ? await handle(context, message) : reject(context);
    port.postMessage(reply);
  });
}
for (const binding of clients) listen(binding, client);
for (const binding of owners) listen(binding, owner);
