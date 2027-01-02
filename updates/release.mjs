// A channel signature covers the ordered combination, including every immutable OCI digest.
import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const hostVersion = JSON.parse(readFileSync(new URL('../node_modules/@earendil-works/pi-roam/package.json', import.meta.url))).version;
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const digestPattern = /^sha256:[a-f0-9]{64}$/;
const id = /^manolo[.-][a-z][a-z0-9-]{0,62}$/;
const grant = /^[a-z][a-z0-9-]{0,62}$/;
const validGrants = list => Array.isArray(list) && list.length > 0 && list.every(v => typeof v === 'string' && grant.test(v));
export const signedBytes = manifest => Buffer.from(`manolo-release-v1\n${JSON.stringify(manifest)}`);
export const artifactFields = ['name', 'kind', 'version', 'requiresRoam', 'apiVersion', 'storageVersion', 'capabilities', 'changes'];
export const describe = artifact => Object.fromEntries(artifactFields.map(field => [field, artifact[field]]));

function checkMetadata(item, requiredHost) {
  if (typeof item?.name !== 'string' || !id.test(item.name) ||
      !['plugin', 'skill'].includes(item.kind) || (item.kind === 'plugin') !== item.name.startsWith('manolo.') ||
      typeof item.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(item.version) ||
      !validGrants(item.capabilities) || typeof item.changes !== 'string' || !item.changes.trim()) {
    throw Error('Invalid artifact metadata');
  }
  if (item.requiresRoam !== requiredHost || item.apiVersion !== 1 || item.storageVersion !== 1) {
    throw Error('Incompatible Roam, API or storage version');
  }
}

export function verifyArtifact(value, descriptor = value) {
  checkMetadata(value, hostVersion);
  if (JSON.stringify(describe(value)) !== JSON.stringify(describe(descriptor)) ||
      !Array.isArray(value.files) || !value.files.length || value.files.length > 512) throw Error('Artifact mismatch');
  const paths = new Set();
  for (const { path, sha256: expected, content } of value.files) {
    if (typeof path !== 'string' || !/^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/.test(path) ||
        path.split('/').some(part => part.startsWith('.') || part === 'node_modules') || paths.has(path) ||
        typeof content !== 'string' || sha256(Buffer.from(content, 'base64')) !== expected) throw Error('Invalid artifact file');
    paths.add(path);
  }
  if (value.kind === 'plugin') {
    const manifest = value.files.find(file => file.path === 'plugin.json');
    if (!manifest || !paths.has('server.ts')) throw Error('Missing plugin manifest or server');
    const { name, version } = JSON.parse(Buffer.from(manifest.content, 'base64').toString());
    if (name !== value.name || version !== value.version) throw Error('Plugin identity mismatch');
  } else if (!paths.has('SKILL.md')) throw Error('Missing skill');
  return value;
}

export function verifyRelease(envelope, keys, channel) {
  return verifyForHost(envelope, keys, channel, hostVersion);
}

// Authenticated history only. Not a candidate for installation or promotion.
export function verifyPredecessor(envelope, keys, channel) {
  if (hostVersion !== '1.12.0' || !['canary', 'stable'].includes(channel)) throw Error('Unsupported host transition');
  return verifyForHost(envelope, keys, channel, '1.11.0');
}

function verifyForHost(envelope, keys, channel, requiredHost) {
  const { manifest, signature } = envelope;
  if (!['canary', 'stable'].includes(manifest?.channel) ||
      (channel !== 'pinned' && manifest.channel !== channel)) throw Error('Wrong channel');
  const key = createPublicKey(keys[manifest.channel]);
  if (key.asymmetricKeyType !== 'ed25519' || typeof signature !== 'string' ||
      !verify(null, signedBytes(manifest), key, Buffer.from(signature, 'base64'))) throw Error('Untrusted release');
  if (manifest.schema !== 1 || !Number.isSafeInteger(manifest.sequence) || manifest.sequence < 1 ||
      !/^[a-f0-9]{40}$/.test(manifest.commit) || !Array.isArray(manifest.artifacts) ||
      !manifest.artifacts.length || manifest.artifacts.length > 64) throw Error('Invalid release');
  const names = new Set();
  for (const item of manifest.artifacts) {
    checkMetadata(item, requiredHost);
    if (names.has(item.name) || !digestPattern.test(item.digest)) throw Error('Invalid release member');
    names.add(item.name);
  }
  return manifest;
}

export function checkPolicy(policy) {
  if (!['stable', 'canary', 'pinned'].includes(policy.channel) ||
      (policy.channel === 'pinned' ? !digestPattern.test(policy.digest) : policy.digest !== undefined) ||
      !policy.grants || Array.isArray(policy.grants) || typeof policy.grants !== 'object' ||
      !Object.entries(policy.grants).every(([name, list]) => id.test(name) && validGrants(list))) throw Error('Invalid home policy');
  // An old generic selector must see an unsatisfied scope, not a valid
  // subset grant. Only this controller translates the versioned opt-in.
  const usage = policy.grants['manolo.usage'];
  if (usage) {
    if (usage.length !== 1 || usage[0] !== 'usage-read-v1' || Object.hasOwn(policy.grants, 'manolo.assistant')) {
      throw Error('Invalid Usage policy');
    }
    return { ...policy, grants:{ ...policy.grants, 'manolo.usage':['usage-read'] } };
  }
  return policy;
}

export function select(manifest, grants) {
  // A new component is opt-in. A new permission on an enabled component blocks the entire update.
  const selected = manifest.artifacts.filter(item => Object.hasOwn(grants, item.name));
  if (selected.length !== Object.keys(grants).length) throw Error('Configured component missing from release');
  // Only constrain the new component. Existing signed selections are unchanged.
  const usage = selected.find(item => item.name === 'manolo.usage');
  if (usage) {
    if (Object.hasOwn(grants, 'manolo.assistant')) throw Error('Usage cannot accompany the assistant dashboard');
    if (usage.capabilities.length !== 1 || usage.capabilities[0] !== 'usage-read' ||
        !Array.isArray(grants[usage.name]) || grants[usage.name].length !== 1) {
      throw Error('Usage requires exactly usage-read');
    }
  }
  for (const item of selected) {
    if (!item.capabilities.every(scope => grants[item.name].includes(scope))) throw Error('Additional capability approval required');
  }
  return selected;
}
