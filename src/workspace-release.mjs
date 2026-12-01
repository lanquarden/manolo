import { createHash, createPublicKey, sign, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const WORKSPACE_PATH = '/v1/workspace';
export const WORKSPACE_WIRE_LIMIT = 512 * 1024;
export const WORKSPACE_DIR = new URL('./web/', import.meta.url);
export const WORKSPACE_FILES = Object.freeze({
  'index.html': 'text/html; charset=utf-8',
  'style.css': 'text/css; charset=utf-8',
  'theme.js': 'text/javascript; charset=utf-8',
  'app.js': 'text/javascript; charset=utf-8',
  'markdown.mjs': 'text/javascript; charset=utf-8',
  'pending-turn.mjs': 'text/javascript; charset=utf-8',
});
const FILES = Object.keys(WORKSPACE_FILES);
const message = id => Buffer.from(`manolo-workspace-v1\n${id}\n`);
const base64url = (value, bytes) => typeof value === 'string' &&
  value.length === Math.ceil(bytes * 4 / 3) && /^[A-Za-z0-9_-]+$/.test(value) &&
  Buffer.from(value, 'base64url').toString('base64url') === value;

export function workspacePublicKey(x) {
  if (!x) return undefined;
  if (!base64url(x, 32)) throw new Error('MANOLO_WORKSPACE_PUBLIC_KEY must be an Ed25519 public JWK x value.');
  return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' });
}

export function workspaceBundle(read = name => readFileSync(new URL(name, WORKSPACE_DIR))) {
  const assets = Object.fromEntries(FILES.map(name => [name, read(name).toString('base64')]));
  const text = JSON.stringify(assets);
  if (Buffer.byteLength(text) > WORKSPACE_WIRE_LIMIT - 1024) throw new Error('Workspace bundle is too large.');
  const id = createHash('sha256').update(text).digest('hex');
  return { assets, id };
}

export function approveWorkspace(id, privateKey) {
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('Workspace signing requires an Ed25519 key.');
  return sign(null, message(id), privateKey).toString('base64url');
}

export function approvedWorkspace(id, approval, publicKey) {
  return publicKey !== undefined && base64url(approval, 64) && verify(null, message(id), publicKey, Buffer.from(approval, 'base64url'));
}

export function verifyWorkspace({ assets, approval } = {}, bakedId, publicKey) {
  if (!assets || Object.keys(assets).length !== FILES.length) throw new Error('Invalid workspace bundle.');
  const files = Object.fromEntries(FILES.map(name => {
    const value = Object.hasOwn(assets, name) && assets[name];
    if (typeof value !== 'string') throw new Error('Invalid workspace asset.');
    return [name, Buffer.from(value, 'base64')];
  }));
  const { id } = workspaceBundle(name => files[name]);
  if (id !== bakedId && !approvedWorkspace(id, approval, publicKey)) throw new Error('Workspace bundle is not approved.');
  return { id, files };
}

export function workspaceHtml(bytes, id) {
  // Root navigation and its module graph must not mix releases if the worker switches between requests.
  return bytes.toString('utf8').replace(/(["'])\/(style\.css|theme\.js|app\.js)\1/g,
    (_, quote, asset) => `${quote}/workspace/${id}/${asset}${quote}`);
}

// --- Next workspace bundle (next-v2) -------------------------------------------------------------------------------
//
// The legacy bundle above is six fixed names under `src/web/`, capped at 512 KiB and signed in the
// `manolo-workspace-v1` domain. A Next static export is a different shape - one `index.html` plus hashed
// `_next/static/**` chunks - and a different size class, so it gets its own wire format, its own id preimage and its
// own signature domain. Nothing above changes: a legacy bundle still verifies byte for byte, and a v2 bundle can never
// be read as a legacy one because the format string is part of the id and of both signed messages.

export const WORKSPACE_NEXT_FORMAT = 'next-v2';
// 3 MiB of decoded bytes is 4 MiB of base64, which leaves room under this 5 MiB wire budget for paths and envelope.
export const WORKSPACE_NEXT_WIRE_LIMIT = 5 * 1024 * 1024;
export const WORKSPACE_NEXT_LIMITS = Object.freeze({
  files: 128,
  fileBytes: 1024 * 1024,
  totalBytes: 3 * 1024 * 1024,
});
// The relay's packaged-build loader reads the same budget under this name; both are the one frozen object so the two
// entry points cannot drift apart.
export const NEXT_WORKSPACE_LIMITS = WORKSPACE_NEXT_LIMITS;

// Typed by extension, never sniffed: a Next export's chunks are JavaScript and its stylesheets are CSS, and nothing
// else in a static export has any business being executable or cached on this route.
const NEXT_TYPES = Object.freeze({
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
});
const NEXT_ASSET_ROOT = '_next/static/';
const NEXT_SEGMENT = /^[A-Za-z0-9._-]+$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const BUNDLE_ID = /^[0-9a-f]{64}$/;
// Both budgets are converted to their encoded width so a hostile string is bounded before it is ever decoded.
const MAX_BASE64_FILE = Math.ceil(WORKSPACE_NEXT_LIMITS.fileBytes / 3) * 4;
const MAX_BASE64_TOTAL = Math.ceil(WORKSPACE_NEXT_LIMITS.totalBytes / 3) * 4;
const MAX_NAME_BYTES = 512;
const nextMessage = id => Buffer.from(`manolo-next-workspace-v2\n${id}\n`);
const byName = (a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);

// `index.html` or `_next/static/` plus at least one path segment, ASCII only, with no empty, `.` or `..` segment and a
// typed JS/CSS extension. A query string, percent escape, backslash, NUL or non-ASCII byte cannot survive this, so a
// name is also safe as an object key, a manifest key and a URL path.
function nextAssetName(name) {
  if (typeof name !== 'string' || name.length === 0 || Buffer.byteLength(name) > MAX_NAME_BYTES) return false;
  if (name === 'index.html') return true;
  if (!name.startsWith(NEXT_ASSET_ROOT)) return false;
  const rest = name.slice(NEXT_ASSET_ROOT.length);
  if (rest === '') return false;
  if (rest.split('/').some(segment => segment === '' || segment === '.' || segment === '..' || !NEXT_SEGMENT.test(segment))) return false;
  const dot = rest.lastIndexOf('.');
  if (dot <= rest.lastIndexOf('/') + 1 || dot === rest.length - 1) return false;
  return Object.hasOwn(NEXT_TYPES, rest.slice(dot + 1).toLowerCase());
}

export function nextWorkspaceType(name) {
  if (!nextAssetName(name)) return undefined;
  return name === 'index.html' ? NEXT_TYPES.html : NEXT_TYPES[name.slice(name.lastIndexOf('.') + 1).toLowerCase()];
}

// Standard base64 with padding, and only if it round-trips: Node's decoder is lenient, so a name or an asset whose
// encoding is not the one this module would produce is refused rather than silently normalised into a different id.
function canonicalBase64(value) {
  return typeof value === 'string' && value.length % 4 === 0 && BASE64.test(value) &&
    Buffer.from(value, 'base64').toString('base64') === value;
}

// Sorted path, digest and decoded size per file, plus the format and the commit. The id is a fingerprint of exactly the
// bytes a browser will run, and the revision is inside it, so the same bytes cannot be relabelled as another commit and
// a formatless bundle cannot share an id with a Next one.
function nextId(revision, entries) {
  const hash = createHash('sha256');
  hash.update(`manolo-next-workspace-bundle-v2\n${WORKSPACE_NEXT_FORMAT}\n${revision}\n${entries.length}\n`);
  for (const [name, body] of entries) {
    hash.update(`${name}\n${createHash('sha256').update(body).digest('hex')}\n${body.length}\n`);
  }
  return hash.digest('hex');
}

export function nextWorkspaceBundle(revision, files) {
  if (typeof revision !== 'string' || !/^[0-9a-f]{40}$/.test(revision)) {
    throw new Error('Next workspace bundle needs a full commit SHA.');
  }
  if (!files || typeof files !== 'object' || Array.isArray(files)) {
    throw new Error('Next workspace bundle needs a mapping of file name to Buffer.');
  }
  const entries = Object.entries(files);
  if (entries.length > WORKSPACE_NEXT_LIMITS.files) {
    throw new Error(`The Next workspace has more than ${WORKSPACE_NEXT_LIMITS.files} files.`);
  }
  let total = 0;
  const bodies = entries.map(([name, body]) => {
    if (!nextAssetName(name)) throw new Error(`Next workspace asset path is not allowed: ${JSON.stringify(name)}`);
    if (!Buffer.isBuffer(body)) throw new Error(`Next workspace asset is not a Buffer: ${name}`);
    if (body.length > WORKSPACE_NEXT_LIMITS.fileBytes) {
      throw new Error(`Next workspace asset is larger than ${WORKSPACE_NEXT_LIMITS.fileBytes} bytes: ${name}`);
    }
    total += body.length;
    if (total > WORKSPACE_NEXT_LIMITS.totalBytes) {
      throw new Error(`The Next workspace is larger than ${WORKSPACE_NEXT_LIMITS.totalBytes} bytes.`);
    }
    return [name, body];
  }).sort(byName);
  if (!bodies.some(([name]) => name === 'index.html')) throw new Error('The Next workspace has no index.html.');
  const assets = Object.fromEntries(bodies.map(([name, body]) => [name, body.toString('base64')]));
  const bundle = { format: WORKSPACE_NEXT_FORMAT, revision, assets, id: nextId(revision, bodies) };
  if (Buffer.byteLength(JSON.stringify(bundle)) > WORKSPACE_NEXT_WIRE_LIMIT) {
    throw new Error('The Next workspace wire bundle is too large.');
  }
  return bundle;
}

// A detached approval in its own domain: a legacy `manolo-workspace-v1` signature over the same id is not accepted
// here, and a Next signature is not accepted as a legacy approval.
export function approveNextWorkspace(id, privateKey) {
  if (privateKey?.asymmetricKeyType !== 'ed25519') throw new Error('Next workspace signing requires an Ed25519 key.');
  if (typeof id !== 'string' || !BUNDLE_ID.test(id)) throw new Error('Invalid Next workspace bundle id.');
  return sign(null, nextMessage(id), privateKey).toString('base64url');
}

export function approvedNextWorkspace(id, approval, publicKey) {
  return publicKey !== undefined && base64url(approval, 64) &&
    verify(null, nextMessage(id), publicKey, Buffer.from(approval, 'base64url'));
}

// Live traffic always has the configured public key. The one exception is the local preview, where the artifact came
// from the same trusted checkout and only integrity is at stake - and there the id has to be supplied explicitly, and
// there is no approval to carry. When a key is present both checks run: the id must match and the detached approval
// must verify. A wire may not carry keys this module does not know, so an unknown format cannot hide behind an extra
// field.
export function verifyNextWorkspace(wire, publicKey, expectedId) {
  if (publicKey === undefined && expectedId === undefined) {
    throw new Error('Next workspace verification needs a public key or an expected bundle id.');
  }
  if (expectedId !== undefined && (typeof expectedId !== 'string' || !BUNDLE_ID.test(expectedId))) {
    throw new Error('Invalid expected Next workspace bundle id.');
  }
  if (!wire || typeof wire !== 'object' || Array.isArray(wire)) throw new Error('Invalid Next workspace bundle.');
  const shapes = publicKey === undefined
    ? [['format', 'revision', 'assets'], ['format', 'revision', 'assets', 'approval']]
    : [['format', 'revision', 'assets', 'approval']];
  const keys = Object.keys(wire);
  if (!shapes.some(shape => keys.length === shape.length && shape.every(key => Object.hasOwn(wire, key)))) {
    throw new Error('Invalid Next workspace bundle shape.');
  }
  if (wire.format !== WORKSPACE_NEXT_FORMAT) {
    throw new Error(`Unsupported Next workspace bundle format: ${JSON.stringify(wire.format)}`);
  }
  if (typeof wire.revision !== 'string' || !/^[0-9a-f]{40}$/.test(wire.revision)) {
    throw new Error('Next workspace bundle is not for a full commit SHA.');
  }
  const { assets } = wire;
  if (!assets || typeof assets !== 'object' || Array.isArray(assets)) throw new Error('Invalid Next workspace assets.');
  const names = Object.keys(assets);
  if (names.length > WORKSPACE_NEXT_LIMITS.files) {
    throw new Error(`The Next workspace has more than ${WORKSPACE_NEXT_LIMITS.files} files.`);
  }
  let encoded = 0;
  let total = 0;
  let wireBytes = 0;
  const bodies = names.map(name => {
    if (!nextAssetName(name)) throw new Error(`Next workspace asset path is not allowed: ${JSON.stringify(name)}`);
    const value = assets[name];
    if (typeof value !== 'string') throw new Error(`Invalid Next workspace asset: ${name}`);
    // Bound the encoded string before decoding it, per file and in total, then check the decoded size again.
    if (value.length > MAX_BASE64_FILE) {
      throw new Error(`Next workspace asset is larger than ${WORKSPACE_NEXT_LIMITS.fileBytes} bytes: ${name}`);
    }
    encoded += value.length;
    if (encoded > MAX_BASE64_TOTAL) {
      throw new Error(`The Next workspace is larger than ${WORKSPACE_NEXT_LIMITS.totalBytes} bytes.`);
    }
    wireBytes += Buffer.byteLength(name) + value.length + 16;
    if (wireBytes > WORKSPACE_NEXT_WIRE_LIMIT) throw new Error('The Next workspace wire bundle is too large.');
    if (!canonicalBase64(value)) throw new Error(`Invalid Next workspace asset encoding: ${name}`);
    const body = Buffer.from(value, 'base64');
    if (body.length > WORKSPACE_NEXT_LIMITS.fileBytes) {
      throw new Error(`Next workspace asset is larger than ${WORKSPACE_NEXT_LIMITS.fileBytes} bytes: ${name}`);
    }
    total += body.length;
    if (total > WORKSPACE_NEXT_LIMITS.totalBytes) {
      throw new Error(`The Next workspace is larger than ${WORKSPACE_NEXT_LIMITS.totalBytes} bytes.`);
    }
    return [name, body];
  }).sort(byName);
  if (!bodies.some(([name]) => name === 'index.html')) throw new Error('The Next workspace has no index.html.');
  const id = nextId(wire.revision, bodies);
  if (expectedId !== undefined && id !== expectedId) {
    throw new Error('Next workspace bundle does not match the expected id.');
  }
  if (publicKey !== undefined && !approvedNextWorkspace(id, wire.approval, publicKey)) {
    throw new Error('Next workspace bundle is not approved.');
  }
  return { id, revision: wire.revision, files: Object.fromEntries(bodies) };
}
