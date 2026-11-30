import { createHash } from 'node:crypto';
import { closeSync, constants, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, fstatSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const GLOBAL_CONTEXT_WIRE_LIMIT = 2 * 1024 * 1024;
const MAX_FILE_BYTES = 64 * 1024;
const MAX_BUNDLE_BYTES = 256 * 1024;
const MAX_FILES = 128;
// Keep revisions for durable Tasks and conversation replays. Refuse new revisions rather than evicting a pin.
const MAX_REVISIONS = 128;
const REVISION = /^[0-9a-f]{64}$/;
const SKILL_PATH = /^\.agents\/skills\/[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-zA-Z0-9_][a-zA-Z0-9_.-]*)+$/;
const invalid = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const validRevision = value => typeof value === 'string' && REVISION.test(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function validateGlobalFiles(input) {
  if (!object(input)) throw invalid(400, 'Expected an object of file paths and text.');
  const keys = Object.keys(input).sort();
  if (keys.length > MAX_FILES) throw invalid(400, 'Too many global context files.');
  const paths = new Set(keys);
  let total = 0;
  for (const path of keys) {
    if (path.length > 240 || (path !== 'AGENTS.md' && !SKILL_PATH.test(path))) {
      throw invalid(400, 'Use AGENTS.md or a file inside .agents/skills/<skill>/.');
    }
    const text = input[path];
    if (typeof text !== 'string' || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]|\p{Bidi_Control}|\p{Surrogate}/u.test(text)) {
      throw invalid(400, 'Global context files must be plain UTF-8 text.');
    }
    if (path === 'AGENTS.md' && text.length > 4000) throw invalid(400, 'Global AGENTS.md is limited to 4,000 characters.');
    const size = Buffer.byteLength(text);
    total += size;
    if (size > MAX_FILE_BYTES || total > MAX_BUNDLE_BYTES) throw invalid(413, 'The global context bundle is too large.');
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) {
      if (paths.has(parts.slice(0, i).join('/'))) throw invalid(400, 'A path cannot be both a file and a directory.');
    }
  }
  return Object.fromEntries(keys.map(path => [path, input[path]]));
}

const hash = files => createHash('sha256').update(JSON.stringify(files)).digest('hex');
const noState = () => ({ revision: null, previous: null });

function readRegular(path, maxBytes) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > maxBytes) throw new Error('Invalid global context file.');
    return readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
}

export function openGlobalContext(dataDir) {
  const root = resolve(dataDir, 'global');
  const revisions = join(root, 'revisions');
  const pointer = join(root, 'active.json');

  function active() {
    let state;
    try { state = JSON.parse(readRegular(pointer, 1024)); }
    catch (error) { if (error.code === 'ENOENT') return noState(); throw error; }
    if (!object(state) || !validRevision(state.revision) || !(state.previous === null || validRevision(state.previous))) {
      throw new Error('Invalid global context pointer.');
    }
    return { revision: state.revision, previous: state.previous };
  }

  function read(revision) {
    if (!validRevision(revision)) throw invalid(400, 'Invalid global context revision.');
    const dir = join(revisions, revision);
    // Editing through the owner API writes real directories. A pod with shell access is already in the same trust boundary.
    try { if (!lstatSync(dir).isDirectory()) throw new Error('Invalid global context revision directory.'); }
    catch (error) { if (error.code === 'ENOENT') throw invalid(404, 'Global context revision not found.'); throw error; }
    return { dir, agents: readRegular(join(dir, 'AGENTS.md'), MAX_FILE_BYTES).trim() };
  }

  function view(state = active()) {
    const files = state.revision === null ? {} : JSON.parse(readRegular(join(read(state.revision).dir, 'files.json'), GLOBAL_CONTEXT_WIRE_LIMIT));
    return { ...state, files };
  }

  function expect(revision) {
    if (!(revision === null || validRevision(revision))) throw invalid(400, 'Expected the current revision.');
    const current = active();
    if (current.revision !== revision) throw invalid(409, 'Global context changed. Load the latest revision before saving.');
    return current;
  }

  function publish(revision, previous) {
    const state = { revision, previous };
    const staging = mkdtempSync(join(root, '.active-'));
    try {
      const file = join(staging, 'active.json');
      writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
      renameSync(file, pointer);
    } finally { rmSync(staging, { recursive: true, force: true }); }
    return view(state);
  }

  function save(input) {
    if (!object(input) || Object.keys(input).some(key => key !== 'revision' && key !== 'files')) throw invalid(400, 'Invalid save request.');
    const files = validateGlobalFiles(input.files);
    const current = expect(input.revision);
    const id = hash(files);
    if (current.revision === id) return { ...current, files };
    mkdirSync(revisions, { recursive: true, mode: 0o700 });
    // The first edit can be undone to an empty bundle, too.
    const previous = current.revision ?? hash({});
    for (const [revision, content] of (current.revision === null ? [[previous, {}], [id, files]] : [[id, files]])) {
      const dest = join(revisions, revision);
      try {
        if (lstatSync(dest).isDirectory()) continue;
        throw new Error('Invalid global context revision directory.');
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (readdirSync(revisions, { withFileTypes: true }).filter(entry => entry.isDirectory() && validRevision(entry.name)).length >= MAX_REVISIONS) {
        throw invalid(507, 'Global context revision limit reached. Existing revisions were kept.');
      }
      const staging = mkdtempSync(join(revisions, '.staging-'));
      try {
        for (const [path, text] of Object.entries({ 'AGENTS.md': '', ...content })) {
          const segments = path.split('/');
          const file = segments.pop();
          const dir = join(staging, ...segments);
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          writeFileSync(join(dir, file), text, { flag: 'wx', mode: 0o600 });
        }
        writeFileSync(join(staging, 'files.json'), JSON.stringify(content), { flag: 'wx', mode: 0o600 });
        renameSync(staging, dest);
      } finally { rmSync(staging, { recursive: true, force: true }); }
    }
    return publish(id, previous === id ? null : previous);
  }

  function rollback(input) {
    if (!object(input) || Object.keys(input).some(key => key !== 'revision' && key !== 'target')) throw invalid(400, 'Invalid rollback request.');
    const current = expect(input.revision);
    if (!validRevision(input.target) || input.target !== current.previous) throw invalid(409, 'Only the previous revision can be restored.');
    read(input.target);
    return publish(input.target, current.revision);
  }

  return { view, save, rollback, read, activeRevision: () => active().revision };
}
