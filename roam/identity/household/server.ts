import { allow, constant, defineFacet, deny, forbidden } from "@earendil-works/pi-roam/v1";
import { callerOfPrincipal, givesTo, thingServer } from "@earendil-works/pi-roam/v1/server";
import { HouseholdListKind, HouseholdShoppingList } from "./contract.ts";
import { messages } from "./messages.ts";
import { HouseholdStore, serveStore } from "./store.ts";

export default defineFacet((host) => {
  serveStore(host);

  thingServer(host, HouseholdListKind, {
    implement: ({ thing, self }) => {
      const store = self.get(HouseholdStore, {});
      return {
        revision: () => self.derive([self.liveQuery(store.rows.one, { list: thing }, { first: 1 })], ([{ rows }]) => rows[0]?.revision ?? 0),
        items: () => self.derive([self.liveQuery(store.rows.one, { list: thing }, { first: 1 })], ([{ rows }]) => rows[0]?.items ?? []),
        add: ({ text }, ctx) => store.add({ list: thing, text }, ctx),
      };
    },
  });

  host.serve(
    HouseholdShoppingList,
    ({ workspace, list }, _principal, { write }, self) => {
      const store = self.get(HouseholdStore, {});
      const row = () => self.liveQuery(store.rows.one, { list }, { first: 1 });
      return {
        revision: self.derive([row()], ([{ rows }]) => rows[0]?.revision ?? 0),
        items: self.derive([row()], ([{ rows }]) => rows[0]?.items ?? []),
        snapshot: (_args, ctx) => store.snapshot({ list }, ctx),
        add: async ({ text }, ctx) => {
          if (!write) {
            throw forbidden("household: write requires the list's write tick", messages.message("readOnly"));
          }
          return store.add({ list, text }, ctx);
        },
      };
    },
    {
      admit: ({ workspace, list }, principal, self) => {
        const caller = callerOfPrincipal(principal);
        if (caller.kind !== "person") return constant(deny("household: people only"));
        return self.derive([givesTo(self, workspace, caller)], ([answers]) => {
          const answer = Object.hasOwn(answers, list) ? answers[list] : undefined;
          if (answer === undefined || answer.kind !== HouseholdListKind.name || !answer.ticks.includes("read")) {
            return deny("household: not a household list here", messages.message("notMember"));
          }
          return allow({ write: answer.ticks.includes("write") });
        });
      },
    },
  );
});
