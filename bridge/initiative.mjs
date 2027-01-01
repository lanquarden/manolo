// Authenticated receipts for the separate initiative protocol; not a bridge-v1 text answer.
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

export const outcomes = Object.freeze({
  'vpn.ok': 'The read-only VPN checks passed.',
  'vpn.down': 'The read-only VPN checks found a connection problem.',
  'vpn.unknown': 'The read-only VPN checks were inconclusive.',
});
export const opaque = (value) => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
export function check(value) {
  if (!value) throw Error('Initiative refused');
}
function exact(value, fields) {
  check(
    value &&
      Object.getPrototypeOf(value) === Object.prototype &&
      Object.keys(value).sort().join(',') === fields &&
      fields.split(',').every((f) => Object.hasOwn(value, f)),
  );
}
export function validate(delivery, home) {
  const ack = delivery?.phase === 'ack';
  exact(delivery, ack ? 'phase,refs' : 'code,phase,refs');
  const { refs, phase, code } = delivery;
  exact(refs, 'audience,binding,event,generation,home,initiative,thread');
  check(refs.home === home && Object.values(refs).every(opaque));
  check(ack || (phase === 'result' && typeof code === 'string' && Object.hasOwn(outcomes, code)));
}
export function initiativePeer({ home, key, now = Date.now }) {
  check(opaque(home) && Buffer.isBuffer(key) && key.length === 32);
  const secret = Buffer.from(key);
  const sign = (domain, body) =>
    createHmac('sha256', secret)
      .update(JSON.stringify(['initiative/v1', home, domain, body]))
      .digest();
  function seal(domain, data) {
    const body = JSON.stringify([now(), randomUUID(), data]);
    return { body, mac: sign(domain, body).toString('hex') };
  }
  function open(domain, envelope) {
    exact(envelope, 'body,mac');
    const { body, mac } = envelope;
    check(
      typeof body === 'string' &&
        body.length < 2048 &&
        typeof mac === 'string' &&
        /^[a-f0-9]{64}$/.test(mac) &&
        timingSafeEqual(sign(domain, body), Buffer.from(mac, 'hex')),
    );
    const [at, nonce, value] = JSON.parse(body);
    check(Number.isSafeInteger(at) && at <= now() + 5000 && now() - at <= 30000 && opaque(nonce));
    return value;
  }
  return {
    async send(delivery, exchange) {
      validate(delivery, home);
      const { phase } = delivery;
      const request = seal('delivery', delivery),
        reference = request.mac;
      const receipt = open('receipt', await exchange(request));
      exact(receipt, 'phase,reference,status');
      check(receipt.phase === phase && receipt.reference === reference && receipt.status === 'sent');
      return receipt.status;
    },
    async receive(envelope, release) {
      const delivery = open('delivery', envelope),
        reference = envelope.mac;
      validate(delivery, home);
      const { phase } = delivery;
      check((await release(delivery)) === 'sent');
      return seal('receipt', { reference, phase, status: 'sent' });
    },
  };
}
