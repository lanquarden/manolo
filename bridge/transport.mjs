import { createHmac, timingSafeEqual } from 'node:crypto';

// Application authentication in addition to a pinned, confidential channel.
// A different secret per home, independent of gateway sign-in and device keys.
export function endpoint({ home, kind, key, revision, now = Date.now }) {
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
    if (typeof body !== 'string' || body.length > 26000 || typeof mac !== 'string' || !/^[a-f0-9]{64}$/.test(mac) ||
        !timingSafeEqual(Buffer.from(mac, 'hex'), sign(direction, body))) fail();
    const [at, ...fields] = JSON.parse(body);
    if (!Number.isSafeInteger(at) || at > now() + 5000 || now() - at > maxAge) fail();
    return fields;
  }
  function validate({ requestId, conversation, sender, text, kind: role }) {
    if (role !== kind || ![requestId, conversation, sender].every(v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)) ||
        typeof text !== 'string' || !text.trim() || text.length > 4096) fail();
  }
  return {
    async send(message, exchange) {
      validate(message);
      const { requestId, conversation, sender, text } = message;
      const request = seal('in', [requestId, conversation, sender, text]);
      const expected = request.mac;
      const [reference, answer] = open('out', await exchange(request), 30000);
      if (reference !== expected || typeof answer !== 'string' || !answer.trim() || answer.length > 4096) fail();
      return answer;
    },
    async receive(envelope, { permitted, claim, answer }) {
      const [requestId, conversation, sender, text] = open('in', envelope, 30000);
      const reference = envelope.mac;
      const message = { requestId, conversation, sender, text, kind };
      validate(message);
      // claim must synchronously commit to home-local durable storage before any submission.
      if (permitted(kind, revision) !== true || claim(requestId) !== true) fail();
      const reply = await answer(message);
      if (permitted(kind, revision) !== true || typeof reply !== 'string' || !reply.trim() || reply.length > 4096) fail();
      return seal('out', [reference, reply]);
    },
  };
}
