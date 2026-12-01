#!/usr/bin/env node
import { readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { WORKSPACE_ARTIFACT_LIMIT } from '../src/workspace-artifact.mjs';
import { createNextWorkspacePage } from '../src/relay-next-workspace.mjs';
import { WORKSPACE_FILES, verifyNextWorkspace, verifyWorkspace } from '../src/workspace-release.mjs';

// Run this tool from a trusted checkout. The downloaded artifact supplies only browser assets.
const [file, ...rest] = process.argv.slice(2);
if (!file || rest.length) throw new Error('Usage: node tools/local-workspace-preview.mjs <workspace.json>');
const stat = statSync(file);
if (!stat.isFile() || stat.size > WORKSPACE_ARTIFACT_LIMIT) throw new Error('Invalid workspace artifact file.');
const { manifest, assets, format, revision } = JSON.parse(readFileSync(file, 'utf8'));
// Integrity only. An unsigned artifact must never be treated as trusted or served to a real owner origin.
let files;
let nextPage;
if (format === 'next-v2' && manifest?.format === format && manifest.revision === revision) {
  const verified = verifyNextWorkspace({ format, revision, assets }, undefined, manifest.bundleId);
  nextPage = createNextWorkspacePage(verified);
} else if (format === undefined && manifest?.format === undefined) {
  ({ files } = verifyWorkspace({ assets }, manifest?.bundleId));
} else {
  throw new Error('Invalid workspace artifact format.');
}
const fixtures = new Map(Object.entries({
  '/api/session': { user: 'Preview', agent: 'fixture', browser: false },
  '/api/turns': { turns: [] },
  '/api/sessions': { sessions: [] },
  '/api/inbox': { messages: [], questions: [], taskItems: [] },
  '/api/tasks': { tasks: [] },
  '/api/tasks/events': { events: [] },
}));
const vendor = new Map([
  ['/vendor/markdown-it.min.js', new URL('../node_modules/markdown-it/dist/markdown-it.min.js', import.meta.url)],
  ['/vendor/pele.js', new URL('../node_modules/pele/dist/pele.js', import.meta.url)],
]);
const server = createServer((req, res) => {
  const url = req.url;
  res.setHeader('content-security-policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('cache-control', 'no-store');
  const send = (status, type, body) => { res.writeHead(status, { 'content-type': type }); res.end(body); };
  if (req.headers.host !== `127.0.0.1:${server.address().port}`) return send(403, 'text/plain', 'Loopback preview only.');
  if (req.method !== 'GET') return send(405, 'application/json', '{"error":"Preview is read-only."}');
  if (fixtures.has(url)) return send(200, 'application/json', JSON.stringify(fixtures.get(url)));
  if (nextPage) {
    const path = url.split('?')[0];
    if (path === '/' || path === '/next-workspace') {
      res.writeHead(308, { location: '/next-workspace/' });
      return res.end();
    }
    if (path === '/next-workspace/') {
      res.setHeader('content-security-policy', nextPage.csp);
      return send(200, 'text/html; charset=utf-8', nextPage.page);
    }
    const asset = nextPage.assets.get(path);
    if (asset) return send(200, asset.type, asset.body);
  } else {
    const name = url === '/' ? 'index.html' : url.split('?')[0].slice(1);
    if (Object.hasOwn(files, name)) return send(200, WORKSPACE_FILES[name], files[name]);
  }
  if (vendor.has(url)) {
    try { return send(200, 'text/javascript', readFileSync(vendor.get(url))); }
    catch { return send(503, 'text/plain', 'Install dependencies in the trusted checkout.'); }
  }
  return send(404, 'application/json', '{"error":"Not available in the local preview."}');
});
server.listen(0, '127.0.0.1', () => console.log(`http://127.0.0.1:${server.address().port}${nextPage ? '/next-workspace/' : '/'}`));
