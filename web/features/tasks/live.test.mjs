// The Task detail's live projection, checked where it is parsed: a running Task can carry more than a tool round.
//
// The relay bounds and validates the payload, so this parser is the second line: the reasoning and the streamed text are
// what let the Task detail draw the same live line the Chat transcript draws, and a live object with no tools must survive
// parsing when it carries one of them. A payload with nothing live at all still becomes no `live` at all.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseTaskDetail } from './model.ts';

const TASK = 'a'.repeat(32);
const detail = (live) => parseTaskDetail({
  task: { id: TASK, title: 'Summarize the lease', status: 'running', scheduled: false },
  transcript: [],
  ...(live !== undefined && { live }),
}).task;

test('a live tool round survives parsing, with its own fields', () => {
  const task = detail({
    turns: 2,
    tools: [{ name: 'shell', status: 'running', output: 'listing files', startedAt: 1_700_000_000_000, durationMs: 12 }],
  });
  assert.deepEqual(task.live?.tools?.map((tool) => [tool.name, tool.status]), [['shell', 'running']]);
  assert.equal(task.live?.turns, 2);
  assert.equal(task.live?.tools?.[0].startedAt, 1_700_000_000_000);
});

test('live reasoning and text are kept even between tool rounds, with no tool list at all', () => {
  // The gap the Task detail used to drop: the round cleared, the next generation is reasoning.
  const thinking = detail({ turns: 1, attempt: 0, thinking: 'The tests passed, so I can write the bullets.' });
  assert.equal(thinking.live?.thinking, 'The tests passed, so I can write the bullets.');
  assert.equal(thinking.live?.tools, undefined);
  assert.equal(thinking.live?.turns, 1);
  // The partial answer is a live field too.
  assert.equal(detail({ turns: 1, text: 'The build notes in three bullets:' }).live?.text, 'The build notes in three bullets:');
  // And a projection with nothing live is still nothing.
  assert.equal(detail(undefined).live, undefined);
  assert.equal(detail({ turns: 1, tools: [] }).live, undefined);
});
