// Pure runtimes wire helpers. No React and no imports: this module is imported by the panel and by a `node --test` unit
// test that runs the TypeScript directly through Node's type stripping.
//
// The relay only routes `/api/runtimes` when the owner's agent is the configured runtime agent. A worker without that
// surface answers 404, which is the one signal this module turns into "hide the section" rather than an error message.

export const RUNTIMES_PATH = "/api/runtimes";
export const PENDING_PATH = `${RUNTIMES_PATH}/pending`;

// A device the worker has already paired. `online` is the worker's own liveness, never the browser's guess.
export type RuntimeDevice = { id: string; name: string; online: boolean };
// What the owner is asked to judge: the claimed name and a short fingerprint of the device key. The key itself never
// reaches the browser, so approving a request cannot hand the page a pairing credential.
export type PairingRequest = { pairingId: string; name: string; fingerprint: string; expiresAt: number };
export type PairingCode = { code: string; expires: number };
export type PairedRuntime = { id: string; name: string };
export type RuntimeOperation = "load" | "enroll" | "approve" | "deny" | "revoke";
export type RuntimeActionRequest = { path: string; body: Record<string, never> };

const FINGERPRINT = /^[0-9a-f]{16}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const isInstant = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && Number.isFinite(new Date(value).getTime());

/**
 * Rebuild the worker's inventory instead of trusting it. A row this panel dereferences is either complete here or the
 * panel shows a response error rather than rendering `undefined`.
 */
export function readRuntimes(value: unknown): RuntimeDevice[] {
  if (!isRecord(value) || !Array.isArray(value.runtimes)) throw new Error("Unexpected runtimes response.");
  return value.runtimes.map((entry) => {
    if (!isRecord(entry) || !isText(entry.id) || !isText(entry.name) || typeof entry.online !== "boolean") {
      throw new Error("Unexpected runtimes response.");
    }
    return { id: entry.id, name: entry.name, online: entry.online };
  });
}

/**
 * The pending list is projected the way the legacy panel did it: a claim is only shown when the owner can actually judge
 * it, so an entry missing the pairing id, the claimed name or a well-formed fingerprint is dropped instead of becoming a
 * button that posts to a made-up id. The worker bounds the name; the panel still refuses an empty one.
 */
export function readPendingRequests(value: unknown): PairingRequest[] {
  // The pending list is enrichment: a response that is not even an array leaves the paired devices visible with no
  // requests, exactly as the legacy panel's `Array.isArray` guard did.
  if (!Array.isArray(value)) return [];
  const requests: PairingRequest[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const { pairingId, name, fingerprint, expiresAt } = entry;
    if (!isText(pairingId) || !isText(name) || !isText(fingerprint) || !FINGERPRINT.test(fingerprint) ||
        !isInstant(expiresAt)) continue;
    requests.push({ pairingId, name, fingerprint, expiresAt });
  }
  return requests;
}

/** A pairing code is usable only with a real expiry; the panel bounds the rest before showing it. */
export function readPairingCode(value: unknown): PairingCode {
  if (!isRecord(value) || !isText(value.code) || !isInstant(value.expires)) {
    throw new Error("Unexpected pairing code response.");
  }
  return { code: value.code, expires: value.expires };
}

/** An approval answers with the paired device, and nothing else is accepted as one. */
export function readPairedRuntime(value: unknown): PairedRuntime {
  if (!isRecord(value) || !isText(value.id) || typeof value.name !== "string") {
    throw new Error("Unexpected approval response.");
  }
  return { id: value.id, name: value.name };
}

/** The worker's revoke answer is exactly `{ok: true}`; anything else is not a completed revocation. */
export function readRevocation(value: unknown): true {
  if (!isRecord(value) || value.ok !== true) throw new Error("Unexpected revoke response.");
  return true;
}

// The one body these actions send. The relay requires `X-Manolo-Request` on a write (the shared helper adds it), and a
// bounded `{}` per request keeps the payload independent of anything the page happens to hold.
const actionBody = (): Record<string, never> => ({});

/**
 * The id is the exact pending claim the owner clicked, encoded rather than interpolated, so an approve or deny can only
 * ever name the row that produced it. Nothing here polls, retries or decides on the owner's behalf.
 */
export function approvePairing(pairingId: string): RuntimeActionRequest {
  if (!pairingId) throw new Error("A pairing needs an id.");
  return { path: `${PENDING_PATH}/${encodeURIComponent(pairingId)}/approve`, body: actionBody() };
}

export function denyPairing(pairingId: string): RuntimeActionRequest {
  if (!pairingId) throw new Error("A pairing needs an id.");
  return { path: `${PENDING_PATH}/${encodeURIComponent(pairingId)}/deny`, body: actionBody() };
}

export function revokeRuntime(id: string): RuntimeActionRequest {
  if (!id) throw new Error("A runtime needs an id.");
  return { path: `${RUNTIMES_PATH}/${encodeURIComponent(id)}/revoke`, body: actionBody() };
}

/** Grouped in fours so a fingerprint can be read aloud and compared with what the companion printed. */
export function fingerprintLabel(fingerprint: string): string {
  return fingerprint.replace(/(.{4})(?=.)/g, "$1 ");
}

/**
 * A 404 means the relay does not route the runtimes surface at all (a worker that is not the configured runtime agent),
 * and 401/403 mean this page may not use it. The section is hidden for those, never shown as an error the owner cannot
 * act on. A per-claim 404 is handled by the caller before this check, because that one means the claim is gone rather
 * than the feature being absent.
 */
export function unsupportedRuntimes(status: number | undefined): boolean {
  return status === 401 || status === 403 || status === 404;
}

/** Read `WorkspaceRequestError.status` without importing the client, so this module stays runnable under `node --test`. */
export function statusOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" && Number.isInteger(status) ? status : undefined;
}

const UNAVAILABLE = "The agent's worker is unavailable. Try again in a moment.";
const UNREACHABLE = "Could not reach Manolo. Check the connection and try again.";

const ACTION_LABEL: Record<RuntimeOperation, string> = {
  load: "load paired runtimes",
  enroll: "generate a pairing code",
  approve: "approve the pairing",
  deny: "deny the pairing",
  revoke: "revoke the runtime",
};

export function runtimesMessage(status: number | undefined, operation: RuntimeOperation): string {
  if (status === undefined) return UNREACHABLE;
  if (status === 503) return UNAVAILABLE;
  if (status === 401) return "Your session ended. Sign in again.";
  if (status === 403) return "Runtimes are not enabled for this agent.";
  if (status === 404) {
    if (operation === "approve" || operation === "deny") return "That pairing is no longer pending.";
    if (operation === "revoke") return "That runtime is no longer paired.";
    return "Paired runtimes are unavailable on this worker.";
  }
  if (status === 409) {
    if (operation === "enroll") return "This agent already has the maximum of eight paired runtimes. Revoke one first.";
    if (operation === "revoke") return "The runtime is busy or already changed. Refresh and try again.";
    return "The pairing changed or is busy. Refresh and try again.";
  }
  if (status === 400 && operation === "enroll") return "The worker refused to generate a pairing code. Try again.";
  return `Could not ${ACTION_LABEL[operation]} (${status}).`;
}

/**
 * How long a freshly minted code may be shown. A response whose expiry is already behind the local clock is not a code
 * the owner can use, so it is reported instead of being rendered next to a countdown that has already finished.
 */
export function pairingCodeRemaining(code: PairingCode, now: number): number {
  return code.expires - now;
}
