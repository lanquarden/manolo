import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const MANIFEST = 'application/vnd.oci.image.manifest.v1+json';
const EMPTY = Buffer.from('{}');
const CONFIG = descriptor('application/vnd.oci.empty.v1+json', EMPTY);
const MAX_JSON = 32 * 1024 * 1024;
const MAX_METADATA = 64 * 1024;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const TAG = /^[\w][\w.-]{0,127}$/;

function mediaType(kind) {
  if (kind !== 'artifact' && kind !== 'release') throw new Error('Invalid OCI kind');
  return `application/vnd.manolo.${kind}.v1+json`;
}

function hash(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function descriptor(mediaType, bytes) {
  return { mediaType, digest: hash(bytes), size: bytes.length };
}

function encode(kind, value) {
  const type = mediaType(kind);
  const bytes = Buffer.from(JSON.stringify(value));
  if (bytes.length > MAX_JSON) throw new Error('OCI JSON exceeds size limit');
  const layer = descriptor(type, bytes);
  const manifest = Buffer.from(JSON.stringify({
    schemaVersion: 2, mediaType: MANIFEST, artifactType: type, config: CONFIG, layers: [layer],
  }));
  return { bytes, layer, manifest };
}

// Rebuild the publisher's exact descriptors when rechecking the local rollback copy.
export const manifestDigest = (kind, value) => hash(encode(kind, value).manifest);

function parse(bytes) {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('Invalid OCI JSON');
  }
}

// Do not surface signed URLs, response content, or underlying fetch errors.
async function request(url, options) {
  try {
    return await fetch(url, { ...options, redirect: 'manual', signal: options.signal ?? AbortSignal.timeout(30_000) });
  } catch {
    throw new Error('OCI request failed or timed out');
  }
}

function discard(response) {
  response.body?.cancel().catch(() => {});
}

function expect(response, status) {
  if (response.status !== status) {
    discard(response);
    throw new Error(`Unexpected OCI HTTP status ${response.status}`);
  }
}

async function read(response, limit) {
  expect(response, 200);
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > limit) break;
      chunks.push(chunk);
    }
  } catch {
    throw new Error('OCI download failed or timed out');
  }
  if (size > limit) throw new Error('OCI download exceeds size limit');
  return Buffer.concat(chunks, size);
}

function location(response, base) {
  discard(response);
  const target = response.headers.get('location');
  const url = target && URL.parse(target, base);
  if (!url || url.username || url.password || url.hash) throw new Error('Invalid OCI location');
  return url;
}

function checkDigest(response, actual) {
  const claimed = response.headers.get('docker-content-digest');
  if (claimed !== null && claimed !== actual) throw new Error('OCI digest mismatch');
}

export function createRegistry({ repository, username, password }) {
  const match = typeof repository === 'string' && /^(ghcr\.io|http:\/\/127\.0\.0\.1:[1-9]\d{0,4})\/(.+)$/.exec(repository);
  if (!match || match[2].length > 255 || !match[2].split('/').every(part => /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/.test(part))) {
    throw new Error('Invalid OCI repository');
  }
  const [, host, name] = match;
  const local = host !== 'ghcr.io';
  const origin = URL.parse(local ? host : `https://${host}`)?.origin;
  if (!origin) throw new Error('Invalid OCI repository');
  const root = `/v2/${name}/`;
  if (Boolean(username) !== Boolean(password)) throw new Error('Incomplete OCI credentials');

  // Each operation starts without credentials. Never trust a challenge to choose
  // the Basic auth destination, service or repository permission scope.
  function session(write, signal) {
    let bearer;
    return async (url, { method = 'GET', body, headers = {} } = {}) => {
      const send = () => request(url, { method, body, signal, headers: bearer ? { ...headers, Authorization: bearer } : headers });
      const response = await send();
      if (response.status !== 401 || bearer) return response;
      discard(response);
      const challenge = response.headers.get('www-authenticate') ?? '';
      const realm = /(?:^Bearer\s+|,\s*)realm="([^"]+)"/i.exec(challenge)?.[1];
      if (!/^Bearer\s/i.test(challenge) || realm !== `${origin}/token`) throw new Error('Unsafe OCI token challenge');
      const tokenUrl = new URL(realm);
      tokenUrl.searchParams.set('service', tokenUrl.host);
      tokenUrl.searchParams.set('scope', `repository:${name}:${write ? 'pull,push' : 'pull'}`);
      const auth = username ? { Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` } : {};
      const data = parse(await read(await request(tokenUrl, { headers: auth, signal }), MAX_METADATA));
      const token = data?.token ?? data?.access_token;
      if (typeof token !== 'string' || !/^[\w.~+/-]+=*$/.test(token)) throw new Error('Invalid OCI bearer token');
      bearer = `Bearer ${token}`;
      return send();
    };
  }

  async function upload(send, bytes, digest) {
    const start = `${origin}${root}blobs/uploads/`;
    const response = await send(start, { method: 'POST' });
    expect(response, 202);
    const url = location(response, start);
    // GHCR returns /blobs/upload/<id> even though the POST uses /uploads/.
    const uploadPath = ['uploads', 'upload'].some(part => url.pathname.startsWith(`${root}blobs/${part}/`));
    if (url.origin !== origin || !uploadPath || url.searchParams.has('digest')) {
      throw new Error('Unsafe OCI upload location');
    }
    // Preserve the registry's opaque upload state byte for byte.
    url.search += `${url.search ? '&' : '?'}digest=${digest}`;
    const result = await send(url, { method: 'PUT', body: bytes, headers: { 'Content-Type': 'application/octet-stream' } });
    discard(result);
    expect(result, 201);
    checkDigest(result, digest);
  }

  async function download(send, path, accept, limit, signal) {
    let url = new URL(`${origin}${root}${path}`);
    const headers = { Accept: accept };
    let response = await send(url, { headers });
    // Only a missing manifest establishes absence. A missing blob, token
    // endpoint or CDN object must not authorize reusing a version tag.
    if (accept === MANIFEST && response.status === 404) {
      discard(response);
      throw Object.assign(new Error('OCI manifest not found (404)'), { status: 404 });
    }
    for (let hop = 0; hop < 4 && [301, 302, 303, 307, 308].includes(response.status); hop++) {
      url = location(response, url);
      const safe = local ? url.protocol === 'http:' && url.hostname === '127.0.0.1'
        : url.origin === origin || url.origin === 'https://pkg-containers.githubusercontent.com';
      if (!safe) throw new Error('Unsafe OCI download redirect');
      response = await request(url, { headers, signal }); // Never forward bearer or answer CDN challenges.
    }
    // A validated layer may not yet be visible on this registry replica or CDN.
    // Never classify this as a missing manifest, even after the last attempt.
    if (accept === 'application/octet-stream' && response.status === 404) {
      discard(response);
      return undefined;
    }
    const bytes = await read(response, limit);
    const digest = hash(bytes);
    checkDigest(response, digest);
    return { bytes, digest };
  }

  return {
    async put(tag, kind, value) {
      if (typeof tag !== 'string' || !TAG.test(tag)) throw new Error('Invalid OCI tag');
      const { bytes, layer, manifest } = encode(kind, value);
      const send = session(true);
      await upload(send, EMPTY, CONFIG.digest);
      await upload(send, bytes, layer.digest);
      const response = await send(`${origin}${root}manifests/${tag}`, {
        method: 'PUT', body: manifest, headers: { 'Content-Type': MANIFEST },
      });
      discard(response);
      expect(response, 201);
      const digest = hash(manifest);
      checkDigest(response, digest);
      return digest;
    },

    async get(ref, kind) {
      if (typeof ref !== 'string' || !(TAG.test(ref) || DIGEST.test(ref))) throw new Error('Invalid OCI reference');
      const type = mediaType(kind);
      const signal = AbortSignal.timeout(30_000);
      const send = session(false, signal);
      const { digest, bytes } = await download(send, `manifests/${ref}`, MANIFEST, MAX_METADATA, signal);
      if (DIGEST.test(ref) && ref !== digest) throw new Error('OCI manifest digest mismatch');
      const manifest = parse(bytes);
      const config = manifest?.config;
      const layer = manifest?.layers?.[0];
      if (manifest?.schemaVersion !== 2 || manifest.mediaType !== MANIFEST || manifest.artifactType !== type ||
          config?.mediaType !== CONFIG.mediaType || config.digest !== CONFIG.digest || config.size !== CONFIG.size ||
          !Array.isArray(manifest.layers) || manifest.layers.length !== 1 || layer?.mediaType !== type ||
          typeof layer.digest !== 'string' || !DIGEST.test(layer.digest) || !Number.isSafeInteger(layer.size) ||
          layer.size < 1 || layer.size > MAX_JSON) throw new Error('Invalid OCI manifest, kind or layer size');
      // Restart at the registry, not a stale signed URL. Never resolve a moving tag again.
      const fetchLayer = () => download(send, `blobs/${layer.digest}`, 'application/octet-stream', layer.size, signal);
      let blob = await fetchLayer();
      for (const wait of [500, 1500]) {
        if (blob) break;
        try { await delay(wait, undefined, { signal }); }
        catch { throw new Error('OCI request failed or timed out'); }
        blob = await fetchLayer();
      }
      if (!blob) throw new Error('OCI layer unavailable (404)');
      if (blob.bytes.length !== layer.size) throw new Error('OCI layer size mismatch');
      if (blob.digest !== layer.digest) throw new Error('OCI layer digest mismatch');
      return { digest, value: parse(blob.bytes) };
    },
  };
}
