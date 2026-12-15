"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { documentVisible, useDocumentVisible } from "@/features/workspace/visibility";
import { failureMessage, requestStatus, workspaceRequest } from "@/lib/workspace-api";
import { parsePlanOffer, parsePlanReceipt, type PlanDecision, type PlanOffer } from "./plan-offer";

function ReviewSteps({ offer }: { offer: PlanOffer }) {
  return (
    <>
      <p className="text-sm">{offer.board} · {offer.steps.length} {offer.steps.length === 1 ? "Task" : "Tasks"} · Finish required</p>
      <p className="text-xs text-muted-foreground">Revision <code>{offer.digest}</code></p>
      <ol className="space-y-3">
        {offer.steps.map(step => (
          <li key={step.key} className="space-y-2 rounded-lg border p-3 text-sm">
            <h3 className="font-semibold">{step.key} · {step.blueprint}</h3>
            <p className="whitespace-pre-wrap">{step.assignment}</p>
            <div className="space-y-1 text-xs">
              <p>{step.needs.length ? `After success: ${step.needs.join(", ")}` : "No prerequisites"}</p>
              {Object.entries(step.inputs).map(([name, value]) => <p key={name}>Input: {name} = {value}</p>)}
              {Object.entries(step.requires).map(([name, values]) => (
                <p key={name}>Requires: {name} is {values.join(" or ")}</p>
              ))}
            </div>
            <div className="space-y-1 border-t pt-2 text-xs text-muted-foreground">
              <p>Profile: {step.model.profile} · Model: {step.model.model}
                {step.model.thinkingLevel && ` · Thinking: ${step.model.thinkingLevel}`}</p>
              <p>Repository: {step.repository ?? "None"} · Tools: {step.tools.join(", ")}</p>
              <p>Catalog <code>{step.catalogRevision}</code></p>
              <p>Blueprint snapshot <code>{step.snapshotRevision}</code></p>
            </div>
          </li>
        ))}
      </ol>
    </>
  );
}

function reviewFailure(error: unknown) {
  switch (requestStatus(error)) {
    case 403:
    case 404: return "This offer is unavailable for this turn or account. Private plans may be disabled.";
    case 409: return "The plan or its execution settings changed. Request a new offer.";
    default: return failureMessage(error);
  }
}

type State =
  | { kind: "loading" }
  | { kind: "error"; message: string; check: boolean }
  | { kind: "ready" | "sending"; offer: PlanOffer; planId?: string | null };

// A new link, a foreground return or an explicit status check mounts a fresh read.
// A late reply cannot supply the next offer's digest or mark it decided.
function Review({ turn, id, refresh }: { turn: string; id: string; refresh: () => void }) {
  const path = `/api/turns/${turn}/plan-offers/${id}`;
  const [state, setState] = useState<State>({ kind: "loading" });
  const submitted = useRef(false);
  const result = useRef<HTMLParagraphElement>(null);

  // The reply replaces the actions at the bottom of a potentially long review.
  useEffect(() => {
    if (submitted.current) result.current?.scrollIntoView({ block: "center" });
  }, [state]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function read() {
      try {
        const offer = parsePlanOffer(await workspaceRequest(path, { signal }), id);
        if (!signal.aborted) setState(offer
          ? { kind: "ready", offer }
          : { kind: "error", message: "Could not verify the plan review.", check: false });
      } catch (error) {
        if (!signal.aborted) setState({ kind: "error", message: reviewFailure(error), check: false });
      }
    }
    if (documentVisible()) void read();
    return () => controller.abort();
  }, [path, id]);

  async function decide(offer: PlanOffer, decision: PlanDecision) {
    if (submitted.current || !documentVisible()) return;
    submitted.current = true;
    setState({ kind: "sending", offer });
    try {
      const result = await workspaceRequest(path + "/decision", {
        method: "POST", body: { digest: offer.digest, decision },
      });
      const receipt = parsePlanReceipt(result, offer, decision);
      if (!receipt) throw new Error("Unconfirmed receipt");
      setState({ kind: "ready", offer: { ...offer, decision }, planId: receipt.planId });
    } catch (error) {
      // The write may have committed. Only a new authorized GET may unlock the controls.
      const status = requestStatus(error);
      const message = status === 409 ? "The offer changed or a decision was already recorded."
        : status === 403 || status === 404 ? reviewFailure(error)
        : "Could not confirm the decision. Check its status before trying again.";
      setState({ kind: "error", message, check: true });
    }
  }

  if (state.kind === "loading") return <p role="status">Reading offer…</p>;
  if (state.kind === "error") return (
    <>
      <p ref={result} role="alert">{state.message}</p>
      <Button type="button" variant="outline" onClick={refresh}>{state.check ? "Check decision" : "Read again"}</Button>
    </>
  );
  const { offer } = state;
  if (offer.decision !== null) return (
    <>
      <p ref={result} role="status" className="rounded-md border bg-muted p-3 font-medium">
        {offer.decision === "approve" ? "Approved. Tasks filed." : "Declined. No Tasks filed."}
        {state.planId && <> Plan <code>{state.planId}</code></>}
      </p>
      <ReviewSteps offer={offer} />
    </>
  );
  return (
    <>
      <ReviewSteps offer={offer} />
      <p className="text-sm">Approval files every Task above for local execution. Declining creates no work. The decision is final.</p>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {state.kind === "sending" && <span role="status">Recording decision…</span>}
        <Button type="button" disabled={state.kind === "sending"} variant="outline"
          onClick={() => void decide(offer, "decline")}>Decline</Button>
        <Button type="button" disabled={state.kind === "sending"}
          onClick={() => void decide(offer, "approve")}>Approve plan</Button>
      </div>
    </>
  );
}

export function PlanOfferDialog({ target, onClose }: { target: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const visible = useDocumentVisible();
  const [read, setRead] = useState(0);
  const [turn, id] = target.split(":");
  useEffect(() => { dialog.current?.showModal(); }, []);

  return (
    <dialog ref={dialog} onClose={onClose} data-plan-offer={target} aria-labelledby="plan-offer-title"
      className="m-auto max-h-[90dvh] w-[min(42rem,94vw)] overflow-auto rounded-xl border bg-background text-foreground shadow-lg backdrop:bg-black/50">
      <header className="sticky top-0 flex items-center justify-between gap-2 border-b bg-background px-4 py-3">
        <h2 id="plan-offer-title" className="font-semibold">Review private plan</h2>
        <Button type="button" variant="outline" onClick={() => dialog.current?.close()}>Close</Button>
      </header>
      <div className="space-y-3 p-4 [overflow-wrap:anywhere]">
        <p className="text-sm">Offer <code>{id}</code> · Turn <code>{turn}</code></p>
        {visible && <Review key={read} turn={turn} id={id} refresh={() => setRead(n => n + 1)} />}
      </div>
    </dialog>
  );
}
