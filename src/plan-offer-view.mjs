import { parseUtf8Json } from './http-body.mjs';
import { isNormalizedPlanGraph } from './plan-declaration.mjs';
import { BLUEPRINT_ID } from './work-blueprints.mjs';

// Worker replies are parsed JSON. Check exact fields at every level before letting any of it
// reach an owner, including after a worker upgrade that adds new, potentially private fields.
const receiptFields = ['offerId', 'digest'];
const reviewFields = [...receiptFields, 'board', 'channel', 'finishRequired', 'decision', 'steps'];
const stepFields = [
  'key', 'assignment', 'blueprint', 'needs', 'inputs', 'requires',
  'model', 'catalogRevision', 'snapshotRevision', 'tools', 'repository',
];
const exact = (value, fields) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value))
  && Reflect.ownKeys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
const sha256 = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const matchesOffer = (raw, offerId) => typeof offerId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(offerId)
  && raw.offerId === offerId && sha256(raw.digest);

export function planOfferReceipt(raw, offerId) {
  if (exact(raw, receiptFields) && matchesOffer(raw, offerId)) return { offerId, digest: raw.digest };
}

// Both hops accept one unambiguous answer. Neither valid key nor value contains a colon, so a third
// separator also catches duplicate members (including escaped names) that JSON.parse would overwrite.
export function parsePlanDecision(bytes) {
  const body = parseUtf8Json(bytes);
  if (!exact(body, ['decision', 'digest']) || !sha256(body.digest)
      || !['approve', 'decline'].includes(body.decision) || bytes.toString('utf8').split(':').length !== 3) {
    throw new TypeError('Invalid plan decision');
  }
  return body;
}

export function planDecisionReceipt(raw, offerId, { digest, decision }) {
  if (!exact(raw, [...receiptFields, 'decision', 'planId']) || !matchesOffer(raw, offerId)
      || raw.digest !== digest || raw.decision !== decision) return;
  if (decision === 'approve' ? typeof raw.planId === 'string' && /^[a-f0-9]{32}$/.test(raw.planId)
    : decision === 'decline' && raw.planId === null) return raw;
}

function planDestination({ board, channel }) {
  if (board === 'private/plan') return channel === board;
  return typeof board === 'string' && /^shared\/[a-z][a-z0-9_-]{0,62}$/.test(board)
    && typeof channel === 'string' && channel.length <= 128
    && channel.split('/').every(segment => /^[a-z][a-z0-9_-]{0,62}$/.test(segment));
}

export function planOfferReview(raw, offerId) {
  const sharedApproval = raw?.board !== 'private/plan' && raw?.decision === 'approve';
  if (!exact(raw, sharedApproval ? [...reviewFields, 'filing'] : reviewFields)
      || (sharedApproval && !['pending', 'linked'].includes(raw.filing)) || !matchesOffer(raw, offerId)
      || !planDestination(raw) || raw.finishRequired !== true
      || ![null, 'approve', 'decline'].includes(raw.decision) || !isNormalizedPlanGraph(raw.steps)) return;
  for (const step of raw.steps) {
    if (!exact(step, stepFields) || !sha256(step.catalogRevision) || !sha256(step.snapshotRevision)) return;
    if (!exact(step.model, ['profile', 'model']) && !exact(step.model, ['profile', 'model', 'thinkingLevel'])) return;
    const { tools, repository } = step;
    if (repository !== null && (typeof repository !== 'string' || !BLUEPRINT_ID.test(repository))) return;
    if (!Array.isArray(tools) || !tools.length || tools.length > 64 || new Set(tools).size !== tools.length) return;
    for (const tool of tools) if (typeof tool !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(tool)) return;
  }
  return raw;
}
