import { join } from 'node:path';
import { runWorker } from './fork/apps/roam/src/worker-host.ts';
import { policy, read, type Target } from './policy.ts';

const base = import.meta.dirname;
// The driver supplies this trusted file once, before a worker can start. Stock
// eligibility is independent of the per-target mutable roster and cursor.
const catalog = read<{ target: Target; stock: string[] }>(join(base, 'catalog.json'));
if (catalog.stock.includes(catalog.target.session) || new Set(catalog.stock).size !== catalog.stock.length)
  throw Error('Ambiguous fixture roster');
runWorker(session => {
  if (catalog.stock.includes(session)) return { kind: 'stock' };
  if (catalog.target.session === session) return { kind: 'required', policy: policy(base, catalog.target) };
  throw Error('Unclassified fixture worker');
});
