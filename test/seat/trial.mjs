import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { generateKeyPair, SignJWT, createLocalJWKSet, exportJWK } from 'jose';
import { chromium } from 'playwright-core';
import { createGateway } from '../../gateway/server.mjs';
import { controller } from './controller.mjs';
import { html } from './view.mjs';

const origin = 'https://trial.invalid';
export async function trial(headed = false) {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwks = createLocalJWKSet({ keys: [await exportJWK(publicKey)] });
  const browser = await chromium.launch({ executablePath: headed ? '/usr/lib/chromium/chromium' : execFileSync('which', [process.env.CHROMIUM_BIN], { encoding: 'utf8' }).trim(),
    headless: !headed, chromiumSandbox: true, args: ['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND'] });
  const servers = [], seats = new Map(), homes = [];
  async function listen(server) {
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return 'http://127.0.0.1:' + server.address().port;
  }
  async function close() {
    for (const seat of seats.values()) seat.stop();
    for (const server of servers) { server.close(); server.closeAllConnections(); }
    await browser.close();
  }
  try {
    for (const subject of ['red', 'blue']) {
      const secret = randomUUID(), seat = controller();
      seats.set(subject, seat);
      let opened = false;
      const upstream = await listen(http.createServer(async (req, res) => {
        const h = req.headers;
        if (h['x-manolo-key'] !== secret) return res.writeHead(403).end();
        if (req.url === '/__manolo/session' && req.method === 'POST') return res.end(JSON.stringify({ token: randomUUID() }));
        if (req.url === '/?app=pi.coding.app' && req.method === 'GET' && !opened) {
          opened = true;
          return res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy':
            `default-src 'none'; script-src 'nonce-${seat.id}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` }).end(html(seat.id));
        }
        if (opened && req.url === '/seat/control' && req.method === 'POST' && h.origin === origin && h['content-type'] === 'application/json' && Number(h['content-length']) <= 256) {
          let state;
          try {
            let raw = '';
            for await (const chunk of req) raw += chunk;
            const fields = JSON.parse(raw);
            if (Array.isArray(fields) && fields.length === 5) state = seat.owner(...fields);
          } catch { /* malformed or disconnected */ }
          if (state) return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(state));
        }
        res.writeHead(403).end();
      }));
      homes.push({ secret, subject, upstream });
    }
    const gateway = createGateway({ origin, homes, jwks, clientId: 'offline' });
    const base = await listen(gateway);
    async function owner(subject) {
      const token = await new SignJWT({ email_verified: true }).setSubject(subject).setAudience('offline')
        .setIssuer('https://accounts.google.com').setExpirationTime('2m').setProtectedHeader({ alg: 'RS256' }).sign(privateKey);
      const context = await browser.newContext({ serviceWorkers: 'block' });
      await context.routeWebSocket('**/*', socket => socket.close());
      // Synthetic Envoy: only this fixed origin, no browser-chosen upstream or identity.
      await context.route('**/*', async route => {
        const request = route.request(), url = new URL(request.url());
        if (url.origin !== origin || url.search && url.search !== '?app=pi.coding.app' ||
            !['/', '/__manolo/bootstrap', '/__manolo/check', '/seat/control'].includes(url.pathname) || (request.postDataBuffer() && url.pathname !== '/seat/control')) return route.abort();
        const headers = await request.allHeaders();
        headers.host = url.host;
        headers['x-envoy-oidc-id-token'] = token;
        const response = await new Promise((resolve, reject) => {
          http.request(base + url.pathname + url.search, { headers, method: request.method() }, resolve).on('error', reject).end(request.postDataBuffer());
        });
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        const out = { ...response.headers };
        delete out['transfer-encoding'];
        if (out['set-cookie']) out['set-cookie'] = out['set-cookie'][0];
        await route.fulfill({ status: response.statusCode, headers: out, body: Buffer.concat(chunks) });
      });
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      await page.goto(origin);
      return page;
    }
    return { close, owner, agent: subject => seats.get(subject).agent, id: subject => seats.get(subject).id,
      revoke(subject) { seats.get(subject).stop(); gateway.revoke(subject); } };
  } catch (error) { await close(); throw error; }
}

if (import.meta.main) {
  const run = await trial(true);
  try {
    const page = await run.owner('red');
    const agent = run.agent('red');
    if (await agent('open') !== 'opened') throw Error('Trial unavailable');
    const timer = setInterval(async () => {
      if (await agent('check') === 'signed-in') {
        clearInterval(timer);
        console.log('Agent verified synthetic sign-in after handback.');
      }
    }, 1000);
    try { await once(page, 'close'); } finally { clearInterval(timer); }
  } finally { await run.close(); }
}
