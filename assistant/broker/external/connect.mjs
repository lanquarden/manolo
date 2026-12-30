import { binding, check, exact, opaque, origin, pin } from './protocol.mjs';
import { exchange, hash } from './https.mjs';

const uuid = (value) => typeof value === 'string' && /^[a-z0-9]{26}$/.test(value);
const bearer = (value) => typeof value === 'string' && /^[A-Za-z0-9._~+/-]{1,8192}={0,2}$/.test(value);
export function adapter(scope, inventory, read) {
  const b = binding(scope);
  const i = inventory;
  check(
    exact(
      i,
      'home',
      'accountRef',
      'version',
      'destination',
      'connect',
      'vault',
      'item',
      'field',
      'connectPin',
      'targetPin',
      'tokenDigest',
    ) &&
      ['home', 'accountRef', 'version', 'destination'].every((k) => i[k] === b[k]) &&
      uuid(i.vault) &&
      uuid(i.item) &&
      opaque(i.field) &&
      pin(i.tokenDigest) &&
      pin(i.connectPin) &&
      pin(i.targetPin) &&
      i.connectPin !== i.targetPin,
  );
  const connect = origin(i.connect);
  check(![new URL(b.destination).origin, b.approval].includes(connect.origin));
  const connectCA = read('connect-ca.pem'),
    targetCA = read('target-ca.pem');
  check(connectCA !== targetCA);
  return async (guard, dispatch) => {
    guard();
    const token = read('connect.token').trim();
    check(bearer(token) && hash(token) === i.tokenDigest);
    const item = await exchange({
      url: `${connect.origin}/v1/vaults/${i.vault}/items/${i.item}`,
      ca: connectCA,
      serverPin: i.connectPin,
      token,
      guard,
    });
    // Connect returns the latest entire item. Its documented state enum is
    // ARCHIVED/DELETED; only an absent state denotes a usable item here.
    check(
      item?.id === i.item &&
        item.vault?.id === i.vault &&
        item.version === b.version &&
        !Object.hasOwn(item, 'state') &&
        Array.isArray(item.fields),
    );
    const ids = new Set();
    for (const field of item.fields) {
      check(opaque(field?.id) && !ids.has(field.id));
      ids.add(field.id);
    }
    const field = item.fields.find((f) => f.id === i.field);
    check(field?.type === 'CONCEALED' && bearer(field.value) && field.value !== token);
    guard();
    return exchange({
      url: i.destination,
      ca: targetCA,
      serverPin: i.targetPin,
      token: field.value,
      health: true,
      guard,
      dispatch,
    });
  };
}
