// Isolated trial only. No configuration path for external hosts or real credentials.
import { exchange, hash } from '../external/https.mjs';
import { check, opaque, pin } from '../external/protocol.mjs';
import { inventoryTrial } from './synthetic.mjs';
import { isDeepStrictEqual } from 'node:util';

const uuid = value => typeof value === 'string' && /^[a-z0-9]{26}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const categories = new Set(`LOGIN PASSWORD API_CREDENTIAL SERVER DATABASE CREDIT_CARD MEMBERSHIP
  PASSPORT SOFTWARE_LICENSE OUTDOOR_LICENSE SECURE_NOTE WIRELESS_ROUTER BANK_ACCOUNT DRIVER_LICENSE
  IDENTITY REWARD_PROGRAM DOCUMENT EMAIL_ACCOUNT SOCIAL_SECURITY_NUMBER MEDICAL_RECORD SSH_KEY CUSTOM`.split(/\s+/));

// Connect 1.8.5 GetVaultItems. Do not retain titles or spread provider objects.
function metadata(vault, body, access) {
  check(Array.isArray(body) && body.length <= 256);
  const seen = new Set();
  const entries = body.map(item => {
    const { id, version, category } = item;
    check(uuid(id) && item.vault.id === vault && positive(version) && categories.has(category));
    check(!seen.has(id));
    seen.add(id);
    const state = Object.hasOwn(item, 'state') ? item.state : null;
    if (Object.hasOwn(item, 'state')) check(state === 'ARCHIVED' || state === 'DELETED');
    return [id, version, state];
  }).sort(([a], [b]) => a < b ? -1 : 1);
  // Independent, short-lived completeness witness. Not returned by Connect.
  check(hash(JSON.stringify([vault, entries])) === access.digests[vault]);
  return entries.filter(([, , state]) => state === null).map(([id, version]) => {
    const label = access.labels?.[`${vault}/${id}`];
    check(label === undefined || (typeof label === 'string' && /^[A-Za-z0-9][A-Za-z0-9 _-]{0,63}$/.test(label)));
    return { vault: { id: vault }, id, version, publicLabel: label ?? 'Shared item' };
  });
}

export function loopbackInventory({ enabled = false, home, port, ca, serverPin, authority, binding } = {}) {
  check(enabled === true && opaque(home) && positive(port) && port <= 65535 && ca && pin(serverPin));
  const read = () => structuredClone(authority());
  const { epoch, shared } = read();
  check(positive(epoch) && Array.isArray(shared) && shared.length <= 8 && shared.every(uuid));
  check(new Set(shared).size === shared.length);
  let pages;
  check(binding?.file && binding.site && binding.inode);
  const policy = inventoryTrial(home, read, vault => pages.get(vault), binding);
  const available = new WeakMap();
  let busy = false;
  let ownership = 0;
  let highestRevision = 0;

  async function run(owner, operation, commit = false) {
    if (busy) throw Error('unavailable');
    busy = true;
    try {
      const start = performance.now();
      const access = read();
      check(access.home === home && access.epoch === epoch && isDeepStrictEqual(shared, access.shared));
      check(positive(access.revision) && (!owner || access.owner === true));
      check(positive(access.ownership) && access.ownership >= ownership);
      ownership = access.ownership;
      check(access.revision >= highestRevision);
      highestRevision = access.revision;
      check(Number.isSafeInteger(access.expires) && access.expires <= Date.now() + 5000);
      function guard() {
        check(isDeepStrictEqual(access, read()));
        check(Date.now() < access.expires && performance.now() - start < 5000);
      }
      const result = new Map();
      for (const vault of shared) {
        guard();
        const body = await exchange({
          url: `https://127.0.0.1:${port}/v1/vaults/${vault}/items`, ca, serverPin,
          token: 'fixture-only', guard,
        });
        guard();
        result.set(vault, { revision: access.revision, items: metadata(vault, body, access) });
      }
      guard();
      pages = result;
      // A mutation fences synchronously inside apply, immediately before
      // changing rules. No fallible access check after the commit point.
      if (commit) return operation(guard);
      const output = operation();
      guard();
      return output;
    } catch {
      throw Error('unavailable');
    } finally {
      pages = undefined;
      busy = false;
    }
  }
  return {
    agent: { list_secrets: (limit, cursor) => run(false, () => policy.agent.list_secrets(limit, cursor)) },
    owner: {
      targets: () => run(true, () => policy.owner.targets()),
      preview: async (...args) => {
        const review = await run(true, () => policy.owner.preview(...args));
        available.set(review, ownership);
        return review;
      },
      apply: async (review, fence = () => {}) => {
        const issued = available.get(review);
        if (!available.delete(review)) throw Error('unavailable');
        return run(true, guard => policy.owner.apply(review, () => {
          check(ownership === issued);
          fence();
          guard();
        }), true);
      },
    },
    fence: (ref, revision, transition) => run(false, guard => policy.fence(ref, revision, item => {
      guard();
      return transition(item);
    }), true),
    recheck: (ref, revision) => run(false, () => policy.recheck(ref, revision)),
  };
}
