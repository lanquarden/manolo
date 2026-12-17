import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { MODEL, startProvider } from '../pilots/infinitary/offline/provider.mjs';

const uuid = '11111111-2222-4333-8444-555555555555';
const bridge = `\n\n[bridge207:${uuid}]`;
const framed = (kind, body) => `\u2063FIRSTMATE_OP: v1 ${kind}: ${body}`;
const captain = (body) => framed('user captain', `[user]\n${body}`);
const user = (content) => ({ role: 'user', content });
const assistant = (content) => ({ role: 'assistant', content });
const textPart = (text) => ({ type: 'text', text });
const family = 'PILOT207 weekends';
const askA = 'PILOT207 availability dm-a';
const askB = 'PILOT207 availability dm-b';
const freeA = 'PILOT207 free dm-a 1101';
const freeB = 'PILOT207 free dm-b 0111';
const idle = 'Pilot fixture: no further action.';
const retry = (quoted) => framed('wake agent',
  `[fm-op] Nothing took effect after the captain's message, so they have no answer yet. Their words, verbatim: "${quoted.replaceAll('\n\n', ' ')}". Show them the answer now.`);

async function provider(t, options) {
  const logs = [];
  const server = startProvider({ port: 0, log: (line) => logs.push(line), ...options });
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  const endpoint = `http://127.0.0.1:${server.address().port}/v1/chat/completions`;
  return {
    logs,
    async send(messages) {
      const response = await fetch(endpoint, {
        method: 'POST',
        body: JSON.stringify({ model: MODEL, stream: true, messages,
          tools: ['spawn_crewmate', 'emit_card', 'bash'].map((name) => ({ function: { name } })) }),
      });
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type'), /^text\/event-stream/);
      const data = (await response.text()).split('\n\n').filter(Boolean);
      assert.equal(data.pop(), 'data: [DONE]');
      const choices = data.map((record) => {
        assert.ok(record.startsWith('data: '));
        return JSON.parse(record.slice(6)).choices[0];
      });
      assert.deepEqual(choices[0].delta, { role: 'assistant' });
      assert.equal(choices.at(-1).finish_reason, 'stop');
      assert.ok(choices.every(({ delta }) => !Object.hasOwn(delta, 'tool_calls')));
      return choices.map(({ delta }) => delta.content ?? '').join('');
    },
  };
}

const homes = [
  [{}, undefined, idle],
  [{ scheduleHome: 'family' }, family, 'PILOT207 request availability'],
  [{ scheduleHome: 'dm-a', freeMask: '1101' }, askA, freeA],
  [{ scheduleHome: 'dm-b', freeMask: '0111' }, askB, freeB],
];

for (const [options, allowed, expected] of homes) {
  test(`scheduling SSE is scoped to ${options.scheduleHome ?? 'no home by default'}`, async (t) => {
    const { logs, send } = await provider(t, options);
    const context = framed('context', '[fm-op] unrelated synthetic text');
    for (const prompt of [family, askA, askB]) {
      const exact = prompt + bridge;
      assert.equal(await send([user([
        textPart(context + '\n\n' + captain('\u2064')),
        textPart(exact),
        textPart('\u2064\n\n(Sent from infinitary-axi.)'),
      ])]), prompt === allowed ? expected : idle);
    }

    const exact = (allowed ?? family) + bridge;
    const previous = user(captain(exact));
    const close = user(context + '\n\n' + retry(exact));
    assert.equal(await send([previous]), expected);
    assert.equal(await send([previous, assistant(expected), close]), allowed ? '' : idle);

    const unrelated = (allowed === family ? askA : family) + bridge;
    const wrongBridge = exact.replace(uuid, '11111111-2222-4333-8444-666666666666');
    for (const messages of [
      [close],
      [previous, assistant('unrelated reply'), close],
      [user(captain(unrelated)), assistant(expected), close],
      [previous, assistant(expected), user(retry(wrongBridge))],
      [previous, assistant(expected), user(retry(exact) + '\n\n' + captain('book'))],
      [previous, assistant(expected), user(framed('context', retry(exact).slice(1)))],
      [previous, assistant(expected), user(captain('Unrelated question.'))],
      [previous, assistant(expected)],
      [user(exact)],
      [user(`quoted ${captain(exact)}`)],
      [assistant(captain(exact)), user(captain('Unrelated question.'))],
      [user(framed('context', exact))],
      [user(framed('wake crewmate-report', exact))],
      [user(captain(exact) + '\n\n' + captain(exact))],
      ...[
        (allowed ?? family), exact + '\n', exact + ' extra', 'quote ' + exact,
        exact.replace('-4333-', '-5333-'), exact.replace('-8444-', '-7444-'),
        'share calendar' + bridge, 'book' + bridge, freeA + bridge, freeB + bridge,
        `${family} and book` + bridge, `${askA} 0111` + bridge,
      ].map((text) => [user(captain(text))]),
    ]) {
      assert.equal(await send(messages), idle);
    }
    assert.ok(logs.every((line) => !/1101|0111|11111111|PILOT207 (?:weekends|availability|free)/.test(line)));
  });
}

test('scheduling opt-in rejects incomplete, unknown or misplaced fixture settings', () => {
  for (const options of [
    { scheduleHome: 'dm-a' }, { scheduleHome: 'dm-b' }, { scheduleHome: '' },
    { scheduleHome: 'family', freeMask: '1101' }, { scheduleHome: 'family', freeMask: '' },
    { freeMask: '0111' }, { scheduleHome: 'dm-c', freeMask: '1101' },
    { scheduleHome: 'dm-a', freeMask: '101' }, { scheduleHome: 'dm-b', freeMask: '0111\n' },
    { scheduleHome: 'dm-a', freeMask: 1101 }, { scheduleHome: 'dm-a', freeMask: '1201' },
  ]) {
    // A bad port makes a missing configuration check fail without leaving a listener behind.
    assert.throws(() => startProvider({ port: -1, ...options }), { message: 'Invalid scheduling fixture configuration' });
  }
});
