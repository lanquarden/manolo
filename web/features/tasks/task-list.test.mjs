// The Tasks list through `requestTaskList`: the agent-workspace route is preferred with the panel's whole query, an old
// relay is served through the retained route with that exact query, and a malformed body or a failure is never retried.
//
// This file does not exercise the sign-in latch (`401`/challenge); `agent-workspace-expiry.test.mjs` owns that answer.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installWorkspaceEdge } from '../../../fixtures/workspace-gateway.mjs';
import { TASKS_ROUTE } from '../../lib/agent-workspace.ts';
import { requestTaskList } from './task-list.ts';

const LIST = { active: [], history: [], blueprints: ['release'], historyCursor: '42' };
const QUERY = new URLSearchParams({
  status: 'history',
  blueprint: 'release',
  text: 'nightly build',
  cursor: '42',
}).toString();

function install(t, options) {
  const edge = installWorkspaceEdge(options);
  t.after(() => edge.uninstall());
  return edge;
}

const parsed = (list = LIST) => ({
  active: list.active,
  history: list.history,
  blueprints: list.blueprints,
  cursor: list.historyCursor,
});

test('the Tasks list prefers the agent-workspace route with the existing query and schema', async (t) => {
  const edge = install(t, {
    answer: (path) => (path === `${TASKS_ROUTE.path}?${QUERY}` ? { body: LIST } : { status: 404, body: { error: 'Not found' } }),
  });

  assert.deepEqual(await requestTaskList(QUERY), parsed());
  assert.deepEqual(edge.calls.map((call) => call.path), [`${TASKS_ROUTE.path}?${QUERY}`]);
});

test('an old relay serves the Tasks list from the retained route with the same query and signal', async (t) => {
  const controller = new AbortController();
  const edge = install(t, {
    answer: (path) => (path.startsWith(`${TASKS_ROUTE.path}?`)
      ? { status: 404, body: { error: 'Not found' } }
      : { body: LIST }),
  });

  assert.deepEqual(await requestTaskList(QUERY, { signal: controller.signal }), parsed());
  assert.deepEqual(edge.calls.map((call) => call.path), [
    `${TASKS_ROUTE.path}?${QUERY}`,
    `${TASKS_ROUTE.fallbackPath}?${QUERY}`,
  ]);
  controller.abort();
  for (const { init } of edge.calls) assert.equal(init.signal.aborted, true);
});

test('a malformed first answer is that route’s answer, not a reason to ask the retained route', async (t) => {
  const edge = install(t, {
    answer: (path) => (path.startsWith(`${TASKS_ROUTE.path}?`)
      ? { body: { active: 'not-a-list', history: [] } }
      : { body: LIST }),
  });

  await assert.rejects(() => requestTaskList(QUERY), /Unexpected task list/);
  assert.deepEqual(edge.calls.map((call) => call.path), [`${TASKS_ROUTE.path}?${QUERY}`]);
});

test('an unreachable worker is reported, not retried on the retained route', async (t) => {
  const edge = install(t, { answer: () => ({ status: 503, body: { error: 'Worker unavailable' } }) });

  const error = await requestTaskList(QUERY).then(
    () => assert.fail('expected the relay to report its worker'),
    (rejection) => rejection,
  );
  assert.equal(error.status, 503);
  assert.equal(edge.calls.length, 1);
});

test('an aborted Tasks list asks neither route', async (t) => {
  const edge = install(t, { answer: () => ({ body: LIST }) });
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(() => requestTaskList(QUERY, { signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(edge.calls, []);
});
