#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { open, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const RELEASE = '0.8.20-alpha.208';
const PROTOCOL = '16.0.0';
const LIMIT = 30;
const safeId = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
const versionId = /^[a-zA-Z0-9_.:-]{1,128}\/[a-zA-Z0-9_.:-]{1,128}$/;
const sha = (text) => createHash('sha256').update(text).digest('hex');
const isId = (id) => typeof id === 'string' && safeId.test(id);
const isTaskId = (id) => isId(id) && id.length <= 64;
const isVersion = (version) => typeof version === 'string' && versionId.test(version);

function check(ok, message) {
  if (!ok) throw new Error(message);
}

// Validate the projection used as evidence, not unused fields on card rounds.
function validRound(round) {
  if (typeof round?.id !== 'string' || !round.id || !Number.isFinite(round.at)) return false;
  if (round.kind !== 'message') return ['choice', 'reply'].includes(round.kind);
  const { you, reply, through, spoken, takenBack } = round;
  return typeof you === 'string' && (through === undefined || through === 'command') &&
    (spoken === undefined || spoken === true) && (takenBack === undefined || takenBack === true) &&
    (reply === null || (typeof reply?.text === 'string' &&
      (reply.words === undefined || typeof reply.words === 'string') &&
      (reply.problem === undefined || typeof reply.problem === 'boolean') &&
      (reply.eligibility === undefined || ['queued', 'completed'].includes(reply.eligibility)) &&
      (reply.withdrawn === undefined || reply.withdrawn === true)));
}

// Join only the evidence fields we use. Never return AXI words, answers,
// interaction IDs or the rest of the task timeline.
function taskChoice(detail, taskId, id) {
  if (detail?.id !== taskId || !Array.isArray(detail.timeline) || !Array.isArray(detail.events)) return;
  const observations = [];
  for (const reading of detail.timeline) {
    const entry = reading?.entry;
    const { kind, ref } = entry?.content ?? {};
    if (typeof kind !== 'string' || typeof ref?.source !== 'string') return;
    if (ref.source !== 'card-observation') {
      if (kind === 'card-choice' && ref.source !== 'task-event') return;
      continue;
    }
    if (typeof ref.cardId !== 'string' || !ref.cardId) return;
    if (ref.cardId === id) observations.push(entry);
  }
  const choices = observations.filter((entry) => entry.content.kind === 'card-choice');
  if (choices.length !== 1) return;
  const [choice] = choices;
  const { lifecycleId, offerId, observationId, interactionId, messageId } = choice.content.ref;
  if (![lifecycleId, offerId, observationId].every(isId) || typeof interactionId !== 'string' || !interactionId ||
    (messageId !== null && !Number.isSafeInteger(messageId)) || choice.taskId !== taskId ||
    choice.schemaVersion !== 1 || choice.content.version !== 1 || choice.id !== `card-observation:${observationId}` ||
    choice.actor?.kind !== 'captain' || !Number.isFinite(choice.at) || !Array.isArray(choice.aliases) ||
    !choice.aliases.every((alias) => typeof alias === 'string') ||
    observations.some((entry) => entry.content.ref.lifecycleId !== lifecycleId)) return;

  const resolutions = [];
  for (const event of detail.events) {
    if (typeof event?.kind !== 'string') return;
    if (event.kind === 'card_resolved' && (event.data?.cardId === id || event.ref === id ||
      event.data?.observation === observationId || choice.aliases.includes(`task-event:${event.id}`))) {
      resolutions.push(event);
    }
  }
  if (resolutions.length !== 1) return;
  const [resolution] = resolutions;
  const { data } = resolution;
  if (!Number.isSafeInteger(resolution.id) || !Number.isFinite(resolution.at) ||
    !choice.aliases.includes(`task-event:${resolution.id}`) || resolution.actor !== 'captain' ||
    resolution.ref !== id || data?.cardId !== id ||
    data.observation !== observationId || data.how !== 'chose' || !isId(data.action)) return;
  return { version: `${offerId}/${lifecycleId}`, action: data.action, at: choice.at };
}

// A write-once send fence, not a workflow ledger or retry queue. Never replace a
// file, even one left incomplete by a crash. Persist the name before effects.
async function record(path, value) {
  const fd = await open(path, 'wx', 0o600);
  try {
    await fd.writeFile(JSON.stringify(value));
    await fd.sync();
  } finally {
    await fd.close();
  }
  const dir = await open(dirname(path), 'r');
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

async function stored(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error('Unusable journal record; do not resend. Inspect the disposable home.');
  }
}

// One local captain command process per call. No shell, request retry, key
// handling or credential output. Invoke only with synthetic pilot data.
async function axicall(binary, args, data, state) {
  check(!process.env.INFINITARY_AXI_KEY && !process.env.FM3000_AXI_KEY, 'Do not run the bridge from a crewmate shell.');
  const { stdout } = await exec(binary, args, {
    cwd: state,
    env: { PATH: '/usr/bin:/bin', HOME: state, TMPDIR: state, INFINITARY_DATA: data },
    timeout: 15_000,
    maxBuffer: 1024 * 1024,
  });
  return JSON.parse(stdout);
}

export async function connectBridge({ data, state, binary, call = axicall }) {
  check([data, state, binary].every((p) => p && isAbsolute(p)),
    'Set absolute INFINITARY_DATA, MANOLO_BRIDGE_STATE and INFINITARY_AXI paths for the disposable home.');
  const home = await realpath(data);
  const journal = await realpath(state);
  const dir = await stat(journal);
  check(dir.isDirectory() && (dir.mode & 0o077) === 0 && dir.uid === process.getuid(),
    'MANOLO_BRIDGE_STATE must be a private directory owned by this user (chmod 700).');
  check(home !== journal, 'Use distinct home and journal directories.');

  const invoke = async (...args) => {
    try {
      return await call(binary, [...args, '--json'], home, journal);
    } catch {
      // Do not emit launcher stderr/stdout, exec args, or filesystem paths.
      throw new Error(`AXI ${args[0]} did not return JSON success; check the disposable home and captain command switch.`);
    }
  };
  const api = async (channel, ...args) => {
    const result = await invoke('api', channel, ...args.map((arg) => JSON.stringify(arg)));
    check(result?.channel === channel && Object.hasOwn(result, 'value'), 'Unexpected AXI API response.');
    return result.value;
  };
  const health = await api('inf:app:healthcheck');
  check(health?.version === RELEASE && health.protocolVersion === PROTOCOL,
    `Expected Infinitary ${RELEASE} / protocol ${PROTOCOL}.`);

  const intentFile = (kind, id) => join(journal, `${kind}-${sha(id)}.json`);
  const ackFile = (kind, id) => join(journal, `${kind}-${sha(id)}.ack.json`);
  async function intent(kind, id) {
    const saved = await stored(intentFile(kind, id));
    check(!saved || saved.home === home, 'Journal belongs to another home. Do not replay.');
    return saved;
  }
  async function once(kind, id, fields, act, dropAck) {
    try {
      await record(intentFile(kind, id), { home, ...fields });
    } catch (error) {
      if (error.code === 'EEXIST') return { status: 'already-attempted', id };
      throw error;
    }
    try {
      await act();
      // Suppress a real success before the adapter records it (pilot only).
      if (!dropAck) {
        await record(ackFile(kind, id), { acknowledged: true });
        return { status: 'acknowledged', id };
      }
    } catch {
      // Could have reached upstream. There is deliberately no resubmit path.
    }
    return { status: 'uncertain', id };
  }

  const card = async (id) => {
    check(safeId.test(id ?? ''), 'Invalid card ID.');
    const value = await invoke('card', 'show', id, '--full');
    check(value?.id === id && Array.isArray(value.actions), 'Unexpected card view.');
    return value;
  };

  async function correlate(taskId, id, version, action) {
    const past = () => api('inf:cards:past', id);
    const compatible = (p) => p?.id === id && p.taskId === taskId && p.ending?.how === 'chose' &&
      p.ending.by === 'captain' && isId(p.ending.actionId) && Number.isFinite(p.ending.at);
    const before = await past();
    if (!compatible(before)) return 'unverified';
    const choice = taskChoice(await api('inf:tasks:detail', taskId), taskId, id);
    if (!choice) return 'unverified';
    // The ID-only ending is a consistency check, not the version evidence.
    // Require agreement on both sides of the task read; a reopen can erase it.
    const agrees = (p) => compatible(p) && p.ending.actionId === choice.action && p.ending.at === choice.at;
    if (!agrees(before) || !agrees(await past())) return 'unverified';
    return choice.version === version && choice.action === action ? 'matched' : 'mismatch';
  }

  return {
    async send(id, text, { dropAck = false } = {}) {
      check(safeId.test(id ?? ''), 'Invalid operation ID.');
      check(typeof text === 'string' && text.trim() && Buffer.byteLength(text) <= 2000 && !text.includes('\0'),
        'Supply 1–2000 UTF-8 bytes of synthetic text.');
      check(!text.trimStart().startsWith('/'), 'Slash commands are outside the pilot.');
      const token = randomUUID();
      const message = `${text.trim()}\n\n[bridge207:${token}]`;
      return once('message', id, { token, textHash: sha(message) }, async () => {
        const ack = await api('inf:converse', message);
        check(ack?.ok === true, 'Missing converse acknowledgement.');
      }, dropAck);
    },

    async status(id) {
      check(safeId.test(id ?? ''), 'Invalid operation ID.');
      const saved = await intent('message', id);
      check(saved, 'No message intent for that ID. Do not create a new ID to retry.');
      const { token, textHash } = saved;
      check(typeof token === 'string' && typeof textHash === 'string', 'Malformed intent. Do not resend.');
      const page = await api('inf:conversation:thread', { limit: LIMIT });
      check(Array.isArray(page?.rounds) && page.rounds.length <= LIMIT && typeof page.more === 'boolean',
        'Unexpected conversation page.');
      check(page.rounds.every(validRound), 'Malformed conversation evidence; cannot correlate this page.');
      const nativeMarker = `[native207:${token}]`;
      const messages = page.rounds.filter((r) => r.kind === 'message');
      const sent = messages.filter((r) => r.you.endsWith(`[bridge207:${token}]`));
      const result = {
        id, ackRecorded: (await stored(ackFile('message', id)))?.acknowledged === true,
        inspected: page.rounds.length, olderRounds: page.more,
      };
      if (!sent.length) return { ...result, status: 'not-observed' };
      const [round] = sent;
      if (sent.length !== 1 || round.through !== 'command' || sha(round.you) !== textHash) {
        return { ...result, status: 'ambiguous', candidates: sent.length };
      }
      const native = messages.filter((r) => r.through === undefined && !r.spoken && !r.takenBack &&
        r.you.endsWith(nativeMarker) && page.rounds.indexOf(r) < page.rounds.indexOf(round));
      return {
        ...result, status: round.takenBack ? 'withdrawn' : !round.reply ? 'awaiting-reply'
          : round.reply.withdrawn ? 'withdrawn' : round.reply.eligibility === 'queued' ? 'queued'
            : round.reply.problem ? 'problem' : 'reply-observed',
        round: { id: round.id, reply: round.reply }, nativeMarker,
        continuation: native.length === 1 ? { status: 'observed', id: native[0].id, reply: native[0].reply }
          : { status: native.length ? 'ambiguous' : 'not-observed' },
      };
    },

    card,
    async answer(id, version, action, answers = [], { dropAck = false } = {}) {
      check(safeId.test(id ?? '') && versionId.test(version ?? '') && safeId.test(action ?? ''),
        'Supply card ID, displayed offer/lifecycle version, and action ID.');
      check(answers.length <= 8 && answers.every((s) =>
        typeof s === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,127}=/.test(s) &&
        Buffer.byteLength(s) <= 512 && !s.includes('\0')), 'Supply at most eight name=value answers (512 bytes each).');
      // One attempt per card in this journal, even if it is reopened.
      if (await intent('card', id)) return { status: 'already-attempted', id };
      const shown = await card(id);
      check(!shown.closed && shown.version === version, 'Card closed or changed; no button sent. Re-read the card.');
      check(shown.actions.some((choice) => choice.id === action), 'Button is not on the displayed card.');
      if (answers.length) {
        check(Array.isArray(shown.questions), 'Unexpected card questions.');
        for (const pair of answers) {
          const name = pair.slice(0, pair.indexOf('='));
          // AXI accepts this reserved free-text field even without a displayed question.
          check(name === 'anything_else' || shown.questions.some((question) => question?.name === name),
            `Card ${id} asks no question ${name}.`);
        }
      }
      return once('card', id, { version, action }, async () => {
        const ack = await invoke('card', 'act', id, action, '--version', version,
          ...answers.flatMap((answer) => ['--answer', answer]));
        check(ack?.card === id && typeof ack.pressed === 'string', 'Missing card acknowledgement.');
      }, dropAck);
    },

    async cardOffer(id, action) {
      check(isId(id) && isId(action), 'Supply card ID and action ID.');
      const cards = await api('inf:cards:list');
      check(Array.isArray(cards) && cards.every((row) => typeof row?.id === 'string'), 'Unexpected open cards response.');
      const matches = cards.filter((row) => row.id === id);
      const [shown] = matches;
      check(matches.length === 1 && shown.ended === undefined && isTaskId(shown.taskId) &&
        isId(shown.offerId) && isId(shown.lifecycleId) && Array.isArray(shown.actions) &&
        shown.actions.every((item) => typeof item?.id === 'string') &&
        shown.actions.filter((item) => item.id === action).length === 1,
      'Expected one open task-linked card with a complete version and the offered action.');
      return { taskId: shown.taskId, id, version: `${shown.offerId}/${shown.lifecycleId}`, action };
    },

    async cardChoice(taskId, id, version, action) {
      check(isTaskId(taskId) && isId(id) && isVersion(version) && isId(action),
        'Supply pre-click task ID, card ID, offer/lifecycle version, and action ID.');
      return { choice: await correlate(taskId, id, version, action) };
    },

    async cardStatus(id, taskId) {
      check(isId(id) && (taskId === undefined || isTaskId(taskId)), 'Invalid card or task ID.');
      const saved = await intent('card', id);
      check(saved, 'No card answer intent.');
      const { version, action } = saved;
      check(isVersion(version) && isId(action), 'Malformed card intent. Do not resend.');
      return {
        id,
        attempt: { version, action, ackRecorded: (await stored(ackFile('card', id)))?.acknowledged === true },
        choice: taskId === undefined ? 'unverified' : await correlate(taskId, id, version, action),
      };
    },
  };
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const dropAck = args.at(-1) === '--drop-ack';
  if (dropAck) args.pop();
  const usage = 'bridge.mjs send ID TEXT [--drop-ack] | status ID | card ID | '
    + 'answer CARD VERSION ACTION [name=value ...] [--drop-ack] | card-status CARD [TASK] | '
    + 'card-offer CARD ACTION | card-choice TASK CARD VERSION ACTION | probe';
  const handlers = { 'card-status': 'cardStatus', 'card-offer': 'cardOffer', 'card-choice': 'cardChoice' };
  const lengths = { send: 2, status: 1, card: 1, 'card-offer': 2, 'card-choice': 4, probe: 0 };
  if (!command || command === '--help') return console.log(usage);
  check((command === 'answer' ? args.length >= 3 : command === 'card-status' ? [1, 2].includes(args.length)
    : Object.hasOwn(lengths, command) && args.length === lengths[command]) &&
    (!dropAck || ['send', 'answer'].includes(command)), usage);
  const bridge = await connectBridge({ data: process.env.INFINITARY_DATA,
    state: process.env.MANOLO_BRIDGE_STATE, binary: process.env.INFINITARY_AXI });
  let result;
  if (command === 'send') result = await bridge.send(...args, { dropAck });
  else if (command === 'answer') result = await bridge.answer(...args.slice(0, 3), args.slice(3), { dropAck });
  else if (command === 'probe') result = { release: RELEASE, protocol: PROTOCOL };
  else result = await bridge[handlers[command] ?? command](...args);
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
