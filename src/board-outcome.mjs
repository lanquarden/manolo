import { verify } from 'node:crypto';

// A v1 result is one bounded Board task note. No JSON objects, extension
// fields or identity strings from the thread enter the presentation model.
const version = 'manolo.outcome.v1';
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const alias = value => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,62}$/.test(value);
const codes = new Set(['passed', 'approved', 'changes_requested', 'rejected']);
export const isOutcomeCode = value => codes.has(value);

export function outcomeNote({ agent, actor, blueprint, catalogRevision, revision, profile, model, outcome }, commitment) {
  if (![agent, actor, blueprint, profile, model].every(alias)
      || ![catalogRevision, revision, commitment].every(digest) || !isOutcomeCode(outcome)) {
    throw new Error('Invalid public outcome');
  }
  return [version, agent, actor, blueprint, catalogRevision, revision, profile, model, outcome, commitment].join(':');
}

// The Board instance is stable across a URL change, but must change on
// replacement. Bind the raw assigned actor too: remapping an alias invalidates
// old results. Never include a mutable requested label in the attestation.
export function outcomeBytes({ instance, board, channel, id, epoch, assigned }, note) {
  return Buffer.from(JSON.stringify([instance, board, channel, id, epoch, assigned, note]));
}

export function parseOutcome(result) {
  if (typeof result !== 'string' || result.length > 1000) return null;
  const fields = result.split(':');
  if (fields.length !== 11 || fields[0] !== version) return null;
  const [, agent, actor, blueprint, catalogRevision, revision, profile, model, outcome, commitment, signature] = fields;
  const facts = { agent, actor, blueprint, catalogRevision, revision, profile, model, outcome };
  if (!/^[\w-]{86}$/.test(signature)) return null;
  const bytes = Buffer.from(signature, 'base64url');
  if (bytes.toString('base64url') !== signature) return null;
  try {
    return { facts, commitment, note: outcomeNote(facts, commitment), signature: bytes };
  } catch {
    return null;
  }
}

// Only called on authorized, validated roots. No trust, unsupported format,
// or stale evidence leaves an ordinary Board card, not a verified outcome.
export function verifiedOutcome({ board, channel, verification }, { id, task }) {
  if (!verification || task.state !== 'completed' || task.epoch < 1 || task.claim !== null) return null;
  const parsed = parseOutcome(task.result);
  if (!parsed) return null;
  const { facts, note, signature } = parsed;
  const publisher = verification.publishers.get(facts.actor);
  if (!publisher || publisher.agent !== facts.agent || publisher.identity !== task.for
      || !publisher.allowed.has([facts.blueprint, facts.profile, facts.model].join(':'))) return null;
  const scope = { instance: verification.instance, board, channel, id, epoch: task.epoch, assigned: task.for };
  return verify(null, outcomeBytes(scope, note), publisher.key, signature) ? facts : null;
}
