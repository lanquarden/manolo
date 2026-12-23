import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';

// Optional interceptor for protocol tests; return true to replace a response.
export async function testRegistry(t, intercept) {
  const blobs = new Map();
  const manifests = new Map();
  const root = '/v2/test/capabilities/';
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (intercept?.(req, res, url, { blobs, manifests })) return;
    const path = url.pathname.slice(root.length);
    if (!url.pathname.startsWith(root)) return res.writeHead(404).end();
    if (req.method === 'POST' && path === 'blobs/uploads/') {
      return res.writeHead(202, { Location: `${root}blobs/uploads/session?_state=a%20b%2Bc` }).end();
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    const [route, ref] = path.split('/');
    if (req.method === 'PUT') {
      if (path === 'blobs/uploads/session' && url.search.startsWith('?_state=a%20b%2Bc&') &&
          url.searchParams.get('digest') === digest && req.headers['content-type'] === 'application/octet-stream') {
        blobs.set(digest, bytes);
      } else if (route === 'manifests') {
        const manifest = JSON.parse(bytes);
        if (manifest.mediaType !== req.headers['content-type'] ||
            ![manifest.config, ...manifest.layers].every(d => blobs.get(d.digest)?.length === d.size)) {
          return res.writeHead(400).end();
        }
        manifests.set(ref, bytes);
        manifests.set(digest, bytes);
      } else return res.writeHead(400).end();
      return res.writeHead(201, { 'Docker-Content-Digest': digest }).end();
    }
    const data = route === 'manifests' ? manifests.get(ref) : blobs.get(ref);
    if (!data) return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': route === 'manifests' ? JSON.parse(data).mediaType : 'application/octet-stream' }).end(data);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}/test/capabilities`;
}
