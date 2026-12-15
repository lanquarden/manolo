import { capabilitiesLink } from "../../app/capabilities-target.ts";
import { isTaskId, taskLink } from "../../app/task-target.ts";

export const states = ["waiting", "ready", "claimed", "blocked", "completed", "failed", "canceled"] as const;
const outcomes = ["approved", "changes_requested", "passed", "rejected"] as const;

type State = typeof states[number];
type Outcome = typeof outcomes[number];
type Verified = {
  agent: string;
  actor: string;
  blueprint: string;
  catalogRevision: string;
  revision: string;
  profile: string;
  model: string;
  outcome: Outcome;
};

export type Card = {
  id: string;
  state: State;
  epoch: number;
  blueprint: string | null;
  lead: string | null;
  assigned: string | null;
  outcome: Outcome | null;
  needsCount?: number;
  hold?: "execution-hold" | "awaiting-decision";
  verified?: Verified;
};

type Page = { board: string; blueprints: string[]; tasks: Card[]; next: string | null };
type Detail = { board: string; task: Card; ownerTaskId?: string };
type Thread = { board: string; task: Card; replies: { actor: string | null; at: number }[] };
export type SharedTarget = { board: string; id?: string; thread?: boolean; blueprint?: string; state?: State; after?: string };

function isState(value: unknown): value is State {
  return states.some(state => state === value);
}

function outcome(value: unknown): value is Outcome {
  return outcomes.some(code => code === value);
}

function alias(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9_-]{0,62}$/.test(value);
}

function numberKey(value: unknown): value is string {
  return typeof value === "string" && /^[1-9][0-9]{0,15}$/.test(value) && Number.isSafeInteger(Number(value));
}

function aliases(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(alias) && new Set(value).size === value.length;
}

export function sharedBoards(value: unknown): string[] {
  return aliases(value) ? value : [];
}

// A malformed detail must never become a valid (broader) list read. No private parameters travel with a Board link.
export function sharedTarget(search: string, boards: string[]): SharedTarget | null {
  const params = new URLSearchParams(search);
  for (const key of params.keys()) {
    if (!["section", "board", "sharedTask", "sharedThread", "blueprint", "state", "after"].includes(key) || params.getAll(key).length !== 1) return null;
  }
  const board = params.get("board");
  if (params.get("section") !== "shared" || !alias(board) || !boards.includes(board)) return null;
  const thread = params.get("sharedThread");
  if (thread !== null) return numberKey(thread) && params.size === 3 ? { board, id: thread, thread: true } : null;
  const id = params.get("sharedTask");
  const blueprint = params.get("blueprint");
  const state = params.get("state");
  const after = params.get("after");
  if (id !== null) return numberKey(id) && params.size === 3 ? { board, id } : null;
  if ((blueprint !== null && !alias(blueprint)) || (state !== null && !isState(state)) ||
      (after !== null && !numberKey(after))) return null;
  return { board, blueprint: blueprint ?? undefined, state: state ?? undefined, after: after ?? undefined };
}

// A cursor belongs to the old pair of filters. Empty select values remove a filter, never enter the URL.
export function sharedFilter(target: SharedTarget, key: "blueprint" | "state", value: string): SharedTarget | null {
  const { board, blueprint, state } = target;
  if (target.id) return null;
  if (key === "blueprint") return value === "" || alias(value) ? { board, state, blueprint: value || undefined } : null;
  return value === "" || isState(value) ? { board, blueprint, state: value || undefined } : null;
}

function listQuery({ blueprint, state, after }: SharedTarget) {
  const params = new URLSearchParams();
  if (blueprint) params.set("blueprint", blueprint);
  if (state) params.set("state", state);
  if (after) params.set("after", after);
  return params.toString();
}

export function sharedLink(target: SharedTarget) {
  const query = target.id ? `${target.thread ? "sharedThread" : "sharedTask"}=${target.id}` : listQuery(target);
  return `/?section=shared&board=${target.board}${query ? `&${query}` : ""}`;
}

export function sharedPath(target: SharedTarget) {
  const base = `/api/shared/${target.board}/tasks`;
  if (target.id) return `${base}/${target.id}${target.thread ? "/thread" : ""}`;
  const query = listQuery(target);
  return query ? `${base}?${query}` : base;
}

function exact(value: unknown, keys: string[], optional: string[] = []): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    keys.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => keys.includes(key) || optional.includes(key));
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function verified(value: unknown): value is Verified {
  return exact(value, ["agent", "actor", "blueprint", "catalogRevision", "revision", "profile", "model", "outcome"]) &&
    [value.agent, value.actor, value.blueprint, value.profile, value.model].every(alias) &&
    [value.catalogRevision, value.revision].every(hash => typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash)) &&
    outcome(value.outcome);
}

function card(value: unknown): value is Card {
  return exact(value, ["id", "state", "epoch", "blueprint", "lead", "assigned", "outcome"], ["needsCount", "hold", "verified"]) &&
    numberKey(value.id) && isState(value.state) && count(value.epoch) &&
    [value.blueprint, value.lead, value.assigned].every(field => field === null || alias(field)) &&
    (value.outcome === null || (value.state === "completed" && outcome(value.outcome))) &&
    (!("needsCount" in value) || count(value.needsCount)) &&
    (!("hold" in value) || (value.state === "blocked" && (value.hold === "execution-hold" || value.hold === "awaiting-decision"))) &&
    (!("verified" in value) || (value.state === "completed" && value.epoch > 0 && value.outcome === null &&
      value.lead === null && verified(value.verified) && value.assigned === value.verified.actor));
}

// Only the relay's owner projection permits either link. Start with a clean search, never the Board address.
export function ownerLinks({ task, ownerTaskId }: Detail) {
  if (!isTaskId(ownerTaskId) || !task.verified) return null;
  const blueprint = capabilitiesLink(task.verified.blueprint, task.verified.catalogRevision);
  return { execution: `/${taskLink("", ownerTaskId)}`, blueprint: blueprint && `/${blueprint}` };
}

export function sharedResponse(value: unknown, target: SharedTarget): Page | Detail | Thread | null {
  if (target.thread) {
    if (!exact(value, ["board", "task", "replies"]) || value.board !== target.board ||
        !card(value.task) || value.task.id !== target.id || !Array.isArray(value.replies) ||
        value.replies.length > 25 || !value.replies.every(row => exact(row, ["actor", "at"]) &&
          (row.actor === null || alias(row.actor)) && count(row.at) && row.at <= 8640000000000000)) return null;
    return { board: target.board, task: value.task, replies: value.replies };
  }
  if (target.id) {
    if (!exact(value, ["board", "task"], ["ownerTaskId"]) || value.board !== target.board ||
        !card(value.task) || value.task.id !== target.id) return null;
    const detail = { board: target.board, task: value.task };
    if (!Object.hasOwn(value, "ownerTaskId")) return detail;
    if (!Object.hasOwn(value.task, "verified") || !isTaskId(value.ownerTaskId)) return null;
    return { ...detail, ownerTaskId: value.ownerTaskId };
  }
  if (!exact(value, ["board", "blueprints", "tasks", "next"]) || value.board !== target.board || !aliases(value.blueprints) ||
      !Array.isArray(value.tasks) || !value.tasks.every(card) ||
      (value.next !== null && (!numberKey(value.next) || value.next === target.after))) return null;
  const tasks: Card[] = value.tasks;
  const blueprints = value.blueprints;
  if (new Set(tasks.map(task => task.id)).size !== tasks.length || tasks.some(task =>
    (target.blueprint && task.blueprint !== target.blueprint) || (target.state && task.state !== target.state) ||
    (task.verified && !blueprints.includes(task.verified.blueprint)))) return null;
  return { board: target.board, blueprints, tasks, next: value.next };
}
