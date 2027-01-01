import { createPrivateKey, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { join } from 'node:path';
import { assignments } from './assignments.mjs';
import { openDeferred } from './deferred.mjs';
import { homeReceiver } from './home.mjs';
import { openVault } from './vault.mjs';
import { openLedger } from './ledger.mjs';
import { device, dispatcher } from './runtime.mjs';
import { endpoint } from './transport.mjs';
import { listen, post } from './wire.mjs';

function check(ok) { if (!ok) throw Error('Bridge configuration rejected'); }
function key(value) {
  check(typeof value === 'string' && /^[a-f0-9]{64}$/.test(value));
  return Buffer.from(value, 'hex');
}
const dns = name => typeof name === 'string' && /^[a-z][a-z0-9-]{0,40}$/.test(name);

// A separate deployment policy pins the only shared destination and its one exact
// group. A changed roster must never turn a private endpoint into a group endpoint.
export function familyScope({ homes }, policy) {
  check(dns(policy?.sharedHome) && typeof policy.familyGroup === 'string' &&
    /^[1-9][0-9]{0,24}(-[0-9]{1,20})?@g\.us$/.test(policy.familyGroup));
  const shared = homes.filter(h => h.kind === 'group');
  check(shared.length === 1 && shared[0].home === policy.sharedHome && shared[0].groups?.length === 1 &&
    shared[0].groups[0].chat === policy.familyGroup && !shared[0].chat && !shared[0].aliases &&
    homes.every(h => h.kind === 'group' || (h.home !== policy.sharedHome && !h.groups)));
}

// The modes have different capabilities. Staging never opens a provider
// socket. Pairing has no inbound dispatcher. Serving cannot bootstrap a device.
export function controller({ config, dir, tls, permitted, make, exchange = post, deferred }) {
  const { mode, revision, account, homes, keys, cutoff } = config;
  check(['stage', 'pair', 'serve', 'probe', 'private', 'family'].includes(mode));
  const family = mode === 'family';
  const single = mode === 'probe' || mode === 'private' || family;
  const dispatch = mode === 'serve' || single;
  const probe = single && homes.find(h => h.home === config.probeHome);
  if (single) check(probe?.kind === 'adult' && !probe.aliases?.length &&
    /^[1-9]\d{6,14}@s\.whatsapp\.net$/.test(probe.chat));
  familyScope(config, config.scope);
  check(Array.isArray(homes) && homes.every(h => dns(h.home)) && typeof permitted === 'function');
  check(mode === 'stage' || config.handoffConfirmed === true);
  const roster = { account, homes, verifyChild: home => family ? permitted(home, 'participant', revision) : permitted(home, 'child', revision) };
  const clients = new Map();
  const secrets = [keys.assignments, keys.auth, keys.ledger, keys.pseudonyms];
  for (const { home, kind } of homes) {
    const secret = keys.homes[home];
    secrets.push(secret);
    clients.set(home, endpoint({ home, kind, revision, media: family && kind === 'group', key: key(secret) }));
  }
  check(secrets.every(v => key(v).length === 32) && new Set(secrets).size === secrets.length);
  const enabled = config.deferred === true;
  check(config.deferred === undefined || config.deferred === false ||
    (enabled && mode === 'private' && config.privateChat === true && Buffer.isBuffer(deferred?.resultKey) &&
      !secrets.includes(deferred.resultKey.toString('hex'))));
  const approvals = assignments({ roster, revision, key: key(keys.assignments), path: join(dir, 'assignments.sqlite') });
  let vault, ledger, run, phone, closed = false;
  function dispose() { approvals.close(); vault?.close(); ledger?.close(); }
  try {
    if (mode !== 'stage') {
      check(approvals.review().every(row => row.paired));
      vault = openVault({ account, path: join(dir, 'device.sqlite'), key: key(keys.auth) });
      if (dispatch) {
        ledger = openLedger({ path: join(dir, 'ledger.sqlite'), key: key(keys.ledger), deferred:enabled });
        check(ledger.unresolved() === 0 && cutoff <= Math.floor(Date.now()/1000));
        run = dispatcher({ roster, ledger, cutoff, probe, family, privateChat: mode === 'private' || family, key: key(keys.pseudonyms), approval: approvals.allowed,
          deferred: enabled && { revision, adapters:deferred, privateApproval:approvals.privateApproval },
          allowed: ({ home, kind }) => !closed && permitted(home, kind, revision) === true,
          submit: (home, input) => clients.get(home).send(input, envelope => exchange({
            media: family && input.kind === 'group', url: `https://manolo-wa-${home}:8443/exchange`, tls: { ...tls, peer: `home-${home}` }, envelope,
          })) });
      }
      if (dispatch) phone = device({ account, vault, make, onReady: run.bind });
    }
  } catch { dispose(); throw Error('Bridge initialization refused'); }
  // connect() resolves only after scanning. Do not spend the finite set of
  // provider challenges at startup or block the control listener waiting for it.
  let requesting = false;
  const unlinked = () => !vault.state.creds.me && !vault.state.creds.registered;
  function pairingState() {
    if (mode !== 'pair') return 'offline';
    const state = phone?.status() === 'stopped' ? 'offline' : phone?.pairingStatus() ?? 'offline';
    if (unlinked() && (state === 'offline' || state === 'starting')) return 'ready';
    return state;
  }
  const approved = () => !closed && approvals.review().every(row => row.paired) &&
    homes.every(h => permitted(h.home, h.kind, revision) === true);
  async function requestQR() {
    if (requesting || !approved() || !unlinked()) return { status: 409 };
    requesting = true;
    try {
      if (!phone || phone.status() === 'stopped' || phone.pairingStatus() === 'offline') {
        await phone?.stop();
        if (!approved() || !unlinked()) return { status: 409 };
        const attempt = device({ account, vault, make, pairOnly: true });
        phone = attempt;
        void attempt.start().catch(() => attempt.stop()).catch(() => {});
      }
      for (let i = 0; i < 75 && !closed && phone.pairingStatus() === 'starting'; i++) await wait(100);
      if (!approved() || !unlinked()) return { status: 409 };
      return phone.request();
    } finally { requesting = false; }
  }
  return {
    ...(enabled && { deferred:run.deferred }),
    async start() { check(!closed); await phone?.start(); },
    handle(input) {
      check(!closed);
      if (input?.op === 'review') {
        const status = run?.status();
        const state = dispatch ? (status.active && !status.blocked ? 'linked' : 'offline') : pairingState();
        return { approvals: approvals.review(), device: state ?? 'offline', ...(probe ? { checks: status.checks } : {}) };
      }
      if (input?.op === 'qr') return mode === 'pair' ? requestQR() : { status: 409 };
      if (input?.op === 'change' && Number.isSafeInteger(input.expires) && input.expires > Date.now() && input.expires <= Date.now()+10000) {
        return { changed: approvals.change(input.input) };
      }
      throw Error('Unknown or expired operation');
    },
    status: () => ({ mode, phase: phone?.status() ?? 'inactive', ...run?.status() }),
    async stop() {
      closed = true;
      await phone?.stop();
      await run?.drain();
      dispose();
    },
  };
}

export function homeClient(read) {
  const client = { ca: read('homes-ca.crt'), cert: read('homes-client.crt'), key: read('homes-client.key') };
  const { ca, cert, key } = client;
  const leaf = new X509Certificate(cert);
  const issuer = new X509Certificate(ca);
  check(issuer.ca && leaf.verify(issuer.publicKey) && !leaf.ca && leaf.subject === 'CN=bridge' &&
    leaf.keyUsage?.length === 1 && leaf.keyUsage[0] === '1.3.6.1.5.5.7.3.2' &&
    leaf.validFromDate <= new Date() && leaf.validToDate > new Date() &&
    leaf.checkPrivateKey(createPrivateKey(key)) &&
    issuer.fingerprint256 !== new X509Certificate(read('ca.crt')).fingerprint256 &&
    !leaf.checkPrivateKey(createPrivateKey(read('tls.key'))));
  return client;
}

// Read independent policy on every admission and release; a missing or revoked
// file denies traffic. Only the receiver gets its home-specific model credential.
export function familyPermit(config, p, home, kind, revision) {
  if (p?.family !== true || p.enabled !== true || p.revision !== revision || !dns(p.sharedHome)) return false;
  if (config.mode === 'receiver') {
    return config.family === true && !config.probeHome && !config.privateChat &&
      config.home === home && home === p.sharedHome && kind === 'group' && p.homes?.[home] === 'group';
  }
  if (config.mode !== 'family' || p.sharedHome !== config.scope.sharedHome || p.privateChat !== true ||
      config.probeHome !== p.probeHome || !dns(p.probeHome) || p.probeHome === p.sharedHome) return false;
  familyScope(config, p.scope);
  if (kind === 'participant') return p.homes?.[home] === 'child' && Array.isArray(p.childParticipants) && p.childParticipants.includes(home);
  return p.homes?.[home] === kind && (kind === 'group' && home === p.sharedHome || kind === 'adult' && home === p.probeHome);
}

// Only the private receiver sidecar shares the network namespace of its home.
// A second independent trust root and key separate this hop from controller traffic.
export function personalRoute(config, read, deferred) {
  const { home, kind, revision, personalDM } = config;
  check(config.mode === 'receiver' && config.privateChat === true && config.family === undefined &&
    kind === 'adult' && dns(home) && config.probeHome === home && personalDM && personalDM.key !== config.key &&
    Number.isInteger(personalDM.port) && personalDM.port > 1024 && personalDM.port <= 65535);
  const client = endpoint({ home, kind, revision, key: key(personalDM.key) });
  const tls = { ca: read('dm-ca.crt'), cert: read('dm-client.crt'), key: read('dm-client.key'), peer: `dm-${home}` };
  const cert = new X509Certificate(tls.cert);
  check(cert.subject === `CN=receiver-${home}` && cert.checkPrivateKey(createPrivateKey(tls.key)) &&
    cert.keyUsage?.length === 1 && cert.keyUsage[0] === '1.3.6.1.5.5.7.3.2' &&
    new X509Certificate(tls.ca).fingerprint256 !== new X509Certificate(read('ca.crt')).fingerprint256);
  const url = `https://127.0.0.1:${personalDM.port}/exchange`;
  const forward = message => client.send(message, envelope => post({ tls, url, envelope }));
  if (config.deferred === undefined || config.deferred === false) return forward;
  // Programmatic capability only. Never interpret a DM, reply or JSON as an
  // instruction to schedule a send. No implicit downgrade on failed opt-in.
  check(config.deferred === true && Buffer.isBuffer(deferred?.resultKey) &&
    !deferred.resultKey.equals(key(config.key)) && !deferred.resultKey.equals(key(personalDM.key)));
  return Object.defineProperty(forward, 'deferred', { value: openDeferred(home, revision, deferred) });
}

export async function serve({ root = '/run/whatsapp', dir = '/state', host = '0.0.0.0', port = 8443 } = {}) {
  const read = name => readFileSync(join(root, name));
  const config = JSON.parse(read('config.json'));
  // The installed service has no independent native proof or release RPCs.
  check(config.deferred === undefined || config.deferred === false);
  const permitted = (home, kind, revision) => {
    try {
      const p = JSON.parse(read('policy.json'));
      if (config.personalDM !== undefined || p.personalDM !== undefined) {
        if (p.personalDM !== true || !config.personalDM || config.mode !== 'receiver' || p.family !== undefined) return false;
      }
      if (config.mode === 'family' || config.family !== undefined || p.family !== undefined) return familyPermit(config, p, home, kind, revision);
      if (config.mode !== 'receiver') familyScope(config, p.scope);
      if (config.mode === 'private' || config.privateChat !== undefined || p.privateChat !== undefined) {
        if (p.privateChat !== true || !dns(config.probeHome) ||
            !(config.mode === 'private' || (config.mode === 'receiver' && config.privateChat === true))) return false;
      }
      if (config.mode === 'probe' || config.probeHome !== undefined || p.probeHome !== undefined) {
        if (!dns(config.probeHome) || p.probeHome !== config.probeHome ||
            !['probe','private','receiver'].includes(config.mode) || home !== p.probeHome || kind !== 'adult') return false;
      }
      if (!dns(p.sharedHome) || (kind === 'group') !== (home === p.sharedHome)) return false;
      return p.revision === revision && Object.hasOwn(p.homes, home) && p.homes[home] === kind && p.enabled === true;
    } catch { return false; }
  };
  const tls = { ca: read('ca.crt'), cert: read('tls.crt'), key: read('tls.key') };
  let service, listener;
  if (config.mode === 'receiver') {
    const { home, kind, revision, model } = config;
    check(dns(home));
    if (config.family) check(permitted(home, kind, revision));
    const personalDM = config.personalDM === undefined ? undefined : personalRoute(config, read);
    if (personalDM) check(permitted(home, kind, revision));
    const receiver = homeReceiver({ personalDM, family: config.family === true, speech: config.family === true ? { stt:'qwen3-asr-1.7b', tts:'qwen3-tts-1.7b', voice:'jarvis' } : undefined,
      home, kind, revision, model, probe: config.probeHome !== undefined, privateChat: config.privateChat === true, key: key(config.key), path: join(dir, 'claims.sqlite'),
      baseUrl: 'http://model-proxy.ai.svc.cluster.local:8317/v1', apiKey: personalDM ? undefined : readFileSync('/etc/manolo-model/api-key', 'utf8').trim(),
      permitted: (role, rev) => permitted(home, role, rev) });
    service = { handle: receiver.receive, stop: receiver.close };
    tls.peer = 'bridge';
  } else {
    if (config.mode === 'family') check(permitted(config.scope.sharedHome, 'group', config.revision) && permitted(config.probeHome, 'adult', config.revision));
    else if (['probe','private'].includes(config.mode)) check(permitted(config.probeHome, 'adult', config.revision));
    else check(config.mode === 'stage' || config.homes.every(h => permitted(h.home, h.kind, config.revision)));
    // The operator listener has a server-only certificate. Never reuse that
    // private key or its trust root when connecting to a home.
    const outbound = ['serve','probe','private','family'].includes(config.mode) ? homeClient(read) : undefined;
    service = controller({ config, dir, tls: outbound, permitted });
    tls.peer = 'gateway';
  }
  try {
    listener = await listen({ tls, host, port, media: config.mode === 'receiver' && config.family === true, handle: service.handle });
    const stop = async () => {
      listener.close();
      listener.closeAllConnections();
      await service.stop();
    };
    process.once('SIGTERM', () => stop().then(() => process.exit(0), () => process.exit(1)));
    await service.start?.();
    return { listener, stop };
  } catch {
    listener?.close();
    await service.stop();
    throw Error('Service startup failed');
  }
}
if (import.meta.main) {
  process.umask(0o077);
  process.on('uncaughtException', () => process.exit(1));
  process.on('unhandledRejection', () => process.exit(1));
  serve().catch(() => { console.error('WhatsApp service unavailable'); process.exit(1); });
}
