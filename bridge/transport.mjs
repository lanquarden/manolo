import { createHmac, timingSafeEqual } from 'node:crypto';

// Application authentication in addition to a pinned, confidential channel.
// A different secret per home, independent of gateway sign-in and device keys.
export function endpoint({ home, kind, key, revision, media = false, now = Date.now }) {
  if (media && kind !== 'group') throw Error('Invalid media endpoint');
  const opaque = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(value);
  if (!opaque(home) || !opaque(revision) || !['adult','child','group'].includes(kind) ||
      !Buffer.isBuffer(key) || key.length !== 32) throw Error('Invalid endpoint');
  const fail = () => { throw Error('Rejected bridge exchange'); };
  const sign = (direction, body) => createHmac('sha256', key)
    .update(JSON.stringify(['bridge-v1', home, kind, revision, direction, body])).digest();
  function seal(direction, fields) {
    const body = JSON.stringify([now(), ...fields]);
    return { body, mac: sign(direction, body).toString('hex') };
  }
  function open(direction, envelope, maxAge) {
    const { body, mac } = envelope ?? {};
    if (typeof body !== 'string' || body.length > (media ? 5 * 1024 * 1024 : 26000) || typeof mac !== 'string' || !/^[a-f0-9]{64}$/.test(mac) ||
        !timingSafeEqual(Buffer.from(mac, 'hex'), sign(direction, body))) fail();
    const [at, ...fields] = JSON.parse(body);
    if (!Number.isSafeInteger(at) || at > now() + 5000 || now() - at > maxAge) fail();
    return fields;
  }
  function validate({ requestId, conversation, sender, text, kind: role }) {
    if (role !== kind || ![requestId, conversation, sender].every(v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)) ||
        typeof text !== 'string' || !text.trim() || text.length > 4096) fail();
  }
  function checkReply(value, attachment) {
    if (media && attachment?.type === 'audio' && typeof value?.voice === 'string' && value.voice.length <= 2000000) return;
    if (typeof value !== 'string' || !value.trim() || value.length > 4096) fail();
  }
  return {
    async send(message, exchange) {
      validate(message);
      const { requestId, conversation, sender, text } = message;
      if (message.attachment && !media) fail();
      const request = seal('in', [requestId, conversation, sender, text, ...(message.attachment ? [message.attachment] : [])]);
      const expected = request.mac;
      const [reference, answer] = open('out', await exchange(request), 30000);
      if (reference !== expected) fail();
      checkReply(answer, message.attachment);
      return answer;
    },
    async receive(envelope, { permitted, claim, answer }) {
      const fields = open('in', envelope, 30000);
      if (fields.length !== 4 && !(media && fields.length === 5)) fail();
      const [requestId, conversation, sender, text, attachment] = fields;
      const reference = envelope.mac;
      const message = { requestId, conversation, sender, text, kind, ...(attachment ? { attachment } : {}) };
      validate(message);
      // claim must synchronously commit to home-local durable storage before any submission.
      if (permitted(kind, revision) !== true || claim(requestId) !== true) fail();
      const reply = await answer(message);
      if (permitted(kind, revision) !== true) fail();
      checkReply(reply, attachment);
      return seal('out', [reference, reply]);
    },
  };
}
