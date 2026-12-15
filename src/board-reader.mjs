import { isDeepStrictEqual } from 'node:util';

export const pageSize = 25;
const MAX_BYTES = 1024 * 1024;
const TIMEOUT_MS = 2500;
const CHANNEL = /^[a-z][a-z0-9_-]{0,62}(?:\/[a-z][a-z0-9_-]{0,62})*$/;
const states = new Set(['waiting', 'ready', 'claimed', 'blocked', 'completed', 'failed', 'canceled']);
export const isBoardState = value => states.has(value);
const tail = /^([a-z]+)&limit=(\d+)(?:&label=manolo\.blueprint%3D[a-z][a-z0-9_-]{0,62})?(?:&after=([1-9]\d{0,15}))?$/;

// Only the two internal read shapes, never a URL resolved relative to the credential's origin.
function allowed(resource, channel) {
  if (typeof resource !== 'string') return false;
  const message = /^\/messages\/([1-9]\d{0,15})$/.exec(resource);
  if (message) return Number.isSafeInteger(Number(message[1]));
  const prefix = `/tasks?channel=${encodeURIComponent(channel)}&state=`;
  if (!resource.startsWith(prefix)) return false;
  const list = tail.exec(resource.slice(prefix.length));
  if (!list) return false;
  const [, state, limit, after] = list;
  return (state === 'all' || isBoardState(state)) && limit === String(pageSize + 1)
    && (!after || Number.isSafeInteger(Number(after)));
}

class BoardError extends Error {
  constructor(statusCode) {
    super(statusCode === 403 ? 'Board access denied' : statusCode === 404 ? 'Board resource not found' : 'Board unavailable');
    this.statusCode = statusCode;
  }
}

async function get(url, options, identity = false) {
  const response = await fetch(url, options);
  if (response.status !== 200) {
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403) throw new BoardError(403);
    if (!identity && response.status === 404) throw new BoardError(404);
    throw new BoardError(503);
  }

  // Bound actual bytes after decompression, including when there is no Content-Length.
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > MAX_BYTES) throw new BoardError(503);
    text += decoder.decode(chunk, { stream: true });
  }
  return JSON.parse(text + decoder.decode());
}

export async function readBoard({ url, channel, principal, token }, resource) {
  try {
    if (typeof channel !== 'string' || !CHANNEL.test(channel) || !allowed(resource, channel) ||
        typeof principal !== 'string' || !principal || typeof token !== 'string' || !token) {
      throw new BoardError(503);
    }
    const options = {
      method: 'GET', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { authorization: `Bearer ${token}`, 'x-board-can': `${channel}=read` },
    };
    const me = await get(`${url}/me`, options, true);
    if (me?.kind !== 'person' || me.principal !== principal || me.actor !== principal || me.profile !== null ||
        !isDeepStrictEqual(me.can, { [channel]: ['read'] })) {
      throw new BoardError(403);
    }
    return await get(`${url}${resource}`, options);
  } catch (error) {
    // Fetch and parser errors can quote credentials, endpoints or private response bytes.
    if (error instanceof BoardError) throw error;
    throw new BoardError(503);
  }
}
