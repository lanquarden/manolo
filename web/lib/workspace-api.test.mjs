// What the workspace does when the owner's session ends while the page is open: Tasks reads, Chat submits, the sign-in
// prompt, and the failures that are not a sign-in at all.
//
// The transport under test is the one both app clients share (`web/lib/workspace-api.ts`). The browser behaviour it depends
// on - a redirect that `redirect: "error"` reports as a network error, and the same redirect that `redirect: "manual"`
// reports as an opaque `opaqueredirect` - is modelled in `fixtures/workspace-gateway.mjs`, because the pod this was
// written in has no browser: Chromium needs system libraries (`libglib-2.0`, fontconfig) that are not installed here, so
// no real browser ran for this change. The production cause is therefore modelled, not reproduced: see the PR body, which
// says which claim rests on the fixture and which on the relay's own behaviour (`test/next-workspace.test.mjs` asserts the
// relay answers 401 JSON and never a redirect on an API path).
//
// Fresh module per case: the end of a session is one-way for the life of a page (`signedOut` in the transport), so each
// case loads its own instance, exactly as a reload does.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  challengeAsNetworkError,
  GATEWAY_DESTINATION,
  installWorkspaceEdge,
  installWorkspaceStorage,
  relayAnswers,
} from '../../fixtures/workspace-gateway.mjs';

let caseNumber = 0;
// A fresh tab: new module state, and the same edge and storage the app would have.
function freshTab(t, options = {}) {
  const edge = installWorkspaceEdge(options);
  const storage = installWorkspaceStorage();
  t.after(() => {
    edge.uninstall();
    storage.uninstall();
  });
  caseNumber += 1;
  return import(`./workspace-api.ts?tab=${caseNumber}`).then((workspace) => ({ workspace, edge, storage }));
}

const TASKS_PATH = '/api/tasks?status=active';
const OWNER = { owner: 'owner', agent: 'primary' };

// The submit sequence `web/components/chat.tsx` runs, in the order it runs it: the pending record is written before the
// one POST, the POST is attempted once and never repeated, and the verdict decides the record - only the relay's own
// refusal drops it and gives the text back.
async function submitChatTurn({ workspace, calls }, { id, text }) {
  const pending = await import('../features/chat/pending.ts');
  pending.writePendingTurn(OWNER.owner, OWNER.agent, { id, text });
  const posts = () => calls.filter((call) => call.path === '/api/turns' && (call.init.method ?? 'GET') === 'POST');
  try {
    const reply = await workspace.workspaceRequest('/api/turns', { method: 'POST', body: { id, text } });
    pending.clearPendingTurn(OWNER.owner, OWNER.agent, id);
    return { reply, verdict: 'answered', posts: posts().length, record: pending.readPendingTurn(OWNER.owner, OWNER.agent) };
  } catch (error) {
    const verdict = workspace.requestVerdict(error);
    if (verdict === 'refused') pending.clearPendingTurn(OWNER.owner, OWNER.agent, id);
    return {
      verdict,
      posts: posts().length,
      message: workspace.failureMessage(error),
      record: pending.readPendingTurn(OWNER.owner, OWNER.agent),
    };
  }
}

test('a signed-in workspace reads, submits, and never leaves the page', async (t) => {
  const { workspace, edge } = await freshTab(t);

  const session = await workspace.workspaceRequest('/api/session');
  assert.equal(session.user, 'owner');
  const tasks = await workspace.workspaceRequest(TASKS_PATH);
  assert.deepEqual(tasks, { active: [], history: [], blueprints: [] });
  const submitted = await submitChatTurn({ workspace, calls: edge.calls }, { id: 'next-signed-in-01', text: 'Hello.' });
  assert.equal(submitted.verdict, 'answered');
  assert.equal(submitted.reply.status, 'pending');
  assert.equal(submitted.posts, 1);
  assert.equal(submitted.record, undefined, 'a confirmed turn takes its record with it');
  assert.equal(workspace.signInExpired(), false);
  assert.deepEqual(edge.navigations, []);

  // The request itself is the same shape for every panel: same-origin, uncached, no bearer token of its own, and a redirect
  // that stays observable instead of becoming a network failure.
  for (const { init } of edge.calls) {
    assert.equal(init.redirect, 'manual');
    assert.equal(init.mode, 'same-origin');
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.headers.Authorization, undefined);
    assert.equal(init.headers.authorization, undefined);
  }
  const post = edge.callsTo('/api/turns', 'POST');
  assert.equal(post.length, 1);
  assert.equal(post[0].init.headers['X-Manolo-Request'], '1');
});

test('the relay’s own 401 is the relay’s refusal, and it is named as one', async (t) => {
  const { workspace, edge } = await freshTab(t, {
    answer: (path, init) => (path.startsWith('/api/tasks?') ? { status: 401, body: { error: 'Sign in as an owner' } } : relayAnswers(path, init)),
  });

  const error = await workspace.workspaceRequest(TASKS_PATH).then(
    () => assert.fail('expected the relay to refuse'),
    (rejection) => rejection,
  );
  assert.ok(error instanceof workspace.WorkspaceRequestError);
  assert.equal(error.status, 401);
  assert.equal(workspace.failureMessage(error), 'Sign in as an owner and try again.');
  // A 401 is the relay answering about this request, so it rules the request out; an expiry does not (see below).
  assert.equal(workspace.requestVerdict(error), 'refused');
  assert.equal(workspace.signInExpired(), true);
  assert.deepEqual(edge.navigations, [], 'the transport never navigates on its own; the shell offers the entry');
  // Latched: the next read is answered from here, not by the gateway.
  const callsBefore = edge.calls.length;
  await assert.rejects(() => workspace.workspaceRequest(TASKS_PATH), { name: 'SignInExpiredError' });
  assert.equal(edge.calls.length, callsBefore);
});

test('an upstream sign-in challenge is detected as an expiry, not as a dead network', async (t) => {
  // The production symptom, modelled first: with the request mode this transport used to send, the redirect is reported by
  // the browser as the same TypeError a dead connection produces. There is no sign-in fact left in it to act on, which is
  // why the workspace kept an authenticated-looking shell and only a hard reload recovered.
  const before = await challengeAsNetworkError();
  assert.ok(before instanceof TypeError, 'the pre-fix request mode cannot tell a challenge from an outage');

  const { workspace, edge } = await freshTab(t);
  await workspace.workspaceRequest('/api/session');
  edge.expire();

  const error = await workspace.workspaceRequest(TASKS_PATH).then(
    () => assert.fail('expected the challenge to be reported'),
    (rejection) => rejection,
  );
  assert.equal(error.name, 'SignInExpiredError');
  assert.equal(error.expired, true);
  assert.ok(workspace.isSignInExpired(error));
  assert.equal(workspace.failureMessage(error), workspace.SIGN_IN_EXPIRED);
  // An expiry is not the relay's refusal: the request may have been stopped before the relay saw it.
  assert.equal(workspace.requestVerdict(error), 'expired');
  assert.equal(workspace.signInExpired(), true);
  // The redirect is neither followed nor read: one request went out, no destination was visited, and none was recorded.
  assert.equal(edge.calls.length, 2);
  assert.equal(edge.callsTo(TASKS_PATH).length, 1);
  assert.deepEqual(edge.navigations, []);
  assert.ok(!JSON.stringify(edge.calls).includes('accounts.google.example'));
  assert.ok(!JSON.stringify(edge.navigations).includes('accounts.google.example'));
  assert.ok(!JSON.stringify(edge.calls).includes(GATEWAY_DESTINATION));
});

test('one transition, then the workspace stops asking and offers this origin’s sign-in entry', async (t) => {
  const { workspace, edge } = await freshTab(t);
  edge.expire();
  const notified = [];
  t.after(workspace.subscribeSignInExpired(() => notified.push(edge.calls.length)));

  // Parallel reads meet the challenge together - the shell's probe, a panel's read, a poll. They were all in flight before
  // any of them could know, so all of them end the same way; the transition itself happens once.
  const results = await Promise.allSettled([
    workspace.workspaceRequest('/api/session'),
    workspace.workspaceRequest(TASKS_PATH),
    workspace.workspaceRequest(TASKS_PATH),
    workspace.workspaceRequest('/api/turns/next-a'),
  ]);
  assert.equal(results.every((result) => result.status === 'rejected'), true);
  for (const result of results) assert.equal(result.reason.name, 'SignInExpiredError');
  assert.equal(notified.length, 1, 'the transition is announced once');

  // From here nothing else leaves the browser: a refresh, a poll tick or a second press is answered from the latch - even
  // if the gateway signs in again on its own, which must not silently re-arm a page whose panels already gave up.
  const settled = edge.calls.length;
  edge.restore();
  await assert.rejects(() => workspace.workspaceRequest(TASKS_PATH), { name: 'SignInExpiredError' });
  assert.equal(edge.calls.length, settled);

  workspace.renewSignIn();
  workspace.renewSignIn();
  assert.deepEqual(edge.navigations, ['reload'], 'the entry is this page’s own reload, and only once');
});

test('a Chat submit interrupted by an expiry keeps its turn ID and is never sent twice', async (t) => {
  const { workspace, edge } = await freshTab(t);
  await workspace.workspaceRequest('/api/session');
  edge.expire();

  const first = await submitChatTurn({ workspace, calls: edge.calls }, { id: 'next-interrupted-1', text: 'Did you get this?' });
  assert.equal(first.verdict, 'expired');
  assert.equal(first.message, workspace.SIGN_IN_EXPIRED);
  assert.equal(first.posts, 1, 'the submission is attempted once');
  // The record is the admission key: it stays, so a reloaded page can still read that turn and offer the text back. This
  // screen never assumes the POST did not arrive, and it never sends it again on its own.
  assert.equal(first.record.id, 'next-interrupted-1');
  assert.equal(first.record.text, 'Did you get this?');

  // A second press while the tab is latched does not even reach the browser: no duplicate turn, no duplicate answer.
  const second = await submitChatTurn({ workspace, calls: edge.calls }, { id: 'next-interrupted-1', text: 'Did you get this?' });
  assert.equal(second.posts, 1);
  assert.equal(second.verdict, 'expired');
  assert.equal(second.record.id, 'next-interrupted-1');

  // Signing in again is a reload: the same record is what the next page reconciles with a GET of that ID.
  const pending = await import('../features/chat/pending.ts');
  assert.equal(pending.readPendingTurn(OWNER.owner, OWNER.agent).id, 'next-interrupted-1');
});

test('offline, a timeout and an unreachable worker stay what they are and never read as an expiry', async (t) => {
  const offline = await freshTab(t, { answer: () => ({ transport: 'offline' }) });
  const offlineError = await offline.workspace.workspaceRequest(TASKS_PATH).then(
    () => assert.fail('expected a transport failure'),
    (rejection) => rejection,
  );
  assert.ok(offlineError instanceof TypeError);
  assert.equal(offline.workspace.isSignInExpired(offlineError), false);
  assert.equal(offline.workspace.failureMessage(offlineError), 'Could not complete the request.');
  assert.equal(offline.workspace.signInExpired(), false, 'a dead connection is not a sign-in that ended');
  assert.deepEqual(offline.edge.navigations, []);
  // The same failure during a submit leaves the turn uncertain: one POST, and the record is kept for a status check.
  const submitted = await submitChatTurn({ workspace: offline.workspace, calls: offline.edge.calls }, { id: 'next-offline-1', text: 'Offline.' });
  assert.equal(submitted.verdict, 'unconfirmed');
  assert.equal(submitted.posts, 1);
  assert.equal(submitted.record.id, 'next-offline-1');

  const slow = await freshTab(t, { answer: () => ({ transport: 'timeout' }) });
  const timeoutError = await slow.workspace.workspaceRequest(TASKS_PATH).then(
    () => assert.fail('expected a timeout'),
    (rejection) => rejection,
  );
  assert.equal(slow.workspace.failureMessage(timeoutError), 'The request timed out.');
  assert.equal(slow.workspace.requestVerdict(timeoutError), 'unconfirmed');
  assert.equal(slow.workspace.signInExpired(), false);

  const outage = await freshTab(t, { answer: () => ({ status: 503, body: { error: 'Worker unavailable' } }) });
  const outageError = await outage.workspace.workspaceRequest(TASKS_PATH).then(
    () => assert.fail('expected the relay to report its worker'),
    (rejection) => rejection,
  );
  assert.ok(outageError instanceof outage.workspace.WorkspaceRequestError);
  assert.equal(outageError.status, 503);
  assert.equal(outage.workspace.failureMessage(outageError), 'Manolo is unreachable right now. Try again in a moment.');
  assert.equal(outage.workspace.requestVerdict(outageError), 'unconfirmed');
  assert.equal(outage.workspace.signInExpired(), false, 'an outage is retryable; an ended session is not');
  assert.deepEqual(outage.edge.navigations, []);
});

test('a 403 is a refusal, and a path that is not a workspace route never leaves the browser', async (t) => {
  const { workspace, edge } = await freshTab(t, {
    answer: (path, init) => (path === '/api/inbox' ? { status: 403, body: { error: 'Request rejected' } } : relayAnswers(path, init)),
  });
  const forbidden = await workspace.workspaceRequest('/api/inbox').then(
    () => assert.fail('expected the relay to refuse the write'),
    (rejection) => rejection,
  );
  assert.equal(forbidden.status, 403);
  assert.equal(workspace.requestVerdict(forbidden), 'refused');

  const callsBefore = edge.calls.length;
  await assert.rejects(() => workspace.workspaceRequest('/login'), /Not a workspace API path/);
  await assert.rejects(() => workspace.workspaceRequest('https://accounts.google.example/collect'), /Not a workspace API path/);
  assert.equal(edge.calls.length, callsBefore, 'a foreign destination is refused before any request is built');
});

test('typed 403 and 409 error codes are preserved and formatted clearly by failureMessage', async (t) => {
  const { workspace } = await freshTab(t, {
    answer: (path) => {
      if (path === '/api/inbox') return { status: 403, body: { error: 'Request rejected', code: 'membership_revoked' } };
      if (path.endsWith('/respond')) return { status: 409, body: { error: 'Request rejected', code: 'offer_superseded' } };
      return { status: 403, body: { error: 'Request rejected', code: 'unauthorized_actor' } };
    },
  });
  const revoked = await workspace.workspaceRequest('/api/inbox').then(
    () => assert.fail('expected 403'),
    (rejection) => rejection,
  );
  assert.equal(workspace.requestStatus(revoked), 403);
  assert.equal(workspace.requestCode(revoked), 'membership_revoked');
  assert.match(workspace.failureMessage(revoked), /revoked/i);

  const unauthorized = await workspace.workspaceRequest('/api/tasks/other').then(
    () => assert.fail('expected 403'),
    (rejection) => rejection,
  );
  assert.equal(workspace.requestCode(unauthorized), 'unauthorized_actor');
  assert.match(workspace.failureMessage(unauthorized), /audience/i);

  const superseded = await workspace.workspaceRequest('/api/tasks/t/inbox/i/respond', { method: 'POST', body: {} }).then(
    () => assert.fail('expected 409'),
    (rejection) => rejection,
  );
  assert.equal(workspace.requestCode(superseded), 'offer_superseded');
  assert.match(workspace.failureMessage(superseded), /withdrawn or replaced/i);
});
