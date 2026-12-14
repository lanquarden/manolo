// The explicitly requested Web Inbox: an owner typing `/inbox` in a private chat they are already routed from. The relay
// answers it itself, without a model turn, a Task read, an item read or the notification queue, because the only true
// answer is this deployment's own workspace address - and it is the same answer whoever asks and whatever a pod is doing.
//
// That is also why the answer carries nothing of the Inbox. Which items are open, which Task each belongs to, who is in
// its audience and what its offer revision is are all page reads that the ledger authorizes per principal; a chat message
// is text to whoever is in that chat, so the command names the page and stops. The page is where a decision is made,
// against an authenticated offer and a durable receipt - a reply in chat is discussion and never approval, which the
// answer says in words rather than leaving it to be inferred.

export const INBOX_COMMAND = '/inbox';

// What an owner reads when this deployment has no public workspace address to give them. It is neutral in both directions:
// it promises no link and it promises no decision either.
export const INBOX_UNAVAILABLE_TEXT =
  'This deployment has no public workspace address, so there is no Web Inbox link to give you. '
  + 'A reply in this chat is not a decision.';

const ORIGIN = /^[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/;

/**
 * The address of the workspace's Inbox tab. Only an origin is read from configuration - no path, credentials, query or
 * fragment - so a value that is not one produces no link rather than a link somewhere else. The section names the tab and
 * no card: `?section=inbox` opens the Inbox on the owner's own queue, and every row in it is still a read the ledger
 * authorizes for that signed-in owner.
 */
export function webInboxUrl(origin) {
  if (typeof origin !== 'string') return undefined;
  const trimmed = origin.trim().replace(/\/+$/u, '');
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      (url.pathname !== '/' && url.pathname !== '') || !ORIGIN.test(url.host)) return undefined;
  return `${url.origin}/?section=inbox`;
}

/**
 * The whole answer to `/inbox`: the link, where to read and answer, and the one sentence that keeps a reply from being
 * mistaken for a decision. Without a usable origin it is the neutral sentence instead.
 */
export function inboxCommandText(origin) {
  const url = webInboxUrl(origin);
  return url === undefined
    ? INBOX_UNAVAILABLE_TEXT
    : `Your Web Inbox: ${url}\nSign in there to read and answer it. A reply in this chat is not a decision.`;
}

/**
 * Whether a message is that request and nothing else. The comparison is exact apart from the whitespace a keyboard adds
 * around it, so an ordinary sentence that happens to mention the command stays an ordinary message - and so does every
 * other command, which this module deliberately does not know about.
 */
export function isInboxCommand(text) {
  return typeof text === 'string' && text.trim() === INBOX_COMMAND;
}
