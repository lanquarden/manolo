// Explicit build input only. Never infer selection from Home or assistant grants.
import { readFile } from 'node:fs/promises';
import { hostVersion, sha256, verifyArtifact } from '../../updates/release.mjs';

export async function usageArtifact(root = new URL('./', import.meta.url)) {
  const files = [];
  async function add(path) {
    const bytes = await readFile(new URL(path, root));
    files.push({ path, sha256: sha256(bytes), content: bytes.toString('base64') });
  }
  for (const path of ['plugin.json', 'contract.ts', 'server.ts', 'web.tsx', 'usage-directory.ts',
    'usage.ts', 'usage-schema.ts', 'usage-access.ts', 'usage-server.ts', 'usage-scan.ts',
    'usage-db.ts', 'usage-attribution.ts', 'usage-tasks.ts', 'usage-attempts.ts', 'usage-query.ts',
    'usage-web.tsx', 'usage.module.css']) await add(path);
  files.sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return verifyArtifact({ name: 'manolo.usage', kind: 'plugin', version: '0.1.2', requiresRoam: hostVersion,
    apiVersion: 1, storageVersion: 1, capabilities: ['usage-read'], files,
    changes: 'Optional owner-only usage snapshot. No task, messaging or model controls.' });
}
