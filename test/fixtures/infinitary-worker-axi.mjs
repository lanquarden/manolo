// Synthetic public captain AXI for the isolated Infinitary worker relay test.
// It uses only the disposable profile named by INFINITARY_DATA: no network,
// credentials, user profiles or production installs. It records each exact
// CLI call and keeps one tiny synthetic conversation thread there.
import { access, appendFile, mkdir, readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

const RELEASE = '0.8.20-alpha.208';
const PROTOCOL = '16.0.0';
const HEALTH = 'inf:app:healthcheck';
const CONVERSE = 'inf:converse';
const THREAD = 'inf:conversation:thread';
const LIMIT = 30;
const MARKER = /^([\s\S]+)\n\n\[manolo:([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\]$/;

const fail = message => {
  process.stderr.write(`${message}\n`);
  process.exit(1);
};
const profile = process.env.INFINITARY_DATA;
if (typeof profile !== 'string' || !isAbsolute(profile)) fail('Synthetic AXI requires an absolute profile');
const stub = join(profile, '.axi-worker-stub');
await mkdir(stub, { recursive: true, mode: 0o700 });
const callsPath = join(stub, 'calls.jsonl');
const roundsPath = join(stub, 'rounds.jsonl');
const allowReplyPath = join(stub, 'allow-reply');
const args = process.argv.slice(2);

async function readJsonl(path) {
  try {
    const raw = await readFile(path, 'utf8');
    return raw.trim() ? raw.trim().split('\n').map(line => JSON.parse(line)) : [];
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function record(entry) {
  await appendFile(callsPath, JSON.stringify({ argv: args, data: profile, cwd: process.cwd(), ...entry }) + '\n');
}
const output = (channel, value) => process.stdout.write(JSON.stringify({ channel, value }));

if (args[0] !== 'api' || args.at(-1) !== '--json') fail('Unexpected synthetic AXI invocation');
const channel = args[1];
if (channel === HEALTH) {
  if (args.length !== 3) fail('Unexpected synthetic healthcheck arguments');
  await record({ channel: HEALTH });
  output(HEALTH, { ok: true, platform: 'linux', version: RELEASE, protocolVersion: PROTOCOL,
    capabilities: ['connection'], changes: [] });
} else if (channel === CONVERSE) {
  if (args.length !== 5 || args[2] !== '--input' || !isAbsolute(args[3])) {
    fail('Unexpected synthetic converse arguments');
  }
  let inputs;
  try {
    inputs = JSON.parse(await readFile(args[3], 'utf8'));
  } catch {
    fail('Synthetic AXI input could not be read');
  }
  if (!Array.isArray(inputs) || inputs.length !== 1 || typeof inputs[0] !== 'string') {
    fail('Synthetic AXI input is not a one-item JSON list');
  }
  await record({ channel: CONVERSE, inputPath: args[3], inputs });
  const message = inputs[0];
  const match = MARKER.exec(message);
  if (!match || match[1] !== match[1].trim() || /\[manolo:/i.test(match[1])) {
    fail('Synthetic AXI message does not carry one exact marker suffix');
  }
  const rounds = await readJsonl(roundsPath);
  const at = rounds.length + 1;
  const round = {
    id: `round-${at}`, at, kind: 'message', through: 'command', you: message,
    reply: { text: `Synthetic stock reply ${at}: ${match[1]}`, words: 'SYNTHETIC_PRIVATE_WORDS' },
  };
  await appendFile(roundsPath, JSON.stringify(round) + '\n');
  output(CONVERSE, { ok: true });
} else if (channel === THREAD) {
  if (args.length !== 4) fail('Unexpected synthetic thread arguments');
  let query;
  try {
    query = JSON.parse(args[2]);
  } catch {
    fail('Synthetic AXI thread query is not JSON');
  }
  if (!query || typeof query !== 'object' || Array.isArray(query) ||
      Object.keys(query).length !== 1 || query.limit !== LIMIT) {
    fail('Synthetic AXI thread query must be exactly the newest 30 limit');
  }
  await record({ channel: THREAD, query });
  let replyReady = true;
  try {
    await access(allowReplyPath);
  } catch {
    replyReady = false;
  }
  const stored = await readJsonl(roundsPath);
  const newest = stored.slice().reverse();
  output(THREAD, {
    more: newest.length > LIMIT,
    rounds: newest.slice(0, LIMIT).map(round => ({
      ...round,
      reply: round.reply && { ...round.reply, eligibility: replyReady ? 'completed' : 'queued' },
    })),
  });
} else {
  fail('Unexpected synthetic AXI channel');
}
