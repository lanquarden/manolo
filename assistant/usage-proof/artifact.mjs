// Explicit build input only. Never infer selection from Home or assistant grants.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hostVersion, sha256, verifyArtifact } from '../../updates/release.mjs';

export async function usageArtifact(root = new URL('./', import.meta.url)) {
  const base = typeof root === 'string' ? root : fileURLToPath(root);
  const files = [];
  async function add(path) {
    const bytes = await readFile(join(base, path));
    files.push({ path, sha256: sha256(bytes), content: bytes.toString('base64') });
  }
  for (const path of ['plugin.json', 'contract.ts', 'server.ts', 'web.tsx', 'usage-directory.ts',
    'usage-access.ts', 'usage-server.ts', 'usage-scan.ts', 'usage-db.ts', 'usage-attribution.ts',
    'usage-report.ts', 'usage-web.tsx', 'usage.module.css']) await add(path);
  files.sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return verifyArtifact({ name: 'manolo.usage', kind: 'plugin', version: '0.1.4', requiresRoam: hostVersion,
    apiVersion: 1, storageVersion: 1, capabilities: ['usage-read'], files,
    changes: 'Aggregate-only owner Usage view and interactive seven-UTC-day report; no legacy rows or unattended collection.' });
}
