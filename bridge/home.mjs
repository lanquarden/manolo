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
 * (origin or /v1, HTTP only over a protected network). No session or tool access.
 * Prompt guidance is not moderation. The proxy sees current text; its retention,
 * model safety and access controls must be evaluated separately before use.
 */
export function homeReceiver({ home, kind, key, revision, path, model, apiKey, baseUrl, permitted, probe = false, privateChat = false, fetchImpl = fetch }) {
  if (privateChat && (!probe || kind !== 'adult' || apiKey === 'disabled-no-model-access')) throw Error('Private receiver unavailable');
  const peer = endpoint({ home, kind, key, revision });
  if (![path, model, apiKey, baseUrl].every(x => typeof x === 'string' && x.trim()) ||
      path === ':memory:' || /^file:/i.test(path) || typeof fetchImpl !== 'function') throw Error('Invalid home configuration');
  const url = URL.parse(baseUrl);
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      !['/', '/v1', '/v1/'].includes(url.pathname)) throw Error('Invalid proxy URL');
  const target = `${url.origin}/v1/chat/completions`;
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
  const handlers = {
    permitted: (role, rev) => !closed && permitted?.(role, rev) === true,
    claim: id => insert.run(id).changes === 1,
    async answer({ text }) {
      if (probe && (!privateChat || text === 'Buenas Manolo')) {
        if (kind !== 'adult' || text !== 'Buenas Manolo') throw Error();
        return '¡Buenas! Prueba de WhatsApp recibida. — Manolo';
      }
      const complete = async () => {
        const response = await fetchImpl(target, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
          headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model, stream: false, max_tokens: 512, messages: [
            { role: 'system', content: system }, { role: 'user', content: text },
          ] }),
        });
        return readAnswer(response);
      };
      if (!privateChat) return complete();
      try {
        const answer = await complete();
        if (typeof answer === 'string' && answer.trim() && answer.length <= 4096) return answer;
      } catch { /* No retry, error detail or partial model output. */ }
      return 'Manolo: I couldn’t complete that reply. Please try again later.';
    },
  };
  return {
    async receive(envelope) {
      try { return await peer.receive(envelope, handlers); }
      catch { throw Error('Rejected bridge exchange'); }
    },
    close() {
      if (!closed) db.close();
      closed = true;
    },
  };
}
