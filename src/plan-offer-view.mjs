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

export function planOfferReview(raw, offerId) {
  if (!exact(raw, reviewFields) || !matchesOffer(raw, offerId)
      || raw.board !== 'private/plan' || raw.channel !== raw.board || raw.finishRequired !== true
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
