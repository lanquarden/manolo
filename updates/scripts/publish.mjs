// CI only. No signing material, registry write credential or release source tree goes into the home image.
import { createPrivateKey, sign } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRegistry, manifestDigest } from '../oci.mjs';
import { describe, digestPattern, hostVersion, sha256, signedBytes, verifyArtifact, verifyPredecessor, verifyRelease } from '../release.mjs';

import { kurowireArtifact } from './kurowire.mjs';
import { usageArtifact } from '../../assistant/usage-proof/artifact.mjs';

const catalog = [
  { dir: 'home/plugin', capabilities: ['checkpoints'], changes: 'Personal work and checkpoint decisions.' },
  { dir: 'household/plugin', capabilities: ['household', 'calendar'], changes: 'Shared shopping and weekend availability.' },
  { dir: 'assistant/plugin', capabilities: ['assistant'], changes: 'Personal assistant app: chat, reminders, tasks, feedback and the Home tile.' },
  { dir: 'decisions/plugin', capabilities: ['classify'], changes: 'Classify JSON via Jev on the home model proxy.' },
  { dir: 'identity/admin', capabilities: ['co-owner-sign-in'], changes: 'Optional sign-in for an enrolled additional owner.' },
  { dir: 'updates/skills/manolo-updates', name: 'manolo-updates', version: '1.1.2',
    capabilities: ['update-request'], changes: 'Check local updates and guide branch testing, CI promotion and fleet rollout.' },
];

export async function build(root = fileURLToPath(new URL('../../', import.meta.url))) {
  const artifacts = await Promise.all(catalog.map(async entry => {
    const dir = join(root, entry.dir);
    const kind = entry.name ? 'skill' : 'plugin';
    const { name, version } = kind === 'plugin' ? JSON.parse(await readFile(join(dir, 'plugin.json'), 'utf8')) : entry;
    const files = [];
    // Closed source trees only. Stock Roam supplies the host modules; no package installation hooks.
    for (const file of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : 1)) {
      if (['package.json', 'tsconfig.json', 'README.md'].includes(file.name)) continue;
      if (!file.isFile() || !/^(?:plugin\.json|SKILL\.md|[\w.-]+\.(?:tsx?|css))$/.test(file.name)) {
        throw Error(`Unapproved build input: ${entry.dir}/${file.name}`);
      }
      const bytes = await readFile(join(dir, file.name));
      files.push({ path: file.name, sha256: sha256(bytes), content: bytes.toString('base64') });
    }
    return verifyArtifact({ name, kind, version, files, capabilities: entry.capabilities, changes: entry.changes,
      requiresRoam: hostVersion, apiVersion: 1, storageVersion: 1 });
  }));
  return [...artifacts, await kurowireArtifact(root), await usageArtifact(join(root, 'assistant', 'usage-proof'))];
}

async function store(registry, artifact) {
  const tag = `${artifact.name}-${artifact.version}`;
  let existing;
  try { existing = await registry.get(tag, 'artifact'); }
  catch (error) { if (error.status !== 404) throw error; }
  if (existing && JSON.stringify(existing.value) !== JSON.stringify(artifact)) {
    throw Error(`Bump the independently published version of ${artifact.name}`);
  }
  const digest = existing?.digest ?? await registry.put(tag, 'artifact', artifact);
  const roundTrip = await registry.get(digest, 'artifact');
  if (JSON.stringify(roundTrip.value) !== JSON.stringify(artifact)) throw Error('Registry read-back mismatch');
  return digest;
}

// Only the OCI adapter's missing-manifest response establishes an empty channel.
// Compare the complete envelope digest, including when rechecking after staging.
async function head(registry, channel) {
  let row;
  try { row = await registry.get(channel, 'release'); }
  catch (error) { if (error.status === 404) return; throw error; }
  if (!row?.value || manifestDigest('release', row.value) !== row.digest) throw Error('Invalid channel head');
  return row;
}

async function publish(registry, manifest, pem, transitionFrom, artifacts = []) {
  if (transitionFrom !== undefined) {
    if (typeof transitionFrom !== 'string' || !digestPattern.test(transitionFrom)) throw Error('Invalid transition digest');
    manifest.transitionFrom = transitionFrom;
  }
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== 'ed25519') throw Error('Expected an Ed25519 signing key');
  const signature = sign(null, signedBytes(manifest), key).toString('base64');
  const envelope = { manifest, signature };
  verifyRelease(envelope, { [manifest.channel]: key }, manifest.channel);
  const prior = await head(registry, manifest.channel);
  if (transitionFrom && prior?.digest !== transitionFrom) {
    throw Error('Transition head mismatch');
  }
  let retry = false;
  if (prior) {
    const verifyHead = transitionFrom ? verifyPredecessor : verifyRelease;
    const last = verifyHead(prior.value, { [manifest.channel]: key }, manifest.channel);
    if (last.artifacts.some(a => a.name === 'manolo.usage') && !manifest.artifacts.some(a => a.name === 'manolo.usage')) {
      throw Error('Refusing to drop Usage from an active catalog');
    }
    retry = JSON.stringify(last) === JSON.stringify(manifest);
    if (!retry && last.sequence >= manifest.sequence) throw Error('Refusing to rewind a channel');
  }
  // Stage only after both releases and the forward sequence have passed.
  for (const [i, artifact] of artifacts.entries()) {
    const stored = await store(registry, artifact);
    if (stored !== manifest.artifacts[i].digest) throw Error('Unexpected artifact digest');
  }
  // Detect drift, not a CAS: keep one writer per channel.
  async function unchanged() {
    if ((await head(registry, manifest.channel))?.digest !== prior?.digest) throw Error('Channel head changed');
  }
  await unchanged();
  if (retry) return prior.digest;
  // Retain a unique tag so past pinned manifests survive registry garbage collection.
  const digest = await registry.put(`${manifest.channel}-${manifest.sequence}`, 'release', envelope);
  await unchanged();
  const current = await registry.put(manifest.channel, 'release', envelope);
  if (digest !== current) throw Error('Unexpected non-deterministic release digest');
  return digest;
}

export async function canary({ registry, artifacts, sequence, commit, key, transitionFrom }) {
  const members = artifacts.map(item => ({ ...describe(verifyArtifact(item)), digest: manifestDigest('artifact', item) }));
  return publish(registry, { schema: 1, commit, sequence, channel: 'canary', artifacts: members }, key, transitionFrom, artifacts);
}

export async function promote({ registry, digest, canaryKey, key, sequence, transitionFrom }) {
  if (!digestPattern.test(digest)) throw Error('Promotion requires an immutable canary digest');
  const source = await registry.get(digest, 'release');
  const canary = verifyRelease(source.value, { canary: canaryKey }, 'canary');
  for (const member of canary.artifacts) verifyArtifact((await registry.get(member.digest, 'artifact')).value, member);
  // A canary's predecessor is not the stable channel's predecessor.
  const { transitionFrom: _canaryHead, ...tested } = canary;
  return publish(registry, { ...tested, channel: 'stable', sequence, promotedFrom: digest }, key, transitionFrom);
}

if (import.meta.main) {
  const env = process.env;
  if (env.TRANSITION_FROM && env.GITHUB_EVENT_NAME !== 'workflow_dispatch') {
    throw Error('Host transition requires workflow_dispatch');
  }
  const registry = createRegistry({ repository: env.MANOLO_UPDATE_REPOSITORY, username: env.GITHUB_ACTOR, password: env.GITHUB_TOKEN });
  const config = { registry, transitionFrom: env.TRANSITION_FROM || undefined, key: env.MANOLO_SIGNING_KEY, sequence: Number(env.GITHUB_RUN_NUMBER) };
  const action = process.argv[2];
  if (action === 'canary') console.log(await canary({ ...config, commit: env.GITHUB_SHA, artifacts: await build() }));
  else if (action === 'stable') console.log(await promote({ ...config, digest: env.CANARY_DIGEST, canaryKey: env.CANARY_PUBLIC_KEY }));
  else throw Error('Use canary or stable');
}
