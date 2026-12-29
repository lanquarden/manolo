import { modelInput, synthesize } from './media.mjs';
import { DatabaseSync } from 'node:sqlite';
import { endpoint } from './transport.mjs';

const guidance = {
  adult: 'Answer only the current question.',
  child: 'Give only child-safe, age-appropriate answers. Decline purchases, payments, meeting arrangements, calendar writes and requests to pass on personal details. Never solicit personal details or secrecy. For unsafe or sensitive topics recommend a trusted adult.',
  group: 'This is a shared household chat including minors. Give only child-safe general answers. Do not arrange meetings, purchases or payments. Do not request, infer or disclose personal information about anyone.',
};

async function readAnswer(response) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw Error();
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > 65536) throw Error();
    chunks.push(chunk);
  }
  const { choices } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!Array.isArray(choices) || choices.length !== 1) throw Error();
  const { finish_reason, message } = choices[0];
  if (finish_reason !== 'stop' || message.role !== 'assistant' || message.tool_calls || message.function_call) throw Error();
  return message.content; // endpoint validates nonblank text and length before release
}

/**
 * One private persistent database per home, retained across policy/key changes.
 * Claims never expire, even on failure; losing/restoring old storage risks replay.
 * Supply an independently maintained synchronous policy and trusted proxy URL
 * (origin or /v1, HTTP only over a protected network). Only the explicit
 * personalDM branch bypasses the proxy for a dedicated private session.
 * Prompt guidance is not moderation. The proxy sees current text; its retention,
 * model safety and access controls must be evaluated separately before use.
 */
export function homeReceiver({ home, kind, key, revision, path, model, apiKey, baseUrl, permitted, family = false, speech, probe = false, privateChat = false, personalDM, fetchImpl = fetch }) {
  if (personalDM !== undefined && (typeof personalDM !== 'function' || !privateChat || family)) throw Error('Invalid personal route');
  if (privateChat && (!probe || kind !== 'adult' || (!personalDM && apiKey === 'disabled-no-model-access'))) throw Error('Private receiver unavailable');
  if (family && (kind !== 'group' || probe || privateChat || apiKey === 'disabled-no-model-access')) throw Error('Invalid household');
  const peer = endpoint({ home, kind, key, revision, media: family });
  if (!(personalDM ? [path] : [path, model, apiKey, baseUrl]).every(x => typeof x === 'string' && x.trim()) ||
      path === ':memory:' || /^file:/i.test(path) || typeof fetchImpl !== 'function') throw Error('Invalid home configuration');
  const url = personalDM ? null : URL.parse(baseUrl);
  if (!personalDM && (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      !['/', '/v1', '/v1/'].includes(url.pathname))) throw Error('Invalid proxy URL');
  const target = url && `${url.origin}/v1/chat/completions`;
  const system = `${privateChat ? 'You are Manolo, a private WhatsApp assistant. Reply in the language of the current message. ' : ''}${guidance[kind]} Reply briefly in plain text. You have no tools, private history or ability to take actions. Never claim otherwise.`;
  const db = new DatabaseSync(path);
  let closed = false, insert;
  try {
    db.exec(`PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS bridge_claims (request_id TEXT PRIMARY KEY) WITHOUT ROWID;`);
    insert = db.prepare('INSERT INTO bridge_claims VALUES (?) ON CONFLICT(request_id) DO NOTHING');
  } catch (error) {
    db.close();
    throw error;
  }
  // Session keyed by the authenticated chat pseudonym. No transcript on disk.
  let session, expiry;
  const handlers = {
    permitted: (role, rev) => !closed && permitted?.(role, rev) === true,
    claim: id => insert.run(id).changes === 1,
    async answer(message) {
      const { text, conversation, attachment } = message;
      if (probe && (!privateChat || text === 'Buenas Manolo')) {
        if (kind !== 'adult' || text !== 'Buenas Manolo') throw Error();
        return '¡Buenas! Prueba de WhatsApp recibida. — Manolo';
      }
      // Exclusive branch: no proxy, error answer, fallback or second attempt.
      if (personalDM) return personalDM(message);
      const audio = { speech, fetchImpl, permitted: () => handlers.permitted(kind, revision) };
      const complete = async () => {
        const content = attachment ? await modelInput(attachment, audio) : text;
        if (!audio.permitted()) throw Error();
        const history = family && session?.id === conversation && session.until > Date.now() ? session.turns : [];
        const user = { role: 'user', content };
        const response = await fetchImpl(target, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
          headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model, stream: false, max_tokens: 512, messages: [
            { role: 'system', content: system }, ...history, user,
          ] }),
        });
        const answer = await readAnswer(response);
        if (family && !attachment && typeof answer === 'string' && answer.trim() && answer.length <= 4096 && answer !== '[NO_REPLY]' && audio.permitted()) {
          clearTimeout(expiry);
          expiry = setTimeout(() => { session = undefined; }, 300000).unref();
          session = { id: conversation, until: Date.now() + 300000, turns: [...history, user, { role: 'assistant', content: answer }].slice(-6) };
        }
        return answer;
      };
      if (!privateChat && !family) return complete();
      try {
        const answer = await complete();
        if (typeof answer === 'string' && answer.trim() && answer.length <= 4096) {
          if (attachment?.type === 'audio' && answer !== '[NO_REPLY]') {
            try { return await synthesize(answer, audio); } catch { return 'Voice synthesis unavailable. ' + answer.slice(0, 4000); }
          }
          return answer;
        }
      } catch { /* No retry, error detail or partial model output. */ }
      if (attachment) return 'I could not process this attachment. Check its format and length or send a smaller file.';
      return 'Manolo: I couldn’t complete that reply. Please try again later.';
    },
  };
  return {
    async receive(envelope) {
      try { return await peer.receive(envelope, handlers); }
      catch { throw Error('Rejected bridge exchange'); }
    },
    close() {
      clearTimeout(expiry);
      session = undefined;
      if (!closed) db.close();
      closed = true;
    },
  };
}
