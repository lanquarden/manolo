// Focused checks for the durable Task notices the Chat transcript shows: how the relay's `GET /api/tasks/events` payload
// becomes notices, where they sit relative to turns, and which answer wins when two reads overlap. No DOM, no relay and
// no network: `notices.ts` keeps its guards and its ordering independent of all three, and the reads below are injected
// functions rather than requests.
//
// The legacy workspace's own cases are the reference: `test/web-tasks.test.mjs` asserts the same wire shape, the same
// last-ten bound and the same `notice, turn, notice` chronology for a notice at 11:01, a turn at 11:01:30 and a notice at
// 11:02.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  acceptNotices,
  NOTICE_LIMIT,
  NO_NOTICES,
  noticeKey,
  readTaskNotices,
  TASK_EVENTS_PATH,
  taskNoticesFrom,
  timelineRows,
} from './notices.ts';

const TASK_A = '1'.repeat(32);
const TASK_B = '2'.repeat(32);
const TURN = 'c'.repeat(32);

// One recorded event, exactly as `relayTaskEvents` projects it: all four fields, each already bounded.
const event = (taskId, createdAt, text, kind = 'progress') => ({ taskId, kind, text, createdAt });

const turn = (overrides = {}) => ({
  id: TURN,
  text: 'Start the summary.',
  status: 'done',
  createdAt: '2026-01-01T11:01:30.000Z',
  ...overrides,
});

test('the notices route is the legacy one, and the visible bound is ten', () => {
  assert.equal(TASK_EVENTS_PATH, '/api/tasks/events');
  assert.equal(NOTICE_LIMIT, 10);
});

test('a real payload becomes notices in the relay’s order, newest ten only', () => {
  // Oldest first, as `task-store.notices()` returns them and as the relay forwards them.
  const events = Array.from({ length: 14 }, (_, index) =>
    event(TASK_A, `2026-01-01T10:${String(index).padStart(2, '0')}:00.000Z`, `Note ${index}`));
  events.push(event(TASK_B, '2026-01-01T11:02:00.000Z', 'Task “Old report” finished.', 'finished'));

  const notices = taskNoticesFrom({ events });
  assert.equal(notices.length, NOTICE_LIMIT);
  // The last ten of the wire, in wire order: the four oldest are gone and the newest is last.
  assert.deepEqual(notices.map(notice => notice.text), [
    'Note 5', 'Note 6', 'Note 7', 'Note 8', 'Note 9', 'Note 10', 'Note 11', 'Note 12', 'Note 13',
    'Task “Old report” finished.',
  ]);
  assert.equal(notices.at(-1).taskId, TASK_B);
  assert.equal(notices.at(-1).kind, 'finished');
  assert.equal(notices.at(-1).createdAt, '2026-01-01T11:02:00.000Z');
});

test('a row that cannot be attributed or placed is dropped, not rendered', () => {
  const notices = taskNoticesFrom({
    events: [
      event(TASK_A, '2026-01-01T11:01:00.000Z', 'Kept.'),
      // Not a Task ID the relay's own routes accept, so a "View task" for it would open nothing.
      event('not-a-task', '2026-01-01T11:01:01.000Z', 'Dropped: bad id.'),
      event('AB'.repeat(16), '2026-01-01T11:01:02.000Z', 'Dropped: not lower hex.'),
      // A row with no time cannot be placed between turns.
      { taskId: TASK_A, kind: 'progress', text: 'Dropped: no time.' },
      { taskId: TASK_A, kind: 'progress', text: 'Dropped: wrong time type.', createdAt: 12 },
      { taskId: TASK_A, text: 'Dropped: no kind.', createdAt: '2026-01-01T11:01:03.000Z' },
      { taskId: TASK_A, kind: 'progress', createdAt: '2026-01-01T11:01:04.000Z' },
      null,
      'Dropped: not an object.',
    ],
  });
  // The one good row survives its bad neighbours, and nothing else is shown.
  assert.deepEqual(notices, [{ taskId: TASK_A, kind: 'progress', text: 'Kept.', createdAt: '2026-01-01T11:01:00.000Z' }]);
  assert.deepEqual(taskNoticesFrom({ events: [] }), []);
});

test('a payload that is not `{ events: [...] }` is an error, not an empty transcript', () => {
  // The caller turns this into "no notices"; what matters is that it is not read as a list.
  for (const payload of [null, undefined, {}, { events: 'none' }, { events: {} }, [], 'events']) {
    assert.throws(() => taskNoticesFrom(payload), /Unexpected task events/);
  }
});

test('a failed read vouches for nothing rather than keeping stale notices', async () => {
  assert.deepEqual(await readTaskNotices(async () => ({ events: [event(TASK_A, '2026-01-01T11:01:00.000Z', 'Kept.')] })),
    [{ taskId: TASK_A, kind: 'progress', text: 'Kept.', createdAt: '2026-01-01T11:01:00.000Z' }]);
  // A relay that predates the route answers 404 and a transport failure throws; both leave no notice to show.
  assert.deepEqual(await readTaskNotices(async () => {
    throw Object.assign(new Error('Request failed (404).'), { status: 404 });
  }), []);
  assert.deepEqual(await readTaskNotices(async () => {
    throw new Error('Could not complete the request.');
  }), []);
  assert.deepEqual(await readTaskNotices(async () => ({ turns: [] })), []);
});

test('a notice takes its place by time between the turns it fell between', () => {
  const notices = taskNoticesFrom({
    events: [
      event(TASK_A, '2026-01-01T11:01:00.000Z', 'Task “Pick a moving date” is waiting for input.'),
      event(TASK_B, '2026-01-01T11:02:00.000Z', 'Task “Old report” finished.', 'finished'),
    ],
  });
  const rows = timelineRows([turn()], notices);
  assert.deepEqual(rows.map(row => row.kind), ['notice', 'turn', 'notice']);
  assert.deepEqual(
    rows.filter(row => row.kind === 'notice').map(row => row.notice.text),
    ['Task “Pick a moving date” is waiting for input.', 'Task “Old report” finished.']
  );
  // The chronology is the rows' own times, ascending, with nothing synthesised around them.
  assert.deepEqual(rows.map(row => row.at), [
    Date.parse('2026-01-01T11:01:00.000Z'),
    Date.parse('2026-01-01T11:01:30.000Z'),
    Date.parse('2026-01-01T11:02:00.000Z'),
  ]);
  // Exact times: only the turn this view was given is a turn.
  assert.deepEqual(rows.filter(row => row.kind === 'turn').map(row => row.turn.id), [TURN]);
});

test('a notice is never turned into a chat turn, and only the recorded ones are shown', () => {
  const notices = taskNoticesFrom({ events: [event(TASK_A, '2026-01-01T11:01:00.000Z', 'Waiting for input.')] });
  // A transcript with no turns still yields exactly one row, and it is the notice: the empty state is gone, nothing else
  // appears in its place.
  const rows = timelineRows([], notices);
  assert.deepEqual(rows.map(row => row.kind), ['notice']);
  assert.equal(rows[0].notice.text, 'Waiting for input.');
  // And with no notices at all the timeline is exactly the turns it was given.
  assert.deepEqual(timelineRows([turn()], []).map(row => row.kind), ['turn']);
  assert.deepEqual(timelineRows([], []), []);
});

test('a row without a usable time keeps its arrival order at the end', () => {
  const rows = timelineRows(
    [turn(), turn({ id: 'd'.repeat(32), createdAt: 'later' })],
    taskNoticesFrom({
      events: [
        event(TASK_A, '2026-01-01T11:05:00.000Z', 'Timed notice.'),
        // A time the wire allowed but no clock can place.
        event(TASK_B, 'not a time', 'Untimed notice.'),
      ],
    })
  );
  assert.deepEqual(rows.map(row => row.at), [Date.parse('2026-01-01T11:01:30.000Z'), Date.parse('2026-01-01T11:05:00.000Z'), undefined, undefined]);
  // Ties keep turns first, in their own order, then notices in theirs - the legacy view's stable sort.
  assert.deepEqual(rows.map(row => row.kind), ['turn', 'notice', 'turn', 'notice']);
  assert.deepEqual(rows.slice(2).map(row => row.kind === 'turn' ? row.turn.id : row.notice.text), ['d'.repeat(32), 'Untimed notice.']);
});

test('two identical events are one notice, and a key is stable for the same event', () => {
  const notice = event(TASK_A, '2026-01-01T11:01:00.000Z', 'Waiting for input.');
  assert.equal(noticeKey(notice), `${TASK_A}\u00002026-01-01T11:01:00.000Z\u0000Waiting for input.`);
  const rows = timelineRows([], taskNoticesFrom({ events: [notice, { ...notice }] }));
  assert.equal(rows.length, 1);
  // A later event with a different sentence is its own notice.
  assert.equal(timelineRows([], taskNoticesFrom({ events: [notice, { ...notice, text: 'Still waiting.' }] })).length, 2);
});

test('an older read cannot overwrite a newer one', () => {
  const older = taskNoticesFrom({ events: [event(TASK_A, '2026-01-01T11:01:00.000Z', 'First.')] });
  const newer = taskNoticesFrom({ events: [event(TASK_B, '2026-01-01T11:02:00.000Z', 'Second.')] });

  // Reads take tickets in issue order, so the second read's answer wins when it arrives first...
  const afterSecond = acceptNotices(NO_NOTICES, { ticket: 2, notices: newer });
  assert.deepEqual(afterSecond.notices.map(notice => notice.text), ['Second.']);
  // ...and the first read's late answer is dropped instead of replacing it.
  const afterFirst = acceptNotices(afterSecond, { ticket: 1, notices: older });
  assert.equal(afterFirst, afterSecond);
  assert.deepEqual(afterFirst.notices.map(notice => notice.text), ['Second.']);

  // The same ticket twice is the same answer, not a newer one; a later ticket is applied.
  assert.equal(acceptNotices(afterSecond, { ticket: 2, notices: older }), afterSecond);
  assert.deepEqual(acceptNotices(afterSecond, { ticket: 3, notices: [] }).notices, []);
  assert.deepEqual(NO_NOTICES, { ticket: 0, notices: [] });
});
