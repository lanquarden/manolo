// Domain types and validators for the Tasks projections the relay already serves.
//
// Fields come from the Task list, detail, expanded transcript and response routes.
// The relay validates and bounds its own payload (`src/relay.mjs`), so these parsers are the second line: a row that does
// not survive them is dropped rather than rendered, and a payload that is not the documented shape at all is an error the
// panel can show. That is the same posture the legacy workspace takes (`taskSummary` throws on an unexpected row), except
// that one bad row does not take the rest of the list down with it.

import type { ContextWindow, Live, TokenUsage, Tool, ToolDiagnostic, TurnUsageStep } from "@/features/chat/api";
import { parseRefusalFacts, type RefusalFacts } from "../../lib/refusal.ts";

import { parseExecutionEvidence, type ExecutionEvidence } from "./evidence.ts";

export const TASK_ID = /^[0-9a-f]{32}$/;

export const TASK_STATUSES = ["queued", "running", "waiting", "done", "failed", "cancelled"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_STATUS_LABEL: Record<TaskStatus, string> = {
  queued: "Queued",
  running: "Running",
  waiting: "Waiting",
  done: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
};

export const TASK_TERMINAL: ReadonlySet<TaskStatus> = new Set(["done", "failed", "cancelled"]);

export type TaskBlueprint = {
  id: string;
  // The row's resolved revision. For a pinned create it is the sealed snapshot's own digest, which also covers the
  // resolved profile values; a legacy text Blueprint keeps its catalog revision here.
  revision?: string;
  // The catalog revision a pin asked for, recorded in the sealed snapshot only when the create named one. A detail read
  // reports it beside the resolved revision; a list row does not carry it, and an unpinned or legacy Task has none.
  catalogRevision?: string;
};
export type TaskProfile = { id: string; model: string; thinkingLevel?: string };

// The row-level inbox summary a list carries, and the full item a detail carries. Both name the item by its title: the body
// is a read of its own, made only while the item is on screen (`features/inbox/inbox-body.tsx`).
export type TaskInboxSummary = { id: string; kind: string; title: string; status: string };

export const TASK_HOLD_CODES = [
  "repeated_refusal_hold",
  "unexpected_stop_hold",
  "context_overflow_hold",
] as const;
export type TaskHoldCode = (typeof TASK_HOLD_CODES)[number];

export const TASK_PERMITTED_ACTIONS = ["release_hold", "cancel"] as const;
export type TaskPermittedAction = (typeof TASK_PERMITTED_ACTIONS)[number];

export type TaskHold = {
  epoch?: number;
  code: TaskHoldCode;
  reason: string;
  at?: string;
  failureClass?: string;
  attempts?: number;
};

export type TaskSummary = {
  id: string;
  title: string;
  status: TaskStatus;
  scheduled: boolean;
  notBefore?: string;
  createdAt?: string;
  updatedAt?: string;
  blueprint?: TaskBlueprint;
  profile?: TaskProfile;
  originTurnId?: string;
  executionId?: string;
  outcome?: string;
  failure?: string;
  // The newest progress note, as a list row carries it. A detail replaces this field with the full note array.
  progress?: string;
  blocked?: string;
  hold?: TaskHold;
  inboxItem?: TaskInboxSummary;
  abortPending?: boolean;
  stopConfirmedAt?: string;
  // The row's place in the tree, as the ledger projects it from its own lineage columns. Every field is optional and
  // present only when the ledger verified it: `parentTaskId` names a parent Task in this scope, and its absence is unknown
  // lineage rather than a claim that the Task is a root.
  parentTaskId?: string;
  parentTaskTitle?: string;
  // The *pinned* Blueprint snapshot's flag - the same one that decides who may create a child - never a capability list.
  isOrchestrator?: boolean;
  // Direct children in this scope (`active` = queued, running or waiting). A known zero travels for an orchestrator.
  childCount?: number;
  activeChildCount?: number;
  // Why an eligible Task is not being admitted right now, and what would release it, as the worker derived it from the
  // admission policy it actually applies (issue #99). It is absent - never defaulted - when the row holds a slot, is
  // blocked on something the owner must read, is scheduled for a later time, or when the worker configured no capacity.
  waiting?: TaskWaiting;
};

// The closed set a waiting note can name. `capacity` is the worker's total bound, `profile` is the row's own model-profile
// bucket, and `retry` is only the row's next admission horizon (a refusal that has since been cleared leaves that behind,
// so it claims nothing about the bound).
export type TaskWaitingReason = "capacity" | "profile" | "retry";
export type TaskWaiting = {
  reason: TaskWaitingReason;
  // The reservations the bound compares, and the bound itself. Present only when the worker sent both as counts; a note
  // that names a reason without them is still the reason, and is never given numbers it did not carry.
  used?: number;
  limit?: number;
  // The model-profile bucket that is full, for `profile`. It is a profile id the worker's own limits name, never a Task.
  profile?: string;
  // When this row's next admission attempt is due, when that horizon is still ahead of the read.
  retryAt?: string;
};

export type TaskItemStatus = "open" | "answered" | "declined" | "cancelled" | "fenced";
export type TaskItemKind = "question" | "report";

export type TaskItemChoice = {
  id: string;
  label: string;
  recommended?: boolean;
};

export type TaskItemDecision = {
  choiceId?: string;
  actor: string;
  actorKind: "human" | "agent";
  receiptId: string;
  offerRevision?: string;
  respondedAt?: string;
  executionId?: string;
};

export type TaskItem = {
  id: string;
  taskId?: string;
  kind: TaskItemKind;
  // The item's short heading, and the whole item when its body cannot be read. The body itself is never part of this
  // projection: it is a read of its own, made when the item is opened.
  title: string;
  status: TaskItemStatus;
  response?: string;
  respondedAt?: string;
  // When the ledger's own admission stamped this answer as delivered to the running child. It is the only field that proves
  // a resume actually happened: a claim is not a delivery, and the detail says so until this is present.
  deliveredAt?: string;
  createdAt?: string;
  choices?: TaskItemChoice[];
  offerRevision?: string;
  offerAuthor?: string;
  offerAudience?: string[];
  supersededBy?: string;
  decision?: TaskItemDecision;
};

export type ProgressNote = { note: string; at: string };

export const TASK_PLAN_GATE_STATES = [
  "ready",
  "waiting_dependencies",
  "blocked_dependency",
  "blocked_condition",
  "released",
  "terminal",
] as const;
export type TaskPlanGateState = (typeof TASK_PLAN_GATE_STATES)[number];

export type TaskPlanBoundHandoff = {
  sourceKey: string;
  sourceTaskId?: string;
  repository: string;
  base: string;
  commit: string;
  branch?: string;
  handoff?: string;
};

export type TaskPlanGateFailure = {
  targetKey: string;
  condition: string;
  code: string;
  observed: string;
  allowed?: string[];
};

export type TaskPlanGateReason = {
  code: string;
  message: string;
  blockingKeys?: string[];
  exceptionId?: string;
  failures?: TaskPlanGateFailure[];
  authority?: { merge: boolean; deploy: boolean };
};

export type TaskPlanStep = {
  key: string;
  taskId: string;
  status: TaskStatus;
  blueprint: string;
  catalogRevision?: string;
  blueprintRevision?: string;
  reviewVerdict?: string;
  needs: string[];
  inputs: { reviewOf?: string };
  boundHandoff?: TaskPlanBoundHandoff;
  requires: Record<string, string[]>;
  observedVerdicts?: Record<string, string>;
  gateState: TaskPlanGateState;
  gateReason?: TaskPlanGateReason;
};

export type TaskPlan = {
  planId: string;
  stepKey?: string;
  board: string;
  channel?: string;
  idempotencyKey?: string;
  createdAt?: string;
  updatedAt?: string;
  steps: TaskPlanStep[];
};

// Only local receipt codes cross the wire. Neither labels nor instructions come from Board.
export const dispatchNotes = {
  queued: ["Queued", "Waiting locally for a scheduler turn. No new approval is needed."],
  claiming: ["Claiming", "The worker is checking the claim. Wait for confirmation."],
  running: ["Running", "The worker recently observed the claim. Publication is not confirmed."],
  waiting: ["Waiting", "The Task is paused. Check for an open Inbox item."],
  held: ["Held", "Work is paused. Review the hold or Inbox item. Use only the actions offered here, not a manual Board unblock."],
  publishing: ["Publishing", "The Task finished locally. Wait for evidence of publication."],
  published: ["Published", "The worker confirmed publication. This is not a live Board check."],
  release_pending: ["Release pending", "The Task stopped locally. Wait for claim cleanup; cancellation cannot undo prior effects."],
  releasing: ["Releasing", "Release is not confirmed. Wait for evidence; do not release manually."],
  released: ["Released", "Claim cleanup is complete. This does not mean a result was published."],
  unknown: ["Unknown", "Claim evidence is stale or missing. Wait for reconciliation and reopen this Task. Do not resubmit."],
  unavailable: ["Unavailable", "The worker could not verify the outcome. Check service availability and reopen this Task after recovery. If uncertainty persists, inspect both records separately. Do not resubmit."],
  conflict: ["Conflict", "Access or assignment evidence no longer agrees. Ask the operator to compare this Task and Board independently. Do not clear the receipt, unblock or start a replacement."],
  unblock_unknown: ["Unblock uncertain", "An unblock was reserved but not confirmed. The worker will not resend it. Inspect the Task and Board independently. Do not unblock manually, clear the receipt or start a replacement."],
} as const;

export type TaskDetail = Omit<TaskSummary, "progress"> & {
  boardDispatch?: keyof typeof dispatchNotes;
  input: string;
  items: TaskItem[];
  activeItem?: TaskItem;
  progress: ProgressNote[];
  permittedActions?: TaskPermittedAction[];
  live?: Live;
  plan?: TaskPlan;
};

export type TranscriptEntry = { role: "user" | "assistant"; text: string };

export type TaskList = {
  active: TaskSummary[];
  history: TaskSummary[];
  cursor?: string;
  blueprints: string[];
};

// The receipt `POST /api/tasks/{id}/inbox/{item}/respond` returns: the ledger's own record of what the response did.
export type TaskRespondReceipt = {
  itemId: string;
  taskId: string;
  status: "answered" | "declined";
  taskStatus?: string;
  receiptId?: string;
  offerRevision?: string;
  choiceId?: string;
  actor?: string;
  actorKind?: "human" | "agent";
  respondedAt?: string;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nonEmptyText = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

const historicalText = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

export function parseTask(raw: unknown): TaskSummary | undefined {
  if (!isObject(raw)) return undefined;
  const id = typeof raw.id === "string" && TASK_ID.test(raw.id) ? raw.id : undefined;
  const status =
    typeof raw.status === "string" && (TASK_STATUSES as readonly string[]).includes(raw.status)
      ? (raw.status as TaskStatus)
      : undefined;
  if (!id || !status) return undefined;
  const requestedRevision = isObject(raw.blueprint) ? nonEmptyText(raw.blueprint.catalogRevision) : undefined;
  const blueprint =
    isObject(raw.blueprint) && typeof raw.blueprint.id === "string"
      ? {
          id: raw.blueprint.id,
          revision: nonEmptyText(raw.blueprint.revision),
          // Only the detail route sends this, and only for a create that named a catalog revision: absent means the Task
          // never recorded one, never "the same as the resolved revision".
          ...(requestedRevision && { catalogRevision: requestedRevision }),
        }
      : undefined;
  const profile =
    isObject(raw.profile) && typeof raw.profile.id === "string" && typeof raw.profile.model === "string"
      ? {
          id: raw.profile.id,
          model: raw.profile.model,
          thinkingLevel: nonEmptyText(raw.profile.thinkingLevel),
        }
      : undefined;
  const inboxItem =
    isObject(raw.inboxItem) && typeof raw.inboxItem.id === "string" && TASK_ID.test(raw.inboxItem.id)
      ? {
          id: raw.inboxItem.id,
          kind: typeof raw.inboxItem.kind === "string" ? raw.inboxItem.kind : "",
          title: typeof raw.inboxItem.title === "string" ? raw.inboxItem.title : "",
          status: typeof raw.inboxItem.status === "string" ? raw.inboxItem.status : "",
        }
      : undefined;
  // A parent is named only by a well-formed Task id. A title without an id is not a parent, and an id without a title is a
  // verified edge this row cannot label - both are kept as they are rather than repaired into a link.
  const parentTaskId =
    typeof raw.parentTaskId === "string" && TASK_ID.test(raw.parentTaskId) ? raw.parentTaskId : undefined;
  const childCount = isCount(raw.childCount) ? raw.childCount : undefined;
  const activeChildCount =
    childCount !== undefined && isCount(raw.activeChildCount) && raw.activeChildCount <= childCount
      ? raw.activeChildCount
      : undefined;
  const waiting = parseWaiting(raw.waiting);
  const parsedHold = status === "waiting" ? parseTaskHold(raw.hold) : { ok: true as const, value: undefined };
  const hold = parsedHold.ok ? parsedHold.value : undefined;
  const executionId = typeof raw.executionId === "string" && TASK_ID.test(raw.executionId) ? raw.executionId : undefined;
  return {
    id,
    title: nonEmptyText(raw.title)?.trim() ? (raw.title as string) : "Untitled task",
    status,
    scheduled: raw.scheduled === true,
    notBefore: historicalText(raw.notBefore),
    createdAt: historicalText(raw.createdAt),
    updatedAt: historicalText(raw.updatedAt),
    blueprint,
    profile,
    originTurnId: historicalText(raw.originTurnId),
    ...(executionId !== undefined && { executionId }),
    outcome: historicalText(raw.outcome),
    failure: historicalText(raw.failure),
    progress: historicalText(raw.progress),
    blocked: nonEmptyText(raw.blocked),
    ...(hold && { hold }),
    inboxItem,
    abortPending: raw.abortPending === true,
    stopConfirmedAt: historicalText(raw.stopConfirmedAt),
    ...(parentTaskId && {
      parentTaskId,
      parentTaskTitle: nonEmptyText(raw.parentTaskTitle),
    }),
    ...(raw.isOrchestrator === true && { isOrchestrator: true }),
    ...(childCount !== undefined && {
      childCount,
      ...(activeChildCount !== undefined && { activeChildCount }),
    }),
    ...(waiting && { waiting }),
  };
}

const CHOICE_ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

export function parseTaskItemChoices(raw: unknown): TaskItemChoice[] | undefined {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > 3) return undefined;
  const seen = new Set<string>();
  const choices: TaskItemChoice[] = [];
  let recommendedCount = 0;
  for (const entry of raw) {
    if (!isObject(entry) || typeof entry.id !== "string" || !CHOICE_ID.test(entry.id) || seen.has(entry.id)) {
      return undefined;
    }
    if (typeof entry.label !== "string" || entry.label.trim().length === 0) return undefined;
    seen.add(entry.id);
    const recommended = entry.recommended === true;
    if (recommended) recommendedCount += 1;
    choices.push({ id: entry.id, label: entry.label, ...(recommended && { recommended: true }) });
  }
  return recommendedCount === 1 ? choices : undefined;
}

export function parseTaskItemDecision(raw: unknown): TaskItemDecision | undefined {
  if (!isObject(raw)) return undefined;
  const receiptId = nonEmptyText(raw.receiptId);
  const actor = nonEmptyText(raw.actor);
  const actorKind = raw.actorKind === "human" || raw.actorKind === "agent" ? raw.actorKind : undefined;
  if (!receiptId || !actor || !actorKind) return undefined;
  const choiceId = typeof raw.choiceId === "string" && CHOICE_ID.test(raw.choiceId) ? raw.choiceId : undefined;
  if (raw.choiceId !== undefined && choiceId === undefined) return undefined;
  const offerRevision =
    typeof raw.offerRevision === "string" && SHA256_HEX.test(raw.offerRevision) ? raw.offerRevision : undefined;
  const respondedAt = nonEmptyText(raw.respondedAt);
  const executionId = typeof raw.executionId === "string" && TASK_ID.test(raw.executionId) ? raw.executionId : undefined;
  return {
    ...(choiceId !== undefined && { choiceId }),
    actor,
    actorKind,
    receiptId,
    ...(offerRevision !== undefined && { offerRevision }),
    ...(respondedAt !== undefined && { respondedAt }),
    ...(executionId !== undefined && { executionId }),
  };
}

export function parseTaskItemOfferAudience(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 16) return undefined;
  const members = raw.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
  return members.length === raw.length ? members : undefined;
}

export function parseTaskItem(raw: unknown): TaskItem | undefined {
  if (!isObject(raw)) return undefined;
  const id = typeof raw.id === "string" && TASK_ID.test(raw.id) ? raw.id : undefined;
  const kind =
    raw.kind === "question" || raw.kind === "report" ? raw.kind : undefined;
  const status =
    raw.status === "open" ||
    raw.status === "answered" ||
    raw.status === "declined" ||
    raw.status === "cancelled" ||
    raw.status === "fenced"
      ? raw.status
      : undefined;
  if (!id || !kind || !status || typeof raw.title !== "string" || raw.title.trim().length === 0) return undefined;
  const choices = parseTaskItemChoices(raw.choices);
  const offerRevision =
    typeof raw.offerRevision === "string" && SHA256_HEX.test(raw.offerRevision) ? raw.offerRevision : undefined;
  const offerAuthor = nonEmptyText(raw.offerAuthor);
  const offerAudience = parseTaskItemOfferAudience(raw.offerAudience);
  const supersededBy = nonEmptyText(raw.supersededBy);
  const decision = parseTaskItemDecision(raw.decision);
  return {
    id,
    taskId:
      typeof raw.taskId === "string" && TASK_ID.test(raw.taskId) ? raw.taskId : undefined,
    kind,
    title: raw.title,
    status,
    response: historicalText(raw.response),
    respondedAt: historicalText(raw.respondedAt),
    deliveredAt: historicalText(raw.deliveredAt),
    createdAt: historicalText(raw.createdAt),
    ...(choices && { choices }),
    ...(offerRevision && { offerRevision }),
    ...(offerAuthor && { offerAuthor }),
    ...(offerAudience && { offerAudience }),
    ...(supersededBy && { supersededBy }),
    ...(decision && { decision }),
  };
}

export function parseTaskList(payload: unknown): TaskList {
  if (!isObject(payload) || !Array.isArray(payload.active) || !Array.isArray(payload.history)) {
    throw new Error("Unexpected task list");
  }
  const blueprints = Array.isArray(payload.blueprints)
    ? payload.blueprints.filter((name): name is string => typeof name === "string")
    : [];
  return {
    active: payload.active.map(parseTask).filter((task): task is TaskSummary => task !== undefined),
    history: payload.history
      .map(parseTask)
      .filter((task): task is TaskSummary => task !== undefined),
    cursor:
      typeof payload.historyCursor === "string" && /^[0-9]{1,16}$/.test(payload.historyCursor)
        ? payload.historyCursor
        : undefined,
    blueprints,
  };
}

export function parseTaskDetail(payload: unknown): { task: TaskDetail; transcript: TranscriptEntry[] } {
  if (!isObject(payload)) throw new Error("Unexpected task detail");
  const base = parseTask(payload.task);
  if (!base) throw new Error("Unexpected task detail");
  const items = Array.isArray((payload.task as Record<string, unknown>).items)
    ? ((payload.task as Record<string, unknown>).items as unknown[])
        .map(parseTaskItem)
        .filter((item): item is TaskItem => item !== undefined)
    : [];
  const activeItem = parseTaskItem((payload.task as Record<string, unknown>).activeItem);
  const progress = Array.isArray((payload.task as Record<string, unknown>).progress)
    ? ((payload.task as Record<string, unknown>).progress as unknown[]).flatMap((note) =>
        isObject(note) && typeof note.note === "string" && typeof note.at === "string"
          ? [{ note: note.note, at: note.at }]
          : []
      )
    : [];
  const transcript = Array.isArray(payload.transcript)
    ? payload.transcript.flatMap((entry): TranscriptEntry[] =>
        isObject(entry) &&
        (entry.role === "user" || entry.role === "assistant") &&
        typeof entry.text === "string"
          ? [{ role: entry.role, text: entry.text }]
          : []
      )
    : [];
  const live = base.status === "running" ? parseTaskLive(payload.live) : undefined;
  const parsedActions = parsePermittedActions((payload.task as Record<string, unknown>).permittedActions);
  const permittedActions = base.status === "waiting" && base.hold && parsedActions.ok
    ? parsedActions.value
    : undefined;
  const plan = parseTaskPlan((payload.task as Record<string, unknown>).plan);
  const state = (payload.task as Record<string, unknown>).boardDispatch;
  const boardDispatch = typeof state === "string" && Object.prototype.hasOwnProperty.call(dispatchNotes, state)
    ? state as keyof typeof dispatchNotes : undefined;
  // The list's newest-note string is replaced by the full note array; `taskMetaLines` reads either shape safely.
  return {
    task: {
      ...base,
      input: typeof (payload.task as Record<string, unknown>).input === "string"
        ? ((payload.task as Record<string, unknown>).input as string)
        : "",
      items,
      activeItem,
      progress,
      ...(permittedActions && permittedActions.length > 0 && { permittedActions }),
      ...(live && { live }),
      ...(boardDispatch && { boardDispatch }),
      ...(plan && { plan }),
    },
    transcript,
  };
}

const PLAN_STEP_KEY = /^[a-z][a-z0-9_-]{0,63}$/;
const PLAN_BLUEPRINT_ID = /^[a-z][a-z0-9-]{0,31}$/;
const PLAN_COMMIT = /^[0-9a-f]{40,64}$/;

export function parseTaskPlan(raw: unknown): TaskPlan | undefined {
  if (!isObject(raw)) return undefined;
  const planId = nonEmptyText(raw.planId);
  const board = nonEmptyText(raw.board);
  if (!planId || !board || !Array.isArray(raw.steps) || raw.steps.length === 0) return undefined;
  const stepKey = typeof raw.stepKey === "string" && PLAN_STEP_KEY.test(raw.stepKey) ? raw.stepKey : undefined;
  if (raw.stepKey !== undefined && !stepKey) return undefined;

  const steps: TaskPlanStep[] = [];
  for (const entry of raw.steps) {
    if (!isObject(entry)) return undefined;
    const key = typeof entry.key === "string" && PLAN_STEP_KEY.test(entry.key) ? entry.key : undefined;
    const taskId = typeof entry.taskId === "string" && TASK_ID.test(entry.taskId) ? entry.taskId : undefined;
    const status = typeof entry.status === "string" && (TASK_STATUSES as readonly string[]).includes(entry.status)
      ? (entry.status as TaskStatus)
      : undefined;
    const blueprint = typeof entry.blueprint === "string" && PLAN_BLUEPRINT_ID.test(entry.blueprint)
      ? entry.blueprint
      : undefined;
    const gateState = typeof entry.gateState === "string" && (TASK_PLAN_GATE_STATES as readonly string[]).includes(entry.gateState)
      ? (entry.gateState as TaskPlanGateState)
      : undefined;
    if (!key || !taskId || !status || !blueprint || !gateState) return undefined;

    const needs = Array.isArray(entry.needs)
      ? entry.needs.filter((dep): dep is string => typeof dep === "string" && PLAN_STEP_KEY.test(dep))
      : [];
    const inputs: { reviewOf?: string } = {};
    if (isObject(entry.inputs) && typeof entry.inputs.reviewOf === "string" && entry.inputs.reviewOf.length > 0) {
      inputs.reviewOf = entry.inputs.reviewOf;
    }

    let boundHandoff: TaskPlanBoundHandoff | undefined;
    if (isObject(entry.boundHandoff)) {
      const b = entry.boundHandoff;
      if (
        typeof b.sourceKey === "string" && PLAN_STEP_KEY.test(b.sourceKey) &&
        typeof b.repository === "string" && b.repository.length > 0 &&
        typeof b.base === "string" && PLAN_COMMIT.test(b.base) &&
        typeof b.commit === "string" && PLAN_COMMIT.test(b.commit)
      ) {
        boundHandoff = {
          sourceKey: b.sourceKey,
          ...(typeof b.sourceTaskId === "string" && TASK_ID.test(b.sourceTaskId) && { sourceTaskId: b.sourceTaskId }),
          repository: b.repository,
          base: b.base,
          commit: b.commit,
          ...(typeof b.branch === "string" && b.branch.length > 0 && { branch: b.branch }),
          ...(typeof b.handoff === "string" && b.handoff.length > 0 && { handoff: b.handoff }),
        };
      }
    }

    const requires: Record<string, string[]> = {};
    if (isObject(entry.requires)) {
      for (const [condKey, allowed] of Object.entries(entry.requires)) {
        if (!Array.isArray(allowed)) continue;
        const list = allowed.filter((v): v is string => typeof v === "string" && v.length > 0);
        if (list.length > 0) requires[condKey] = list;
      }
    }

    let observedVerdicts: Record<string, string> | undefined;
    if (isObject(entry.observedVerdicts)) {
      const map: Record<string, string> = {};
      for (const [depKey, v] of Object.entries(entry.observedVerdicts)) {
        if (PLAN_STEP_KEY.test(depKey) && typeof v === "string" && v.length > 0) map[depKey] = v;
      }
      if (Object.keys(map).length > 0) observedVerdicts = map;
    }

    let gateReason: TaskPlanGateReason | undefined;
    if (isObject(entry.gateReason)) {
      const code = nonEmptyText(entry.gateReason.code);
      const message = nonEmptyText(entry.gateReason.message);
      if (code && message) {
        const blockingKeys = Array.isArray(entry.gateReason.blockingKeys)
          ? entry.gateReason.blockingKeys.filter((k): k is string => typeof k === "string" && PLAN_STEP_KEY.test(k))
          : undefined;
        const failures = Array.isArray(entry.gateReason.failures)
          ? entry.gateReason.failures.flatMap((f): TaskPlanGateFailure[] => {
              if (!isObject(f)) return [];
              const targetKey = nonEmptyText(f.targetKey);
              const condition = nonEmptyText(f.condition);
              const fCode = nonEmptyText(f.code);
              const observed = nonEmptyText(f.observed);
              if (!targetKey || !condition || !fCode || !observed) return [];
              const allowed = Array.isArray(f.allowed)
                ? f.allowed.filter((v): v is string => typeof v === "string" && v.length > 0)
                : undefined;
              return [{ targetKey, condition, code: fCode, observed, ...(allowed && allowed.length > 0 && { allowed }) }];
            })
          : undefined;
        gateReason = {
          code,
          message,
          ...(blockingKeys && blockingKeys.length > 0 && { blockingKeys }),
          ...(nonEmptyText(entry.gateReason.exceptionId) && { exceptionId: entry.gateReason.exceptionId as string }),
          ...(failures && failures.length > 0 && { failures }),
          ...(isObject(entry.gateReason.authority) && { authority: { merge: false, deploy: false } }),
        };
      }
    }

    steps.push({
      key,
      taskId,
      status,
      blueprint,
      ...(typeof entry.catalogRevision === "string" && SHA256_HEX.test(entry.catalogRevision) && {
        catalogRevision: entry.catalogRevision,
      }),
      ...(typeof entry.blueprintRevision === "string" && SHA256_HEX.test(entry.blueprintRevision) && {
        blueprintRevision: entry.blueprintRevision,
      }),
      ...(nonEmptyText(entry.reviewVerdict) && { reviewVerdict: entry.reviewVerdict as string }),
      needs,
      inputs,
      ...(boundHandoff && { boundHandoff }),
      requires,
      ...(observedVerdicts && { observedVerdicts }),
      gateState,
      ...(gateReason && { gateReason }),
    });
  }

  return {
    planId,
    ...(stepKey && { stepKey }),
    board,
    ...(nonEmptyText(raw.channel) && { channel: raw.channel as string }),
    ...(nonEmptyText(raw.idempotencyKey) && { idempotencyKey: raw.idempotencyKey as string }),
    ...(nonEmptyText(raw.createdAt) && { createdAt: raw.createdAt as string }),
    ...(nonEmptyText(raw.updatedAt) && { updatedAt: raw.updatedAt as string }),
    steps,
  };
}

type TaskExecutionImage = { mimeType: string; entryId: number; index: number };

export type TaskExecutionTool = {
  name: string;
  status: "ok" | "error" | "pending";
  args?: string;
  output?: string;
  diff?: string;
  durationMs?: number;
  diagnostics: ToolDiagnostic[];
  images: TaskExecutionImage[];
  // A refused call's retained facts. Present only when the worker projected a whole `src/refusals.mjs` contract and the
  // relay forwarded it: a refusal that does not survive `parseRefusalFacts` is dropped, and the row is then the failed call
  // it always was, never a partial refusal.
  refusal?: RefusalFacts;
};

export type TaskExecutionEntry = {
  entryId?: number;
  role: TranscriptEntry["role"] | "event";
  text: string;
  tools: TaskExecutionTool[];
  step?: TurnUsageStep;
};

type TaskExecution = {
  entries: TaskExecutionEntry[];
  truncated: boolean;
  usage?: TokenUsage;
  context?: ContextWindow;
  model?: string;
  thinkingLevel?: string;
  // #104's read-only health half of the same authorized execution read. Absent on a worker that predates it or on a
  // projection the relay refused; `unavailable` when the worker could not project it. The pane states which, so a missing
  // field is never drawn as health.
  health?: ExecutionHealth;
  evidence?: ExecutionEvidence;
};

// One issue the detector or this read reports about the *evidence*, not about the execution's state. `page-truncated` and
// `foreign-execution` describe the read itself: only the newest page was retained, or an entry named another conversation.
export type ExecutionHealthIssue =
  | "declared-partial"
  | "missing-results"
  | "orphan-results"
  | "unreadable"
  | "page-truncated"
  | "foreign-execution";

export type ExecutionHealthCandidate = {
  tool: string;
  outcome: "failed" | "ok";
  streak: number;
  threshold: number;
  firstEntryId: number;
  crossingEntryId: number;
  history: "complete" | "incomplete";
};

export type ExecutionHealthPendingTool = {
  tool: string;
  waitingMs?: number;
  status: "observed" | "hung" | "unknown";
  thresholdMs?: number;
};

export type ExecutionHealthFinding = {
  kind: "slow-inference" | "hung-tool" | "whole-turn-backstop";
  thresholdMs: number;
};

export type ExecutionHealth =
  | { status: "unavailable" }
  | {
      status: "observed" | "attention" | "incomplete";
      // The caller's own observation instant. A pending wait is measured against it, so the pane shows it as an as-of time
      // rather than as "now".
      observedAt?: number;
      entries: number;
      operations: number;
      firstEntryId?: number;
      lastEntryId?: number;
      // Pi's own last committed model or tool timestamp, not the read clock.
      lastEvidenceAt?: number;
      history: { complete: boolean; issues: ExecutionHealthIssue[]; truncated: boolean; foreignEntries: boolean };
      repetition: {
        failureThreshold: number;
        successThreshold: number;
        totalCandidates: number;
        candidates: ExecutionHealthCandidate[];
      };
      timing: {
        inference: {
          requests: number;
          known: number;
          unknown: number;
          totalMs: number;
          longestMs?: number;
          slowRequests: number;
          thresholdMs: number;
        };
        tools: {
          completed: number;
          known: number;
          unknown: number;
          totalMs: number;
          wallMs: number;
          overlapMs: number;
          overlapping: boolean;
        };
        pending: ExecutionHealthPendingTool[];
        pendingTotal: number;
        // `open: null` is a read that did not retain the turn's own user message, so it cannot say whether the turn
        // finished. It is not `false`: an absent boundary is unknown, not closed.
        turn: {
          open: boolean | null;
          elapsedMs?: number;
          lastEvidenceAt?: number;
          backstop: boolean;
          thresholdMs: number;
        };
        findings: ExecutionHealthFinding[];
        findingTotal: number;
        hungToolMs: number;
      };
      hold?: TaskHold;
      permittedActions?: TaskPermittedAction[];
    };

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function parseTaskHold(raw: unknown): { ok: true; value: TaskHold | undefined } | { ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!isObject(raw)) return { ok: false };
  const code =
    typeof raw.code === "string" && (TASK_HOLD_CODES as readonly string[]).includes(raw.code)
      ? (raw.code as TaskHoldCode)
      : undefined;
  const reason = nonEmptyText(raw.reason);
  if (!code || !reason) return { ok: false };
  if (raw.at !== undefined && (typeof raw.at !== "string" || Number.isNaN(Date.parse(raw.at)))) {
    return { ok: false };
  }
  if (raw.failureClass !== undefined && typeof raw.failureClass !== "string") {
    return { ok: false };
  }
  if (raw.attempts !== undefined && !isCount(raw.attempts)) {
    return { ok: false };
  }
  const at = typeof raw.at === "string" && raw.at.length > 0 ? raw.at : undefined;
  const failureClass = typeof raw.failureClass === "string" && raw.failureClass.length > 0 ? raw.failureClass : undefined;
  const attempts = raw.attempts !== undefined ? (raw.attempts as number) : undefined;
  return {
    ok: true,
    value: {
      code,
      reason,
      ...(at !== undefined && { at }),
      ...(failureClass !== undefined && { failureClass }),
      ...(attempts !== undefined && { attempts }),
      ...(isCount(raw.epoch) && { epoch: raw.epoch }),
    },
  };
}

function parsePermittedActions(raw: unknown): { ok: true; value: TaskPermittedAction[] | undefined } | { ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!Array.isArray(raw) || raw.length > TASK_PERMITTED_ACTIONS.length) return { ok: false };
  const seen = new Set<TaskPermittedAction>();
  for (const item of raw) {
    if (typeof item !== "string" || !(TASK_PERMITTED_ACTIONS as readonly string[]).includes(item)) {
      return { ok: false };
    }
    seen.add(item as TaskPermittedAction);
  }
  return { ok: true, value: [...seen] };
}

const WAITING_REASONS: readonly TaskWaitingReason[] = ["capacity", "profile", "retry"];
const WAITING_PROFILE = /^[a-z][a-z0-9-]{0,31}$/;

// The waiting note, as the second line of defence: forwarded only as a complete note. An unknown reason, a `capacity` or
// `profile` note without both counts (or, for a profile, without its bucket), and a `retry` note whose time does not parse
// are each dropped whole - because the reason *is* the claim those fields make, and a note this module cannot word would
// otherwise become an explanation nobody wrote. A row with no note keeps none.
function parseWaiting(raw: unknown): TaskWaiting | undefined {
  if (!isObject(raw)) return undefined;
  const reason =
    typeof raw.reason === "string" && (WAITING_REASONS as readonly string[]).includes(raw.reason)
      ? (raw.reason as TaskWaitingReason)
      : undefined;
  if (!reason) return undefined;
  const used = isCount(raw.used) ? raw.used : undefined;
  const limit = isCount(raw.limit) && raw.limit >= 1 ? raw.limit : undefined;
  const profile =
    typeof raw.profile === "string" && WAITING_PROFILE.test(raw.profile) ? raw.profile : undefined;
  const retryAt =
    typeof raw.retryAt === "string" && raw.retryAt.length <= 40 && !Number.isNaN(Date.parse(raw.retryAt))
      ? raw.retryAt
      : undefined;
  if (reason === "capacity") {
    return used !== undefined && limit !== undefined
      ? { reason, used, limit, ...(retryAt !== undefined && { retryAt }) }
      : undefined;
  }
  if (reason === "profile") {
    return used !== undefined && limit !== undefined && profile !== undefined
      ? { reason, used, limit, profile, ...(retryAt !== undefined && { retryAt }) }
      : undefined;
  }
  return retryAt === undefined ? undefined : { reason, retryAt };
}

function parseTaskLive(raw: unknown): Live | undefined {
  if (!isObject(raw)) return undefined;
  const tools = Array.isArray(raw.tools) ? raw.tools.flatMap((slot): Tool[] => {
    if (!isObject(slot) || typeof slot.name !== "string" ||
        typeof slot.status !== "string" || !["pending", "running", "sleeping", "waiting", "done", "ok", "error"].includes(slot.status)) return [];
    return [{
      name: slot.name,
      status: slot.status,
      args: typeof slot.args === "string" ? slot.args : undefined,
      output: typeof slot.output === "string" ? slot.output : undefined,
      diff: typeof slot.diff === "string" ? slot.diff : undefined,
      durationMs: isCount(slot.durationMs) ? slot.durationMs : undefined,
      startedAt: isCount(slot.startedAt) && slot.startedAt > 0 ? slot.startedAt : undefined,
      droppedLines: isCount(slot.droppedLines) ? slot.droppedLines : undefined,
      droppedBytes: isCount(slot.droppedBytes) ? slot.droppedBytes : undefined,
      diagnostics: parseToolDiagnostics(slot.diagnostics),
    }];
  }) : [];
  // A live projection is not only a tool round: between generations it can carry the streaming reasoning or text with no
  // tools at all. Those are the fields that let the Task detail show the same live line the Chat transcript shows. A retry is
  // one of them: the first generation of a Task can be rate-limited before it streams anything, and the line reads "Waiting"
  // from the provider's own sentence rather than "Running". Reading the same fields the relay forwards keeps the two parses of
  // one projection from disagreeing about what a Task is doing.
  const thinking = nonEmptyText(raw.thinking);
  const text = nonEmptyText(raw.text);
  const retry = nonEmptyText(raw.retry);
  return tools.length > 0 || thinking || text || retry
    ? {
        ...(tools.length > 0 && { tools }),
        ...(thinking && { thinking }),
        ...(text && { text }),
        ...(retry && { retry }),
        turns: isCount(raw.turns) ? raw.turns : undefined,
        attempt: isCount(raw.attempt) ? raw.attempt : undefined,
      }
    : undefined;
}

const HEALTH_SCHEMA = "manolo.execution-health-view/v1";
const HEALTH_STATUS = new Set(["observed", "attention", "incomplete", "unavailable"]);
const HEALTH_ISSUES = new Set<string>([
  "declared-partial", "missing-results", "orphan-results", "unreadable", "page-truncated", "foreign-execution",
]);
const HEALTH_FINDINGS = new Set<string>(["slow-inference", "hung-tool", "whole-turn-backstop"]);
const HEALTH_PENDING = new Set<string>(["observed", "hung", "unknown"]);

const healthCount = (value: unknown, positive = false): number | undefined =>
  isCount(value) && (!positive || value > 0) ? value : undefined;

// The largest instant a `Date` can represent. The pane formats a retained instant with `toISOString()`, which throws
// outside this range, so a value beyond it is unknown rather than a timestamp that takes the whole detail down while it
// renders. The worker and the relay bound it too; this is the third gate, on the value the browser actually draws.
const MAX_HEALTH_TIMESTAMP = 8_640_000_000_000_000;

// A retained entry ID. It is an identity, not a time: it may be any positive integer, and it is never formatted as a date.
const healthEntryId = (value: unknown): number | undefined =>
  value === null ? undefined : healthCount(value, true);

// A measured instant the pane may format: positive, an integer, and inside what a `Date` can represent.
const healthTimestamp = (value: unknown): number | undefined => {
  const moment = value === null ? undefined : healthCount(value, true);
  return moment !== undefined && moment <= MAX_HEALTH_TIMESTAMP ? moment : undefined;
};

// A measured duration. Zero is a real measurement - a tool that returned immediately - so it is kept apart from unknown.
const healthDuration = (value: unknown): number | undefined => healthCount(value);

function parseExecutionHealth(raw: unknown): ExecutionHealth | undefined {
  if (!isObject(raw) || raw.schema !== HEALTH_SCHEMA || !HEALTH_STATUS.has(raw.status as string)) return undefined;
  const status = raw.status as ExecutionHealth["status"];
  if (status === "unavailable") return { status };
  const { history, repetition, timing } = raw;
  if (!isObject(history) || typeof history.complete !== "boolean" || typeof history.truncated !== "boolean" ||
      typeof history.foreignEntries !== "boolean" || !Array.isArray(history.issues)) return undefined;
  const issues = history.issues.filter((issue): issue is ExecutionHealthIssue =>
    typeof issue === "string" && HEALTH_ISSUES.has(issue));
  if (issues.length !== history.issues.length) return undefined;
  if (!isObject(repetition) || !Array.isArray(repetition.candidates) ||
      !isObject(timing) || !isObject(timing.inference) || !isObject(timing.tools) || !isObject(timing.turn) ||
      !Array.isArray(timing.pending) || !Array.isArray(timing.findings)) return undefined;
  const entries = healthCount(raw.entries);
  const operations = healthCount(raw.operations);
  const firstEntryId = healthEntryId(raw.firstEntryId);
  const lastEntryId = healthEntryId(raw.lastEntryId);
  const lastEvidenceAt = healthTimestamp(raw.lastEvidenceAt);
  const observedAt = healthTimestamp(raw.observedAt);
  const failureThreshold = healthCount(repetition.failureThreshold, true);
  const successThreshold = healthCount(repetition.successThreshold, true);
  const totalCandidates = healthCount(repetition.totalCandidates);
  const candidates = repetition.candidates.flatMap((candidate): ExecutionHealthCandidate[] => {
    if (!isObject(candidate) || typeof candidate.tool !== "string" || candidate.tool.length === 0 ||
        !["failed", "ok"].includes(candidate.outcome as string) ||
        !["complete", "incomplete"].includes(candidate.history as string)) return [];
    const streak = healthCount(candidate.streak, true);
    const threshold = healthCount(candidate.threshold, true);
    const first = healthCount(candidate.firstEntryId, true);
    const crossing = healthCount(candidate.crossingEntryId, true);
    return streak !== undefined && threshold !== undefined && first !== undefined && crossing !== undefined
      ? [{ tool: candidate.tool, outcome: candidate.outcome as "failed" | "ok", streak, threshold,
          firstEntryId: first, crossingEntryId: crossing, history: candidate.history as "complete" | "incomplete" }]
      : [];
  });
  if (candidates.length !== repetition.candidates.length) return undefined;
  const pending = timing.pending.flatMap((call): ExecutionHealthPendingTool[] => {
    if (!isObject(call) || typeof call.tool !== "string" || call.tool.length === 0 ||
        !HEALTH_PENDING.has(call.status as string)) return [];
    const waitingMs = call.waitingMs === null ? undefined : healthCount(call.waitingMs);
    const thresholdMs = call.thresholdMs === undefined ? undefined : healthCount(call.thresholdMs, true);
    if (call.waitingMs !== null && waitingMs === undefined) return [];
    if (call.thresholdMs !== undefined && thresholdMs === undefined) return [];
    return [{ tool: call.tool, waitingMs, status: call.status as ExecutionHealthPendingTool["status"],
      ...(thresholdMs !== undefined && { thresholdMs }) }];
  });
  if (pending.length !== timing.pending.length) return undefined;
  const findings = timing.findings.flatMap((finding): ExecutionHealthFinding[] => {
    if (!isObject(finding) || !HEALTH_FINDINGS.has(finding.kind as string)) return [];
    const thresholdMs = healthCount(finding.thresholdMs, true);
    return thresholdMs !== undefined
      ? [{ kind: finding.kind as ExecutionHealthFinding["kind"], thresholdMs }] : [];
  });
  if (findings.length !== timing.findings.length) return undefined;
  const inference = timing.inference;
  const tools = timing.tools;
  const turn = timing.turn;
  if (typeof tools.overlapping !== "boolean" || (typeof turn.open !== "boolean" && turn.open !== null) ||
      typeof turn.backstop !== "boolean") {
    return undefined;
  }
  const inferenceRow = {
    requests: healthCount(inference.requests), known: healthCount(inference.known), unknown: healthCount(inference.unknown),
    totalMs: healthCount(inference.totalMs), slowRequests: healthCount(inference.slowRequests),
    thresholdMs: healthCount(inference.thresholdMs, true), longestMs: healthDuration(inference.longestMs),
  };
  const toolsRow = {
    completed: healthCount(tools.completed), known: healthCount(tools.known), unknown: healthCount(tools.unknown),
    totalMs: healthCount(tools.totalMs), wallMs: healthCount(tools.wallMs), overlapMs: healthCount(tools.overlapMs),
  };
  const pendingTotal = healthCount(timing.pendingTotal);
  const findingTotal = healthCount(timing.findingTotal);
  const hungToolMs = healthCount(timing.hungToolMs, true);
  const turnElapsed = healthDuration(turn.elapsedMs);
  const turnEvidence = healthTimestamp(turn.lastEvidenceAt);
  const turnThreshold = healthCount(turn.thresholdMs, true);
  if (entries === undefined || operations === undefined || failureThreshold === undefined ||
      successThreshold === undefined || totalCandidates === undefined || pendingTotal === undefined ||
      findingTotal === undefined || hungToolMs === undefined || turnThreshold === undefined ||
      totalCandidates < candidates.length || pendingTotal < pending.length || findingTotal < findings.length ||
      operations > entries ||
      [inferenceRow.requests, inferenceRow.known, inferenceRow.unknown, inferenceRow.totalMs, inferenceRow.slowRequests,
        inferenceRow.thresholdMs, toolsRow.completed, toolsRow.known, toolsRow.unknown, toolsRow.totalMs,
        toolsRow.wallMs, toolsRow.overlapMs].some((value) => value === undefined)) return undefined;
  const parsedHold = parseTaskHold(raw.hold);
  const parsedActions = parsePermittedActions(raw.permittedActions);
  if (!parsedHold.ok || !parsedActions.ok) return undefined;
  if (!parsedHold.value && parsedActions.value && parsedActions.value.length > 0) return undefined;
  return {
    status, ...(observedAt !== undefined && { observedAt }), entries, operations,
    ...(firstEntryId !== undefined && { firstEntryId }),
    ...(lastEntryId !== undefined && { lastEntryId }),
    ...(lastEvidenceAt !== undefined && { lastEvidenceAt }),
    history: { complete: history.complete, issues, truncated: history.truncated, foreignEntries: history.foreignEntries },
    repetition: { failureThreshold, successThreshold, totalCandidates, candidates },
    timing: {
      inference: {
        requests: inferenceRow.requests!, known: inferenceRow.known!, unknown: inferenceRow.unknown!,
        totalMs: inferenceRow.totalMs!, slowRequests: inferenceRow.slowRequests!,
        thresholdMs: inferenceRow.thresholdMs!, ...(inferenceRow.longestMs !== undefined && { longestMs: inferenceRow.longestMs }),
      },
      tools: {
        completed: toolsRow.completed!, known: toolsRow.known!, unknown: toolsRow.unknown!,
        totalMs: toolsRow.totalMs!, wallMs: toolsRow.wallMs!, overlapMs: toolsRow.overlapMs!,
        overlapping: tools.overlapping,
      },
      pending, pendingTotal,
      turn: {
        open: turn.open, backstop: turn.backstop, thresholdMs: turnThreshold,
        ...(turnElapsed !== undefined && { elapsedMs: turnElapsed }),
        ...(turnEvidence !== undefined && { lastEvidenceAt: turnEvidence }),
      },
      findings, findingTotal, hungToolMs,
    },
    ...(parsedHold.value !== undefined && { hold: parsedHold.value }),
    ...(parsedHold.value !== undefined && parsedActions.value !== undefined && { permittedActions: parsedActions.value }),
  };
}

function parseUsage(raw: unknown): TokenUsage | undefined {
  if (!isObject(raw)) return undefined;
  const { input, output, cacheRead, cacheWrite } = raw;
  if (isCount(input) && isCount(output) && isCount(cacheRead) && isCount(cacheWrite)) {
    return { input, output, cacheRead, cacheWrite };
  }
}

function parseStep(raw: unknown): TurnUsageStep | undefined {
  if (!isObject(raw)) return undefined;
  const model = nonEmptyText(raw.model);
  if (!model) return undefined;
  return {
    model,
    usage: parseUsage(raw.usage),
    status: raw.status === "error" || raw.status === "aborted" ? raw.status : undefined,
  };
}

function parseTaskExecutionImage(raw: unknown): TaskExecutionImage[] {
  if (!isObject(raw)) return [];
  const { mimeType, entryId, index } = raw;
  return typeof mimeType === "string" && /^image\/(?:png|jpeg|gif|webp)$/.test(mimeType) &&
    isCount(entryId) && entryId > 0 && isCount(index) && index <= 999_999
    ? [{ mimeType, entryId, index }]
    : [];
}

// The response supplies references, never the URLs or bytes. The browser sends the owner's cookie to this relay route.
export function taskExecutionImagePath(taskId: string, image: TaskExecutionImage): string | undefined {
  if (!TASK_ID.test(taskId) || parseTaskExecutionImage(image).length === 0) return undefined;
  return `/api/tasks/${taskId}?image=${image.entryId}.${image.index}`;
}

function parseToolDiagnostics(raw: unknown): ToolDiagnostic[] {
  return Array.isArray(raw) ? raw.flatMap((note): ToolDiagnostic[] => {
    if (!isObject(note) || typeof note.message !== "string" || !note.message) return [];
    const severity = note.severity === "error" || note.severity === "warn" ? note.severity : "info";
    return [{ severity, message: note.message }];
  }) : [];
}

function parseExecutionTool(raw: unknown): TaskExecutionTool[] {
  if (!isObject(raw)) return [];
  const name = nonEmptyText(raw.name);
  if (!name) return [];
  const status = raw.status === "ok" || raw.status === "error" ? raw.status : "pending";
  const diagnostics = parseToolDiagnostics(raw.diagnostics);
  const refusal = status === "error" ? parseRefusalFacts(raw.refusal) : undefined;
  return [{
    name, status, diagnostics,
    args: nonEmptyText(raw.args),
    output: nonEmptyText(raw.output),
    diff: nonEmptyText(raw.diff),
    durationMs: typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs) ? raw.durationMs : undefined,
    images: Array.isArray(raw.images) ? raw.images.flatMap(parseTaskExecutionImage) : [],
    ...(refusal !== undefined && { refusal }),
  }];
}

// The relay has already bounded strings and list sizes. Preserve its order, including tool-only assistant rows and events.
export function parseTaskExecution(payload: unknown): TaskExecution {
  if (!isObject(payload) || !Array.isArray(payload.entries)) throw new Error("Unexpected task transcript");
  const entries = payload.entries.flatMap((entry): TaskExecutionEntry[] => {
    if (!isObject(entry) || typeof entry.text !== "string") return [];
    const { role, text } = entry;
    const identity = isCount(entry.entryId) && entry.entryId > 0 ? { entryId: entry.entryId } : {};
    if (role === "user" || role === "event") return [{ ...identity, role, text, tools: [] }];
    if (role !== "assistant") return [];
    const tools = Array.isArray(entry.tools) ? entry.tools.flatMap(parseExecutionTool) : [];
    const step = parseStep(entry.step);
    return text || tools.length || step ? [{ ...identity, role, text, tools, step }] : [];
  });
  const context = isObject(payload.context) && isCount(payload.context.tokens) ? {
    tokens: payload.context.tokens,
    window: isCount(payload.context.window) ? payload.context.window : undefined,
    compacting: payload.context.compacting === true,
  } : undefined;
  const health = parseExecutionHealth(payload.health);
  const evidence = parseExecutionEvidence(payload.evidence);
  return {
    entries, context,
    truncated: payload.truncated === true,
    usage: parseUsage(payload.usage),
    model: nonEmptyText(payload.model),
    thinkingLevel: nonEmptyText(payload.thinkingLevel),
    ...(health !== undefined && { health }),
    ...(evidence !== undefined && { evidence }),
  };
}

export type TaskExecutionResult =
  | { status: "ready"; transcript: TaskExecution }
  | { status: "error"; error: unknown };

export async function readTaskExecution(
  taskId: string,
  signal: AbortSignal,
  request: (path: string, options: { signal: AbortSignal }) => Promise<unknown>,
  settle: (result: TaskExecutionResult) => void,
): Promise<void> {
  if (signal.aborted) return;
  let result: TaskExecutionResult;
  try {
    if (!TASK_ID.test(taskId)) throw new Error("Invalid task ID");
    const payload = await request(`/api/tasks/${taskId}?details=1`, { signal });
    if (signal.aborted) return;
    result = { status: "ready", transcript: parseTaskExecution(payload) };
  } catch (error) {
    result = { status: "error", error };
  }
  // Fetch may have finished reading when the view closed. Suppress stale success and failure alike.
  if (!signal.aborted) settle(result);
}

export function blueprintLabel(task: { blueprint?: TaskBlueprint }): string {
  return task.blueprint?.id ?? "No blueprint";
}

export function profileLabel(profile: TaskProfile): string {
  return `${profile.model}${profile.thinkingLevel ? ` · ${profile.thinkingLevel}` : ""}`;
}

export function formatTime(value: string | undefined): string {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString();
}

// The word and mark a Task row shows. The ledger's exact state controls it: a scheduled Task is still a queued row, a
// blocked Task is still running, and only an open owner item is evidence that a waiting Task wants the owner. A waiting
// Task with no such evidence says "Waiting" rather than overstating the reason.
//
// The projection carries no `waitReason` (design API change A1), so "Waiting for children" cannot be shown from a list row.
// An open item is the one owner-wait fact the list has: it is the newest item only, which is proof of an owner item, not
// proof that no other one exists.
export type TaskStateInfo = { label: string; status: string; blocked: boolean };

// The one owner item worth naming. A detail's `activeItem` is the ledger's own pick - the newest **open** item, and only
// otherwise the newest item - so it decides there; a list row carries only its newest item's summary. Either way only an
// open item is evidence that the Task wants the owner: the state badge and the activity line may not claim it otherwise.
function ownerItem(
  task: { activeItem?: TaskItem; inboxItem?: TaskInboxSummary }
): { kind: string; title: string } | undefined {
  if (task.activeItem) return task.activeItem.status === "open" ? task.activeItem : undefined;
  return task.inboxItem?.status === "open" ? task.inboxItem : undefined;
}

export function holdCodeLabel(code: TaskHoldCode): string {
  if (code === "repeated_refusal_hold") return "Repeated provider refusal";
  if (code === "unexpected_stop_hold") return "Unexpected stop";
  return "Context overflow";
}

export function taskState(
  task: Pick<TaskSummary, "status" | "scheduled" | "blocked" | "hold" | "inboxItem"> & { activeItem?: TaskItem }
): TaskStateInfo {
  if (task.status === "queued") {
    return { label: task.scheduled ? "Scheduled" : "Queued", status: "queued", blocked: false };
  }
  if (task.status === "running") {
    return { label: "Running", status: "running", blocked: Boolean(task.blocked) };
  }
  if (task.status === "waiting") {
    if (task.hold) return { label: "Held", status: "waiting", blocked: false };
    return { label: ownerItem(task) ? "Waiting for input" : "Waiting", status: "waiting", blocked: false };
  }
  return { label: TASK_STATUS_LABEL[task.status] ?? "Unknown", status: task.status, blocked: false };
}

// The one activity a Quick view shows, in the design's precedence. Reading it touches no network: every source is a field
// the list already carries, which is why opening the disclosure costs no read.
export type TaskActivitySource =
  | "outcome"
  | "failure"
  | "cancellation"
  | "hold"
  | "blocker"
  | "owner"
  | "schedule"
  | "delivery"
  | "progress"
  | "absence";
export type TaskActivity = { source: TaskActivitySource; label: string; text: string };

function absentActivity(text: string): TaskActivity {
  return { source: "absence", label: "Current activity", text };
}

function absentActivityFor(task: TaskMetaTask): TaskActivity {
  if (task.status === "queued") return absentActivity("Waiting for a worker");
  if (task.status === "running") return absentActivity("No progress reported yet");
  if (task.status === "waiting") return absentActivity("Waiting reason not available.");
  return absentActivity("No outcome text recorded");
}

// The newest answer the owner gave. A detail's items are newest first (`taskTimeline` keeps that order), so this is the
// item the Task is at: an older answer's delivery is history and never stands in for it.
function newestAnswer(task: TaskMetaTask): TaskItem | undefined {
  return task.items?.find((item) => item.status === "answered" || item.status === "declined");
}

// The newest answer, and only while the ledger's own `deliveredAt` stamp says the running Task actually received it. An
// older delivery does not make the current answer delivered: when the newest answer carries no stamp, the Task is still
// resuming and the cue names that stage. A list row carries no items, so this is a detail-only fact.
function deliveredAnswer(task: TaskMetaTask): TaskItem | undefined {
  if (task.status !== "running") return undefined;
  const answer = newestAnswer(task);
  return answer?.deliveredAt ? answer : undefined;
}

export function taskQuickActivity(task: TaskMetaTask): TaskActivity {
  // A terminal outcome, a failure and cancellation stop evidence come first: they are what the Task finally did.
  if (task.status === "done") {
    const text = task.outcome ?? task.failure;
    return text ? { source: "outcome", label: "Outcome", text } : absentActivity("No outcome text recorded");
  }
  if (task.status === "failed") {
    const text = task.failure ?? task.outcome;
    return text ? { source: "failure", label: "Failure", text } : absentActivity("No failure text recorded");
  }
  if (task.status === "cancelled") {
    if (task.abortPending) {
      return { source: "cancellation", label: "Cancellation", text: "Worker stop not confirmed yet" };
    }
    if (task.stopConfirmedAt) {
      return { source: "cancellation", label: "Cancellation", text: `Worker stopped ${formatTime(task.stopConfirmedAt)}` };
    }
    return { source: "cancellation", label: "Cancellation", text: "Cancelled before dispatch" };
  }
  if (task.status === "waiting" && task.hold) {
    const classPart = task.hold.failureClass ? ` (${task.hold.failureClass})` : "";
    return {
      source: "hold",
      label: `Held${classPart}`,
      text: task.hold.reason,
    };
  }
  // A recoverable blocker is not a failed Task: the row still says Running, and the reason is what it needs.
  if (task.blocked) return { source: "blocker", label: "Blocker", text: task.blocked };
  const owner = ownerItem(task);
  if (owner) {
    return {
      source: "owner",
      label: owner.kind === "report" ? "Owner report" : "Owner question",
      text: owner.title,
    };
  }
  if (task.scheduled && task.notBefore) {
    return { source: "schedule", label: "Scheduled", text: `Scheduled for ${formatTime(task.notBefore)}` };
  }
  // A delivered answer is what a running Task resumed on, so it is newer news than the progress note it came back to. Only
  // the ledger's own `deliveredAt` stamp says it: a claim is not a delivery.
  const delivered = deliveredAnswer(task);
  if (delivered) {
    return { source: "delivery", label: "Resumed", text: "The answer was delivered to the running Task." };
  }
  const progress = typeof task.progress === "string" ? task.progress : task.progress?.[0]?.note;
  if (progress) return { source: "progress", label: "Latest progress", text: progress };
  return absentActivityFor(task);
}

// The collapsed half of the row: one line, with the label only when there is a source worth naming.
export function taskActivityLine(task: TaskMetaTask): string {
  const activity = taskQuickActivity(task);
  return activity.source === "absence" ? activity.text : `${activity.label}: ${activity.text}`;
}

export type ActiveTaskStatus = "all" | "queued" | "scheduled" | "running" | "waiting";

// The Active status filter, on the ledger's exact values. Queued excludes scheduled because the dedicated Scheduled option
// is present; Running includes a blocked running Task; Waiting covers both wait reasons, whatever they are.
export function matchesActiveStatus(task: TaskSummary, status: ActiveTaskStatus): boolean {
  if (status === "all") return !TASK_TERMINAL.has(task.status);
  if (status === "queued") return task.status === "queued" && !task.scheduled;
  if (status === "scheduled") return task.status === "queued" && task.scheduled;
  return task.status === status;
}

// The documented fallback for Active: the ledger sends the first 100 active rows unfiltered and offers no active cursor, so
// status and Blueprint narrow the loaded rows and text matches the loaded titles. It never claims to search task input or
// work that is not loaded; History keeps the server's own filter and paging.
export function filterActiveTasks(
  tasks: readonly TaskSummary[],
  filters: { status: ActiveTaskStatus; blueprint: string; text: string }
): TaskSummary[] {
  const needle = filters.text.trim().toLocaleLowerCase();
  return tasks.filter((task) =>
    matchesActiveStatus(task, filters.status) &&
    (!filters.blueprint || task.blueprint?.id === filters.blueprint) &&
    (!needle || task.title.toLocaleLowerCase().includes(needle))
  );
}

// Whether the Active filter bar is narrowing the loaded page. A filter change is what temporarily opens the path to every
// match, and clearing it is what restores the owner's own disclosure choices.
export function activeFilterApplied(filters: { status: ActiveTaskStatus; blueprint: string; text: string }): boolean {
  return filters.status !== "all" || filters.blueprint !== "" || filters.text.trim() !== "";
}

// One row of the rendered list, and the place it hangs in it. The projection carries a single verified edge per row
// (`parentTaskId`) and the direct child totals; everything about the shape is derived from that here.
//
// The three placements are deliberately distinct, and none of them invents a relation:
//   - a match is a row the current filter keeps;
//   - a context row is a row this page carries only because a matching descendant is shown (`Ancestor`);
//   - `absentParentId` marks a row whose *verified* parent is not in this view at all - the parent is named by the id and
//     title the row itself carried, and never drawn as a row of its own.
// A child is placed under the parent the page verifies and under no other one, so a filter can never re-parent it.
export type TaskTreeNode = {
  task: TaskSummary;
  context: boolean;
  absentParentId?: string;
  absentParentTitle?: string;
  children: TaskTreeNode[];
};

// Arbitrary nesting is supported. The bounds are on the **assembled** tree, not on one walk: a chain deeper than this is
// cut at the bound and the row below the cut starts a branch of its own, so a long chain loses no row to a limit it cannot
// reach; and a cycle the ledger should never write is broken at one edge, so no row is dropped by having a parent.
const TREE_DEPTH_LIMIT = 8;

const byIdOrder = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/**
 * The display tree of one loaded page.
 *
 * `matches` are the rows the filter keeps, in the page's own order; `loaded` is every row the read delivered, used only to
 * resolve a verified parent edge. A parent the filter dropped stays visible as context (a matching child keeps the path
 * to itself), a parent outside the page becomes a marker on the top row of its branch, and the order of roots and of each
 * level is the order of the first match each branch leads to.
 */
export function taskTree(
  matches: readonly TaskSummary[],
  loaded: readonly TaskSummary[]
): TaskTreeNode[] {
  const byId = new Map(loaded.map((task) => [task.id, task]));
  const matchIds = new Set(matches.map((task) => task.id));
  // One node per row, and one place each: a page that names a row twice still draws it once.
  const nodes = new Map<string, TaskTreeNode>();
  // The first match a branch leads to: a context row inherits its descendant's place in the page.
  const rank = new Map<string, number>();
  const order: string[] = [];
  for (const [index, task] of matches.entries()) {
    if (nodes.has(task.id)) continue;
    nodes.set(task.id, { task, context: false, children: [] });
    rank.set(task.id, index);
    order.push(task.id);
  }

  // The edge this page claims for each row, before any of it is drawn. A parent the page does not carry is not a
  // placement - it is the marker the top row of that branch carries - and a row that names itself names no parent at all.
  const parentOf = new Map<string, string>();
  // The nodes whose own ancestry this pass has already walked, so a chain is read once rather than once per row of it.
  const walked = new Set<string>();
  for (const id of order) {
    const node = nodes.get(id);
    let cursor: TaskSummary | undefined = node?.task;
    let child: TaskTreeNode | undefined = node;
    const seen = new Set<string>([id]);
    while (cursor && child) {
      const parentId = cursor.parentTaskId;
      if (!parentId) break;
      // A row naming itself, or an edge back into the branch being walked: no placement, and no marker either - the marker
      // is for a parent that exists elsewhere, not for an edge the page refuses.
      if (seen.has(parentId)) break;
      const parentTask = byId.get(parentId);
      if (!parentTask) {
        // Verified by the ledger, outside this view: the top row of the branch says so, with the title the row carried.
        child.absentParentId = parentId;
        if (cursor.parentTaskTitle) child.absentParentTitle = cursor.parentTaskTitle;
        break;
      }
      seen.add(parentId);
      parentOf.set(cursor.id, parentId);
      let parent = nodes.get(parentId);
      if (!parent) {
        // An ancestor the filter dropped: still drawn, as the one thing that keeps the path to a match.
        parent = { task: parentTask, context: !matchIds.has(parentId), children: [] };
        nodes.set(parentId, parent);
        rank.set(parentId, rank.get(id) ?? 0);
      }
      if (walked.has(parentId)) break;
      walked.add(parentId);
      child = parent;
      cursor = parentTask;
    }
  }

  // A cycle is a data fault, not a reason to hide a row. Each row has at most one parent, so a cycle is one loop: it is
  // broken at a single edge, and the row that edge hung from becomes the root of the loop. Every row keeps a place.
  const state = new Map<string, "open" | "closed">();
  for (const id of nodes.keys()) {
    if (state.get(id) === "closed") continue;
    const path: string[] = [];
    let cursor: string | undefined = id;
    while (cursor !== undefined && state.get(cursor) !== "closed") {
      if (state.get(cursor) === "open") {
        parentOf.delete(cursor);
        break;
      }
      state.set(cursor, "open");
      path.push(cursor);
      cursor = parentOf.get(cursor);
    }
    for (const visited of path) state.set(visited, "closed");
  }

  const children = new Map<string, string[]>();
  for (const [childId, parentId] of parentOf) {
    const level = children.get(parentId);
    if (level) level.push(childId);
    else children.set(parentId, [childId]);
  }
  const compare = (left: string, right: string): number =>
    (rank.get(left) ?? 0) - (rank.get(right) ?? 0) || byIdOrder(left, right);
  for (const level of children.values()) level.sort(compare);

  // The placement, bounded on the tree it builds: a row below the bound is placed as the root of its own branch rather
  // than at a depth the view cannot draw, so a chain longer than the bound is a sequence of branches and not a loss.
  const roots: TaskTreeNode[] = [];
  const place = (id: string, depth: number, parent: TaskTreeNode | undefined): void => {
    const node = nodes.get(id);
    if (!node) return;
    node.children = [];
    if (parent && depth <= TREE_DEPTH_LIMIT) parent.children.push(node);
    else roots.push(node);
    const childrenOf = children.get(id) ?? [];
    const cut = parent !== undefined && depth >= TREE_DEPTH_LIMIT;
    for (const childId of childrenOf) place(childId, cut ? 0 : depth + 1, cut ? undefined : node);
  };
  for (const id of [...nodes.keys()].sort(compare)) {
    if (!parentOf.has(id)) place(id, 0, undefined);
  }
  return roots;
}

// The one line a Quick view carries about direct children, from the ledger's own totals. It is not a progress figure and
// never a percentage: `active` is queued, running or waiting, and nothing else. What the rest of the total settled as is a
// fact the ledger's tally does not carry - a done, a failed and a cancelled child all read as inactive there - so the line
// never calls them "finished": one done, one failed and one cancelled child is not three that finished.
//
// A row can state a total without stating how many of them are still moving, and then the inactive count is **unknown** - not
// zero. "Children: 6 finished" for a row that never measured activity is the same lie as a guessed progress figure, so the
// line says what it knows and no more: a measured zero is "none active", which is true of every settled child whatever
// became of it.
export function taskChildrenLine(task: Pick<TaskSummary, "childCount" | "activeChildCount">): string | undefined {
  const total = task.childCount;
  if (total === undefined) return undefined;
  if (total === 0) return "No children yet";
  const active = task.activeChildCount;
  if (active === undefined) return `Children: ${total} (active count unknown)`;
  return active > 0 ? `Children: ${active} active of ${total}` : `Children: ${total}, none active`;
}

// The Inbox's own card key for one Task item, in the one shape the Inbox parses: the item's id, never the Task's. A Task can
// have more than one item over its life, so the Task id would open the wrong card the moment a second report existed.
export function inboxCardKey(itemId: string): string | undefined {
  return TASK_ID.test(itemId) ? `task:${itemId}` : undefined;
}

// The one link from a Task's owner item to the Inbox card for **that item**: `?inbox=<cardKey>`. It is a link, not an event:
// the Inbox owns what it does with it, and a key it does not hold is reported there as not available. The value is escaped as
// a query parameter value, so what the Inbox reads back with `URLSearchParams` is exactly the key above.
export function inboxItemLink(itemId: string): string | undefined {
  const key = inboxCardKey(itemId);
  if (!key) return undefined;
  return `?inbox=${encodeURIComponent(key)}`;
}

// Recorded activity only: creation, progress notes, and the item stages the projection actually stamps. No transition is
// inferred from `updatedAt`, an event stream, a paint or an estimate, and a row without a valid timestamp is skipped.
export type TaskTimelineSource = "event" | "delivery" | "response" | "item" | "progress" | "created";
export type TaskTimelineEntry = {
  key: string;
  at: string;
  source: TaskTimelineSource;
  label: string;
  text?: string;
};

const TIMELINE_SOURCE_RANK: Record<TaskTimelineSource, number> = {
  event: 0,
  delivery: 1,
  response: 2,
  item: 3,
  progress: 4,
  created: 5,
};

export const TIMELINE_INITIAL_ROWS = 12;

// The word a closed item's stage carries. The ledger's status decides it: a cancelled Task closes its open item as
// `cancelled` (it is not an answer the owner gave), and "set aside" is the vocabulary the Inbox already uses for `fenced`.
const ITEM_CLOSURE_LABEL: Record<Exclude<TaskItemStatus, "open">, string> = {
  answered: "answered",
  declined: "declined",
  cancelled: "cancelled",
  fenced: "set aside",
};

const itemClosureLabel = (status: TaskItemStatus): string =>
  status === "open" ? ITEM_CLOSURE_LABEL.answered : ITEM_CLOSURE_LABEL[status];

export function taskTimeline(task: TaskDetail): TaskTimelineEntry[] {
  const rows: (TaskTimelineEntry & { order: number })[] = [];
  const valid = (value: string | undefined): string | undefined =>
    value && !Number.isNaN(Date.parse(value)) ? value : undefined;
  const created = valid(task.createdAt);
  if (created) rows.push({ key: "created", at: created, source: "created", label: "Task created", order: 0 });
  task.progress.forEach((note, index) => {
    const at = valid(note.at);
    if (at && note.note) {
      rows.push({ key: `progress-${index}`, at, source: "progress", label: "Progress", text: note.note, order: index });
    }
  });
  task.items.forEach((item, index) => {
    const kind = item.kind === "question" ? "Question" : "Report";
    const opened = valid(item.createdAt);
    if (opened) {
      rows.push({ key: `item-${item.id}-opened`, at: opened, source: "item", label: `${kind} opened`, text: item.title, order: index });
    }
    const responded = valid(item.respondedAt);
    if (responded) {
      rows.push({
        key: `item-${item.id}-response`,
        at: responded,
        source: "response",
        label: `${kind} ${itemClosureLabel(item.status)}`,
        text: item.title,
        order: index,
      });
    }
    const delivered = valid(item.deliveredAt);
    if (delivered) {
      rows.push({ key: `item-${item.id}-delivery`, at: delivered, source: "delivery", label: "Answer delivered", text: item.title, order: index });
    }
  });
  // Newest first; an equal time uses the fixed source order, and within a source the projection's own order (index 0 is newest).
  rows.sort((left, right) =>
    Date.parse(right.at) - Date.parse(left.at) ||
    TIMELINE_SOURCE_RANK[left.source] - TIMELINE_SOURCE_RANK[right.source] ||
    left.order - right.order
  );
  return rows.map((row) => ({
    key: row.key,
    at: row.at,
    source: row.source,
    label: row.label,
    ...(row.text === undefined ? {} : { text: row.text }),
  }));
}

// The compact metric notation the owner approved: `↑` is this conversation's total input including cache, `↓` is its
// output, and `39%/500k` is estimated context occupancy, never completion. Recorded zeros are valid and no value is
// invented. The claim-time clock needs API change A4, so no elapsed figure is rendered here.
export type TaskMetricPart = { text: string; label: string; title?: string };

export function compactCount(value: number): string {
  const scale = value >= 1e9 ? 1e9 : value >= 1e6 ? 1e6 : value >= 1e3 ? 1e3 : 1;
  if (scale === 1) return String(value);
  const amount = value / scale;
  // One decimal while the number is small enough for it to matter (`24.6k`, `1.8k`), and a whole number otherwise
  // (`500k`). A whole `12.0k` is written `12k`.
  const fixed = amount < 100 ? amount.toFixed(1) : amount.toFixed(0);
  return `${fixed.endsWith(".0") ? fixed.slice(0, -2) : fixed}${scale === 1e3 ? "k" : scale === 1e6 ? "M" : "B"}`;
}

export function taskMetrics(usage?: TokenUsage, context?: ContextWindow): TaskMetricPart[] | undefined {
  const parts: TaskMetricPart[] = [];
  if (usage && [usage.input, usage.output, usage.cacheRead, usage.cacheWrite].every(isCount)) {
    const inputTotal = usage.input + usage.cacheRead + usage.cacheWrite;
    parts.push({ text: `↑${compactCount(inputTotal)}`, label: `Total input ${inputTotal} tokens` });
    parts.push({ text: `↓${compactCount(usage.output)}`, label: `Total output ${usage.output} tokens` });
  }
  if (context && isCount(context.tokens)) {
    const tokens = context.tokens;
    if (isCount(context.window) && context.window > 0) {
      const percent = Math.round((100 * tokens) / context.window);
      const label = `Estimated context: ${percent}% of ${context.window} tokens`;
      parts.push({ text: `${percent}%/${compactCount(context.window)}`, label, title: label });
    } else {
      parts.push({ text: `Context ≈${compactCount(tokens)}`, label: `Estimated context: ${tokens} tokens` });
    }
  }
  return parts.length > 0 ? parts : undefined;
}

// Whether two list reads describe the same Task row. A background poll rebuilds every row object, so a row may skip
// rendering - and so keep its open disclosure and its focus - only when nothing it displays has changed.
export function sameTaskRow(left: TaskSummary, right: TaskSummary): boolean {
  return left.id === right.id && left.title === right.title && left.status === right.status &&
    left.scheduled === right.scheduled && left.notBefore === right.notBefore &&
    left.createdAt === right.createdAt && left.updatedAt === right.updatedAt &&
    left.blueprint?.id === right.blueprint?.id && left.blueprint?.revision === right.blueprint?.revision &&
    left.profile?.id === right.profile?.id && left.profile?.model === right.profile?.model &&
    left.profile?.thinkingLevel === right.profile?.thinkingLevel &&
    left.outcome === right.outcome && left.failure === right.failure && left.progress === right.progress &&
    left.executionId === right.executionId &&
    left.blocked === right.blocked &&
    left.hold?.code === right.hold?.code && left.hold?.reason === right.hold?.reason &&
    left.hold?.at === right.hold?.at && left.hold?.failureClass === right.hold?.failureClass &&
    left.hold?.attempts === right.hold?.attempts &&
    left.abortPending === right.abortPending &&
    left.stopConfirmedAt === right.stopConfirmedAt &&
    left.inboxItem?.id === right.inboxItem?.id && left.inboxItem?.kind === right.inboxItem?.kind &&
    left.inboxItem?.title === right.inboxItem?.title && left.inboxItem?.status === right.inboxItem?.status &&
    left.parentTaskId === right.parentTaskId && left.parentTaskTitle === right.parentTaskTitle &&
    left.isOrchestrator === right.isOrchestrator && left.childCount === right.childCount &&
    left.activeChildCount === right.activeChildCount &&
    left.waiting?.reason === right.waiting?.reason && left.waiting?.used === right.waiting?.used &&
    left.waiting?.limit === right.waiting?.limit && left.waiting?.profile === right.waiting?.profile &&
    left.waiting?.retryAt === right.waiting?.retryAt;
}

// The meta lines a Task row and its detail share. `Latest:` is only for a list row: a detail's `progress` is the full note
// array and gets its own list, which is why this reads the field as a string and nothing else.
export type TaskMetaTask = Omit<TaskSummary, "progress"> & {
  progress?: string | ProgressNote[];
  // Detail only: the ledger's own pick of the item the Task is on, and every item it recorded. A list row carries neither.
  activeItem?: TaskItem;
  items?: TaskItem[];
};

// Why an eligible Task is not being admitted, and what would release it (issue #99). The worker derives this from the
// admission policy it really applies - the same reservations `claim` compares - so this line repeats a fact it read, and
// never a refusal it remembers: a freed slot or an elapsed horizon makes the worker stop sending the note, and the line
// goes with it. Two claims are kept apart on purpose. `capacity` and `profile` are statements about a bound that is full
// *now*, and the only release either can name is work ending. `retry` is not a bound at all - it is the row's own next
// admission time, which a refusal that has since been cleared also leaves behind - so it names that time and nothing more.
// A note this module cannot word (no readable retry time and no bound) produces no line rather than a vague one.
function waitingUsage(waiting: TaskWaiting): string | undefined {
  const { used, limit } = waiting;
  if (used === undefined || limit === undefined) return undefined;
  // A lowered bound leaves more reservations than it now allows, so "4 of 3" would read as a defect; the count is stated
  // as two facts instead of a ratio that no longer holds.
  return used > limit ? `${used} in use, ${limit} allowed` : `${used} of ${limit} in use`;
}

export function taskWaitingLine(task: Pick<TaskMetaTask, "waiting">): string | undefined {
  const waiting = task.waiting;
  if (!waiting) return undefined;
  const usage = waitingUsage(waiting);
  const retry = waiting.retryAt ? formatTime(waiting.retryAt) : "";
  const retryClause = retry ? ` The next admission attempt is at ${retry}.` : "";
  if (waiting.reason === "capacity") {
    return `Waiting for an execution slot${usage ? ` (${usage})` : ""}; one is released when a running Task finishes or is stopped.${retryClause}`;
  }
  if (waiting.reason === "profile") {
    const bucket = waiting.profile ? `the ${waiting.profile} profile slot` : "a profile slot";
    return `Waiting for ${bucket}${usage ? ` (${usage})` : ""}; one is released when a Task on that profile finishes or is stopped.${retryClause}`;
  }
  return retry ? `The next admission attempt is at ${retry}.` : undefined;
}

// The earliest instant at which a row the pane holds re-derives into different words. Both such instants are times the
// worker compares and never writes, so no revision moves when they pass and a pane that kept the list would keep wording
// a fact that has already changed:
//
//   * a note's `retryAt` - the next admission attempt the ledger named, which stops being named once it passes;
//   * a scheduled row's `notBefore` - the instant it becomes eligible, which drops the schedule and can add a note of the
//     bound it is then waiting behind.
//
// This is the one read the pane schedules, and it is a time a visible row itself names - not a poll. A time this clock
// already passed is still returned: the pane waits a second and re-derives it, which is what a slow read or a skewed
// clock needs, and the value only changes when the ledger sends a different one, so that read cannot become a loop.
export function nextRefreshAt(
  tasks: readonly Pick<TaskSummary, "waiting" | "scheduled" | "notBefore">[],
): number | undefined {
  let earliest: number | undefined;
  const consider = (at: number) => {
    if (earliest === undefined || at < earliest) earliest = at;
  };
  for (const task of tasks) {
    const retryAt = task.waiting?.retryAt;
    if (retryAt) {
      const at = Date.parse(retryAt);
      if (!Number.isNaN(at)) consider(at);
    }
    if (task.scheduled && task.notBefore) {
      const at = Date.parse(task.notBefore);
      if (!Number.isNaN(at)) consider(at);
    }
  }
  return earliest;
}

// The fact lines a row's expanded Quick view and a detail share. Status, activity, outcome and failure are not repeated
// here: the badge and the activity summary own those words. `revisions` adds the two content-addressed hashes the owner
// detail reads: the row's resolved revision and, when the sealed snapshot recorded one, the catalog revision a pin
// requested. They are separate facts - the resolved digest also covers the pinned profile - so neither stands in for the
// other, and a Quick view built from a list row leaves both out because the list carries no requested revision.
export function taskFactLines(task: TaskMetaTask, { revisions = false }: { revisions?: boolean } = {}): string[] {
  const lines = [`Blueprint: ${blueprintLabel(task)}`];
  if (revisions && task.blueprint?.revision) lines.push(`Blueprint revision: ${task.blueprint.revision}`);
  if (revisions && task.blueprint?.catalogRevision) {
    lines.push(`Requested catalog revision: ${task.blueprint.catalogRevision}`);
  }
  // The pinned Blueprint's own kind, and only when it is one: an ordinary Task is the default and needs no line.
  if (task.isOrchestrator) lines.push("Kind: Orchestrator");
  if (task.profile) lines.push(`Profile: ${task.profile.id} · ${profileLabel(task.profile)}`);
  // The direct-child totals the ledger measured, and nothing more: a row without them says nothing about children.
  const children = taskChildrenLine(task);
  if (children) lines.push(children);
  // Why this row is not being admitted, and what releases it, is a fact about the row the list already carries - so it sits
  // with the other facts, on both the Tasks and the Activity view and in the detail, and costs no read.
  const waiting = taskWaitingLine(task);
  if (waiting) lines.push(waiting);
  if (task.status === "waiting" && task.hold) {
    const details = [holdCodeLabel(task.hold.code)];
    if (task.hold.failureClass) details.push(`class ${task.hold.failureClass}`);
    if (task.hold.attempts !== undefined) details.push(`${task.hold.attempts} attempts`);
    lines.push(`Hold: ${details.join(" · ")}`);
    if (task.hold.at) {
      const heldAt = formatTime(task.hold.at);
      if (heldAt) lines.push(`Held ${heldAt}`);
    }
  }
  if (task.scheduled && task.notBefore) lines.push(`Scheduled for ${formatTime(task.notBefore)}`);
  if (task.createdAt) {
    const created = formatTime(task.createdAt);
    if (created) lines.push(`Created ${created}`);
  }
  if (task.updatedAt) {
    const changed = formatTime(task.updatedAt);
    if (changed) lines.push(`Last changed ${changed}`);
  }
  if (task.status === "cancelled") {
    lines.push(
      task.abortPending
        ? "Worker stop not confirmed yet"
        : task.stopConfirmedAt
          ? `Worker stopped ${formatTime(task.stopConfirmedAt)}`
          : "Cancelled before dispatch"
    );
  }
  return lines;
}

export function taskMetaLines(task: TaskMetaTask, { status = true }: { status?: boolean } = {}): string[] {
  const lines = status ? [`Status: ${TASK_STATUS_LABEL[task.status] ?? "Unknown"}`] : [];
  lines.push(`Blueprint: ${blueprintLabel(task)}`);
  if (task.profile) lines.push(`Profile: ${task.profile.id} · ${profileLabel(task.profile)}`);
  const waiting = taskWaitingLine(task);
  if (waiting) lines.push(waiting);
  if (task.scheduled && task.notBefore) lines.push(`Scheduled for ${formatTime(task.notBefore)}`);
  if (task.blocked) lines.push(`Blocked: ${task.blocked}`);
  if (task.status === "waiting" && task.hold) {
    lines.push(`Hold: ${holdCodeLabel(task.hold.code)} — ${task.hold.reason}`);
  }
  if (typeof task.progress === "string" && task.progress) lines.push(`Latest: ${task.progress}`);
  const waitingFor = task.status === "waiting" ? ownerItem(task) : undefined;
  if (waitingFor) {
    lines.push(waitingFor.kind === "question" ? "Waiting for your answer" : "Waiting for your review");
  }
  if (task.status === "cancelled") {
    lines.push(
      task.abortPending
        ? "Worker stop not confirmed yet"
        : task.stopConfirmedAt
          ? `Worker stopped ${formatTime(task.stopConfirmedAt)}`
          : "Cancelled before dispatch"
    );
  }
  if (task.outcome) lines.push(`Outcome: ${task.outcome}`);
  if (task.failure) lines.push(`Failed: ${task.failure}`);
  return lines;
}

// One sentence for the gap between "your answer was recorded" and "the child actually has it".
//
// The receipt is one record (`status: answered`, the Task queued), the claim is another (the Task is running again) and the
// delivery is a third (`deliveredAt` on the item, stamped by the admission that carried it). Collapsing them is what makes a
// Task look resumed while its answer is still waiting, so the detail names the stage it is really at:
//
//   answered + queued            → queued, not started
//   answered + running, no stamp → "Resuming — delivery not confirmed."
//   answered + running, stamped  → resumed
//   anything newer               → nothing: the newer authoritative state is already on screen
export function deliveryCue(task: TaskDetail): string | undefined {
  const answered = newestAnswer(task);
  // A newer open item is the state that matters; an older answer's delivery is history.
  if (!answered || task.activeItem?.status === "open") return undefined;
  // A block the owner has to read is the state on screen; a resume line beside it would only compete.
  if (task.blocked) return undefined;
  if (TASK_TERMINAL.has(task.status)) return undefined;
  if (task.status === "queued") return "Queued to resume once a worker claims it.";
  if (task.status !== "running") return undefined;
  return answered.deliveredAt
    ? "Resumed: the answer was delivered to the running Task."
    : "Resuming — delivery not confirmed.";
}
