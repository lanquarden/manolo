import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openTurnStore } from '../src/turn-store.mjs';

// The keys the relay mints, derived independently here so a change on either side breaks the test rather than the wire.
const relayKey = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const turnId = (owner, agent, id) => relayKey('web', owner, agent, id);

const workspace = t => {
  const root = mkdtempSync(join(tmpdir(), 'manolo-turn-store-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

const opened = (t, name = 'turns.sqlite') => {
  const path = join(workspace(t), name);
  const store = openTurnStore(path);
  t.after(() => { try { store.db.close(); } catch { /* already closed by the test */ } });
  return { store, path };
};

const png = data => ({ mimeType: 'image/png', data: Buffer.from(data).toString('base64') });

test('admission is idempotent on identical text and refuses a reused ID with different text', t => {
  const { store } = opened(t);
  const at = Date.UTC(2026, 4, 1, 12);
  assert.deepEqual(store.admit({ owner: 'owner', agent: 'primary', clientId: 't1', text: 'first', now: at }), { status: 'pending' });
  assert.deepEqual(store.admit({ owner: 'owner', agent: 'primary', clientId: 't1', text: 'first', now: at + 5000 }), { status: 'pending' },
    'a retry with the same text re-reads the same turn');
  assert.throws(() => store.admit({ owner: 'owner', agent: 'primary', clientId: 't1', text: 'second' }), { statusCode: 409 });
  const row = store.row({ owner: 'owner', agent: 'primary', id: 't1' });
  assert.equal(row.id, turnId('owner', 'primary', 't1'), 'the stored ID is the relay-scoped key');
  assert.equal(row.client_id, 't1');
  assert.equal(row.session_id, relayKey('web-session', 'owner', 'primary'));
  assert.equal(row.created_at, new Date(at).toISOString());
  assert.equal(row.input, 'first');
  assert.equal(store.history({ owner: 'owner', agent: 'primary' }).length, 1, 'the retry did not add a row');
  // Bounded and explicit about what it will not accept.
  assert.throws(() => store.admit({ owner: 'owner', agent: 'primary', clientId: 't2', text: '' }), { statusCode: 400 });
  assert.throws(() => store.admit({ owner: 'owner', agent: 'primary', clientId: 't2', text: '   ' }), { statusCode: 400 });
  assert.throws(() => store.admit({ owner: 'owner', agent: 'primary', clientId: 't2', text: 'x'.repeat(4001) }), { statusCode: 400 });
  assert.throws(() => store.admit({ owner: 'owner!', agent: 'primary', clientId: 't3', text: 'x' }), { statusCode: 400 });
  assert.throws(() => store.admit({ owner: 'owner', agent: 'primary', clientId: 'bad id', text: 'x' }), { statusCode: 400 });
  // The relay owns Inbox continuation IDs, so a browser cannot preempt one.
  assert.throws(() => store.admit({ owner: 'owner', agent: 'primary', clientId: `inbox-answer-${'a'.repeat(64)}`, text: 'x' }),
    { statusCode: 409 });
  assert.equal(store.admit({ owner: 'device:pad', agent: 'primary', clientId: `inbox-answer-${'a'.repeat(64)}`, text: 'x' }).status,
    'pending', 'a device principal keeps its own namespace');
});

test('the admission token is stored beside the turn and never becomes part of one', t => {
  const { store } = opened(t);
  const token = `${'a'.repeat(43)}.${'b'.repeat(120)}.${'c'.repeat(86)}`;
  store.admit({ owner: 'owner', agent: 'primary', clientId: 't1', text: 'first', admission: token });
  // The only statement that reads it is the scoped one, addressed exactly as the row is.
  assert.equal(store.admission({ owner: 'owner', agent: 'primary', id: 't1' }), token);
  assert.equal(store.admission({ owner: 'other', agent: 'primary', id: 't1' }), undefined);
  assert.equal(store.admission({ owner: 'owner', agent: 'canary', id: 't1' }), undefined);
  assert.equal(store.admission({ owner: 'owner', agent: 'primary', id: 'other' }), undefined);
  // It is in its own table, so no projection can accidentally carry it.
  for (const read of [store.turn({ owner: 'owner', agent: 'primary', id: 't1' }), store.row({ owner: 'owner', agent: 'primary', id: 't1' }),
    store.entry({ owner: 'owner', agent: 'primary', id: 't1' }), store.history({ owner: 'owner', agent: 'primary' }),
    store.scopeOf({ turnId: turnId('owner', 'primary', 't1') })]) {
    assert.ok(!JSON.stringify(read).includes(token), JSON.stringify(read));
  }
  // A retry of the same admission keeps the token the first admission was given: the stored one is not swapped for a
  // freshly minted token, because it is the token that admission is bound to.
  store.admit({ owner: 'owner', agent: 'primary', clientId: 't1', text: 'first', admission: `${'z'.repeat(43)}.x.y` });
  assert.equal(store.admission({ owner: 'owner', agent: 'primary', id: 't1' }), token);
  // A turn admitted without one presents nothing, and an unusable value is refused rather than stored.
  store.admit({ owner: 'owner', agent: 'primary', clientId: 't2', text: 'second' });
  assert.equal(store.admission({ owner: 'owner', agent: 'primary', id: 't2' }), undefined);
  for (const admission of ['', 42, 'x'.repeat(4097)]) {
    assert.throws(() => store.admit({ owner: 'owner', agent: 'primary', clientId: 't3', text: 'third', admission }), { statusCode: 400 });
  }
});

test('text SQLite cannot store byte for byte is refused, never mangled into a false conflict', t => {
  const { store } = opened(t);
  // An unpaired surrogate is a legal JavaScript string and passes every length and blank check, but SQLite stores TEXT
  // as UTF-8, so the code unit comes back as U+FFFD. That would leave a row holding text the admission token never
  // signed, and the *first* admission would then fail the different-text comparison with a 409 no retry can clear.
  for (const text of ['a\ud800b', '\udc00', 'ok\ud83d']) {
    assert.throws(() => store.admit({ owner: 'owner', agent: 'primary', clientId: 'broken', text }), { statusCode: 400 },
      `${JSON.stringify(text)} is not storable`);
    assert.equal(store.row({ owner: 'owner', agent: 'primary', id: 'broken' }), undefined, 'no phantom row is left behind');
  }
  assert.deepEqual(store.history({ owner: 'owner', agent: 'primary' }), []);
  // A well-formed astral pair survives, at the 4000-unit input bound, and stays idempotent.
  const text = '\u{1F600}'.repeat(2000);
  assert.deepEqual(store.admit({ owner: 'owner', agent: 'primary', clientId: 'astral', text }), { status: 'pending' });
  assert.equal(store.row({ owner: 'owner', agent: 'primary', id: 'astral' }).input, text);
  assert.equal(store.history({ owner: 'owner', agent: 'primary' })[0].text, text);
  assert.deepEqual(store.admit({ owner: 'owner', agent: 'primary', clientId: 'astral', text }), { status: 'pending' });
});

test('the relay admits the Inbox continuation it owns, and a browser still cannot preempt one', t => {
  const { store } = opened(t);
  // S1 is compatibility-only: a web Inbox answer still creates a new chat turn (design §10), and the relay mints that
  // turn's client ID from the question's. The browser guard must therefore be skipped for the relay's own mint.
  const id = `inbox-answer-${'b'.repeat(64)}`;
  const text = `Previous assistant context (original web turn t1; inbox question q1):\n{"question":"Continue?"}\n\nOwner input (answer):\n{"answer":"yes"}`;
  assert.throws(() => store.admit({ owner: 'owner', agent: 'primary', clientId: id, text }), { statusCode: 409 },
    'a browser cannot preempt the ID');
  assert.deepEqual(store.admit({ owner: 'owner', agent: 'primary', clientId: id, text, continuation: true }), { status: 'pending' });
  assert.equal(store.row({ owner: 'owner', agent: 'primary', id }).client_id, id);
  // The continuation is a normal turn: idempotent on the same bytes, a conflict on a different answer to one question.
  assert.deepEqual(store.admit({ owner: 'owner', agent: 'primary', clientId: id, text, continuation: true }), { status: 'pending' });
  assert.throws(() => store.admit({ owner: 'owner', agent: 'primary', clientId: id, text: `${text} `, continuation: true }), { statusCode: 409 });
  assert.equal(store.history({ owner: 'owner', agent: 'primary' }).length, 1);
  assert.equal(store.turn({ owner: 'other', agent: 'primary', id }), undefined, 'the mint stays inside its owner scope');
  // The flag is an explicit opt-in to one ID shape, not a way to bypass the browser guard generally.
  assert.throws(() => store.admit({ owner: 'owner', agent: 'primary', clientId: 'plain', text: 'x', continuation: true }), { statusCode: 400 });
  assert.throws(() => store.admit({ owner: 'owner', agent: 'primary', clientId: `inbox-answer-${'b'.repeat(63)}`, text: 'x', continuation: true }), { statusCode: 400 });
});

test('a turn is invisible to another owner and to another agent on every path', t => {
  const { store } = opened(t);
  store.admit({ owner: 'alice', agent: 'primary', clientId: 'a1', text: 'alice asks' });
  const job = store.advance({ id: turnId('alice', 'primary', 'a1'), state: 'done', output: 'alice is answered',
    tools: [{ name: 'bash', status: 'ok', images: [png('image-a')] }] });
  assert.equal(job.state, 'done');
  // A running turn carries a live snapshot, which is the path a leaking handler would read by bare key.
  store.admit({ owner: 'alice', agent: 'primary', clientId: 'a2', text: 'alice streams' });
  store.setLive({ owner: 'alice', agent: 'primary', id: 'a2' }, { text: 'ALICE SECRET' });
  for (const [owner, agent] of [['bob', 'primary'], ['alice', 'canary']]) {
    assert.equal(store.turn({ owner, agent, id: 'a1' }), undefined, `${owner}/${agent} cannot read the turn`);
    assert.equal(store.row({ owner, agent, id: 'a1' }), undefined, `${owner}/${agent} cannot read the row`);
    assert.equal(store.visibleTurnId({ owner, agent, turnId: turnId('alice', 'primary', 'a1') }), undefined,
      `${owner}/${agent} cannot resolve the key`);
    assert.equal(store.image({ owner, agent, id: 'a1', index: 0 }), undefined, `${owner}/${agent} cannot read the image`);
    assert.equal(store.live({ owner, agent, id: 'a2' }), undefined, `${owner}/${agent} cannot read the live snapshot`);
    assert.deepEqual(store.history({ owner, agent }), [], `${owner}/${agent} lists nothing`);
  }
  // The owning scope still reads everything, including the client-visible ID behind the stored key.
  assert.deepEqual(store.turn({ owner: 'alice', agent: 'primary', id: 'a1' }),
    { status: 'done', text: 'alice is answered', tools: [{ name: 'bash', status: 'ok', images: [{ mimeType: 'image/png', index: 0 }] }] });
  assert.equal(store.visibleTurnId({ owner: 'alice', agent: 'primary', turnId: turnId('alice', 'primary', 'a1') }), 'a1');
  assert.deepEqual(store.live({ owner: 'alice', agent: 'primary', id: 'a2' }), { text: 'ALICE SECRET' });
  assert.deepEqual([...store.image({ owner: 'alice', agent: 'primary', id: 'a1', index: 0 }).data], [...Buffer.from('image-a')]);
  // Same client ID under another scope is a different turn, not a collision.
  assert.deepEqual(store.admit({ owner: 'bob', agent: 'primary', clientId: 'a1', text: 'bob asks' }), { status: 'pending' });
  assert.equal(store.turn({ owner: 'bob', agent: 'primary', id: 'a1' }).text, undefined);
  assert.equal(store.history({ owner: 'bob', agent: 'primary' })[0].text, 'bob asks');
});

test('history is newest-first bounded, then returned oldest-first with the fields the relay serves', t => {
  const { store } = opened(t);
  for (let i = 1; i <= 35; i++) store.admit({ owner: 'owner', agent: 'primary', clientId: `t${i}`, text: `prompt ${i}` });
  const history = store.history({ owner: 'owner', agent: 'primary' });
  assert.deepEqual(history.map(turn => turn.id), Array.from({ length: 30 }, (_, i) => `t${i + 6}`));
  assert.deepEqual(Object.keys(history[0]).sort(), ['activity', 'createdAt', 'id', 'status', 'text']);
  assert.deepEqual(history[0], { id: 't6', text: 'prompt 6', createdAt: history[0].createdAt, status: 'pending', activity: 'queued' });
  assert.deepEqual(store.history({ owner: 'owner', agent: 'primary', limit: 2 }).map(turn => turn.id), ['t34', 't35']);
  assert.throws(() => store.history({ owner: 'owner', agent: 'primary', limit: 0 }), { statusCode: 400 });
  assert.throws(() => store.history({ owner: 'owner', agent: 'primary', limit: 101 }), { statusCode: 400 });
  // A finished turn reports its reply and its tools; a failed one reports neither.
  store.advance({ id: turnId('owner', 'primary', 't35'), state: 'done', output: 'answer 35', tools: [{ name: 'bash', status: 'ok' }] });
  store.advance({ id: turnId('owner', 'primary', 't34'), state: 'failed' });
  const [failed, done] = store.history({ owner: 'owner', agent: 'primary', limit: 2 });
  assert.deepEqual(failed, { id: 't34', text: 'prompt 34', createdAt: failed.createdAt, status: 'failed' });
  assert.deepEqual(done, {
    id: 't35', text: 'prompt 35', createdAt: done.createdAt, status: 'done', reply: 'answer 35', tools: [{ name: 'bash', status: 'ok' }],
  });
  // A running turn reports its activity only when the caller asks, exactly as the relay route does.
  store.advance({ id: turnId('owner', 'primary', 't33'), state: 'wait' });
  assert.deepEqual(store.turn({ owner: 'owner', agent: 'primary', id: 't33' }), { status: 'pending' });
  assert.deepEqual(store.turn({ owner: 'owner', agent: 'primary', id: 't33', includeActivity: true }), { status: 'pending', activity: 'running' });
  // A corrupt stored transcript is ignored rather than thrown at the browser.
  store.db.prepare('UPDATE turns SET tools=? WHERE id=?').run('not json', turnId('owner', 'primary', 't35'));
  assert.deepEqual(store.turn({ owner: 'owner', agent: 'primary', id: 't35' }), { status: 'done', text: 'answer 35' });
});

test('a settled turn keeps its token aggregate, omits an unknown one, and reports a real zero', t => {
  const { store } = opened(t);
  const scope = { owner: 'owner', agent: 'primary' };
  for (const id of ['u1', 'u2', 'u3']) {
    store.admit({ ...scope, clientId: id, text: `prompt ${id}` });
    store.advance({ id: turnId('owner', 'primary', id), state: 'done', output: `answer ${id}` });
  }
  // Nobody has asked Pi about these rows: no aggregate is served, and a missing total is not a zero.
  assert.equal(store.turn({ ...scope, id: 'u1' }).usage, undefined);
  assert.equal(store.history(scope).some(row => 'usage' in row), false);
  // A recorded pair rides every projection of the turn, so a history load and a settled read cannot disagree.
  store.recordUsage({ ...scope, id: 'u1', usage: { input: 412, output: 23 } });
  assert.deepEqual(store.turn({ ...scope, id: 'u1' }), { status: 'done', text: 'answer u1', usage: { input: 412, output: 23 } });
  assert.deepEqual(store.entry({ ...scope, id: 'u1' }).usage, { input: 412, output: 23 });
  assert.deepEqual(store.history(scope).find(row => row.id === 'u1').usage, { input: 412, output: 23 });
  // A real zero keeps its number.
  store.recordUsage({ ...scope, id: 'u2', usage: { input: 0, output: 0 } });
  assert.deepEqual(store.turn({ ...scope, id: 'u2' }).usage, { input: 0, output: 0 });
  // The decision that a turn reported none is kept, so the worker does not ask Pi for that turn on every load.
  store.recordUsage({ ...scope, id: 'u3', usage: undefined });
  assert.equal(store.turn({ ...scope, id: 'u3' }).usage, undefined);
  assert.equal(store.row({ ...scope, id: 'u3' }).usage, 'none');
  // A pair that is not two counters is refused at the writer, never served later as a total.
  for (const usage of [{ input: 1 }, { input: -1, output: 2 }, { input: 1.5, output: 2 }, 'totals', null]) {
    assert.throws(() => store.recordUsage({ ...scope, id: 'u1', usage }), { statusCode: 400 }, JSON.stringify(usage));
  }
  // A write is scoped like a read: another owner's ID and a turn that does not exist are the same refusal.
  assert.throws(() => store.recordUsage({ owner: 'other', agent: 'primary', id: 'u1', usage: { input: 1, output: 2 } }), { statusCode: 404 });
  assert.throws(() => store.recordUsage({ ...scope, id: 'missing', usage: { input: 1, output: 2 } }), { statusCode: 404 });
  assert.deepEqual(store.turn({ ...scope, id: 'u1' }).usage, { input: 412, output: 23 }, 'a refused write changed nothing');
  // A row written before the column existed is read without an aggregate rather than with an invented one.
  store.db.prepare('UPDATE turns SET usage=NULL WHERE id=?').run(turnId('owner', 'primary', 'u1'));
  assert.equal(store.turn({ ...scope, id: 'u1' }).usage, undefined);
});

test('tool images are extracted, indexed and bounded, and a replay keeps them', t => {
  const { store } = opened(t);
  const id = turnId('owner', 'primary', 'img');
  store.admit({ owner: 'owner', agent: 'primary', clientId: 'img', text: 'draw' });
  const tools = [
    { name: 'bash', status: 'ok', output: 'hi', images: [png('one'), png('two')] },
    { name: 'read', status: 'ok', images: [{ mimeType: 'text/plain', data: Buffer.from('nope').toString('base64') }, png('three')] },
    { name: 'empty', status: 'ok', images: [{ mimeType: 'image/png', data: '' }] },
  ];
  store.advance({ id, state: 'done', output: 'drawn', tools });
  const stored = [
    { name: 'bash', status: 'ok', output: 'hi', images: [{ mimeType: 'image/png', index: 0 }, { mimeType: 'image/png', index: 1 }] },
    { name: 'read', status: 'ok', images: [{ mimeType: 'image/png', index: 2 }] },
    { name: 'empty', status: 'ok' },
  ];
  assert.deepEqual(store.turn({ owner: 'owner', agent: 'primary', id: 'img' }), { status: 'done', text: 'drawn', tools: stored });
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM turn_images WHERE turn_seq=?').get(id).n, 3, 'non-image and empty blobs never land');
  assert.deepEqual([...store.image({ owner: 'owner', agent: 'primary', id: 'img', index: 2 }).data], [...Buffer.from('three')]);
  assert.equal(store.image({ owner: 'owner', agent: 'primary', id: 'img', index: 0 }).mimeType, 'image/png');
  // Index bounds: absent is undefined, impossible is refused.
  assert.equal(store.image({ owner: 'owner', agent: 'primary', id: 'img', index: 3 }), undefined);
  assert.throws(() => store.image({ owner: 'owner', agent: 'primary', id: 'img', index: -1 }), { statusCode: 400 });
  assert.throws(() => store.image({ owner: 'owner', agent: 'primary', id: 'img', index: 1000 }), { statusCode: 400 });
  assert.equal(store.image({ owner: 'owner', agent: 'primary', id: 'missing', index: 0 }), undefined);
  // Re-advancing with the same payload is harmless: a transcript that carries only references keeps the blobs.
  store.advance({ id, state: 'done', output: 'drawn', tools: stored });
  assert.deepEqual(store.turn({ owner: 'owner', agent: 'primary', id: 'img' }), { status: 'done', text: 'drawn', tools: stored });
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM turn_images WHERE turn_seq=?').get(id).n, 3);
  // A transcript that names no image at all replaces the previous one, images included.
  store.advance({ id, state: 'done', output: 'drawn again', tools: [{ name: 'bash', status: 'ok' }] });
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM turn_images WHERE turn_seq=?').get(id).n, 0);
  assert.equal(store.image({ owner: 'owner', agent: 'primary', id: 'img', index: 0 }), undefined);
  // Explicit errors, not silent ones.
  assert.throws(() => store.advance({ id, state: 'exploded' }), { statusCode: 400 });
  assert.throws(() => store.advance({ id: relayKey('nope'), state: 'done' }), { statusCode: 404 });
  assert.throws(() => store.advance({ id: 'not-a-key', state: 'done' }), { statusCode: 400 });
  const tooBig = [{ name: 'bash', status: 'ok', images: [{ mimeType: 'image/png', data: 'A'.repeat(4_500_001) }] }];
  store.advance({ id, state: 'done', tools: tooBig });
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM turn_images WHERE turn_seq=?').get(id).n, 0, 'an oversized image is dropped');
});

test('live snapshots are memory only and scoped, never addressed by the stored key', t => {
  const path = join(workspace(t), 'live.sqlite');
  let store = openTurnStore(path);
  t.after(() => { try { store.db.close(); } catch { /* closed below */ } });
  store.admit({ owner: 'owner', agent: 'primary', clientId: 'live', text: 'long job' });
  const id = turnId('owner', 'primary', 'live');
  const scope = { owner: 'owner', agent: 'primary', id: 'live' };
  store.setLive(scope, { phase: 'running', steps: 2 });
  assert.deepEqual(store.live(scope), { phase: 'running', steps: 2 });
  // The stored key is not an address. A handler that forwarded `:id` straight here gets a refusal, not a snapshot.
  assert.throws(() => store.live(id), { statusCode: 400 });
  assert.throws(() => store.setLive(id, { phase: 'running' }), { statusCode: 400 });
  assert.throws(() => store.clearLive(id), { statusCode: 400 });
  // Nor is another owner's scope: a write under a different owner cannot read or clear this one.
  store.clearLive({ owner: 'alice', agent: 'primary', id: 'live' });
  assert.deepEqual(store.live(scope), { phase: 'running', steps: 2 }, 'a foreign scope cannot clear the snapshot');
  store.db.close();

  store = openTurnStore(path);
  assert.equal(store.live(scope), undefined, 'a restart loses the live snapshot');
  assert.deepEqual(store.turn({ owner: 'owner', agent: 'primary', id: 'live' }), { status: 'pending' }, 'the turn itself survives');
  // Bounded and evicting rather than growing without limit.
  assert.throws(() => store.setLive(scope, { text: 'x'.repeat(300_000) }), { statusCode: 413 });
  assert.throws(() => store.setLive(scope, 'running'), { statusCode: 400 });
  assert.throws(() => store.setLive({ owner: 'owner', agent: 'primary', id: 'not a key' }, { phase: 'running' }), { statusCode: 400 });
  for (let i = 0; i < 101; i++) store.setLive({ owner: 'owner', agent: 'primary', id: `big${i}` }, { i });
  assert.equal(store.live({ owner: 'owner', agent: 'primary', id: 'big0' }), undefined, 'the oldest snapshot is evicted');
  assert.deepEqual(store.live({ owner: 'owner', agent: 'primary', id: 'big100' }), { i: 100 });
  store.clearLive({ owner: 'owner', agent: 'primary', id: 'big100' });
  assert.equal(store.live({ owner: 'owner', agent: 'primary', id: 'big100' }), undefined);
  // A finished turn drops its snapshot without a separate call.
  store.setLive(scope, { phase: 'running' });
  store.advance({ id, state: 'done', output: 'finished' });
  assert.equal(store.live(scope), undefined);
});

test('the Sessions scope is derived here; the projection entry is not this module\'s', t => {
  const { store } = opened(t);
  store.admit({ owner: 'owner', agent: 'primary', clientId: 'visible', text: 'a real turn' });
  // `GET /v1/work-sessions/:scope` is addressed by this key, which the relay derived inline (`relay.mjs:418`). Deriving
  // it here is what keeps both cross-process keys in one module; it is a scope, not a projection row.
  const scope = store.sessionKey({ owner: 'owner', agent: 'primary' });
  assert.equal(scope, relayKey('web-session', 'owner', 'primary'));
  assert.equal(store.row({ owner: 'owner', agent: 'primary', id: 'visible' }).session_id, scope);
  assert.equal(store.sessionKey({ owner: 'device:pad', agent: 'primary' }), relayKey('web-session', 'device:pad', 'primary'));
  assert.throws(() => store.sessionKey({ owner: 'owner!' }), { statusCode: 400 });
  assert.throws(() => store.sessionKey({ owner: 'owner', agent: 'bad agent' }), { statusCode: 400 });
  // The Sessions projection is `{id, parentTurnId, status, target, title, blueprint?}`: the work-session store's row with
  // `parentTurnId` resolved through `visibleTurnId`. One scope per owner and agent means this table cannot produce that
  // list at all, so a `session()`/`sessions()` here could only ever be a second, differently shaped answer to one route.
  for (const absent of ['session', 'sessions']) {
    assert.equal(Object.hasOwn(store, absent), false, `${absent} belongs to the route, not the turn store`);
  }
  // An orphan image row is unreachable: no turn owns it, so no path serves it.
  store.db.prepare('INSERT INTO turn_images(turn_seq,idx,mime,data) VALUES(?,?,?,?)')
    .run(relayKey('web', 'owner', 'primary', 'gone'), 0, 'image/png', Buffer.from('orphan'));
  assert.equal(store.image({ owner: 'owner', agent: 'primary', id: 'gone', index: 0 }), undefined);
});

test('a row names the turn Pi admitted beside the turn its owner was shown', t => {
  const { store } = opened(t);
  const piTurn = 'a'.repeat(64);
  // The relay submits Pi's turn under its scoped key and names the owner's own ID beside it. Both are on the row, so a read
  // addressed by the visible ID still reaches the turn Pi knows.
  store.admit({ owner: 'owner', agent: 'primary', clientId: 'visible', piTurn, text: 'hello' });
  const row = store.row({ owner: 'owner', agent: 'primary', id: 'visible' });
  assert.equal(row.client_id, 'visible');
  assert.equal(row.id, turnId('owner', 'primary', 'visible'));
  assert.equal(row.pi_turn, piTurn);
  assert.equal(store.piTurn(row), piTurn);
  // A caller with one ID keeps it for both.
  store.admit({ owner: 'owner', agent: 'primary', clientId: 'single', text: 'one id' });
  const single = store.row({ owner: 'owner', agent: 'primary', id: 'single' });
  assert.equal(single.pi_turn, 'single');
  assert.equal(store.piTurn(single), 'single');
  // A row written before the two IDs were recorded together reads back as its own client ID, never as nothing.
  store.db.prepare('UPDATE turns SET pi_turn=? WHERE id=?').run('', turnId('owner', 'primary', 'single'));
  assert.equal(store.piTurn(store.row({ owner: 'owner', agent: 'primary', id: 'single' })), 'single');
});

test('a stored key answers whose turn it is, and one entry is the history row', t => {
  const { store } = opened(t);
  const piTurn = 'b'.repeat(64);
  store.admit({ owner: 'owner', agent: 'primary', clientId: 'visible', piTurn, text: 'hello' });
  const key = turnId('owner', 'primary', 'visible');
  store.advance({ id: key, state: 'done', output: 'answer', tools: [{ name: 'bash', status: 'ok' }] });
  // The one lookup that answers *which* scope a bare key is in, used by the worker's own internal routes; it is not a
  // client-facing read, which is always addressed by an owner.
  assert.deepEqual(store.scopeOf({ turnId: key }), { owner: 'owner', agent: 'primary', id: 'visible' });
  assert.equal(store.scopeOf({ turnId: 'c'.repeat(64) }), undefined);
  assert.throws(() => store.scopeOf({ turnId: 'not-a-key' }), { statusCode: 400 });
  // A single entry is the row `history()` would serve for that turn, so a route can reconcile one turn and reuse the shape.
  assert.deepEqual(store.entry({ owner: 'owner', agent: 'primary', id: 'visible' }),
    store.history({ owner: 'owner', agent: 'primary' }).at(-1));
  assert.equal(store.entry({ owner: 'bob', agent: 'primary', id: 'visible' }), undefined, 'another owner has no entry');
});

// Notice binding (design §6 "Notice binding"). A notice is stamped by the admission transaction that actually carried it and
// by no other, because the relay stamps delivery from what the worker reports. A replay is not an admission: Pi dedupes it,
// the row already exists, and the notices it offers now are not notices that turn ever carried - stamping them there would
// mark a Task update delivered to a conversation that never saw it.
test('a replay stamps no notices, whatever notice set it offers', t => {
  const { store } = opened(t);
  store.admit({ owner: 'owner', agent: 'primary', clientId: 't1', text: 'first', notices: [1, 2] });
  assert.deepEqual(store.notices({ owner: 'owner', agent: 'primary', id: 't1' }), [1, 2]);
  // The same turn, replayed with a different notice set: it carries what it carried, not what the replay wished for.
  store.admit({ owner: 'owner', agent: 'primary', clientId: 't1', text: 'first', notices: [3, 4] });
  assert.deepEqual(store.notices({ owner: 'owner', agent: 'primary', id: 't1' }), [1, 2], 'nothing extra is stamped');
  // And they are still owed: the next new turn is the one that can carry them.
  store.admit({ owner: 'owner', agent: 'primary', clientId: 't2', text: 'second', notices: [3, 4] });
  assert.deepEqual(store.notices({ owner: 'owner', agent: 'primary', id: 't2' }), [3, 4]);
  // A notice identity is stamped once per turn even when the same admission names it twice.
  store.admit({ owner: 'owner', agent: 'primary', clientId: 't3', text: 'third', notices: [5, 5] });
  assert.deepEqual(store.notices({ owner: 'owner', agent: 'primary', id: 't3' }), [5]);
});

test('a pasted image is stored with its turn, referenced without its bytes, and no transcript clears it', t => {
  const { store } = opened(t);
  const id = turnId('owner', 'primary', 'pasted');
  const first = png('one');
  const second = png('two');
  const scope = { owner: 'owner', agent: 'primary', id: 'pasted' };
  store.admit({ owner: 'owner', agent: 'primary', clientId: 'pasted', text: 'look at this', images: [first, second] });
  const refs = [{ mimeType: 'image/png', index: 900 }, { mimeType: 'image/png', index: 901 }];
  // The row names the prompt's images and carries none of their bytes.
  const entry = store.entry(scope);
  assert.deepEqual(entry.images, refs);
  assert.equal(JSON.stringify(entry).includes(first.data), false);
  assert.equal(JSON.stringify(store.history({ owner: 'owner', agent: 'primary' })).includes(first.data), false);
  assert.deepEqual([...store.image({ ...scope, index: 900 }).data], [...Buffer.from('one')]);
  assert.deepEqual([...store.image({ ...scope, index: 901 }).data], [...Buffer.from('two')]);
  // The same turn replayed with the same images is the same admission; a different set is an ambiguous replay.
  store.admit({ owner: 'owner', agent: 'primary', clientId: 'pasted', text: 'look at this', images: [first, second] });
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM turn_images WHERE turn_seq=?').get(id).n, 2, 'the replay stored nothing twice');
  assert.throws(() => store.admit({ owner: 'owner', agent: 'primary', clientId: 'pasted', text: 'look at this', images: [png('other')] }),
    { statusCode: 409 });
  assert.throws(() => store.admit({ owner: 'owner', agent: 'primary', clientId: 'pasted', text: 'look at this' }), { statusCode: 409 });
  // A tool result occupies the tool range only: it can neither land on a prompt index nor clear one.
  store.advance({ id, state: 'done', output: 'seen', tools: [{ name: 'read', status: 'ok', images: [png('tool')] }] });
  assert.deepEqual(store.turn(scope).tools, [{ name: 'read', status: 'ok', images: [{ mimeType: 'image/png', index: 0 }] }]);
  assert.deepEqual([...store.image({ ...scope, index: 900 }).data], [...Buffer.from('one')]);
  // A transcript that names no image at all clears the tool range and leaves the owner's attachments alone.
  store.advance({ id, state: 'done', output: 'again', tools: [{ name: 'bash', status: 'ok' }] });
  assert.equal(store.image({ ...scope, index: 0 }), undefined);
  assert.equal(store.image({ ...scope, index: 900 }).mimeType, 'image/png');
  assert.deepEqual(store.entry(scope).images, refs, 'the row still knows which indices are the prompt\'s');
  // Bounded like the tool path: type, alphabet, per-image characters, per-turn bytes and count, all refused before a write.
  const admitWith = images => store.admit({ owner: 'owner', agent: 'primary', clientId: 'refused', text: 'x', images });
  assert.throws(() => admitWith([{ mimeType: 'image/svg+xml', data: first.data }]), { statusCode: 400 });
  assert.throws(() => admitWith([{ mimeType: 'image/png', data: 'not base64!' }]), { statusCode: 400 });
  assert.throws(() => admitWith([{ mimeType: 'image/png', data: '' }]), { statusCode: 400 });
  assert.throws(() => admitWith([{ mimeType: 'image/png', data: 'A'.repeat(4_500_001) }]), { statusCode: 400 });
  assert.throws(() => admitWith([first, first, first, first, first]), { statusCode: 400 });
  assert.throws(() => admitWith([png('x'), 'not an image']), { statusCode: 400 });
  const big = Buffer.alloc(3_000_000, 7).toString('base64');
  assert.throws(() => admitWith([{ mimeType: 'image/png', data: big }, { mimeType: 'image/png', data: big },
    { mimeType: 'image/png', data: big }]), { statusCode: 413 });
  assert.equal(store.row({ owner: 'owner', agent: 'primary', id: 'refused' }), undefined, 'a refused image writes no row');
  // A turn without images is exactly the turn it always was.
  store.admit({ owner: 'owner', agent: 'primary', clientId: 'plain', text: 'no image' });
  assert.deepEqual(store.entry({ owner: 'owner', agent: 'primary', id: 'plain' }).images, undefined);
});
