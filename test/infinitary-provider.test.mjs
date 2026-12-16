import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { startProvider, MODEL, MARKER, CARD } from '../pilots/infinitary/offline/provider.mjs';

const witness = (await readFile(new URL('../pilots/infinitary/offline/PILOT207.txt', import.meta.url), 'utf8')).trim();
const config = JSON.parse(await readFile(new URL('../pilots/infinitary/offline/models.json', import.meta.url), 'utf8'));
const modelConfig = config.providers['pilot207-offline'];
const frame = (type, text) => ({ role: 'user', content: '\u2063FIRSTMATE_OP: v1 ' + type + ': ' + text });

test('loopback fixture: quick answer, real tool shapes, project witness guard, no scripted repeat', async (t) => {
  assert.equal(modelConfig.models[0].id, MODEL);
  const logs = [];
  const server = startProvider({ port: 0, log: (line) => logs.push(line) });
  await once(server, 'listening');
  t.after(() => server.close());
  const address = server.address().address;
  assert.equal(address, '127.0.0.1');
  assert.equal(modelConfig.baseUrl, 'http://127.0.0.1:18707/v1');
  const base = `http://${address}:${server.address().port}`;
  async function send(messages, names, expected = 200, model = MODEL) {
    const res = await fetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, stream: true, messages, tools: names.map((name) => ({ function: { name } })) }),
    });
    const data = await res.text();
    assert.equal(res.status, expected, data);
    if (expected !== 200) return;
    assert.ok(data.endsWith('data: [DONE]\n\n'));
    const choices = data.split('\n').filter((s) => s.startsWith('data: {'))
      .map((s) => JSON.parse(s.slice(6)).choices[0]);
    const calls = choices.flatMap(({ delta }) => delta.tool_calls ?? []);
    if (!calls.length) return choices.flatMap(({ delta }) => delta.content ?? []).join('');
    assert.equal(choices.at(-1).finish_reason, 'tool_calls');
    return { type: 'function', id: calls[0].id, function: {
      name: calls[0].function.name,
      arguments: calls.map((c) => c.function.arguments).join(''),
    } };
  }
  const catalog = await fetch(base + '/v1/models');
  assert.equal(catalog.status, 200);
  assert.match(catalog.headers.get('content-type'), /^application\/json\b/);
  assert.deepEqual(await catalog.json(), { data: [{
    id: MODEL, context_length: modelConfig.models[0].contextWindow, max_output_tokens: modelConfig.models[0].maxTokens,
  }] });
  assert.equal((await fetch(base + '/v1/models', { method: 'POST' })).status, 404);
  await send([], [], 400, 'wrong-model');

  const token = 'FIRSTMATE_CUSTOM_API_OK';
  const check = [
    { role: 'system', content: `This is a synthetic API connection check. Call firstmate_echo once with text ${token}. After its result, reply with only ${token}. Do not call any other action.` },
    { role: 'user', content: 'Run the connection check.' },
  ];
  assert.equal(await send(check.slice(1), ['firstmate_echo']), 'Pilot fixture: no further action.');
  const echo = await send(check, ['firstmate_echo']);
  assert.equal(echo.function.name, 'firstmate_echo');
  assert.deepEqual(JSON.parse(echo.function.arguments), { text: token });
  const echoed = [...check, { role: 'assistant', tool_calls: [echo] }];
  const echoResult = { role: 'tool', tool_call_id: echo.id, content: [{ type: 'text', text: token }] };
  await send([...echoed, { ...echoResult, tool_call_id: 'unrelated-call' }], ['firstmate_echo'], 400);
  assert.equal(await send([...echoed, echoResult], ['firstmate_echo']), token);

  const firstmate = ['spawn_crewmate', 'emit_card'];
  const quick = await send([frame('user captain', '[user]\n\u2064PILOT207 quick question: what is 2 + 2?\u2064')], firstmate);
  assert.match(quick.function.arguments, /Four/);
  const id = '11111111-2222-4333-8444-555555555555';
  const native = frame('user captain', `PILOT207 native continuation [native207:${id}]`);
  const withoutHistory = await send([native], firstmate);
  assert.match(withoutHistory.function.arguments, /not in the model history/);
  const withHistory = await send([frame('user captain', `PILOT207 quick question [bridge207:${id}]`), native], firstmate);
  assert.match(withHistory.function.arguments, /The earlier question was 2 \+ 2\. Four\./);
  const words = MARKER + ' repo=123abcde';
  const spawned = await send([frame('user captain', '[user]\n' + words)], firstmate);
  assert.equal(spawned.function.name, 'spawn_crewmate');
  assert.equal(JSON.parse(spawned.function.arguments).repo_id, '123abcde');
  assert.equal(typeof await send([frame('wake crewmate-report', 'Earlier: ' + words)], firstmate), 'string');

  const crew = ['read', 'bash'];
  const task = { role: 'user', content: 'Read the task.\n' + words + '\nUse the fixture.' };
  const read = await send([task], crew);
  assert.deepEqual(JSON.parse(read.function.arguments), { path: 'PILOT207.txt' });
  const called = { role: 'assistant', tool_calls: [read] };
  const receipt = { role: 'tool', tool_call_id: read.id, content: witness };
  await send([task, called, { ...receipt, content: 'ENOENT' }], crew, 400);
  const decision = await send([task, called, receipt], crew);
  assert.equal(decision.function.name, 'bash');
  const { command } = JSON.parse(decision.function.arguments);
  // Use bash itself to parse the command, catching quote bugs without calling AXI.
  const argv = execFileSync('bash', ['-c', `infinitary-card-axi() { printf '%s\\n' "$@"; }; ${command}`], { encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(argv.slice(0, 2), ['emit', '--input']);
  const card = JSON.parse(argv[2]);
  assert.equal(card.title, CARD);
  assert.ok(card.asking);
  assert.deepEqual(card.actions.map(({ id }) => id), ['csv', 'json']);
  assert.equal(typeof await send([task, called, receipt, { role: 'assistant', tool_calls: [decision] },
    { role: 'tool', tool_call_id: decision.id, content: 'shown' }], crew), 'string');

  const direct = await send([task, called, receipt], ['read', 'emit_card']);
  assert.equal(direct.function.name, 'emit_card');
  assert.deepEqual(JSON.parse(direct.function.arguments), card);
  assert.equal(logs.filter((line) => line.endsWith(' delegate spawn_crewmate')).length, 1);
  assert.ok(logs.every((line) => !line.includes(witness) && !line.includes(id)));
});

test('decision pause aborts before any card tool call is sent', { timeout: 5_000 }, async (t) => {
  const controller = new AbortController();
  const logs = [];
  const { promise: cancelled, resolve: onCancelled } = Promise.withResolvers();
  const server = startProvider({ port: 0, decisionPauseMs: 120_000, log: (line) => {
    logs.push(line);
    if (line.endsWith(' before-decision')) controller.abort();
    if (line.endsWith(' cancelled-before-decision')) onCancelled();
  } });
  t.after(() => { controller.abort(); server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  await assert.rejects(fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
    signal: controller.signal,
    method: 'POST',
    body: JSON.stringify({ model: MODEL, stream: true, tools: [{ function: { name: 'read' } }, { function: { name: 'bash' } }],
      messages: [
        { role: 'user', content: `${MARKER} repo=123abcde` },
        { role: 'assistant', tool_calls: [{ id: 'toy-read', function: { name: 'read' } }] },
        { role: 'tool', tool_call_id: 'toy-read', content: witness },
      ],
    }),
  }), { name: 'AbortError' });
  await cancelled;
  assert.deepEqual(logs, [`1 ${MODEL} before-decision`, `1 ${MODEL} cancelled-before-decision`]);
});
