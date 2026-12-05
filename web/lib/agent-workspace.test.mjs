// The route decision behind the sidebar counts and the Tasks list: the Next workspace's own route first, the retained one
// only when the relay says that route is absent (404), and never a second request for any other answer.
//
// The transport is the one both app clients share, under the modelled gateway in `fixtures/workspace-gateway.mjs`. The
// cases here do not trigger the one-way sign-in latch (`401`/challenge), which has its own file so each assertion starts
// from a fresh process and a fresh tab.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installWorkspaceEdge } from '../../fixtures/workspace-gateway.mjs';
import { agentWorkspaceRequest, COUNTS_ROUTE, TASKS_ROUTE } from './agent-workspace.ts';

const COUNTS = { tasks: { running: 2, paused: 1 }, inbox: { questions: 3, reports: 1 } };
const LIST = { active: [], history: [], blueprints: ['release'] };

function install(t, options) {
  const edge = installWorkspaceEdge(options);
  t.after(() => edge.uninstall());
  return edge;
}

test('the preferred and retained route names are the contract, spelled in one place', () => {
  assert.deepEqual(COUNTS_ROUTE, {
    path: '/api/agent-workspace/v2/counts',
    fallbackPath: '/api/workspace/counts',
  });
  assert.deepEqual(TASKS_ROUTE, {
    path: '/api/agent-workspace/v2/tasks',
    fallbackPath: '/api/tasks',
  });
});

test('each read asks the agent-workspace route first, with its whole query and nothing else', async (t) => {
  const query = new URLSearchParams({
    status: 'history',
    blueprint: 'release',
    text: 'nightly build',
    cursor: '17',
  }).toString();
  const edge = install(t, {
    answer: (path) => {
      if (path === COUNTS_ROUTE.path) return { body: COUNTS };
      if (path === `${TASKS_ROUTE.path}?${query}`) return { body: LIST };
      return { status: 404, body: { error: 'Not found' } };
    },
  });

  assert.deepEqual(await agentWorkspaceRequest(COUNTS_ROUTE), COUNTS);
  assert.deepEqual(await agentWorkspaceRequest(TASKS_ROUTE, query), LIST);
  assert.deepEqual(edge.calls.map((call) => call.path), [
    COUNTS_ROUTE.path,
    `${TASKS_ROUTE.path}?${query}`,
  ]);
});

test('a 404 repeats the same read on the retained route with the same query and abort signal', async (t) => {
  const query = new URLSearchParams({ status: 'history', text: 'nightly build', cursor: '17' }).toString();
  const controller = new AbortController();
  const edge = install(t, {
    answer: (path) => (path.startsWith(`${TASKS_ROUTE.path}?`)
      ? { status: 404, body: { error: 'Not found' } }
      : { body: LIST }),
  });

  assert.deepEqual(await agentWorkspaceRequest(TASKS_ROUTE, query, { signal: controller.signal }), LIST);
  assert.deepEqual(edge.calls.map((call) => call.path), [
    `${TASKS_ROUTE.path}?${query}`,
    `${TASKS_ROUTE.fallbackPath}?${query}`,
  ]);
  // Both attempts carry the caller's signal: aborting it ends the composed signal each fetch was given.
  const [first, second] = edge.calls;
  assert.equal(first.init.signal.aborted, false);
  assert.equal(second.init.signal.aborted, false);
  controller.abort();
  assert.equal(first.init.signal.aborted, true);
  assert.equal(second.init.signal.aborted, true);
});

test('a relay without work sessions falls back once, and a 404 from the retained route is reported as its own answer', async (t) => {
  const edge = install(t, {
    answer: (path) => (path === COUNTS_ROUTE.path
      ? { status: 404, body: { error: 'Not found' } }
      : { status: 404, body: { error: 'Not found' } }),
  });

  const error = await agentWorkspaceRequest(COUNTS_ROUTE).then(
    () => assert.fail('expected both routes to answer 404'),
    (rejection) => rejection,
  );
  assert.equal(error.status, 404);
  assert.deepEqual(edge.calls.map((call) => call.path), [COUNTS_ROUTE.path, COUNTS_ROUTE.fallbackPath]);
});

test('only a 404 is a missing route: a refusal, an outage and any other status stop at the first answer', async (t) => {
  let status = 403;
  const edge = install(t, { answer: () => ({ status, body: { error: 'No' } }) });

  for (const code of [400, 403, 500, 503]) {
    status = code;
    const before = edge.calls.length;
    const error = await agentWorkspaceRequest(TASKS_ROUTE, 'status=history').then(
      () => assert.fail(`expected the relay to answer ${code}`),
      (rejection) => rejection,
    );
    assert.equal(error.status, code);
    assert.equal(edge.calls.length, before + 1, `a ${code} must not be retried on the retained route`);
    assert.equal(edge.calls.at(-1).path, `${TASKS_ROUTE.path}?status=history`);
  }
});

test('a transport failure or a timeout is not a missing route', async (t) => {
  for (const transport of ['offline', 'timeout']) {
    const edge = install(t, { answer: () => ({ transport }) });
    const error = await agentWorkspaceRequest(TASKS_ROUTE, 'status=history').then(
      () => assert.fail(`expected the ${transport} failure`),
      (rejection) => rejection,
    );
    assert.equal(error.name, transport === 'timeout' ? 'TimeoutError' : 'TypeError');
    assert.equal(edge.calls.length, 1, `a ${transport} failure must not be retried on the retained route`);
  }
});

test('an aborted read asks no route, and an abort between the two attempts cancels the fallback', async (t) => {
  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  const untouched = install(t, { answer: () => ({ body: COUNTS }) });
  await assert.rejects(
    () => agentWorkspaceRequest(COUNTS_ROUTE, '', { signal: alreadyAborted.signal }),
    { name: 'AbortError' },
  );
  assert.deepEqual(untouched.calls, []);

  const controller = new AbortController();
  const between = install(t, {
    answer: (path) => {
      if (path === TASKS_ROUTE.path) {
        controller.abort();
        return { status: 404, body: { error: 'Not found' } };
      }
      return { body: LIST };
    },
  });
  await assert.rejects(
    () => agentWorkspaceRequest(TASKS_ROUTE, '', { signal: controller.signal }),
    { name: 'AbortError' },
  );
  assert.deepEqual(between.calls.map((call) => call.path), [TASKS_ROUTE.path]);
});
