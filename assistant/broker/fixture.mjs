// Test-only, private loopback endpoints. No external URL, registration or credential input.
import { execFileSync, fork } from 'node:child_process';
import { generateKeyPairSync, randomBytes, sign, createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:https';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as tcp } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { tables } from './external/retained.mjs';
import { keyPin } from './external/https.mjs';

export function certificate(dir, name, issuer) {
  function openssl(...args) {
    execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
  }
  openssl(
    'req',
    '-new',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:prime256v1',
    '-nodes',
    '-subj',
    `/CN=${name}`,
    '-keyout',
    name + '.key',
    '-out',
    name + '.csr',
  );
  writeFileSync(
    join(dir, 'ext'),
    issuer
      ? 'basicConstraints=CA:FALSE\nsubjectAltName=DNS:localhost,IP:127.0.0.1'
      : 'basicConstraints=critical,CA:TRUE',
  );
  openssl(
    'x509',
    '-req',
    '-in',
    name + '.csr',
    '-days',
    '1',
    '-extfile',
    'ext',
    '-out',
    name + '.pem',
    ...(issuer
      ? ['-CA', issuer + '.pem', '-CAkey', issuer + '.key', '-CAcreateserial']
      : ['-signkey', name + '.key']),
  );
  const cert = readFileSync(join(dir, name + '.pem'));
  return { cert, key: readFileSync(join(dir, name + '.key')), pin: keyPin(cert) };
}
async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `https://127.0.0.1:${server.address().port}`;
}
function credential() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const cose = Buffer.concat([
    Buffer.from('a5010203262001215820', 'hex'),
    Buffer.from(x, 'base64url'),
    Buffer.from('225820', 'hex'),
    Buffer.from(y, 'base64url'),
  ]);
  return { id: randomBytes(32).toString('base64url'), publicKey: cose.toString('base64url'), privateKey };
}
const digest = (value) => createHash('sha256').update(value).digest();
// Only this test-only file initializes a disposable ledger. Invalid policy
// trials may replace a rejected fixture before any boot was recorded.
export function provision(dir, file) {
  const names = [
    'policy.json',
    'inventory.json',
    'connect-ca.pem',
    'target-ca.pem',
    ...['owner', 'workload'].flatMap((role) => [`${role}.pem`, `${role}.key`, `${role}-ca.pem`]),
  ];
  const config = Object.fromEntries(names.map((name) => [name, readFileSync(join(dir, name), 'utf8')]));
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA user_version=2;' + tables.join(';'));
    db.prepare('INSERT INTO site VALUES(1,?,0,?,1)').run(
      digest(JSON.stringify(config)).toString('hex'),
      'fixture',
    );
    db.prepare("INSERT INTO audit VALUES(1,?,'broker','provisioned',NULL)").run(Date.now());
  } finally {
    db.close();
  }
}
export const identity = {
  home: 'red',
  owner: 'tester',
  project: 'project',
  grid: 'grid',
  session: 'agent',
  main: '1',
  generation: 'trial1',
  accountRef: 'red-v1',
};
export async function fixture(ids = identity) {
  const dir = mkdtempSync(join(tmpdir(), 'fixture-'));
  const secure = join(dir, 'private'),
    home = join(dir, 'home');
  for (const path of [secure, home]) mkdirSync(path, { mode: 0o700 });
  const write = (file, value) =>
    writeFileSync(
      join(secure, file),
      typeof value === 'object' && !Buffer.isBuffer(value) ? JSON.stringify(value) : value,
    );
  const client = {};
  for (const role of ['owner', 'workload', 'connect', 'target']) {
    const ca = certificate(dir, role + '-ca');
    const endpoint = certificate(dir, role, role + '-ca');
    const peer = certificate(dir, role + '-client', role + '-ca');
    client[role] = { ...peer, ca: ca.cert, endpoint };
    write(role + '-ca.pem', ca.cert);
    if (['owner', 'workload'].includes(role)) {
      write(role + '.pem', endpoint.cert);
      write(role + '.key', endpoint.key);
    }
  }
  const calls = { connect: 0, target: 0, correct: true };
  const vault = 'v'.repeat(26),
    item = 'i'.repeat(26),
    field = 'password';
  const token = 'connect-sentinel-' + randomBytes(16).toString('hex');
  const secret = 'target-sentinel-' + randomBytes(16).toString('hex');
  write('connect.token', token);
  const mocks = {};
  const servers = [];
  for (const role of ['connect', 'target']) {
    const upstream = role === 'connect';
    const server = createServer(client[role].endpoint, async (req, res) => {
      calls[role]++;
      if (
        req.method !== 'GET' ||
        req.url !== (upstream ? `/v1/vaults/${vault}/items/${item}` : '/v1/health') ||
        req.headers.authorization !== `Bearer ${upstream ? token : secret}`
      )
        calls.correct = false;
      const body = {
        id: item,
        vault: { id: vault },
        version: 3,
        fields: [{ id: field, type: 'CONCEALED', value: secret }],
      };
      if (mocks[role]) return mocks[role](res, body);
      if (upstream) res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      else res.writeHead(204).end();
    });
    servers.push(server);
    client[role].url = await listen(server);
  }
  const sockets = [tcp(), tcp()];
  const [workload, approval] = await Promise.all(sockets.map(listen));
  sockets.forEach((s) => s.close());
  const scope = {
    ...ids,
    operation: 'check-status',
    approval: approval.replace('127.0.0.1', 'localhost'),
    version: 3,
    destination: client.target.url + '/v1/health',
  };
  const { privateKey, ...cred } = credential();
  const policy = {
    enabled: true,
    protocol: 'status-v1',
    listen: '127.0.0.1',
    workload,
    scope,
    ownerPin: client.owner.pin,
    workloadPin: client.workload.pin,
    credential: cred,
    ttl: 30000,
  };
  const inventory = {
    tokenDigest: digest(token).toString('hex'),
    home: ids.home,
    accountRef: ids.accountRef,
    version: scope.version,
    connect: client.connect.url,
    destination: scope.destination,
    vault,
    item,
    field,
    connectPin: client.connect.endpoint.pin,
    targetPin: client.target.endpoint.pin,
  };
  write('inventory.json', inventory);
  write('policy.json', policy);
  for (const [name, value] of Object.entries({
    'site.json': JSON.stringify({
      protocol: 'status-v1',
      workload,
      scope,
      serverPin: client.workload.endpoint.pin,
    }),
    'broker-ca.pem': client.workload.ca,
    'workload.pem': client.workload.cert,
    'workload.key': client.workload.key,
  }))
    writeFileSync(join(home, name), value);
  let child,
    closed,
    logs = '',
    db;
  const ledger = join(dir, 'ledger.sqlite');
  async function stop() {
    if (child) {
      child.kill('SIGKILL');
      await closed;
      child = undefined;
    }
  }
  async function start() {
    await stop();
    if (!db) rmSync(ledger, { force: true });
    child = fork(new URL('./fixture-child.mjs', import.meta.url), ['legacy', secure, ledger], {
      cwd: dir,
      env: {},
      execArgv: [],
      silent: true,
    });
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (data) => {
        logs += data;
      });
    closed = once(child, 'exit');
    const timer = setTimeout(() => child.kill('SIGKILL'), 8000);
    try {
      const [ready] = await Promise.race([closed, once(child, 'message')]);
      if (ready !== 'ready') throw Error('Broker did not start');
    } finally {
      clearTimeout(timer);
    }
    db ??= new DatabaseSync(ledger, { timeout: 1000 });
  }
  async function post(role, message, as = role, headers = {}, bound = scope) {
    const owner = role === 'owner';
    const url = (owner ? scope.approval : workload) + (owner ? '/v1/confirm' : '/v1/status');
    const data = JSON.stringify(owner ? message : { protocol: 'status-v1', scope: bound, message });
    const req = request(url, {
      method: 'POST',
      family: 4,
      agent: false,
      cert: client[as]?.cert,
      key: client[as]?.key,
      ca: client[role].ca,
      headers: {
        'content-type': 'application/json',
        ...(owner ? { origin: scope.approval, 'sec-fetch-site': 'same-origin', 'x-status-approval': '1' } : {}),
        ...headers,
      },
    });
    const response = once(req, 'response');
    req.end(data);
    const [res] = await response;
    if (res.headers['cache-control'] !== 'no-store') throw Error('Missing cache protection');
    const chunks = [];
    for await (const chunk of res) chunks.push(chunk);
    return JSON.parse(Buffer.concat(chunks));
  }
  let counter = 0;
  function signChallenge(
    challenge,
    { origin = scope.approval, flags = 5, crossOrigin = false, rp = 'localhost' } = {},
  ) {
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', origin, challenge, crossOrigin }));
    const data = Buffer.concat([digest(rp), Buffer.from([flags]), Buffer.alloc(4)]);
    data.writeUInt32BE(++counter, 33);
    const signature = sign('sha256', Buffer.concat([data, digest(clientData)]), privateKey);
    return {
      type: 'public-key',
      id: cred.id,
      rawId: cred.id,
      response: {
        clientDataJSON: clientData.toString('base64url'),
        authenticatorData: data.toString('base64url'),
        signature: signature.toString('base64url'),
      },
    };
  }
  return {
    dir,
    secure,
    ledger,
    home,
    client,
    scope,
    policy,
    inventory,
    mocks,
    calls,
    write,
    start,
    stop,
    post,
    signChallenge,
    get db() {
      return db;
    },
    get logs() {
      return logs;
    },
    events: () => db.prepare('SELECT * FROM audit ORDER BY seq').all(),
    virtual: {
      credentialId: Buffer.from(cred.id, 'base64url').toString('base64'),
      isResidentCredential: false,
      rpId: 'localhost',
      privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
      signCount: 0,
    },
    async close() {
      await stop();
      db?.close();
      servers.forEach((s) => {
        s.close();
        s.closeAllConnections();
      });
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
