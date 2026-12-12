// One refusal at a model-visible boundary, in one shape. A refusal is an answer, not a status code: it names the stable
// code and the rule responsible, every safe-to-report fault (so a caller with two mistakes is told both), the measured or
// redacted shape of what it sent, what already passed, and the typed moves that remain. It is deliberately small and
// closed: a caller that has to guess what "failed" meant starts again at the same place.
//
// What must never travel through it: the caller's own text (a title, a body, a path, a raw argument object), a private
// identifier or filesystem location, a credential, or a choice the caller is not allowed to make. Every field is
// code-owned. `error` is the sentence a model reads; it is the stable prior message of the boundary that raised it, which
// is why an existing caller keeps the wording it already had while new fields are added beside it.
//
// Actions are typed and closed. Each one is a move that already exists and is already available to this caller - retry the
// same call, retry after an instant, choose one of the values the tool itself offers, wait on children, do the work here,
// ask the owner, or read the tool's own description. None of them grants a capability: following a suggested action can
// never turn an unavailable capability into an authorized one.

const CODE = /^[a-z][a-z0-9_]{0,63}$/;
const RULE = /^[a-z][a-z0-9_]{0,31}(?:\.[a-z][a-z0-9_]{0,31}){0,3}$/;
const NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
// A value the tool itself offers (a catalog profile or Blueprint id): the same shape its own description lists, never a
// caller's string.
const OFFER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
// The same class the tool layer strips: C0/C1 controls and bidi overrides. They are invisible, so they cannot be part of a
// fact a person or a model is asked to read.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]|\p{Bidi_Control}/gu;
const MAX_ERROR = 1200;
const MAX_FACT = 240;
const MAX_ITEMS = 12;
// A measure is a value, never prose: an id, an instant, a revision, a shape name - one token. A string carrying whitespace is
// either a sentence this module already has a field for (`error`, `faults[].error`) or text the caller sent, and neither is a
// measurement. Refusing it here is what keeps `observed` from becoming a second place a refusal can leak text through.
const MEASURE = /^\S{1,240}$/;

const text = (value, max) => {
  const plain = String(value).toWellFormed().replace(CONTROL, '');
  return plain.length > max ? `${plain.slice(0, max - 1).toWellFormed()}…` : plain;
};

// A defect in the contract itself, never in a caller's input: the boundary passed a bad name, an untyped action or an
// object where a safe measure belongs. It fails closed before anything reaches a model, and it is never derived from
// request data, so it cannot quote it.
const invalid = what => new TypeError(`refusal contract: ${what}`);

const codeOf = (value, what) => {
  if (typeof value !== 'string' || !CODE.test(value)) throw invalid(`${what} must be a stable lowercase code`);
  return value;
};

const nameOf = (value, what) => {
  if (typeof value !== 'string' || !NAME.test(value)) throw invalid(`${what} must be a parameter name`);
  return value;
};

const listOf = (values, what) => {
  if (!Array.isArray(values)) throw invalid(`${what} must be an array`);
  return values.map(value => nameOf(value, what));
};

const offeredOf = (values, what) => {
  if (!Array.isArray(values)) throw invalid(`${what} must be an array`);
  return values.map(value => {
    if (typeof value !== 'string' || !OFFER.test(value)) throw invalid(`${what} must be ids this tool offers`);
    return value;
  });
};

const plain = (value, max, what) => {
  if (typeof value !== 'string' || value.length === 0) throw invalid(`${what} must be a non-empty string`);
  return text(value, max);
};

// A measure is a primitive or a flat list of primitives. Nested objects are refused: a refusal may publish what was
// measured, never a copy of what was sent.
const factOf = (value, what) => {
  if (typeof value === 'string') {
    if (!MEASURE.test(value)) throw invalid(`${what} must be one measured value, never a sentence`);
    return text(value, MAX_FACT);
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    if (value.length > MAX_ITEMS) throw invalid(`${what} carries too many values`);
    return value.map((item, index) => factOf(item, `${what}[${index}]`));
  }
  throw invalid(`${what} must be a string, a finite number, a boolean, or a list of those`);
};

const actionOf = (value, index) => {
  const what = `actions[${index}]`;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid(`${what} must be an object`);
  const { type } = value;
  switch (type) {
    case 'retry': {
      // The same call again, optionally after correcting the listed parameters. No value is carried: the caller supplies
      // its own.
      const keys = Object.keys(value);
      if (keys.some(key => key !== 'type' && key !== 'parameters')) throw invalid(`${what} has an unknown field`);
      const action = { type };
      if (value.parameters !== undefined) {
        const parameters = listOf(value.parameters, `${what}.parameters`);
        action.parameters = Object.freeze([...new Set(parameters)]);
      }
      return action;
    }
    case 'retry_after': {
      if (Object.keys(value).some(key => key !== 'type' && key !== 'at')) throw invalid(`${what} has an unknown field`);
      const at = plain(value.at, 32, `${what}.at`);
      if (!ISO.test(at) || !Number.isFinite(Date.parse(at))) throw invalid(`${what}.at must be an ISO 8601 instant`);
      return { type, at };
    }
    case 'use_offered': {
      if (Object.keys(value).some(key => !['type', 'parameter', 'values'].includes(key))) throw invalid(`${what} has an unknown field`);
      const parameter = nameOf(value.parameter, `${what}.parameter`);
      if (!Array.isArray(value.values) || value.values.length === 0) throw invalid(`${what}.values must be a non-empty list`);
      return { type, parameter, values: Object.freeze(offeredOf(value.values, `${what}.values`)) };
    }
    case 'wait_for_children':
    case 'do_in_this_task':
      if (Object.keys(value).length !== 1) throw invalid(`${what} takes no field`);
      return { type };
    case 'ask_owner': {
      if (Object.keys(value).some(key => key !== 'type' && key !== 'about')) throw invalid(`${what} has an unknown field`);
      const action = { type };
      if (value.about !== undefined) action.about = Object.freeze([...new Set(listOf(value.about, `${what}.about`))]);
      return action;
    }
    case 'inspect': {
      if (Object.keys(value).some(key => key !== 'type' && key !== 'target')) throw invalid(`${what} has an unknown field`);
      return { type, target: nameOf(value.target, `${what}.target`) };
    }
    default:
      throw invalid(`${what}.type is not a typed action`);
  }
};

// Build, validate and freeze one contract. The key order is fixed so a replayed call and its first answer serialise to the
// same bytes, which is what makes a retry comparable.
export function refusal({ code, rule, parameters = [], faults = [], observed = {}, passes = [], actions = [], error }) {
  if (typeof rule !== 'string' || !RULE.test(rule)) throw invalid('rule must be a stable dotted rule name');
  if (typeof error !== 'string' || error.trim().length === 0) throw invalid('error must be the refusal sentence');
  if (typeof observed !== 'object' || observed === null || Array.isArray(observed)) throw invalid('observed must be an object');
  const measures = {};
  for (const [key, value] of Object.entries(observed)) measures[nameOf(key, `observed.${key}`)] = factOf(value, `observed.${key}`);
  const reported = faults.map((fault, index) => {
    const what = `faults[${index}]`;
    if (typeof fault !== 'object' || fault === null || Array.isArray(fault)) throw invalid(`${what} must be an object`);
    const entry = { code: codeOf(fault.code, `${what}.code`) };
    if (fault.parameter !== undefined) entry.parameter = nameOf(fault.parameter, `${what}.parameter`);
    if (fault.error !== undefined) entry.error = plain(fault.error, MAX_ERROR, `${what}.error`);
    return Object.freeze(entry);
  });
  return Object.freeze({
    code: codeOf(code, 'code'),
    rule,
    parameters: Object.freeze([...new Set(listOf(parameters, 'parameters'))]),
    faults: Object.freeze(reported),
    observed: Object.freeze(measures),
    passes: Object.freeze([...new Set(listOf(passes, 'passes'))]),
    actions: Object.freeze(actions.map(actionOf)),
    error: text(error, MAX_ERROR),
  });
}

// Pi carries a tool error to the model as its text alone, so the contract is the message. The status code and the code stay
// on the Error for the caller that already reads them (and for the log), and are the same facts the body names.
export function refusalError(spec, statusCode = 400) {
  const contract = refusal(spec);
  return Object.assign(new Error(JSON.stringify(contract)), { statusCode, code: contract.code, refusal: contract });
}

// --- returning one on a tool result ------------------------------------------------------------------------------------
//
// A tool may answer a refusal instead of throwing one. Pi puts a returned result's `diagnostics` beside the fact that the
// call failed, persists that list as structured data, and renders it back to the model once as its `<harness>` block - so
// the contract is the diagnostic's message and the result carries no second copy of it in `output`. That is the whole
// reason this helper exists: a refusal merely printed as output left the authorized read nothing to bind to, while a
// refusal both printed and recorded would show the model the same facts twice. The code names this producer path exactly,
// so a reader can require it rather than infer a decision from visible text.
export const REFUSAL_DIAGNOSTIC = 'refusal';

/**
 * One refusal as a tool result: failed, with the whole contract as its single error diagnostic and no separate output.
 * Pi's own render is what turns that diagnostic into the model-visible text, exactly once.
 */
export function refusalResult(spec) {
  const contract = refusal(spec);
  return {
    output: [],
    isError: true,
    diagnostics: [{ severity: 'error', code: REFUSAL_DIAGNOSTIC, message: JSON.stringify(contract) }],
  };
}

// Read a contract back from an Error this module built (or a message a transport preserved). Anything else is undefined,
// so a caller that only knows the old sentence is never handed a half-parsed object.
export function refusalOf(error) {
  const raw = typeof error?.message === 'string' ? error.message : error;
  if (typeof raw !== 'string' || !raw.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      && typeof parsed.code === 'string' && typeof parsed.rule === 'string'
      && Array.isArray(parsed.parameters) && Array.isArray(parsed.faults) && Array.isArray(parsed.passes)
      && Array.isArray(parsed.actions) && typeof parsed.error === 'string'
      ? parsed : undefined;
  } catch {
    return undefined;
  }
}

// --- reading a refusal back out of the store ---------------------------------------------------------------------------
//
// The contract above is also a durable record: Pi carries a tool error to the model as its text, so a refused call is
// persisted - content, diagnostic and all - in the conversation store, and the Task detail is the read that finds it again
// long after the process that answered it is gone. Reading one back is a *narrower* boundary than writing one, so nothing
// here trusts the row. Every field passes the same builders that wrote it: an object that is not exactly a contract this
// module could have produced - a legacy sentence, a hand-edited record, another build's JSON that merely starts with `{`
// - is not a refusal the workspace may show, and the caller keeps the text it already had. The projection is closed
// (unknown fields are dropped, never forwarded), redacted, bounded, and either whole or absent: half a refusal is a wrong
// answer, not a partial one.

// One projected contract, as UTF-8 JSON. A contract is deliberately small - a code, a rule, a few names and sentences -
// and this is what stops a hand-edited or other-build record from crowding a transcript that carries 24 calls a row.
export const MAX_REFUSAL_FACTS = 4096;
// The longest text this module will parse at all. A recorded tool error is bounded well below this by the harness; anything
// longer is skipped rather than searched for a contract inside it.
export const MAX_REFUSAL_SOURCE = 16 * 1024;
const CONTRACT_KEYS = Object.freeze(['code', 'rule', 'parameters', 'faults', 'observed', 'passes', 'actions', 'error']);
const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);

// --- who may retain one -------------------------------------------------------------------------------------------------
//
// A diagnostic of the right shape is not evidence that *this* call was refused. A tool records its own diagnostics and may
// put any message there, an unoffered call is answered by the harness with an `invalid_arguments` of its own, and neither
// is a decision of the tool the row belongs to. So a contract is published only when everything agrees: the call's own
// name, the name Pi stored on its result, the diagnostic code the harness records for the path that raised it, and a rule
// a producer in this workspace actually writes for that tool.
//
// The table is exact, never a prefix and never a wildcard. Each entry names the tool, then the diagnostic code, then the
// rules that tool raises on that path. `prepareArguments` throws are recorded as `invalid_arguments`; a throw inside
// `execute` is recorded as `tool_error`; and a result built by `refusalResult` carries `REFUSAL_DIAGNOSTIC`. A producer
// that is not in this table is not published - the row is the generic failure it already was - so a new boundary adds its
// tool and rules here in the same commit that adds the refusal, and no reader has to guess whether a `foo.arguments` rule
// came from `foo`.
//
// `post_inbox` is deliberately absent: every call that carries a body is refused the payload projection before this is
// consulted (`tool-transcript.mjs`), because a refusal is persisted beside the private text it is about. Its yield refusal
// is still returned as visible output rather than a retained diagnostic, so it stays private for the same reason.
export const REFUSAL_PRODUCERS = Object.freeze({
  create_task: Object.freeze({
    invalid_arguments: Object.freeze(['create_task.arguments', 'create_task.blueprint_revision']),
    tool_error: Object.freeze([
      'create_task.arguments', 'create_task.blueprint_revision', 'create_task.catalog',
      'create_task.fan_out', 'create_task.schedule', 'create_task.profile_availability',
    ]),
  }),
  // A wait answers every refusal through `refusalResult`, so all of its decision paths are retained under the one
  // producer code. The rules are the ledger's own fences and this boundary's round and authority checks, never a rule it
  // merely repeated from another tool.
  wait_for_children: Object.freeze({
    [REFUSAL_DIAGNOSTIC]: Object.freeze([
      'wait_for_children.round', 'wait_for_children.authority', 'wait_for_children.admission',
      'wait_for_children.children', 'wait_for_children.unavailable',
    ]),
  }),
  // The two post-yield denials that are not a payload call. `post_inbox.yield` is absent on purpose: it is still output-only.
  report_progress: Object.freeze({ [REFUSAL_DIAGNOSTIC]: Object.freeze(['report_progress.yield']) }),
  // The yield denial and both structural finish-evidence denials are returned through the same producer path; a refused
  // finish is still recorded as `finish_rejected` and never as an accepted finish.
  finish: Object.freeze({
    [REFUSAL_DIAGNOSTIC]: Object.freeze(['finish.yield', 'finish.evidence', 'finish.pull_request']),
  }),
});

const producerRules = tool => typeof tool === 'string' && Object.hasOwn(REFUSAL_PRODUCERS, tool) ? REFUSAL_PRODUCERS[tool] : undefined;

/** Whether `tool` raises `rule` on the harness code `code` - the exact binding a retained diagnostic must satisfy. */
export function refusalRuleFor(tool, code, rule) {
  const byCode = producerRules(tool);
  const rules = byCode !== undefined && typeof code === 'string' && Object.hasOwn(byCode, code) ? byCode[code] : undefined;
  return Array.isArray(rules) && rules.includes(rule);
}

/**
 * Whether `tool` raises `rule` on any of its paths. This is the weaker check for a reader that cannot see the harness code
 * (the relay's Task transcript), so it still refuses a rule this tool never writes; the worker applies the exact one.
 */
export function refusalRuleSupported(tool, rule) {
  const byCode = producerRules(tool);
  return byCode !== undefined && Object.values(byCode).some(rules => rules.includes(rule));
}

// Every string in the projection passes the caller's redactor, because the ids a refusal measured - a profile, a Blueprint,
// a revision - are still this worker's own text, and redaction is the rule every owner-visible projection follows. A
// redactor that throws leaves no facts rather than unredacted ones.
function redacted(value, redact) {
  if (typeof value === 'string') return text(redact(value), MAX_ERROR);
  if (Array.isArray(value)) return Object.freeze(value.map(each => redacted(each, redact)));
  if (isObject(value)) {
    return Object.freeze(Object.fromEntries(Object.entries(value).map(([key, each]) => [key, redacted(each, redact)])));
  }
  return value;
}

/**
 * The facts one retained refusal may publish, or `undefined` when the value is not a contract this module wrote. Accepts
 * the contract itself or a text a reader already unwrapped (the error the harness recorded), so the worker and the relay
 * both validate through the same builder.
 */
export function refusalFacts(value, redact = plain => plain) {
  let record = value;
  if (typeof value === 'string') {
    if (value.length > MAX_REFUSAL_SOURCE) return undefined;
    try { record = JSON.parse(value); } catch { return undefined; }
  }
  if (!isObject(record) || !CONTRACT_KEYS.every(key => Object.hasOwn(record, key))) return undefined;
  const { parameters, faults, passes, actions, observed } = record;
  // A count above the contract's own item bound is refused rather than trimmed: dropping the thirteenth fault would publish
  // a refusal that says it found fewer mistakes than it did.
  if (![parameters, faults, passes, actions].every(list => Array.isArray(list) && list.length <= MAX_ITEMS)) return undefined;
  if (!isObject(observed) || Object.keys(observed).length > MAX_ITEMS) return undefined;
  let contract;
  try {
    contract = refusal({ code: record.code, rule: record.rule, parameters, faults, observed, passes, actions, error: record.error });
  } catch { return undefined; }
  let facts;
  try { facts = redacted(contract, redact); } catch { return undefined; }
  const bytes = Buffer.byteLength(JSON.stringify(facts), 'utf8');
  return bytes > MAX_REFUSAL_FACTS ? undefined : facts;
}

/**
 * A whole contract, bound to the call it is claimed to belong to: `tool` is the call's own name and `code` the harness code
 * on its error diagnostic. Anything else - a contract another tool recorded, a rule this tool does not raise on this path,
 * a malformed record - is `undefined`, so the caller keeps the generic error it already had.
 */
export function retainedRefusal(value, { tool, code, redact = plain => plain } = {}) {
  const facts = refusalFacts(value, redact);
  if (!facts) return undefined;
  return refusalRuleFor(tool, code, facts.rule) ? facts : undefined;
}
