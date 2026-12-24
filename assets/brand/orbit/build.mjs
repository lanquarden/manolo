// Render the real Pulse at build time. The review file has no runtime dependencies.
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8');
const { outputFiles } = await build({
  entryPoints: ['assistant/plugin/pulse.tsx'],
  bundle: true,
  write: false,
  outfile: 'pulse.js',
  jsx: 'automatic',
  external: ['react'],
  format: 'cjs',
});
const [js, css] = outputFiles;
const mod = {};
new Function('module', 'require', js.text)(mod, createRequire(import.meta.url));
const examples = {
  Idle: [0, 0, 0],
  Working: [3, 0, 0],
  Waiting: [0, 1, 0],
  Blocked: [0, 0, 1],
  Mixed: [3, 1, 1],
};
const samples = Object.entries(examples).map(([name, [working, waiting, blocked]]) => {
  const svg = renderToStaticMarkup(createElement(mod.exports.Pulse, { working, waiting, blocked }));
  return `<template id="${name}">${svg}</template>`;
});
const painter = await build({
  entryPoints: ['assistant/plugin/orbit-painter.ts'], bundle: true, write: false, format: 'esm',
});
console.log(
  read('review.html')
    .replace('/* pulse */', () => css.text)
    .replace('<!-- samples -->', () => samples.join(''))
    .replace('/* orbit */', () => painter.outputFiles[0].text + read('orbit.js')),
);
