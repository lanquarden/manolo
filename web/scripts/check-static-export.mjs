// Fails the build if the static export would need a weaker CSP than the relay sends, or would render a blank page.
//
// The relay pins this page's inline bootstrap scripts by hash (`script-src 'self' 'sha256-...'`), so this check does not
// touch scripts. It does check the parts the relay cannot hash: `style-src 'self'` refuses a `style` attribute or a
// `<style>` element, and `default-src 'none'` refuses every off-origin asset. It also checks the basePath contract, so a
// build that would render a blank page fails here instead of in the browser.
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "out");
const basePath = "/next-workspace";
const assetPrefix = `${basePath}/_next/static/`;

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

const isPrefixed = (value) => value === basePath || value.startsWith(`${basePath}/`);

const files = await htmlFiles(out).catch(() => {
  throw new Error("out/ is missing: did `next build` write the static export?");
});
if (files.length === 0) throw new Error("out/ contains no HTML: did `next build` write the static export?");

let checked = 0;
let assetScripts = 0;
for (const path of files.sort()) {
  const name = relative(out, path);
  const html = await readFile(path, "utf8");

  if (/\sstyle\s*=\s*["']/.test(html)) throw new Error(`${name}: a style attribute would need style-src 'unsafe-inline'`);
  if (/<style[\s>]/.test(html)) throw new Error(`${name}: a <style> element would need style-src 'unsafe-inline'`);

  for (const [, tag, attributes] of html.matchAll(TAG)) {
    const source = attribute(tag.toLowerCase() === "script" ? "src" : "href", attributes);
    if (source === undefined || !isLocal(source)) continue;
    if (!isPrefixed(source)) {
      throw new Error(
        `${name}: <${tag} ${tag.toLowerCase() === "script" ? "src" : "href"}="${source}"> is a local reference ` +
          `outside basePath ${basePath}, so it would be requested from the wrong origin path`
      );
    }
    checked += 1;
    if (!source.startsWith(assetPrefix)) continue;
    // The relay serves `index.html` plus the files it walked under `_next/static/` and nothing else, so a reference to a
    // file the build did not write is a 404 at runtime rather than a broken link.
    const asset = source.slice(basePath.length + 1);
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

console.log(
  `Checked ${files.length} HTML file(s): no inline CSS, no remote assets, ${checked} basePath reference(s), ` +
    `${assetScripts} prefixed script asset(s), ${indexScripts.length} on index.html.`
);
