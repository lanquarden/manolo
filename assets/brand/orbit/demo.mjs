import { build } from 'esbuild';
const {
  outputFiles: [js, css],
} = await build({
  entryPoints: ['assets/brand/orbit/demo.tsx'],
  bundle: true,
  jsx: 'automatic',
  write: false,
  outfile: 'demo.js',
  minify: true,
});
console.log(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Manolo · Synthetic task orbit</title><style>${css.text}
</style><div id="demo"></div><script>${js.text.replaceAll('</script', '<\\/script')}</script></html>`);
