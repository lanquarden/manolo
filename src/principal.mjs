// Who a turn belongs to (design §4 "Contracts", §7, §13). One grammar, two shapes, and the difference between them is a
// security property rather than a naming convention:
//
// * A **browser owner** is a bare name from the relay config. It may not contain a colon, ever.
// * Every other principal is a **namespace plus an id**: `device:<subject>` for a paired device, `telegram:<userId>` and
//   `discord:<userId>` for a messaging transport.
//
// The namespacing exists because the two kinds used to be spelled the same way: a messaging turn's owner was the bare
// transport user id, and that string was also a legal browser owner name, so a Telegram user's history was readable by an
// unrelated browser owner configured on the same agent. A browser name that could spell a transport principal is refused
// at config load (`src/relay-config.mjs`), and every owner assertion is checked against this grammar rather than a
// per-module copy of it, so a surface cannot accept a principal another one would refuse.
//
// The id grammar is the relay's own identifier grammar: bounded, path-safe, usable as a turn id, a session id and a header
// value without escaping. Nothing here decides *which* principals exist - that is config (owners, routes, grants) - only
// what one may look like.

export const BROWSER_OWNER = /^[A-Za-z0-9_-]{1,128}$/;
// The transports that act as a principal. `device` is a principal namespace too but not a transport: it is a paired
// machine, admitted by its own credential.
export const TRANSPORTS = Object.freeze(['telegram', 'discord']);
export const DOMAINS = Object.freeze(['device', ...TRANSPORTS]);
const GRAMMAR = `(?:device|${TRANSPORTS.join('|')})`;
export const PRINCIPAL = new RegExp(`^(?:${GRAMMAR}:)?[A-Za-z0-9_-]{1,128}$`);
const DEVICE = /^device:([A-Za-z0-9_-]{1,128})$/;

export const isBrowserOwner = value => typeof value === 'string' && BROWSER_OWNER.test(value);
export const isPrincipal = value => typeof value === 'string' && PRINCIPAL.test(value);

function namespaced(domain, id, label) {
  if (typeof id !== 'string' || !BROWSER_OWNER.test(id)) throw new TypeError(`Invalid ${label} principal id`);
  return `${domain}:${id}`;
}

/** The owner a device turn is filed under. Unchanged by the transport principal work: `device:<subject>`. */
export function devicePrincipal(subject) {
  return namespaced('device', subject, 'device');
}

/** The owner a messaging turn is filed under: never a browser owner, and never the bare transport user id. */
export function transportPrincipal(transport, userId) {
  if (!TRANSPORTS.includes(transport)) throw new TypeError('Unknown transport principal');
  return namespaced(transport, userId, transport);
}

/** The subject of a device principal, or nothing when the owner is any other kind. */
export function deviceSubject(owner) {
  return typeof owner === 'string' ? DEVICE.exec(owner)?.[1] : undefined;
}

/**
 * Whether this principal reads and writes through a messaging transport. A transport carries text and nothing else - no
 * page, no card, no button - so a surface that has to name somewhere else to act says so in words (an Inbox notice
 * points at the Web Inbox and states that a reply is not a decision). A browser owner and a paired device are not
 * transports: neither needs the pointer, and neither may be told that a message it sends is an approval.
 */
export const isTransportPrincipal = value => typeof value === 'string' &&
  TRANSPORTS.some(transport => value.startsWith(`${transport}:`));
