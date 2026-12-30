import { isIP } from 'node:net';
import { X509Certificate } from 'node:crypto';
import { createServer } from 'node:https';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { join } from 'node:path';
import { retained } from './retained.mjs';
import { adapter } from './connect.mjs';
import { binding, check, exact, origin, pin } from './protocol.mjs';
import { hash, jsonBody, keyPin } from './https.mjs';
import { ledger } from './ledger.mjs';
import { page, script } from './approval.mjs';

export async function serve(dir, file, fd, lease) {
  check(retained(file, fd));
  const read = (name) => readFileSync(join(dir, name), 'utf8');
  const names = [
    'policy.json',
    'inventory.json',
    'connect-ca.pem',
    'target-ca.pem',
    ...['owner', 'workload'].flatMap((role) => [`${role}.pem`, `${role}.key`, `${role}-ca.pem`]),
  ];
  const files = () => Object.fromEntries(names.map((name) => [name, read(name)]));
  const config = files(),
    digest = hash(JSON.stringify(config));
  const policy = JSON.parse(config['policy.json']);
  check(
    exact(
      policy,
      'enabled',
      'protocol',
      'scope',
      'credential',
      'ttl',
      'workload',
      'workloadPin',
      'ownerPin',
      'listen',
    ) &&
      policy.enabled === true &&
      policy.protocol === 'status-v1' &&
      ['127.0.0.1', '0.0.0.0'].includes(policy.listen) &&
      pin(policy.workloadPin) &&
      pin(policy.ownerPin) &&
      policy.workloadPin !== policy.ownerPin,
  );
  const scope = binding(policy.scope);
  const origins = { workload: origin(policy.workload), owner: origin(scope.approval) };
  check(origins.workload.port !== origins.owner.port && config['owner-ca.pem'] !== config['workload-ca.pem']);
  const inventory = JSON.parse(config['inventory.json']);
  const roles = ['owner', 'workload', 'connect', 'target'];
  const certs = roles.map((role) => new X509Certificate(config[role + '-ca.pem']));
  check(certs.every((c) => c.ca));
  for (const [role, url] of Object.entries(origins)) {
    const cert = new X509Certificate(config[role + '.pem']);
    check(
      !cert.ca &&
        (isIP(url.hostname) ? cert.checkIP(url.hostname) : cert.checkHost(url.hostname, { subject: 'never' })),
    );
    certs.push(cert);
  }
  const valid = () =>
    certs.every((c) => c.validFromDate.getTime() <= Date.now() && Date.now() < c.validToDate.getTime());
  check(valid());
  check(new Set(roles.map((role) => keyPin(config[role + '-ca.pem']))).size === 4);
  check(
    new Set([
      policy.ownerPin,
      policy.workloadPin,
      inventory.connectPin,
      inventory.targetPin,
      keyPin(config['workload.pem']),
      keyPin(config['owner.pem']),
    ]).size === 6,
  );
  check(
    new Set([policy.workload, scope.approval, inventory.connect, new URL(scope.destination).origin]).size === 4,
  );
  const operate = adapter(scope, inventory, (name) => (name === 'connect.token' ? read(name) : config[name]));
  const store = ledger({
    file,
    scope,
    credential: policy.credential,
    ttl: policy.ttl,
    digest,
    operate,
    current: () => {
      try {
        return valid() && lease() && retained(file, fd) && hash(JSON.stringify(files())) === digest;
      } catch {
        return false;
      }
    },
  });
  const servers = [];
  let accepting = false;
  const listening = () => accepting && lease() && servers.length === 2 && servers.every((s) => s.listening);
  function close() {
    accepting = false;
    for (const s of servers) {
      s.close();
      s.closeAllConnections();
    }
    store.close();
  }
  try {
    for (const [role, url] of Object.entries(origins)) {
      const owner = role === 'owner';
      const server = createServer(
        {
          ca: config[`${role}-ca.pem`],
          cert: config[`${role}.pem`],
          key: config[`${role}.key`],
          requestCert: true,
          rejectUnauthorized: true,
          minVersion: 'TLSv1.3',
          handshakeTimeout: 5000,
          maxHeaderSize: 8192,
        },
        async (req, res) => {
          if (!listening()) return req.destroy();
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader('Referrer-Policy', 'no-referrer');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader('X-Frame-Options', 'DENY');
          res.setHeader(
            'Content-Security-Policy',
            "default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
          );
          try {
            check(
              req.socket.authorized &&
                keyPin(req.socket.getPeerCertificate().raw) === policy[role + 'Pin'] &&
                req.headers.host === url.host,
            );
            if (owner && req.method === 'GET' && ['/', '/approve.js'].includes(req.url)) {
              const html = req.url === '/';
              check(!html || !req.headers['sec-fetch-dest'] || req.headers['sec-fetch-dest'] === 'document');
              return res
                .writeHead(200, { 'content-type': html ? 'text/html; charset=utf-8' : 'text/javascript' })
                .end(html ? page : script);
            }
            check(req.method === 'POST' && req.url === (owner ? '/v1/confirm' : '/v1/status'));
            if (owner)
              check(
                req.headers.origin === url.origin &&
                  req.headers['x-status-approval'] === '1' &&
                  req.headers['sec-fetch-site'] === 'same-origin',
              );
            else check(!req.headers.origin);
            const body = await jsonBody(req);
            check(listening());
            let result;
            if (owner) result = await store.owner(body);
            else {
              check(
                exact(body, 'protocol', 'scope', 'message') &&
                  body.protocol === 'status-v1' &&
                  JSON.stringify(binding(body.scope)) === JSON.stringify(scope),
              );
              result = await store.workload(body.message);
            }
            res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
          } catch {
            try {
              store.reject(role);
            } catch {
              /* no response detail */
            }
            res.writeHead(403, { 'content-type': 'application/json' }).end('{"status":"denied"}');
          }
        },
      );
      servers.push(server);
      server.maxRequestsPerSocket = 1;
      server.on('connection', (socket) => {
        if (!listening()) return socket.destroy();
        const deadline = setTimeout(() => socket.destroy(), 15000);
        socket.once('close', () => clearTimeout(deadline));
      });
      server.listen({ host: policy.listen, port: Number(url.port || 443) });
      await once(server, 'listening');
    }
    return {
      close,
      activate() {
        accepting = true;
        check(listening());
      },
      health() {
        check(servers.length === 2 && servers.every((s) => s.listening));
        store.health();
      },
    };
  } catch {
    close();
    throw Error('Broker unavailable');
  }
}
// Production child is never a stand-alone entry point. The supervisor grants
// short leases only over its inherited private IPC channel, never over HTTP.
if (import.meta.main) {
  process.umask(0o077);
  const stop = () => process.exit(1);
  process.on('uncaughtException', stop).on('unhandledRejection', stop).on('disconnect', stop);
  try {
    check(
      process.connected &&
        process.send &&
        process.argv.length === 4 &&
        !process.execArgv.length &&
        !Object.keys(process.env).length,
    );
    const parent = process.ppid;
    let until = performance.now() + 8000;
    const lease = () => process.connected && process.ppid === parent && performance.now() < until;
    const service = await serve(process.argv[2], process.argv[3], 4, lease);
    setInterval(() => {
      if (!lease()) stop();
    }, 250);
    const now = () => Number(process.hrtime.bigint() / 1000000n);
    let pending;
    process.on('message', (message) => {
      check(lease());
      if (!pending) {
        const { id, deadline } = message;
        check(
          typeof id === 'string' &&
            /^[a-f0-9]{32}$/.test(id) &&
            Number.isSafeInteger(deadline) &&
            deadline > now() &&
            deadline <= now() + 1200,
        );
        pending = { id, deadline };
        service.health();
        check(lease() && now() < deadline);
        process.send(id);
        return;
      }
      // A timely health response alone never starts or extends admission.
      // The parent must validate it and acknowledge on the same live channel.
      const { id, deadline } = pending;
      check(message === 'activate:' + id && now() < deadline);
      service.health();
      check(lease() && now() < deadline);
      pending = undefined;
      until = performance.now() + 3000;
      service.activate();
      process.send('active:' + id);
    });
    process.send('bound');
  } catch {
    stop();
  }
}
