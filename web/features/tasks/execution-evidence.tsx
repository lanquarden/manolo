"use client";

// The owner detail's Evidence disclosure: the authorized, redacted record of one execution's model requests.
//
// It is a native `<details>` inside the Execution disclosure, closed by default, so the transcript keeps the pane and the
// evidence is one press away. It reads nothing: every fact arrives with the same authorized `?details=1` read the transcript
// uses, and there is no second route, no link and no CLI step.
//
// What it shows, in the order the producer records it:
//   - the composition the execution is on now, as digests, byte sizes, layer and declaration counts - never prompt text;
//   - what moved from the composition it replaced, as the producer's own `diff` names it;
//   - the model pin each request was prepared under;
//   - each request's transport reading and each attempt's fact, with an unknown left unknown;
//   - the numeric prompt budget, with a negative history named as an overrun;
//   - the evaluation type and result, or `unmeasured`.
//
// One rule shapes all of it: absence is unmeasured, never zero, empty or passed. `dispatched` is not served, `prepared` is
// not dispatched, and a missing evaluation is not a pass. An `unavailable` body is shown with its reason - `unreadable` and
// `invalid` never read as "nothing ran". The pane is compact and wraps on a phone; hashes are the only long tokens and they
// break rather than force a horizontal scroll.

import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import {
  budgetReading,
  bytesLabel,
  compositionChanges,
  compositionFor,
  currentRequest,
  evaluationReading,
  evaluationTypeLabel,
  evidenceReading,
  formatEpoch,
  isoEpoch,
  previousRequest,
  requestReading,
  shortDigest,
  tokensLabel,
  type AttemptReading,
  type Composition,
  type EvidenceEvaluation,
  type EvidenceRequest,
  type ExecutionEvidence,
  type PromptBudget,
} from "@/features/tasks/evidence";

function trimPolicyLabel(policy: string): string {
  if (policy === "context-cut") return "Conversation context cut";
  if (policy === "pi-compaction") return "Pi summarising compaction";
  return policy;
}

function attemptLabel(reading: AttemptReading): string {
  if (reading === "refused") return "Refused";
  if (reading === "dispatched") return "Dispatched";
  if (reading === "refused+dispatched") return "Refused, then dispatched";
  return "Unmeasured";
}

function requestLabel(reading: EvidenceRequest["reading"]): string {
  if (reading === "refused") return "Refused";
  if (reading === "dispatched") return "Dispatched";
  return "Transport unmeasured";
}

function Time({ value }: { value: number | undefined }) {
  const shown = formatEpoch(value);
  const iso = isoEpoch(value);
  if (!shown || !iso) return null;
  return <time dateTime={iso}>{shown}</time>;
}

function Fact({ term, children }: { term: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground max-sm:mt-1.5">{term}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </>
  );
}

function Facts({ children }: { children: ReactNode }) {
  return <dl className="grid gap-x-3 gap-y-0.5 sm:grid-cols-[10rem_1fr]">{children}</dl>;
}

function DigestList({
  entries,
  label,
  overflow,
}: {
  entries: { sha256: string; bytes?: number }[];
  label: string;
  overflow: { sha256: string; count: number } | undefined;
}) {
  if (entries.length === 0 && !overflow) {
    return <p className="text-muted-foreground">{`${label}: none recorded.`}</p>;
  }
  return (
    <div className="flex flex-col gap-0.5">
      <p className="text-muted-foreground">{label}</p>
      {entries.length > 0 ? (
        <ul className="flex flex-col gap-0.5">
          {entries.map((entry, index) => (
            <li className="flex min-w-0 flex-wrap items-baseline gap-x-1.5" key={`${entry.sha256}-${index}`}>
              <code className="break-all font-mono text-xs">{entry.sha256}</code>
              {entry.bytes !== undefined ? (
                <span className="text-muted-foreground">{bytesLabel(entry.bytes)}</span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {overflow ? (
        <p className="break-words text-muted-foreground">
          {`Beyond the stored bound: ${overflow.count} more, covered by one aggregate digest `}
          <code className="break-all font-mono">{overflow.sha256}</code>
        </p>
      ) : null}
    </div>
  );
}

function CompositionFacts({ composition }: { composition: Composition }) {
  const { prompt, tools } = composition;
  return (
    <div className="flex flex-col gap-2">
      <Facts>
        <Fact term="Composition">
          <code className="break-all font-mono text-xs">{composition.id}</code>
        </Fact>
        <Fact term="Prompt fingerprint">
          <code className="break-all font-mono text-xs">{prompt.sha256}</code>
          {` · ${bytesLabel(prompt.bytes)}`}
        </Fact>
        <Fact term="Base instructions">
          {prompt.base
            ? <><code className="break-all font-mono text-xs">{prompt.base.sha256}</code>{` · ${bytesLabel(prompt.base.bytes)}`}</>
            : "not measured"}
        </Fact>
        <Fact term="Instruction layers">
          {prompt.layers
            ? <>{`${prompt.layers.count} layers · split `}<code className="break-all font-mono text-xs">{prompt.layers.sha256}</code></>
            : `${prompt.sections.length} section ${prompt.sections.length === 1 ? "digest" : "digests"} recorded`}
        </Fact>
        <Fact term="Tool fingerprint">
          <code className="break-all font-mono text-xs">{tools.sha256}</code>
          {tools.count !== undefined ? ` · ${tools.count} ${tools.count === 1 ? "declaration" : "declarations"}` : ""}
        </Fact>
      </Facts>
      <div className="flex flex-col gap-1.5 border-t pt-1.5 text-xs">
        <DigestList entries={prompt.sections} label="Section digests" overflow={prompt.overflow} />
        <DigestList entries={tools.digests} label="Tool declaration digests" overflow={tools.overflow} />
      </div>
    </div>
  );
}

function ChangeFacts({
  current,
  previous,
  previousRequest,
}: {
  current: Composition | undefined;
  previous: Composition | undefined;
  previousRequest: EvidenceRequest | undefined;
}) {
  if (!current || !previous || !previousRequest) {
    return <p className="text-muted-foreground">This is the first request recorded for the execution.</p>;
  }
  const changes = compositionChanges(previous, current);
  return (
    <div className="flex flex-col gap-0.5">
      <p className="break-words">
        {changes.length > 0
          ? `Changed from the previous request (${shortDigest(previous.id)}): ${changes.join(", ")}.`
          : `Reused composition ${shortDigest(previous.id)} from the previous request.`}
      </p>
      <p className="break-words text-muted-foreground">
        Compared with the request before it in this execution
        {previousRequest.at !== undefined ? <> · <Time value={previousRequest.at} /></> : null}
        . Section and tool changes are by position, never by name; a return to an earlier composition is still a change.
      </p>
    </div>
  );
}

function ModelFacts({ request }: { request: EvidenceRequest }) {
  const model = request.model;
  if (!model) return <p className="text-muted-foreground">Model pin not recorded.</p>;
  return (
    <Facts>
      <Fact term="Model">{`${model.provider}/${model.modelId}`}</Fact>
      {model.api ? <Fact term="API">{model.api}</Fact> : null}
      {model.thinking ? <Fact term="Thinking">{model.thinking}</Fact> : null}
      {model.contextWindow !== undefined ? <Fact term="Window">{tokensLabel(model.contextWindow)}</Fact> : null}
      {model.maxTokens !== undefined ? <Fact term="Output ceiling">{tokensLabel(model.maxTokens)}</Fact> : null}
    </Facts>
  );
}

function RequestFacts({ request }: { request: EvidenceRequest }) {
  const reading = requestReading(request);
  return (
    <div className="flex flex-col gap-1">
      <Facts>
        <Fact term="Prepared">
          {request.at !== undefined ? <Time value={request.at} /> : "time not recorded"}
        </Fact>
        <Fact term="Reading">
          <span data-transport-reading={request.reading}>{requestLabel(request.reading)}</span>
          <span className="block text-muted-foreground">{reading.reading.note}</span>
        </Fact>
      </Facts>
      <ModelFacts request={request} />
      {reading.attempts.length === 0 ? (
        <p className="break-words text-muted-foreground">
          No attempt was recorded for this request. That is unmeasured, not a pass.
        </p>
      ) : (
        <Facts>
          {reading.attempts.map((entry) => (
            <Fact key={entry.attempt} term={`Attempt ${entry.attempt}`}>
              <span data-attempt-reading={entry.facts}>{attemptLabel(entry.facts)}</span>
              {entry.at !== undefined ? <span className="text-muted-foreground"> · <Time value={entry.at} /></span> : null}
              <span className="block text-muted-foreground">{entry.detail}</span>
            </Fact>
          ))}
        </Facts>
      )}
      <p className="break-words text-muted-foreground">{reading.prepared}</p>
      <div className="flex min-w-0 flex-col gap-1 border-t pt-1.5">
        <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Budget</p>
        {request.budget ? <BudgetFacts budget={request.budget} /> : (
          <p className="break-words text-muted-foreground">{budgetReading(undefined).note}</p>
        )}
      </div>
    </div>
  );
}

function Requests({ requests }: { requests: EvidenceRequest[] }) {
  // Newest first: the request the execution is on now is what the owner is asking about, and the earlier requests are
  // history. Every request is shown once; a retry is an attempt inside its request, never a second request.
  const shown = [...requests].reverse();
  return (
    <ol className="flex flex-col gap-2">
      {shown.map((request, index) => (
        <li className="flex min-w-0 flex-col gap-1" key={`${request.composition}-${index}`}>
          <p className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 text-xs">
            <span className="font-medium">{index === 0 ? "Current request" : "Earlier request"}</span>
            <span className="text-muted-foreground">
              {request.status === "prepared" ? "prepared" : "preparation status not recorded"}
            </span>
            <span className="text-muted-foreground">·</span>
            <span className="min-w-0 truncate font-mono text-muted-foreground">{shortDigest(request.composition)}</span>
          </p>
          <RequestFacts request={request} />
        </li>
      ))}
    </ol>
  );
}

function BudgetFacts({ budget }: { budget: PromptBudget }) {
  const reading = budgetReading(budget);
  const trim = budget.trim;
  return (
    <div className="flex flex-col gap-1.5">
      <p className="break-words">{reading.note}</p>
      <Facts>
        {budget.window !== undefined ? <Fact term="Model window">{tokensLabel(budget.window)}</Fact> : null}
        {budget.reserve !== undefined ? <Fact term="Output reserve">{tokensLabel(budget.reserve)}</Fact> : null}
        {budget.usable !== undefined ? <Fact term="Usable input">{tokensLabel(budget.usable)}</Fact> : null}
        {budget.instructions !== undefined ? <Fact term="Instructions">{tokensLabel(budget.instructions)}</Fact> : null}
        {budget.tools !== undefined ? <Fact term="Tool declarations">{tokensLabel(budget.tools)}</Fact> : null}
        {budget.fixed !== undefined ? <Fact term="Fixed per request">{tokensLabel(budget.fixed)}</Fact> : null}
        {budget.history !== undefined ? (
          <Fact term="History promised">
            {budget.history < 0
              ? `Overrun by ${Math.abs(budget.history).toLocaleString("en-US")} tokens (${budget.history.toLocaleString("en-US")})`
              : tokensLabel(budget.history)}
          </Fact>
        ) : null}
        {trim ? (
          <Fact term="Trim target">
            {trimPolicyLabel(trim.policy)}
            {trim.high !== undefined ? ` · high ${tokensLabel(trim.high)}` : ""}
            {trim.low !== undefined ? ` · low ${tokensLabel(trim.low)}` : ""}
            {trim.at !== undefined ? ` · at ${tokensLabel(trim.at)}` : ""}
            {trim.background !== undefined ? ` · background ${tokensLabel(trim.background)}` : ""}
            {trim.keepRecent !== undefined ? ` · keep recent ${tokensLabel(trim.keepRecent)}` : ""}
          </Fact>
        ) : null}
      </Facts>
      <p className="break-words text-xs text-muted-foreground">
        {budget.estimated === false
          ? "The report did not label these numbers as estimates; they are shown as recorded."
          : "Estimated with Pi's own token estimate over the served bytes. Not billed usage."}
      </p>
    </div>
  );
}

function EvaluationFacts({ evaluation }: { evaluation: EvidenceEvaluation | undefined }) {
  const reading = evaluationReading(evaluation);
  return (
    <div className="flex flex-col gap-1">
      <p className="break-words">
        <span data-evaluation-state={evaluation ? "recorded" : "unmeasured"}>{reading.label}</span>
      </p>
      <p className="break-words text-muted-foreground">{reading.note}</p>
      {evaluation ? (
        <Facts>
          <Fact term="Type">{evaluationTypeLabel(evaluation.type)}</Fact>
          <Fact term="Result">{evaluation.status ?? "not recorded"}</Fact>
          {evaluation.scenarios !== undefined ? <Fact term="Scenarios">{String(evaluation.scenarios)}</Fact> : null}
          {evaluation.model ? <Fact term="Model">{evaluation.model}</Fact> : null}
          {evaluation.baseline ? <Fact term="Baseline">{evaluation.baseline}</Fact> : null}
          {evaluation.at !== undefined ? <Fact term="Run"><Time value={evaluation.at} /></Fact> : null}
        </Facts>
      ) : null}
    </div>
  );
}

// Where this body's facts came from. The Task detail is the default because it is the surface that reads one execution's
// composition beside its transcript; a Conversation turn passes its own sentence rather than restating the Task's.
const TASK_SOURCE = "Read from the same authorized Task detail as the transcript. Only the owner of this agent receives it, " +
  "and a field the record does not carry is unmeasured rather than zero.";

// The facts, without a disclosure of their own. `ExecutionEvidence` wraps this in a `<details>` for the Task detail; a
// surface that already owns the disclosure (a Conversation turn) renders the body directly rather than nesting two.
export function ExecutionEvidenceBody({
  evidence,
  source = TASK_SOURCE,
}: {
  evidence: ExecutionEvidence | undefined;
  source?: ReactNode;
}) {
  const reading = evidenceReading(evidence);
  const request = currentRequest(evidence);
  const composition = compositionFor(evidence, request);
  const before = previousRequest(evidence, request);
  const previousComposition = compositionFor(evidence, before);
  return (
    <div className="flex min-w-0 flex-col gap-3 px-2 py-2 text-sm" data-execution-evidence-body="true">
      <p className="min-w-0 break-words text-xs text-muted-foreground">{reading.note}</p>
      {evidence && composition && request ? (
        <>
          <section className="flex min-w-0 flex-col gap-1.5" data-evidence-composition="true">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Composition</h4>
            <CompositionFacts composition={composition} />
          </section>
          <section className="flex min-w-0 flex-col gap-1" data-evidence-change="true">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Change</h4>
            <ChangeFacts
              current={composition}
              previous={previousComposition}
              previousRequest={before}
            />
          </section>
          <section className="flex min-w-0 flex-col gap-1" data-evidence-requests="true">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Requests and attempts</h4>
            <Requests requests={evidence.requests} />
            <p className="break-words text-xs text-muted-foreground">
              Prepared means the composition was committed before any provider was involved. Refused means the context cut
              answered the attempt, so no provider was asked. Dispatched means the provider object was entered; it does not
              say a model read or answered the request.
            </p>
          </section>
        </>
      ) : null}
      <section className="flex min-w-0 flex-col gap-1.5" data-evidence-evaluation="true">
        <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Evaluation</h4>
        <EvaluationFacts evaluation={evidence?.evaluation} />
      </section>
      <p className="break-words text-xs text-muted-foreground">{source}</p>
    </div>
  );
}

// The Task detail's own disclosure: a closed `<details>` whose summary is the compact reading, and whose body is the facts
// above. A Conversation turn reuses `ExecutionEvidenceBody` under its own disclosure instead.
export function ExecutionEvidence({ evidence }: { evidence: ExecutionEvidence | undefined }) {
  const reading = evidenceReading(evidence);
  const request = currentRequest(evidence);
  const composition = compositionFor(evidence, request);
  const budget = request?.budget;
  const evaluation = evidence?.evaluation
    ? `${evaluationTypeLabel(evidence.evaluation.type)} · ${evidence.evaluation.status ?? "unmeasured"}`
    : "evaluation unmeasured";
  return (
    <details className="group/evidence min-w-0 rounded-lg border bg-background" data-execution-evidence="true">
      <summary className="flex min-h-8 cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-0.5 rounded-lg px-2 py-1.5 text-xs outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 max-[47rem]:min-h-[44px] [&::-webkit-details-marker]:hidden">
        <ChevronRight
          aria-hidden="true"
          className="size-3 shrink-0 text-muted-foreground transition-transform group-open/evidence:rotate-90"
        />
        <span className="font-medium">Evidence</span>
        <span aria-hidden="true" className="text-muted-foreground">·</span>
        <span className="min-w-0 truncate text-muted-foreground">{reading.label}</span>
        {composition ? (
          <>
            <span aria-hidden="true" className="text-muted-foreground">·</span>
            <span className="min-w-0 truncate font-mono text-muted-foreground">{shortDigest(composition.id)}</span>
          </>
        ) : null}
        <span className="ms-auto flex flex-wrap items-baseline gap-x-1.5 text-muted-foreground">
          <span>{budgetReading(budget).label}</span>
          <span aria-hidden="true">·</span>
          <span>{evaluation}</span>
        </span>
      </summary>
      <div className="border-t">
        <ExecutionEvidenceBody evidence={evidence} />
      </div>
    </details>
  );
}
