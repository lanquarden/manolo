// A sign-in that ended is not a route that is missing. The workspace must not repeat the read on the retained route when the
// gateway answers the new route with its challenge (or the relay answers 401): both are about the session, and a second
// request would either hit the same challenge again or hide the fact that the session is over.
//
// One test, in its own file: the sign-in latch in `lib/workspace-api.ts` is one-way for the life of a module instance, and
// Node gives each test file a fresh process - so this file cannot make the other route tests start out signed out.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installWorkspaceEdge } from '../../fixtures/workspace-gateway.mjs';
import { agentWorkspaceRequest, TASKS_ROUTE } from './agent-workspace.ts';

test('a challenge on the agent-workspace route is an expired sign-in, not a missing route', async (t) => {
  const edge = installWorkspaceEdge();
  t.after(() => edge.uninstall());
  edge.expire();

  const error = await agentWorkspaceRequest(TASKS_ROUTE, 'status=history').then(
    () => assert.fail('expected the gateway challenge to be reported'),
    (rejection) => rejection,
  );
  assert.equal(error.name, 'SignInExpiredError');
  assert.equal(error.expired, true);
  assert.deepEqual(edge.calls.map((call) => call.path), [`${TASKS_ROUTE.path}?status=history`]);
  assert.deepEqual(edge.navigations, []);
});
