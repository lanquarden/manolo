"use client";

import { RefreshCwIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { workspaceRequest } from "@/lib/workspace-api";
import {
  approvePairing, denyPairing, fingerprintLabel, pairingCodeRemaining, readPairedRuntime, readPairingCode,
  readPendingRequests, readRevocation, readRuntimes, revokeRuntime, runtimesMessage, statusOf, unsupportedRuntimes,
  PENDING_PATH, RUNTIMES_PATH,
  type PairingCode, type PairingRequest, type RuntimeDevice, type RuntimeOperation,
} from "./runtimes-model";

// Root-relative on purpose: `basePath` moves the page, never the API.
const POLL_MS = 4_000;
const GENERATED_MESSAGE = "Pairing code generated. Keep it private.";

type Phase = "loading" | "ready" | "hidden";
type Decision =
  | { kind: "deny"; pairingId: string; name: string }
  | { kind: "revoke"; id: string; name: string };

// A response this panel cannot describe is worth saying out loud; a transport failure is worth the shared wording.
function messageFor(error: unknown, operation: RuntimeOperation): string {
  const status = statusOf(error);
  if (status !== undefined) return runtimesMessage(status, operation);
  if (error instanceof Error && error.message.startsWith("Unexpected")) return error.message;
  return runtimesMessage(undefined, operation);
}

function deviceLabel(device: RuntimeDevice): string {
  return `${device.name} — ${device.online ? "Online" : "Offline"}`;
}

export function RuntimesPanel({ active = true }: { active?: boolean } = {}) {
  const [phase, setPhaseState] = useState<Phase>("loading");
  const [devices, setDevices] = useState<RuntimeDevice[]>([]);
  const [requests, setRequests] = useState<PairingRequest[]>([]);
  const [status, setStatus] = useState("");
  const [busy, setBusyState] = useState(false);
  const [loading, setLoading] = useState(false);
  const [code, setCode] = useState<PairingCode | null>(null);
  const [decision, setDecision] = useState<Decision | null>(null);

  // Polling and timeouts are callbacks created once, so the state they must not capture stale is mirrored in refs.
  const phaseRef = useRef<Phase>("loading");
  const busyRef = useRef(false);
  const loadingRef = useRef(false);
  // Full refreshes and pending polls touch different rows, so they carry their own ordering tokens. A poll is skipped
  // while a refresh is in flight, exactly as the legacy controls were disabled for the duration of a refresh.
  const loadRead = useRef(0);
  const pendingRead = useRef(0);
  const codeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const setPhase = useCallback((next: Phase) => {
    phaseRef.current = next;
    setPhaseState(next);
  }, []);

  const begin = useCallback(() => {
    busyRef.current = true;
    setBusyState(true);
  }, []);

  const end = useCallback(() => {
    busyRef.current = false;
    setBusyState(false);
  }, []);

  const clearCodeTimer = useCallback(() => {
    if (codeTimer.current !== undefined) clearTimeout(codeTimer.current);
    codeTimer.current = undefined;
  }, []);

  // The relay only routes this surface for the configured runtime agent. A refused read hides the section instead of
  // rendering an error the owner cannot act on; an error after it was shown keeps the known state and reports itself.
  const hide = useCallback(() => {
    loadRead.current += 1;
    pendingRead.current += 1;
    loadingRef.current = false;
    clearCodeTimer();
    setPhase("hidden");
    setDevices([]);
    setRequests([]);
    setCode(null);
    setDecision(null);
    setStatus("");
    setLoading(false);
  }, [clearCodeTimer, setPhase]);

  const load = useCallback(async (message = "", signal?: AbortSignal) => {
    const read = ++loadRead.current;
    const pending = ++pendingRead.current;
    loadingRef.current = true;
    setLoading(true);
    try {
      const [inventory, pendingValue] = await Promise.all([
        workspaceRequest<unknown>(RUNTIMES_PATH, { signal }),
        workspaceRequest<unknown>(PENDING_PATH, { signal }).catch(() => []),
      ]);
      if (read !== loadRead.current || signal?.aborted) return;
      const nextDevices = readRuntimes(inventory);
      setDevices(nextDevices);
      if (pending === pendingRead.current) setRequests(readPendingRequests(pendingValue));
      setDecision(null);
      setPhase("ready");
      setStatus(message || (nextDevices.length ? "" : "No paired runtimes."));
    } catch (error) {
      if (read !== loadRead.current || signal?.aborted) return;
      const errorStatus = statusOf(error);
      if (unsupportedRuntimes(errorStatus)) {
        hide();
        return;
      }
      setStatus(runtimesMessage(errorStatus, "load"));
      if (phaseRef.current !== "ready") setPhase("hidden");
    } finally {
      if (read === loadRead.current) {
        loadingRef.current = false;
        setLoading(false);
      }
    }
  }, [hide, setPhase]);

  // The pending list is polled on the runtimes panel's own cadence, the way the legacy view did it, so a device that
  // presents a code appears without the owner having to guess that they must press Refresh. Polling only reads; no
  // decision is ever taken from it.
  const pollPending = useCallback(async () => {
    if (phaseRef.current !== "ready" || busyRef.current || loadingRef.current) return;
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
    const read = ++pendingRead.current;
    try {
      const value = await workspaceRequest<unknown>(PENDING_PATH);
      if (read !== pendingRead.current || phaseRef.current !== "ready") return;
      setRequests(readPendingRequests(value));
    } catch {
      // A transient failure leaves the rows that are already shown; the next tick tries again.
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    // Started in an async wrapper, the same way the dashboard's own reads are: the first state update happens after the
    // request has been handed to the network, never synchronously inside the effect.
    void (async () => {
      await load("", controller.signal);
    })();
    return () => {
      controller.abort();
      loadRead.current += 1;
      pendingRead.current += 1;
      loadingRef.current = false;
      clearCodeTimer();
    };
  }, [clearCodeTimer, load]);

  // Only the visible panel reads: a hidden one keeps its devices and draft, but stops the four-second poll.
  useEffect(() => {
    if (!active) return;
    const first = setTimeout(() => void pollPending(), 0);
    const timer = setInterval(() => void pollPending(), POLL_MS);
    const onVisibility = () => {
      if (document.visibilityState === "visible") void pollPending();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [active, pollPending]);

  // A code is rendered with a countdown that ends by itself; the code is removed when it expires, not left to be typed.
  const showCode = useCallback((next: PairingCode) => {
    clearCodeTimer();
    if (next.expires <= Date.now()) {
      setCode(null);
      setStatus("Pairing code expired. Generate a new code.");
      return;
    }
    setCode(next);
    codeTimer.current = setTimeout(() => {
      setCode(null);
      setStatus(current => current === GENERATED_MESSAGE ? "Pairing code expired." : current);
    }, pairingCodeRemaining(next, Date.now()));
  }, [clearCodeTimer]);

  async function generateCode() {
    if (busyRef.current) return;
    setDecision(null);
    // A new code replaces the old one, even if the request fails, exactly as the legacy panel cleared it first.
    clearCodeTimer();
    setCode(null);
    begin();
    setStatus("Generating pairing code…");
    try {
      const value = await workspaceRequest<unknown>(`${RUNTIMES_PATH}/enroll`, { method: "POST", body: {} });
      const next = readPairingCode(value);
      showCode(next);
      if (next.expires > Date.now()) setStatus(GENERATED_MESSAGE);
    } catch (error) {
      const errorStatus = statusOf(error);
      if (unsupportedRuntimes(errorStatus)) hide();
      else setStatus(messageFor(error, "enroll"));
    } finally {
      end();
    }
  }

  // Approving is the owner's one click on the row: the request names exactly the claim that click rendered, and nothing
  // here retries it. A 404 means the claim expired with its code or was decided in another tab, so the list is reloaded
  // rather than the whole panel being hidden for a stale row.
  async function approve(request: PairingRequest) {
    if (busyRef.current) return;
    setDecision(null);
    begin();
    setStatus("Approving pairing…");
    try {
      const action = approvePairing(request.pairingId);
      const value = await workspaceRequest<unknown>(action.path, { method: "POST", body: action.body });
      readPairedRuntime(value);
      await load(`${request.name} paired.`);
    } catch (error) {
      if (statusOf(error) === 404) await load("That pairing is no longer pending.");
      else if (unsupportedRuntimes(statusOf(error))) hide();
      else setStatus(messageFor(error, "approve"));
    } finally {
      end();
    }
  }

  // Denying ends the code, so it is bound to a confirmation that repeats the exact name. The first click only opens it.
  async function deny(decisionToConfirm: Extract<Decision, { kind: "deny" }>) {
    if (busyRef.current) return;
    begin();
    setStatus("Denying pairing…");
    try {
      const action = denyPairing(decisionToConfirm.pairingId);
      await workspaceRequest<unknown>(action.path, { method: "POST", body: action.body });
    } catch (error) {
      // Already decided in another tab, or expired with its code: the row goes either way.
      if (statusOf(error) !== 404) {
        if (unsupportedRuntimes(statusOf(error))) {
          hide();
          return;
        }
        setStatus(messageFor(error, "deny"));
        setDecision(null);
        return;
      }
    } finally {
      end();
    }
    setDecision(null);
    await load(`${decisionToConfirm.name} denied.`);
  }

  // Revoking removes the device itself, so it is bound to a confirmation that repeats the exact name as well.
  async function revoke(decisionToConfirm: Extract<Decision, { kind: "revoke" }>) {
    if (busyRef.current) return;
    begin();
    setStatus("Revoking runtime…");
    try {
      const action = revokeRuntime(decisionToConfirm.id);
      const value = await workspaceRequest<unknown>(action.path, { method: "POST", body: action.body });
      readRevocation(value);
      const remaining = devices.filter(device => device.id !== decisionToConfirm.id);
      setDevices(remaining);
      setDecision(null);
      setStatus(remaining.length ? "Runtime revoked." : "Runtime revoked. No paired runtimes.");
    } catch (error) {
      if (statusOf(error) === 404) await load("Runtime is no longer paired.");
      else if (unsupportedRuntimes(statusOf(error))) hide();
      else setStatus(messageFor(error, "revoke"));
    } finally {
      end();
    }
  }

  // Until the first successful read there is no evidence this worker offers runtimes, so the section stays absent.
  if (phase !== "ready") return null;

  const control = busy || loading;

  return (
    <section
      aria-labelledby="runtimes-heading"
      className="rounded-lg border bg-card p-4"
      data-testid="runtimes-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold" id="runtimes-heading">Paired runtimes</h2>
        <Button
          aria-label="Refresh paired runtimes"
          data-testid="runtimes-refresh"
          disabled={control}
          onClick={() => {
            setStatus("Refreshing runtimes…");
            void load();
          }}
          size="sm"
          type="button"
          variant="outline"
        >
          <RefreshCwIcon />
          Refresh
        </Button>
      </div>
      <p className="mt-1 text-sm text-muted-foreground">The agent chooses which runtime to use.</p>

      {devices.length > 0 ? (
        <ul className="mt-3 flex flex-col gap-2" data-testid="runtimes-list">
          {devices.map((device) => (
            <li className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-2" key={device.id}>
              <span className="text-sm break-words">{deviceLabel(device)}</span>
              <Button
                aria-label={`Revoke ${device.name}`}
                disabled={control}
                onClick={() => setDecision({ kind: "revoke", id: device.id, name: device.name })}
                size="sm"
                type="button"
                variant="outline"
              >
                Revoke
              </Button>
            </li>
          ))}
        </ul>
      ) : null}

      {requests.length > 0 ? (
        <>
          <p className="mt-3 text-sm text-muted-foreground" data-testid="runtimes-requests-help">
            Devices asking to pair. Check the name and the key fingerprint yourself before approving — approving enrols
            that device until you revoke it.
          </p>
          <ul
            aria-label="Pairing requests awaiting your decision"
            className="mt-2 flex flex-col gap-2"
            data-testid="runtimes-requests"
          >
            {requests.map((request) => (
              <li className="flex flex-wrap items-center gap-2 rounded-md border p-2" key={request.pairingId}>
                <span className="text-sm break-words">
                  {request.name} — key {fingerprintLabel(request.fingerprint)} — expires{" "}
                  <time dateTime={new Date(request.expiresAt).toISOString()}>
                    {new Date(request.expiresAt).toLocaleTimeString()}
                  </time>
                </span>
                <Button
                  aria-label={`Approve ${request.name}`}
                  disabled={control}
                  onClick={() => void approve(request)}
                  size="sm"
                  type="button"
                >
                  Approve
                </Button>
                <Button
                  aria-label={`Deny ${request.name}`}
                  disabled={control}
                  onClick={() => setDecision({ kind: "deny", pairingId: request.pairingId, name: request.name })}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  Deny
                </Button>
              </li>
            ))}
          </ul>
        </>
      ) : null}

      <div className="mt-3">
        <Button
          data-testid="runtimes-generate"
          disabled={control}
          onClick={() => void generateCode()}
          size="sm"
          type="button"
          variant="outline"
        >
          Generate pairing code
        </Button>
      </div>

      {code ? (
        <p className="mt-2 text-sm break-words" data-testid="runtimes-code">
          Pairing code:{" "}
          <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs break-all">{code.code}</code>
          <br />
          Expires at{" "}
          <time dateTime={new Date(code.expires).toISOString()}>{new Date(code.expires).toLocaleTimeString()}</time>.
        </p>
      ) : null}

      {decision ? (
        <section
          aria-label={decision.kind === "deny" ? `Confirm denying ${decision.name}` : `Confirm revoking ${decision.name}`}
          className="mt-3 flex flex-col gap-2 rounded-md border border-destructive/40 bg-muted p-3"
          data-testid="runtimes-confirm"
        >
          <p className="text-sm break-words">
            {decision.kind === "deny"
              ? `Deny pairing for “${decision.name}”? The pairing code stops working.`
              : `Revoke access for “${decision.name}”?`}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              data-testid="runtimes-confirm-action"
              disabled={control}
              onClick={() => void (decision.kind === "deny" ? deny(decision) : revoke(decision))}
              size="sm"
              type="button"
            >
              {decision.kind === "deny" ? "Confirm deny" : "Confirm revoke"}
            </Button>
            <Button
              disabled={control}
              onClick={() => setDecision(null)}
              size="sm"
              type="button"
              variant="outline"
            >
              Cancel
            </Button>
          </div>
        </section>
      ) : null}

      <p aria-live="polite" className="mt-2 min-h-5 text-sm text-muted-foreground" data-testid="runtimes-status" role="status">
        {status}
      </p>
    </section>
  );
}
