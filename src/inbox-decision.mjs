import { createHash } from 'node:crypto';
import { isPrincipal } from './principal.mjs';

export const MIN_INBOX_CHOICES = 2;
export const MAX_INBOX_CHOICES = 3;
export const MAX_CHOICE_LABEL = 80;
export const MAX_OFFER_AUDIENCE = 16;

const CHOICE_ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;
// The ledger's own item ID (a Task Inbox item is `task_inbox_items.id`), which is also the second half of the Inbox's card
// key for that row (`cardKey` in `web/features/inbox/model.ts`).
const ITEM_ID = /^[0-9a-f]{32}$/;
const CHOICE_KEYS = new Set(['id', 'label', 'recommended']);
const RESPOND_KEYS = new Set(['answer', 'decline', 'choiceId', 'offerRevision']);
const OFFER_REVISION = /^[0-9a-f]{64}$/;
const unsafe = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]|\p{Bidi_Control}/gu;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Validate and normalise typed choices for `post_inbox` and `store.park`.
 * Returns `{ ok: true, choices }` or `{ ok: false, error }` with code-owned
 * sentences that never echo caller-supplied text.
 */
export function validateInboxChoices(choices, { redact } = {}) {
  if (!Array.isArray(choices)) {
    return { ok: false, error: `choices must be an array of ${MIN_INBOX_CHOICES} or ${MAX_INBOX_CHOICES} entries.` };
  }
  if (choices.length < MIN_INBOX_CHOICES || choices.length > MAX_INBOX_CHOICES) {
    return { ok: false, error: `choices must contain ${MIN_INBOX_CHOICES} or ${MAX_INBOX_CHOICES} entries.` };
  }
  const seenIds = new Set();
  const normalized = [];
  let recommendedCount = 0;

  for (const entry of choices) {
    if (!isObject(entry)) {
      return { ok: false, error: 'Each choice must be an object with id, label, and optional recommended.' };
    }
    if (Object.keys(entry).some(key => !CHOICE_KEYS.has(key))) {
      return { ok: false, error: 'Each choice may only contain id, label, and recommended.' };
    }
    if (typeof entry.id !== 'string' || !CHOICE_ID.test(entry.id)) {
      return { ok: false, error: 'Each choice id must match ^[a-z0-9][a-z0-9_-]{0,39}$.' };
    }
    if (seenIds.has(entry.id)) {
      return { ok: false, error: 'Each choice id must be unique.' };
    }
    seenIds.add(entry.id);

    if (typeof entry.label !== 'string') {
      return { ok: false, error: 'Each choice label must be non-empty plain text.' };
    }
    if (/[\r\n]/.test(entry.label)) {
      return { ok: false, error: 'Each choice label must be single-line plain text.' };
    }
    const rawLabel = typeof redact === 'function' ? String(redact(entry.label)) : entry.label;
    const cleaned = rawLabel.toWellFormed().replace(unsafe, '').trim();
    if (cleaned.length === 0) {
      return { ok: false, error: 'Each choice label must be non-empty plain text.' };
    }
    if (cleaned.length > MAX_CHOICE_LABEL) {
      return { ok: false, error: `Each choice label must be ${MAX_CHOICE_LABEL} characters or fewer.` };
    }
    if (entry.recommended !== undefined && typeof entry.recommended !== 'boolean') {
      return { ok: false, error: 'choice recommended must be a boolean.' };
    }
    const recommended = entry.recommended === true;
    if (recommended) recommendedCount += 1;
    normalized.push({ id: entry.id, label: cleaned, ...(recommended && { recommended: true }) });
  }

  if (recommendedCount !== 1) {
    return { ok: false, error: 'Exactly one choice must have recommended: true.' };
  }
  return { ok: true, choices: normalized };
}

/**
 * Validate and normalise the offer audience list, defaulting to `[defaultOwner]`.
 */
export function validateOfferAudience(audience, defaultOwner) {
  if (audience === undefined) {
    if (typeof defaultOwner !== 'string' || !isPrincipal(defaultOwner)) {
      return { ok: false, error: 'Offer audience requires a valid principal.' };
    }
    return { ok: true, audience: [defaultOwner] };
  }
  if (!Array.isArray(audience) || audience.length === 0 || audience.length > MAX_OFFER_AUDIENCE) {
    return { ok: false, error: `audience must be a non-empty array of at most ${MAX_OFFER_AUDIENCE} principals.` };
  }
  const unique = new Set();
  for (const member of audience) {
    if (typeof member !== 'string' || !isPrincipal(member)) {
      return { ok: false, error: 'Each audience entry must be a valid principal.' };
    }
    unique.add(member);
  }
  return { ok: true, audience: [...unique].sort() };
}

/**
 * Compute the immutable SHA-256 hex revision of a parked Inbox offer.
 */
export function computeOfferRevision({
  taskId,
  itemId,
  executionId,
  kind,
  title,
  bodyDigest,
  choices,
  audience,
  author,
}) {
  return createHash('sha256')
    .update(
      JSON.stringify({
        taskId,
        itemId,
        executionId,
        kind,
        title,
        bodyDigest,
        choices: choices ?? null,
        audience,
        author,
      }),
      'utf8',
    )
    .digest('hex');
}

/**
 * Deterministic digest for exact-action `inbox.respond` approval tokens.
 */
export function inboxDecisionDigest({
  taskId,
  itemId,
  offerRevision = null,
  action,
  choiceId = null,
  answer = null,
}) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'manolo.inbox.respond',
        taskId,
        itemId,
        offerRevision ?? null,
        action,
        choiceId ?? null,
        answer ?? null,
      ]),
      'utf8',
    )
    .digest('hex');
}

/**
 * Parse and validate the JSON body accepted by both relay and worker Inbox respond routes.
 */
export function normalizeRespondPayload(body, { maxAnswer = 4000 } = {}) {
  if (!isObject(body)) return undefined;
  if (Object.keys(body).some(key => !RESPOND_KEYS.has(key))) return undefined;

  let offerRevision;
  if (body.offerRevision !== undefined) {
    if (!isValidOfferRevision(body.offerRevision)) {
      return undefined;
    }
    offerRevision = body.offerRevision;
  }

  if (body.decline !== undefined) {
    if (body.decline !== true || body.answer !== undefined || body.choiceId !== undefined) return undefined;
    return {
      action: 'decline',
      answer: null,
      ...(offerRevision !== undefined && { offerRevision }),
      forwarded: { decline: true, ...(offerRevision !== undefined && { offerRevision }) },
    };
  }

  if (body.choiceId !== undefined) {
    if (typeof body.choiceId !== 'string' || !CHOICE_ID.test(body.choiceId)) return undefined;
    let answer;
    if (body.answer !== undefined) {
      if (typeof body.answer !== 'string' || body.answer.length > maxAnswer) return undefined;
      if (body.answer.trim().length > 0) answer = body.answer;
    }
    return {
      action: 'answer',
      choiceId: body.choiceId,
      answer: answer ?? null,
      ...(offerRevision !== undefined && { offerRevision }),
      forwarded: {
        choiceId: body.choiceId,
        ...(offerRevision !== undefined && { offerRevision }),
        ...(answer !== undefined && { answer }),
      },
    };
  }

  if (typeof body.answer !== 'string' || body.answer.trim().length === 0 || body.answer.length > maxAnswer) {
    return undefined;
  }
  return {
    action: 'answer',
    answer: body.answer,
    ...(offerRevision !== undefined && { offerRevision }),
    forwarded: {
      answer: body.answer,
      ...(offerRevision !== undefined && { offerRevision }),
    },
  };
}

export function isValidChoiceId(value) {
  return typeof value === 'string' && CHOICE_ID.test(value);
}

export function isValidOfferRevision(value) {
  return typeof value === 'string' && OFFER_REVISION.test(value);
}

/**
 * The Web Inbox card that carries one offer: `/?inbox=task:<itemId>`, the key the Inbox itself mints for a Task item
 * (`cardKey` in `web/features/inbox/model.ts`, read back by `web/app/inbox-target.ts`). Only the configured **origin** is
 * used, so a value that is not an origin produces no link at all rather than a link somewhere else. The URL names a card
 * and grants nothing: the page still asks for an owner session, and every read and the response itself still apply the
 * offer's audience, active membership and non-self-approval.
 */
export function inboxDecisionUrl(origin, itemId) {
  if (typeof itemId !== 'string' || !ITEM_ID.test(itemId)) return undefined;
  if (typeof origin !== 'string' || origin.length === 0) return undefined;
  let url;
  try {
    url = new URL(origin);
  } catch {
    return undefined;
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      (url.pathname !== '/' && url.pathname !== '')) return undefined;
  return `${url.origin}/?inbox=task:${itemId}`;
}

/**
 * What a messaging surface adds to an Inbox notice: one sentence that says where the offer is decided and that a reply in
 * chat is not that decision, then the exact card's link. It carries nothing of the offer - no body, no choices, no
 * revision, no receipt - because a transport shows text to whoever is in that chat, and the offer is answered on the
 * authenticated page the link names. An origin that is not one produces no sentence, so a pod without a public URL keeps
 * the notice it always wrote instead of pointing a reader at a half-built address.
 */
export function inboxTransportHint(origin, itemId) {
  const url = inboxDecisionUrl(origin, itemId);
  return url === undefined ? '' : ` Decide in the Web Inbox (a reply here is not a decision): ${url}`;
}
