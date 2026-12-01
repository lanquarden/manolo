#!/usr/bin/env node
// Packages the workspace UI for the signed artifact path: either the six legacy shell files from the git revision, or a
// built Next.js static export (`NEXT_WORKSPACE_REVISION=<sha> npm --prefix web run build`) named by `--next`.
//
// The legacy output is unchanged, byte for byte, because a deployed worker still verifies the v1 bundle and its approval.
// The Next output is a v2 artifact: the bundle names its own format and revision, its assets are keyed by export-relative
// path (`index.html`, `_next/static/chunks/<chunk>.js`), and the page inside addresses them at
// `/workspace-next/<revision>/...`, so a bundle can never be served under another revision's URLs.
import { execFileSync } from 'node:child_process';
import { createPrivateKey } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import {
  WORKSPACE_LEGACY_ARTIFACT_LIMIT, WORKSPACE_NEXT_ARTIFACT_LIMIT, WORKSPACE_REVISION, signWorkspaceManifest,
  workspaceBackend,
} from '../src/workspace-artifact.mjs';
import {
  NEXT_WORKSPACE_LIMITS, approveNextWorkspace, approveWorkspace, nextWorkspaceBundle, workspaceBundle,
} from '../src/workspace-release.mjs';

const NEXT_ASSET_NAMESPACE = '/workspace-next';
const NEXT_ASSET_DIR = '_next/static/';
const NEXT_TYPES = new Set(['.js', '.css']);
const NEXT_MAX_FILES = NEXT_WORKSPACE_LIMITS.files;
const SCRIPT = /<script\b([^>]*)>/gi;
const TAG = /<(script|link)\b([^>]*)>/gi;
const attribute = (name, attributes) => new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, "i").exec(attributes)?.[1];

const USAGE = 'Usage: node tools/workspace-artifact.mjs build <full-commit-sha> [private-key-file] [--next <export-dir>]';

const escape = (value) => value.replace(/[/\\^$*+?.()|[\]{}]/g, '\\$&');
// Every absolute path into one namespace. Built per call: a shared `/g` regex carries `lastIndex` between uses.
const pathsIn = (text, namespace) => [...text.matchAll(new RegExp(`(?<![\\w-])${escape(namespace)}/([A-Za-z0-9._/-]+)`, 'g'))]
  .map(([, rest]) => rest);

function parseArgs(argv) {
  const options = { next: undefined, positional: [] };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg !== '--next') {
      if (arg.startsWith('--')) throw new Error(`Unknown option ${arg}\n${USAGE}`);
      options.positional.push(arg);
      continue;
    }
    if (options.next !== undefined) throw new Error(`--next may be given only once\n${USAGE}`);
    const value = argv[index + 1];
    if (value === undefined || value === '' || value.startsWith('--')) throw new Error(`--next needs an export directory\n${USAGE}`);
    options.next = value;
    index += 1;
  }
  return options;
}

// A build artifact is bytes: a link is a path out of the export that a walk would otherwise honour.
function walk(directory, prefix, names) {
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((left, right) => (left.name < right.name ? -1 : 1))) {
    const name = entry.name;
    if (name === '' || name === '.' || name === '..' || /[\\/\0]/.test(name)) {
      throw new Error(`The export contains an unusable name: ${JSON.stringify(prefix + name)}`);
    }
    const absolute = join(directory, name);
    if (lstatSync(absolute).isSymbolicLink()) throw new Error(`The export contains a symlink: ${prefix + name}`);
    if (entry.isDirectory()) {
      walk(absolute, `${prefix}${name}/`, names);
      continue;
    }
    if (!entry.isFile()) throw new Error(`The export contains a non-file: ${prefix + name}`);
    // Unlisted extensions are not packaged, exactly as the relay does not serve them. A page that needs one fails the
    // reference check below rather than shipping an artifact whose request would 404.
    if (!NEXT_TYPES.has(name.slice(name.lastIndexOf('.')))) continue;
    names.push(`${prefix}${name}`);
  }
}

// The loaded path must still be inside the real export root, whatever the walk saw.
function inside(root, name) {
  const real = realpathSync(join(root, name));
  if (!real.startsWith(root + sep)) throw new Error(`Asset escapes the export directory: ${name}`);
  return real;
}

/**
 * Reads the packaged asset set out of one built export: `index.html` plus the typed `.js`/`.css` files under
 * `_next/static/`, and nothing else. It refuses an export that addresses the demo namespace, a bare `/_next/` path, or a
 * revision other than the one requested, because those are the three ways a page could load code that this artifact does
 * not carry, or the code of a different revision. Returns a `Map` of export-relative path to bytes, `index.html` first.
 */
export function readNextExport(exportDir, revision) {
  if (typeof exportDir !== 'string' || exportDir.trim() === '') throw new Error('--next needs a directory containing a Next static export');
  if (!WORKSPACE_REVISION.test(revision ?? '')) throw new Error(`Expected a full 40-character commit SHA, not ${JSON.stringify(revision)}`);
  const root = (() => {
    try {
      return realpathSync(resolve(exportDir));
    } catch (error) {
      throw new Error(`--next ${exportDir} cannot be resolved (${error.message})`);
    }
  })();
  if (!statSync(root).isDirectory()) throw new Error(`--next ${exportDir} is not a directory`);

  const indexPath = join(root, 'index.html');
  let index;
  try {
    if (lstatSync(indexPath).isSymbolicLink()) throw new Error('is a symlink');
    index = readFileSync(indexPath);
  } catch (error) {
    throw new Error(`--next ${exportDir} has no readable index.html (${error.message}): did \`npm --prefix web run build\` write it?`);
  }

  const names = [];
  const staticDir = join(root, '_next', 'static');
  try {
    if (!statSync(staticDir).isDirectory()) throw new Error('not a directory');
    walk(staticDir, NEXT_ASSET_DIR, names);
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`The export has no ${NEXT_ASSET_DIR.replace(/\/$/, '')} directory: did \`next build\` write it?`);
    throw error;
  }
  if (names.length + 1 > NEXT_MAX_FILES) throw new Error(`The export has more than ${NEXT_MAX_FILES} assets`);

  const text = index.toString('utf8');
  for (const [, foreign] of text.matchAll(new RegExp(`(?<![\\w-])${escape(NEXT_ASSET_NAMESPACE)}/([0-9a-f]{40})/`, 'g'))) {
    if (foreign !== revision) {
      throw new Error(
        `The export addresses revision ${foreign}, but this artifact is for ${revision}: rebuild it with NEXT_WORKSPACE_REVISION=${revision}`
      );
    }
  }
  for (const [namespace, what] of [
    ['/next-workspace', 'the demo namespace /next-workspace/'],
    ['/_next', 'a bare /_next/ path'],
  ]) {
    if (new RegExp(`(?<![\\w-])${escape(namespace)}/`).test(text)) {
      throw new Error(`The export carries ${what}: it would be requested from the wrong origin path`);
    }
  }

  // Every absolute path into this revision's namespace is a file the artifact must contain. The inline flight payload
  // names chunk URLs the same way the tags do, which is why this reads the document and not just its tags.
  const namespace = `${NEXT_ASSET_NAMESPACE}/${revision}/`;
  const known = new Set(names);
  const referenced = new Set(pathsIn(text, namespace));
  for (const [, tag, attributes] of text.matchAll(TAG)) {
    const where = tag.toLowerCase() === 'script' ? 'src' : 'href';
    const source = attribute(where, attributes);
    // An empty, in-page or scheme-qualified value is not a file this origin has to answer. A relative path is: it would
    // resolve against whatever URL the page happens to be served from, which is how a chunk ends up off-namespace.
    if (source === undefined || source === '' || source.startsWith('#') || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(source)) continue;
    if (!source.startsWith('/')) {
      throw new Error(`<${tag} ${where}="${source}"> is relative; a packaged page must address every asset under ${namespace}`);
    }
    if (!source.startsWith(namespace)) {
      throw new Error(`<${tag} ${where}="${source}"> is outside ${namespace}, so this export is not from this revision`);
    }
    referenced.add(source.slice(namespace.length));
  }
  for (const name of [...referenced].sort()) {
    if (known.has(name) || name === '' || name === '_next/' || name === '_next/static/') continue;
    throw new Error(`index.html refers to ${name}, which is not a packaged ${[...NEXT_TYPES].join('/')} asset under ${NEXT_ASSET_DIR}`);
  }
  const scripts = [...text.matchAll(SCRIPT)].map(([, attributes]) => attribute('src', attributes))
    .filter((source) => source !== undefined && source.startsWith(`${namespace}${NEXT_ASSET_DIR}`) && source.endsWith('.js'));
  if (scripts.length === 0) {
    throw new Error(`index.html loads no ${namespace}${NEXT_ASSET_DIR}*.js script: the exported page would render nothing`);
  }

  const files = new Map([['index.html', index]]);
  let total = index.length;
  for (const name of names) {
    const bytes = readFileSync(inside(root, name));
    total += bytes.length;
    if (bytes.length > NEXT_WORKSPACE_LIMITS.fileBytes) {
      throw new Error(`The export file ${name} is larger than the ${NEXT_WORKSPACE_LIMITS.fileBytes} bytes an artifact can carry`);
    }
    if (total > NEXT_WORKSPACE_LIMITS.totalBytes) {
      throw new Error(`The export is larger than the ${NEXT_WORKSPACE_LIMITS.totalBytes} bytes a Next workspace artifact can carry: ${name} crossed it`);
    }
    files.set(name, bytes);
  }
  return files;
}

/**
 * Builds the v2 artifact for one export: the wire bundle's own fields (`format`, `revision`, `assets`) carry the payload,
 * and the manifest names the id of exactly those bytes. The bundle id preimage, the detached approval and the manifest
 * signature message all live in the workspace release module, so this tool never restates them - it only assembles.
 */
function nextArtifact(revision, files, backend, key) {
  // The id is deliberately not part of the wire body: it belongs to the manifest, where the signature covers it.
  const { id, ...bundle } = nextWorkspaceBundle(revision, Object.fromEntries(files));
  const manifest = { format: bundle.format, revision: bundle.revision, backend, bundleId: id };
  const artifact = { ...bundle, manifest };
  if (key === undefined) return artifact;
  // `signWorkspaceManifest` signs the v2 message for a `format: 'next-v2'` manifest, and `approveNextWorkspace` uses its
  // own domain, so a v2 approval cannot be replayed as a v1 one or the other way round.
  artifact.approval = approveNextWorkspace(id, key);
  artifact.signature = signWorkspaceManifest(manifest, key);
  return artifact;
}

function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  const [command, revision, keyFile, ...rest] = options.positional;
  if (command !== 'build' || !WORKSPACE_REVISION.test(revision ?? '') || rest.length) throw new Error(USAGE);

  const git = (...args) => execFileSync('git', args, { maxBuffer: 8 * 1024 * 1024 });
  const read = path => git('show', `${revision}:${path}`);
  const paths = git('ls-tree', '-r', '-z', '--name-only', revision, '--', 'src').toString('utf8').split('\0');
  const key = keyFile === undefined ? undefined : createPrivateKey(readFileSync(keyFile));

  let output;
  if (options.next === undefined) {
    // The legacy shell bundle, unchanged: same six files, same v1 manifest and approval.
    const { id, assets } = workspaceBundle(name => read(`src/web/${name}`));
    const manifest = { revision, backend: workspaceBackend(paths, read), bundleId: id };
    const artifact = { manifest, assets };
    if (key !== undefined) {
      artifact.approval = approveWorkspace(id, key);
      artifact.signature = signWorkspaceManifest(manifest, key);
    }
    output = `${JSON.stringify(artifact)}\n`;
  } else {
    const files = readNextExport(options.next, revision);
    output = `${JSON.stringify(nextArtifact(revision, files, workspaceBackend(paths, read), key))}\n`;
  }

  // Each format keeps its own cap: a legacy artifact is still bounded by the 512 KiB bundle it always had, so a rollout
  // in front of an image that predates v2 cannot be handed something it would reject for the wrong reason.
  const limit = options.next === undefined ? WORKSPACE_LEGACY_ARTIFACT_LIMIT : WORKSPACE_NEXT_ARTIFACT_LIMIT;
  if (Buffer.byteLength(output) > limit) throw new Error('Workspace artifact is too large.');
  process.stdout.write(output);
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
