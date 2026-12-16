import { isBrowserOwner } from './principal.mjs';
import { BLUEPRINT_ID, TASK_CATALOG_LIMIT } from './work-blueprints.mjs';
import { MAX_PLAN_TASKS } from './plan-declaration.mjs';

// Host-only adapter. `current(key)` reads the Pi turn, local grant and active execution inputs for that
// stored turn key. Pass each result directly to the ledger; never cache the options or return them to a model.
const BOARD = 'private/plan';
const WORKER_ID = /^[A-Za-z0-9_-]{1,128}$/;
const BOARD_PRINCIPAL = /^[a-z][a-z0-9_-]{0,31}:[a-z][a-z0-9_-]{0,31}:[a-z][a-z0-9_-]{0,63}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const PLAN_ID = /^[A-Za-z0-9_-]{1,128}$/;
const OFFER_FIELDS = ['offerId', 'declaration'];
const DECISION_FIELDS = ['offerId', 'digest', 'decision', 'token'];
const CURRENT_FIELDS = ['turn', 'grant', 'catalog', 'globalContextRevision'];
const GRANT_FIELDS = ['owner', 'agent', 'planAgent', 'board', 'canPost', 'canLabel', 'maxTasks', 'allowedBlueprints'];
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isPlain = value => isObject(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const fail = message => { throw new TypeError(message); };
const exactFields = (value, allowed) => isPlain(value)
  && Reflect.ownKeys(value).every(key => typeof key === 'string' && allowed.includes(key))
  && allowed.every(key => Object.hasOwn(value, key));
const validId = value => typeof value === 'number'
  ? Number.isSafeInteger(value) && value > 0
  : typeof value === 'string' && value.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(value);

function validGrant(grant) {
  if (!exactFields(grant, GRANT_FIELDS) || !isBrowserOwner(grant.owner)
      || typeof grant.agent !== 'string' || !WORKER_ID.test(grant.agent)
      || typeof grant.planAgent !== 'string' || !BOARD_PRINCIPAL.test(grant.planAgent)
      || grant.board !== BOARD || grant.canPost !== true || grant.canLabel !== true
      || !Number.isSafeInteger(grant.maxTasks) || grant.maxTasks < 1 || grant.maxTasks > MAX_PLAN_TASKS
      || !Array.isArray(grant.allowedBlueprints) || grant.allowedBlueprints.length === 0
      || grant.allowedBlueprints.length > TASK_CATALOG_LIMIT) return false;
  const seen = new Set();
  for (const id of grant.allowedBlueprints) {
    if (typeof id !== 'string' || !BLUEPRINT_ID.test(id) || seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

// Read the worker's opt-in MANOLO_PRIVATE_PLAN_GRANT environment value. Invalid input fails closed
// without echoing any raw grant data; the returned grant is immutable.
export function readPrivatePlanGrant(raw, { owners, agent } = {}) {
  if (raw === undefined || raw === '') return undefined;
  if (typeof raw !== 'string') fail('MANOLO_PRIVATE_PLAN_GRANT must be JSON text');
  if (Buffer.byteLength(raw, 'utf8') > 4096) fail('MANOLO_PRIVATE_PLAN_GRANT is too large');
  if (!(owners instanceof Set)) fail('private plan grant owners must be a Set');
  if (typeof agent !== 'string' || !WORKER_ID.test(agent)) fail('private plan grant worker agent is invalid');
  let grant;
  try { grant = JSON.parse(raw); } catch { fail('MANOLO_PRIVATE_PLAN_GRANT is not valid JSON'); }
  if (!validGrant(grant) || !owners.has(grant.owner) || grant.agent !== agent) {
    fail('MANOLO_PRIVATE_PLAN_GRANT is not a valid private plan grant for this worker');
  }
  // The validated shape is flat: one object and one array of strings. JSON.parse drops duplicate
  // members, but each still contributes a colon outside a JSON string (even for escaped key names).
  const separators = raw.replace(/"(?:[^"\\]|\\.)*"/g, '').match(/:/g);
  if (separators?.length !== GRANT_FIELDS.length) fail('MANOLO_PRIVATE_PLAN_GRANT repeats a member name');
  Object.freeze(grant.allowedBlueprints);
  return Object.freeze(grant);
}

export function createPrivatePlanAuthority({ owner, agent, planAgent, admission } = {}) {
  if (!isBrowserOwner(owner) || typeof agent !== 'string' || !WORKER_ID.test(agent)
      || typeof planAgent !== 'string' || !BOARD_PRINCIPAL.test(planAgent)) fail('invalid private plan identities');
  if (!admission || typeof admission.verifyApproval !== 'function') fail('admission verifier is required');
  return Object.freeze({ owner, agent, planOwner: owner, planAgent, admission });
}

export function createPrivatePlanPolicy({ owner, agent, planAgent, admission, turnStore, current, sharedTarget } = {}) {
  const planAuthority = createPrivatePlanAuthority({ owner, agent, planAgent, admission });
  if (!turnStore || ['scopeOf', 'sessionKey', 'row', 'piTurn'].some(key => typeof turnStore[key] !== 'function')) {
    fail('turnStore is required');
  }
  if (typeof current !== 'function') fail('current must be a function');

  function live(originTurnId) {
    if (typeof originTurnId !== 'string' || originTurnId.length === 0) fail('originTurnId is required');
    const found = turnStore.scopeOf({ turnId: originTurnId });
    if (!found || found.owner !== owner || found.agent !== agent || typeof found.id !== 'string') {
      fail('origin turn belongs to another scope');
    }
    const row = turnStore.row({ owner, agent, id: found.id });
    if (!row || turnStore.piTurn(row) !== originTurnId) fail('origin turn key is not current');
    const scope = turnStore.sessionKey({ owner, agent });
    if (typeof scope !== 'string' || scope.length === 0) fail('session scope is required');
    const snapshot = current(originTurnId);
    if (snapshot && typeof snapshot.then === 'function') fail('current must be synchronous');
    if (!exactFields(snapshot, CURRENT_FIELDS)) fail('current must return turn, grant, catalog and globalContextRevision');
    const { turn, grant, catalog, globalContextRevision } = snapshot;
    if (!isObject(turn) || turn.workSessions !== true || turn.isRoom !== false || turn.sessionId !== scope) {
      fail('origin turn is not a private work-session turn');
    }
    if (!validId(turn.conversationId) || !validId(turn.submissionId)) fail('turn needs valid conversation and submission ids');
    if (globalContextRevision !== null
        && (typeof globalContextRevision !== 'string' || !SHA256.test(globalContextRevision))) {
      fail('globalContextRevision must be sha256 or null');
    }
    if (!validGrant(grant) || grant.owner !== owner || grant.agent !== agent
        || grant.planAgent !== planAgent) fail('plan grant is invalid or revoked');
    if (!isObject(catalog) || !(catalog.blueprints instanceof Map || isPlain(catalog.blueprints))) {
      fail('catalog blueprints are required');
    }
    const { blueprints } = catalog;
    const allowedBlueprints = grant.allowedBlueprints.filter(id => {
      if (sharedTarget && !sharedTarget.allowedBlueprints.includes(id)) return false;
      const recipe = blueprints instanceof Map ? blueprints.get(id)
        : (Object.hasOwn(blueprints, id) ? blueprints[id] : undefined);
      return recipe?.role === 'task' && !recipe.orchestrator && !recipe.legacy;
    });
    if (allowedBlueprints.length === 0) fail('plan grant allows no task Blueprint');
    return { originTurnId, scope, parentSessionId: String(turn.conversationId), grant, catalog,
      globalContextRevision, allowedBlueprints };
  }

  // `consent` here is a policy ceiling for the validator. Only the ledger verifies the signed decision.
  const board = sharedTarget?.board ?? BOARD;
  const channel = sharedTarget?.channel ?? BOARD;
  const actor = sharedTarget ? `${planAgent}+${sharedTarget.profile}` : planAgent;
  function optionsFor(state) {
    const maxTasks = Math.min(state.grant.maxTasks, sharedTarget?.maxTasks ?? MAX_PLAN_TASKS);
    return {
      catalog: state.catalog, owner, agent: planAgent, actor,
      ...(sharedTarget && { sharedTarget }),
      identities: { agents: [planAgent], actors: [actor] },
      access: { authorized: true, principal: planAgent, board, canPost: true, canLabel: true },
      consent: { granted: true, grantedBy: owner, board, maxTasks },
      policy: { requiredChannel: channel, maxTasks, allowedBlueprints: state.allowedBlueprints },
      channel, globalContextRevision: state.globalContextRevision, finishRequired: true,
      parentSessionId: state.parentSessionId, originTurnId: state.originTurnId,
    };
  }

  function checkDeclaration(declaration) {
    if (!isPlain(declaration)) fail('declaration must be a plan object');
    if (declaration.board !== board) fail('plan board must be ' + board);
    if (Object.hasOwn(declaration, 'channel') && declaration.channel !== channel) fail('plan channel must be ' + channel);
    if (Object.hasOwn(declaration, 'agent') || Object.hasOwn(declaration, 'actor')) fail('declaration agent/actor are not allowed');
    if (Array.isArray(declaration.tasks)) {
      for (const step of declaration.tasks) {
        if (isObject(step) && (Object.hasOwn(step, 'actor') || Object.hasOwn(step, 'for'))) fail('step actor/for are not allowed');
      }
    }
  }

  function offerInput(originTurnId, request) {
    if (arguments.length !== 2) fail('offerInput takes originTurnId and request data only');
    const state = live(originTurnId);
    if (!exactFields(request, OFFER_FIELDS)) fail('offer data has unknown or missing fields');
    if (typeof request.offerId !== 'string' || !PLAN_ID.test(request.offerId)) fail('offerId is invalid');
    checkDeclaration(request.declaration);
    return { declaration: request.declaration, options: optionsFor(state), scope: state.scope,
      parentSessionId: state.parentSessionId, originTurnId, owner, agent: planAgent, offerId: request.offerId };
  }

  // Reviewing a stored offer reuses the same live turn, grant, catalog and revision checks as an offer.
  function reviewInput(originTurnId, offerId) {
    if (arguments.length !== 2) fail('reviewInput takes originTurnId and offerId only');
    const state = live(originTurnId);
    if (typeof offerId !== 'string' || !PLAN_ID.test(offerId)) fail('offerId is invalid');
    return { scope: state.scope, options: optionsFor(state), offerId };
  }

  function decisionInput(originTurnId, request) {
    if (arguments.length !== 2) fail('decisionInput takes originTurnId and request data only');
    const state = live(originTurnId);
    if (!exactFields(request, DECISION_FIELDS)) fail('decision data has unknown or missing fields');
    if (typeof request.offerId !== 'string' || request.offerId.length === 0
        || typeof request.digest !== 'string' || typeof request.decision !== 'string'
        || typeof request.token !== 'string' || request.token.length === 0) fail('decision data is incomplete');
    return { offerId: request.offerId, digest: request.digest, decision: request.decision,
      token: request.token, scope: state.scope, options: optionsFor(state) };
  }

  return Object.freeze({
    planAuthority,
    offerInput,
    reviewInput,
    decisionInput,
  });
}
