// Explicit save/recall REST adapter for one personal home's Memini key.
//
// The adapter is disabled unless enrollment explicitly sets `enabled: true`. It exposes only explicit save and
// recall: no capture, ingestion, briefing, answer, history or delete. Enrollment is validated locally before any
// request, and an optional remote identity check rejects admin, read-only, unrestricted or mismatched keys.
//
// Errors are generic by construction: they never quote the credential, namespace response bodies or request text.

export const DEFAULT_TIMEOUT_MS = 5000;
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const MAX_NAMESPACE_BYTES = 256;

const CREDENTIAL = /^[\x21-\x7e]{1,4096}$/;
const REQUEST_ERROR = 'Memini request failed';
const TIERS = new Set(['working', 'episodic', 'semantic', 'procedural']);
const SCOPES = new Set(['project', 'full']);
const ENROLLMENT_KEYS = new Set([
  'enabled', 'baseUrl', 'apiKey', 'home', 'defaultNamespace', 'namespaces', 'strictInheritance', 'admin', 'readOnly',
]);

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export class MemoryConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MemoryConfigError';
  }
}

export class MemoryDisabledError extends Error {
  constructor() {
    super('memory adapter is disabled');
    this.name = 'MemoryDisabledError';
  }
}

export class MemoryPolicyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MemoryPolicyError';
  }
}

export class MemoryRequestError extends Error {
  constructor(status) {
    super(REQUEST_ERROR);
    this.name = 'MemoryRequestError';
    if (status !== undefined) this.status = status;
  }
}

export function isNamespace(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_NAMESPACE_BYTES) return false;
  if (!/^[\x20-\x7e]+$/.test(value) || value !== value.trim()) return false;
  if (value.startsWith('/') || value.endsWith('/') || value.includes('//') || value.includes('*')) return false;
  return value.split('/').every(segment => segment.length > 0 && segment !== '.' && segment !== '..');
}

// Whole path segment prefix matching, the same rule Memini applies to key allowlists.
export function namespaceUnder(prefix, namespace) {
  return namespace === prefix || namespace.startsWith(`${prefix}/`);
}

function originOf(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new MemoryConfigError('baseUrl must be a plain HTTP(S) origin');
  }
  const plain = (url.protocol === 'http:' || url.protocol === 'https:') &&
    !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash;
  if (!plain) throw new MemoryConfigError('baseUrl must be a plain HTTP(S) origin without credentials, path, query or fragment');
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (url.protocol === 'http:' && !loopback) {
    throw new MemoryConfigError('plaintext HTTP is allowed only for a loopback Memini; use HTTPS for a remote host');
  }
  return url.origin;
}

function credentialOf(value) {
  if (typeof value !== 'string' || !CREDENTIAL.test(value)) {
    throw new MemoryConfigError('apiKey must be printable ASCII with no whitespace');
  }
  return value;
}

function namespaceField(value, name) {
  if (!isNamespace(value)) throw new MemoryConfigError(`${name} must be a valid namespace`);
  return value;
}

// Validate one home's enrollment. Unsafe configuration is refused even when `enabled` is false, so a bad config
// cannot sit dormant and later be switched on. `{ enabled: false }` (or an empty object) is the disabled placeholder.
export function validateEnrollment(input) {
  if (!isObject(input)) throw new MemoryConfigError('memory enrollment must be an object');
  for (const key of Object.keys(input)) {
    if (!ENROLLMENT_KEYS.has(key)) throw new MemoryConfigError(`unknown enrollment field: ${key}`);
  }
  const enabled = input.enabled ?? false;
  if (typeof enabled !== 'boolean') throw new MemoryConfigError('enabled must be a boolean');
  if (input.admin === true) throw new MemoryConfigError('an admin key cannot be enrolled for a home');
  if (input.readOnly === true) throw new MemoryConfigError('a read-only key cannot save explicit memories');

  const hasConfig = ['baseUrl', 'apiKey', 'home', 'defaultNamespace', 'namespaces', 'strictInheritance']
    .some(key => input[key] !== undefined);
  if (!enabled && !hasConfig) return Object.freeze({ enabled: false });

  if (input.strictInheritance !== true) {
    throw new MemoryConfigError('strictInheritance must be true; run Memini with MEMINI_KEY_NAMESPACES_STRICT=true');
  }
  const baseUrl = originOf(input.baseUrl);
  const apiKey = credentialOf(input.apiKey);
  const home = namespaceField(input.home, 'home');
  const defaultNamespace = namespaceField(input.defaultNamespace, 'defaultNamespace');

  if (!Array.isArray(input.namespaces) || input.namespaces.length === 0) {
    throw new MemoryConfigError('namespaces must be a non-empty allowlist; an empty allowlist leaves the key unrestricted');
  }
  const namespaces = [];
  for (const raw of input.namespaces) {
    if (typeof raw !== 'string' || raw.includes('*')) {
      throw new MemoryConfigError('namespaces entries must be literal namespaces; "*" is not allowed');
    }
    const namespace = namespaceField(raw, 'namespaces entry');
    if (!namespaces.includes(namespace)) namespaces.push(namespace);
  }
  for (const [name, namespace] of [['home', home], ['defaultNamespace', defaultNamespace]]) {
    if (!namespaces.some(root => namespaceUnder(root, namespace))) {
      throw new MemoryConfigError(`${name} must be inside the key's namespaces allowlist`);
    }
  }
  return Object.freeze({
    enabled, baseUrl, apiKey, home, defaultNamespace,
    namespaces: Object.freeze(namespaces), strictInheritance: true,
  });
}

// Enroll a set of homes and refuse overlapping roots: a root that contains another home's root is not disjoint.
export function validateEnrollmentSet(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new MemoryConfigError('enrollment set must be a non-empty array');
  }
  const enrollments = entries.map(entry => validateEnrollment(entry));
  for (let i = 0; i < enrollments.length; i += 1) {
    for (let j = i + 1; j < enrollments.length; j += 1) {
      const a = enrollments[i];
      const b = enrollments[j];
      if (!a.namespaces || !b.namespaces) continue;
      for (const left of a.namespaces) {
        for (const right of b.namespaces) {
          if (namespaceUnder(left, right) || namespaceUnder(right, left)) {
            throw new MemoryConfigError(`namespace allowlists overlap between homes: ${left} and ${right}`);
          }
        }
      }
      if (a.home === b.home) throw new MemoryConfigError('two enrollments cannot share the same home namespace');
    }
  }
  return enrollments;
}

function allowed(enrollment, namespace) {
  return enrollment.namespaces.some(root => namespaceUnder(root, namespace));
}

function assertAllowed(enrollment, namespace) {
  if (!isNamespace(namespace)) throw new MemoryPolicyError('namespace is not a valid namespace');
  if (!allowed(enrollment, namespace)) {
    throw new MemoryPolicyError('namespace is outside this home\'s namespace allowlist');
  }
}

function release(response) {
  try {
    response.body?.cancel?.().catch(() => {});
  } catch {
    // The status is the answer.
  }
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

async function readBounded(response, signal) {
  const body = response.body;
  if (!body || typeof body.getReader !== 'function') throw new MemoryRequestError(response.status);
  const reader = body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      if (signal.aborted) throw new MemoryRequestError();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new MemoryRequestError(response.status);
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof MemoryRequestError) throw error;
    throw new MemoryRequestError();
  } finally {
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks, size);
}

async function request(enrollment, method, path, { namespace, home, body, fetchImpl, timeoutMs, allowEmpty = false }) {
  const headers = { accept: 'application/json', authorization: `Bearer ${enrollment.apiKey}` };
  if (namespace !== undefined) headers['x-memini-namespace'] = namespace;
  if (home !== undefined) headers['x-memini-home'] = home;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const signal = AbortSignal.timeout(timeoutMs);
  let response;
  try {
    response = await fetchImpl(`${enrollment.baseUrl}${path}`, {
      method, headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal, redirect: 'manual',
    });
  } catch {
    throw new MemoryRequestError();
  }
  if (response.status < 200 || response.status >= 300) {
    release(response);
    throw new MemoryRequestError(response.status);
  }
  if (response.status === 204 || allowEmpty) {
    release(response);
    return undefined;
  }
  const bytes = await readBounded(response, signal);
  try {
    return JSON.parse(utf8.decode(bytes));
  } catch {
    throw new MemoryRequestError(response.status);
  }
}

// Confirm the server actually sees the key as a non-admin, non-read-only key bound to this enrollment's home,
// default and allowlist. A mismatch (including an unrestricted key with no `namespaces`) refuses enrollment.
export async function verifyEnrollment(input, { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const enrollment = validateEnrollment(input);
  if (!enrollment.enabled) throw new MemoryDisabledError();
  if (typeof fetchImpl !== 'function') throw new MemoryConfigError('fetch implementation must be a function');
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new MemoryConfigError('timeoutMs must be a positive number');
  const self = await request(enrollment, 'GET', '/v1/self', { fetchImpl, timeoutMs });
  const identity = self?.identity;
  if (!isObject(identity) || identity.authenticated !== true) {
    throw new MemoryConfigError('Memini did not authenticate the enrolled key');
  }
  if (identity.admin !== false) throw new MemoryConfigError('enrolled key must be non-admin');
  if (identity.read_only !== false) throw new MemoryConfigError('enrolled key must be writable, not read-only');
  if (identity.home !== enrollment.home) throw new MemoryConfigError('enrolled key home does not match the enrollment');
  if (identity.default_namespace !== enrollment.defaultNamespace) {
    throw new MemoryConfigError('enrolled key default_namespace does not match the enrollment');
  }
  const actual = Array.isArray(identity.namespaces) ? [...new Set(identity.namespaces)].sort() : [];
  const expected = [...enrollment.namespaces].sort();
  if (actual.length === 0 || actual.length !== expected.length || actual.some((ns, index) => ns !== expected[index])) {
    throw new MemoryConfigError('enrolled key namespaces do not match the enrollment allowlist');
  }
  return Object.freeze({
    keyName: identity.key_name, home: identity.home, defaultNamespace: identity.default_namespace,
    namespaces: Object.freeze(actual), admin: false, readOnly: false,
  });
}

export function createMemoryAdapter(input, { fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const enrollment = validateEnrollment(input);
  if (!enrollment.enabled) {
    const refuse = async () => { throw new MemoryDisabledError(); };
    return Object.freeze({ enabled: false, save: refuse, recall: refuse, verify: refuse });
  }
  if (typeof fetchImpl !== 'function') throw new MemoryConfigError('fetch implementation must be a function');
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new MemoryConfigError('timeoutMs must be a positive number');

  async function save(namespace, content, options = {}) {
    assertAllowed(enrollment, namespace);
    if (typeof content !== 'string' || content.trim() === '') throw new MemoryPolicyError('content must be a non-empty string');
    if (!isObject(options)) throw new MemoryPolicyError('save options must be an object');
    for (const key of Object.keys(options)) {
      if (key !== 'tier' && key !== 'visibility') throw new MemoryPolicyError(`unknown save option: ${key}`);
    }
    const tier = options.tier ?? 'semantic';
    if (!TIERS.has(tier)) throw new MemoryPolicyError('tier must be working, episodic, semantic or procedural');
    const visibility = options.visibility;
    if (visibility !== undefined && visibility !== 'project' && visibility !== 'personal') {
      throw new MemoryPolicyError('visibility must be project or personal');
    }
    const body = { content, tier };
    if (visibility !== undefined) body.visibility = visibility;
    const data = await request(enrollment, 'POST', '/v1/memories', {
      namespace, home: enrollment.home, body, fetchImpl, timeoutMs,
    });
    if (!isObject(data) || data.stored === false || typeof data.id !== 'string' || data.id === '') {
      throw new MemoryRequestError(201);
    }
    return Object.freeze({
      id: data.id, namespace: data.namespace, tier: data.tier, content: data.content, reinforced: data.reinforced === true,
    });
  }

  async function recall(namespace, query, options = {}) {
    assertAllowed(enrollment, namespace);
    if (typeof query !== 'string' || query.trim() === '') throw new MemoryPolicyError('query must be a non-empty string');
    if (!isObject(options)) throw new MemoryPolicyError('recall options must be an object');
    for (const key of Object.keys(options)) {
      if (key !== 'limit' && key !== 'scope') throw new MemoryPolicyError(`unknown recall option: ${key}`);
    }
    const limit = options.limit ?? 5;
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new MemoryPolicyError('limit must be an integer from 1 to 50');
    const scope = options.scope;
    if (scope !== undefined && !SCOPES.has(scope)) throw new MemoryPolicyError('scope must be project or full');
    const body = { query, limit };
    if (scope !== undefined) body.scope = scope;
    const data = await request(enrollment, 'POST', '/v1/search', {
      namespace, home: enrollment.home, body, fetchImpl, timeoutMs,
    });
    if (!isObject(data) || !Array.isArray(data.results)) throw new MemoryRequestError(200);
    const results = [];
    for (const item of data.results) {
      const memory = item?.memory;
      if (!isObject(memory) || typeof memory.namespace !== 'string' || !allowed(enrollment, memory.namespace)) continue;
      results.push(Object.freeze({
        id: memory.id, namespace: memory.namespace, content: memory.content, tier: memory.tier,
        score: item.score, ...(item.from === undefined ? {} : { from: item.from }),
      }));
    }
    return Object.freeze({ degraded: data.degraded, results: Object.freeze(results) });
  }

  return Object.freeze({
    enabled: true,
    home: enrollment.home,
    defaultNamespace: enrollment.defaultNamespace,
    namespaces: enrollment.namespaces,
    save,
    recall,
    verify: () => verifyEnrollment(enrollment, { fetchImpl, timeoutMs }),
  });
}
