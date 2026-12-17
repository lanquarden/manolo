import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { open, realpath, stat, unlink } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const RELEASE = '0.8.20-alpha.208';
const PROTOCOL = '16.0.0';
const HEALTH = 'inf:app:healthcheck';
const CONVERSE = 'inf:converse';
const THREAD = 'inf:conversation:thread';
const LIMIT = 30;
const INPUT_LIMIT = 4000;
const REPLY_LIMIT = 16_000;
const MARKER = /\n\n(\[manolo:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\])(?![\s\S])/;
const decoder = new TextDecoder('utf-8', { fatal: true });

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const plainText = (text, limit) => typeof text === 'string' && text.length <= limit &&
  text.isWellFormed() && !!text.trim() && !/\[manolo:/i.test(text) &&
  !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(text);
const pending = () => ({ status: 'pending' });
const failed = () => ({ status: 'failed' });

function markerFor(message) {
  const match = typeof message === 'string' && MARKER.exec(message);
  if (!match) return;
  const text = message.slice(0, match.index);
  if (plainText(text, INPUT_LIMIT) && text === text.trim() && !/^[\p{Cf}]*\//u.test(text)) return match[1];
}

function validReply(reply) {
  return reply === null || (object(reply) && typeof reply.text === 'string' &&
    (reply.words === undefined || typeof reply.words === 'string') &&
    (reply.problem === undefined || typeof reply.problem === 'boolean') &&
    (reply.withdrawn === undefined || reply.withdrawn === true) &&
    (reply.eligibility === undefined || ['queued', 'completed'].includes(reply.eligibility)));
}

// Validate what establishes message identity. Card-specific data is not evidence
// for a private text turn, and neither card contents nor other rounds leave AXI.
function correlate(page, message, marker) {
  if (!object(page) || !Array.isArray(page.rounds) || page.rounds.length > LIMIT ||
    typeof page.more !== 'boolean') return failed();
  const ids = new Set();
  let previous;
  let matched;
  for (const round of page.rounds) {
    if (!object(round) || typeof round.id !== 'string' || !round.id || ids.has(round.id) ||
      !Number.isFinite(round.at) || (previous && (round.at > previous.at ||
        (round.at === previous.at && round.id >= previous.id)))) return failed();
    ids.add(round.id);
    previous = round;
    if (round.kind === 'choice') continue;
    if (!['message', 'reply'].includes(round.kind) || typeof round.you !== 'string') return failed();
    if (round.kind === 'message' && (!validReply(round.reply) ||
      (round.through !== undefined && round.through !== 'command') ||
      (round.spoken !== undefined && round.spoken !== true) ||
      (round.takenBack !== undefined && round.takenBack !== true))) return failed();
    if (!round.you.includes(marker)) continue;
    // The marker is not a match by itself. Reject duplicate or altered copies,
    // including ones sent through the window or typed under a card.
    if (matched || round.kind !== 'message' || round.you !== message ||
      round.through !== 'command' || round.spoken || round.files !== undefined ||
      round.sent !== undefined || round.replaces !== undefined) return failed();
    matched = round;
  }
  if (!matched) return pending();
  const { reply } = matched;
  if (matched.takenBack || reply?.withdrawn || reply?.problem) return failed();
  if (reply === null || reply.eligibility === 'queued') return pending();
  // Absent eligibility means unknown, not completed. Stock conversation shows
  // the full closing words when present; never substitute the one-line variant
  // to mask unsafe words, and never emit either without validating the line.
  if (reply.eligibility !== 'completed' || !plainText(reply.text, REPLY_LIMIT)) return failed();
  if (reply.words === undefined) return { status: 'done', text: reply.text };
  return plainText(reply.words, REPLY_LIMIT) ? { status: 'done', text: reply.words } : failed();
}

function within(root, path) {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export async function openAxi({ binary, profile, state }) {
  try {
    if (![binary, profile, state].every((p) => typeof p === 'string' && isAbsolute(p))) throw new Error();
    [profile, state] = await Promise.all([realpath(profile), realpath(state)]);
    const [home, dir] = await Promise.all([stat(profile), stat(state)]);
    if (!home.isDirectory() || !dir.isDirectory() || dir.uid !== process.getuid() ||
      (dir.mode & 0o777) !== 0o700 || within(state, profile) || within(profile, state)) throw new Error();
  } catch {
    throw new Error('AXI requires absolute paths and separate profile and private state directories.');
  }

  // Stock captain launcher locates the local door under INFINITARY_DATA. Do not
  // pass shell, crew, proxy, provider, or worker variables to the launcher.
  async function api(channel, ...args) {
    let stdout;
    try {
      ({ stdout } = await exec(binary, ['api', channel, ...args, '--json'], {
        cwd: state,
        env: { PATH: '/usr/bin:/bin', HOME: state, TMPDIR: state, INFINITARY_DATA: profile },
        timeout: 5000,
        killSignal: 'SIGKILL',
        maxBuffer: 1024 * 1024,
        encoding: 'buffer',
        shell: false,
      }));
    } catch {
      // execFile errors can include args, file paths and whole stdout/stderr.
      throw new Error('AXI command did not complete.');
    }
    try {
      const output = JSON.parse(decoder.decode(stdout));
      if (object(output) && output.channel === channel && Object.hasOwn(output, 'value')) return output.value;
    } catch {
      // Parse errors may also quote private output.
    }
  }

  async function health() {
    const info = await api(HEALTH);
    if (!object(info) || info.ok !== true || info.platform !== 'linux' ||
      info.version !== RELEASE || info.protocolVersion !== PROTOCOL) {
      throw new Error(`AXI requires a healthy Linux Infinitary ${RELEASE} / protocol ${PROTOCOL}.`);
    }
    return true;
  }
  await health();

  return {
    health,
    // The turn store owns the durable once-only fence, before calling send.
    // A send performs at most one converse invocation, even after uncertainty.
    async send(message) {
      if (!markerFor(message)) throw new Error('Invalid AXI private text.');
      await health();
      const input = join(state, `.axi-input-${randomUUID()}.json`);
      let file;
      try {
        file = await open(input, 'wx', 0o600);
        try {
          await file.chmod(0o600);
          await file.writeFile(JSON.stringify([message]), 'utf8');
        } finally {
          await file.close();
        }
        // Stock api --input reads a JSON argument list, not an object. Chat is
        // never in argv (including the argv forwarded to the local door).
        const ack = await api(CONVERSE, '--input', input);
        if (!object(ack) || ack.ok !== true || Object.keys(ack).length !== 1) throw new Error();
      } catch {
        throw new Error('AXI converse acknowledgement not validated.');
      } finally {
        if (file) {
          try {
            await unlink(input);
          } catch {
            throw new Error('AXI private input could not be removed.');
          }
        }
      }
    },
    async read(message) {
      const marker = markerFor(message);
      if (!marker) return failed();
      await health();
      return correlate(await api(THREAD, JSON.stringify({ limit: LIMIT })), message, marker);
    },
  };
}
