// Fails the build if the static export would need a weaker CSP than the relay sends, or would render a blank page, or
// would address its own assets outside the namespace it was built for.
//
// The relay pins this page's inline bootstrap scripts by hash (`script-src 'self' 'sha256-...'`), so this check does not
// touch scripts. It does check the parts the relay cannot hash: `style-src 'self'` refuses a `style` attribute or a
// `<style>` element, and `default-src 'none'` refuses every off-origin asset. It also checks the addressing contract, so a
// build that would render a blank page - or one whose chunks are requested from another UI's paths - fails here instead
// of in the browser.
//
// Two builds share this script, switched by the same `NEXT_WORKSPACE_REVISION` that `next.config.ts` reads:
//
//  - The demo/test export (`/next-workspace/`): every URL, the page included, carries that basePath. Every exported HTML
//    file is checked, because the relay serves this directory as a route tree.
//  - The packaged export (`/workspace-next/<revision>/`): assets carry the commit they were built from and the page
//    carries no basePath, so nothing on it resolves against whatever UI happens to be deployed. Only `index.html` ships
//    in the artifact, so only it is checked - and a `/next-workspace/` or `/_next/` path in it is a failure.
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "out");
const basePath = "/next-workspace";
const assetNamespace = "/workspace-next";
const REVISION = /^[0-9a-f]{40}$/;

const revision = process.env.NEXT_WORKSPACE_REVISION === "" ? undefined : process.env.NEXT_WORKSPACE_REVISION;
if (revision !== undefined && !REVISION.test(revision)) {
  throw new Error(`NEXT_WORKSPACE_REVISION must be a full 40-character hex commit SHA, not ${JSON.stringify(revision)}.`);
}
const packaged = revision !== undefined;
// What every local URL on the page must start with, and the narrower prefix an asset URL must carry.
const prefix = packaged ? `${assetNamespace}/${revision}` : basePath;
const assetPrefix = `${prefix}/_next/static/`;

async function htmlFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await htmlFiles(path)));
    else if (entry.name.endsWith(".html")) files.push(path);
  }
  return files;
}

// The tags that load something the relay has to serve: a script, and every `<link>` (stylesheet, preload, icon).
const TAG = /<(script|link)\b([^>]*)>/gi;
const attribute = (name, attributes) =>
  new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, "i").exec(attributes)?.[1];

// An empty, in-page, scheme-qualified (`https:`, `data:`, `mailto:`) or protocol-relative value is not a local file the
// export can get wrong. Everything else is a path this origin has to answer.
const isLocal = (value) =>
  value.length > 0 && !value.startsWith("#") && !/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(value);

const isPrefixed = (value) => value === prefix || value.startsWith(`${prefix}/`);

const all = await htmlFiles(out).catch(() => {
  throw new Error("out/ is missing: did `next build` write the static export?");
});
const files = packaged ? all.filter(path => relative(out, path) === "index.html") : all.sort();
if (files.length === 0) throw new Error("out/ contains no HTML: did `next build` write the static export?");

let checked = 0;
let assetScripts = 0;
for (const path of files) {
  const name = relative(out, path);
  const html = await readFile(path, "utf8");

  if (/\sstyle\s*=\s*["']/.test(html)) throw new Error(`${name}: a style attribute would need style-src 'unsafe-inline'`);
  if (/<style[\s>]/.test(html)) throw new Error(`${name}: a <style> element would need style-src 'unsafe-inline'`);

  for (const [, tag, attributes] of html.matchAll(TAG)) {
    const source = attribute(tag.toLowerCase() === "script" ? "src" : "href", attributes);
    if (source === undefined || !isLocal(source)) continue;
    if (!isPrefixed(source)) {
      const why = packaged
        ? source.startsWith(`${basePath}/`) || source === basePath
          ? `carries the demo basePath ${basePath}, which a packaged page must not use`
          : `is outside the revision namespace ${prefix}`
        : `is a local reference outside basePath ${basePath}`;
      throw new Error(
        `${name}: <${tag} ${tag.toLowerCase() === "script" ? "src" : "href"}="${source}"> ${why}, so it would be ` +
          `requested from the wrong origin path`
      );
    }
    checked += 1;
    if (!source.startsWith(assetPrefix)) continue;
    // The relay serves `index.html` plus the files it walked under `_next/static/` and nothing else, so a reference to a
    // file the build did not write is a 404 at runtime rather than a broken link.
    const asset = source.slice(prefix.length + 1);
    const exists = await readFile(join(out, asset)).then(
      () => true,
      () => false
    );
    if (!exists) throw new Error(`${name}: ${source} points at ${asset}, which the export does not contain`);
    if (tag.toLowerCase() === "script" && source.endsWith(".js")) assetScripts += 1;
  }
}

// `index.html` is the only page the relay serves, and the page is inert without at least one of its chunk scripts. Counting
// prefixed references alone would pass a build whose scripts were all dropped.
const index = await readFile(join(out, "index.html"), "utf8");
const indexScripts = [...index.matchAll(/<script\b([^>]*)>/gi)]
  .map(([, attributes]) => attribute("src", attributes))
  .filter((source) => source !== undefined && source.startsWith(assetPrefix) && source.endsWith(".js"));
if (indexScripts.length === 0) {
  throw new Error(`index.html loads no ${assetPrefix}*.js script: the exported page would render nothing`);
}

// The packaged page's whole point is that its assets belong to one revision. A bare `/_next/...` would be fetched from
// this origin's root, and a `/next-workspace/...` path would be served from whichever demo/relay UI is installed. The
// flight payload inside the inline scripts names chunk URLs too, which is why this reads the whole document and not just
// the tags above.
if (packaged) {
  const leaks = [
    [/(?<![\w-])\/_next\//g, "a bare /_next/ path"],
    [/(?<![\w-])\/next-workspace\//g, `the demo namespace ${basePath}/`],
  ];
  for (const [pattern, what] of leaks) {
    const found = [...index.matchAll(pattern)].map(([match]) => match);
    if (found.length !== 0) {
      throw new Error(`index.html carries ${what} (${found.length} time(s)); a packaged page must address only ${prefix}/`);
    }
  }
  for (const [, foreign] of index.matchAll(/(?<![\w-])\/workspace-next\/([0-9a-f]{40})\//g)) {
    if (foreign !== revision) {
      throw new Error(`index.html references revision ${foreign}, but this build is NEXT_WORKSPACE_REVISION=${revision}`);
    }
  }
}

console.log(
  `Checked ${files.length} HTML file(s) for ${packaged ? `the packaged export under ${prefix}/` : `the demo export under ${basePath}/`}: ` +
    `no inline CSS, no remote assets, ${checked} prefixed reference(s), ${assetScripts} prefixed script asset(s), ` +
    `${indexScripts.length} on index.html.`
);
