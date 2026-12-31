import {
  arr,
  bool,
  opt,
  epochNow,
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
import { AuditReceipt } from './auditor.ts';
import { kurowirePlugin } from './plugin.ts';
import type { PluginHost } from './root.ts';

// Native consent metadata only. The table cannot reconstruct a live grant.
const columns = {
  grant: str(),
  owner: PersonId,
  issued: EpochMs,
  record: json(AuditReceipt, { version: 1 }),
};
const Table = kurowirePlugin.table('audit-receipts', {
  version: 1,
  columns,
  key: ['grant'],
  indexes: { by_owner: ['owner', 'issued'] },
});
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
    const table = self.table(Table);
    const history = (owner: PersonId) =>
      query(Table)
        .where((row) => eq(row.owner, owner))
        .orderBy((row) => row.issued, 'desc');
    const denied = () => forbidden('Lead audit unavailable');
    return {
      issue: ({ owner, record }, ctx) =>
        self.tx(async (tx) => {
          const { grant, issued } = record;
          if (await tx.get(table, { grant })) throw denied();
          let count = 0;
          for await (const row of tx.rows(table, history(owner))) {
            if (++count >= 128) {
              if (row.record.scope.expires > epochNow()) throw denied();
              tx.delete(table, { grant: row.grant });
            }
          }
          tx.put(table, { grant, owner, issued, record });
          return null;
        }, ctx),
      history: ({ owner }, ctx) =>
        self.tx(async (tx) => {
          const out = [];
          for await (const row of tx.rows(table, history(owner))) out.push(row.record);
          return out;
        }, ctx),
      change: ({ owner, grant, op, page, scanned, gaps }, ctx) =>
        self.tx(async (tx) => {
          const row = await tx.get(table, { grant });
          if (!row || row.owner !== owner) throw denied();
          const record = { ...row.record };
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
          tx.put(table, { ...row, record });
          return null;
        }, ctx),
    };
  });
}
