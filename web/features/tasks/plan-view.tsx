"use client";

import type { MouseEvent } from "react";
import { capabilitiesLink } from "@/app/capabilities-target";
import { taskLink } from "@/app/task-target";
import {
  TASK_STATUS_LABEL,
  type TaskPlan,
  type TaskPlanGateState,
  type TaskPlanStep,
} from "@/features/tasks/model";

const GATE_STATE_LABEL: Record<TaskPlanGateState, string> = {
  ready: "Ready",
  waiting_dependencies: "Waiting on prerequisites",
  blocked_dependency: "Blocked by prerequisite",
  blocked_condition: "Blocked by gate",
  released: "Released",
  terminal: "Settled",
};

const LINK_CLASS =
  "inline-flex items-center rounded-sm font-medium text-primary underline-offset-4 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50";

function isPlainLeftClick(event: MouseEvent<HTMLAnchorElement>): boolean {
  return !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.button === 0;
}

function StepEdges({
  step,
  stepByKey,
  onOpenTask,
}: {
  step: TaskPlanStep;
  stepByKey: Map<string, TaskPlanStep>;
  onOpenTask?: (taskId: string) => void;
}) {
  if (step.needs.length === 0) {
    return (
      <p className="text-xs text-muted-foreground" data-plan-edges="none">
        Root step (no prerequisite edges)
      </p>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs" data-plan-edges="true">
      <span className="text-muted-foreground">Needs:</span>
      {step.needs.map((depKey) => {
        const dep = stepByKey.get(depKey);
        const depLabel = dep ? `${depKey} (${TASK_STATUS_LABEL[dep.status]})` : depKey;
        if (!dep) {
          return (
            <span className="rounded border px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground" key={depKey}>
              {depLabel}
            </span>
          );
        }
        return (
          <a
            className="inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[11px] text-primary underline-offset-4 outline-none hover:bg-muted/40 hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50"
            data-plan-edge={depKey}
            href={taskLink("", dep.taskId)}
            key={depKey}
            onClick={(event) => {
              if (onOpenTask && isPlainLeftClick(event)) {
                event.preventDefault();
                onOpenTask(dep.taskId);
              }
            }}
          >
            {depLabel}
          </a>
        );
      })}
    </div>
  );
}

function StepBinding({ step }: { step: TaskPlanStep }) {
  if (step.boundHandoff) {
    const b = step.boundHandoff;
    return (
      <p
        className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground"
        data-plan-bound-handoff="true"
        data-bound-repo={b.repository}
        data-bound-base={b.base}
        data-bound-commit={b.commit}
      >
        <span className="font-medium text-foreground">{`Bound reviewOf (${b.sourceKey}):`}</span>
        <span className="min-w-0 break-all font-mono">{b.repository}</span>
        <span className="font-mono" title={b.base}>{`base ${b.base.slice(0, 12)}`}</span>
        <span className="font-mono" title={b.commit}>{`commit ${b.commit.slice(0, 12)}`}</span>
      </p>
    );
  }
  if (step.inputs.reviewOf) {
    return (
      <p className="text-xs text-muted-foreground" data-plan-pending-input="true">
        {`Input binding: ${step.inputs.reviewOf} (unbound)`}
      </p>
    );
  }
  return null;
}

function StepConditions({ step }: { step: TaskPlanStep }) {
  const entries = Object.entries(step.requires);
  if (entries.length === 0) return null;
  return (
    <ul className="flex flex-col gap-0.5 text-xs text-muted-foreground" data-plan-conditions="true">
      {entries.map(([condition, allowed]) => {
        const depKey = condition.endsWith(".verdict") ? condition.slice(0, -".verdict".length) : condition;
        const observed = step.observedVerdicts?.[depKey];
        const satisfied = observed !== undefined && allowed.includes(observed);
        return (
          <li
            className="flex flex-wrap items-center gap-x-2 gap-y-0.5"
            data-plan-condition={condition}
            data-condition-observed={observed ?? "pending"}
            key={condition}
          >
            <span className="font-mono text-foreground">{condition}</span>
            <span>{`allowed: ${allowed.join(", ")}`}</span>
            <span className={satisfied ? "text-foreground" : observed ? "font-medium text-destructive" : ""}>
              {`observed: ${observed ?? "pending"}`}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

export function PlanView({
  plan,
  currentTaskId,
  headingId,
  onOpenTask,
  onOpenBlueprint,
}: {
  plan: TaskPlan;
  currentTaskId: string;
  headingId: string;
  onOpenTask?: (taskId: string) => void;
  onOpenBlueprint?: (blueprintId: string, revision?: string) => void;
}) {
  const stepByKey = new Map(plan.steps.map((step) => [step.key, step]));
  return (
    <section
      aria-labelledby={headingId}
      className="flex flex-col gap-2 border-t pt-2"
      data-plan-id={plan.planId}
      data-plan-view="true"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold outline-none" id={headingId} tabIndex={-1}>
          Plan
        </h3>
        <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
          <span data-plan-board="true">{`Board: ${plan.board}`}</span>
          <span aria-hidden="true">·</span>
          <span>{`${plan.steps.length} steps`}</span>
          {plan.stepKey ? (
            <>
              <span aria-hidden="true">·</span>
              <span className="font-mono" data-plan-current-key="true">{`Step ${plan.stepKey}`}</span>
            </>
          ) : null}
        </p>
      </div>
      <ol className="flex flex-col gap-2" data-plan-steps="true">
        {plan.steps.map((step) => {
          const isCurrent = step.taskId === currentTaskId;
          const bpHref = capabilitiesLink(step.blueprint, step.blueprintRevision);
          const gateTone = step.gateState === "blocked_condition" || step.gateState === "blocked_dependency"
            ? "border-destructive/50 text-destructive"
            : "border-border text-muted-foreground";
          return (
            <li
              aria-current={isCurrent ? "step" : undefined}
              className={`flex min-w-0 flex-col gap-1.5 rounded-md border bg-background px-2.5 py-2 ${
                isCurrent ? "border-primary/60" : ""
              }`}
              data-current-step={isCurrent ? "true" : undefined}
              data-gate-state={step.gateState}
              data-plan-step={step.key}
              key={step.key}
            >
              <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <a
                    className={`${LINK_CLASS} font-mono text-sm`}
                    data-plan-step-link={step.key}
                    href={taskLink("", step.taskId)}
                    onClick={(event) => {
                      if (onOpenTask && isPlainLeftClick(event)) {
                        event.preventDefault();
                        onOpenTask(step.taskId);
                      }
                    }}
                  >
                    {step.key}
                  </a>
                  {isCurrent ? (
                    <span className="rounded-full border border-primary/40 bg-primary/10 px-1.5 py-0.5 text-[11px] font-medium text-foreground">
                      Current
                    </span>
                  ) : null}
                  {bpHref ? (
                    <a
                      className={`${LINK_CLASS} text-xs`}
                      data-plan-step-blueprint={step.blueprint}
                      href={bpHref}
                      onClick={(event) => {
                        if (onOpenBlueprint && isPlainLeftClick(event)) {
                          event.preventDefault();
                          onOpenBlueprint(step.blueprint, step.blueprintRevision);
                        }
                      }}
                    >
                      {step.blueprint}
                    </a>
                  ) : (
                    <span className="text-xs text-muted-foreground">{step.blueprint}</span>
                  )}
                  {step.reviewVerdict ? (
                    <span
                      className="rounded border px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                      data-plan-step-verdict={step.reviewVerdict}
                    >
                      {`verdict: ${step.reviewVerdict}`}
                    </span>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span className="rounded-full border px-1.5 py-0.5 font-medium text-foreground">
                    {TASK_STATUS_LABEL[step.status]}
                  </span>
                  <span className={`rounded-full border px-1.5 py-0.5 ${gateTone}`}>
                    {GATE_STATE_LABEL[step.gateState]}
                  </span>
                </div>
              </div>
              <StepEdges onOpenTask={onOpenTask} step={step} stepByKey={stepByKey} />
              <StepBinding step={step} />
              <StepConditions step={step} />
              {step.gateReason ? (
                <div
                  className="rounded border border-destructive/40 bg-muted/40 px-2 py-1.5 text-xs"
                  data-gate-reason={step.gateReason.code}
                >
                  <p className="font-medium text-foreground">
                    {`Cannot proceed (${step.gateReason.code}): ${step.gateReason.message}`}
                  </p>
                  {step.gateReason.blockingKeys && step.gateReason.blockingKeys.length > 0 ? (
                    <p className="text-muted-foreground">
                      {`Blocking step(s): ${step.gateReason.blockingKeys.join(", ")}`}
                    </p>
                  ) : null}
                </div>
              ) : null}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
