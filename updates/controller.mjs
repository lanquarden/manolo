// One serialized pull loop for one home. No cluster API, cross-home requests or writable registry credentials.
import { once } from 'node:events';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { install, recover, stageStartup, stageUsageSubset, readReceipt, saveReceipt, verifyInstalled } from './install.mjs';
import { createRegistry, manifestDigest } from './oci.mjs';
import { hostVersion, checkPolicy, select, verifyArtifact, verifyPredecessor, verifyRelease } from './release.mjs';
import { commands, socketPath } from './request.mjs';

const read = file => readFile(file, 'utf8');
async function settings(env) {
  const policy = checkPolicy(JSON.parse(await read(env.MANOLO_UPDATE_POLICY)));
  const keys = {};
  for (const name of ['stable', 'canary']) keys[name] = await read(join(env.MANOLO_UPDATE_KEYS, `${name}.pem`));
  const dir = env.MANOLO_UPDATE_CREDENTIALS;
  const registry = createRegistry({ repository: env.MANOLO_UPDATE_REPOSITORY,
    username: dir && (await read(join(dir, 'username'))).trim(), password: dir && (await read(join(dir, 'password'))).trim() });
  return { policy, keys, registry };
}

// Probe the actual loaded server facets. Neither endpoint returns personal data.
export async function healthCheck(origin, artifacts) {
  for (const item of artifacts) {
    if (item.kind !== 'plugin') continue;
    const result = await fetch(`${origin}/__manolo/health/${item.name}`, {
      headers: { origin }, redirect: 'error', signal: AbortSignal.timeout(6000),
    });
    if (!result.ok || (await result.json()).ok !== true) throw Error('Plugin health check failed');
  }
}

function summarize(entry) {
  if (!entry) return null;
  const { commit, sequence, channel } = entry.envelope.manifest;
  return { digest: entry.digest, commit, sequence, channel,
    versions: Object.fromEntries(entry.artifacts.map(item => [item.name, item.version])) };
}

async function candidate({ registry, keys, policy }, state, rollback) {
  const ref = policy.digest ?? policy.channel;
  const saved = rollback ? state.previous : undefined;
  if (rollback && (!saved || policy.channel === 'pinned')) throw Error('No permitted rollback');
  const { digest, value: envelope } = saved ? { digest: saved.digest, value: saved.envelope } : await registry.get(ref, 'release');
  const manifest = verifyRelease(envelope, keys, policy.channel);
  if (manifestDigest('release', envelope) !== digest) throw Error('Release digest mismatch');
  const seen = state.seen[policy.channel];
  if (!rollback && !policy.digest && seen && (manifest.sequence < seen.sequence ||
      (manifest.sequence === seen.sequence && digest !== seen.digest))) throw Error('Stale channel release');
  const selected = select(manifest, policy.grants);
  const artifacts = [];
  for (const descriptor of selected) {
    const cached = saved ? saved.artifacts : state.active?.artifacts;
    const copy = cached?.find(item => manifestDigest('artifact', item) === descriptor.digest);
    if (saved && !copy) throw Error('Rollback does not match current grants');
    const value = copy ?? (await registry.get(descriptor.digest, 'artifact')).value;
    if (manifestDigest('artifact', value) !== descriptor.digest) throw Error('Artifact digest mismatch');
    artifacts.push(verifyArtifact(value, descriptor));
  }
  return { digest, envelope, artifacts };
}

// Nothing under a managed path may run before local bytes and release identity
// agree. Disabled homes have no external trust anchor; never consult the registry.
export async function prepareStartup({ home, origin, env = process.env, usageProtocol }) {
  const { good, receipt, removingUsage } = await recover(home);
  const retainedUsage = good.some(item => item.name === 'manolo.usage');
  if (removingUsage && !retainedUsage) throw Error('Invalid Usage removal journal');
  if (!good.length) return;
  const active = receipt?.active;
  const { envelope, digest } = active;
  if (manifestDigest('release', envelope) !== digest) throw Error('Release digest mismatch');
  const config = env.MANOLO_UPDATE_REPOSITORY ? await settings(env) : null;
  if (retainedUsage && (!config || usageProtocol !== 1)) throw Error('Usage requires compatible enabled updater');
  const migrating = good[0].requiresRoam !== hostVersion;
  if (migrating && !config) throw Error('Disabled updater cannot migrate retained capabilities');
  const verifyHead = migrating ? verifyPredecessor : verifyRelease;
  const manifest = config
    ? verifyHead(envelope, config.keys, migrating ? envelope.manifest.channel : 'pinned')
    : envelope.manifest;
  const grants = config?.policy.grants ?? Object.fromEntries(good.map(item => [item.name, item.capabilities]));
  const selected = select(manifest, grants);
  const checkConfig = async () => {
    const latest = await settings(env);
    if (JSON.stringify([config.policy, config.keys]) !== JSON.stringify([latest.policy, latest.keys])) {
      throw Error('Policy changed during startup');
    }
  };
  const wantsUsage = Object.hasOwn(grants, 'manolo.usage');
  const toggle = wantsUsage !== retainedUsage;
  // A pre-fix failed hot removal restored the old files and marked the
  // exact smaller selection rejected. Treat that as unfinished withdrawal,
  // not permission to load the restored report or to skip integrity checks.
  const rejectedRemoval = retainedUsage && receipt.rejected === JSON.stringify([
    digest, good.filter(item => item.name !== 'manolo.usage').map(item => item.name),
  ]);
  if ((removingUsage || rejectedRemoval) && wantsUsage) throw Error('Usage removal incomplete');
  let expected = selected;
  if (toggle) {
    if (usageProtocol !== 1 || migrating || config?.policy.channel !== 'pinned' || config.policy.digest !== digest ||
        receipt.blocked === digest || (!rejectedRemoval && receipt.rejected === JSON.stringify([digest,selected.map(item => item.name)]))) {
      throw Error('Startup selection changed');
    }
    // Reconstruct the prior selection by changing exactly one component.
    // The full signed descriptor order, granted scopes and digests must match.
    const prior = { ...grants };
    if (retainedUsage) prior['manolo.usage'] = ['usage-read'];
    else delete prior['manolo.usage'];
    expected = select(manifest, prior);
    if (selected.some(item => item.capabilities.length !== grants[item.name].length ||
        grants[item.name].some(scope => !item.capabilities.includes(scope)))) {
      throw Error('Startup selection changed');
    }
  }
  if (expected.length !== good.length) throw Error('Startup selection changed');
  for (const [index, item] of good.entries()) {
    if (manifestDigest('artifact', item) !== expected[index].digest) throw Error('Artifact digest mismatch');
    if (!migrating) verifyArtifact(item, expected[index]);
  }
  if (toggle) {
    await checkConfig();
    const finish = await stageUsageSubset(home, good, receipt, retainedUsage);
    // Never install Usage at startup. The running updater must independently
    // fetch and verify any addition against the still-current policy.
    return () => finish(items => healthCheck(origin, items), checkConfig);
  }
  if (!migrating) return;
  // The old release is verified history only; never load it on the new host.
  const next = await candidate(config, receipt, false);
  const { channel, sequence } = next.envelope.manifest;
  if (channel !== manifest.channel || sequence <= manifest.sequence || next.digest === receipt.blocked ||
      receipt.rejected === JSON.stringify([next.digest, next.artifacts.map(item => item.name)])) {
    throw Error('Unexpected startup release');
  }
  await checkConfig();
  const commit = await stageStartup(home, next.artifacts);
  const seen = { ...receipt.seen };
  if (config.policy.channel !== 'pinned') seen[channel] = { sequence, digest: next.digest };
  return () => commit(async () => {
    await healthCheck(origin, next.artifacts);
    await checkConfig();
  }, { active: next, seen, last: { command: 'apply', digest: next.digest, ok: true, at: new Date().toISOString() } });
}

// Only allow catalog version numbers and the outcome bit out of the supervisor.
// Receipts are private and writable by the home owner; never forward raw status.
export function operationalMetrics(state) {
  const result = { roam: hostVersion };
  if (typeof state?.last?.ok === 'boolean') result.lastOK = state.last.ok;
  const artifacts = state?.active?.artifacts;
  if (Array.isArray(artifacts) && artifacts.length <= 64) {
    const versions = {};
    for (const item of artifacts) {
      if (!['manolo.assistant', 'manolo.home', 'manolo.household', 'manolo.decisions', 'manolo.admin', 'manolo-updates', 'manolo.kurowire', 'manolo.usage'].includes(item?.name) ||
          typeof item.version !== 'string' || !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(item.version)) return result;
      versions[item.name] = item.version;
    }
    result.versions = versions;
  }
  return result;
}

export async function startUpdates({ home, origin, env = process.env, exposeMetrics }) {
  const interval = Number(env.MANOLO_UPDATE_INTERVAL ?? 300);
  if (!Number.isInteger(interval) || interval < 30 || interval > 86400) throw Error('Invalid update interval');
  const dir = join(home, 'manolo/updates');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  let state = await readReceipt(home) ?? { seen: {} };
  exposeMetrics?.(() => operationalMetrics(state));
  async function save(next) {
    await saveReceipt(home, next);
    state = next;
  }
  let busy = false;
  let stopped = false;
  let channel;
  const status = () => ({ ok: true, channel, busy, active: summarize(state.active),
    previous: summarize(state.previous), blocked: state.blocked, last: state.last });

  async function run(command, automatic = false) {
    if (command === 'status') return status();
    if (busy || stopped) return { ok: false, reason: 'Updater busy' };
    busy = true;
    let reason = 'Invalid updater configuration';
    let next;
    const rollback = command === 'rollback';
    try {
      const config = await settings(env);
      channel = config.policy.channel;
      if (state.active?.artifacts.some(item => item.name === 'manolo.usage') &&
          !Object.hasOwn(config.policy.grants, 'manolo.usage')) {
        return {ok:false, reason:'Usage still active: stop the home before changing policy; restart pinned'};
      }
      reason = 'Release unavailable or verification failed';
      next = await candidate(config, state, rollback);
      if (state.blocked === next.digest) throw Error('Quarantined release');
      if (command === 'usage-check') {
        // Preflight only the inverse Usage selection on an already applied,
        // verified head. Neither a policy write nor an installation command.
        if (config.policy.channel !== 'pinned') throw Error('Pin the active digest for Usage preflight');
        if (state.active?.digest !== next.digest ||
            !await verifyInstalled({home, artifacts:next.artifacts})) throw Error('Apply the current selection first');
        const grants = { ...config.policy.grants };
        const enabled = Object.hasOwn(grants, 'manolo.usage');
        if (enabled) delete grants['manolo.usage'];
        else grants['manolo.usage'] = ['usage-read'];
        const preview = await candidate({ ...config, policy:{ ...config.policy, grants } }, state, false);
        if (preview.digest !== next.digest) throw Error('Channel changed during preflight');
        return { ok:true, action:enabled ? 'remove' : 'add', stopBeforePolicy:enabled, selector:'usage-read-v1', candidate:summarize(preview) };
      }
      if (command === 'check') return { ok: true, candidate: summarize(next) };
      const { digest, artifacts } = next;
      // Do not repeatedly hot-load broken code on every timer tick. A new
      // digest, changed selection or explicit local apply permits a retry.
      const selection = JSON.stringify([digest, artifacts.map(item => item.name)]);
      if (automatic && state.rejected === selection) return { ok: false, reason: 'Failed installation awaiting retry' };
      const seen = { ...state.seen };
      if (!rollback && channel !== 'pinned') seen[channel] = { sequence: next.envelope.manifest.sequence, digest };
      const same = state.active && JSON.stringify(state.active.artifacts) === JSON.stringify(artifacts);
      // Changing grants on a fixed digest isn't a new release. Don't let a
      // rollback to the same selection quarantine the one currently in use.
      if (rollback && (same || state.active.digest === digest)) throw Error('No permitted rollback');
      const unchanged = same && await verifyInstalled({ home, artifacts }).catch(() => false);
      reason = 'Apply or health check failed; inspect the home before retrying';
      // Do not race a grant, key or channel change while images are being downloaded.
      const latest = await settings(env);
      if (stopped || JSON.stringify([config.policy, config.keys]) !== JSON.stringify([latest.policy, latest.keys])) {
        throw Error('Policy changed during download');
      }
      const last = { command, digest, ok: true, at: new Date().toISOString() };
      if (unchanged && state.active.digest === digest) {
        if (state.seen[channel]?.digest !== seen[channel]?.digest || !state.last?.ok) await save({ ...state, last, seen });
        return { ok: true, unchanged: true, active: summarize(next) };
      }
      const previous = same || state.active?.digest === digest ? state.previous : state.active;
      const receipt = { active: next, previous: rollback ? undefined : previous, seen, last,
        blocked: rollback ? state.active.digest : state.active?.digest === digest ? state.blocked : undefined };
      if (unchanged) {
        // A release of an unselected component must not reload this home's plugins.
        await save(receipt);
      } else {
        const involvesUsage = items => items?.some(item => item.name === 'manolo.usage');
        const health = async () => {
          await healthCheck(origin, artifacts);
          if (involvesUsage(artifacts) || involvesUsage(state.active?.artifacts)) {
            const current = await settings(env);
            if (stopped || JSON.stringify([config.policy, config.keys]) !== JSON.stringify([current.policy, current.keys])) {
              throw Error('Policy changed during apply');
            }
          }
        };
        try { await install({ home, artifacts, receipt, health }); }
        catch (error) {
          if (!rollback) state = { ...state, rejected: selection };
          throw error;
        }
        state = receipt;
      }
      return { ok: true, active: summarize(next) };
    } catch (error) {
      // Never expose registry responses, source, paths or credentials in logs or CLI responses.
      if (['Wrong channel', 'Untrusted release', 'Incompatible Roam, API or storage version', 'Stale channel release',
        'Configured component missing from release', 'Additional capability approval required', 'Policy changed during download',
        'No permitted rollback', 'Rollback does not match current grants', 'Quarantined release',
        'Pin the active digest for Usage preflight', 'Apply the current selection first', 'Invalid Usage policy',
        'Policy changed during apply',
        'Usage cannot accompany the assistant dashboard'].includes(error.message)) reason = error.message;
      const last = { command, ok: false, reason, digest: next?.digest, at: new Date().toISOString() };
      if (command !== 'check' && command !== 'usage-check') await save({ ...state, last });
      return last;
    } finally { busy = false; }
  }

  const socket = socketPath(home);
  await rm(socket, { force: true });
  const server = createServer({ allowHalfOpen: true }, client => {
    client.on('error', () => client.destroy());
    client.setTimeout(5000, () => client.destroy());
    let command = '';
    client.on('data', chunk => { command += chunk; if (command.length > 16) client.destroy(); });
    client.on('end', async () => {
      client.setTimeout(0);
      if (!commands.includes(command)) return client.end('{"ok":false}');
      try { client.end(JSON.stringify(await run(command))); }
      catch { client.end('{"ok":false,"reason":"Updater storage error"}'); }
    });
  });
  server.listen(socket);
  await once(server, 'listening');
  const refresh = () => run('apply', true).then(result => {
    if (!result.ok) console.error(`Capability update: ${result.reason}`);
  }).catch(() => console.error('Capability updater storage error'));
  const timer = setInterval(refresh, interval * 1000);
  void refresh();
  return () => { stopped = true; clearInterval(timer); server.close(); };
}
