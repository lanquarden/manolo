"use client";

// The health half of the Task detail's one authorized execution read (#96/#104). It draws what
// `src/execution-health.mjs` observed over the retained entries already on screen: whether that evidence is complete, the
// last committed progress instant, how many model requests and tools it measured, any repeated operation streak, any
// timing finding, and — when the ledger holds the Task in a bounded recovery hold — the durable hold state, failure class
// and the recovery actions permitted to this owner. It is not a second transcript, a second route or a scheduler input.
//
// No candidate observed is stated as proof of health. An absent projection is `unavailable`, which is different from "no
// finding". When no hold is active, the panel has zero interactive controls.

import { useEffect, useRef, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import {
  formatTime,
  holdCodeLabel,
  type ExecutionHealth,
  type ExecutionHealthIssue,
} from "@/features/tasks/model";

const ISSUE_LABEL: Record<ExecutionHealthIssue, string> = {
  "declared-partial": "only part of the history was read",
  "missing-results": "a tool call has no retained result",
  "orphan-results": "a tool result has no retained call",
  unreadable: "a retained record could not be read",
  "page-truncated": "older entries were not in this read",
  "foreign-execution": "an entry belongs to another execution",
};

const FINDING_LABEL = {
  "slow-inference": "A model request crossed its bound",
  "hung-tool": "A tool call is still waiting",
  "whole-turn-backstop": "The whole turn crossed its backstop",
} as const;

function durationText(ms: number | undefined): string {
  if (ms === undefined) return "unknown";
  if (ms < 1_000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1_000);
  if (minutes < 60) return `${minutes}m ${seconds}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function momentText(ms: number | undefined): string {
  // Total by construction: the parser bounds an instant to what a `Date` can represent, and this guard keeps a value that
  // reached the pane some other way from throwing `Invalid time value` while it renders.
  if (ms === undefined) return "time not measured";
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? "time not measured" : formatTime(date.toISOString());
}

// A turn whose boundary this read did not retain is neither open nor closed. Drawing it as closed was the one reading the
// evidence cannot support, so the pane says the state is unknown instead.
function turnText(open: boolean | null): string {
  if (open === null) return "state unknown (no retained turn start)";
  return open ? "open" : "closed";
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 wrap-anywhere tabular-nums">{children}</dd>
    </>
  );
}

function statusTone(status: ExecutionHealth["status"]): { label: string; className: string } {
  if (status === "attention") return { label: "Needs attention", className: "text-status-failure" };
  if (status === "incomplete") return { label: "Incomplete evidence", className: "text-muted-foreground" };
  if (status === "unavailable") return { label: "Unavailable", className: "text-muted-foreground" };
  return { label: "No finding observed", className: "text-foreground" };
}

export function ExecutionHealthPanel({
  health,
  canceling = false,
  releasingHold = false,
  onCancel,
  onReleaseHold,
}: {
  health: ExecutionHealth;
  canceling?: boolean;
  releasingHold?: boolean;
  onCancel?: () => void;
  onReleaseHold?: (holdEpoch: number) => void;
}) {
  const tone = statusTone(health.status);
  const hold = health.status === "unavailable" ? undefined : health.hold;
  const actions = health.status === "unavailable" || !hold ? [] : (health.permittedActions ?? []);
  const actionPending = canceling || releasingHold;

  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const releaseButtonRef = useRef<HTMLButtonElement | null>(null);
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const heldFocus = useRef<"release_hold" | "cancel" | undefined>(undefined);
  const pendingTarget = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const active = heldFocus.current;
    if (!actionPending || !active) return;
    const button = active === "release_hold" ? releaseButtonRef.current : cancelButtonRef.current;
    const current = document.activeElement;
    const lostToDisable = current === null || current === button || current === document.body ||
      current === document.documentElement || !current.isConnected;
    if (!lostToDisable) {
      heldFocus.current = undefined;
      pendingTarget.current = null;
      return;
    }
    headingRef.current?.focus();
    pendingTarget.current = headingRef.current;
  }, [actionPending]);

  useEffect(() => {
    if (actionPending || pendingTarget.current === null) return;
    const target = pendingTarget.current;
    const active = heldFocus.current;
    pendingTarget.current = null;
    heldFocus.current = undefined;
    const current = document.activeElement;
    const lost = current === null || current === document.body || current === document.documentElement ||
      !current.isConnected;
    if (current === target || lost) {
      const button = active === "release_hold" ? releaseButtonRef.current : cancelButtonRef.current;
      (button ?? headingRef.current)?.focus();
    }
  }, [actionPending]);

  return (
    <section
      aria-label="Execution health"
      className="flex min-w-0 flex-col gap-1.5 rounded-md border bg-muted/30 px-2 py-1.5 text-xs"
      data-execution-health={health.status}
    >
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <h3 className="font-semibold outline-none" ref={headingRef} tabIndex={-1}>Execution health</h3>
        <span className={tone.className} data-health-state={health.status}>{tone.label}</span>
        <span className="text-muted-foreground">{hold ? "durable hold" : "read-only diagnostic"}</span>
      </div>
      {health.status === "unavailable" ? (
        <p className="text-muted-foreground">
          Health evidence is unavailable for this execution. That is not the same as no finding: this read could not
          project the retained entries.
        </p>
      ) : (
        <>
          <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5">
            <Fact label="History">
              {health.history.complete ? "complete" : "incomplete"}
              {health.history.issues.length > 0 ? ` · ${health.history.issues.map((issue) => ISSUE_LABEL[issue]).join("; ")}` : ""}
            </Fact>
            <Fact label="Last progress">
              {health.lastEntryId === undefined
                ? "no committed entry"
                : `entry #${health.lastEntryId} · ${momentText(health.lastEvidenceAt)}`}
            </Fact>
            <Fact label="Evidence">
              {health.entries} retained record{health.entries === 1 ? "" : "s"} ·{" "}
              {health.operations} completed operation{health.operations === 1 ? "" : "s"}
            </Fact>
            <Fact label="Model requests">
              {health.timing.inference.requests} ({health.timing.inference.unknown} with no measured duration) · longest{" "}
              {durationText(health.timing.inference.longestMs)} · {health.timing.inference.slowRequests} slow at{" "}
              {durationText(health.timing.inference.thresholdMs)}
            </Fact>
            <Fact label="Tools">
              {health.timing.tools.completed} completed ({health.timing.tools.unknown} with no measured runtime) ·{" "}
              {health.timing.tools.overlapping ? `${durationText(health.timing.tools.overlapMs)} overlapping` : "no overlap"} ·{" "}
              run {durationText(health.timing.tools.totalMs)}
            </Fact>
            <Fact label="Pending tool">
              {health.timing.pendingTotal === 0 ? (
                "none retained"
              ) : (
                <>
                  {health.timing.pending.map((call, index) => (
                    <span className="block" key={`${call.tool}-${index}`}>
                      {call.tool} · {call.status === "unknown" ? "wait unknown" : `waiting ${durationText(call.waitingMs)}`}
                      {call.status === "hung" ? " · past the tool bound" : ""}
                    </span>
                  ))}
                  <span className="block text-muted-foreground">
                    {health.timing.pendingTotal > health.timing.pending.length
                      ? `${health.timing.pending.length} of ${health.timing.pendingTotal} shown · `
                      : ""}
                    {health.observedAt === undefined ? "no observation time" : `as of ${momentText(health.observedAt)}`}
                  </span>
                </>
              )}
            </Fact>
            <Fact label="Whole turn">
              {turnText(health.timing.turn.open)} · {durationText(health.timing.turn.elapsedMs)} measured
              {health.timing.turn.backstop ? ` · past the ${durationText(health.timing.turn.thresholdMs)} backstop` : ""}
            </Fact>
          </dl>

          <div className="flex min-w-0 flex-col gap-0.5">
            <p className="font-medium">Repeated operation</p>
            {health.repetition.candidates.length === 0 ? (
              <p className="text-muted-foreground">
                No repetition candidate observed over this evidence. That is not proof of health.
              </p>
            ) : (
              <ul aria-label="Repeated operations" className="flex min-w-0 list-disc flex-col gap-0.5 ps-4">
                {health.repetition.candidates.map((candidate) => (
                  <li key={candidate.crossingEntryId}>
                    <span className="font-mono">{candidate.tool}</span>{" "}
                    {candidate.outcome === "failed" ? "failed" : "succeeded"} · crossed at {candidate.streak} identical
                    attempts (bound {candidate.threshold}) · entries #{candidate.firstEntryId}–#{candidate.crossingEntryId}
                    {candidate.history === "incomplete" ? " · history incomplete" : ""}
                  </li>
                ))}
              </ul>
            )}
            {health.repetition.totalCandidates > health.repetition.candidates.length ? (
              <p className="text-muted-foreground">
                Newest {health.repetition.candidates.length} of {health.repetition.totalCandidates} candidates shown.
              </p>
            ) : null}
          </div>

          {health.timing.findings.length > 0 ? (
            <div className="flex min-w-0 flex-col gap-0.5">
              <p className="font-medium">Timing observations</p>
              <ul aria-label="Timing observations" className="flex min-w-0 list-disc flex-col gap-0.5 ps-4">
                {health.timing.findings.map((finding) => (
                  <li key={finding.kind}>
                    {FINDING_LABEL[finding.kind]} (bound {durationText(finding.thresholdMs)})
                  </li>
                ))}
              </ul>
              {health.timing.findingTotal > health.timing.findings.length ? (
                <p className="text-muted-foreground">
                  Newest {health.timing.findings.length} of {health.timing.findingTotal} observations shown.
                </p>
              ) : null}
            </div>
          ) : null}

          {hold ? (
            <div
              className="flex min-w-0 flex-col gap-1.5 rounded border bg-background px-2 py-1.5"
              data-health-hold={hold.code}
            >
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <p className="font-medium">Hold status: Held · {holdCodeLabel(hold.code)}</p>
                <span className="font-mono text-muted-foreground">{hold.code}</span>
              </div>
              <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5">
                {hold.failureClass ? (
                  <Fact label="Failure class">
                    <span className="font-mono" data-hold-failure-class="true">{hold.failureClass}</span>
                  </Fact>
                ) : null}
                <Fact label="Reason">
                  <span className="whitespace-pre-wrap">{hold.reason}</span>
                </Fact>
                {hold.attempts !== undefined ? (
                  <Fact label="Attempts">{hold.attempts}</Fact>
                ) : null}
                {hold.at && formatTime(hold.at) ? (
                  <Fact label="Held at">{formatTime(hold.at)}</Fact>
                ) : null}
              </dl>
              {actions.length > 0 && (onReleaseHold || onCancel) ? (
                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  {actions.includes("release_hold") && hold.epoch !== undefined && onReleaseHold ? (
                    <Button
                      className="max-[47rem]:h-[44px]"
                      data-hold-action="release_hold"
                      disabled={actionPending}
                      onClick={() => {
                        heldFocus.current = "release_hold";
                        if (hold?.epoch !== undefined) onReleaseHold(hold.epoch);
                      }}
                      onFocus={() => {
                        heldFocus.current = "release_hold";
                      }}
                      ref={releaseButtonRef}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      {releasingHold ? "Releasing hold…" : "Release hold"}
                    </Button>
                  ) : null}
                  {actions.includes("cancel") && onCancel ? (
                    <Button
                      className="max-[47rem]:h-[44px]"
                      data-hold-action="cancel"
                      disabled={actionPending}
                      onClick={() => {
                        heldFocus.current = "cancel";
                        onCancel();
                      }}
                      onFocus={() => {
                        heldFocus.current = "cancel";
                      }}
                      ref={cancelButtonRef}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      {canceling ? "Cancelling…" : "Cancel task"}
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}

          <p className="text-muted-foreground">
            {hold
              ? "This Task is in a durable hold without consuming an execution slot; it will not retry until you release the hold or cancel it."
              : "No active hold. A repetition or timing observation is evidence, not a decision: nothing here was sent, cancelled or held."}
          </p>
        </>
      )}
    </section>
  );
}
