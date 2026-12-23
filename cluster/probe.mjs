// Sent over stdin to the home; never emit bootstrap URLs or auth material.
import fs from 'node:fs';
import net from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
const require = createRequire('/opt/roam/package.json');
const WS = require('ws');
const [, , name, peerIP, houseIP, phase] = process.argv;
const origin = 'http://127.0.0.1:8080';
const check = (ok, label) => {
  if (!ok) throw new Error(label);
};
const status = (r, code) => check(r.status === code, `expected ${code}, got ${r.status}`);
const { token: grant } = JSON.parse(fs.readFileSync('/grant/grant', 'utf8'));
async function call(path, body, authorized = true) {
  const r = await fetch(`http://${houseIP}:8787${path}`, {
    headers: { 'content-type': 'application/json', ...(authorized && { authorization: `Bearer ${grant}` }) },
    method: body ? 'POST' : 'GET',
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
    redirect: 'error',
  });
  status(r, authorized ? 200 : 401);
  return r.json();
}
async function probe() {
  check(
    process.getuid() === 10001 && !fs.existsSync('/var/run/secrets/kubernetes.io/serviceaccount/token'),
    'identity',
  );
  for (const plugin of ['manolo-home', 'household']) {
    const path = `.config/pi/server/default/plugins/${plugin}/plugin.json`;
    check(fs.existsSync(path), 'plugin missing');
    try {
      fs.accessSync(path, fs.constants.W_OK);
      throw new Error('plugin writable');
    } catch (e) {
      check(['EROFS', 'EACCES'].includes(e.code), 'plugin writable');
    }
  }
  const other = name === 'alice' ? 'bob' : 'alice';
  check(!fs.existsSync(`.${other}`), 'foreign marker');
  const store = fs.readdirSync('.', { recursive: true }).find((path) => path.endsWith('/store.sqlite'));
  const db = new DatabaseSync(store, { readOnly: true });
  const rows = db.prepare('SELECT person FROM "pi.things.store:pi.things.persons" WHERE owner = 1').all();
  db.close();
  check(rows.length === 1 && rows[0].person, 'stock owner missing');
  const marker = JSON.stringify([name, rows[0].person]);
  if (phase === 'seed') fs.writeFileSync(`.${name}`, marker, { flag: 'wx' });
  check(fs.readFileSync(`.${name}`, 'utf8') === marker, 'owner identity changed');
  for (const port of [8080, 8799]) {
    await new Promise((resolve, reject) => {
      const s = net.connect(port, peerIP).setTimeout(3000);
      s.once('connect', () => {
        s.destroy();
        reject(new Error(`peer reachable ${port}`));
      });
      s.once('timeout', () => {
        s.destroy();
        reject(new Error('inconclusive peer timeout'));
      });
      s.once('error', (e) => (e.code === 'ECONNREFUSED' ? resolve() : reject(e)));
    });
  }
  console.log('identity, marker, peer refused');
  status(await fetch(origin), 200);
  const route = '/_pi-roam/sign-in/owner/';
  const fragment = fs
    .readFileSync('/tmp/start', 'utf8')
    .match(/http:\/\/127\.0\.0\.1:8799\/_pi-roam\/sign-in\/owner\/#(\S+)/)?.[1];
  check(fragment, 'bootstrap missing');
  // Owner links are single-use. The control client on Bob keeps its session
  // in pod-local scratch only, never on a backed-up volume.
  let token;
  if (name === 'bob' && phase !== 'seed') {
    token = fs.readFileSync('/tmp/control-session', 'utf8');
  } else {
    const login = await fetch(origin + route, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ token: fragment }),
      redirect: 'error',
    });
    status(login, 200);
    token = (await login.json()).token;
    check(typeof token === 'string' && token.length > 0, 'login');
    if (name === 'bob') fs.writeFileSync('/tmp/control-session', token, { mode: 0o600, flag: 'wx' });
  }
  status(await fetch(`${origin}/_pi-roam/signed-in`, { headers: { authorization: `Bearer ${token}` } }), 200);
  await new Promise((resolve, reject) => {
    const ws = new WS('ws://127.0.0.1:8080/chord', ['pi-roam', `pi.token.${token}`], {
      origin,
      handshakeTimeout: 5000,
    });
    ws.on('error', reject);
    ws.on('open', () => {
      ws.terminate();
      ws.protocol === 'pi-roam' ? resolve() : reject(new Error('subprotocol'));
    });
  });
  console.log('proxy sign-in and authenticated WebSocket');
  await call('/list', undefined, false);
  if (phase === 'seed' && name === 'alice') {
    await call('/list', { op: 'add', id: crypto.randomUUID(), revision: 0, text: 'milk' });
    await call('/schedule/requests', {
      op: 'create',
      id: crypto.randomUUID(),
      type: 'common-weekends',
      recipients: ['alice', 'bob'],
      candidates: ['2030-01-05', '2030-01-12'],
      expiresAt: Date.now() + 3600000,
      contributionExpiresAt: Date.now() + 1800000,
    });
  }
  const list = await call('/list');
  check(list.revision === 1 && list.items.length === 1 && list.items[0].text === 'milk', 'list');
  const { requests } = await call('/schedule/requests');
  check(requests.length === 1 && requests[0].status === 'pending', 'pending request');
  console.log('household auth, shared list, pending request');
}
probe().then(
  () => process.exit(0),
  (e) => {
    console.error(
      'probe failed',
      e.stack?.match(/\[eval1\]:\d+/g),
      /^expected \d+, got \d+$/.test(e.message) ? e.message : '',
    );
    process.exit(1);
  },
);
