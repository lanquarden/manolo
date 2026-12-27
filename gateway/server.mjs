import { whatsappRouter } from './whatsapp.mjs';
import { overview } from './overview.mjs';
import http from 'node:http';
import { createHmac, randomBytes } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { bootstrap, guard } from './browser.mjs';

const COOKIE = '__Host-manolo';
const flags = '; Path=/; Secure; HttpOnly; SameSite=Lax';
const signOut = /^\/(?:_pi-roam|_p4)\/sign-out$/;
const tokenFormat = /^[\w.-]{1,2048}$/;
const fail = status => { throw Object.assign(new Error(), { status }); };
const mac = (home, ...parts) => createHmac('sha256', home.secret)
  .update(JSON.stringify([home.subject, home.upstream, ...parts])).digest('base64url');

function configure(homes) {
  const map = new Map(), upstreams = new Set(), keys = new Set();
  if (!Array.isArray(homes) || !homes.length) throw Error('Expected homes');
  for (const { subject, upstream, secret, label, adminId } of homes) {
    const url = new URL(upstream);
    if (typeof subject !== 'string' || !/^[!-~]{1,255}$/.test(subject) ||
        typeof secret !== 'string' || !/^[!-~]{32,}$/.test(secret) ||
        url.protocol !== 'http:' || ![url.origin, url.origin + '/'].includes(upstream) ||
        map.has(subject) || upstreams.has(url.origin) || keys.has(secret)) throw Error('Invalid or ambiguous home');
    if (label !== undefined && (typeof label !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9 _-]{0,39}$/.test(label))) throw Error('Invalid assistant label');
    map.set(subject, { subject, secret, label, adminId, requests: 0, errors: 0, upstream: url.origin });
    upstreams.add(url.origin);
    keys.add(secret);
  }
  return map;
}

function pathOf(target) {
  const raw = target.split('?')[0];
  let path;
  try { path = decodeURIComponent(raw); } catch { fail(400); }
  if (!path.startsWith('/') || /[\\%?#\x00-\x1f]|\/\/|(?:^|\/)\.{1,2}(?:\/|$)/.test(path)) fail(400);
  return path;
}

function headersFor(req, home, host) {
  const headers = { host, 'x-forwarded-proto': 'https', 'x-manolo-key': home.secret };
  for (const key of ['origin', 'accept', 'content-type', 'content-length', 'range', 'authorization']) {
    if (req.headers[key] !== undefined) headers[key] = req.headers[key];
  }
  return headers;
}

function copyHeaders(up, res) {
  for (const key of ['content-type', 'content-disposition', 'content-range', 'accept-ranges',
    'content-security-policy', 'x-content-type-options', 'permissions-policy']) {
    if (up.headers[key]) res.setHeader(key, up.headers[key]);
  }
  const location = up.headers.location;
  if (/^\/(?![\\/])/.test(location)) res.setHeader('location', location);
}

function landing(res, delegated) {
  const nonce = randomBytes(18).toString('base64');
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`,
  });
  res.end(`<!doctype html><title>Manolo</title><body>Signing in…<script nonce="${nonce}">(${bootstrap})(${Boolean(delegated)});</script>`);
}

// Enroll each destination independently. This digest also pins the verified
// actor to that particular home: changing the admin never inherits a grant.
export const adminBinding = (home, actor) => createHmac('sha256', home.secret)
  .update(JSON.stringify(['manolo-admin-v1', home.subject, actor, home.adminId])).digest('hex');

async function mint(home, host, delegated) {
  const response = await new Promise((resolve, reject) => {
    http.request(home.upstream + (delegated ? '/__manolo/admin-session' : '/__manolo/session'), {
      method: 'POST', signal: AbortSignal.timeout(15000),
      headers: { host, 'x-forwarded-proto': 'https', 'x-manolo-key': home.secret,
        ...(delegated ? { 'x-manolo-binding': delegated } : {}) },
    }, resolve).on('error', reject).end();
  });
  let body = '';
  for await (const chunk of response) {
    body += chunk;
    if (body.length > 8192) fail(502);
  }
  if (delegated && response.statusCode === 403) fail(403);
  if (response.statusCode !== 200) fail(502);
  const { token } = JSON.parse(body);
  if (typeof token !== 'string' || !tokenFormat.test(token)) fail(502);
  return token;
}

export function createGateway({ origin, clientId, homes, adminSubject, whatsappSubject, whatsappFixtures, whatsappControl, jwks = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs')) }) {
  const { host, protocol, origin: canonical } = new URL(origin);
  if (protocol !== 'https:' || canonical !== origin || typeof clientId !== 'string' || !clientId.trim()) throw Error('Invalid origin or client ID');
  const configured = configure(homes);
  const destinations = new Map();
  for (const home of configured.values()) {
    if (home.adminId === undefined) continue;
    if (typeof home.adminId !== 'string' || !/^[a-z][a-z0-9-]{0,30}[a-z0-9]$/.test(home.adminId)) throw Error('Invalid admin ID');
    const address = `${home.adminId}.admin.${host}`;
    if (destinations.has(address)) throw Error('Duplicate admin ID');
    destinations.set(address, home);
    if (configured.has(adminSubject) && home.subject !== adminSubject) home.adminHost = address;
  }
  // Test harness only: no environment switch, network ingress or live credentials.
  if (whatsappControl && (whatsappFixtures || !whatsappSubject || typeof whatsappControl !== 'function')) throw Error('Invalid WhatsApp controls');
  const whatsapp = whatsappControl ? { pair: () => whatsappControl({ op: 'qr' }) }
    : whatsappFixtures && whatsappRouter(whatsappFixtures, subject => configured.has(subject));
  // A separate operator may only confirm a preapproved destination, never select another home.
  const scoped = whatsappSubject !== undefined;
  if (scoped && (!configured.has(whatsappSubject) || whatsappSubject === adminSubject)) throw Error('Invalid WhatsApp operator');
  const operator = scoped ? whatsappSubject : adminSubject;
  const approved = new Map();
  for (const { account, chat, home } of whatsappFixtures?.approvedRoutes ?? []) {
    const key = JSON.stringify([account, chat]);
    if (!account || !chat || !home || [account, chat, home].some(s => typeof s !== 'string' || s.includes('*')) || approved.has(key)) {
      throw Error('Invalid WhatsApp approval');
    }
    approved.set(key, home);
  }
  const destination = row => approved.get(JSON.stringify([row.account, row.chat]));
  const started = new Date().toISOString();
  const links = new Set();
  const signingOut = new Set();
  function disconnect(match) {
    for (const link of links) if (match(link)) link.socket.destroy();
  }

  async function authenticate(req, ws = false) {
    const h = req.headers;
    const target = destinations.get(h.host);
    if (req.headersDistinct.host?.length !== 1 || (h.host !== host && !target?.adminHost)) fail(403);
    const expectedOrigin = target ? `https://${target.adminHost}` : origin;
    if (['GET', 'HEAD'].includes(req.method) && (h['transfer-encoding'] || Number(h['content-length'] ?? 0))) fail(400);
    if ((ws || !['GET', 'HEAD'].includes(req.method) || h.origin !== undefined) && h.origin !== expectedOrigin) fail(403);
    if (h['sec-fetch-dest'] === 'serviceworker' || h['service-worker'] !== undefined) fail(403);
    if (h['sec-fetch-site'] && !['same-origin', 'none'].includes(h['sec-fetch-site']) &&
        !(req.method === 'GET' && h['sec-fetch-dest'] === 'document')) fail(403);
    const tokens = req.headersDistinct['x-envoy-oidc-id-token'];
    if (tokens?.length !== 1) fail(401);
    const { payload } = await jwtVerify(tokens[0], jwks, {
      issuer: ['https://accounts.google.com', 'accounts.google.com'], audience: clientId,
      algorithms: ['RS256'], requiredClaims: ['sub', 'exp'],
    }).catch(() => fail(401));
    if (payload.email_verified !== true || (payload.azp !== undefined && payload.azp !== clientId) ||
        (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== clientId)) fail(401);
    // Let a person obtain their own verified subject for operator enrollment.
    // No home lookup, account roster, forwarded token or native session here.
    if (!target && !ws && req.method === 'GET' && req.url === '/__manolo/identity') return { identity: payload.sub };
    const actor = payload.sub;
    if (target && (actor !== adminSubject || !configured.has(actor) || !configured.has(target.subject))) fail(403);
    const home = target ?? configured.get(actor);
    const delegated = target && adminBinding(target, actor);
    const bind = (...parts) => delegated ? mac(home, 'admin', delegated, h.host, ...parts) : mac(home, ...parts);
    const cookie = (h.cookie ?? '').split(/;\s*/).find(value => value.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1);
    const [binding] = cookie?.split('.') ?? [];
    const valid = home && binding && cookie === `${binding}.${bind('cookie', binding)}`;
    if (cookie && !valid) disconnect(link => link.cookie === cookie);
    if (!home) fail(403);
    const accepts = token => valid && tokenFormat.test(token) && bind('token', token) === binding;
    return { home, actor, delegated, bind, cookie, binding: valid ? binding : null, accepts, expires: payload.exp * 1000 };
  }

  async function serve(req, res) {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('cross-origin-resource-policy', 'same-origin');
    if (req.method === 'GET' && req.url === '/healthz') return res.end('ok\n');
    const { identity, home, actor, delegated, bind, cookie, binding, accepts, expires } = await authenticate(req);
    if (identity !== undefined) {
      res.writeHead(200, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; frame-ancestors 'none'" });
      return res.end(JSON.stringify({ subject: identity }));
    }
    const path = pathOf(req.url);
    if (!delegated && whatsapp && req.url === '/__manolo/admin/whatsapp/pair') {
      if (home.subject !== operator) return res.writeHead(403).end();
      if (req.method !== 'POST') fail(405);
      if (req.headers['x-manolo-pair'] !== '1' || req.headers['transfer-encoding'] ||
          Number(req.headers['content-length'] ?? 0) !== 0) fail(400);
      if (!whatsapp.pair) fail(409);
      const result = await whatsapp.pair();
      if (expires <= Date.now() || !configured.has(home.subject)) fail(403);
      if (result.status !== 200) return res.writeHead(result.status).end();
      res.writeHead(200, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; frame-ancestors 'none'" });
      return res.end(JSON.stringify({ rows: result.rows, displayMs: result.displayMs }));
    }
    if (!delegated && whatsapp && req.url === '/__manolo/admin/whatsapp') {
      if (home.subject !== operator) return res.writeHead(403).end();
      if (req.method === 'GET') {
        const snapshot = whatsappControl ? await whatsappControl({ op: 'review' }) : whatsapp.review();
        if (expires <= Date.now() || !configured.has(actor)) fail(403);
        res.writeHead(200, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
        if (scoped && !whatsappControl) {
          snapshot.routes = snapshot.routes.flatMap(row => {
            const allowed = destination(row);
            if (!allowed || (row.home && row.home !== allowed) || !snapshot.homes.includes(allowed)) return [];
            return [{ ...row, allowed }];
          });
          snapshot.homes = [];
        }
        return res.end(JSON.stringify(snapshot));
      }
      if (req.method !== 'POST') fail(405);
      if (req.headers['content-type'] !== 'application/json') fail(415);
      let raw = '';
      for await (const chunk of req.setEncoding('utf8')) {
        raw += chunk;
        if (raw.length > 24576) fail(413);
      }
      let input;
      try { input = JSON.parse(raw); } catch { fail(400); }
      if (expires <= Date.now() || !configured.has(home.subject)) fail(403);
      if (whatsappControl) {
        if (!input || Object.keys(input).length !== 2 || !['pair','unpair'].includes(input.action) ||
            typeof input.handle !== 'string' || !/^[a-f0-9]{64}$/.test(input.handle)) fail(400);
        const result = await whatsappControl({ op: 'change', input, expires: Math.min(expires, Date.now() + 5000) });
        return res.writeHead(result.changed === true ? 204 : 409).end();
      }
      if (scoped) {
        const allowed = input && destination(input);
        if (typeof input?.account !== "string" || typeof input?.chat !== "string" || !allowed || !['assign', 'unpair'].includes(input.action) ||
            (input.action === 'assign' ? input.home !== allowed : input.home !== null)) fail(403);
        const row = whatsapp.review().routes.find(r => r.account === input.account && r.chat === input.chat);
        if (!row || (row.home && row.home !== allowed)) fail(403);
        input.instructions = 'Use the approved home policy for this conversation.';
      }
      return res.writeHead(await whatsapp.change(input, () => expires > Date.now() && configured.has(home.subject))).end();
    }
    const pairingPage = scoped && whatsapp && req.url === '/__manolo/whatsapp';
    if (!delegated && (pairingPage || req.url === '/__manolo/admin')) {
      // A denied dashboard visit must not clear a regular owner's Roam storage.
      if (home.subject !== (pairingPage ? operator : adminSubject)) return res.writeHead(403).end();
      if (req.method !== 'GET') fail(405);
      const homes = pairingPage ? [] : [...configured.values()];
      const { nonce, html } = await overview(homes, started, !!whatsapp && (!scoped || !!pairingPage), !!pairingPage);
      if (expires <= Date.now() || !configured.has(actor) || homes.some(item => !configured.has(item.subject))) fail(403);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'x-content-type-options': 'nosniff',
        'content-security-policy': `default-src 'none'; ${whatsapp ? "connect-src 'self'; " : ''}style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'` });
      return res.end(html);
    }
    // Let Roam finish reading the sign-out response before clearing storage.
    // Otherwise Chromium can terminate the page before it follows `leave`.
    if (req.url === '/__manolo/logout' && req.method === 'GET') {
      const nonce = randomBytes(18).toString('base64');
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'`,
      });
      return res.end(`<!doctype html><title>Signing out</title><script nonce="${nonce}">
        try { sessionStorage.clear(); localStorage.clear(); } finally { location.replace('/oauth2/logout'); }
      </script>`);
    }
    if (req.url === '/__manolo/bootstrap' && req.method === 'POST' && req.headers['x-manolo-bootstrap'] === '1') {
      const token = await mint(home, req.headers.host, delegated);
      if (!configured.has(actor) || !configured.has(home.subject) || expires <= Date.now()) fail(403);
      const id = bind('token', token);
      disconnect(link => link.cookie === cookie);
      res.writeHead(200, { 'content-type': 'application/json',
        'set-cookie': `${COOKIE}=${id}.${bind('cookie', id)}${flags}` });
      return res.end(JSON.stringify({ token, binding: id }));
    }
    if (req.url === '/__manolo/check' && req.method === 'POST') {
      if (!binding || req.headers['x-manolo-binding'] !== binding) fail(401);
      return res.writeHead(204).end();
    }
    if (req.url === '/__manolo/start' && req.method === 'GET') return landing(res, delegated);
    if (/^\/(?:__manolo|oauth2|sw\.js|_(?:pi-roam|p4)\/sign-in)(?:\/|$)/i.test(path)) fail(404);
    const document = req.method === 'GET' && (path === '/' || req.headers['sec-fetch-dest'] === 'document');
    if (document && (!binding || path === '/' && !req.url.includes('?'))) {
      if (!binding) return landing(res, delegated);
      return res.writeHead(302, { location: '/?app=pi.coding.app' }).end();
    }
    const auth = req.headers.authorization;
    // Chord reconnects as soon as the server ends the native session. A 401
    // makes Roam reload over its own logout navigation. Reject the probe
    // without initiating a reload until the sign-out response has landed.
    const probe = /^\/(?:_pi-roam|_p4)\/signed-in$/.test(path);
    if (probe && (!binding || signingOut.has(binding))) fail(403);
    if (auth !== undefined && (!auth.startsWith('Bearer ') || !accepts(auth.slice(7)))) fail(401);
    if (!binding) fail(401);
    const logout = signOut.test(path) && req.method === 'POST';
    if (logout && !auth) fail(401);
    if (logout) {
      signingOut.add(binding);
      res.once('close', () => {
        // Cover requests already on the wire with the old cookie.
        setTimeout(() => signingOut.delete(binding), 5000).unref();
      });
    }
    res.once('finish', () => {
      home.requests++;
      if (res.statusCode >= 500) home.errors++;
    });
    const proxy = http.request(home.upstream + req.url, { method: req.method, headers: headersFor(req, home, req.headers.host) });
    res.on('close', () => proxy.destroy());
    const up = await new Promise((resolve, reject) => {
      proxy.on('response', resolve).on('error', reject).setTimeout(60000, () => proxy.destroy(new Error()));
      req.pipe(proxy);
    });
    up.on('error', () => res.destroy());
    if (probe && signingOut.has(binding)) {
      up.resume();
      fail(403);
    }
    if (logout && (up.statusCode === 401 || up.statusCode < 300)) {
      up.resume();
      disconnect(link => link.cookie === cookie);
      res.writeHead(200, { 'content-type': 'application/json',
        'set-cookie': `${COOKIE}=; Max-Age=0${flags}` });
      return res.end(JSON.stringify({ leave: '/__manolo/logout' }));
    }
    copyHeaders(up, res);
    if (document && up.statusCode === 200 && up.headers['content-type']?.startsWith('text/html')) {
      let html = '';
      up.setEncoding('utf8');
      for await (const chunk of up) {
        html += chunk;
        if (html.length > 2_000_000) fail(502);
      }
      const first = /<script nonce="[^"]+">/;
      if (!html.includes('<title>Pi Roam</title>') || !first.test(html)) fail(502);
      const mode = delegated ? 'co-owner' : actor === adminSubject ? 'administrator' : '';
      return res.end(html.replace(first, tag => `${tag}(${guard})(${JSON.stringify(binding)},${JSON.stringify(mode)});\n`));
    }
    res.writeHead(up.statusCode);
    up.pipe(res);
  }

  async function upgrade(req, socket, head) {
    if (req.method !== 'GET' || req.url !== '/chord' || req.headers.upgrade?.toLowerCase() !== 'websocket' ||
        req.headers['content-length'] || req.headers['transfer-encoding']) fail(400);
    const { home, actor, cookie, accepts, expires } = await authenticate(req, true);
    const protocols = req.headers['sec-websocket-protocol'];
    const token = /^pi-roam,\s*pi\.token\.([\w.-]+)$/.exec(protocols)?.[1];
    if (!token || !accepts(token)) fail(401);
    const headers = headersFor(req, home, req.headers.host);
    Object.assign(headers, { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-protocol': protocols,
      'sec-websocket-key': req.headers['sec-websocket-key'], 'sec-websocket-version': '13' });
    if (socket.destroyed || !configured.has(actor) || !configured.has(home.subject) || expires <= Date.now()) fail(403);
    const proxy = http.request(home.upstream + '/chord', { headers });
    const link = { cookie, home, actor, socket };
    links.add(link);
    const timer = setTimeout(() => socket.destroy(), Math.min(2147483647, expires - Date.now()));
    socket.on('close', () => { clearTimeout(timer); links.delete(link); proxy.destroy(); });
    proxy.on('error', () => socket.destroy());
    proxy.on('response', up => { up.destroy(); socket.destroy(); });
    proxy.on('upgrade', (up, peer, bytes) => {
      if (socket.destroyed || !configured.has(actor) || !configured.has(home.subject) || up.statusCode !== 101 || up.headers['sec-websocket-protocol'] !== 'pi-roam') {
        peer.destroy(); socket.destroy(); return;
      }
      peer.on('error', () => socket.destroy()).on('close', () => socket.destroy());
      socket.on('close', () => peer.destroy());
      socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
        `Sec-WebSocket-Accept: ${up.headers['sec-websocket-accept']}\r\nSec-WebSocket-Protocol: pi-roam\r\n\r\n`);
      if (head.length) peer.write(head);
      if (bytes.length) socket.write(bytes);
      socket.pipe(peer).pipe(socket);
    });
    proxy.end();
  }

  const server = http.createServer((req, res) => {
    serve(req, res).catch(error => {
      if (res.headersSent) res.destroy();
      else {
        if ([401, 403].includes(error.status) && req.headers['sec-fetch-dest'] === 'document') {
          res.setHeader('clear-site-data', '"storage", "cache"');
        }
        res.writeHead(error.status ?? 502).end();
      }
    });
  });
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    upgrade(req, socket, head).catch(error => socket.end(`HTTP/1.1 ${error.status ?? 502} Refused\r\nConnection: close\r\n\r\n`));
  });
  if (whatsappFixtures) {
    server.once('close', whatsapp.close);
    if (!whatsappFixtures.socket && !whatsappFixtures.pairingSocket) server.whatsappReceiver = whatsapp.receiver;
  }
  server.revoke = subject => {
    configured.delete(subject);
    disconnect(link => link.actor === subject || link.home.subject === subject);
  };
  server.shutdown = () => {
    configured.clear();
    server.close();
    disconnect(() => true);
  };
  return server;
}

if (import.meta.main) {
  const { MANOLO_ORIGIN, GOOGLE_CLIENT_ID, MANOLO_HOMES } = process.env;
  try {
    let whatsappControl, whatsappSubject;
    if (process.env.MANOLO_WHATSAPP_CONTROL === 'enabled') {
      const { readFileSync } = await import('node:fs');
      const { post } = await import('../bridge/wire.mjs');
      const read = name => readFileSync('/run/whatsapp/' + name);
      whatsappSubject = read('subject').toString();
      const tls = { ca: read('ca.crt'), cert: read('tls.crt'), key: read('tls.key'), peer: 'bridge' };
      whatsappControl = envelope => post({ tls, url: 'https://manolo-whatsapp:8443/exchange', envelope });
    }
    const server = createGateway({ whatsappControl, whatsappSubject, origin: MANOLO_ORIGIN, clientId: GOOGLE_CLIENT_ID, adminSubject: process.env.MANOLO_ADMIN_SUBJECT, homes: JSON.parse(MANOLO_HOMES) });
    server.listen(8080, '0.0.0.0');
    process.once('SIGTERM', server.shutdown);
    process.once('SIGINT', server.shutdown);
  } catch {
    // JSON and URL parser messages can quote parts of the routing Secret.
    console.error('Invalid Manolo gateway configuration');
    process.exitCode = 1;
  }
}
