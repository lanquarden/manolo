import { build } from 'esbuild';
import { relative, resolve } from 'node:path';

// Keep the signed component within the verifier's 512-file limit. Only fold
// private dialog and sheet modules into their single entry. Shared modules
// (especially React contexts), CSS modules and Roam APIs stay external.
export async function bundleDialogs(source) {
  const shared = new Set([
    'dialogs/agent.tsx', 'dialogs/ask.tsx', 'dialogs/cell.tsx', 'dialogs/defaults.tsx',
    'dialogs/delete.tsx', 'dialogs/ends.tsx', 'dialogs/frame.tsx', 'dialogs/having.ts',
    'dialogs/on-grid.ts', 'dialogs/what-changes.tsx', 'dialogs/which-grid.tsx',
    'dialogs/leaving.tsx', 'dialogs/note.tsx', 'dialogs/put-on.tsx',
    'sheets/agent-row.tsx', 'sheets/calm.ts', 'sheets/frame.tsx', 'sheets/kept.tsx',
    'sheets/long.tsx', 'sheets/row.tsx',
  ]);
  const result = await build({
    absWorkingDir: source, entryPoints: ['dialogs.tsx'], bundle: true, write: false,
    format: 'esm', jsx: 'preserve', packages: 'external', metafile: true,
    plugins: [{ name: 'private-dialogs', setup(build) {
      build.onResolve({ filter: /^\./ }, args => {
        if (args.kind === "entry-point") return;
        const path = relative(source, resolve(args.resolveDir, args.path));
        if (/^(dialogs|sheets)\/[^/]+\.tsx?$/.test(path) && !shared.has(path)) return;
        return { path: './' + path, external: true };
      });
    } }],
  });
  return { folded: new Set(Object.keys(result.metafile.inputs)), text: result.outputFiles[0].text };
}
