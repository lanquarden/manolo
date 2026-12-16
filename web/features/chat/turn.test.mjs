// The Chat transcript's own merge rules, checked where the two reads agree: a turn the page watched frame by frame and a
// turn read back from history must fold to the same line. The gap this covers is the one both surfaces already fixed - the
// relay clears a finished round before the next generation streams - because a history snapshot taken in that moment is the
// same gap read from the other side. `mergeHistory` used to replace the row outright, which dropped the retained round and
// made the line fall back to a bare "Running" for exactly the read an ordinary poll makes.
//
// The rules are tested as rules, not through a rendered page: the fold is `../activity/model.ts`, and this file drives the
// transitions that feed it with the same projections the relay serves.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { foldActivity } from '../activity/model.ts';
import { applyPatch, applyReply, evidenceOffered, mergeHistory, planReviewHref, replyPatch } from './turn.ts';

test('a settled reply and a reloaded history row link only their own private plan', () => {
  const planOfferId = 'ab12'.repeat(16);
  const href = `/?section=tasks&planOffer=turn-one:${planOfferId}`;
  for (const [status, link] of [['done', href], ['failed', undefined]]) {
    const result = { status, planOfferId, url: 'https://example.org', digest: 'c'.repeat(64) };
    const turns = applyReply([pending({ relayConfirmed: undefined }), pending({ id: 'other' })], 'turn-one', result);
    assert.deepEqual(turns.map(planReviewHref), [link, undefined]);
    const [reloaded] = mergeHistory([], [{ ...historyRow(), ...result }]);
    assert.equal(planReviewHref(reloaded), link);
  }
});

test('private review requires a confirmed settlement and two valid IDs, never prose or tool output', () => {
  const planOfferId = 'a'.repeat(64);
  const turn = pending({ status: 'done', planOfferId });
  assert.equal(planReviewHref({ ...turn, relayConfirmed: undefined }), undefined);
  assert.equal(planReviewHref(mergeHistory([], [{ ...historyRow(), planOfferId }])[0]), undefined);
  const [running] = applyReply([pending()], 'turn-one', { status: 'pending', planOfferId });
  const [done] = applyReply([running], 'turn-one', { status: 'done', text: planOfferId, tools: [{ output: planOfferId }] });
  assert.equal(planReviewHref(done), undefined);
  for (const id of ['', 'bad:id', 'x&section=chat', 'a'.repeat(129), ['turn-one']]) {
    assert.equal(planReviewHref({ ...turn, id }), undefined);
  }
  for (const invalid of [planOfferId.toUpperCase(), planOfferId.slice(1), planOfferId + '0', [planOfferId]]) {
    assert.equal(planReviewHref({ ...turn, planOfferId: invalid }), undefined);
  }
});

test('a new done reply withdraws reports no longer confirmed by the worker', () => {
  const planReports = [{ step: 'third', reasons: ['no_go'], taskId: 'b'.repeat(32), revision: 'c'.repeat(64) }];
  const first = applyReply([pending()], 'turn-one', { status: 'done', planReports });
  assert.deepEqual(first[0].planReports, planReports);
  assert.equal(applyReply(first, 'turn-one', { status: 'done' })[0].planReports, undefined);
});

const read = {
  name: 'read',
  status: 'ok',
  args: JSON.stringify({ path: 'docs/local-development.md' }),
  output: 'Line 1: # Local demo\nLine 2: ## Run the offline demo\n',
  durationMs: 90,
};
const shell = {
  name: 'shell',
  status: 'ok',
  args: JSON.stringify({ command: 'npm test' }),
  output: 'test one\ntest two\n',
  durationMs: 5_200,
};
const round = [read, shell];

const line = (turn) => foldActivity({
  status: turn.status,
  ...(turn.activity !== undefined && { activity: turn.activity }),
  ...(turn.live !== undefined && { live: turn.live }),
  ...(turn.tools !== undefined && { tools: turn.tools }),
  ...(turn.priorTools !== undefined && { priorTools: turn.priorTools }),
  ...(turn.lastRound !== undefined && { lastRound: turn.lastRound }),
  ...(turn.tokens !== undefined && { tokens: turn.tokens }),
});

const pending = (patch = {}) => ({
  id: 'turn-one',
  text: 'Summarise the build notes',
  status: 'pending',
  relayConfirmed: true,
  activity: 'running',
  ...patch,
});

const historyRow = (live) => ({
  id: 'turn-one',
  text: 'Summarise the build notes',
  createdAt: '2026-01-01T08:00:00.000Z',
  status: 'pending',
  activity: 'running',
  ...(live !== undefined && { live }),
});

test('only literal true on a completed reply or history row offers a quick branch; refresh drops it', () => {
  for (const status of ['done', 'pending', 'failed']) {
    for (const quickBranch of [true, false, 'true', 1, null, undefined]) {
      const result = { status, quickBranch };
      const expected = status === 'done' && quickBranch === true ? true : undefined;
      const turns = applyReply([pending()], 'turn-one', result);
      assert.equal(turns[0].quickBranch, expected);
      assert.equal(mergeHistory([], [{ ...historyRow(), ...result }])[0].quickBranch, expected);
      assert.equal(mergeHistory(turns, [{ ...historyRow(), status: 'done' }])[0].quickBranch, undefined);
      assert.equal(applyReply(turns, 'turn-one', { status: 'done' })[0].quickBranch, undefined);
    }
  }
});

test('the gap between a finished round and the next source reads the same from a poll and from history', () => {
  // The round is still projected: its own word, from its own calls.
  const running = pending({ live: { turns: 1, attempt: 0, tools: round } });
  assert.equal(line(running).label, 'Succeeded');
  const finishedSummary = line(running).summary;

  // The relay clears the round. The page keeps it via the reply transition, and the line says what the round did.
  const polled = applyReply([running], 'turn-one', { status: 'pending', activity: 'running', live: { turns: 2, attempt: 0 } })[0];
  assert.deepEqual(polled.lastRound, round, 'the poll transition must retain the round that cleared');
  assert.equal(line(polled).label, 'Succeeded');
  assert.equal(line(polled).summary, finishedSummary);

  // The same moment, read as history instead of as a poll. This is the regression: before, the row replaced the turn, the
  // retained round was gone, and the identical state rendered a bare "Running" - a step backwards that never happened.
  const merged = mergeHistory([polled], [
    { id: 'turn-one', text: 'Summarise the build notes', createdAt: '2026-01-01T08:00:00.000Z', status: 'pending', activity: 'running', live: { turns: 2, attempt: 0 } },
  ])[0];
  assert.equal(line(merged).label, 'Succeeded');
  assert.notEqual(line(merged).label, 'Running');
  assert.equal(line(merged).summary, finishedSummary);
  assert.deepEqual(merged.lastRound, round);
  assert.deepEqual(merged.priorTools?.map((tool) => tool.name), ['read', 'shell']);
  // Both reads agree on the whole line, not only on the word.
  assert.deepEqual(
    { label: line(merged).label, tone: line(merged).tone, summary: line(merged).summary, tails: line(merged).tails, usage: line(merged).usage },
    { label: line(polled).label, tone: line(polled).tone, summary: line(polled).summary, tails: line(polled).tails, usage: line(polled).usage },
  );

  // A history read with no round at all - the relay projecting nothing while the next generation starts - is the same gap
  // on the Task surface: it is a cleared round, not a lost one.
  const vanished = mergeHistory([polled], [
    { id: 'turn-one', text: 'Summarise the build notes', createdAt: '2026-01-01T08:00:00.000Z', status: 'pending', activity: 'running' },
  ])[0];
  assert.equal(line(vanished).label, 'Succeeded');
  assert.equal(line(vanished).summary, finishedSummary);

  // The first thinking delta is the one hand-over, on the history path too.
  const thinking = mergeHistory([polled], [
    {
      id: 'turn-one', text: 'Summarise the build notes', createdAt: '2026-01-01T08:00:00.000Z', status: 'pending', activity: 'running',
      live: { turns: 2, attempt: 0, thinking: 'The tests passed, so I can write the three bullets now.' },
    },
  ])[0];
  assert.equal(line(thinking).label, 'Thinking');
  assert.match(line(thinking).thinking?.text ?? '', /write the three bullets/);
  assert.deepEqual(line(thinking).tails, []);
});

test('a history read of a round that is still streaming keeps exactly what the page holds', () => {
  const live = { turns: 1, attempt: 0, tools: round };
  const running = pending({ live });
  // The same projection again: no round cleared, so nothing is appended and the rows are not duplicated.
  const again = mergeHistory([running], [historyRow(live)])[0];
  assert.equal(again.priorTools, undefined);
  assert.equal(again.lastRound, undefined);
  assert.equal(line(again).rows.length, round.length);

  // A second round of history: the first is retained once, in start order, and the surviving round is the newest.
  const next = mergeHistory([running], [historyRow({ turns: 2, attempt: 0, tools: [{ ...read, output: 'second round\n' }] })])[0];
  assert.deepEqual(next.priorTools?.map((tool) => tool.name), ['read', 'shell']);
  // "last" is the round that finished, not the one now running: the line keeps saying what that round did.
  assert.deepEqual(next.lastRound?.map((tool) => tool.name), ['read', 'shell']);
  // Three rows, flat: both calls of the retained round and the current round's one, newest last.
  assert.equal(line(next).rows.length, 3);
  assert.equal(line(next).rows.at(-1)?.detail?.output, 'second round\n');
});

test('a settled history row still wins over a local pending one and carries no retained rounds', () => {
  const running = pending({ live: { turns: 1, attempt: 0, tools: round } });
  const [done] = mergeHistory([running], [{
    id: 'turn-one', text: 'Summarise the build notes', createdAt: '2026-01-01T08:00:00.000Z', status: 'done',
    reply: 'Three bullets.', tools: [read],
  }]);
  assert.deepEqual([done.status, done.reply], ['done', 'Three bullets.']);
  assert.equal(done.priorTools, undefined);
  assert.equal(done.lastRound, undefined);
  assert.deepEqual(line(done).rows.map((row) => row.label), ['read']);
  // And a local turn the snapshot has not projected yet keeps its place rather than disappearing.
  const [, awaiting] = mergeHistory([pending({ id: 'not-yet-projected' })], [{
    id: 'turn-one', text: 'Summarise the build notes', createdAt: '2026-01-01T08:00:00.000Z', status: 'done', reply: 'Three bullets.',
  }]);
  assert.equal(awaiting.id, 'not-yet-projected');
});

test('a reply that settles the turn clears the retained round, so the fold cannot keep a stale one', () => {
  const polled = applyReply([pending({ live: { turns: 1, attempt: 0, tools: round } })], 'turn-one', {
    status: 'done', text: 'Three bullets.', tools: [read],
  })[0];
  const patch = replyPatch(pending({ live: { turns: 1, attempt: 0, tools: round } }), { status: 'done', text: 'Three bullets.', tools: [read] });
  assert.equal(patch.lastRound, undefined);
  assert.equal(patch.priorTools, undefined);
  assert.deepEqual(line(polled).rows.map((row) => row.label), ['read']);
  assert.equal(line(polled).settled, true);
});

// A row may offer the turn's own evidence only when the relay has answered for that turn and it has settled. Both halves
// matter, and both were wrong at once: `TurnView` offered the disclosure on every non-pending row, so a local row the page
// itself had settled - the `failed` row a status-check 404 leaves - drew an Evidence control over a turn the relay has no
// record of, and opening it read `/api/turns/<local id>?evidence=1` for an answer that could only be a refusal.
const local = (patch = {}) => ({ id: 'local-1a2b', text: 'Send this once', status: 'pending', activity: 'queued', ...patch });

test('an unconfirmed turn offers no evidence, however this screen settled it', () => {
  const unconfirmed = local();
  assert.equal(evidenceOffered(unconfirmed), false, 'a local row the relay never answered for has no disclosure');

  // The status-check 404's own patch: the relay holds no such turn, and this screen settles the row so the composer reopens.
  const notFound = applyPatch([unconfirmed], 'local-1a2b', {
    status: 'failed',
    activity: undefined,
    live: undefined,
    note: 'Manolo has no record of that turn.',
  })[0];
  assert.equal(notFound.status, 'failed');
  assert.equal(evidenceOffered(notFound), false, 'a locally settled row must not ask the relay for evidence');

  // A submit the sign-in interrupted keeps its own uncertainty note and stays pending; nothing to read on it either way.
  const expired = applyPatch([unconfirmed], 'local-1a2b', { note: 'The sign-in expired before Manolo confirmed this message.' })[0];
  assert.equal(evidenceOffered(expired), false);

  // A previously confirmed pending turn settled by a 404 check drops its relay confirmation too, so it offers no evidence.
  const [confirmedPending] = applyReply([local()], 'local-1a2b', { status: 'pending', activity: 'running' });
  assert.equal(confirmedPending.relayConfirmed, true);
  const [evictedPending] = applyPatch([confirmedPending], 'local-1a2b', {
    status: 'failed',
    relayConfirmed: undefined,
    activity: undefined,
    live: undefined,
    note: 'Manolo has no record of that turn.',
  });
  assert.equal(evictedPending.status, 'failed');
  assert.equal(evidenceOffered(evictedPending), false);
});

test('a confirmed, settled turn offers evidence, from whichever read confirmed it', () => {
  // A history snapshot: the relay's own projection of a finished turn.
  const [fromHistoryRow] = mergeHistory([], [{
    id: 'turn-two', text: 'Summarise the build notes', createdAt: '2026-01-01T08:00:00.000Z', status: 'done', reply: 'Three bullets.',
  }]);
  assert.equal(fromHistoryRow.relayConfirmed, true);
  assert.equal(evidenceOffered(fromHistoryRow), true);

  // The POST's own answer settles the turn before any poll runs, so that reply has to confirm the row as well - otherwise
  // the first turn of a session would be the one finished turn with no disclosure.
  const [posted] = applyReply([local()], 'local-1a2b', { status: 'done', text: 'Three bullets.' });
  assert.equal(posted.relayConfirmed, true);
  assert.equal(evidenceOffered(posted), true);

  // A poll or a status check that settles a turn confirms it on the way, and a confirmed pending row still offers nothing:
  // its composition, attempts and budget do not exist yet.
  const [polled] = applyReply([pending()], 'turn-one', { status: 'failed', text: 'The provider refused the request.' });
  assert.equal(evidenceOffered(polled), true, 'a relay-reported failure is a settled turn with evidence of its own');
  const [running] = applyReply([local()], 'local-1a2b', { status: 'pending', activity: 'running' });
  assert.equal(running.relayConfirmed, true);
  assert.equal(evidenceOffered(running), false, 'a running turn has nothing to read yet');
});
