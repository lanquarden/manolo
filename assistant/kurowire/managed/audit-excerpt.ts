// Pure projection of one server-fetched Roam 1.12 entry. Not an access check.
// This file is also suitable for appending to audit-events.ts (no imports).
type ExcerptTarget = {
  conversation: string;
  start: number;
  end: number;
  entry: number;
  owner?: string;
  mode?: string;
  kind?: string;
};
type ExcerptGrant = ExcerptTarget & {
  mode: string;
  owner: string;
  session: string;
  kind: string;
  approvedText?: string;
};
type ExcerptSource = { session: string; conversation: string; owner: string; provenance: string };

// Only plain native JSON. Reject unknown siblings, especially chat digests,
// mention expansions, drawn inputs, edits, mixed messages and hidden blocks.
function excerptRecord(value: unknown, fields: string[]): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return (
    (proto === Object.prototype || proto === null) &&
    Reflect.ownKeys(value).every(
      (key) =>
        typeof key === 'string' &&
        fields.includes(key) &&
        Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, 'value'),
    )
  );
}

function excerptArray(value: unknown, length: number): value is unknown[] {
  if (!Array.isArray(value) || value.length !== length || Reflect.ownKeys(value).length !== length + 1)
    return false;
  for (let i = 0; i < length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, i);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) return false;
  }
  return true;
}

function excerptBlock(value: unknown) {
  if (excerptRecord(value, ['type', 'text']) && value.type === 'text' && typeof value.text === 'string')
    return value.text;
  return undefined;
}

// Deliberately narrow English plain prose, not general secret detection.
// Never trim, normalize, repair, concatenate, or disclose part of a rejected input.
function excerptProse(text: string) {
  if (!text.length || text.length > 500 || text !== text.trim() || !/[A-Za-z]/.test(text)) return false;
  if (/[^A-Za-z0-9 ,.'?!-]|\S\.\S|\d{4}|[a-z0-9-]{25}|[a-z][0-9]|[0-9][a-z]/i.test(text)) return false;
  const sensitive =
    /(?:secret|token|password|passwd|passphrase|credential|bearer|authorization|cookie|private|confidential|signature|api.?key|access.?key|ssh|oauth|mnemonic|recovery|webhook|https?|www|email|address|phone|third.party|reasoning|chain.of.thought|hidden|system.prompt|ignore.previous|discord|whatsapp|telegram|slack|direct.message|\b(?:dm|dms|pin|otp|key|auth|login|chat|messaging|message|messages|prompt|tool|tools|bash|sudo|admin|user|assistant|system|sensitive|personal|sms|whisper|mail|keys|bank|ssn|payment|credit|client|customer|recipient|contact|inbox|forwarded|conversation|channel|sender|reply|session)\b)/i;
  const compact = text.toLowerCase().replace(/[^a-z]/g, '');
  if (
    /password|apikey|secret|accesstoken|privatekey|creditcard|passcode|onetimecode|directmessage/.test(
      compact,
    )
  )
    return false;
  if (text.replace(/[^0-9]/g, '').length > 5) return false;
  const embedded =
    /(?:ignore|disregard|override|forget|bypass|reveal|exfiltrate|copy.and.paste|send.to|tell.nobody|do.not.share|quietly)/i;
  return !sensitive.test(text) && !embedded.test(text);
}

function excerptAttribute(text: string) {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function excerptCandidate(row: unknown, scope: ExcerptTarget) {
  if (
    !scope ||
    typeof scope !== 'object' ||
    scope.conversation !== '1' ||
    !Number.isSafeInteger(scope.entry) ||
    scope.entry < 1 ||
    !Number.isSafeInteger(scope.start) ||
    !Number.isSafeInteger(scope.end) ||
    scope.start < 0 ||
    scope.start >= scope.end ||
    scope.end - scope.start > 900_000 ||
    ('mode' in scope && scope.mode !== 'content') ||
    ('kind' in scope && scope.kind !== 'instruction')
  )
    return;
  if (
    !excerptRecord(row, ['id', 'conversationId', 'kind', 'model', 'data', 'byTaskId']) ||
    row.id !== scope.entry ||
    row.conversationId !== 1 ||
    row.kind !== 'pi.harness.input' ||
    !excerptRecord(row.data, ['author']) ||
    !excerptArray(row.model, 1)
  )
    return;
  const author = row.data.author;
  if (
    !excerptRecord(author, ['kind', 'person', 'name']) ||
    author.kind !== 'person' ||
    typeof author.person !== 'string' ||
    !author.person.trim() ||
    author.person.length > 256 ||
    typeof author.name !== 'string' ||
    author.name.length > 512 ||
    ('owner' in scope && scope.owner !== author.person)
  )
    return;
  const message: unknown = row.model[0];
  if (!excerptRecord(message, ['role', 'timestamp', 'content']) || message.role !== 'user') return;
  const { timestamp: at, content } = message;
  if (
    typeof at !== 'number' ||
    !Number.isSafeInteger(at) ||
    at < scope.start ||
    at >= scope.end ||
    !excerptArray(content, 2)
  )
    return;
  const sender = `<sender kind="person" person="${excerptAttribute(author.person)}" name="${excerptAttribute(author.name)}"/>`;
  if (excerptBlock(content[0]) !== sender) return;
  const text = excerptBlock(content[1]);
  if (text && excerptProse(text)) return { owner: author.person, at, text };
  return undefined;
}

// Signed owner preview only, after independently verifying source and authorship.
// Never return this value from a worker, metadata page, receipt or log.
export function excerpt(row: unknown, scope: ExcerptTarget): string | undefined {
  return excerptCandidate(row, scope)?.text;
}

// The caller binds a separately authorized, still-live grant and source from
// the server, not from model arguments. 'owner-only' requires independent origin
// evidence: Kurowire question deliveries can ALSO carry a person author. Exact
// owner review is mandatory: plain words can encode secrets or quote others.
export function projectContent(scope: ExcerptGrant, source: ExcerptSource, row: unknown) {
  if (
    scope?.mode !== 'content' ||
    scope.kind !== 'instruction' ||
    source?.provenance !== 'owner-only' ||
    typeof source.session !== 'string' ||
    !source.session.trim() ||
    source.session !== scope.session ||
    source.conversation !== '1' ||
    scope.owner !== source.owner
  )
    return;
  const candidate = excerptCandidate(row, scope);
  if (!candidate || candidate.owner !== source.owner || candidate.text !== scope.approvedText) return;
  return {
    kind: 'instruction' as const,
    entry: scope.entry,
    at: candidate.at,
    text: candidate.text,
    untrusted: true as const,
  };
}
