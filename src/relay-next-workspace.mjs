/**
 * Experimental relay surface for one locally built Next static export (`web/out` from `next build` with
 * `output: 'export'` and `basePath: '/next-workspace'`).
 *
 * This is deliberately not the workspace release path. The legacy shell at `/` is signed by the workspace key and
 * fetched from the owner's worker; this handler serves bytes from a directory on the relay's own disk and has no
 * signature to check, so it exists only to answer "does the Next page render from the real relay, behind real owner
 * auth, under a CSP the legacy shell would accept". Three things keep that honest:
 *
 *  - The directory is fixed at startup by `MANOLO_NEXT_WORKSPACE_DIR`, read once, and walked against an allowlist of
 *    `index.html` plus `_next/static/**` with typed extensions. A request never touches the filesystem: the manifest
 *    maps a request path to bytes already loaded, so an unknown, unlisted or traversing path is a 404 and nothing else.
 *  - The page is served under the legacy shell's own directives, with `script-src` extended only by the exact
 *    `'sha256-...'` hashes of this page's inline bootstrap scripts. No `'unsafe-inline'`, no `'unsafe-eval'`.
 *  - It refuses to start unless the relay is in explicit demo/test mode on a loopback web listener, so a production
 *    owner origin can never serve an unsigned local build.
 *
 * The same file also owns the presentation half of a signed packaged build (`next-v2`): `createNextWorkspacePage`
 * takes a bundle the caller has already verified and turns its versioned file names into the request paths a browser
 * asks for. It does not load a signature and must never be handed an unverified bundle; live traffic calls
 * `verifyNextWorkspace` first (src/relay-workspace.mjs), and the local preview tool checks the artifact's content id.
 */
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import { NEXT_WORKSPACE_LIMITS, nextWorkspaceType } from './workspace-release.mjs';

export const NEXT_ROOT = '/next-workspace';
export const NEXT_PREFIX = '/next-workspace/';
// The export's own asset root, after basePath: Next rewrites `/_next/static/...` to `/next-workspace/_next/static/...`.
export const NEXT_ASSET_PREFIX = '/next-workspace/_next/static/';
const ASSET_DIR = '_next/static/';
const INDEX = 'index.html';

// --- Signed packaged build (next-v2) naming ----------------------------------------------------------------
//
// A packaged build has no route of its own: the page is fixed at `/next-workspace/`, and every static file is addressed
// by the commit it was built from. `next-v2` names files relative to the export (`index.html`, `_next/static/...`), so
// the mapping below is the only place a revision becomes a URL and it is never applied to the file bytes.
export const NEXT_WORKSPACE_PAGE = NEXT_PREFIX;
export const NEXT_WORKSPACE_ROOT = NEXT_ROOT;
export const NEXT_WORKSPACE_ASSETS = '/workspace-next/';
export const nextWorkspacePrefix = revision => `/workspace-next/${revision}`;
export const nextWorkspacePath = (revision, name) => `${nextWorkspacePrefix(revision)}/${name}`;
export function isNextWorkspacePath(path) {
  return path === NEXT_ROOT || path.startsWith(NEXT_PREFIX) ||
    path === NEXT_WORKSPACE_ASSETS.slice(0, -1) || path.startsWith(NEXT_WORKSPACE_ASSETS);
}

// Bounds on a trusted local build. They are not a defence against a hostile build (a build is code execution either
// way) but they are what keeps one malformed or runaway export from becoming an unbounded in-memory manifest.
const MAX_FILES = 512;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;

// Typed by extension, never sniffed, and never derived from the request: `nosniff` plus this table is the whole MIME
// policy. Anything absent here is not served even if the build emitted it.
const MIME = Object.freeze({
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  woff2: 'font/woff2',
  woff: 'font/woff',
  ttf: 'font/ttf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
});

// How the legacy shell spends its directives (`src/relay.mjs` `limits`). Only `script-src` differs here, and only by
// exact hashes of this page's inline bootstrap.
const BASE_CSP = Object.freeze({
  'default-src': "'none'",
  'style-src': "'self'",
  'img-src': "'self'",
  'connect-src': "'self'",
  'frame-src': "'self'",
  'frame-ancestors': "'none'",
  'base-uri': "'none'",
  'form-action': "'none'",
});

const SCRIPT = /<script(?=[\s>])((?:"[^"]*"|'[^']*'|[^'">])*)>([\s\S]*?)<\/script\s*>/gi;
const OPEN_TAG = /<[a-z][a-z0-9:-]*(?=[\s/>])((?:"[^"]*"|'[^']*'|[^'">])*)>/gi;
const ATTRIBUTE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const EXECUTABLE_TYPE = /^(?:|module|text\/javascript|application\/javascript|text\/ecmascript|application\/ecmascript)$/i;
// An inline handler or a `javascript:` URL cannot be hashed, and both would be dead under this CSP anyway. Refusing the
// build is better than serving a page whose controls are silently inert or whose author expected `unsafe-inline`.
const INLINE_HANDLER = /<[^>]*\son[a-z]+\s*=/i;
const JAVASCRIPT_URL = /(?:href|src|action)\s*=\s*["']\s*javascript:/i;

const ABSOLUTE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const utf8 = new TextDecoder('utf-8', { fatal: true });

class NextWorkspaceError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NextWorkspaceError';
  }
}

function typeOf(name) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? MIME[name.slice(dot + 1).toLowerCase()] : undefined;
}

function listNames(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    throw new NextWorkspaceError(`CANNOT READ ${dir}: ${error.message}`);
  }
}

// One directory level of `_next/static`. A symlink is refused rather than followed: a build artifact is bytes, and a
// link is a path out of the allowlist that the walk would otherwise honour.
function walk(dir, rel, files) {
  for (const entry of listNames(dir)) {
    const name = entry.name;
    if (name === '' || name === '.' || name === '..' || /[\\/\0]/.test(name)) {
      throw new NextWorkspaceError(`MANOLO_NEXT_WORKSPACE_DIR contains an unusable name: ${JSON.stringify(rel + name)}`);
    }
    const absolute = join(dir, name);
    if (lstatSync(absolute).isSymbolicLink()) {
      throw new NextWorkspaceError(`MANOLO_NEXT_WORKSPACE_DIR contains a symlink: ${rel + name}`);
    }
    if (entry.isDirectory()) {
      walk(absolute, `${rel}${name}/`, files);
      continue;
    }
    if (!entry.isFile()) throw new NextWorkspaceError(`MANOLO_NEXT_WORKSPACE_DIR contains a non-file: ${rel + name}`);
    const file = `${rel}${name}`;
    const type = typeOf(name);
    // Unlisted extensions are ignored, not served: a `.map` or a stray editor file has no business on this route.
    if (!type) continue;
    files.push({ file, absolute, type });
  }
}

// Read exact names from the generated tags. Like the HTML tokenizer, keep the first value for duplicate attributes.
function tagAttributes(source) {
  const attributes = new Map();
  for (const [, name, double, single, bare] of source.matchAll(ATTRIBUTE)) {
    const key = name.toLowerCase();
    if (!attributes.has(key)) attributes.set(key, double ?? single ?? bare ?? '');
  }
  return attributes;
}

function* references(html) {
  for (const [, source] of html.matchAll(OPEN_TAG)) {
    for (const [name, value] of tagAttributes(source)) {
      if (name === 'src' || name === 'href') yield [name, value];
    }
  }
}

// Only the exact hashes of executable inline scripts. Data blocks do not need a CSP hash.
function inlineScriptHashes(html) {
  const hashes = [];
  for (const [, source, body] of html.matchAll(SCRIPT)) {
    const attributes = tagAttributes(source);
    if (attributes.has('src') || !EXECUTABLE_TYPE.test((attributes.get('type') ?? '').trim())) continue;
    if (attributes.has('nonce')) {
      throw new NextWorkspaceError('The Next export uses nonce scripts, which this handler cannot pin by hash.');
    }
    // The HTML tokenizer normalizes CRLF and bare CR to LF before CSP hashes script text.
    hashes.push(createHash('sha256').update(body.replace(/\r\n?/g, '\n'), 'utf8').digest('base64'));
  }
  return [...new Set(hashes)];
}

// The page is the only thing a hash can widen: every other directive is the legacy shell's own.
function pageCsp(hashes) {
  return [
    `default-src ${BASE_CSP['default-src']}`,
    `script-src ${["'self'", ...hashes.map(hash => `'sha256-${hash}'`)].join(' ')}`,
    `style-src ${BASE_CSP['style-src']}`,
    `img-src ${BASE_CSP['img-src']}`,
    `connect-src ${BASE_CSP['connect-src']}`,
    `frame-src ${BASE_CSP['frame-src']}`,
    `frame-ancestors ${BASE_CSP['frame-ancestors']}`,
    `base-uri ${BASE_CSP['base-uri']}`,
    `form-action ${BASE_CSP['form-action']}`,
  ].join('; ');
}

function decodePage(body) {
  try {
    return utf8.decode(body);
  } catch {
    throw new NextWorkspaceError('The Next page is not valid UTF-8.');
  }
}

// Every reference the page makes to its own asset root has to be one the manifest will serve. This is what catches the
// two realistic build mistakes - `basePath` not set, and an asset dropped from the export - at startup instead of as a
// blank page in a browser.
function assertReferences(html, known) {
  const referenced = [];
  for (const [attribute, value] of references(html)) {
    if (!value.startsWith('/')) continue;
    if (value.startsWith('/_next/')) {
      throw new NextWorkspaceError(`The Next export references ${value}, so basePath is not /next-workspace.`);
    }
    if (!value.startsWith(NEXT_ASSET_PREFIX)) continue;
    const asset = assetKey(value);
    if (!asset || !known.has(asset)) {
      throw new NextWorkspaceError(`${attribute} in index.html names ${value}, which this export does not contain.`);
    }
    referenced.push(asset);
  }
  return referenced;
}

// A request path becomes a manifest key or nothing. No decoding: a percent-encoded segment simply is not a key, so
// `%2e%2e` cannot become `..` here, and `..` never survives the charset test.
function assetKey(pathname) {
  if (!pathname.startsWith(NEXT_ASSET_PREFIX)) return;
  const rest = pathname.slice(NEXT_ASSET_PREFIX.length);
  if (!/^[A-Za-z0-9._/-]+$/.test(rest)) return;
  if (rest.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) return;
  if (!typeOf(rest)) return;
  return pathname;
}

const methodAllowed = method => method === 'GET' || method === 'HEAD';

function notFound(res) {
  res.writeHead(404, {
    'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  });
  res.end('Not found');
}

function methodNotAllowed(res) {
  res.writeHead(405, {
    allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  });
  res.end('Method not allowed');
}

// A signed packaged page addresses everything by revision, so a local reference outside that namespace is either the
// demo build's basePath - which would resolve against whatever UI is deployed - or a file this bundle does not carry.
// Both are build mistakes that would render a blank page, and both are refused before the page is cached.
function assertNextReferences(html, revision, names) {
  const prefix = nextWorkspacePrefix(revision);
  const referenced = [];
  for (const [attribute, value] of references(html)) {
    if (value === '' || value.startsWith('#') || ABSOLUTE.test(value)) continue;
    if (!value.startsWith('/')) {
      throw new NextWorkspaceError(`The packaged Next page names ${attribute}="${value}" relatively; assets must carry ${prefix}/.`);
    }
    const path = value.split(/[?#]/, 1)[0];
    if (!path.startsWith(`${prefix}/`)) {
      if (path.startsWith('/_next/')) {
        throw new NextWorkspaceError(`The packaged Next page carries a bare ${path}; its assets must come from ${prefix}/.`);
      }
      if (path === NEXT_ROOT || path.startsWith(NEXT_PREFIX)) {
        throw new NextWorkspaceError(`The packaged Next page carries the demo namespace ${path}; a signed page must not use ${NEXT_PREFIX}.`);
      }
      throw new NextWorkspaceError(`The packaged Next page names ${attribute}="${value}", which is outside ${prefix}/.`);
    }
    const name = path.slice(prefix.length + 1);
    if (!names.has(name)) {
      throw new NextWorkspaceError(`${attribute} in the packaged page names ${value}, which this bundle does not contain.`);
    }
    referenced.push(name);
  }
  // One page, no client router: without a chunk script it would render an empty shell.
  if (!referenced.some(name => name.endsWith('.js'))) {
    throw new NextWorkspaceError(`The packaged Next page loads no ${prefix}/_next/static/*.js script: it would render nothing.`);
  }
}

/**
 * Turn a verified `next-v2` bundle into what a browser requests.
 *
 * `files` is the bundle's own map - `index.html` and `_next/static/...`, each a Buffer - and the result addresses the
 * page at `/next-workspace/` and every file at `/workspace-next/<revision>/<name>`. The callers are responsible for the
 * signature: this function checks shape, types, bounds and the page's own references, but it cannot tell a signed
 * bundle from an unsigned one.
 *
 * Returns `{ csp, page, assets }`, where `page` is the HTML body and `assets` maps a full request path to
 * `{ body, type }` (never including the page).
 */
export function createNextWorkspacePage({ revision, files } = {}) {
  if (typeof revision !== 'string' || !/^[0-9a-f]{40}$/.test(revision)) {
    throw new NextWorkspaceError('The packaged Next page needs a full 40-character commit SHA.');
  }
  const entries = files instanceof Map ? [...files.entries()]
    : files && typeof files === 'object' && !Array.isArray(files) ? Object.entries(files) : undefined;
  if (!entries || entries.length === 0) {
    throw new NextWorkspaceError('The packaged Next bundle has no files.');
  }
  if (entries.length > NEXT_WORKSPACE_LIMITS.files) {
    throw new NextWorkspaceError(`The packaged Next bundle has more than ${NEXT_WORKSPACE_LIMITS.files} files.`);
  }
  const prefix = nextWorkspacePrefix(revision);
  const names = new Set();
  const assets = new Map();
  let page;
  let total = 0;
  for (const [name, value] of entries) {
    if (typeof name !== 'string') throw new NextWorkspaceError('The packaged Next bundle names a file without a path.');
    if (names.has(name)) throw new NextWorkspaceError(`The packaged Next bundle names ${JSON.stringify(name)} twice.`);
    names.add(name);
    const type = nextWorkspaceType(name);
    if (!type) throw new NextWorkspaceError(`The packaged Next bundle file ${JSON.stringify(name)} is not a typed page or asset.`);
    const body = Buffer.isBuffer(value) ? value : value instanceof Uint8Array ? Buffer.from(value) : undefined;
    if (!body) throw new NextWorkspaceError(`The packaged Next file ${name} is not a Buffer.`);
    if (body.length > NEXT_WORKSPACE_LIMITS.fileBytes) {
      throw new NextWorkspaceError(`The packaged Next file ${name} is larger than ${NEXT_WORKSPACE_LIMITS.fileBytes} bytes.`);
    }
    total += body.length;
    if (total > NEXT_WORKSPACE_LIMITS.totalBytes) {
      throw new NextWorkspaceError(`The packaged Next bundle is larger than ${NEXT_WORKSPACE_LIMITS.totalBytes} bytes.`);
    }
    if (name === INDEX) {
      page = body;
      continue;
    }
    // A signed bundle never gets a second page: one route, one document, and no catch-all rewrite to fall back to.
    if (type === MIME.html) throw new NextWorkspaceError(`The packaged Next bundle carries a second page: ${name}.`);
    assets.set(nextWorkspacePath(revision, name), { body, type });
  }
  if (page === undefined) throw new NextWorkspaceError(`The packaged Next bundle has no ${INDEX}.`);
  const text = decodePage(page);
  if (INLINE_HANDLER.test(text) || JAVASCRIPT_URL.test(text)) {
    throw new NextWorkspaceError('The packaged Next page uses an inline handler or a javascript: URL, which a hash and this CSP cannot allow.');
  }
  assertNextReferences(text, revision, names);
  return { csp: pageCsp(inlineScriptHashes(text)), page, assets };
}

export function createNextWorkspace({ dir, demo, loopback } = {}) {
  // The experiment is a local build with no signature, so it may only exist where the relay is already a throwaway: the
  // demo posture (loopback listeners, short passwords) that the deployment posture never takes. Refusing at startup is
  // the point - an operator who sets the variable on a real relay gets an error, not an unsigned page on the owner origin.
  if (!(demo && loopback)) {
    throw new NextWorkspaceError('MANOLO_NEXT_WORKSPACE_DIR requires MANOLO_DEMO=1 and a loopback web listener: it serves an unsigned local build.');
  }
  if (typeof dir !== 'string' || dir.trim() === '') {
    throw new NextWorkspaceError('MANOLO_NEXT_WORKSPACE_DIR must be a directory containing a Next static export.');
  }
  const root = (() => {
    try {
      return realpathSync(dir);
    } catch (error) {
      throw new NextWorkspaceError(`MANOLO_NEXT_WORKSPACE_DIR cannot be resolved: ${error.message}`);
    }
  })();
  if (!statSync(root).isDirectory()) throw new NextWorkspaceError('MANOLO_NEXT_WORKSPACE_DIR is not a directory.');

  // The two allowlisted roots. Anything else in the export is ignored, which is why an unknown directory (a stray
  // `node_modules` inside a build dir) can never be reached by a request.
  const rootEntries = new Map(listNames(root).map(entry => [entry.name, entry]));
  const indexEntry = rootEntries.get(INDEX);
  if (indexEntry?.isSymbolicLink()) throw new NextWorkspaceError(`MANOLO_NEXT_WORKSPACE_DIR has a symlinked ${INDEX}.`);
  if (!indexEntry?.isFile()) throw new NextWorkspaceError(`MANOLO_NEXT_WORKSPACE_DIR has no ${INDEX}.`);
  const files = [];
  const next = rootEntries.get('_next');
  if (next?.isDirectory()) {
    const staticDir = join(root, '_next', 'static');
    try {
      if (!statSync(staticDir).isDirectory()) throw new Error('not a directory');
    } catch {
      throw new NextWorkspaceError(`The Next export has no ${ASSET_DIR.replace(/\/$/, '')} directory.`);
    }
    walk(staticDir, ASSET_DIR, files);
  }

  if (files.length > MAX_FILES) throw new NextWorkspaceError(`The Next export has more than ${MAX_FILES} assets.`);
  const assets = new Map();
  let total = 0;
  for (const { file, absolute, type } of files) {
    // Belt and braces over the walk: the loaded path must still be inside the real root, whatever the export contains.
    const real = realpathSync(absolute);
    if (!real.startsWith(root + sep)) throw new NextWorkspaceError(`Asset escapes MANOLO_NEXT_WORKSPACE_DIR: ${file}`);
    const body = readFileSync(real);
    if (body.length > MAX_FILE_BYTES) throw new NextWorkspaceError(`Asset is larger than ${MAX_FILE_BYTES} bytes: ${file}`);
    total += body.length;
    if (total > MAX_TOTAL_BYTES) throw new NextWorkspaceError(`The Next export is larger than ${MAX_TOTAL_BYTES} bytes.`);
    assets.set(`${NEXT_PREFIX}${file}`, { type, body });
  }

  const html = readFileSync(join(root, INDEX));
  if (html.length > MAX_FILE_BYTES) throw new NextWorkspaceError(`index.html is larger than ${MAX_FILE_BYTES} bytes.`);
  const text = decodePage(html);
  if (INLINE_HANDLER.test(text) || JAVASCRIPT_URL.test(text)) {
    throw new NextWorkspaceError('index.html uses an inline handler or a javascript: URL, which a hash and this CSP cannot allow.');
  }
  const inline = inlineScriptHashes(text);
  assertReferences(text, new Set(assets.keys()));
  // The page is the only HTML: there is no directory listing, no 404.html, and no catch-all rewrite to fall back to.
  assets.set(NEXT_PREFIX, { type: MIME.html, body: html });

  const csp = pageCsp(inline);

  const send = (res, method, { type, body }) => {
    res.writeHead(200, {
      'content-type': type, 'content-length': String(body.length), 'cache-control': 'no-store',
      'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'content-security-policy': csp,
    });
    res.end(method === 'HEAD' ? undefined : body);
  };

  return {
    root,
    csp,
    inlineScripts: inline.length,
    assetCount: assets.size - 1,
    // Only these paths are the experiment's; `/login`, `/api`, `/desktop` and the OAuth callback are matched by `web()`
    // before this handler is consulted, and nothing here can widen into them.
    handles(path) {
      return path === NEXT_ROOT || path.startsWith(NEXT_PREFIX);
    },
    serve(req, res, path, search = '') {
      if (path === NEXT_ROOT) {
        res.writeHead(308, { location: `${NEXT_PREFIX}${search}`, 'cache-control': 'no-store' });
        return res.end();
      }
      const key = path === NEXT_PREFIX ? path : assetKey(path);
      const file = key === undefined ? undefined : assets.get(key);
      // An unresolved file is the whole answer: no index fallback, no extension guessing, no walk up the tree.
      if (!file) return notFound(res);
      if (!methodAllowed(req.method)) return methodNotAllowed(res);
      return send(res, req.method, file);
    },
  };
}
