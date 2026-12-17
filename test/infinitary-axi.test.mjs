import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openAxi } from '../src/infinitary-axi.mjs';

const HEALTH = 'inf:app:healthcheck';
const CONVERSE = 'inf:converse';
const THREAD = 'inf:conversation:thread';
const INFO = { ok: true, platform: 'linux', version: '0.8.20-alpha.208', protocolVersion: '16.0.0',
  capabilities: ['connection'], changes: [] };
const MARKER = '[manolo:90000000-abcd-4123-a000-123456789abc]';
const MESSAGE = `synthetic private chat $(no-shell) — Ω\n\n${MARKER}`;
const UNRELATED = 'other private round';
const completed = { text: 'only this answer', eligibility: 'completed' };
const round = (overrides = {}) => ({ id: 'a:0002', at: 2, kind: 'message', through: 'command',
  you: MESSAGE, reply: completed, ...overrides });

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'infinitary-axi-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profile = join(root, 'stock home');
  const state = join(root, 'private state');
  const binary = join(root, 'infinitary-axi');
  await mkdir(profile, { mode: 0o700 });
  await mkdir(state, { mode: 0o700 });
  const file = (name) => join(state, name);
  const replyWith = (name, value) => writeFile(file(name), JSON.stringify(value));
  await replyWith('health', INFO);
  await replyWith('ack', { ok: true });
  await replyWith('thread', { more: false, rounds: [] });
  // Use the real execFile path. This isolated executable has no network or
  // stock credentials and guards both the public argument list and input file.
  await writeFile(binary, `#!${process.execPath}
const assert = require('node:assert/strict');
const { appendFileSync, readFileSync, statSync } = require('node:fs');
const { dirname, basename, isAbsolute } = require('node:path');
assert.deepEqual({ ...process.env }, {
  PATH: '/usr/bin:/bin', HOME: ${JSON.stringify(state)}, TMPDIR: ${JSON.stringify(state)},
  INFINITARY_DATA: ${JSON.stringify(profile)},
});
assert.equal(process.cwd(), ${JSON.stringify(state)});
const args = process.argv.slice(2);
const [, channel] = args;
appendFileSync('calls', JSON.stringify(args) + '\\n');
let value;
if (channel === ${JSON.stringify(HEALTH)}) {
  assert.deepEqual(args, ['api', channel, '--json']);
  value = JSON.parse(readFileSync('health', 'utf8'));
} else if (channel === ${JSON.stringify(THREAD)}) {
  assert.deepEqual(args, ['api', channel, '{"limit":30}', '--json']);
  const raw = readFileSync('thread', 'utf8');
  if (raw === 'malformed') { process.stdout.write('{ private stdout'); return; }
  if (raw === 'invalid-utf8') { process.stdout.write(Buffer.from([0xff])); return; }
  if (raw === 'huge') { process.stdout.write('private stdout'.repeat(100000)); return; }
  if (raw === 'hang') { setTimeout(() => {}, 60000); return; }
  if (raw === 'error') { process.stderr.write('private stderr'); process.exit(1); }
  value = JSON.parse(raw);
} else if (channel === ${JSON.stringify(CONVERSE)}) {
  assert.deepEqual(args, ['api', channel, '--input', args[3], '--json']);
  const input = args[3];
  assert.ok(isAbsolute(input));
  assert.equal(dirname(input), process.cwd());
  assert.match(basename(input), /^\\.axi-input-[0-9a-f-]+\\.json$/);
  assert.equal(statSync(input).mode & 0o777, 0o600);
  const payload = JSON.parse(readFileSync(input, 'utf8'));
  assert.deepEqual(payload, [${JSON.stringify(MESSAGE)}]);
  const raw = readFileSync('ack', 'utf8');
  if (raw === 'lost') { process.stderr.write(payload[0]); process.exit(3); }
  value = JSON.parse(raw);
} else {
  assert.fail('unexpected channel');
}
process.stdout.write(JSON.stringify({ channel, value }));
`, { mode: 0o700 });
  const config = { binary, state, profile };
  return {
    config, replyWith, open: () => openAxi(config),
    page: (...rounds) => replyWith('thread', { more: false, rounds }),
    raw: (name, raw) => writeFile(file(name), raw),
    argv: async () => (await readFile(file('calls'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line)),
    inputs: async () => (await readdir(state)).filter((name) => name.startsWith('.axi-input-')),
  };
}

test('AXI uses pinned captain health and stock private --input argv with an isolated environment', async (t) => {
  const f = await fixture(t);
  const alternate = `${f.config.profile}-alias`;
  await symlink(f.config.profile, alternate);
  t.after(() => { delete process.env.MANOLO_SYNTHETIC_GUARD; });
  process.env.MANOLO_SYNTHETIC_GUARD = 'not inherited';
  const axi = await openAxi({ ...f.config, profile: alternate });
  assert.equal(await axi.health(), true);
  assert.equal(await axi.send(MESSAGE), undefined);
  assert.deepEqual(await f.inputs(), []);
  assert.deepEqual(await axi.read(MESSAGE), { status: 'pending' });
  const argv = await f.argv();
  const h = ['api', HEALTH, '--json'];
  assert.deepEqual(argv, [h, h, h, ['api', CONVERSE, '--input', argv[3][3], '--json'], h,
    ['api', THREAD, '{"limit":30}', '--json']]);
  assert.ok(!JSON.stringify(argv).includes(MARKER));
});

test('AXI refuses a different release, protocol, platform or unhealthy home before any dispatch', async (t) => {
  const f = await fixture(t);
  for (const mismatch of [{ version: '0.8.20-alpha.209' }, { protocolVersion: '17.0.0' },
    { platform: 'win32' }, { ok: false }]) {
    await f.replyWith('health', { ...INFO, ...mismatch });
    await assert.rejects(f.open(), { message: 'AXI requires a healthy Linux Infinitary 0.8.20-alpha.208 / protocol 16.0.0.' });
  }
  await f.replyWith('health', INFO);
  const axi = await f.open();
  await f.replyWith('health', { ...INFO, protocolVersion: '17.0.0' });
  await assert.rejects(axi.send(MESSAGE), /healthy Linux/);
  assert.deepEqual(await f.inputs(), []);
  assert.deepEqual((await f.argv()).map((args) => args[1]), Array(6).fill(HEALTH));
  await assert.rejects(openAxi({ ...f.config, state: f.config.profile }), /separate profile and private state/);
});

test('AXI rechecks the release and protocol before every thread read', async (t) => {
  const f = await fixture(t);
  const axi = await f.open();
  await f.page(round());
  assert.deepEqual(await axi.read(MESSAGE), { status: 'done', text: completed.text });
  for (const mismatch of [{ version: '0.8.20-alpha.209' }, { protocolVersion: '17.0.0' }]) {
    await f.replyWith('health', { ...INFO, ...mismatch });
    await assert.rejects(axi.read(MESSAGE), /healthy Linux/);
  }
  await f.replyWith('health', INFO);
  assert.deepEqual(await axi.read(MESSAGE), { status: 'done', text: completed.text });
  assert.deepEqual((await f.argv()).map((args) => args[1]), [HEALTH, HEALTH, THREAD, HEALTH, HEALTH, HEALTH, THREAD]);
});

test('AXI rejects malformed marker and text without launching commands', async (t) => {
  const f = await fixture(t);
  const axi = await f.open();
  for (const text of ['hello', `${MESSAGE}\n`, MESSAGE.replace('4123', '5123'), MESSAGE.replace('a000', 'A000'),
    `\n\n${MARKER}`, `/native-command\n\n${MARKER}`, `\u0000\n\n${MARKER}`, `\ud800\n\n${MARKER}`,
    `hidden\x1bcode\n\n${MARKER}`, `\u200b/native-command\n\n${MARKER}`, `in\u202eput\n\n${MARKER}`,
    `embedded [Manolo:other]\n\n${MARKER}`, `${'x'.repeat(4001)}\n\n${MARKER}`]) {
    await assert.rejects(axi.send(text), { message: 'Invalid AXI private text.' });
    assert.deepEqual(await axi.read(text), { status: 'failed' });
  }
  assert.deepEqual(await f.argv(), [['api', HEALTH, '--json']]);
});

test('AXI sends once per attempt even on lost or invalid ACK, redacts the failure and removes input', async (t) => {
  const f = await fixture(t);
  const axi = await f.open();
  await f.raw('ack', 'lost');
  await assert.rejects(axi.send(MESSAGE), { message: 'AXI converse acknowledgement not validated.' });
  assert.deepEqual(await f.inputs(), []);
  assert.deepEqual(await axi.read(MESSAGE), { status: 'pending' });
  // Different fixture state simulates a separate explicit attempt; the durable
  // caller, not AXI, prevents re-entering send for a recorded turn after loss.
  const g = await fixture(t);
  await g.replyWith('ack', { ok: true, text: 'not a reply' });
  await assert.rejects((await g.open()).send(MESSAGE), { message: 'AXI converse acknowledgement not validated.' });
  assert.deepEqual(await g.inputs(), []);
  for (const fixture of [f, g]) assert.equal((await fixture.argv()).filter((a) => a[1] === CONVERSE).length, 1);
});

test('AXI reads only one exact completed round and returns no other private fields', async (t) => {
  const f = await fixture(t);
  const axi = await f.open();
  const other = round({ id: 'a:0003', at: 3, you: UNRELATED, through: undefined });
  await f.replyWith('thread', { more: true, rounds: [other], internal: 'not returned' });
  assert.deepEqual(await axi.read(MESSAGE), { status: 'pending' });
  await f.page(other, round({ reply: null }));
  assert.deepEqual(await axi.read(MESSAGE), { status: 'pending' });
  await f.page(other, round({ reply: { ...completed, eligibility: 'queued' } }));
  assert.deepEqual(await axi.read(MESSAGE), { status: 'pending' });
  // Equal timestamps are ordered by descending ID. Card reply/choice rounds
  // are valid neighbors but cannot be evidence of a Manolo converse send.
  const card = { id: 'card', title: 'private card', presentation: 'note' };
  const underCard = { kind: 'reply', id: 'm:1', at: 2, you: UNRELATED, card, answer: null };
  const choice = { kind: 'choice', id: 'o:1', at: 2, label: 'private choice', card };
  await f.page(other, choice, underCard, round({ reply: { ...completed, task: 'not returned' } }));
  assert.deepEqual(await axi.read(MESSAGE), { status: 'done', text: completed.text });
  await f.page(other, underCard, choice, round());
  assert.deepEqual(await axi.read(MESSAGE), { status: 'failed' });
  await f.page({ ...underCard, you: MESSAGE, reply: completed });
  assert.deepEqual(await axi.read(MESSAGE), { status: 'failed' });
});

test('AXI returns native completed words verbatim and enforces the 16,000 UTF-16 unit bound', async (t) => {
  const f = await fixture(t);
  const axi = await f.open();
  const words = '  First line\n\n\t second line\r\n';
  await f.page(round({ reply: { ...completed, words, task: 'not returned' } }));
  assert.deepEqual(await axi.read(MESSAGE), { status: 'done', text: words });
  const boundary = '𐐷'.repeat(8000);
  await f.page(round({ reply: { ...completed, words: boundary } }));
  assert.deepEqual(await axi.read(MESSAGE), { status: 'done', text: boundary });
  await f.page(round({ reply: { ...completed, text: boundary } }));
  assert.deepEqual(await axi.read(MESSAGE), { status: 'done', text: boundary });
  for (const unsafe of ['', ' \n ', null, '\ud800', '\0', '\x1b', '\u202e', '[MANOLO:other]', `${boundary}a`]) {
    await f.page(round({ reply: { ...completed, words: unsafe } }));
    assert.deepEqual(await axi.read(MESSAGE), { status: 'failed' });
  }
  for (const unsafe of ['', '\x1b', '\u2066', MARKER, `${boundary}a`]) {
    await f.page(round({ reply: { ...completed, text: unsafe, words } }));
    assert.deepEqual(await axi.read(MESSAGE), { status: 'failed' });
  }
});

test('AXI fails closed on ambiguous, invalid, taken-back, problem and unsafe exact evidence', async (t) => {
  const f = await fixture(t);
  const axi = await f.open();
  for (const rounds of [
    [round({ id: 'a:0003', at: 3 }), round()], [round(), round()],
    [round({ you: `other\n\n${MARKER}` })], [round({ you: `${MESSAGE}\nother` })],
    [round({ you: `${MESSAGE}\nother`, id: 'a:0003', at: 3 }), round()],
    [round({ through: undefined })], [round({ kind: 'reply' })], [round({ spoken: true })],
    [round({ takenBack: true, reply: null })], [round({ reply: { ...completed, withdrawn: true } })],
    [round({ reply: { ...completed, problem: true, eligibility: 'queued' } })],
    [round({ reply: { ...completed, problem: 'false' } })], [round({ reply: { text: 'unknown completion' } })],
    [round({ reply: { ...completed, text: MARKER } })], [round({ reply: { ...completed, text: '\0' } })],
    [round({ reply: { ...completed, text: '\ud800' } })], [round({ reply: { ...completed, text: '   ' } })],
    [round({ reply: { ...completed, text: 'x'.repeat(16_001) } })],
    [round({ id: null })], [round({ at: null })],
    Array.from({ length: 31 }, (_, i) => round({ id: `round-${i}`, at: 40 - i })),
  ]) {
    await f.page(...rounds);
    assert.deepEqual(await axi.read(MESSAGE), { status: 'failed' });
  }
});

test('AXI bounds subprocess time and output without leaking private errors', { timeout: 15_000 }, async (t) => {
  const f = await fixture(t);
  const axi = await f.open();
  for (const raw of ['malformed', 'invalid-utf8']) {
    await f.raw('thread', raw);
    assert.deepEqual(await axi.read(MESSAGE), { status: 'failed' });
  }
  for (const raw of ['huge', 'error', 'hang']) {
    await f.raw('thread', raw);
    await assert.rejects(axi.read(MESSAGE), { message: 'AXI command did not complete.' });
  }
});
