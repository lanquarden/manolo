import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadRelayConfig } from '../src/relay-config.mjs';

const agentEnv = { PRIMARY_TOKEN: 'p'.repeat(32), CANARY_TOKEN: 'c'.repeat(32), OWNER_PASSWORD: 'o'.repeat(32) };
const base = {
  agents: {
    primary: { url: 'http://127.0.0.1:1', tokenEnv: 'PRIMARY_TOKEN' },
    canary: { url: 'http://127.0.0.1:2', tokenEnv: 'CANARY_TOKEN' },
  },
  owners: { owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } }, routes: [], inbox: [],
};
const room = { transport: 'telegram', chatId: '-1001', agent: 'primary', wake: 'mentions', members: ['7', '8'] };
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'manolo-room-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'relay.json');
  return { dir, path, write: cfg => writeFileSync(path, JSON.stringify(cfg)) };
}

test('Board readers bind a configured owner to a personal credential, never an agent or shared token', t => {
  const { path, write } = fixture(t);
  const reader = { principal: 'pilot:user:ada', tokenEnv: 'ADA_BOARD_TOKEN' };
  const entry = {
    url: 'https://board.example/api/board', channel: 'private/plan', blueprints: ['impl', 'review'],
    actors: { 'pilot:user:ada+impl': 'implementer' }, readers: { owner: reader },
  };
  const env = { ...agentEnv, ADA_BOARD_TOKEN: 'a'.repeat(32), OTHER_BOARD_TOKEN: 'b'.repeat(32) };
  const load = (sharedBoards, vars = env) => {
    write({ ...base, sharedBoards });
    return loadRelayConfig(path, vars).sharedBoards;
  };
  assert.equal(load().size, 0);
  const grants = load({ team: entry });
  assert.deepEqual([...grants.keys()], ['owner']);
  const grant = grants.get('owner').get('team');
  assert.equal(grant.principal, reader.principal);
  assert.equal(grant.token, env.ADA_BOARD_TOKEN);
  assert.equal(grant.actors.get('pilot:user:ada+impl'), 'implementer');
  assert.deepEqual(grant.blueprints, entry.blueprints);
  assert.equal(grant.verification, undefined);
  const publicKey = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x;
  const pin = { blueprint: 'impl', profile: 'build', model: 'flash' };
  const publisher = { actor: 'implementer', agent: 'ada', publicKey, pins: [pin] };
  const verification = { instance: 'b'.repeat(64), publishers: [publisher] };
  const checked = config => load({ team: { ...entry, verification: config } }).get('owner').get('team');
  assert.equal(checked(verification).verification.publishers.get('implementer').key.type, 'public');
  const actors = { ...entry.actors, 'pilot:user:grace+review': 'reviewer' };
  const sharedKey = { ...publisher, actor: 'reviewer', agent: 'grace' };
  assert.throws(() => load({ team: { ...entry, actors, verification: { ...verification, publishers: [publisher, sharedKey] } } }),
    /Shared publisher key/);
  for (const bad of [null, {}, { ...verification, instance: 'team' }, { ...verification, extra: true },
    { ...verification, publishers: [] }, { ...verification, publishers: [publisher, publisher] }]) {
    assert.throws(() => checked(bad));
  }
  for (const patch of [{ actor: 'unknown' }, { agent: 'private/id' }, { privateKey: 'secret' },
    { publicKey: publicKey + '=' }, { publicKey: {} }, { publicKey: 'A'.repeat(43) },
    { pins: [] }, { pins: [pin, pin] }, { pins: [{ ...pin, profile: 'hi/there' }] },
    { pins: [{ ...pin, blueprint: 'other' }] }, { pins: [{ ...pin, extra: 1 }] }]) {
    assert.throws(() => checked({ ...verification, publishers: [{ ...publisher, ...patch }] }));
  }
  for (const patch of [
    { authority: 'all' }, { channel: 'a=read;secret' }, { channel: 'private/' }, { channel: '../a' },
    { url: 'http://board.example/api/board' }, { url: 'https://u:p@board.example' }, { url: 'https://board.example/?channel=x' },
    { url: 'https://board.example/../secret' }, { url: 'https://board.example/x#fragment' },
    { actors: { 'pilot:user:ada': 'https://secret' } }, { blueprints: ['impl', 'impl'] }, { blueprints: ['x,y'] },
    { readers: {} }, { readers: { unknown: reader } }, { readers: { owner: { ...reader, principal: 'board:client' } } },
    { readers: { owner: { ...reader, principal: 'pilot:user:ada+admin' } } },
    { readers: { owner: { ...reader, profile: 'admin' } } },
  ]) assert.throws(() => load({ team: { ...entry, ...patch } }), JSON.stringify(patch));
  assert.throws(() => load({ 'a/b': entry }));
  assert.throws(() => load(null));
  assert.throws(() => load({ team: entry }, agentEnv));
  assert.throws(() => load({ team: entry }, { ...env, ADA_BOARD_TOKEN: env.PRIMARY_TOKEN }), /Reused credential/);
  assert.throws(() => load({ team: entry, clone: entry }), /Reused credential/);
  write({ ...base, owners: { ...base.owners, other: { agent: 'canary', passwordEnv: 'SECOND_PASSWORD' } },
    sharedBoards: { team: { ...entry, readers: { owner: reader, other: { ...reader, tokenEnv: 'OTHER_BOARD_TOKEN' } } } } });
  const other = { ...reader, tokenEnv: 'OTHER_BOARD_TOKEN' };
  const both = { ...env, SECOND_PASSWORD: 'y'.repeat(32), OTHER_BOARD_TOKEN: 'z'.repeat(32) };
  assert.throws(() => loadRelayConfig(path, both), /principal/);
  write({ ...base, owners: { ...base.owners, other: { agent: 'canary', passwordEnv: 'SECOND_PASSWORD' } },
    sharedBoards: { team: entry, clone: { ...entry, url: 'https://board.example/alias', readers: { other } } } });
  assert.throws(() => loadRelayConfig(path, both), /principal/);
});

test('room bindings are optional, exact, distinct from routes, and one agent per chat', t => {
  const { path, write } = fixture(t);
  const load = config => { write(config); return loadRelayConfig(path, agentEnv); };
  assert.equal(load(base).rooms.size, 0);
  const parsed = load({ ...base, rooms: [{ ...room, instructions: '  note\r\nnext  ' }] });
  assert.deepEqual([...parsed.transports], ['telegram']);
  assert.deepEqual(parsed.rooms.get('-1001'), { agent: 'primary', wake: 'mentions', members: new Set(['7', '8']), instructions: 'note\nnext' });
  for (const [patch, error] of [
    [{ chatId: '1001' }, /negative Telegram room/],
    [{ chatId: '-9007199254740992' }, /negative Telegram room/],
    [{ agent: 'missing' }, /Unknown agent/],
    [{ wake: 'when-asked' }, /wake must be all or mentions/],
    [{ members: [] }, /member allowlist/],
    [{ members: ['7', '7'] }, /member allowlist/],
    [{ members: [7] }, /member allowlist/],
    [{ instructions: 'x'.repeat(2001) }, /at most 2000/],
    [{ webOwner: 'owner' }, /Invalid fields: room/],
  ]) assert.throws(() => load({ ...base, rooms: [{ ...room, ...patch }] }), error);
  assert.throws(() => load({ ...base, rooms: [room, { ...room, agent: 'canary' }] }), /one agent per Telegram room/);
  assert.throws(() => load({ ...base, routes: [{ transport: 'telegram', userId: '-1001', chatId: '-1001', agent: 'primary' }] }),
    /exact Telegram private user\/chat pair/);
});

test('a browser owner name can never spell a transport or device principal', t => {
  const { path, write } = fixture(t);
  const load = config => { write(config); return loadRelayConfig(path, agentEnv); };
  // `telegram:<id>` is the principal a messaging turn is filed under. A browser owner spelled the same way would be the
  // same string as a transport user, so an unrelated browser session could read that user's history: the config refuses
  // it at load, which is where every surface's owner grammar starts.
  for (const name of ['telegram:101', 'discord:123456789012345678', 'device:tablet', 'anything:else', ':leading']) {
    assert.throws(() => load({ ...base, owners: { [name]: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } } }),
      /Browser owner names must not contain a colon: owner/, name);
  }
  // The bare name a prefix could disguise is still a legal browser owner: refusing a namespace is not refusing an id.
  assert.deepEqual([...load({ ...base, owners: { '101': { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' } } }).owners.keys()], ['101']);
});

test('relay refuses XMPP rooms, missing mention identity, and a runtime-paired room agent', t => {
  const { dir, path, write } = fixture(t);
  write({ ...base, rooms: [room] });
  const relay = fileURLToPath(new URL('../src/relay.mjs', import.meta.url));
  for (const [patch, expected] of [
    [{ MANOLO_TELEGRAM_MODE: 'xmpp' }, /require direct Bot API mode; XMPP is not supported/],
    [{}, /Set MANOLO_TELEGRAM_BOT_USERNAME/],
    [{ MANOLO_TELEGRAM_BOT_USERNAME: 'Room_Bot', MANOLO_RUNTIME_AGENT: 'primary' }, /no room routes/],
  ]) {
    const proc = spawnSync(process.execPath, [relay], { encoding: 'utf8', timeout: 5000, env: {
      ...agentEnv, MANOLO_RELAY_CONFIG: path, MANOLO_DATA_DIR: dir, PORT: '0', MANOLO_INTERNAL_PORT: '0', ...patch,
    } });
    assert.equal(proc.status, 1, proc.stderr);
    assert.match(proc.stderr, expected);
    assert.doesNotMatch(proc.stdout, /listening/);
  }
});
