// Offline specification only. One instance per authenticated home and share epoch.
import { policyStore } from './policy-store.mjs';
import { createHmac, randomBytes } from 'node:crypto';

function check(ok) {
  if (!ok) throw Error('unavailable');
}
const uuid = value => typeof value === 'string' && /^[a-z0-9]{26}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;

// Only the synchronous, file-backed fixture can share its policy lock with a spend.
const durableTrials = new WeakMap();
export const boundHome = trial => durableTrials.get(trial);

export function inventoryTrial(home, authority, listItems, binding) {
  let key = randomBytes(32);
  const token = (...parts) => createHmac('sha256', key).update(JSON.stringify([home, ...parts])).digest('base64url');
  let rules = new Map();
  const previews = new WeakMap();
  let generation = 0;
  let incarnation = 0;
  let observed = new Set();
  function access() {
    try { return structuredClone(authority()); }
    catch { throw Error('unavailable'); }
  }
  const epoch = access()?.epoch;
  check(typeof home === 'string' && home.length && positive(epoch));

  const transact = binding === 'isolated-test' ? null : policyStore(binding, home, epoch);
  let durable;
  function run(operation) {
    if (!transact) return operation();
    let failed = false;
    const result = transact((state, revision) => {
      durable = state;
      key = Buffer.from(state.key, 'hex');
      rules = new Map(state.rules);
      observed = new Set(state.observed);
      incarnation = state.incarnation;
      generation = revision;
      let answer;
      // A refused stale reference can still be the first observation of a
      // removal. Commit any validated invalidations even on refusal.
      try { answer = operation(); } catch { failed = true; }
      state.rules = [...rules];
      state.observed = [...observed];
      state.incarnation = incarnation;
      return { result: answer, revision: generation };
    });
    check(!failed);
    return result;
  }

  function resolve({ vault, id }, policy = rules) {
    const item = policy.get(`${vault}/${id}`);
    if (item) return { policy: item.policy, source: 'item' };
    if (policy.has(vault)) return { policy: policy.get(vault), source: 'vault' };
    return { policy: 'Deny', source: 'fallback' };
  }

  // Model an authoritative freshness witness outside Connect. A successful
  // list call alone does not establish this, even for an uncached broker.
  function snapshot(requireOwner = false, ownerGeneration) {
    try {
      const { home: current, shared, revision, owner, ownership, epoch: active } = access();
      check(current === home && active === epoch && positive(revision));
      check(!requireOwner || owner === true);
      if (ownerGeneration !== undefined) check(positive(ownerGeneration) &&
        epoch === ownerGeneration && ownership === ownerGeneration);
      check(Array.isArray(shared) && shared.every(uuid) && new Set(shared).size === shared.length);
      const vaults = [...shared].sort();
      const rows = [];
      for (const vault of vaults) {
        const page = listItems(vault);
        check(page.revision === revision && Array.isArray(page.items));
        const seen = new Set();
        for (const item of page.items) {
          const { id, version, publicLabel: name } = item;
          check(uuid(id) && item.vault.id === vault && positive(version) && !seen.has(id));
          seen.add(id);
          if (Object.hasOwn(item, 'state')) continue;
          check(typeof name === 'string' && name.trim() && name.length <= 256 && !/\p{C}/u.test(name));
          check(!/(?:[a-z][a-z0-9+.-]*:|www\.|@)/i.test(name));
          rows.push({ vault, id, version, name });
        }
      }
      const end = access();
      check(end.home === home && end.epoch === epoch && end.revision === revision);
      check(!requireOwner || end.owner === true);
      if (ownerGeneration !== undefined) check(end.ownership === ownerGeneration);
      check(Array.isArray(end.shared) && end.shared.every(uuid));
      check(JSON.stringify(end.shared.sort()) === JSON.stringify(vaults));
      rows.sort((a, b) => a.vault.localeCompare(b.vault, 'en') || a.id.localeCompare(b.id, 'en'));
      if (durable) {
        const fingerprint = token('membership', vaults, rows);
        check(JSON.stringify(vaults) === JSON.stringify(durable.shared));
        check(positive(end.ownership) && end.ownership >= durable.ownership && revision >= durable.inventory);
        check(revision !== durable.inventory || fingerprint === durable.fingerprint);
        if (revision !== durable.inventory || end.ownership !== durable.ownership) {
          generation++;
          durable.inventory = revision;
          durable.ownership = end.ownership;
          durable.fingerprint = fingerprint;
        }
      }
      // Retire exceptions and outstanding handles on observed disappearance,
      // move or version drift. Track blinded identities only, not a catalog.
      const currentItems = new Set(rows.map(row => `${row.vault}/${row.id}`));
      const live = new Set(rows.map(row => token('seen', row.vault, row.id, row.version)));
      if ([...observed].some(identity => !live.has(identity))) {
        incarnation++;
        generation++;
        for (const key of rules.keys()) {
          if (key.includes('/') && !currentItems.has(key)) rules.set(key, { policy: 'Deny' });
        }
      }
      observed = live;
      for (const row of rows) {
        const key = `${row.vault}/${row.id}`;
        if (rules.has(key) && rules.get(key).version !== row.version) rules.set(key, { policy: 'Deny' });
        row.ref = token('item', epoch, incarnation, row.vault, row.id, row.version);
      }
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

  function targets() {
    const { rows, vaults, revision } = snapshot(true);
    return { revision, choices: vaults.flatMap((vault, index) => {
      const name = `Vault ${index + 1}`;
      return [
        { ref: token('vault', epoch, vault), name, vault, id: null, ...resolve({ vault, id: null }) },
        ...rows.filter(row => row.vault === vault).map(row => ({
          vault, id: row.id, ref: row.ref, name: `${name} / ${row.name}`, ...resolve(row),
        })),
      ];
    }) };
  }

  function preview(vault, id, policy) {
    const { rows, revision, vaults } = snapshot(true);
    check(vaults.includes(vault));
    check(id === null || rows.some(row => row.vault === vault && row.id === id));
    check(['Allow', 'Ask', 'Deny'].includes(policy) || (id !== null && policy === 'Inherit'));
    const key = id === null ? vault : `${vault}/${id}`;
    const proposed = new Map(rules);
    if (policy === 'Inherit') proposed.delete(key);
    else if (id === null) proposed.set(key, policy);
    else proposed.set(key, { policy, version: rows.find(row => row.vault === vault && row.id === id).version });
    const affected = [];
    for (const row of rows) {
      const before = resolve(row), after = resolve(row, proposed);
      if (before.policy !== after.policy || before.source !== after.source) {
        affected.push(Object.freeze({ name: row.name, ref: row.ref, before: before.policy, after: after.policy, from: before.source, to: after.source }));
      }
    }
    const review = Object.freeze({ vault, id, policy, revision,
      before: Object.freeze(resolve({ vault, id })), after: Object.freeze(resolve({ vault, id }, proposed)),
      affected: Object.freeze(affected) });
    previews.set(review, { revision, proposed });
    return review;
  }

  function apply(review, fence = () => {}) {
    const change = previews.get(review);
    previews.delete(review);
    check(change && snapshot(true).revision === change.revision);
    fence();
    rules.clear();
    for (const [key, policy] of change.proposed) rules.set(key, policy);
    generation++;
    return { status: 'saved' };
  }

  // Broker input to a separate action check, never an authorization or agent RPC.
  function recheck(ref, expected = undefined, ownerGeneration) {
    const { rows, revision } = snapshot(ownerGeneration !== undefined, ownerGeneration);
    const row = rows.find(row => row.ref === ref);
    check(row);
    const binding = token('use', revision, ref, row.version);
    check(expected === undefined || expected === binding);
    return { ...resolve(row), revision: binding, version: row.version, name: row.name };
  }

  const guarded = fn => (...args) => run(() => fn(...args));
  const trial = Object.freeze({
    agent: { list_secrets: guarded(list_secrets) },
    owner: { targets: guarded(targets), preview: guarded(preview), apply: guarded(apply) },
    recheck: guarded(recheck),
    // Separate protected-use path: ordinary discovery does not authenticate an owner.
    // Repeat the full synchronous snapshot after independent evidence callbacks.
    ownerFence: guarded((ref, expected, ownerGeneration, transition) => {
      check(transact && positive(ownerGeneration));
      const item = recheck(ref, expected, ownerGeneration);
      return transition(item, () => recheck(ref, item.revision, ownerGeneration));
    }),
    // Broker-only synchronous transition under the same policy write lock.
    fence: guarded((ref, expected, transition) => transition(recheck(ref, expected))),
  });
  if (transact) durableTrials.set(trial, home);
  return trial;
}
