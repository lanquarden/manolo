import { cp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// Always assemble a fresh pair. Never overlay a running assistant: a leftover
// worker.ts or server.ts would reactivate the old scheduler and dispatcher.
export async function assemble(root) {
  const grid = join(root, 'pasevin.kurowire');
  const app = join(root, 'manolo.assistant');
  await mkdir(dirname(root), { recursive: true });
  await mkdir(root);
  await mkdir(app);
  await writeFile(
    join(app, 'package.json'),
    JSON.stringify({
      type: 'module',
      version: JSON.parse(await readFile(join(import.meta.dirname, 'plugin.json'), 'utf8')).version,
      devDependencies: { '@earendil-works/pi-roam': '1.12.0' },
      peerDependencies: { '@earendil-works/pi-roam': '1.12.0' },
    }),
  );
  await mkdir(grid);
  const contract = fileURLToPath(import.meta.resolve('kurowire/contract'));
  await cp(dirname(contract), grid, { recursive: true });
  const src = import.meta.dirname;
  for (const file of [
    'plugin.ts',
    'orbit.tsx',
    'orbit.module.css',
    'orbit-painter.ts',
    'constellation.ts',
    'gloves.ts',
    'pulse.tsx',
    'pulse.module.css',
    'satellites.ts',
    'watch.ts',
    'tsconfig.json',
  ]) {
    await cp(join(src, '../plugin', file), join(app, file));
  }
  for (const file of ['web.tsx', 'web.module.css', 'README.md', 'plugin.json', 'summary.ts']) {
    await cp(join(src, file), join(app, file));
  }
  // Roam plugins are self-contained. Include only the exported data contract,
  // never Kurowire's execution facets in the Today bundle.
  const result = await build({
    entryPoints: [contract],
    external: ['@earendil-works/*'],
    format: 'esm',
    bundle: true,
    write: false,
    treeShaking: true,
  });
  await writeFile(join(app, 'grid.ts'), result.outputFiles[0].contents);
  await cp(join(grid, 'LICENSE'), join(app, 'LICENSE'));
  return { grid, app };
}
if (import.meta.main) {
  if (!process.argv[2]) throw Error('Specify a new output directory');
  await assemble(resolve(process.argv[2]));
}
