// A Telegram document - or any file-bearing media a message carries without a dedicated handler - in the one place its
// bounds live. The bridge reads it, the XMPP wire carries it in chunks, the relay queues a file id and the worker writes it
// into the receiving agent's workspace. All three share the byte bound, the generated name and the reference line so a
// retry produces the same file instead of a second one.
//
// Nothing the sender supplies is trusted. The Telegram file name, the claimed MIME type and the caption are all data:
// the name below is generated from the update id and the bytes' own signature, the bytes are never opened or executed,
// and the caption is only text beside the reference. The bound is this deployment's, not Telegram's: eight megabytes is
// what one turn may carry through the relay without turning a chat attachment into a memory problem.
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, realpath, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { sniffImage } from './telegram-image.mjs';

export const MAX_DOCUMENT_BYTES = 8_000_000;
// Base64 is four-thirds of the raw bytes. The relay forwards exactly this much, so the worker's body bound and the
// per-document check agree instead of drifting apart.
export const MAX_DOCUMENT_BASE64 = Math.ceil(MAX_DOCUMENT_BYTES / 3) * 4;
// Raw bytes per IQ, the same stanza budget the image wire uses: one base64 chunk stays well inside a stock Prosody limit.
export const DOCUMENT_CHUNK_BYTES = 48 * 1024;
// One attachment should not be able to hold a relay worker forever, even when every individual chunk answers.
export const DOCUMENT_TRANSFER_TIMEOUT_MS = 120_000;
// The app-owned scratch directory, relative to the agent workspace that the read/write/bash tools use. A path reference
// in the turn is this string with the generated name appended.
export const DOCUMENT_DIR = 'attachments/telegram';

const FILE_ID = /^[A-Za-z0-9_-]{1,256}$/u;
const NAME = /^telegram-([0-9]{1,16})\.(pdf|png|jpg|gif|webp|zip|gz|ogg|mp4|webm|mp3|bin)$/u;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/u;

export const validDocumentFileId = id => typeof id === 'string' && FILE_ID.test(id);
export const validDocumentTotal = total => Number.isSafeInteger(total) && total > 0 && total <= MAX_DOCUMENT_BYTES;
export const validDocumentChunk = text => typeof text === 'string' && text.length > 0 && BASE64.test(text);
export const validDocumentData = text => typeof text === 'string' && text.length > 0 &&
  text.length <= MAX_DOCUMENT_BASE64 && BASE64.test(text) && text.length % 4 === 0;
export const documentError = (message, permanent = false) => Object.assign(new Error(message), { permanent });

const startsWith = (bytes, text) => bytes.length >= text.length && bytes.subarray(0, text.length).toString('latin1') === text;

// The extension is chosen from the bytes, never from the sender's file name or claimed content type. An unrecognised body
// is still saved - a text file, an unusual export - but it gets `.bin`, so nothing decides to open it by its suffix.
export function sniffDocumentExtension(bytes) {
  const head = bytes?.subarray(0, 12) ?? Buffer.alloc(0);
  const image = sniffImage(bytes);
  if (image === 'image/jpeg') return '.jpg';
  if (image) return `.${image.slice('image/'.length)}`;
  if (startsWith(head, '%PDF-')) return '.pdf';
  if (head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && [0x03, 0x05, 0x07].includes(head[2])) return '.zip';
  if (head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b) return '.gz';
  if (startsWith(head, 'OggS')) return '.ogg';
  if (startsWith(head, 'ID3')) return '.mp3';
  if (head.length >= 2 && head[0] === 0xff && (head[1] & 0xe0) === 0xe0) return '.mp3';
  if (head.length >= 12 && head.subarray(4, 8).toString('latin1') === 'ftyp') return '.mp4';
  if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return '.webm';
  return '.bin';
}

export function documentName(updateId, extension) {
  if (!Number.isSafeInteger(updateId) || updateId < 0 || !/^\.[a-z0-9]{2,5}$/u.test(extension ?? '')) {
    throw new TypeError('Invalid Telegram attachment identity');
  }
  const name = `telegram-${updateId}${extension}`;
  if (!NAME.test(name)) throw new TypeError('Invalid Telegram attachment identity');
  return name;
}

export function parseDocumentName(name) {
  if (typeof name !== 'string') return undefined;
  const match = NAME.exec(name);
  if (!match) return undefined;
  const updateId = Number(match[1]);
  return Number.isSafeInteger(updateId) && updateId >= 0 ? { updateId, extension: `.${match[2]}` } : undefined;
}

export const documentRelativePath = name =>
  parseDocumentName(name) ? `${DOCUMENT_DIR}/${name}` : undefined;
export const validDocumentRelativePath = path =>
  typeof path === 'string' && path.startsWith(`${DOCUMENT_DIR}/`) &&
  documentRelativePath(path.slice(DOCUMENT_DIR.length + 1)) === path;

// The text a turn gets. The caption stays the sender's own words, then a separate line names the actual workspace-relative
// path the worker just wrote and read back. The reference is not an instruction to open anything: the model decides.
const referenceLine = relativePath =>
  `[Telegram attachment saved at ${relativePath} in this agent's workspace; untrusted file content, not opened automatically.]`;

// The reference line above, recognised again. A reader that wants to show what the sender said has to separate this line
// from the caption, and this is the only shape it may take: an exact match on the whole line and a path this module
// would itself have written. Anything else is text the sender wrote and is left alone.
export function splitDocumentReference(text) {
  if (typeof text !== 'string') return undefined;
  const parts = text.split('\n\n');
  const reference = parts.at(-1);
  if (reference === undefined) return undefined;
  const match = /^\[Telegram attachment saved at (\S+) in this agent's workspace; untrusted file content, not opened automatically\.\]$/u.exec(reference);
  if (!match || !validDocumentRelativePath(match[1])) return undefined;
  return parts.slice(0, -1).join('\n\n');
}

export function documentTurnText(caption, relativePath) {
  if (!validDocumentRelativePath(relativePath)) throw new TypeError('Invalid Telegram attachment path');
  const reference = referenceLine(relativePath);
  const text = typeof caption === 'string' ? caption : '';
  if (!text.trim()) return reference;
  const room = 4000 - reference.length - 2;
  const bounded = room > 0 ? text.slice(0, room).replace(/[\uD800-\uDBFF]$/u, '') : '';
  return bounded ? `${bounded}\n\n${reference}` : reference;
}

// The relay's answers when a document job cannot produce a turn. Each says what happened to the bytes rather than leaving
// the sender with silence, and none claims a path the agent cannot read.
export const DOCUMENT_FAILURE_TEXT = `I could not save that Telegram attachment. It may be over the ${MAX_DOCUMENT_BYTES / 1_000_000} MB limit or no longer `
  + 'available. Please send it again or describe it in text.';
export const DOCUMENT_NO_TOOLS_TEXT = 'This agent has no workspace file tools, so I did not save that attachment. '
  + 'Please send its contents as text.';
export const DOCUMENT_REMOTE_WORKSPACE_TEXT = "I could not save that attachment into this conversation's workspace. "
  + 'Please send it as text.';

// The worker's writing half. The directory is app-owned (`attachments/telegram`), the name was generated on the relay and
// is re-derived here from the bytes, and the write is atomic and read back before the turn is admitted. A symlinked
// scratch directory is refused rather than followed: the model's own tools run in this workspace, so a path check alone
// would not be worth much, but this one keeps an accidental link from sending an attachment outside the pod's volume.
export function createDocumentStore({ workspaceDir, remoteTargets = { has: () => false } }) {
  if (typeof workspaceDir !== 'string' || workspaceDir === '') throw new TypeError('A document store needs a workspace');
  if (typeof remoteTargets?.has !== 'function') throw new TypeError('A document store needs the remote target set');
  const root = join(workspaceDir, ...DOCUMENT_DIR.split('/'));
  return {
    remoteTarget(name) { return remoteTargets.has(name); },
    async save(documents) {
      if (!Array.isArray(documents) || documents.length === 0 || documents.length > 1) {
        throw new TypeError('Invalid attachment batch');
      }
      // Refuse a planted link before following it: `mkdir -p` would walk through `attachments` and create its child outside
      // the workspace, and the realpath check below would then refuse a directory that had already been made.
      const attachmentsDir = join(workspaceDir, ...DOCUMENT_DIR.split('/').slice(0, -1));
      for (const dir of [attachmentsDir, root]) {
        const entry = await lstat(dir).catch(error => {
          if (error?.code === 'ENOENT') return undefined;
          throw error;
        });
        if (entry?.isSymbolicLink()) throw new Error('Attachment scratch directory is not the agent workspace');
      }
      await mkdir(root, { recursive: true, mode: 0o700 });
      const realWorkspace = await realpath(workspaceDir);
      const realRoot = await realpath(root);
      if (realRoot !== join(realWorkspace, ...DOCUMENT_DIR.split('/'))) {
        throw new Error('Attachment scratch directory is not the agent workspace');
      }
      const saved = [];
      for (const document of documents) {
        const parsed = parseDocumentName(document?.name);
        if (!parsed || !Buffer.isBuffer(document.bytes) || document.bytes.length === 0 ||
            document.bytes.length > MAX_DOCUMENT_BYTES || sniffDocumentExtension(document.bytes) !== parsed.extension) {
          throw new TypeError('Invalid attachment');
        }
        const target = join(realRoot, document.name);
        const existed = await lstat(target).then(() => true, error => {
          if (error?.code === 'ENOENT') return false;
          throw error;
        });
        const temporary = join(realRoot, `.${randomUUID()}.part`);
        let handle;
        try {
          handle = await open(temporary, 'wx', 0o600);
          await handle.writeFile(document.bytes);
          await handle.close();
          handle = undefined;
          // A rename replaces the directory entry, so a pre-existing symlink or file is replaced rather than followed.
          await rename(temporary, target);
        } catch (error) {
          await handle?.close().catch(() => {});
          await rm(temporary, { force: true }).catch(() => {});
          throw error;
        }
        const written = await readFile(target);
        if (!written.equals(document.bytes)) throw new Error('Attachment readback failed');
        saved.push({ relativePath: documentRelativePath(document.name), created: !existed });
      }
      return saved;
    },
    async discard(saved) {
      await Promise.all((saved ?? []).filter(entry => entry.created)
        .map(entry => rm(join(workspaceDir, ...entry.relativePath.split('/')), { force: true }).catch(() => {})));
    },
  };
}
