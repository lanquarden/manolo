import { createHash, X509Certificate } from 'node:crypto';
import { request } from 'node:https';
import { checkServerIdentity } from 'node:tls';
import { once } from 'node:events';
import { check, pin } from './protocol.mjs';

export const hash = (data) => createHash('sha256').update(data).digest('hex');
export const keyPin = (cert) =>
  hash(new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' }));
export async function jsonBody(message, limit = 16384) {
  check(
    /^application\/json(?:;\s*charset=utf-8)?$/i.test(message.headers['content-type']) &&
      !message.headers['content-encoding'] &&
      !(Number(message.headers['content-length']) > limit),
  );
  let length = 0;
  const chunks = [];
  for await (const chunk of message) {
    length += chunk.length;
    check(length <= limit);
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}
// Fresh direct TLS only. No global pool, proxy, cookies, redirect handling or retries.
export async function exchange({
  url,
  ca,
  serverPin,
  cert,
  key,
  frame,
  token,
  health = false,
  guard,
  dispatch,
}) {
  try {
    const u = new URL(url);
    check(
      u.protocol === 'https:' && !u.username && !u.password && !u.search && !u.hash && ca && pin(serverPin),
    );
    const body = frame && Buffer.from(JSON.stringify(frame));
    const headers = body
      ? { 'content-type': 'application/json', 'content-length': body.length }
      : { authorization: `Bearer ${token}`, accept: 'application/json' };
    const req = request(u, {
      ca,
      cert,
      key,
      agent: false,
      method: body ? 'POST' : 'GET',
      headers,
      signal: AbortSignal.timeout(body ? 12000 : 4500),
      minVersion: 'TLSv1.3',
      rejectUnauthorized: true,
      checkServerIdentity(host, peer) {
        try {
          check(!checkServerIdentity(host, peer) && keyPin(peer.raw) === serverPin);
          guard?.();
        } catch {
          return Error('Status unavailable');
        }
      },
    });
    req.on('error', () => {});
    const response = once(req, 'response');
    // Do not queue bearer headers on an unauthenticated socket. Check the
    // durable fence again immediately before the first application write.
    req.once('socket', (socket) =>
      socket.once('secureConnect', () => {
        try {
          check(socket.authorized && keyPin(socket.getPeerCertificate().raw) === serverPin);
          guard?.();
          dispatch?.();
          req.end(body);
        } catch {
          req.destroy(Error('Status unavailable'));
        }
      }),
    );
    const [res] = await response;
    try {
      if (health) return res.statusCode === 204;
      if (body && res.statusCode === 403) return { status: 'denied' };
      check(res.statusCode === 200);
      return await jsonBody(res, body ? 16384 : 65536);
    } finally {
      res.destroy();
    }
  } catch {
    throw Error('Status unavailable');
  }
}
