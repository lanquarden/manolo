// Real browser, gateway and two independent stock Roam servers. Only Envoy and Google are simulated.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import * as https from 'node:https';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { chromium } from 'playwright-core';
import { createGateway } from '../gateway/server.mjs';

const loopback = '127.0.0.1';
async function listen(server) {
  server.listen(0, loopback);
  await once(server, 'listening');
  return server.address().port;
}

async function port() {
  const server = createServer();
  const value = await listen(server);
  await new Promise(resolve => server.close(resolve));
  return value;
}

async function home(t, subject) {
  const dir = await mkdtemp(join(tmpdir(), 'home-'));
  const secret = randomBytes(32).toString('hex');
  const proxy = String(await port());
  const upstream = `http://${loopback}:${proxy}`;
  const child = spawn(process.execPath, ['runtime/home.mjs'], {
    env: { HOME: dir, PATH: process.env.PATH, MANOLO_HOME_KEY: secret,
      PROXY_HOST: loopback, PROXY_PORT: proxy, ROAM_PORT: String(await port()) },
    stdio: 'ignore',
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, 'close');
    }
    await rm(dir, { recursive: true, force: true });
  });
  for (let i = 0; i < 250 && child.exitCode === null; i++) {
    const ready = await fetch(`${upstream}/__roam_proxy/readyz`).catch(() => null);
    if (ready?.ok) return { subject, secret, upstream };
    await delay(100);
  }
  throw new Error('Disposable Roam home did not become ready');
}

test('one HTTPS origin opens the correct private owner session, including after an account switch', { timeout: 90000 }, async t => {
  const homes = await Promise.all(['1001', '1002'].map(subject => home(t, subject)));
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const clientId = 'offline.apps.googleusercontent.com';
  const identity = sub => new SignJWT({ email_verified: true, email: `${sub}@example.invalid` })
    .setProtectedHeader({ alg: 'RS256', kid: 'local' }).setIssuer('https://accounts.google.com')
    .setAudience(clientId).setSubject(sub).setIssuedAt().setExpirationTime('5m').sign(privateKey);
  const dir = await mkdtemp(join(tmpdir(), 'entry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', 'key.pem', '-out', 'cert.pem', '-subj', '/CN=localhost'], { cwd: dir, stdio: 'ignore' });
  const edge = https.createServer({ key: await readFile(join(dir, 'key.pem')), cert: await readFile(join(dir, 'cert.pem')) });
  const origin = `https://${loopback}:${await listen(edge)}`;
  t.after(() => edge.close());
  const gateway = createGateway({ origin, clientId, homes,
    jwks: createLocalJWKSet({ keys: [{ ...await exportJWK(publicKey), kid: 'local' }] }) });
  // Model Envoy attaching the current user's signed token to each decrypted request.
  let idToken = await identity('9999');
  const attach = request => {
    request.headersDistinct['x-envoy-oidc-id-token'] = [idToken];
    request.headers['x-envoy-oidc-id-token'] = idToken;
  };
  edge.on('request', (req, res) => {
    if (req.url === '/oauth2/logout') return res.end('Signed out');
    attach(req);
    gateway.emit('request', req, res);
  });
  edge.on('upgrade', (req, socket, head) => {
    attach(req);
    gateway.emit('upgrade', req, socket, head);
  });
  const executablePath = execFileSync('which', [process.env.CHROMIUM_BIN ?? 'chrome-headless-shell'], { encoding: 'utf8' }).trim();
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();

  let connection;
  gateway.prependListener('upgrade', (_req, socket) => { connection = socket; });
  page.setDefaultTimeout(20000);
  const denied = await page.goto(origin);
  assert.equal(denied.status(), 403, 'unlisted Google account');

  // Require a functioning Chord link and verify the resulting token with *both* homes.
  async function open(subject, index) {
    idToken = await identity(subject);
    const connected = page.waitForEvent('websocket', ws => new URL(ws.url()).pathname === '/chord')
      .then(ws => ws.waitForEvent('framereceived'));
    await page.goto(origin, { waitUntil: 'commit' });
    await connected;
    await page.locator('[data-coding-start-composer]').waitFor();
    const token = await page.evaluate(() => localStorage.getItem('pi.sign-in'));
    assert.ok(token, 'stock Roam stored a browser session');
    for (const [i, entry] of homes.entries()) {
      const res = await fetch(`${entry.upstream}/_pi-roam/signed-in`, {
        headers: { 'x-manolo-key': entry.secret, authorization: `Bearer ${token}` },
      });
      assert.equal(res.ok, i === index, 'only the assigned home accepts this session');
    }
    return token;
  }
  const first = await open('1001', 0);
  assert.ok(first === await open('1001', 0), 'reload reuses the native session');
  const reconnected = page.waitForEvent('websocket').then(ws => ws.waitForEvent('framereceived'));
  connection.destroy();
  await reconnected;
  assert.ok(first === await page.evaluate(() => localStorage.getItem('pi.sign-in')), 'interruption reuses sign-in');
  await page.route('**/__manolo/check', route => route.fulfill({ status: 503 }));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForFunction(() => document.documentElement.hidden);
  await page.unroute('**/__manolo/check');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForFunction(() => !document.documentElement.hidden);
  assert.ok(first === await page.evaluate(() => localStorage.getItem('pi.sign-in')), 'transient check failure retains session');

  const peer = await context.newPage();
  await peer.goto(origin);
  await peer.locator('[data-coding-start-composer]').waitFor();
  const second = await open('1002', 1);
  assert.ok(first !== second, 'switching accounts changes the native session');
  await peer.waitForURL('about:blank');
  await page.locator('[data-account]:visible').first().click();
  await page.locator('[data-me-role]').getByText('Owner').waitFor();

  await page.locator('[data-me-sign-out]').click();
  await page.getByText('Signed out', { exact: true }).waitFor({ timeout: 5000 });
  assert.equal(page.url(), `${origin}/oauth2/logout`);
  const ended = await fetch(`${homes[1].upstream}/_pi-roam/signed-in`, {
    headers: { 'x-manolo-key': homes[1].secret, authorization: `Bearer ${second}` },
  });
  assert.equal(ended.status, 401, 'logout revoked the native session');
});

test('family overview reads two disposable homes without issuing an owner session', { timeout: 60000 }, async t => {
  const homes = await Promise.all(['1001', '1002'].map(subject => home(t, subject)));
  homes[1].label = 'Garden';
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const gatewayPort = await port();
  const address = `${loopback}:${gatewayPort}`;
  const gateway = createGateway({ origin: `https://${address}`, clientId: 'offline', homes, adminSubject: '1001',
    jwks: createLocalJWKSet({ keys: [await exportJWK(publicKey)] }) });
  t.after(() => gateway.shutdown());
  gateway.listen(gatewayPort, loopback);
  await once(gateway, 'listening');
  async function get(subject) {
    const token = await new SignJWT({ email_verified: true }).setProtectedHeader({ alg: 'RS256' })
      .setIssuer('https://accounts.google.com').setAudience('offline').setSubject(subject).setExpirationTime('1m').sign(privateKey);
    return fetch(`http://${address}/__manolo/admin`, { headers: { 'x-envoy-oidc-id-token': token } });
  }
  assert.equal((await get('1002')).status, 403);
  const response = await get('1001');
  assert.equal(response.status, 200);
  assert.equal(response.headers.has('set-cookie'), false);
  const html = await response.text();
  assert.match(html, /2 of 2 ready/);
  assert.match(html, /Garden/);
  assert.equal(html.match(/<dd>1\.11\.0<\/dd>/g)?.length, 2);
});
