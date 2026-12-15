const states = ["waiting", "ready", "claimed", "blocked", "completed", "failed", "canceled"] as const;
const outcomes = ["approved", "changes_requested", "passed", "rejected"] as const;

export type Card = {
  id: string;
  state: typeof states[number];
  epoch: number;
  blueprint: string | null;
  lead: string | null;
  assigned: string | null;
  outcome: typeof outcomes[number] | null;
};

type Page = { board: string; blueprints: string[]; tasks: Card[]; next: string | null };
type Detail = { board: string; task: Card };
export type SharedTarget = { board: string; id?: string; blueprint?: string; after?: string };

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
    if (!["section", "board", "sharedTask", "blueprint", "after"].includes(key) || params.getAll(key).length !== 1) return null;
  }
  const board = params.get("board");
  if (params.get("section") !== "shared" || !alias(board) || !boards.includes(board)) return null;
  const id = params.get("sharedTask");
  const blueprint = params.get("blueprint");
  const after = params.get("after");
  if (id !== null) return numberKey(id) && blueprint === null && after === null ? { board, id } : null;
  if ((blueprint !== null && !alias(blueprint)) || (after !== null && !numberKey(after))) return null;
  return { board, blueprint: blueprint ?? undefined, after: after ?? undefined };
}

function listQuery({ blueprint, after }: SharedTarget) {
  const params = new URLSearchParams();
  if (blueprint) params.set("blueprint", blueprint);
  if (after) params.set("after", after);
  return params.toString();
}

export function sharedLink(target: SharedTarget) {
  const query = target.id ? `sharedTask=${target.id}` : listQuery(target);
  return `/?section=shared&board=${target.board}${query ? `&${query}` : ""}`;
}

export function sharedPath(target: SharedTarget) {
  const base = `/api/shared/${target.board}/tasks`;
  if (target.id) return `${base}/${target.id}`;
  const query = listQuery(target);
  return query ? `${base}?${query}` : base;
}

function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function card(value: unknown): value is Card {
  return exact(value, ["id", "state", "epoch", "blueprint", "lead", "assigned", "outcome"]) &&
    numberKey(value.id) && states.some(state => state === value.state) &&
    typeof value.epoch === "number" && Number.isSafeInteger(value.epoch) && value.epoch >= 0 &&
    [value.blueprint, value.lead, value.assigned].every(field => field === null || alias(field)) &&
    (value.outcome === null || (value.state === "completed" && outcomes.some(code => code === value.outcome)));
}

export function sharedResponse(value: unknown, target: SharedTarget): Page | Detail | null {
  if (target.id) {
    if (!exact(value, ["board", "task"]) || value.board !== target.board || !card(value.task) || value.task.id !== target.id) return null;
    return { board: target.board, task: value.task };
  }
  if (!exact(value, ["board", "blueprints", "tasks", "next"]) || value.board !== target.board || !aliases(value.blueprints) ||
      !Array.isArray(value.tasks) || !value.tasks.every(card) ||
      (value.next !== null && (!numberKey(value.next) || value.next === target.after))) return null;
  const tasks: Card[] = value.tasks;
  if (new Set(tasks.map(task => task.id)).size !== tasks.length ||
      (target.blueprint && tasks.some(task => task.blueprint !== target.blueprint))) return null;
  return { board: target.board, blueprints: value.blueprints, tasks, next: value.next };
}
