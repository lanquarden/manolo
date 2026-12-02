import { readFileSync } from 'node:fs';
import {
  WORKSPACE_NEXT_FORMAT, verifyNextWorkspace, verifyWorkspace, workspaceBundle, workspaceHtml,
  workspacePublicKey, WORKSPACE_FILES,
} from './workspace-release.mjs';
import {
  createNextWorkspacePage, isNextWorkspacePath, NEXT_WORKSPACE_PAGE, NEXT_WORKSPACE_ROOT,
} from './relay-next-workspace.mjs';

const ASSET = /^\/workspace\/([0-9a-f]{64})\/([a-z.-]+)$/;
const NEXT_ASSET = /^\/workspace-next\/([0-9a-f]{40})\//;
const MAX_BUNDLES = 8;

// A browser tab keeps the old build's page and asks for its chunks while it finishes loading, including across a worker
// switch or a rollback. Those bytes therefore outlive the selection they came from, but only inside a bound: three
// builds per owner is enough for the active one plus a rollback and one in flight, and a cap on bytes keeps a large
// export from multiplying by owner count.
const MAX_NEXT_BUILDS = 3;
const MAX_NEXT_BYTES = 16 * 1024 * 1024;
const MAX_NEXT_OWNERS = 8;

const UNAVAILABLE = 'Manolo workspace is unavailable. Refresh in a moment.';

// Trust only the bundle delivered with the relay image. There is deliberately no runtime path setting for this
// unsigned baseline. Source checkouts without that image file still support the legacy and loopback preview paths.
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

export function createRelayWorkspace(publicKey, load, bundledNext) {
  const key = workspacePublicKey(publicKey);
  const baked = workspaceBundle();
  const local = verifyWorkspace(baked, baked.id).files;
  // Store verified legacy bytes only. Old tabs can finish loading their own module graph across a worker switch.
  const bundles = new Map();
  // Next releases are scoped by both the agent and the owner: an asset path another owner loaded is not a capability
  // this owner has, and the same revision must never be shared across a cache boundary.
  const owners = new Map();

  const remember = (id, files) => {
    bundles.delete(id);
    bundles.set(id, files);
    if (bundles.size > MAX_BUNDLES) bundles.delete(bundles.keys().next().value);
  };

  const send = (res, name, body) => {
    res.writeHead(200, { 'content-type': WORKSPACE_FILES[name], 'cache-control': 'no-store' });
    res.end(body);
  };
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
    const baseline = () => bundledNext ? sendHtml(res, method, bundledNext) : notFound(res);
    if (!key) return baseline();
    let wire;
    try {
      wire = await load(owner);
    } catch {
      // The image page is independent of the worker; it can still load while the worker starts or is unavailable.
      return bundledNext ? baseline() : unavailable(res);
    }
    // Bundled and legacy selections cannot replace a production Next baseline. Without an image bundle, a legacy
    // selection still means the signed Next preview is off.
    if (wire?.format !== WORKSPACE_NEXT_FORMAT) return baseline();
    let release;
    let page;
    try {
      // Live traffic is always signed: the approval is checked here, before a byte reaches the per-owner cache.
      release = verifyNextWorkspace(wire, key);
      page = createNextWorkspacePage(release);
    } catch (error) {
      // A selection that names Next but cannot produce one validated build is an outage. Falling back to the legacy
      // shell would show a different UI than the owner selected and hide a bad artifact or a tampered worker answer.
      console.error(`Next workspace release refused: ${error.message}`);
      return unavailable(res);
    }
    if (release.revision === bundledNext?.revision) {
      if (release.id === bundledNext.id) return baseline();
      console.error(`Next workspace revision ${release.revision} collides with the image bundle; refusing`);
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
    if (path === NEXT_WORKSPACE_ROOT) {
      if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res);
      res.writeHead(308, { location: NEXT_WORKSPACE_PAGE, 'cache-control': 'no-store' });
      return res.end();
    }
    if (path === '/' || path === NEXT_WORKSPACE_PAGE) {
      if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res);
      return serveNextPage(res, owner, method);
    }
    const bundledAsset = bundledNext?.assets.get(path);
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
    if (!file) return notFound(res);
    if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res);
    touchOwner(id, state);
    state.builds.delete(build.revision);
    state.builds.set(build.revision, build);
    return sendAsset(res, method, file);
  }

  // The legacy selection path is unchanged: verify the v1 bundle (or fall back to the baked one), remember its bytes and
  // rewrite its three asset references to that bundle's static namespace.
  function serveLegacy(res, wire) {
    const bundle = verifyWorkspace(wire, baked.id, key);
    remember(bundle.id, bundle.files);
    send(res, 'index.html', workspaceHtml(bundle.files['index.html'], bundle.id));
  }

  // An image bundle owns `/` directly. Keep the old preview URL as an alias for links and staged gateway rollouts.
  const nextPath = path => (bundledNext !== undefined && path === '/') ||
    ((key !== undefined || bundledNext !== undefined) && isNextWorkspacePath(path));

  return {
    loginAsset(res, path) { send(res, path.slice(1), local[path.slice(1)]); },
    nextPath,
    async serve(res, path, owner, method = res.req?.method ?? 'GET') {
      if (nextPath(path)) {
        await serveNext(res, path, owner, method);
        return true;
      }
      if (!key) {
        const name = path === '/' ? 'index.html' : path.slice(1);
        if (!Object.hasOwn(local, name) || (name === 'index.html' && path !== '/')) return false;
        send(res, name, local[name]);
        return true;
      }
      if (method !== 'GET') return false;
      if (path === '/') {
        let wire;
        try {
          wire = await load(owner);
        } catch {
          unavailable(res);
          return true;
        }
        if (wire?.format === WORKSPACE_NEXT_FORMAT) {
          try {
            // The selection is validated even though `/` keeps the baked shell, so an unsigned or corrupt "next-v2"
            // answer is never mistaken for a healthy Next selection.
            verifyNextWorkspace(wire, key);
          } catch (error) {
            console.error(`Next workspace selection refused: ${error.message}`);
            unavailable(res);
            return true;
          }
          // Selecting Next must not move the default screen: `/` stays the relay image's own legacy shell, with its
          // assets in the same static namespace it has always used.
          remember(baked.id, local);
          send(res, 'index.html', workspaceHtml(local['index.html'], baked.id));
          return true;
        }
        try {
          serveLegacy(res, wire);
        } catch {
          unavailable(res);
        }
        return true;
      }
      const match = ASSET.exec(path);
      if (!match || match[2] === 'index.html') return false;
      const files = bundles.get(match[1]);
      if (!files || !Object.hasOwn(files, match[2])) return false;
      send(res, match[2], files[match[2]]);
      return true;
    },
  };
}
