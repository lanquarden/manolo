import test from 'node:test';
import assert from 'node:assert/strict';
import { compileRoutes } from './routes.mjs';

const config = () => ({
  account: '100@s.whatsapp.net',
  homes: [
    { home: 'a', kind: 'adult', chat: '101@s.whatsapp.net', aliases: ['501@lid'] },
    { home: 'b', kind: 'adult', chat: '102@s.whatsapp.net' },
    { home: 'c', kind: 'child', chat: '103@s.whatsapp.net', aliases: ['503@lid'] },
    { home: 'd', kind: 'child', chat: '104@s.whatsapp.net' },
    { home: 'e', kind: 'group', groups: [
      { chat: '201@g.us', participants: ['101@s.whatsapp.net', '503@lid'] },
      { chat: '202-1@g.us', participants: ['501@lid'] },
    ] },
  ],
  verifyChild: home => home === 'c' || home === 'd',
});
const event = (chat, sender = chat) => ({ chat, sender, id: 'm1', text: 'hello', fromMe: false, mentioned: true });

test('exact DMs and explicit aliases; no normalization, guessing or sender override', () => {
  const cfg = config();
  const route = compileRoutes(cfg);
  for (const { home, kind, chat, aliases = [] } of cfg.homes.slice(0, 4)) {
    for (const id of [chat, ...aliases]) assert.deepEqual(route(event(id)), { home, kind });
  }
  for (const id of ['101@lid', '101:1@s.whatsapp.net', '501@s.whatsapp.net', '100@s.whatsapp.net',
    'status@broadcast', '101@s.whatsapp.net ', 'unknown', '301@g.us']) assert.equal(route(event(id)), null);
  assert.equal(route(event('501@lid', '101@s.whatsapp.net')), null);
});

test('groups require explicit mention and a per-group exact participant, even for known aliases', () => {
  const cfg = config();
  const route = compileRoutes(cfg);
  const msg = event('201@g.us', '101@s.whatsapp.net');
  assert.deepEqual(route(msg), { home: 'e', kind: 'group' });
  assert.deepEqual(route(event('202-1@g.us', '501@lid')), { home: 'e', kind: 'group' });
  cfg.homes[4].groups[0].participants.push('501@lid');
  for (const sender of [undefined, '501@lid', '100@s.whatsapp.net', '102@s.whatsapp.net', '999@lid']) {
    assert.equal(route({ ...msg, sender }), null);
  }
  for (const mentioned of [undefined, false, 1]) assert.equal(route({ ...msg, mentioned }), null);
});

test('child roster alone never authorizes; independent check follows the sender even in a group', () => {
  const cfg = config();
  let approved = true;
  const route = compileRoutes({ ...cfg, verifyChild: home => home === 'c' && approved });
  assert.equal(route(event('104@s.whatsapp.net')), null);
  const group = event('201@g.us', '503@lid');
  assert.deepEqual(route(group), { home: 'e', kind: 'group' });
  approved = false;
  for (const check of [route, ...[undefined, () => 'yes', () => { throw Error(); }].map(verifyChild =>
    compileRoutes({ ...cfg, verifyChild }))]) {
    assert.equal(check(event('503@lid')), null);
    assert.equal(check(group), null);
    assert.equal(check(event('501@lid')).home, 'a');
  }
});

test('malformed, empty and self events fail closed', () => {
  const route = compileRoutes(config());
  assert.equal(route(null), null);
  for (const patch of [{ fromMe: true }, { fromMe: undefined }, { text: ' ' }, { text: {} },
    { text: 'z'.repeat(4097) }, { id: '' }, { id: 2 }]) {
    assert.equal(route({ ...event('501@lid'), ...patch }), null);
  }
});

test('ambiguous, incomplete or unclassified rosters fail at startup', () => {
  for (const change of [h => h.pop(), h => h.splice(1, 1), h => h[1].home = 'a', h => h[0].kind = 'other',
    h => h[1].chat = '501@lid', h => h[0].aliases.push('100@s.whatsapp.net'), h => h[0].aliases = '501@lid',
    h => h[4].groups[1].chat = '201@g.us', h => h[4].groups[0].participants = [],
    h => h[4].groups[0].participants.push('999@lid'), h => h[2].chat = '201@g.us']) {
    const cfg = config();
    change(cfg.homes);
    assert.throws(() => compileRoutes(cfg), /Invalid/);
  }
});

test('no-mention parity is opt-in per group, never account-wide', () => {
  const cfg = config();
  const [family, other] = cfg.homes[4].groups;
  family.requireMention = false;
  const route = compileRoutes(cfg);
  const silent = (chat, sender) => ({ ...event(chat,sender), mentioned:false });
  assert.equal(route(silent(family.chat, family.participants[0])).home, 'e');
  assert.equal(route(silent(family.chat, '999@lid')), null);
  assert.equal(route(silent(other.chat, other.participants[0])), null);
  assert.equal(route(silent('999@g.us', family.participants[0])), null);
  family.requireMention = 'false';
  assert.throws(() => compileRoutes(cfg));
});
