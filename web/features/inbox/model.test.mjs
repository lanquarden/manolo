import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyQuestionReceipt,
  buildInboxCards,
  cardExpanded,
  nextExpansion,
  oldestOpenKey,
  closedCardKeys,
  openCardKeys,
  openCountLabel,
  parseInbox,
  removeTaskItem,
  retainUnlessClosed,
} from './model.ts';

// The Inbox's own logic, proved without a browser: which rows each list holds, the order they are read in, which card opens
// itself, and what a re-read, a receipt and an owner's own clicks do to that.
const CHAT = id => id; // A question ID is the question store's own key: any non-empty, select-safe string.
const TASK = hex => hex.repeat(32);
const CHAT_OLD = CHAT('a'.repeat(64));
const CHAT_NEW = CHAT('b'.repeat(64));
const CHAT_ANSWERED = CHAT('c'.repeat(64));
const TASK_QUESTION = TASK('1');
const TASK_REPORT = TASK('2');
const TASK_REPORT_NEW = TASK('3');

const chatQuestion = ({ id, createdAt, status = 'open', prompt = `Chat ${id}` }) => ({
  id, parentTurnId: 'turn-1', prompt, status, ...(createdAt && { createdAt }),
});
const taskItem = ({ id, kind, createdAt, taskId = TASK('9'), taskTitle = 'Moving' }) => ({
  id, taskId, taskTitle, kind, title: `${kind} title ${id}`, createdAt,
});

// Newest first, and the rows a pod that predates the timestamp sorts after the dated ones; the reports list holds reports
// only, and the questions list holds both Chat and Task questions.
const inbox = () => parseInbox({
  messages: [{ from: 'canary', text: 'Nothing needed.', createdAt: '2026-01-01T00:00:00.000Z' }],
  questions: [
    chatQuestion({ id: CHAT_OLD, createdAt: '2026-01-02T09:00:00.000Z' }),
    chatQuestion({ id: CHAT_ANSWERED, createdAt: '2026-01-04T09:00:00.000Z', status: 'answered' }),
    // An old pod's row: no timestamp at all.
    chatQuestion({ id: CHAT_NEW }),
  ],
  taskItems: [
    taskItem({ id: TASK_QUESTION, kind: 'question', createdAt: '2026-01-03T09:00:00.000Z' }),
    taskItem({ id: TASK_REPORT, kind: 'report', createdAt: '2026-01-05T09:00:00.000Z' }),
    taskItem({ id: TASK_REPORT_NEW, kind: 'report', createdAt: '2026-01-06T09:00:00.000Z' }),
  ],
});

test('the two lists hold only their own kind, newest first, with undated rows last and a stable tie-break', () => {
  const cards = buildInboxCards(inbox());
  assert.deepEqual(cards.questions.map(card => card.key), [
    `chat:${CHAT_ANSWERED}`, `task:${TASK_QUESTION}`, `chat:${CHAT_OLD}`, `chat:${CHAT_NEW}`,
  ]);
  assert.deepEqual(cards.reports.map(card => card.key), [`task:${TASK_REPORT_NEW}`, `task:${TASK_REPORT}`]);
  // Reports are Task reports, not notes and not questions: the agent note and the Chat questions are nowhere in that list.
  assert.equal(cards.reports.every(card => card.kind === 'report' && card.source === 'task'), true);

  // Two rows that share a timestamp keep one order however often they are read, and the key is the tie-break.
  const sameTime = [
    taskItem({ id: TASK('4'), kind: 'report', createdAt: '2026-01-07T09:00:00.000Z' }),
    taskItem({ id: TASK('5'), kind: 'report', createdAt: '2026-01-07T09:00:00.000Z' }),
  ];
  const first = buildInboxCards({ taskItems: sameTime }).reports.map(card => card.key);
  const second = buildInboxCards({ taskItems: [...sameTime].reverse() }).reports.map(card => card.key);
  assert.deepEqual(first, second);
  assert.equal(first.length, 2);
});

test('the open headings count only open rows, and a Chat question keeps its status but is not counted as open', () => {
  const cards = buildInboxCards(inbox());
  // Three questions are open (one Task question, two Chat questions); the answered Chat question is listed but not counted.
  assert.equal(cards.questions.filter(card => card.status === 'open').length, 3);
  assert.equal(openCountLabel(cards.questions), '3 open');
  assert.deepEqual(openCardKeys(cards.questions), [
    `task:${TASK_QUESTION}`, `chat:${CHAT_OLD}`, `chat:${CHAT_NEW}`,
  ]);
  assert.equal(openCountLabel(cards.reports), '2 open');
  assert.equal(openCountLabel([]), '0 open');
});

test('the oldest open card of each list opens itself, and an owner can close it or open another', () => {
  const cards = buildInboxCards(inbox());
  const oldestQuestion = oldestOpenKey(cards.questions);
  const oldestReport = oldestOpenKey(cards.reports);
  // The oldest open row is the last open one in a newest-first list; the answered question below it is not a candidate.
  assert.equal(oldestQuestion, `chat:${CHAT_NEW}`);
  assert.equal(oldestReport, `task:${TASK_REPORT}`);

  // Nothing chosen yet: only the default is open, and the newest card is not.
  assert.equal(cardExpanded(oldestQuestion, oldestQuestion, {}), true);
  assert.equal(cardExpanded(`chat:${CHAT_OLD}`, oldestQuestion, {}), false);
  // No open row at all means no default, and then nothing opens itself.
  assert.equal(oldestOpenKey([]), undefined);
  assert.equal(cardExpanded('chat:x', undefined, {}), false);

  // The owner closes the default: that is a real choice and it is recorded, so a re-read keeps it closed.
  const collapsed = nextExpansion(oldestQuestion, false, oldestQuestion, {});
  assert.deepEqual(collapsed, { [oldestQuestion]: false });
  assert.equal(cardExpanded(oldestQuestion, oldestQuestion, collapsed), false);
  // Closing a card that is already closed by default is the list's own state, so nothing is recorded.
  assert.equal(nextExpansion(`chat:${CHAT_OLD}`, false, oldestQuestion, {}), undefined);
  // Re-opening the default clears the choice again: the default is what it would have done anyway.
  assert.deepEqual(nextExpansion(oldestQuestion, true, oldestQuestion, collapsed), {});
  // Deliberately opening another card is recorded too, and does not disturb the default.
  assert.deepEqual(nextExpansion(`chat:${CHAT_OLD}`, true, oldestQuestion, {}), { [`chat:${CHAT_OLD}`]: true });
});

test('a re-read keeps drafts and choices for open cards and retires them for answered ones', () => {
  const drafts = {
    [`chat:${CHAT_OLD}`]: 'Tuesday',
    [`task:${TASK_QUESTION}`]: 'In the hall',
    [`chat:${CHAT_ANSWERED}`]: 'stale draft',
  };
  const choices = { [`chat:${CHAT_OLD}`]: false, [`chat:${CHAT_ANSWERED}`]: true };
  const built = buildInboxCards(inbox());
  const closedKeys = closedCardKeys(built.questions).concat(closedCardKeys(built.reports));
  assert.deepEqual(retainUnlessClosed(drafts, closedKeys), {
    [`chat:${CHAT_OLD}`]: 'Tuesday',
    [`task:${TASK_QUESTION}`]: 'In the hall',
  });
  // A card the listing reports as closed loses its disclosure choice with its draft - an answered question cannot be
  // reopened into a form - while a card the listing does not mention at all keeps everything it has: `/api/inbox` clips its
  // item list, so omission is not evidence that an item closed. That second half is the case the earlier
  // `retainByKey(drafts, openKeys)` helper got wrong, and it is asserted here as the rule.
  assert.deepEqual(retainUnlessClosed(choices, closedKeys), { [`chat:${CHAT_OLD}`]: false });
  assert.deepEqual(retainUnlessClosed(drafts, []), drafts, 'a bounded answer that mentions no card retires nothing');
});

test('answering the oldest card moves the default to the next oldest and leaves every other draft alone', () => {
  const cards = buildInboxCards(inbox());
  const answered = oldestOpenKey(cards.questions);
  const drafts = {
    [`chat:${CHAT_OLD}`]: 'Tuesday',
    [`task:${TASK_QUESTION}`]: 'In the hall',
  };
  // The receipt is the ledger's record: it closes exactly that question and names the continuation it owes.
  const questions = applyQuestionReceipt(inbox().questions, {
    id: CHAT_NEW, status: 'answered', continuationTurnId: `inbox-answer-${CHAT_NEW}`,
  });
  const after = buildInboxCards({ questions, taskItems: inbox().taskItems });
  const next = oldestOpenKey(after.questions);
  assert.equal(answered, `chat:${CHAT_NEW}`);
  assert.equal(next, `chat:${CHAT_OLD}`);
  // The next oldest now opens itself without anybody asking, and no expansion choice was recorded to make it happen.
  assert.equal(cardExpanded(next, next, {}), true);
  // The answered card's own status is the receipt's, and its continuation is where the receipt said.
  const closed = after.questions.find(card => card.id === CHAT_NEW);
  assert.equal(closed.status, 'answered');
  assert.equal(closed.continuationTurnId, `inbox-answer-${CHAT_NEW}`);
  // The other card's draft is untouched, and only the answered card's draft is retired - which the receipt already did by
  // forgetting that one key; a listing that no longer mentions it is not what retires it.
  const closedKeys = closedCardKeys(after.questions).concat(closedCardKeys(after.reports));
  assert.ok(closedKeys.includes(`chat:${CHAT_NEW}`), 'the answered card is the one the listing reports closed');
  assert.deepEqual(retainUnlessClosed({ ...drafts, [`chat:${CHAT_NEW}`]: 'sent' }, closedKeys),
    { [`chat:${CHAT_OLD}`]: 'Tuesday', [`task:${TASK_QUESTION}`]: 'In the hall' });
  // A receipt for another question changes nothing.
  assert.deepEqual(applyQuestionReceipt(questions, { id: 'f'.repeat(64), status: 'declined' }), questions);
  assert.equal(applyQuestionReceipt(undefined, { id: CHAT_NEW, status: 'answered' }), undefined);
});

test('a Task receipt takes exactly its own item out of the list and leaves the rest', () => {
  const items = inbox().taskItems;
  const remaining = removeTaskItem(items, TASK_REPORT);
  assert.deepEqual(remaining.map(item => item.id), [TASK_QUESTION, TASK_REPORT_NEW]);
  assert.deepEqual(removeTaskItem(items, TASK('f')), items);
  assert.equal(removeTaskItem(undefined, TASK_REPORT), undefined);
  // The item that leaves is the one that was answered: the list is open items only, so the next read confirms it.
  const cards = buildInboxCards({ taskItems: remaining });
  assert.deepEqual(cards.reports.map(card => card.id), [TASK_REPORT_NEW]);
});

test('a timestamp is only kept when it can be read, and an absence is never turned into a date', () => {
  const parsed = parseInbox({
    messages: [{ from: 'canary', text: 'note', createdAt: 'not a date' }],
    questions: [
      { id: CHAT_OLD, parentTurnId: 'turn-1', prompt: 'Which date?', status: 'open', createdAt: '2026-01-02T09:00:00.000Z' },
      { id: CHAT_NEW, parentTurnId: 'turn-2', prompt: 'Which time?', status: 'open', createdAt: 'yesterday' },
    ],
    taskItems: [taskItem({ id: TASK_REPORT, kind: 'report' })],
  });
  assert.equal(parsed.notes[0].createdAt, undefined);
  assert.equal(parsed.questions[0].createdAt, '2026-01-02T09:00:00.000Z');
  assert.equal(parsed.questions[1].createdAt, undefined);
  assert.equal(parsed.taskItems[0].createdAt, undefined);
  const cards = buildInboxCards(parsed);
  assert.equal(cards.questions[0].createdAt, '2026-01-02T09:00:00.000Z');
  assert.equal(cards.questions[0].key, `chat:${CHAT_OLD}`);
  // Undated rows still read, in a fixed order, and claim nothing about when they were asked.
  assert.deepEqual(cards.questions.map(card => card.createdAt), ['2026-01-02T09:00:00.000Z', undefined]);
  assert.deepEqual(cards.reports.map(card => card.createdAt), [undefined]);
});

test('an absent list stays absent and a malformed one is an error, so a feature is never faked as empty', () => {
  const legacy = parseInbox({ messages: [] });
  assert.equal(legacy.questions, undefined);
  assert.equal(legacy.taskItems, undefined);
  assert.deepEqual(buildInboxCards(legacy), { questions: [], reports: [] });
  assert.throws(() => parseInbox({ messages: {} }), /Unexpected inbox/);
  assert.throws(() => parseInbox({ messages: [], questions: {} }), /Unexpected inbox/);
  assert.throws(() => parseInbox(null), /Unexpected inbox/);
  // A row that does not survive the checks is dropped rather than rendered.
  const rows = parseInbox({
    messages: [],
    questions: [{ id: '', parentTurnId: 'turn', prompt: 'x', status: 'open' }, { id: 'ok', parentTurnId: 'turn', prompt: 'y', status: 'later' }],
    taskItems: [{ ...taskItem({ id: 'short', kind: 'report' }), taskId: 'short' }],
  });
  assert.deepEqual(rows.questions, []);
  assert.deepEqual(rows.taskItems, []);
});

// A Task item is named by its title; the body it carries is a read of its own, made when the item is opened, and is never
// part of this payload. A row from a pod that predates titles is not a row this build can name, so it is dropped rather
// than shown under invented text.
test('a Task item keeps its title, and a row without one is dropped', () => {
  const inbox = parseInbox({
    messages: [],
    taskItems: [
      { ...taskItem({ id: TASK_REPORT, kind: 'report', createdAt: '2026-01-05T09:00:00.000Z' }), title: 'Billing panel' },
      { ...taskItem({ id: TASK_REPORT_NEW, kind: 'report', createdAt: '2026-01-06T09:00:00.000Z' }), title: '   ' },
      { ...taskItem({ id: TASK_QUESTION, kind: 'question', createdAt: '2026-01-03T09:00:00.000Z' }), title: undefined },
      { ...taskItem({ id: TASK_QUESTION, kind: 'question', createdAt: '2026-01-03T09:00:00.000Z' }), title: undefined, prompt: 'Old shape.' },
    ],
  });
  const cards = buildInboxCards(inbox);
  assert.deepEqual(cards.reports.map(card => [card.id, card.title]), [[TASK_REPORT, 'Billing panel']]);
  // A Task card carries no prompt: its title is the heading and its body is read from the pod.
  assert.equal(cards.reports[0].prompt, undefined);
  assert.equal(cards.questions.length, 0);
  // A Chat question keeps its prompt, because that prompt is the whole thing it asked.
  const chat = buildInboxCards(parseInbox({
    messages: [], questions: [chatQuestion({ id: CHAT_OLD })],
  }));
  assert.equal(chat.questions[0].title, `Chat ${CHAT_OLD}`);
  assert.equal(chat.questions[0].prompt, `Chat ${CHAT_OLD}`);
});
