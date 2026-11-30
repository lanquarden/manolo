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
