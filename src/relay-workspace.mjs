import { verifyWorkspace, workspaceBundle, workspaceHtml, workspacePublicKey, WORKSPACE_FILES } from './workspace-release.mjs';

const ASSET = /^\/workspace\/([0-9a-f]{64})\/([a-z.-]+)$/;
const MAX_BUNDLES = 8;

export function createRelayWorkspace(publicKey, load) {
  const key = workspacePublicKey(publicKey);
  const baked = workspaceBundle();
  const local = verifyWorkspace(baked, baked.id).files;
  // Store verified bytes only. Old tabs can finish loading their own module graph across a worker switch.
  const bundles = new Map();
  const send = (res, name, body) => {
    res.writeHead(200, { 'content-type': WORKSPACE_FILES[name], 'cache-control': 'no-store' });
    res.end(body);
  };
  return {
    loginAsset(res, path) { send(res, path.slice(1), local[path.slice(1)]); },
    async serve(res, path, owner) {
      if (!key) {
        const name = path === '/' ? 'index.html' : path.slice(1);
        if (!Object.hasOwn(local, name) || (name === 'index.html' && path !== '/')) return false;
        send(res, name, local[name]);
        return true;
      }
      if (path === '/') {
        let bundle;
        try { bundle = verifyWorkspace(await load(owner), baked.id, key); }
        catch {
          res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', 'retry-after': '5' });
          res.end('Manolo workspace is unavailable. Refresh in a moment.');
          return true;
        }
        bundles.delete(bundle.id);
        bundles.set(bundle.id, bundle.files);
        if (bundles.size > MAX_BUNDLES) bundles.delete(bundles.keys().next().value);
        send(res, 'index.html', workspaceHtml(bundle.files['index.html'], bundle.id));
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
