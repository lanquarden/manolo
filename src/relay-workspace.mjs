/**
 * The relay's whole UI surface: one Next page at `/`, and its assets.
 *
 * There is no legacy shell and no compatibility renderer left. The page comes from exactly one of three trusted sources:
 *
 *  - a signed `next-v2` release the owner's agent selected, verified on every request before a byte is cached or served;
 *  - the Next export baked into the relay image (`workspace/bundled-next.json`);
 *  - the loopback demo export named by `MANOLO_NEXT_WORKSPACE_DIR`, which keeps the export's own `basePath` asset
 *    prefix (`/next-workspace/_next/static/...`) while the page itself is served at `/`.
 *
 * A signed release only ever replaces the page. It never reuses the bundled or demo asset namespace: its chunks live at
 * `/workspace-next/<revision>/...` and are reachable only from the verified per-owner cache that page load created.
 * With none of the three available (or with a signed selection that fails verification) `/` is a 503, never a
 * different UI.
 */
import { readFileSync } from 'node:fs';
import { WORKSPACE_NEXT_FORMAT, verifyNextWorkspace, workspacePublicKey } from './workspace-release.mjs';
import {
  createNextWorkspacePage, isNextWorkspacePath, NEXT_WORKSPACE_PAGE,
} from './relay-next-workspace.mjs';

// A signed page addresses every file by the commit it was built from.
const NEXT_ASSET = /^\/workspace-next\/([0-9a-f]{40})\//;
// The old v1 namespace (`/workspace/<bundle id>/<name>`). It is claimed only to answer it with a 404 after owner auth,
// so no case of it can be mistaken for a file of the Next page.
const LEGACY_ASSET = /^\/workspace(?:\/|$)/;
// The sign-in form is the one page outside the workspace, and its stylesheet is read from the relay image's own
// `src/relay-web/`, never from a worker and never from the (removed) legacy shell.
const LOGIN_ASSETS = new Map([
  ['style.css', { type: 'text/css; charset=utf-8', body: readFileSync(new URL('./relay-web/style.css', import.meta.url)) }],
]);

// A browser tab keeps the old build's page and asks for its chunks while it finishes loading, including across a worker
// switch or a rollback. Those bytes therefore outlive the selection they came from, but only inside a bound: three
// builds per owner is enough for the active one plus a rollback and one in flight, and a cap on bytes keeps a large
// export from multiplying by owner count.
const MAX_NEXT_BUILDS = 3;
const MAX_NEXT_BYTES = 16 * 1024 * 1024;
const MAX_NEXT_OWNERS = 8;

const UNAVAILABLE = 'Manolo workspace is unavailable. Refresh in a moment.';

// Trust only the bundle delivered with the relay image. There is deliberately no runtime path setting for this unsigned
// baseline: a source checkout without that image file still supports the loopback demo export and signed releases.
export function loadBundledNextWorkspace() {
  let encoded;
  try {
    encoded = readFileSync(new URL('../workspace/bundled-next.json', import.meta.url), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  const { id, ...wire } = JSON.parse(encoded);
  const release = verifyNextWorkspace(wire, undefined, id);
  return { ...createNextWorkspacePage(release), id: release.id, revision: release.revision };
}

/**
 * `load` is `owner => selection wire` (the owner's worker). `bundledNext` is the image bundle and `demoNext` the local
 * export provider from `createNextWorkspace`; either may be absent, and `demoNext` takes precedence as the page when
 * both exist because the operator named it explicitly in demo posture.
 */
export function createRelayWorkspace(publicKey, load, bundledNext, demoNext) {
  const key = workspacePublicKey(publicKey);
  const baseline = demoNext ?? bundledNext;
  // Next releases are scoped by both the agent and the owner: an asset path another owner loaded is not a capability
  // this owner has, and the same revision must never be shared across a cache boundary.
  const owners = new Map();

  const unavailable = res => {
    res.writeHead(503, {
      'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'retry-after': '5',
      'x-content-type-options': 'nosniff',
    });
    res.end(UNAVAILABLE);
  };
  const notFound = res => {
    res.writeHead(404, {
      'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    });
    res.end('Not found');
  };
  const methodNotAllowed = res => {
    res.writeHead(405, {
      allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end('Method not allowed');
  };

  const ownerKey = owner => `${owner.agent}\u0000${owner.name}`;

  function touchOwner(id, state) {
    // Move to the end so the owner cap evicts the least recently used cache, not the active one.
    owners.delete(id);
    owners.set(id, state);
  }

  function ownerState(owner) {
    const id = ownerKey(owner);
    const state = owners.get(id);
    if (state) {
      touchOwner(id, state);
      return state;
    }
    if (owners.size >= MAX_NEXT_OWNERS) owners.delete(owners.keys().next().value);
    const created = { builds: new Map(), bytes: 0 };
    owners.set(id, created);
    return created;
  }

  function cacheNext(owner, release, page) {
    const state = ownerState(owner);
    let bytes = page.page.length;
    for (const file of page.assets.values()) bytes += file.body.length;
    const build = { id: release.id, revision: release.revision, page: page.page, csp: page.csp, assets: page.assets, bytes };
    state.builds.set(release.revision, build);
    state.bytes += bytes;
    // Evict the oldest builds, never the one just inserted. A single build larger than the cap is still bounded by the
    // bundle's own limits, so the loop stops when only the new entry is left.
    for (const [revision, cached] of state.builds) {
      if (state.builds.size <= MAX_NEXT_BUILDS && state.bytes <= MAX_NEXT_BYTES) break;
      if (revision === release.revision) continue;
      state.builds.delete(revision);
      state.bytes -= cached.bytes;
    }
    return build;
  }

  const sendHtml = (res, method, { page: body, csp }) => {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8', 'content-length': String(body.length), 'cache-control': 'no-store',
      'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'content-security-policy': csp,
    });
    res.end(method === 'HEAD' ? undefined : body);
  };

  const sendAsset = (res, method, { body, type }) => {
    res.writeHead(200, {
      'content-type': type, 'content-length': String(body.length), 'cache-control': 'no-store',
      'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    });
    res.end(method === 'HEAD' ? undefined : body);
  };

  async function serveNextPage(res, owner, method) {
    if (!key) return baseline ? sendHtml(res, method, baseline) : unavailable(res);
    let wire;
    try {
      wire = await load(owner);
    } catch {
      // The image or demo page is independent of the worker; it can still load while the worker starts or is down.
      return baseline ? sendHtml(res, method, baseline) : unavailable(res);
    }
    // Nothing legacy can stand in for the page: a selection that is not a signed next-v2 build leaves the baseline in
    // place, and a baseline-less relay is an outage rather than a second renderer.
    if (wire?.format !== WORKSPACE_NEXT_FORMAT) return baseline ? sendHtml(res, method, baseline) : unavailable(res);
    let release;
    let page;
    try {
      // Live traffic is always signed: the approval is checked here, before a byte reaches the per-owner cache.
      release = verifyNextWorkspace(wire, key);
      page = createNextWorkspacePage(release);
    } catch (error) {
      // A selection that names Next but cannot produce one validated build is an outage. Falling back to another page
      // would show a different UI than the owner selected and hide a bad artifact or a tampered worker answer.
      console.error(`Next workspace release refused: ${error.message}`);
      return unavailable(res);
    }
    if (baseline?.revision !== undefined && release.revision === baseline.revision) {
      if (release.id === baseline.id) return sendHtml(res, method, baseline);
      console.error(`Next workspace revision ${release.revision} collides with the ${demoNext ? 'demo' : 'image'} bundle; refusing`);
      return unavailable(res);
    }
    const state = ownerState(owner);
    const cached = state.builds.get(release.revision);
    if (cached && cached.id !== release.id) {
      // The same revision now names different bytes than a build this owner may still be running. Serving either copy
      // from that path would mix two module graphs, so the new answer is refused and the cached one is left untouched.
      console.error(`Next workspace revision ${release.revision} changed bytes while cached; refusing`);
      return unavailable(res);
    }
    const build = cached ?? cacheNext(owner, release, page);
    if (cached) {
      state.builds.delete(release.revision);
      state.builds.set(release.revision, cached);
    }
    return sendHtml(res, method, build);
  }

  async function serveNext(res, path, owner, method) {
    if (path === NEXT_WORKSPACE_PAGE) {
      if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res);
      return serveNextPage(res, owner, method);
    }
    // The image and demo bundles are trusted bytes, so their own asset namespace is answered without an owner cache.
    const bundledAsset = baseline?.assets.get(path);
    if (bundledAsset) {
      if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res);
      return sendAsset(res, method, bundledAsset);
    }
    const match = NEXT_ASSET.exec(path);
    // An override asset is answered only from this owner's verified cache. There is no load, no walk and no fallback: a
    // page that was never verified through this owner cannot make its chunks reachable.
    const id = ownerKey(owner);
    const state = owners.get(id);
    const build = match && state?.builds.get(match[1]);
    const file = build?.assets.get(path);
    // This also closes the old v1 namespace and the dropped `/next-workspace/` page alias: a path this relay does not
    // recognise is a 404 here, never a fall-through to another surface.
    if (!file) return notFound(res);
    if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res);
    touchOwner(id, state);
    state.builds.delete(build.revision);
    state.builds.set(build.revision, build);
    return sendAsset(res, method, file);
  }

  // Everything the workspace answers. `/` is the page; the two Next asset namespaces and the retired v1 one are claimed
  // so they are answered (or refused) here and can never resolve against an API route.
  const nextPath = path => isNextWorkspacePath(path) || LEGACY_ASSET.test(path);

  return {
    // The sign-in stylesheet is served before authentication and comes from this image only.
    loginAsset(res, path) {
      const asset = LOGIN_ASSETS.get(path.slice(1));
      if (!asset) return notFound(res);
      res.writeHead(200, {
        'content-type': asset.type, 'content-length': String(asset.body.length), 'cache-control': 'no-store',
        'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
      });
      res.end(asset.body);
    },
    nextPath,
    async serve(res, path, owner, method = res.req?.method ?? 'GET') {
      if (!nextPath(path)) return false;
      await serveNext(res, path, owner, method);
      return true;
    },
  };
}
