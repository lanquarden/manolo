// The Memini client the runtime talks to: three REST calls and the environment they are configured from.
//
// The surface is deliberately as narrow as the API allows. Memini exposes memory CRUD, history, keys, admin and answer
// endpoints; none of them are here, so this module cannot quietly become a second memory surface inside a worker. What
// is here is exactly what a session needs: recall (search), a session-start briefing, and capture (remember).
//
// The two things that make a client dangerous are also the two things this module refuses to guess about:
//
//   - The credential. It rides on every request as `Authorization: Bearer`, so it is validated as a header value at
//     config load (printable ASCII, no whitespace, no CR/LF) rather than passed through to be smudged into a malformed
//     header. A value that fails that check is reported by variable name only: the message never repeats the secret, and
//     neither does the error stack.
//   - The base URL. MEMINI_BASE_URL must be an HTTP(S) origin. Credentials, a path prefix, a query or a fragment are
//     refused, because this client joins `/v1/...` onto it verbatim: a base URL carrying a query or a path prefix would
//     silently change which endpoint is called, and credentials in it would be a second, unaudited way to authenticate.
//     Plaintext HTTP is allowed - a loopback or in-cluster Memini is a normal deployment - but the URL is the caller's to
//     choose, not this module's to rewrite.
//
// Errors are generic by construction (see MeminiError). Memini's error bodies quote the memory, the namespace or the
// credential that failed, and a worker that logs or re-throws them leaks all three. A caller that needs to degrade
// (recall returns nothing, capture is skipped) can branch on `status`; nothing else about the exchange is exposed.

export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 2500;
// Matches Memini's own client bound: the server accepts 1-256 bytes per namespace, and the client is stricter because
// the namespace is an HTTP header value, not a body field.
export const MAX_NAMESPACE_BYTES = 256;

const CREDENTIAL = /^[\x21-\x7e]{1,4096}$/;
const BASE_URL_ERROR = 'MEMINI_BASE_URL must be a plain HTTP(S) origin: no credentials, path, query, or fragment';
const CREDENTIAL_ERROR = 'MEMINI_API_KEY must be printable ASCII with no whitespace';
const PAIR_ERROR = 'Set both MEMINI_BASE_URL and MEMINI_API_KEY, or neither';
const REQUEST_ERROR = 'Memini request failed';
const TIMEOUT_ERROR = 'Memini timeout must be a positive number of milliseconds';
const FETCH_ERROR = 'Memini fetch implementation must be a function';

// The GET briefing endpoint takes no body, so a caller's object is mapped onto this documented query surface. Anything
// else is refused instead of forwarded: an unknown key would be silently dropped by the server and look like a setting
// that does not work.
const BRIEFING_PARAMS = new Set([
  'per_section', 'per_section_pinned', 'per_section_facts', 'per_section_procedures', 'per_section_recent',
  'scope', 'namespaces', 'format', 'children', 'max_tokens',
]);

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Name only, never a value: an operator fixes an env var by its name, and a rejected base URL may carry the very
// credential a message would otherwise print.
export class MeminiConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MeminiConfigError';
  }
}

// Status-only on purpose. The message is a constant, the fetch reason is discarded, and no `cause` is attached: a
// response body, a URL, or an undici error can each quote a credential, and a worker's log is the wrong place to find
// out. `status` is the one fact a caller can act on.
export class MeminiError extends Error {
  constructor(status) {
    super(REQUEST_ERROR);
    this.name = 'MeminiError';
    if (status !== undefined) this.status = status;
  }
}

function originOf(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new MeminiConfigError(BASE_URL_ERROR);
  }
  const plain = (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password &&
    url.pathname === '/' && !url.search && !url.hash;
  // `origin` also canonicalises the default port and case, so two spellings of one server compare equal downstream.
  if (!plain) throw new MeminiConfigError(BASE_URL_ERROR);
  return url.origin;
}

function credentialOf(value) {
  if (typeof value !== 'string' || !CREDENTIAL.test(value)) throw new MeminiConfigError(CREDENTIAL_ERROR);
  return value;
}

const configured = value => typeof value === 'string' && value.trim() !== '' ? value : undefined;

/**
 * Read the Memini env pair. Absent means absent: an empty or whitespace-only value is not a configuration, so a worker
 * with no Memini deployed gets `undefined` and can skip memory entirely. Half a pair is a deployment bug that would
 * otherwise surface as a silent 401 on every turn, so it throws here, at startup, naming both variables.
 */
export function readMeminiConfig(env = process.env) {
  const baseUrl = configured(env?.MEMINI_BASE_URL);
  const apiKey = configured(env?.MEMINI_API_KEY);
  if (baseUrl === undefined && apiKey === undefined) return undefined;
  if (baseUrl === undefined || apiKey === undefined) throw new MeminiConfigError(PAIR_ERROR);
  return { baseUrl: originOf(baseUrl), apiKey: credentialOf(apiKey) };
}

// Store and send the same identity: reject forms the server would trim, normalise, or replace with its default.
export function isMemoryNamespace(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_NAMESPACE_BYTES &&
    !/[^\x20-\x7e]/.test(value) && value === value.trim() && !/^\/|\/$|\/\//.test(value);
}

// A JSON body is passed through as the caller wrote it - the server owns payload validation - but the one field the API
// marks required is checked here, so a missing `query` is a programming error at the call site rather than a 400 whose
// reason the caller cannot read (see MeminiError).
function jsonBody(required, body) {
  if (!isObject(body) || typeof body[required] !== 'string' || body[required].trim() === '') throw new MeminiError();
  return body;
}

function briefingQuery(body) {
  if (body === undefined) return '';
  if (!isObject(body)) throw new MeminiError();
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(body)) {
    if (value === undefined) continue;
    if (!BRIEFING_PARAMS.has(key)) throw new MeminiError();
    if (key === 'namespaces') {
      if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) throw new MeminiError();
      // The parameter is repeatable, and each entry is a namespace: append, never join.
      for (const item of value) query.append(key, item);
      continue;
    }
    const scalar = typeof value === 'string' || typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value));
    if (!scalar) throw new MeminiError();
    query.append(key, String(value));
  }
  const encoded = query.toString();
  return encoded ? `?${encoded}` : '';
}

// Release a response we will not read. A redirect or an error status still has a body, and leaving it unread holds the
// socket open until the timeout fires.
function release(response) {
  const body = response.body;
  if (!body || typeof body.cancel !== 'function') return;
  try {
    body.cancel().catch(() => {});
  } catch {
    // Nothing to release; the status is the answer.
  }
}

// Bytes are bounded before they are parsed. The cap applies to the decoded stream as it arrives, so a server that never
// closes the body cannot grow the heap: the reader is cancelled at the first chunk past the limit. The same abort signal
// that covers the headers covers this loop, and the explicit `aborted` check makes a stalled body fail on our deadline
// even if a caller-supplied fetch ignores the signal.
async function readBounded(response, signal) {
  const body = response.body;
  if (!body || typeof body.getReader !== 'function') throw new MeminiError(response.status);
  const reader = body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      if (signal.aborted) throw new MeminiError();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new MeminiError(response.status);
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof MeminiError) throw error;
    // An abort mid-body, a reset connection, or a malformed chunked encoding: all the same to the caller.
    throw new MeminiError();
  } finally {
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks, size);
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * Build a client for one Memini deployment.
 *
 * `timeoutMs` bounds the whole exchange - connect, headers, and the streamed body - not each step, and it is enforced by
 * one AbortSignal created before the request. The default is short because memory is context, not the answer: a worker
 * that waits on it has already failed to do the thing the turn was about.
 */
export function createMeminiClient(config, { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!isObject(config) || typeof config.baseUrl !== 'string') throw new MeminiConfigError(BASE_URL_ERROR);
  const baseUrl = originOf(config.baseUrl);
  const apiKey = credentialOf(config.apiKey);
  if (typeof fetchImpl !== 'function') throw new MeminiConfigError(FETCH_ERROR);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new MeminiConfigError(TIMEOUT_ERROR);

  async function request(method, path, namespace, body) {
    if (!isMemoryNamespace(namespace)) throw new MeminiError();
    const headers = {
      accept: 'application/json',
      authorization: `Bearer ${apiKey}`,
      'x-memini-namespace': namespace,
    };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const signal = AbortSignal.timeout(timeoutMs);

    let response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
        // Redirects are refused rather than followed: a followed redirect would carry the bearer token to a host the
        // config never named.
        redirect: 'manual',
      });
    } catch {
      // Includes the timeout, a refused connection, and a body that could not be serialised. None of them are worth a
      // distinct message here, and each of them can carry text we must not repeat.
      throw new MeminiError();
    }

    if (response.status < 200 || response.status >= 300) {
      release(response);
      throw new MeminiError(response.status);
    }

    const bytes = await readBounded(response, signal);
    try {
      return JSON.parse(utf8.decode(bytes));
    } catch {
      // Invalid UTF-8 or invalid JSON. The bytes are upstream content, so they are not quoted anywhere.
      throw new MeminiError(response.status);
    }
  }

  return {
    // POST /v1/search - hybrid recall. The body is the SearchRequest: `query` is required; tiers, levels, tags,
    // metadata, reinforce, source, limit and the token budget pass through untouched.
    async search(namespace, body) {
      return request('POST', '/v1/search', namespace, jsonBody('query', body));
    },
    // GET /v1/namespaces/briefing - the session-start briefing. This endpoint is header-scoped and takes NO body: the
    // caller's object becomes documented query parameters (per_section*, scope, namespaces, format, children,
    // max_tokens). The namespace always rides on X-Memini-Namespace, never in the path.
    async briefing(namespace, body) {
      return request('GET', `/v1/namespaces/briefing${briefingQuery(body)}`, namespace, undefined);
    },
    // POST /v1/memories - capture. 201 returns the stored Memory, 200 returns `{stored:false, reason, tier}` when the
    // server's write-time value gate drops a low-signal write. Both are answers, not errors; only a caller-side throw or
    // a non-2xx status is.
    async remember(namespace, body) {
      return request('POST', '/v1/memories', namespace, jsonBody('content', body));
    },
  };
}
