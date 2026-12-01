import assert from "node:assert/strict";
import test from "node:test";
import {
  approvePairing, denyPairing, fingerprintLabel, pairingCodeRemaining, readPairedRuntime, readPairingCode,
  readPendingRequests, readRevocation, readRuntimes, revokeRuntime, runtimesMessage, statusOf, unsupportedRuntimes,
} from "./runtimes-model.ts";

const PAIRING_ID = "0b9c3d9e-6f0a-4b1c-9d2e-3f4a5b6c7d8e";
const RUNTIME_ID = "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
const expiresAt = Date.UTC(2030, 0, 2, 3, 4, 5);
const pending = { pairingId: PAIRING_ID, name: "laptop", fingerprint: "0123456789abcdef", expiresAt };

test("readRuntimes rebuilds only complete paired devices", () => {
  const devices = readRuntimes({
    runtimes: [
      { id: RUNTIME_ID, name: "studio", online: true },
      { id: PAIRING_ID, name: "laptop", online: false, extra: "dropped" },
    ],
  });
  assert.deepEqual(devices, [
    { id: RUNTIME_ID, name: "studio", online: true },
    { id: PAIRING_ID, name: "laptop", online: false },
  ]);
  assert.deepEqual(readRuntimes({ runtimes: [] }), []);
});

test("readRuntimes refuses a response the panel cannot describe", () => {
  assert.throws(() => readRuntimes(null), /Unexpected runtimes response/);
  assert.throws(() => readRuntimes({}), /Unexpected runtimes response/);
  assert.throws(() => readRuntimes({ runtimes: "nope" }), /Unexpected runtimes response/);
  for (const bad of [
    { id: "", name: "studio", online: true },
    { id: RUNTIME_ID, name: "", online: true },
    { id: RUNTIME_ID, name: "studio", online: "yes" },
    { id: RUNTIME_ID, name: "studio" },
  ]) {
    assert.throws(() => readRuntimes({ runtimes: [bad] }), /Unexpected runtimes response/);
  }
});

test("readPendingRequests keeps only claims the owner can actually judge", () => {
  assert.deepEqual(readPendingRequests([pending]), [pending]);
  // Exactly the legacy projection: an id, a claimed name, a 16-hex fingerprint and a finite expiry.
  assert.deepEqual(readPendingRequests([
    pending,
    { ...pending, pairingId: "" },
    { ...pending, name: "" },
    { ...pending, fingerprint: "0123456789ABCDEF" },
    { ...pending, fingerprint: "0123456789abcde" },
    { ...pending, expiresAt: Number.POSITIVE_INFINITY },
    { ...pending, expiresAt: "2030-01-02" },
    null,
    "laptop",
    [],
  ]), [pending]);
  assert.deepEqual(readPendingRequests([]), []);
  assert.deepEqual(readPendingRequests(null), []);
  assert.deepEqual(readPendingRequests({ requests: [] }), []);
});

test("fingerprintLabel groups the fingerprint so it can be read aloud", () => {
  assert.equal(fingerprintLabel("0123456789abcdef"), "0123 4567 89ab cdef");
  assert.equal(fingerprintLabel("0123456789abcde"), "0123 4567 89ab cde");
});

test("readPairingCode accepts only a code with a real expiry", () => {
  assert.deepEqual(readPairingCode({ code: "pairing-code", expires: expiresAt }), { code: "pairing-code", expires: expiresAt });
  assert.throws(() => readPairingCode(null), /Unexpected pairing code response/);
  assert.throws(() => readPairingCode({ code: "", expires: expiresAt }), /Unexpected pairing code response/);
  assert.throws(() => readPairingCode({ code: "pairing-code" }), /Unexpected pairing code response/);
  assert.throws(() => readPairingCode({ code: "pairing-code", expires: "tomorrow" }), /Unexpected pairing code response/);
  assert.throws(() => readPairingCode({ code: "pairing-code", expires: 1e300 }), /Unexpected pairing code response/);
});

test("pairingCodeRemaining is the exact local countdown, including an expired code", () => {
  assert.equal(pairingCodeRemaining({ code: "x", expires: expiresAt }, expiresAt - 60_000), 60_000);
  assert.equal(pairingCodeRemaining({ code: "x", expires: expiresAt }, expiresAt), 0);
  assert.equal(pairingCodeRemaining({ code: "x", expires: expiresAt }, expiresAt + 1), -1);
});

test("approve and deny bind exactly the pending claim that was clicked", () => {
  const approve = approvePairing(PAIRING_ID);
  assert.deepEqual(approve, { path: `/api/runtimes/pending/${PAIRING_ID}/approve`, body: {} });
  const deny = denyPairing(PAIRING_ID);
  assert.deepEqual(deny, { path: `/api/runtimes/pending/${PAIRING_ID}/deny`, body: {} });
  assert.deepEqual(Object.keys(approve.body), []);
  assert.deepEqual(Object.keys(deny.body), []);
  // Two clicks carry two ids, not the last id held somewhere global.
  assert.notEqual(approvePairing(RUNTIME_ID).path, approve.path);
  // An id is one path segment, even if a response contained something else.
  assert.equal(approvePairing("a/b").path, "/api/runtimes/pending/a%2Fb/approve");
  assert.throws(() => approvePairing(""), /needs an id/);
  assert.throws(() => denyPairing(""), /needs an id/);
});

test("revoke binds exactly the paired device that was clicked", () => {
  assert.deepEqual(revokeRuntime(RUNTIME_ID), { path: `/api/runtimes/${RUNTIME_ID}/revoke`, body: {} });
  assert.deepEqual(Object.keys(revokeRuntime(RUNTIME_ID).body), []);
  assert.equal(revokeRuntime("a/b").path, "/api/runtimes/a%2Fb/revoke");
  assert.throws(() => revokeRuntime(""), /needs an id/);
});

test("readPairedRuntime and readRevocation accept only the worker's answers", () => {
  assert.deepEqual(readPairedRuntime({ id: RUNTIME_ID, name: "laptop" }), { id: RUNTIME_ID, name: "laptop" });
  assert.throws(() => readPairedRuntime({ name: "laptop" }), /Unexpected approval response/);
  assert.throws(() => readPairedRuntime({ id: "", name: "laptop" }), /Unexpected approval response/);
  assert.throws(() => readPairedRuntime(null), /Unexpected approval response/);
  assert.equal(readRevocation({ ok: true }), true);
  assert.throws(() => readRevocation({ ok: false }), /Unexpected revoke response/);
  assert.throws(() => readRevocation({}), /Unexpected revoke response/);
});

test("unsupportedRuntimes hides the feature instead of reporting an error", () => {
  for (const status of [401, 403, 404]) assert.equal(unsupportedRuntimes(status), true);
  for (const status of [undefined, 400, 409, 500, 503]) assert.equal(unsupportedRuntimes(status), false);
});

test("runtimesMessage names the operation and the status that failed", () => {
  assert.match(runtimesMessage(undefined, "load"), /Could not reach Manolo/);
  assert.match(runtimesMessage(503, "load"), /worker is unavailable/);
  assert.match(runtimesMessage(401, "load"), /sign in again/i);
  assert.match(runtimesMessage(404, "load"), /unavailable on this worker/);
  assert.match(runtimesMessage(404, "approve"), /no longer pending/);
  assert.match(runtimesMessage(404, "deny"), /no longer pending/);
  assert.match(runtimesMessage(404, "revoke"), /no longer paired/);
  assert.match(runtimesMessage(409, "enroll"), /maximum of eight/);
  assert.match(runtimesMessage(400, "enroll"), /refused to generate/);
  assert.match(runtimesMessage(500, "revoke"), /revoke the runtime \(500\)/);
});

test("statusOf reads the client error status and ignores anything else", () => {
  assert.equal(statusOf(Object.assign(new Error("x"), { status: 409 })), 409);
  assert.equal(statusOf(new Error("x")), undefined);
  assert.equal(statusOf({ status: "409" }), undefined);
  assert.equal(statusOf(null), undefined);
});
