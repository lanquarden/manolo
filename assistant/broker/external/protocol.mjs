// Shared, non-secret schema. The caller cannot supply any part of the routing policy.
export function check(value) {
  if (!value) throw Error('Status unavailable');
}
export function exact(value, ...keys) {
  return (
    value &&
    Object.getPrototypeOf(value) === Object.prototype &&
    keys.length === Object.keys(value).length &&
    keys.every((k) => Object.hasOwn(value, k))
  );
}
export const opaque = (s) => typeof s === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(s);
export const pin = (s) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
export function origin(s) {
  const u = new URL(s);
  check(u.origin === s && u.protocol === 'https:' && /^[a-z0-9.-]+$/.test(u.hostname));
  return u;
}
export function binding(b) {
  const keys = ['home', 'owner', 'project', 'grid', 'session', 'main', 'generation', 'accountRef'];
  check(
    exact(b, ...keys, 'version', 'operation', 'destination', 'approval') &&
      keys.every((k) => opaque(b[k])) &&
      b.main === '1' &&
      Number.isSafeInteger(b.version) &&
      b.version > 0 &&
      b.operation === 'check-status',
  );
  const target = new URL(b.destination);
  check(b.destination === origin(target.origin).origin + '/v1/health');
  const approval = origin(b.approval);
  check(approval.hostname === 'localhost' || /^[a-z0-9-]+(?:\.[a-z0-9-]+){2,}$/.test(approval.hostname));
  check(approval.origin !== target.origin);
  return Object.fromEntries(
    [...keys, 'version', 'operation', 'destination', 'approval'].map((k) => [k, b[k]]),
  );
}
export function snapshot(scope, id, expires) {
  check(typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id) && Number.isSafeInteger(expires));
  return JSON.stringify({ ...binding(scope), id, expires }, null, 2);
}
