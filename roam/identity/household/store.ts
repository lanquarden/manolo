import {
  arr,
  eq,
  type FacetHost,
  int,
  json,
  method,
  obj,
  type PiRoamPrincipal,
  queries,
  query,
  str,
  uuidv7,
} from "@earendil-works/pi-roam/v1";
import { HouseholdListId, ListItem, ListState } from "./contract.ts";
import { householdPlugin } from "./plugin.ts";

const EMPTY: ListState = { revision: 0, items: [] };

export const HouseholdStore = householdPlugin.local("store", {
  version: 1,
  params: {},
  members: {
    rows: queries(ListState, { one: obj({ list: HouseholdListId }) }),
    snapshot: method(obj({ list: HouseholdListId }), ListState),
    add: method(obj({ list: HouseholdListId, text: str({ min: 1, max: 200 }) }), int()),
  },
});

const Lists = householdPlugin.table("lists", {
  version: 1,
  columns: {
    list: HouseholdListId,
    revision: int(),
    items: json(arr(ListItem), { version: 1 }),
  },
  key: ["list"],
});

export function serveStore(host: FacetHost<PiRoamPrincipal>): void {
  host.serve(HouseholdStore, (_params, self) => {
    const rows = self.table(Lists);
    return {
      rows: self.queries(
        rows,
        { map: ({ revision, items }) => ({ revision, items }), reads: ["revision", "items"] },
        { one: ({ list }: { list: HouseholdListId }) => query(Lists).where((row) => eq(row.list, list)) },
      ),
      snapshot: async ({ list }, ctx) => {
        const row = await self.tx((tx) => tx.get(rows, { list }), ctx);
        return row === undefined ? EMPTY : { revision: row.revision, items: row.items };
      },
      add: ({ list, text }, ctx) =>
        self.tx(async (tx) => {
          const row = await tx.get(rows, { list });
          const revision = (row?.revision ?? 0) + 1;
          const items = [...(row?.items ?? []), { id: uuidv7(), text }];
          if (row === undefined) tx.put(rows, { list, revision, items });
          else tx.update(rows, { list }, { revision, items });
          return revision;
        }, ctx),
    };
  });
}
