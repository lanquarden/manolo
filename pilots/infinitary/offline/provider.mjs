// Deterministic test endpoint for the home Pi fixture and the paired worker's Custom API.
// This does not start Infinitary, mint accounts, or call any other endpoint.
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const MODEL = 'pilot207-deterministic';
const HOST = '127.0.0.1';
const PORT = 18707;
const MAX_BYTES = 2_000_000;
export const MARKER = 'PILOT207 project proof';
export const CARD = 'Pilot 207: choose the export format';
const QUICK = 'PILOT207 quick question';
const TITLE = 'Pilot 207 project proof';
const FILE = 'PILOT207.txt';
const WITNESS = 'pilot207-project-witness-6f43';
const CHECK_TOKEN = 'FIRSTMATE_CUSTOM_API_OK';
const readText = (message) => typeof message?.content === 'string'
  ? message.content : (message?.content ?? []).map(({ text }) => text ?? '').join('\n');

const CAPTAIN_FRAME = 'FIRSTMATE_OP: v1 user captain: ';
const BRIDGE_SUFFIX = /\n\n\[bridge207:[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\](?![\s\S])/;
const ROUTE = /^PILOT207 quick question \[route207:(dm-a|dm-b|family):([a-z0-9][a-z0-9-]{0,31})\]: What is 2 \+ 2\?(?![\s\S])/;
const ANSWER_RETRY = `FIRSTMATE_OP: v1 wake agent: [fm-op] Nothing took effect after the captain's message, so they have no answer yet. Their words, verbatim: `;

function framedSegments(message) {
  // Stock Pi can cut the captain's words into their own text block.
  const content = message?.content;
  const framed = typeof content === 'string' ? content
    : (content ?? []).map((part) => part?.type === 'text' ? part.text : '').join('');
  const [lead, ...segments] = framed.split('\u2063');
  return lead === '' ? segments.map((segment, i) => i === segments.length - 1 ? segment : segment.replace(/\n\n$/, '')) : [];
}

function captainReply(segments, schedule) {
  const captains = segments.filter((segment) => segment.startsWith(CAPTAIN_FRAME));
  if (captains.length !== 1) return;
  // Stock AXI adds a fixed host note after the captain's typed words.
  let words = captains[0].slice(CAPTAIN_FRAME.length)
    .replace(/^\[user\]\n/, '').replace(/\n\n\(Sent from infinitary-axi\.\)(?![\s\S])/, '');
  if (words.startsWith('\u2064') && words.endsWith('\u2064')) words = words.slice(1, -1);
  const marker = BRIDGE_SUFFIX.exec(words);
  if (!marker) return;
  const prompt = words.slice(0, marker.index);
  const route = ROUTE.exec(prompt);
  if (route) return { words, stage: 'route', text: `PILOT207 reply ${route[1]} ${route[2]}` };
  if (schedule?.prompt === prompt) return { words, stage: 'schedule', text: schedule.text };
}

function scheduledFixture(home, mask) {
  if (home === undefined && mask === undefined) return;
  if (home === 'family' && mask === undefined)
    return { prompt: 'PILOT207 weekends', text: 'PILOT207 request availability' };
  if ((home === 'dm-a' || home === 'dm-b') && typeof mask === 'string' && /^[01]{4}(?![\s\S])/.test(mask))
    return { prompt: `PILOT207 availability ${home}`, text: `PILOT207 free ${home} ${mask}` };
  throw new Error('Invalid scheduling fixture configuration');
}

function plan({ messages, tools = [] }, schedule) {
  const names = new Set(tools.map((tool) => tool.function?.name));
  const call = (name, args, stage) => {
    if (!names.has(name)) throw new Error(`expected advertised tool: ${name}`);
    return { stage, name, args };
  };
  const quote = (arg) => "'" + arg.replaceAll("'", "'\"'\"'") + "'";
  const card = (verb, args, stage) => names.has('emit_card')
    ? call('emit_card', args, stage)
    : call('bash', { command: `infinitary-card-axi ${verb} --input ${quote(JSON.stringify(args))}` }, stage);
  const userIndex = messages.findLastIndex(({ role }) => role === 'user');
  const user = readText(messages[userIndex]);
  const after = messages.slice(userIndex + 1);
  const replyTo = (name) => after.flatMap((m) => m.tool_calls ?? []).find((c) => c.function?.name === name);
  const resultFor = (id) => after.find((m) => m.role === 'tool' && m.tool_call_id === id);
  const instructions = messages.filter((m) => ['system', 'developer'].includes(m.role)).map(readText).join('\n');
  if (instructions.includes('This is a synthetic API connection check.') && names.has('firstmate_echo')) {
    const echo = replyTo('firstmate_echo');
    if (!echo) return call('firstmate_echo', { text: CHECK_TOKEN }, 'check-tool');
    if (readText(resultFor(echo.id)).trim() !== CHECK_TOKEN)
      throw new Error('expected matching synthetic echo result');
    return { stage: 'check-reply', text: CHECK_TOKEN };
  }
  if (instructions.includes('You sort one piece of software work') || user.startsWith('You sort one piece of software work'))
    return { stage: 'classifier', text: 'research' };

  if (userIndex !== -1 && after.length === 0) {
    const segments = framedSegments(messages[userIndex]);
    const reply = captainReply(segments, schedule);
    if (reply) return reply;

    // Stock retries when a plain reply did not also show a card. Leave the
    // public reply intact: only close that exact retry silently, never answer a wake.
    const active = segments.filter((segment) => !segment.startsWith('FIRSTMATE_OP: v1 context: '));
    if (active.length === 1 && active[0].startsWith(ANSWER_RETRY) && userIndex >= 2 &&
        messages[userIndex - 1].role === 'assistant' && messages[userIndex - 2].role === 'user') {
      const previous = captainReply(framedSegments(messages[userIndex - 2]), schedule);
      if (previous && readText(messages[userIndex - 1]) === previous.text &&
          active[0].startsWith(`${ANSWER_RETRY}"${previous.words.replaceAll('\n\n', ' ')}".`))
        return { stage: `${previous.stage}-retry`, text: '' };
    }
  }

  if (names.has('spawn_crewmate')) {
    // Only the current captain segment, not a quoted marker in a wake or context.
    const captain = user.split('\u2063')
      .filter((segment) => segment.startsWith('FIRSTMATE_OP: v1 user captain: '))
      .join('\n').replaceAll('\u2064', '');
    if (after.length === 0 && captain.includes(QUICK))
      return call('emit_card', { title: 'Pilot 207 quick answer', body: '<p>Four.</p>' }, 'quick');
    const continuation = captain.match(/PILOT207 native continuation \[native207:([0-9a-f-]{36})\]/)?.[1];
    if (continuation) {
      const sawQuick = messages.slice(0, userIndex).some((m) => m.role === 'user' &&
        readText(m).includes(QUICK) && readText(m).includes(`[bridge207:${continuation}]`));
      const text = sawQuick ? 'The earlier question was 2 + 2. Four.' : 'The earlier tagged question was not in the model history.';
      if (after.length === 0) return call('emit_card', {
        title: 'Pilot 207 native follow-up', body: `<p>${text}</p>`,
      }, sawQuick ? 'native-with-history' : 'native-no-history');
      return { stage: 'native-finish', text };
    }
    if (after.length === 0 && captain.includes(MARKER)) {
      const repo = captain.match(/PILOT207 project proof repo=([0-9a-f]{8})\b/)?.[1];
      if (!repo) throw new Error('expected adopted repo id in the pilot prompt');
      return call('spawn_crewmate', {
        title: TITLE, repo_id: repo,
        goal: `Read ${FILE} in this project and ask which export format to use.`,
        user_words: `${MARKER} repo=${repo}`,
        constraints: [{ kind: 'read-only' }],
      }, 'delegate');
    }
  } else if (instructions.includes('You are a crewmate') || names.has('read')) {
    if (user.includes(`The captain chose`) && user.includes(CARD))
      return { stage: 'choice-received', text: 'Choice received. No export was run.' };
    if (after.length === 0 && user.split('\u2063').some((segment) =>
      !segment.startsWith('FIRSTMATE_OP: v1 context: ') &&
      segment.split(/\r?\n/).some((line) => /^PILOT207 project proof repo=[0-9a-f]{8}$/.test(line.trim()))))
      return call('read', { path: FILE }, 'read');
    const read = replyTo('read');
    if (read && !replyTo('emit_card') && !replyTo('bash')) {
      if (!readText(resultFor(read.id)).split(/\r?\n/).some((line) => line.trim() === WITNESS))
        throw new Error('project witness missing in read result; refusing to emit decision');
      return card('emit', {
        title: CARD,
        body: `<p>Read the project's fixture file. It contains ${WITNESS}. Choose a format; no export runs in this test.</p>`,
        asking: true, answering: true,
        actions: [{ id: 'csv', label: 'Use CSV', default: true }, { id: 'json', label: 'Use JSON' }],
      }, 'decision');
    }
  }
  return { stage: 'idle', text: 'Pilot fixture: no further action.' };
}

export function startProvider({ port = PORT, log = console.log, decisionPauseMs = 0, scheduleHome, freeMask } = {}) {
  if (!Number.isInteger(decisionPauseMs) || decisionPauseMs < 0 || decisionPauseMs > 120_000)
    throw new Error('Decision pause must be 0–120000 milliseconds');
  const schedule = scheduledFixture(scheduleHome, freeMask);
  let requests = 0;
  // The host is not configurable, even for an imported fixture.
  return createServer({ headersTimeout: 5_000, requestTimeout: 10_000 }, async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        data: [{ id: MODEL, context_length: 65536, max_output_tokens: 4096 }],
      }));
      return;
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    const sequence = ++requests;
    try {
      const parts = [];
      let size = 0;
      for await (const part of req) {
        size += part.length;
        if (size > MAX_BYTES) throw new Error('request too large');
        parts.push(part);
      }
      let raw = Buffer.concat(parts);
      if (req.headers['content-encoding'] === 'zstd') {
        const { zstdDecompressSync } = await import('node:zlib');
        raw = zstdDecompressSync(raw, { maxOutputLength: MAX_BYTES });
      } else if (req.headers['content-encoding']) throw new Error('unsupported encoding');
      const request = JSON.parse(raw);
      if (request.model !== MODEL || request.stream !== true || !Array.isArray(request.messages))
        throw new Error('expected fixture model, streaming and messages');
      const { stage, name, args, text } = plan(request, schedule);
      if (stage === 'decision' && decisionPauseMs > 0) {
        // Give the pilot time to stop the app or cut the worker route before the decision.
        log(`${sequence} ${MODEL} before-decision`);
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, decisionPauseMs);
          res.once('close', () => { clearTimeout(timer); resolve(); });
        });
        if (res.destroyed) {
          log(`${sequence} ${MODEL} cancelled-before-decision`);
          return;
        }
      }
      log(`${sequence} ${MODEL} ${stage}${name ? ` ${name}` : ''}`);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      const base = { id: `chatcmpl-pilot-${sequence}`, object: 'chat.completion.chunk', created: 1, model: MODEL };
      const chunk = (delta, finish_reason = null, extra = {}) =>
        res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }], ...extra })}\n\n`);
      chunk({ role: 'assistant' });
      if (name) {
        const tool = { index: 0, id: `call_${randomUUID().replaceAll('-', '')}`, type: 'function' };
        chunk({ tool_calls: [{ ...tool, function: { name, arguments: '' } }] });
        chunk({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] });
      } else chunk({ content: text });
      chunk({}, name ? 'tool_calls' : 'stop', {
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
      });
      res.end('data: [DONE]\n\n');
    } catch (error) {
      log(`${sequence} rejected (${error instanceof SyntaxError ? 'invalid JSON' : 'unexpected fixture input'})`);
      if (!res.destroyed && !res.headersSent) res.writeHead(400, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ error: { message: 'Unexpected Pilot 207 fixture input' } }));
    }
  }).listen(port, HOST);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startProvider({
    decisionPauseMs: Number(process.env.PILOT207_DECISION_PAUSE_MS ?? 0),
    scheduleHome: process.env.PILOT207_SCHEDULE_HOME,
    freeMask: process.env.PILOT207_FREE_MASK,
  })
    .once('listening', () => console.log(`Pilot fixture listening on ${HOST}:${PORT}`));
}
