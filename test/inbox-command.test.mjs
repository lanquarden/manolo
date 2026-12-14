import assert from 'node:assert/strict';
import { test } from 'node:test';
import { INBOX_COMMAND, INBOX_UNAVAILABLE_TEXT, inboxCommandText, isInboxCommand, webInboxUrl } from '../src/inbox-command.mjs';

// The explicitly requested Web Inbox: `/inbox` in a private chat the owner is already routed from. These are the two things
// the answer is held to - the exact request that produces it, and that the answer names a workspace address and nothing of
// the Inbox (no item, no Task, no offer, no audience, no receipt).

const INBOX = 'https://manolo.example/?section=inbox';

test('the request is the whole message: `/inbox` and nothing else', () => {
  assert.equal(INBOX_COMMAND, '/inbox');
  assert.equal(isInboxCommand('/inbox'), true);
  assert.equal(isInboxCommand(' /inbox\n'), true, 'a keyboard\'s own whitespace is still the request');
  assert.equal(isInboxCommand('\t/inbox\t'), true);
  // Anything that is text around it is an ordinary message, and so is any other command or another bot's handle.
  for (const text of ['/inbox now', 'please send /inbox', 'inbox', '/Inbox', '/inbox me', '/inbox@manolo_bot', '/inbox\n/show',
    '', '   ', '/', 'inbox/', null, undefined, 42, ['/inbox']]) {
    assert.equal(isInboxCommand(text), false, `${String(text)} is not the request`);
  }
});

test('the link is the workspace Inbox tab, built from an origin and nothing else', () => {
  assert.equal(webInboxUrl('https://manolo.example'), INBOX);
  assert.equal(webInboxUrl('https://manolo.example/'), INBOX);
  assert.equal(webInboxUrl(' https://manolo.example// '), INBOX);
  assert.equal(webInboxUrl('https://manolo.example:8443'), 'https://manolo.example:8443/?section=inbox');
  assert.equal(webInboxUrl('http://127.0.0.1:8080'), 'http://127.0.0.1:8080/?section=inbox');
  // A value that is not an origin produces no link at all rather than a link somewhere else.
  for (const origin of ['manolo.example', '', '   ', 'https://user:pw@manolo.example', 'https://manolo.example/app',
    'https://manolo.example?section=tasks', 'https://manolo.example#inbox', 'file:///etc/passwd', 'javascript:alert(1)',
    'https://manolo.example/?section=tasks', '/?section=inbox', null, undefined, 42]) {
    assert.equal(webInboxUrl(origin), undefined, `${String(origin)} is not an origin`);
  }
});

test('the answer names the page, says a reply is not a decision, and carries no Inbox content', () => {
  const text = inboxCommandText('https://manolo.example');
  assert.equal(text, `Your Web Inbox: ${INBOX}\nSign in there to read and answer it. A reply in this chat is not a decision.`);
  // The link, and the one sentence that keeps a chat reply from reading as consent - the page is where the offer's audience
  // and revision are checked.
  assert.ok(text.includes(INBOX));
  assert.ok(text.includes('not a decision'));
  // It names no item, no Task, no offer and no audience: there is nothing in it a chat could not carry to anyone who reads
  // the thread. A ledger ID or an offer revision in the answer would be exactly that.
  assert.equal(/[0-9a-f]{32}/.test(text), false, 'no item or Task ID');
  assert.equal(/[0-9a-f]{64}/.test(text), false, 'no offer revision');
  assert.equal(/inbox=task:/.test(text), false, 'no card named');
  assert.equal(/audience|revision|receipt|choice/i.test(text), false, 'no offer vocabulary');
  assert.equal(text.includes('section=inbox'), true);
});

test('without a usable origin the answer is neutral: no link and no promise of one', () => {
  for (const origin of [undefined, '', 'not-a-url', 'https://manolo.example/app']) {
    assert.equal(inboxCommandText(origin), INBOX_UNAVAILABLE_TEXT);
  }
  assert.equal(INBOX_UNAVAILABLE_TEXT,
    'This deployment has no public workspace address, so there is no Web Inbox link to give you. '
    + 'A reply in this chat is not a decision.');
  assert.equal(INBOX_UNAVAILABLE_TEXT.includes('http'), false);
  assert.equal(INBOX_UNAVAILABLE_TEXT.includes('not a decision'), true);
});
