// The sidebar counts through the real `requestWorkspaceCounts`: the agent-workspace route is preferred, an old relay is
// still served through the retained route, and an error or malformed body is never turned into a second read.
//
// This file does not exercise the sign-in latch (`401`/challenge); `agent-workspace-expiry.test.mjs` owns that answer.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installWorkspaceEdge } from '../../../fixtures/workspace-gateway.mjs';
import { COUNTS_ROUTE } from '../../lib/agent-workspace.ts';
import { requestWorkspaceCounts } from './counts-api.ts';

const COUNTS = { tasks: { running: 2, paused: 1 }, inbox: { questions: 3, reports: 1 } };

function install(t, options) {
  const edge = installWorkspaceEdge(options);
  t.after(() => edge.uninstall());
  return edge;
}

test('the sidebar counts prefer the agent-workspace route and keep the existing schema', async (t) => {
  const edge = install(t, {
    answer: (path) => (path === COUNTS_ROUTE.path ? { body: COUNTS } : { status: 404, body: { error: 'Not found' } }),
  });

  assert.deepEqual(await requestWorkspaceCounts(new AbortController().signal), { counts: COUNTS });
  assert.deepEqual(edge.calls.map((call) => call.path), [COUNTS_ROUTE.path]);
});

test('an old relay serves the counts from the retained route when the new one is absent', async (t) => {
  const edge = install(t, {
    answer: (path) => (path === COUNTS_ROUTE.path
      ? { status: 404, body: { error: 'Not found' } }
      : { body: COUNTS }),
  });

  assert.deepEqual(await requestWorkspaceCounts(new AbortController().signal), { counts: COUNTS });
  assert.deepEqual(edge.calls.map((call) => call.path), [COUNTS_ROUTE.path, COUNTS_ROUTE.fallbackPath]);
});

test('a malformed answer or an unreachable worker is reported, not retried on the retained route', async (t) => {
  const malformed = install(t, {
    answer: (path) => (path === COUNTS_ROUTE.path
      ? { body: { tasks: { running: 1 } } }
      : { body: COUNTS }),
  });
  const bad = await requestWorkspaceCounts(new AbortController().signal);
  assert.deepEqual(bad, { error: 'Could not read the workspace counts.' });
  assert.deepEqual(malformed.calls.map((call) => call.path), [COUNTS_ROUTE.path]);

  const outage = install(t, {
    answer: () => ({ status: 503, body: { error: 'Worker unavailable' } }),
  });
  assert.deepEqual(await requestWorkspaceCounts(new AbortController().signal), {
    error: 'Manolo is unreachable right now.',
  });
  assert.equal(outage.calls.length, 1);
});

test('an aborted counts read asks neither route', async (t) => {
  const edge = install(t, { answer: () => ({ body: COUNTS }) });
  const controller = new AbortController();
  controller.abort();

  assert.deepEqual(await requestWorkspaceCounts(controller.signal), {
    error: 'Could not read the workspace counts.',
  });
  assert.deepEqual(edge.calls, []);
});
