// Offline specification only. One instance per authenticated home and share epoch.
import { createHmac, randomBytes } from 'node:crypto';

function check(ok) {
  if (!ok) throw Error('unavailable');
}
const uuid = value => typeof value === 'string' && /^[a-z0-9]{26}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;

export function inventoryTrial(home, authority, listItems) {
  const key = randomBytes(32);
  const token = (...parts) => createHmac('sha256', key).update(JSON.stringify([home, ...parts])).digest('base64url');
  const rules = new Map();
  const previews = new WeakMap();
  let generation = 0;
  function access() {
    try { return structuredClone(authority()); }
    catch { throw Error('unavailable'); }
  }
  const epoch = access()?.epoch;
  check(typeof home === 'string' && home.length && positive(epoch));

  function resolve({ vault, id }, policy = rules) {
    const item = policy.get(`${vault}/${id}`);
    if (item) return { policy: item, source: 'item' };
    if (policy.has(vault)) return { policy: policy.get(vault), source: 'vault' };
    return { policy: 'Deny', source: 'fallback' };
  }

  // Model an authoritative freshness witness outside Connect. A successful
  // list call alone does not establish this, even for an uncached broker.
  function snapshot(requireOwner = false) {
    try {
      const { home: current, shared, revision, owner, epoch: active } = access();
      check(current === home && active === epoch && positive(revision));
      check(!requireOwner || owner === true);
      check(Array.isArray(shared) && shared.every(uuid) && new Set(shared).size === shared.length);
      const vaults = [...shared].sort();
      const rows = [];
      for (const vault of vaults) {
        const page = listItems(vault);
        check(page.revision === revision && Array.isArray(page.items));
        const seen = new Set();
        for (const item of page.items) {
          const { id, version, title: name } = item;
          check(uuid(id) && item.vault.id === vault && positive(version) && !seen.has(id));
          seen.add(id);
          if (Object.hasOwn(item, 'state')) continue;
          check(typeof name === 'string' && name.trim() && name.length <= 256 && !/\p{C}/u.test(name));
          check(!/(?:[a-z][a-z0-9+.-]*:|www\.|@)/i.test(name));
          rows.push({ vault, id, version, name, ref: token('item', epoch, vault, id) });
        }
      }
      const end = access();
      check(end.home === home && end.epoch === epoch && end.revision === revision);
      check(!requireOwner || end.owner === true);
      check(Array.isArray(end.shared) && end.shared.every(uuid));
      check(JSON.stringify(end.shared.sort()) === JSON.stringify(vaults));
      rows.sort((a, b) => a.vault.localeCompare(b.vault, 'en') || a.id.localeCompare(b.id, 'en'));
      return { rows, vaults, revision: token('snapshot', epoch, revision, generation, vaults, rows) };
    } catch {
      throw Error('unavailable');
    }
  }

  function list_secrets(limit = 25, cursor = null) {
    check(positive(limit) && limit <= 100);
    const { rows, revision } = snapshot();
    const position = row => token('cursor', revision, row.ref);
    const start = cursor === null ? 0 : rows.findIndex(row => position(row) === cursor);
    check(start >= 0);
    const items = rows.slice(start, start + limit).map(row => ({
      name: row.name, ref: row.ref, ...resolve(row),
    }));
    return { items, next: rows[start + limit] ? position(rows[start + limit]) : null };
  }

  function preview(vault, id, policy) {
    const { rows, revision, vaults } = snapshot(true);
    check(vaults.includes(vault));
    check(id === null || rows.some(row => row.vault === vault && row.id === id));
    check(['Allow', 'Ask', 'Deny'].includes(policy) || (id !== null && policy === 'Inherit'));
    const key = id === null ? vault : `${vault}/${id}`;
    const proposed = new Map(rules);
    if (policy === 'Inherit') proposed.delete(key);
    else proposed.set(key, policy);
    const affected = [];
    for (const row of rows) {
      const before = resolve(row), after = resolve(row, proposed);
      if (before.policy !== after.policy || before.source !== after.source) {
        affected.push(Object.freeze({ name: row.name, ref: row.ref, before: before.policy, after: after.policy }));
      }
    }
    const review = Object.freeze({ vault, id, policy, affected: Object.freeze(affected) });
    previews.set(review, { revision, proposed });
    return review;
  }

  function apply(review) {
    const change = previews.get(review);
    previews.delete(review);
    check(change && snapshot(true).revision === change.revision);
    rules.clear();
    for (const [key, policy] of change.proposed) rules.set(key, policy);
    generation++;
  }

  // Broker input to a separate action check, never an authorization or agent RPC.
  function recheck(ref, expected = undefined) {
    const { rows, revision } = snapshot();
    const row = rows.find(row => row.ref === ref);
    check(row && (expected === undefined || expected === revision));
    return { ...resolve(row), revision };
  }

  return { agent: { list_secrets }, owner: { preview, apply }, recheck };
}
