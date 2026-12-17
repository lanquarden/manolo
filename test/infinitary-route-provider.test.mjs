import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { MODEL, startProvider } from '../pilots/infinitary/offline/provider.mjs';

const bridge = '\n\n[bridge207:11111111-2222-4333-8444-555555555555]';
const prompt = (agent, tag) => `PILOT207 quick question [route207:${agent}:${tag}]: What is 2 + 2?`;
const framed = (kind, body) => `\u2063FIRSTMATE_OP: v1 ${kind}: ${body}`;
const captain = (body) => framed('user captain', `[user]\n${body}`);
const user = (content) => ({ role: 'user', content });
const textPart = (text) => ({ type: 'text', text });

test('route SSE replies only to the exact current framed captain question', async (t) => {
  const logs = [];
  const server = startProvider({ port: 0, log: (line) => logs.push(line) });
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  async function send(messages, withTools = true) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
      method: 'POST',
      body: JSON.stringify({ model: MODEL, stream: true, messages, tools: withTools
        ? ['spawn_crewmate', 'emit_card'].map((name) => ({ function: { name } })) : [] }),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^text\/event-stream/);
    const wire = await response.text();
    assert.ok(wire.endsWith('data: [DONE]\n\n'));
    const choices = wire.split('\n').filter((s) => s.startsWith('data: {'))
      .map((s) => JSON.parse(s.slice(6)).choices[0]);
    return {
      calls: choices.flatMap(({ delta }) => delta.tool_calls ?? []),
      text: choices.map(({ delta }) => delta.content ?? '').join(''),
      finish: choices.at(-1).finish_reason,
      stage: logs.at(-1).split(' ')[2],
    };
  }
  const foreign = prompt('dm-b', 'foreign') + bridge;
  const context = framed('context', '[fm-op] ' + foreign);
  const wake = framed('wake crewmate-report', '[fm-op] ' + foreign);
  const old = user(captain(foreign));
  const assistant = { role: 'assistant', content: foreign };
  const secretDecoy = 'other-synthetic-content';

  for (const [agent, tag] of [['dm-a', '0'], ['dm-b', 'a' + '-'.repeat(31)], ['family', 'r-207']]) {
    const exact = prompt(agent, tag) + bridge;
    const result = await send([old, assistant, user([
      textPart(context + '\n\n' + wake + '\n\n' + captain('')),
      textPart(exact),
      textPart('\n\n(Sent from infinitary-axi.)'),
    ])]);
    assert.deepEqual(result, { calls: [], text: `PILOT207 reply ${agent} ${tag}`, finish: 'stop', stage: 'route' });
  }

  const exact = prompt('family', 'literal') + bridge;
  assert.deepEqual(await send([user(captain('\u2064' + exact + '\u2064'))], false), {
    calls: [], text: 'PILOT207 reply family literal', finish: 'stop', stage: 'route',
  });
  const retry = (quoted) => framed('wake agent',
    `[fm-op] Nothing took effect after the captain's message, so they have no answer yet. Their words, verbatim: "${quoted.replaceAll('\n\n', ' ')}". Show them the answer now.`);
  const previous = user(captain(exact));
  const reply = { role: 'assistant', content: 'PILOT207 reply family literal' };
  const retryRequest = user(context + '\n\n' + retry(exact));
  assert.deepEqual(await send([previous, reply, retryRequest]), {
    calls: [], text: '', finish: 'stop', stage: 'route-retry',
  });
  const denied = [
    [retryRequest],
    [previous, assistant, retryRequest],
    [previous, reply, user(retry(foreign))],
    [user(context), reply, retryRequest],
    [previous, reply, user(retry(exact) + '\n\n' + captain('New question.'))],
    [old, assistant, user(captain('Unrelated question.'))],
    [user(context + '\n\n' + wake)],
    [user(framed('context', `Quote: FIRSTMATE_OP: v1 user captain: [user]\n${foreign}`))],
    [user(`Quoted frame: ${captain(exact)}`)],
    [user(exact)],
    [user(captain(exact) + '\n\n' + captain(foreign))],
    ...[
      prompt('dm-c', 'literal') + bridge,
      prompt('family', '') + bridge,
      prompt('family', 'bad_tag') + bridge,
      prompt('family', 'UPPER') + bridge,
      prompt('family', '-bad') + bridge,
      prompt('family', 'x'.repeat(33)) + bridge,
      prompt('family', 'literal'),
      prompt('family', 'literal') + '\n\n[bridge207:not-a-uuid]',
      exact + '\n',
      exact + ' ' + secretDecoy,
      secretDecoy + ' ' + exact,
    ].map((text) => [user(captain(text))]),
  ];
  for (const messages of denied) {
    const result = await send(messages);
    assert.ok(!result.stage.startsWith('route'));
    assert.doesNotMatch(JSON.stringify(result), /PILOT207 reply|foreign|other-synthetic-content/);
  }
  assert.equal(logs.filter((line) => line.endsWith(' route')).length, 4);
  assert.ok(logs.every((line) => !line.includes('foreign') && !line.includes('11111111')));
});
