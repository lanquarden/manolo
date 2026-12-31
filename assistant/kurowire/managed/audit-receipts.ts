import {
  arr,
  bool,
  checkValue,
  opt,
  epochNow,
  type Tx,
  type Static,
  EpochMs,
  eq,
  forbidden,
  int,
  json,
  method,
  obj,
  oneOf,
  PersonId,
  query,
  str,
} from '@earendil-works/pi-roam/v1';
import { isDeepStrictEqual } from 'node:util';
import { ServerRuntime } from '@earendil-works/pi-roam/v1/server';
import { AuditReceipt, Receipt658, RECEIPT_LIMIT } from './auditor.ts';
import { kurowirePlugin } from './plugin.ts';
import type { PluginHost } from './root.ts';

// Native consent metadata only. The table cannot reconstruct a live grant.
// These two published definitions share a name and a version. Never
// declare either against a missing table: an older install may create its
// own definition later. The separate table is owned by this same object.
function definition(name: string, schema: typeof Receipt658 | typeof AuditReceipt) {
  return kurowirePlugin.table(name, {
    version: 1,
    columns: { grant: str(), owner: PersonId, issued: EpochMs, record: json(schema, { version: 1 }) },
    key: ['grant'],
    indexes: { by_owner: ['owner', 'issued'] },
  });
}
const retained = definition('audit-receipts', Receipt658);
const clean = definition('audit-receipts', AuditReceipt);
const additional = definition('audit-receipts-extra', AuditReceipt);
export const AuditReceipts = kurowirePlugin.local('audit-receipts-store', {
  version: 1,
  params: {},
  members: {
    issue: method(obj({ owner: PersonId, record: AuditReceipt })),
    change: method(
      obj({
        owner: PersonId,
        grant: str(),
        op: oneOf('attempt', 'authorize', 'revoke', 'batch', 'complete'),
        page: int(),
        scanned: opt(int()),
        gaps: opt(bool()),
      }),
    ),
    history: method(obj({ owner: PersonId }), arr(AuditReceipt)),
  },
});
export function serveReceipts(host: PluginHost) {
  host.serve(AuditReceipts, (_, self) => {
    // Chord keys a table by <owner>:<table>. Read only our own committed
    // definition; Chord still checks the full history and rejects unknowns.
    const { store } = self.registry(ServerRuntime).value;
    const key = (table: typeof retained) => `${AuditReceipts.name}:${table.name}`;
    function matches(definition: typeof retained) {
      const recorded = store.table(key(definition));
      return (
        recorded?.table === key(definition) &&
        recorded.state === 'ready' &&
        recorded.version === definition.version &&
        recorded.fingerprint === definition.fingerprint &&
        isDeepStrictEqual(recorded.columns, definition.record) &&
        isDeepStrictEqual(recorded.key, definition.key) &&
        isDeepStrictEqual(recorded.indexes, Object.fromEntries(definition.indexes))
      );
    }
    const original = !store.table(key(retained))
      ? undefined
      : matches(retained)
        ? retained
        : matches(clean)
          ? clean
          : null;
    const hasExtra = !!store.table(key(additional));
    if (original === null || (hasExtra && !matches(additional)))
      throw Error('Unsupported audit receipt table');
    // A previous install may have populated either or both names. Keep the
    // original 0.16.0 single-table layout when it is the only one present.
    const open = (definition: typeof retained) => ({ definition, table: self.table(definition) });
    const primary = open(original ?? additional);
    const extra = original && (original === retained || hasExtra) ? open(additional) : undefined;
    const sources = extra ? [primary, extra] : [primary];
    // Schema validation cannot bind the JSON payload to its table row.
    // Reject the whole operation rather than dropping or repairing evidence.
    type Receipt = Static<typeof AuditReceipt>;
    function checked(
      row: { owner: PersonId; grant: string; issued: EpochMs; record: Receipt },
      owner: PersonId,
    ) {
      const { record } = row;
      if (
        row.owner !== owner ||
        checkValue(AuditReceipt, record) !== undefined ||
        record.grant !== row.grant ||
        record.issued !== row.issued
      )
        throw denied();
      return record;
    }
    const denied = () => forbidden('Lead audit unavailable');
    async function history(tx: Tx, owner: PersonId) {
      const entries: { source: typeof primary; record: Receipt }[] = [];
      for (const source of sources) {
        const q = query(source.definition)
          .where((row) => eq(row.owner, owner))
          .orderBy((row) => row.issued, 'desc');
        const peer = source === primary ? extra : primary;
        let count = 0;
        for await (const row of tx.rows(source.table, q)) {
          const record = checked(row, owner);
          // A collision with another owner's row is ambiguous too. Never
          // return it or let it participate in a since baseline or eviction.
          if (
            ++count > 128 ||
            (source.definition === retained && record.investigation) ||
            (peer && (await tx.get(peer.table, { grant: row.grant })))
          )
            throw denied();
          entries.push({ source, record });
        }
      }
      return entries.sort(
        ({ record: a }, { record: b }) =>
          b.issued - a.issued || (a.grant < b.grant ? 1 : a.grant > b.grant ? -1 : 0),
      );
    }
    return {
      issue: ({ owner, record }, ctx) =>
        self.tx(async (tx) => {
          const { grant, issued } = record;
          const next = { grant, owner, issued, record };
          checked(next, owner);
          for (const source of sources) if (await tx.get(source.table, { grant })) throw denied();
          const entries = await history(tx, owner);
          // An older writer cannot see additional receipts. Never silently
          // truncate a combined history that is already over budget.
          if (entries.length > 128) throw forbidden('Receipt capacity exceeded', RECEIPT_LIMIT);
          if (entries.length === 128) {
            const oldest = entries[127];
            if (!oldest || oldest.record.scope.expires > epochNow()) throw denied();
            tx.delete(oldest.source.table, { grant: oldest.record.grant });
          }
          const { table } = primary.definition === retained && record.investigation ? extra! : primary;
          tx.put(table, next);
          return null;
        }, ctx),
      history: ({ owner }, ctx) =>
        self.tx(async (tx) => (await history(tx, owner)).map((e) => e.record), ctx),
      change: ({ owner, grant, op, page, scanned, gaps }, ctx) =>
        self.tx(async (tx) => {
          const first = await tx.get(primary.table, { grant });
          const second = extra && (await tx.get(extra.table, { grant }));
          if (first && second) throw denied();
          const row = first ?? second;
          if (!row || row.grant !== grant) throw denied();
          const { table, definition } = first ? primary : extra!;
          const record = { ...checked(row, owner) };
          if (definition === retained && record.investigation) throw denied();
          const now = epochNow();
          if (op === 'attempt') record.attempts++;
          else if (op === 'revoke') record.revoked = true;
          else if (record.investigation) {
            const v = record.investigation;
            if (record.revoked || now < row.issued || now >= record.scope.expires || v.completed)
              throw denied();
            if (op === 'batch' && page === v.batches + 1 && scanned !== undefined && gaps !== undefined) {
              record.investigation = { ...v, batches: page, scanned, gaps };
              record.authorized = [now]; // bounded last-authorization clock, plus total batch count
            } else if (op === 'complete' && page === v.batches)
              record.investigation = { ...v, completed: now };
            else throw denied();
          } else {
            if (
              op !== 'authorize' ||
              record.revoked ||
              now < row.issued ||
              now >= record.scope.expires ||
              page !== record.authorized.length + 1 ||
              page > 6
            )
              throw denied();
            record.authorized = [...record.authorized, now];
          }
          checked({ ...row, record }, owner);
          tx.put(table, { ...row, record });
          return null;
        }, ctx),
    };
  });
}
