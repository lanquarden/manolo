// Global context editing rules. The worker is the authority; this module mirrors only what the owner needs to know before
// a request is sent (a usable path, the dirty check, the wire shape) and never makes a network call. No imports, so the
// unit test runs this file through Node's type stripping.

export const MAX_GLOBAL_FILES = 128;
export const MAX_GLOBAL_FILE_BYTES = 64 * 1024;
export const MAX_GLOBAL_BUNDLE_BYTES = 256 * 1024;
export const MAX_GLOBAL_AGENTS_MD = 4_000;
export const MAX_GLOBAL_PATH = 240;

// The paths `validateGlobalFiles` accepts: shared guidance, or a file inside one kebab-case skill directory.
const SKILL_PATH = /^\.agents\/skills\/[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-zA-Z0-9_][a-zA-Z0-9_.-]*)+$/;
const UNSAFE_TEXT = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const CONTROL = /[\u0000-\u001f\u007f]/;

export type GlobalState = {
  revision: string | null;
  previous: string | null;
  files: Map<string, string>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const REVISION = /^[a-f0-9]{64}$/;
const isRevision = (value: unknown): value is string | null => value === null || (typeof value === "string" && REVISION.test(value));

/**
 * A path the editor may store: relative, no backslashes, no control characters, no empty/`.`/`..` segment. The worker
 * additionally requires `AGENTS.md` or a skill file, which `acceptableNewPath` enforces for new entries.
 */
export function safeRelativePath(path: string): boolean {
  if (path.length === 0 || path.length > MAX_GLOBAL_PATH) return false;
  if (CONTROL.test(path) || path.includes("\\")) return false;
  return path.split("/").every((part) => part.length > 0 && part !== "." && part !== "..");
}

/** `AGENTS.md` or `.agents/skills/<name>/<file…>`, exactly as `validateGlobalFiles` decides it. */
export function acceptableNewPath(path: string): boolean {
  return safeRelativePath(path) && (path === "AGENTS.md" || SKILL_PATH.test(path));
}

/** Rebuild the GET projection; an unsafe or malformed entry is a broken response, not something to render. */
export function readGlobalState(value: unknown): GlobalState {
  if (!isRecord(value)) throw new Error("Unexpected Global context response.");
  if (!isRevision(value.revision) || !isRevision(value.previous) || !isRecord(value.files)) {
    throw new Error("Unexpected Global context response.");
  }
  const files = new Map<string, string>();
  for (const [path, text] of Object.entries(value.files)) {
    if (!safeRelativePath(path) || typeof text !== "string" || UNSAFE_TEXT.test(text)) {
      throw new Error("Unexpected Global context response.");
    }
    files.set(path, text);
  }
  return { revision: value.revision, previous: value.previous, files };
}

/**
 * Parse an imported bundle. The seed exporter wraps the map as `{ "files": { … } }`; a bare file map is accepted too. The
 * import only fills the draft; nothing is published until the owner saves and the worker validates the bundle.
 */
export function readFileMap(value: unknown): Map<string, string> {
  const source = isRecord(value) && Object.keys(value).length === 1 && isRecord(value.files) ? value.files : value;
  if (!isRecord(source)) throw new Error("Paste a JSON object mapping relative file paths to text.");
  const files = new Map<string, string>();
  for (const [path, text] of Object.entries(source)) {
    if (!acceptableNewPath(path)) {
      throw new Error(`Only AGENTS.md or .agents/skills/<skill>/<file> paths can be stored: ${path}`);
    }
    if (typeof text !== "string") throw new Error(`The contents of ${path} must be text.`);
    if (UNSAFE_TEXT.test(text)) throw new Error(`${path} contains control characters.`);
    files.set(path, text);
  }
  return files;
}

export function draftDirty(saved: Map<string, string>, draft: Map<string, string>): boolean {
  if (saved.size !== draft.size) return true;
  for (const [path, text] of draft) {
    if (saved.get(path) !== text) return true;
  }
  return false;
}

export function bundleBytes(files: Map<string, string>): number {
  const encoder = new TextEncoder();
  let total = 0;
  for (const text of files.values()) total += encoder.encode(text).length;
  return total;
}

export function globalMessage(status: number | undefined, dirty: boolean): string {
  if (status === undefined) return "Could not reach Manolo. Check the connection and try again.";
  if (status === 401) return "Your session ended. Sign in again.";
  if (status === 404) return "Global context is unavailable on this worker.";
  if (status === 409) {
    return dirty
      ? "The saved revision changed. Copy your unsaved edits before discarding the draft and reloading."
      : "The saved revision changed. Refresh Capabilities before trying again.";
  }
  if (status === 413) return "The Global context bundle is too large.";
  if (status === 507) return "Global context is full. Existing revisions were kept.";
  if (status === 400) {
    return "Check file paths, text and size. Use AGENTS.md or files inside .agents/skills/<skill>/.";
  }
  if (status === 503) return "The agent's worker is unavailable. Try again in a moment.";
  return `Global context request was rejected (${status}).`;
}
