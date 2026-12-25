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
body{margin:0;background:#f5f6ef;--semantic-color-text-primary:#172e3b;--semantic-color-text-secondary:#31505c;--semantic-typography-ui-primary:15px system-ui}
[data-color-scheme=dark] body{color-scheme:dark;background:#101d27;--semantic-color-text-primary:#def2f3;--semantic-color-text-secondary:#acd7df}
[data-demo]{min-height:100vh}output{font:14px monospace}#demo button:disabled{opacity:.42}
</style><div id="demo"></div><script>${js.text.replaceAll('</script', '<\\/script')}</script></html>`);
