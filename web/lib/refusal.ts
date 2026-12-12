// The facts one refused call retained, as the worker and the relay project them: the stable code, the rule responsible,
// the parameters and faults it is about, the measured values, what passed, and the typed moves that remain.
//
// This is the browser's second line of defence, not the authority. `src/refusals.mjs` validates the durable record and
// `src/relay.mjs` validates the projection again; this parser drops anything those two could not have written, so a
// template can only ever render a whole refusal and never half of one, a stranger's field, or a sentence posing as a
// measurement. A refusal that does not survive it is simply absent: the row keeps the failed-call shape it had.

// A measured value: one token, a finite number, a boolean, or a flat list of those. It is never prose - a sentence has the
// `error` fields - so a string carrying whitespace is not a measurement and is refused here as it is there.
export type RefusalFact = string | number | boolean | (string | number | boolean)[];

// The typed moves a refusal may offer. Every one already exists for the caller that was refused; none grants a capability.
export type RefusalAction =
  | { type: "retry"; parameters?: string[] }
  | { type: "retry_after"; at: string }
  | { type: "use_offered"; parameter: string; values: string[] }
  | { type: "wait_for_children" }
  | { type: "do_in_this_task" }
  | { type: "ask_owner"; about?: string[] }
  | { type: "inspect"; target: string };

export type RefusalFacts = {
  code: string;
  rule: string;
  parameters: string[];
  faults: { code: string; parameter?: string; error?: string }[];
  observed: Record<string, RefusalFact>;
  passes: string[];
  actions: RefusalAction[];
  error: string;
};

// The same bounds the worker applies: one contract as JSON, its arrays, and the closed vocabularies every field is drawn
// from. They are repeated rather than imported because the browser has no copy of `src/`.
export const MAX_REFUSAL_FACTS = 4096;
const MAX_LIST = 12;
const MAX_ERROR = 1200;
const MAX_FACT = 240;
const CODE = /^[a-z][a-z0-9_]{0,63}$/;
const RULE = /^[a-z][a-z0-9_]{0,31}(?:\.[a-z][a-z0-9_]{0,31}){0,3}$/;
const NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const OFFER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const MEASURE = /^\S{1,240}$/;
const KEYS = ["code", "rule", "parameters", "faults", "observed", "passes", "actions", "error"];

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const measure = (value: unknown): RefusalFact | undefined => {
  if (typeof value === "string") return MEASURE.test(value) ? value.slice(0, MAX_FACT) : undefined;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "boolean") return value;
  if (!Array.isArray(value) || value.length > MAX_LIST) return undefined;
  const items = value.map(measure);
  return items.every((item) => item !== undefined) ? (items as RefusalFact) : undefined;
};

const names = (value: unknown, pattern: RegExp): string[] | undefined => {
  if (!Array.isArray(value) || value.length > MAX_LIST) return undefined;
  if (!value.every((item) => typeof item === "string" && pattern.test(item))) return undefined;
  return [...new Set(value as string[])];
};

const sentence = (value: unknown, max: number): string | undefined =>
  typeof value === "string" && value.length > 0 ? value.slice(0, max) : undefined;

function parseAction(value: unknown): RefusalAction | undefined {
  if (!isObject(value) || typeof value.type !== "string") return undefined;
  const keys = Object.keys(value);
  const only = (...allowed: string[]) => keys.every((key) => allowed.includes(key));
  switch (value.type) {
    case "retry": {
      if (!only("type", "parameters")) return undefined;
      const parameters = value.parameters === undefined ? undefined : names(value.parameters, NAME);
      if (value.parameters !== undefined && parameters === undefined) return undefined;
      return { type: "retry", ...(parameters !== undefined && { parameters }) };
    }
    case "retry_after": {
      if (!only("type", "at") || typeof value.at !== "string" || !INSTANT.test(value.at) ||
          !Number.isFinite(Date.parse(value.at))) return undefined;
      return { type: "retry_after", at: value.at };
    }
    case "use_offered": {
      if (!only("type", "parameter", "values") || typeof value.parameter !== "string" || !NAME.test(value.parameter)) return undefined;
      const values = names(value.values, OFFER);
      return values !== undefined && values.length > 0 ? { type: "use_offered", parameter: value.parameter, values } : undefined;
    }
    case "wait_for_children":
    case "do_in_this_task":
      return keys.length === 1 ? { type: value.type } : undefined;
    case "ask_owner": {
      if (!only("type", "about")) return undefined;
      const about = value.about === undefined ? undefined : names(value.about, NAME);
      if (value.about !== undefined && about === undefined) return undefined;
      return { type: "ask_owner", ...(about !== undefined && { about }) };
    }
    case "inspect":
      return only("type", "target") && typeof value.target === "string" && NAME.test(value.target)
        ? { type: "inspect", target: value.target }
        : undefined;
    default:
      return undefined;
  }
}

// The contract one tool row may carry, or `undefined` when it is not exactly one this workspace wrote. Every field is
// checked, unknown fields are dropped rather than forwarded, and a contract above the declared bound is refused whole.
export function parseRefusalFacts(raw: unknown): RefusalFacts | undefined {
  if (!isObject(raw) || !KEYS.every((key) => Object.hasOwn(raw, key))) return undefined;
  if (typeof raw.code !== "string" || !CODE.test(raw.code)) return undefined;
  if (typeof raw.rule !== "string" || !RULE.test(raw.rule)) return undefined;
  const parameters = names(raw.parameters, NAME);
  const passes = names(raw.passes, NAME);
  if (parameters === undefined || passes === undefined) return undefined;
  if (!Array.isArray(raw.faults) || raw.faults.length > MAX_LIST) return undefined;
  const faults = raw.faults.flatMap((fault): RefusalFacts["faults"] => {
    if (!isObject(fault) || typeof fault.code !== "string" || !CODE.test(fault.code)) return [];
    const parameter = fault.parameter === undefined ? undefined : NAME.test(String(fault.parameter)) ? String(fault.parameter) : undefined;
    if (fault.parameter !== undefined && parameter === undefined) return [];
    const error = fault.error === undefined ? undefined : sentence(fault.error, MAX_ERROR);
    if (fault.error !== undefined && error === undefined) return [];
    return [{ code: fault.code, ...(parameter !== undefined && { parameter }), ...(error !== undefined && { error }) }];
  });
  if (faults.length !== raw.faults.length) return undefined;
  if (!isObject(raw.observed) || Object.keys(raw.observed).length > MAX_LIST) return undefined;
  const observed: Record<string, RefusalFact> = {};
  for (const [key, value] of Object.entries(raw.observed)) {
    if (!NAME.test(key)) return undefined;
    const fact = measure(value);
    if (fact === undefined) return undefined;
    observed[key] = fact;
  }
  if (!Array.isArray(raw.actions) || raw.actions.length > MAX_LIST) return undefined;
  const actions = raw.actions.flatMap((action): RefusalAction[] => {
    const parsed = parseAction(action);
    return parsed === undefined ? [] : [parsed];
  });
  if (actions.length !== raw.actions.length) return undefined;
  const error = sentence(raw.error, MAX_ERROR);
  if (error === undefined) return undefined;
  const facts: RefusalFacts = { code: raw.code, rule: raw.rule, parameters, faults, observed, passes, actions, error };
  return JSON.stringify(facts).length > MAX_REFUSAL_FACTS ? undefined : facts;
}
