import { createServer, request } from 'node:https';
import { checkServerIdentity } from 'node:tls';
import { once } from 'node:events';

const limit = 128 * 1024;
const budget = media => media ? 5 * 1024 * 1024 : limit;
const deadline = 30000;
const failure = () => Error('Bridge exchange failed');

function credentials({ ca, cert, key, peer }) {
  for (const value of [ca, cert, key]) {
    if (!(typeof value === 'string' || Buffer.isBuffer(value)) || !value.length) throw failure();
  }
  if (typeof peer !== 'string' || !peer.trim()) throw failure();
  return { ca, cert, key, rejectUnauthorized: true };
}

function encode(value, media) {
  const body = Buffer.from(JSON.stringify(value));
  if (body.length > budget(media)) throw failure();
  return body;
}

async function decode(message, media) {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(message.headers['content-type']) ||
      Number(message.headers['content-length']) > budget(media)) throw failure();
  const chunks = [];
  let size = 0;
  for await (const chunk of message.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > budget(media)) throw failure();
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

export async function listen({ tls, host, port, handle, media = false }) {
  try {
    const options = credentials(tls);
    const { peer } = tls;
    const server = createServer({ ...options, requestCert: true, handshakeTimeout: deadline }, async (req, res) => {
      res.setHeader('connection', 'close');
      if (!req.socket.authorized || req.socket.getPeerCertificate()?.subject?.CN !== peer) {
        return res.writeHead(403).end();
      }
      if (req.method !== 'POST' || req.url !== '/exchange') return res.writeHead(404).end();
      let envelope;
      try {
        envelope = await decode(req, media);
      } catch {
        return res.writeHead(400).end();
      }
      try {
        const body = encode(await handle(envelope), media);
        res.writeHead(200, { 'content-type': 'application/json' }).end(body);
      } catch {
        res.writeHead(500).end();
      }
    });
    server.maxRequestsPerSocket = 1;
    server.on('connection', socket => {
      const timer = setTimeout(() => socket.destroy(), media ? 90000 : deadline);
      socket.once('close', () => clearTimeout(timer));
    });
    server.listen({ host, port });
    await once(server, 'listening');
    return server;
  } catch {
    throw failure();
  }
}

export async function post({ tls, url, envelope, media = false }) {
  try {
    const target = new URL(url);
    if (target.protocol !== 'https:' || target.username || target.password || target.search || target.hash ||
        !['/', '/exchange'].includes(target.pathname)) throw failure();
    target.pathname = '/exchange';
    const body = encode(envelope, media);
    const options = credentials(tls);
    const { peer } = tls;
    // Never reuse a connection authenticated for another peer.
    const req = request(target, {
      ...options, agent: false, method: 'POST', signal: AbortSignal.timeout(media ? 90000 : deadline),
      headers: { 'content-type': 'application/json', 'content-length': body.length },
      checkServerIdentity(host, cert) {
        return checkServerIdentity(host, cert) || (cert.subject?.CN === peer ? undefined : failure());
      },
    });
    // Abort can also emit a request error after headers; decode observes the aborted body.
    req.on('error', () => {});
    const response = once(req, 'response');
    req.end(body);
    const [res] = await response;
    try {
      if (res.statusCode !== 200) throw failure();
      return await decode(res, media);
    } finally {
      res.destroy();
    }
  } catch {
    throw failure();
  }
}
