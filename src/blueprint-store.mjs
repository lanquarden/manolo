/**
 * The agent-local Blueprint bundle store: one complete Blueprint bundle per revision, kept on this agent's own volume
 * beside the global context store, published atomically, addressed by content and retained for the Tasks that pin it.
 *
 * It is deliberately the *same* machinery as `src/global-context.mjs`, never a second lifetime or locking scheme:
 *
 *     $MANOLO_DATA_DIR/blueprints/
 *       active.json              {"revision": <64 hex>|null, "previous": <64 hex>|null}
 *       revisions/<revision>/    the bundle bytes: manifest.json plus the files it names
 *       meta/<revision>.json     origin, how it was published, and when
 *
 * A revision directory is a bundle directory, exactly as `MANOLO_BLUEPRINTS_DIR` is: `loadWorkBlueprints` reads it
 * unchanged, so the closed manifest schema, the per-Blueprint limits and every hard ceiling (known tools, the
 * operator's repository map, role and orchestrator rules) are the ones the loader already enforces. The store adds no
 * second validator; it validates by loading the staged bytes and refuses anything the loader refuses.
 *
 * Two properties follow from that, and both are load-bearing:
 *
 *  - A revision id is the SHA-256 of its own bytes, so the same bundle published twice is one revision, and an import of
 *    the GitOps bundle is byte-identical to the bundle already running.
 *  - Metadata lives *outside* the revision directory. A revision directory has to stay exactly the bytes of a bundle, so
 *    a provenance record may not be a file inside it.
 *
 * Publishing is a temp directory plus a rename, the pointer is written the same way, and a concurrent editor is refused
 * against the revision it read (optimistic concurrency). When the store is full it refuses rather than evicting a
 * revision a durable Task may still pin.
 */
import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { loadWorkBlueprints, MAX_BLUEPRINT_FILES, MAX_BLUEPRINTS } from './work-blueprints.mjs';

// The wire cap for one projection or one publish. The bundle it carries is at most MAX_BUNDLE_BYTES of text, and JSON
// escaping can at most double a legal text (a tab or a newline becomes two bytes), so this is the global context store's
// own limit and is never the binding one.
export const BLUEPRINT_WIRE_LIMIT = 2 * 1024 * 1024;
// Retained revisions, exactly as for the global context: a durable Task and a conversation replay both pin a revision, so
// a full store refuses a new one instead of evicting a pin.
export const MAX_REVISIONS = 128;
// 64 KiB per file and 256 KiB per bundle mirror the global context store's limits. The closed manifest schema is already
// stricter where it matters: 8 files per Blueprint, 16 KiB per file and 4,000 characters of rendered instructions, so at
// most ~96 KiB of instruction text across the 24 Blueprints a manifest may declare, plus a 32 KiB manifest. These caps
// are therefore never the binding limit for a bundle the loader accepts; they bound the volume a store can grow to.
export const MAX_FILE_BYTES = 64 * 1024;
export const MAX_BUNDLE_BYTES = 256 * 1024;
// This one differs from the global store's 128 on purpose: the closed manifest admits up to 24 Blueprints naming 8 files
// each, plus the manifest itself, and a lower count would refuse a bundle the loader accepts.
export const MAX_BUNDLE_FILES = 1 + MAX_BLUEPRINTS * MAX_BLUEPRINT_FILES;

export const BLUEPRINT_MANIFEST = 'manifest.json';
// A revision was published through an owner action, or found changed outside one. Nothing else: a provenance flag names
// one of the two facts the owner can act on, and a warning beside it carries the detail.
export const BLUEPRINT_ORIGINS = Object.freeze(['published', 'changed-on-disk']);
export const BLUEPRINT_VIA = Object.freeze(['import', 'publish', 'rollback']);

const REVISION = /^[0-9a-f]{64}$/;
const FILE_PATH = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
// The same refusal the global store applies to text it stores: no control bytes, no bidi overrides, no lone surrogates.
const unsafeText = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]|\p{Bidi_Control}/u;
const invalid = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const validRevision = value => typeof value === 'string' && REVISION.test(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
// Instruction text is read with its line endings normalised, exactly as the loader normalises it, so the digest of a
// revision is the digest of what resolution actually reads.
const normalize = text => text.replace(/\r\n?/g, '\n');

const sortKeys = value => Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
// Canonical JSON with sorted keys: the same bundle is one revision whatever order the editor sent its files in.
export const blueprintDigest = files => createHash('sha256').update(JSON.stringify(sortKeys(files))).digest('hex');

// One bundle's files as the owner sends them: paths, text, and the store's own limits. The manifest's *contents* are the
// loader's business; this only decides which paths may exist and how large the bundle may be.
export function validateBlueprintFiles(input) {
  if (!object(input)) throw invalid(400, 'Expected an object of bundle file paths and text.');
  const keys = Object.keys(input).sort();
  if (!Object.hasOwn(input, BLUEPRINT_MANIFEST)) throw invalid(400, 'A Blueprint bundle needs a manifest.json.');
  if (keys.length > MAX_BUNDLE_FILES) throw invalid(400, 'Too many Blueprint bundle files.');
  const paths = new Set(keys);
  const files = {};
  let total = 0;
  for (const path of keys) {
    if (path !== BLUEPRINT_MANIFEST &&
        (path.length > 240 || !FILE_PATH.test(path) || path.split('/').some(part => part === '.' || part === '..'))) {
      throw invalid(400, 'Blueprint bundle files must be relative paths inside the bundle.');
    }
    const text = input[path];
    if (typeof text !== 'string' || !text.isWellFormed() || unsafeText.test(text)) {
      throw invalid(400, 'Blueprint bundle files must be plain UTF-8 text.');
    }
    const size = Buffer.byteLength(text);
    total += size;
    if (size > MAX_FILE_BYTES || total > MAX_BUNDLE_BYTES) throw invalid(413, 'The Blueprint bundle is too large.');
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) {
      if (paths.has(parts.slice(0, i).join('/'))) throw invalid(400, 'A path cannot be both a file and a directory.');
    }
    files[path] = normalize(text);
  }
  return files;
}

// The files a manifest names, in the manifest's own order and deduplicated. A malformed member is the loader's to refuse;
// this only has to find the references so they can be read from disk.
function referencedFiles(manifest) {
  const blueprints = object(manifest?.blueprints) ? manifest.blueprints : {};
  const refs = new Set();
  for (const value of Object.values(blueprints)) {
    if (!object(value) || !Array.isArray(value.files)) continue;
    for (const ref of value.files) {
      if (typeof ref !== 'string' || ref.length > 240 || !FILE_PATH.test(ref) ||
          ref.split('/').some(part => part === '.' || part === '..')) {
        throw invalid(400, 'A Blueprint file reference must be a relative path without "." or "..".');
      }
      refs.add(ref);
    }
  }
  return [...refs].sort();
}

function readRegular(path, maxBytes, { follow = false } = {}) {
  const target = follow ? realpathSync(path) : path;
  const fd = openSync(target, constants.O_RDONLY | (follow ? 0 : constants.O_NOFOLLOW) | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > maxBytes) throw invalid(413, 'Invalid Blueprint bundle file.');
    return readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
}

// One named file of a bundle directory. The rules are the loader's own: a reference stays inside the bundle, a symlink may
// not resolve outside it (a Kubernetes ConfigMap mount is a tree of symlinks inside the directory and stays readable),
// and only a regular file is read. An escaping symlink, a directory, a device or an oversized file is refused here rather
// than copied into the store.
function readBundleFile(root, ref, { realRoot = realpathSync(root) } = {}) {
  const path = resolve(root, ref);
  const rel = relative(root, path);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel) || rel.split(sep).includes('..')) {
    throw invalid(400, 'A Blueprint file reference must stay inside the bundle directory.');
  }
  let realPath;
  try { realPath = realpathSync(path); } catch (error) {
    if (error.code === 'ENOENT') throw invalid(400, `Blueprint file ${ref} is missing from the bundle.`);
    throw error;
  }
  if (realPath !== realRoot && !realPath.startsWith(realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`)) {
    throw invalid(400, 'A Blueprint file reference must stay inside the bundle directory.');
  }
  if (!statSync(realPath).isFile()) throw invalid(400, `Blueprint file ${ref} is not a regular file.`);
  if (statSync(realPath).size > MAX_FILE_BYTES) throw invalid(413, `Blueprint file ${ref} exceeds ${MAX_FILE_BYTES} bytes.`);
  const text = readRegular(realPath, MAX_FILE_BYTES);
  if (Buffer.byteLength(text) > MAX_FILE_BYTES) throw invalid(413, `Blueprint file ${ref} exceeds ${MAX_FILE_BYTES} bytes.`);
  return normalize(text);
}

/**
 * One bundle directory on disk, as the files it is made of: the manifest plus every file it names. Extra files are not
 * part of a bundle - the loader never reads them - so they neither travel into a revision nor change its digest. (A bundle
 * an owner *sends* may not carry one either: `save` refuses that, because the submitted bytes are what its id is made of.)
 */
export function readBundleDirectory(dir, { realRoot } = {}) {
  const root = resolve(dir);
  const manifest = readBundleFile(root, BLUEPRINT_MANIFEST, { ...(realRoot && { realRoot }) });
  let parsed;
  try { parsed = JSON.parse(manifest); } catch { throw invalid(400, 'Blueprint manifest is not valid JSON.'); }
  const files = { [BLUEPRINT_MANIFEST]: manifest };
  let total = Buffer.byteLength(manifest);
  for (const ref of referencedFiles(parsed)) {
    const text = readBundleFile(root, ref, { realRoot });
    total += Buffer.byteLength(text);
    if (Object.keys(files).length >= MAX_BUNDLE_FILES || total > MAX_BUNDLE_BYTES) {
      throw invalid(413, 'Too many Blueprint bundle files.');
    }
    files[ref] = text;
  }
  return Object.fromEntries(Object.keys(files).sort().map(path => [path, files[path]]));
}

const noState = () => ({ revision: null, previous: null });

/**
 * The store itself. `check` is an extra gate the caller runs against a staged bundle before it becomes a revision (the
 * worker uses it to keep a published bundle inside the operator's GitOps repository map); it may throw a `statusCode`
 * error, and then nothing is published.
 */
export function openBlueprintStore(dataDir, { check } = {}) {
  const root = resolve(dataDir, 'blueprints');
  const revisions = join(root, 'revisions');
  const metaDir = join(root, 'meta');
  const pointer = join(root, 'active.json');

  function active() {
    let state;
    try { state = JSON.parse(readRegular(pointer, 1024)); }
    catch (error) { if (error.code === 'ENOENT') return noState(); throw error; }
    if (!object(state) || !validRevision(state.revision) || !(state.previous === null || validRevision(state.previous))) {
      throw invalid(500, 'Invalid Blueprint bundle pointer.');
    }
    return { revision: state.revision, previous: state.previous };
  }

  function meta(revision) {
    let value;
    try { value = JSON.parse(readRegular(join(metaDir, `${revision}.json`), 4096)); }
    catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
    if (!object(value) || !BLUEPRINT_ORIGINS.includes(value.origin)) return undefined;
    return value;
  }

  function writeMeta(value) {
    mkdirSync(metaDir, { recursive: true, mode: 0o700 });
    const staging = mkdtempSync(join(metaDir, '.staging-'));
    try {
      const file = join(staging, 'meta.json');
      writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
      renameSync(file, join(metaDir, `${value.revision}.json`));
    } finally { rmSync(staging, { recursive: true, force: true }); }
  }

  // A revision the caller is about to *reuse* has to be the bytes it claims to be. Nothing here records provenance: a save
  // that is refused in a moment must not write a fact it did not establish. `true` means the directory exists and reads back
  // as its own id; `false` means there is nothing to reuse and the caller stages it.
  function verifyStored(revision) {
    let present = false;
    try { present = lstatSync(join(revisions, revision)).isDirectory(); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!present) return false;
    let digest;
    try { digest = blueprintDigest(readBundleDirectory(join(revisions, revision))); } catch (error) {
      throw invalid(409, `The stored Blueprint bundle revision ${revision} cannot be read back: ${error.message} Restore another revision, or publish this bundle as a new revision.`);
    }
    if (digest !== revision) {
      throw invalid(409, `The stored Blueprint bundle revision ${revision} no longer matches its digest: its bytes changed on disk outside the owner UI. Restore another revision, or publish the bytes you want as a new revision.`);
    }
    return true;
  }

  // One retained revision. The digest of the bytes on disk is compared with the revision that was published: a mismatch
  // means the directory changed outside the owner UI, which is recorded as provenance and warned about, never blocked -
  // the agent's own shell is inside this trust boundary, and resolution still has to read what is there.
  function read(revision) {
    if (!validRevision(revision)) throw invalid(400, 'Invalid Blueprint bundle revision.');
    const dir = join(revisions, revision);
    try { if (!lstatSync(dir).isDirectory()) throw invalid(404, 'Blueprint bundle revision not found.'); }
    catch (error) { if (error.code === 'ENOENT') throw invalid(404, 'Blueprint bundle revision not found.'); throw error; }
    const files = readBundleDirectory(dir);
    const digest = blueprintDigest(files);
    const changed = digest !== revision;
    const stored = meta(revision) ?? { revision, origin: 'published', via: null, createdAt: null };
    if (changed && stored.origin !== 'changed-on-disk') {
      writeMeta({ ...stored, origin: 'changed-on-disk', changedAt: new Date().toISOString() });
    }
    return { dir, files, digest, changed, origin: changed ? 'changed-on-disk' : stored.origin, via: stored.via ?? null, createdAt: stored.createdAt ?? null };
  }

  function view(state = active()) {
    if (state.revision === null) return { ...state, files: {}, origin: null, via: null, createdAt: null, changed: false };
    const stored = read(state.revision);
    return {
      ...state, files: stored.files, origin: stored.origin, via: stored.via,
      createdAt: stored.createdAt, changed: stored.changed,
    };
  }

  function expect(revision) {
    if (!(revision === null || validRevision(revision))) throw invalid(400, 'Expected the current revision.');
    const current = active();
    if (current.revision !== revision) throw invalid(409, 'Blueprint bundle changed. Load the latest revision before saving.');
    return current;
  }

  function publishState(revision, previous) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const staging = mkdtempSync(join(root, '.active-'));
    try {
      const file = join(staging, 'active.json');
      writeFileSync(file, JSON.stringify({ revision, previous }), { mode: 0o600 });
      renameSync(file, pointer);
    } finally { rmSync(staging, { recursive: true, force: true }); }
    return view({ revision, previous });
  }

  // Publish one complete bundle. `revision` is the revision the caller read, so a stale editor cannot overwrite a newer
  // save; `null` means "no local bundle yet", which is how the first publish and an import are expressed.
  function save(input) {
    if (!object(input) || Object.keys(input).some(key => !['revision', 'files', 'via'].includes(key))) {
      throw invalid(400, 'Invalid Blueprint publish request.');
    }
    const via = input.via ?? 'publish';
    if (!BLUEPRINT_VIA.includes(via)) throw invalid(400, 'Invalid Blueprint publish request.');
    const files = validateBlueprintFiles(input.files);
    // A revision directory is exactly the files its manifest names, so a bundle that also carries a file nothing references
    // would be stored without it and read back as different bytes: its own id would report tampering the moment it was read.
    // Refused before anything is staged.
    let parsed;
    try { parsed = JSON.parse(files[BLUEPRINT_MANIFEST]); } catch { parsed = undefined; }
    if (parsed !== undefined) {
      const named = new Set(referencedFiles(parsed));
      const extra = Object.keys(files).filter(path => path !== BLUEPRINT_MANIFEST && !named.has(path));
      if (extra.length > 0) {
        throw invalid(400, `Blueprint bundle file ${extra[0]} is not named by manifest.json. A bundle carries exactly the files its manifest names.`);
      }
    }
    const current = expect(input.revision);
    const id = blueprintDigest(files);
    mkdirSync(revisions, { recursive: true, mode: 0o700 });
    const present = verifyStored(id);
    if (current.revision === id) return { ...view(current), files };
    if (!present) {
      const retained = readdirSync(revisions, { withFileTypes: true }).filter(entry => entry.isDirectory() && validRevision(entry.name));
      if (retained.length >= MAX_REVISIONS) {
        throw invalid(507, 'Blueprint bundle revision limit reached. Existing revisions were kept.');
      }
      const staging = mkdtempSync(join(revisions, '.staging-'));
      try {
        for (const [path, text] of Object.entries(files)) {
          const segments = path.split('/');
          const file = segments.pop();
          const dir = join(staging, ...segments);
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          writeFileSync(join(dir, file), text, { flag: 'wx', mode: 0o600 });
        }
        // The staged bytes are the revision, so they are judged by the same loader a deployment's bundle is. A loader
        // refusal is this store's caller's answer, not an unexpected failure.
        try { loadWorkBlueprints(undefined, { dir: staging }); } catch (error) {
          throw invalid(Number.isInteger(error?.statusCode) ? error.statusCode : 400, error.message);
        }
        check?.(staging);
        renameSync(staging, join(revisions, id));
      } finally { rmSync(staging, { recursive: true, force: true }); }
    } else {
      // A retained revision may be republished instead of staged. Its bytes are already the ones that were published (and
      // were loaded then), but the operator's repository map is read now: reusing a revision must not activate a binding
      // that was revoked after it was published.
      check?.(join(revisions, id));
    }
    if (meta(id) === undefined) {
      writeMeta({ revision: id, origin: 'published', via, createdAt: new Date().toISOString(), previous: current.revision });
    }
    return publishState(id, current.revision);
  }

  // Restore the previous revision, exactly as the global context store restores its own.
  function rollback(input) {
    if (!object(input) || Object.keys(input).some(key => key !== 'revision' && key !== 'target')) {
      throw invalid(400, 'Invalid Blueprint rollback request.');
    }
    const current = expect(input.revision);
    if (!validRevision(input.target) || current.previous === null || input.target !== current.previous) {
      throw invalid(409, 'Only the previous revision can be restored.');
    }
    const stored = read(input.target);
    // The target is judged exactly as a publish is, before the pointer moves: a revision whose bytes no longer load would
    // otherwise become the active one, resolution would stop answering, and the next restart would abort before the owner
    // could restore anything else.
    try { loadWorkBlueprints(undefined, { dir: stored.dir }); } catch (error) {
      throw invalid(Number.isInteger(error?.statusCode) ? error.statusCode : 400, `The previous revision cannot be restored: ${error.message}`);
    }
    check?.(stored.dir);
    return publishState(input.target, current.revision);
  }

  // Every retained revision, newest first, with where it came from. This is what a pin can still resolve to.
  function revisions_() {
    let entries;
    try { entries = readdirSync(revisions, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    const state = active();
    return entries
      .filter(entry => entry.isDirectory() && validRevision(entry.name))
      .map(entry => {
        const stored = meta(entry.name) ?? {};
        return {
          revision: entry.name,
          origin: BLUEPRINT_ORIGINS.includes(stored.origin) ? stored.origin : 'published',
          via: BLUEPRINT_VIA.includes(stored.via) ? stored.via : null,
          createdAt: typeof stored.createdAt === 'string' ? stored.createdAt : null,
          previous: validRevision(stored.previous) ? stored.previous : null,
          active: entry.name === state.revision,
        };
      })
      .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? '') || a.revision.localeCompare(b.revision));
  }

  return { view, save, rollback, read, revisions: revisions_, activeRevision: () => active().revision, active, root };
}
