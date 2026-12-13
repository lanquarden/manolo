import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyQuestionReceipt,
  buildInboxCards,
  ageLabel,
  defaultQueueKey,
  orderQueue,
  resolvedCards,
  resolvedAt,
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

test('the queue is one list, unanswered first and oldest first, with the resolved rows kept apart', () => {
  const cards = buildInboxCards(inbox());
  // Waiting time is the reason to act, so the oldest unanswered row is the first one. A row with no timestamp at all - a pod
  // that predates the column - is never given a guessed date: it sorts after the dated rows of its group, which is why the
  // undated Chat question sits behind the two dated reports.
  assert.deepEqual(orderQueue(cards).map(card => card.key), [
    `chat:${CHAT_OLD}`, `task:${TASK_QUESTION}`, `task:${TASK_REPORT}`, `task:${TASK_REPORT_NEW}`, `chat:${CHAT_NEW}`,
  ]);
  // The oldest unanswered row is what the queue selects on its own, and a list with nothing open selects nothing.
  assert.equal(defaultQueueKey(cards), `chat:${CHAT_OLD}`);
  assert.equal(defaultQueueKey(buildInboxCards({ questions: [chatQuestion({ id: CHAT_ANSWERED, status: 'answered' })] })), undefined);
  // The resolved group holds the rows that are no longer open - a Chat question the store answered or declined - newest first.
  assert.deepEqual(resolvedCards(cards).map(card => card.key), [`chat:${CHAT_ANSWERED}`]);
  assert.deepEqual(resolvedCards(buildInboxCards({ questions: [chatQuestion({ id: CHAT_OLD })] })), []);
});

test('a row says how long it has waited, and an undated row says nothing rather than guessing', () => {
  const now = Date.parse('2026-01-10T12:00:00.000Z');
  assert.equal(ageLabel(undefined, now), '');
  assert.equal(ageLabel('not a date', now), '');
  assert.equal(ageLabel('2026-01-10T11:59:30.000Z', now), 'just now');
  assert.equal(ageLabel('2026-01-10T11:55:00.000Z', now), '5m');
  assert.equal(ageLabel('2026-01-10T09:00:00.000Z', now), '3h');
  assert.equal(ageLabel('2026-01-05T12:00:00.000Z', now), '5d');
  assert.equal(ageLabel('2025-10-10T12:00:00.000Z', now), '3mo');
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
  const answered = cards.questions.find(card => card.id === CHAT_NEW).key;
  const drafts = {
    [`chat:${CHAT_OLD}`]: 'Tuesday',
    [`task:${TASK_QUESTION}`]: 'In the hall',
  };
  // The receipt is the ledger's record: it closes exactly that question and names the continuation it owes.
  const questions = applyQuestionReceipt(inbox().questions, {
    id: CHAT_NEW, status: 'answered', continuationTurnId: `inbox-answer-${CHAT_NEW}`,
  });
  const after = buildInboxCards({ questions, taskItems: inbox().taskItems });
  const next = defaultQueueKey(after);
  assert.equal(answered, `chat:${CHAT_NEW}`);
  assert.equal(next, `chat:${CHAT_OLD}`);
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

// The Inbox's closed half. The relay hands it as its own list (`resolvedTaskItems`), because the open list must keep meaning
// "what is waiting"; the model is where the two lists become one queue and one resolved group.
const resolvedItem = ({ id, kind, status, respondedAt, createdAt = '2026-01-03T09:00:00.000Z' }) => ({
  ...taskItem({ id, kind, createdAt }), status, ...(respondedAt && { respondedAt }),
});

test('a closed Task item keeps the state the ledger recorded, and the resolved list is its own field', () => {
  const parsed = parseInbox({
    messages: [],
    taskItems: [taskItem({ id: TASK_QUESTION, kind: 'question', createdAt: '2026-01-03T09:00:00.000Z' })],
    resolvedTaskItems: [
      resolvedItem({ id: TASK_REPORT, kind: 'report', status: 'answered', respondedAt: '2026-01-07T09:00:00.000Z' }),
      resolvedItem({ id: TASK_REPORT_NEW, kind: 'report', status: 'declined' }),
      // Not a state this build can read, and a row claiming to be open in the closed list: both are dropped, never guessed.
      resolvedItem({ id: TASK('4'), kind: 'report', status: 'later' }),
      resolvedItem({ id: TASK('5'), kind: 'report', status: 'open' }),
    ],
  });
  assert.deepEqual(parsed.taskItems.map(item => [item.id, item.status]), [[TASK_QUESTION, 'open']]);
  assert.deepEqual(parsed.resolvedTaskItems.map(item => [item.id, item.status]), [
    [TASK_REPORT, 'answered'], [TASK_REPORT_NEW, 'declined'],
  ]);
  assert.deepEqual(parsed.resolvedTaskItems.map(item => item.respondedAt), ['2026-01-07T09:00:00.000Z', undefined]);
  // A pod that does not list them at all is not a pod that resolved nothing: the field stays absent.
  assert.equal(parseInbox({ messages: [], taskItems: [] }).resolvedTaskItems, undefined);
  assert.throws(() => parseInbox({ messages: [], resolvedTaskItems: {} }), /Unexpected inbox/);
});

test('an open row is in the queue and a resolved one is below it, dated by when it was resolved', () => {
  const cards = buildInboxCards(parseInbox({
    messages: [],
    questions: [chatQuestion({ id: CHAT_ANSWERED, createdAt: '2026-01-04T09:00:00.000Z', status: 'answered' })],
    taskItems: [taskItem({ id: TASK_QUESTION, kind: 'question', createdAt: '2026-01-03T09:00:00.000Z' })],
    resolvedTaskItems: [
      resolvedItem({ id: TASK_REPORT, kind: 'report', status: 'answered', respondedAt: '2026-01-08T09:00:00.000Z' }),
      resolvedItem({ id: TASK_REPORT_NEW, kind: 'report', status: 'cancelled', respondedAt: '2026-01-09T09:00:00.000Z' }),
    ],
  }));
  // Unresolved first: the queue is the open rows only.
  assert.deepEqual(orderQueue(cards).map(card => card.key), [`task:${TASK_QUESTION}`]);
  // The resolved group is newest resolution first, across both stores, and every row says what it is and how it ended.
  const resolved = resolvedCards(cards);
  assert.deepEqual(resolved.map(card => card.key), [
    `task:${TASK_REPORT_NEW}`, `task:${TASK_REPORT}`, `chat:${CHAT_ANSWERED}`,
  ]);
  assert.deepEqual(resolved.map(card => card.status), ['cancelled', 'answered', 'answered']);
  assert.deepEqual(resolved.map(card => resolvedAt(card)), [
    '2026-01-09T09:00:00.000Z', '2026-01-08T09:00:00.000Z', undefined,
  ]);
  // A Chat question's store records *that* it was answered, not when, so the row has no resolution time at all - and the
  // model does not promote its ask time into that field, which would be a resolved row printing a resolution that never
  // happened at that time. The ask time is still there, under its own name, for a caller that wants to say "asked".
  assert.equal(resolvedAt(resolved[2]), undefined);
  assert.equal(resolved[2].createdAt, '2026-01-04T09:00:00.000Z');
  assert.equal(resolved[2].respondedAt, undefined);
  // A row with no resolution time sorts after the dated ones rather than borrowing the ask time for the job.
  assert.deepEqual(resolved.map(card => card.key).at(-1), `chat:${CHAT_ANSWERED}`);
  assert.equal(resolvedAt({ key: 'x', id: 'x', source: 'chat', kind: 'question', title: 'x', status: 'answered' }), undefined);
  assert.equal(ageLabel(resolvedAt(resolved[0]), Date.parse('2026-01-09T12:00:00.000Z')), '3h');
  // The draft fence still reads the closed rows, because a resolved Task item is one this listing reports closed.
  const listed = [...cards.questions, ...cards.reports];
  assert.deepEqual(closedCardKeys(listed).sort(), [
    `chat:${CHAT_ANSWERED}`, `task:${TASK_REPORT}`, `task:${TASK_REPORT_NEW}`,
  ].sort());
  assert.deepEqual(openCardKeys(listed), [`task:${TASK_QUESTION}`]);
});

test('an item both reads name is one card, and the closed row is the one that wins', () => {
  // The two lists are two statements of one answer, and the ledger can answer an item between them: it is listed as open by
  // the read that ran first and as answered by the read that ran after it. One card, in the closed list, with the state the
  // later read reported - never the same key twice, which React would render as one row and the queue would count twice.
  const cards = buildInboxCards(parseInbox({
    messages: [],
    taskItems: [
      taskItem({ id: TASK_QUESTION, kind: 'question', createdAt: '2026-01-03T09:00:00.000Z' }),
      taskItem({ id: TASK_REPORT, kind: 'report', createdAt: '2026-01-02T09:00:00.000Z' }),
    ],
    resolvedTaskItems: [
      resolvedItem({ id: TASK_QUESTION, kind: 'question', status: 'answered', respondedAt: '2026-01-08T09:00:00.000Z' }),
    ],
  }));
  assert.deepEqual(orderQueue(cards).map(card => card.key), [`task:${TASK_REPORT}`]);
  assert.deepEqual(resolvedCards(cards).map(card => [card.key, card.status]), [[`task:${TASK_QUESTION}`, 'answered']]);
  const keys = [...cards.questions, ...cards.reports].map(card => card.key);
  assert.equal(new Set(keys).size, keys.length, `no card is listed twice (${keys.join(', ')})`);
});

test('parseInbox and buildInboxCards preserve offerAudience on open and resolved items', () => {
  const cards = buildInboxCards(parseInbox({
    messages: [],
    taskItems: [
      { ...taskItem({ id: TASK_QUESTION, kind: 'question', createdAt: '2026-01-03T09:00:00.000Z' }), offerAudience: ['owner', 'coowner'] },
    ],
    resolvedTaskItems: [
      { ...resolvedItem({ id: TASK_REPORT, kind: 'report', status: 'fenced', respondedAt: '2026-01-08T09:00:00.000Z' }), offerAudience: ['coowner'], supersededBy: 'withdrawn' },
    ],
  }));
  assert.deepEqual(cards.questions[0].offerAudience, ['owner', 'coowner']);
  assert.deepEqual(cards.reports[0].offerAudience, ['coowner']);
  assert.equal(cards.reports[0].supersededBy, 'withdrawn');
});
