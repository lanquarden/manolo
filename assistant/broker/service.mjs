// Disposable test child, one home and one session per process. No network.
import { randomUUID, createHash } from 'node:crypto';
import { once } from 'node:events';
import { Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { MessageChannel, Worker } from 'node:worker_threads';

process.umask(0o077);
const denied = { status: 'denied' };
const action = { operation: 'check-status', destination: 'https://status.invalid/v1/health' };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const exact = (obj, ...keys) =>
  obj && Object.getPrototypeOf(obj) === Object.prototype && same(Object.keys(obj).sort(), keys.sort());
const stop = () => process.exit(1); // never forward errors or raw adapter responses
const db = new DatabaseSync('ledger.sqlite');
db.exec(`PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL;
 CREATE TABLE IF NOT EXISTS site (id INTEGER PRIMARY KEY CHECK(id=1), binding TEXT);
 CREATE TABLE IF NOT EXISTS spent (digest TEXT PRIMARY KEY) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS audit (seq INTEGER PRIMARY KEY, at INTEGER, actor TEXT, event TEXT, trace TEXT);`);
const record = (actor, event, trace = null) =>
  db.prepare('INSERT INTO audit VALUES(NULL,?,?,?,?)').run(Date.now(), actor, event, trace);
const agent = new MessageChannel(),
  owner = new MessageChannel();
let site,
  fault,
  pending,
  last = Date.now();
function start(msg) {
  const { binding: b, policy, inject } = msg;
  if (
    !exact(b, 'owner', 'home', 'project', 'grid', 'session', 'main', 'generation', 'accountRef') ||
    !Object.values(b).every((s) => typeof s === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(s)) ||
    !['red', 'blue'].includes(b.home) ||
    b.main !== '1' ||
    b.accountRef !== `broker-${b.home}-v1` ||
    !exact(policy, 'enabled', 'bindings', 'ttl') ||
    policy.enabled !== true ||
    !Number.isSafeInteger(policy.ttl) ||
    policy.ttl < 1 ||
    policy.ttl > 30000 ||
    !same(policy.bindings, [{ home: b.home, accountRef: b.accountRef }])
  )
    stop();
  db.prepare('INSERT OR IGNORE INTO site VALUES(1,?)').run(JSON.stringify(b));
  if (!same(JSON.parse(db.prepare('SELECT binding FROM site').get().binding), b)) stop();
  fault = inject;
  site = b;
  // The worker still enforces the independent synthetic inventory and both clocks.
  const worker = new Worker(new URL('./worker.mjs', import.meta.url), {
    env: {},
    transferList: [agent.port2, owner.port2],
    workerData: {
      policy,
      fail: fault === 'adapter',
      clients: [{ port: agent.port2, home: b.home, requester: b.session, task: b.generation }],
      owners: [{ port: owner.port2, home: b.home }],
    },
  });
  worker.on('error', stop).on('exit', stop);
  record('system', 'started');
  return site;
}
async function call(channel, msg) {
  const response = once(channel.port1, 'message');
  channel.port1.postMessage(msg);
  return (await response)[0];
}
async function handle(actor, msg) {
  const reject = () => {
    record(actor, 'denied');
    return denied;
  };
  const now = Date.now();
  if (now < last) stop();
  last = now;
  if (pending && (now >= pending.expires || performance.now() >= pending.deadline)) {
    record('system', 'expired', pending.trace);
    pending = undefined;
  }
  if (actor === 'agent' && !pending && same(msg, { type: 'request', ...action })) {
    const answer = await call(agent, msg);
    if (answer.status !== 'pending') return reject();
    const { id } = answer;
    const view = await call(owner, { type: 'review', id });
    const { expires } = view;
    if (
      !same(view, {
        id,
        home: site.home,
        requester: site.session,
        task: site.generation,
        ...action,
        expires,
      }) ||
      !Number.isSafeInteger(expires) ||
      expires <= Date.now()
    )
      return reject();
    const trace = randomUUID();
    const review = JSON.stringify({ ...site, ...action, id, expires }, null, 2);
    pending = {
      id,
      expires,
      deadline: performance.now() + (expires - Date.now()),
      trace,
      review,
      state: 'pending',
    };
    record(actor, 'requested', trace);
    return { status: 'pending', id };
  }
  if (!pending) return reject();
  const { id, trace, review, state } = pending;
  if (actor === 'owner') {
    if (same(msg, { type: 'inspect' })) {
      record(actor, 'inspected', trace);
      return { status: 'inspect', review };
    }
    if (same(msg, { type: 'review' })) {
      record(actor, 'reviewed', trace);
      if (state === 'pending') pending.state = 'reviewed';
      return { status: pending.state, review };
    }
    if (!exact(msg, 'type', 'review') || msg.review !== review) return reject();
    if (
      msg.type === 'approve' &&
      state === 'reviewed' &&
      (await call(owner, { type: 'approve', id })).status === 'approved'
    ) {
      record(actor, 'approved', trace);
      pending.state = 'approved';
      return { status: 'approved' };
    }
    if (msg.type === 'revoke' && (await call(owner, { type: 'revoke', id })).status === 'revoked') {
      record(actor, 'revoked', trace);
      pending = undefined;
      return { status: 'revoked' };
    }
    return reject();
  }
  if (!same(msg, { type: 'execute', id }) || state !== 'approved') return reject();
  // No resume path: a crash burns even unspent in-memory approvals. UNIQUE
  // and a full synchronous commit fence dispatch, including ambiguous results.
  pending = undefined;
  db.exec('BEGIN IMMEDIATE');
  db.prepare('INSERT INTO spent VALUES(?)').run(createHash('sha256').update(id).digest('hex'));
  record(actor, 'consumed', trace);
  db.exec('COMMIT');
  if (fault === 'crash') stop();
  const ok = same(await call(agent, msg), { status: 'ok' });
  record(actor, ok ? 'succeeded' : 'failed', trace);
  return { status: ok ? 'ok' : 'failed' };
}
let busy = false;
for (const [actor, fd] of [
  ['agent', 3],
  ['owner', 4],
]) {
  const socket = new Socket({ fd, readable: true, writable: true });
  socket.on('close', stop).on('error', stop);
  createInterface({ input: socket }).on('line', async (line) => {
    try {
      if (line.length > 4096 || (!site && actor !== 'owner')) stop();
      if (busy) {
        record(actor, 'denied');
        socket.write(JSON.stringify(denied) + '\n');
        return;
      }
      busy = true;
      const msg = JSON.parse(line);
      const answer = site ? await handle(actor, msg) : start(msg);
      socket.write(JSON.stringify(answer) + '\n');
      busy = false;
    } catch {
      stop();
    }
  });
}
