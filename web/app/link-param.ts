// The one query-string rule the workspace's execution links share: an address names one detail, so a link writes exactly
// one parameter for it, keeps every unrelated parameter byte for byte, and removes every spelling of the keys it owns.
//
// `URLSearchParams` reads the *first* value of a key and decodes `+` as a space, so an address can carry the same key with
// no `=` (a bare `?task`), with an escaped name (`?%74ask=`), or with a value this build cannot read in front of the one a
// link writes. Comparing decoded keys is what makes the link the first - and only - value of the key it mints. A part whose
// key does not decode (a stray `%`) is not guessed at: it is somebody else's parameter and stays exactly as it arrived.
//
// The two links are `?task=<taskId>` and `?session=<sessionId>` (see `task-target.ts` and `session-target.ts`). Both keys
// live here rather than in either module so one link can retire the other without the two modules importing each other.

export const TASK_PARAM = "task";
export const SESSION_PARAM = "session";

// The decoded key of one `&`-separated part of a query string, or `undefined` when the part's key cannot be decoded.
export function paramKey(part: string): string | undefined {
  const at = part.indexOf("=");
  const raw = at === -1 ? part : part.slice(0, at);
  try {
    return decodeURIComponent(raw.replace(/\+/g, " "));
  } catch {
    return undefined;
  }
}

// The search a location should carry for one linked detail. Every parameter whose decoded key is in `remove` goes, every
// other parameter keeps its exact bytes, and the named value is appended last when there is one. No value means the link is
// closed: the parameter this module writes disappears and the rest of the address is the address it was.
export function linkSearch(
  search: string,
  remove: readonly string[],
  name: string,
  value: string | undefined
): string {
  const body = search.startsWith("?") ? search.slice(1) : search;
  const rest = body.split("&").filter(part => part !== "" && !remove.includes(paramKey(part) ?? ""));
  if (value !== undefined) rest.push(`${name}=${value}`);
  return rest.length > 0 ? `?${rest.join("&")}` : "";
}
