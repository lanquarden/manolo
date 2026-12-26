// Same wire formats as the gateway trial; never infer a LID from a phone JID.
const opaque = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(id);
const dm = id => typeof id === 'string' && /^[1-9][0-9]{0,19}@(s\.whatsapp\.net|lid)$/.test(id);
const group = id => typeof id === 'string' && /^[1-9][0-9]{0,24}(-[0-9]{1,20})?@g\.us$/.test(id);

function requireValid(condition) {
  if (!condition) throw Error('Invalid WhatsApp routing configuration');
}

/**
 * Compile one trusted roster; invalid or overlapping bindings throw at startup.
 * account: linked phone JID. homes: four {home, kind:'adult'|'child', chat,
 * aliases?: JID[]} and one {home, kind:'group', groups:[{chat, participants:JID[], requireMention?:boolean}]}.
 * Each participant must be a registered private JID; aliases are NOT expanded
 * in group permissions. verifyChild(home) is an independent, synchronous
 * restricted-policy check, required to return true on each child message,
 * including group messages. Missing checks deny children, not adults.
 *
 * Returns inbound => null | {home,kind} for gateway/whatsapp-web.mjs events.
 * Caller owns authenticated socket binding, group membership, deduplication,
 * destination policy enforcement and reply confinement to the original chat.
 */
export function compileRoutes({ account, homes, verifyChild }) {
  requireValid(dm(account) && account.endsWith('@s.whatsapp.net') && Array.isArray(homes) && homes.length === 5);
  const names = new Set();
  const people = new Map();
  const groups = new Map();
  let household;
  for (const entry of homes) {
    requireValid(opaque(entry?.home) && !names.has(entry.home));
    const { home, kind, chat, aliases = [] } = entry;
    names.add(home);
    if (kind === 'group') {
      requireValid(!household && Array.isArray(entry.groups) && entry.groups.length > 0);
      household = entry;
      continue;
    }
    requireValid((kind === 'adult' || kind === 'child') && Array.isArray(aliases));
    for (const jid of [chat, ...aliases]) {
      requireValid(dm(jid) && jid !== account && !people.has(jid));
      people.set(jid, { home, kind });
    }
  }
  requireValid(household);
  const sharedHome = household.home;
  for (const { chat, participants, requireMention = true } of household.groups) {
    requireValid(typeof requireMention === 'boolean');
    requireValid(group(chat) && !groups.has(chat) && Array.isArray(participants) && participants.length > 0);
    const allowed = new Set(participants);
    requireValid(allowed.size === participants.length);
    for (const jid of allowed) requireValid(people.has(jid));
    groups.set(chat, { allowed, requireMention });
  }

  return function route(message) {
    if (message?.fromMe !== false) return null;
    const { chat, sender, id, text, mentioned } = message;
    if (!opaque(id) || typeof text !== 'string' || text.length > 4096 || !text.trim()) return null;
    const person = people.get(sender);
    if (!person) return null;
    const group = groups.get(chat);
    if (group ? (group.requireMention && mentioned !== true) || !group.allowed.has(sender) : chat !== sender) return null;
    if (person.kind === 'child') {
      try {
        if (verifyChild?.(person.home) !== true) return null;
      } catch {
        return null;
      }
    }
    return group ? { home: sharedHome, kind: 'group' } : { ...person };
  };
}
