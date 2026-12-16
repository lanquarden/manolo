import { createHash, verify } from 'node:crypto';

// A v1 result is one bounded Board task note. No JSON objects, extension
// fields or identity strings from the thread enter the presentation model.
const legacy = 'manolo.outcome.v1';
const bound = 'manolo.outcome.v2';
const resumed = 'manolo.outcome.v3';
const versions = [legacy, bound, resumed];
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const alias = value => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,62}$/.test(value);
const codes = new Set(['passed', 'approved', 'changes_requested', 'rejected']);
export const isOutcomeCode = value => codes.has(value);

export function outcomeNote({ agent, actor, blueprint, catalogRevision, revision, profile, model, outcome }, commitment, version = legacy) {
  if (!versions.includes(version) || ![agent, actor, blueprint, profile, model].every(alias)
      || ![catalogRevision, revision, commitment].every(digest) || !isOutcomeCode(outcome)) {
    throw new Error('Invalid public outcome');
  }
  return [version, agent, actor, blueprint, catalogRevision, revision, profile, model, outcome, commitment].join(':');
}

// The Board instance is stable across a URL change, but must change on
// replacement. Bind the raw assigned actor too: remapping an alias invalidates
// old results. Never include a mutable requested label in the attestation.
export function outcomeBytes({ instance, board, channel, id, epoch, assigned, input }, note) {
  const bytes = [instance, board, channel, id, epoch, assigned, note];
  // Bind the exact root text, not an editable label or a digest published separately.
  if (!note.startsWith(legacy + ':')) bytes.push(input);
  return Buffer.from(JSON.stringify(bytes));
}

export function parseOutcome(result) {
  if (typeof result !== 'string' || result.length > 1000) return null;
  const fields = result.split(':');
  if (fields.length !== 11 || !versions.includes(fields[0])) return null;
  const [, agent, actor, blueprint, catalogRevision, revision, profile, model, outcome, commitment, signature] = fields;
  const facts = { agent, actor, blueprint, catalogRevision, revision, profile, model, outcome };
  if (!/^[\w-]{86}$/.test(signature)) return null;
  const bytes = Buffer.from(signature, 'base64url');
  if (bytes.toString('base64url') !== signature) return null;
  try {
    return { facts, commitment, note: outcomeNote(facts, commitment, fields[0]), signature: bytes };
  } catch {
    return null;
  }
}

// The only locator that may cross from the relay to its owner's worker.
// Include the endpoint too: a clone of the same Board at another address
// cannot supply the receipt for an unchanged worker grant.
export function outcomeLocator(url, result) {
  return createHash('sha256').update(JSON.stringify(['manolo.board.link.v1', url, result])).digest('hex');
}

// Only called on authorized, validated roots. No trust, unsupported format,
// or stale evidence leaves an ordinary Board card, not a verified outcome.
export function verifiedOutcome({ board, channel, verification }, { id, task, text }) {
  if (!verification || task.state !== 'completed' || task.epoch < 1 || task.claim !== null) return null;
  const parsed = parseOutcome(task.result);
  if (!parsed) return null;
  const { facts, note, signature } = parsed;
  const publisher = verification.publishers.get(facts.actor);
  if (!publisher || publisher.agent !== facts.agent || publisher.identity !== task.for
      || !publisher.allowed.has([facts.blueprint, facts.profile, facts.model].join(':'))) return null;
  if (!note.startsWith(legacy + ':') && (typeof text !== 'string' || !Number.isSafeInteger(task.epoch)
      || (note.startsWith(bound + ':') ? task.epoch !== 1 : task.epoch < 2)
      || task.owner !== task.for.split('+')[0] || !Array.isArray(task.needs) || task.needs.length)) return null;
  const scope = { instance: verification.instance, board, channel, id, epoch: task.epoch, assigned: task.for, input: text };
  return verify(null, outcomeBytes(scope, note), publisher.key, signature) ? facts : null;
}
