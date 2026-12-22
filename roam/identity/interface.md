# Household plugin integration for non-owner accounts

Recommended for the stock Roam 1.11.0 Household plugin (the pilot's `ShoppingList` shape): authorize an app
operation from stock role ticks on a Household thing or place, never from `admitOwner`, an owner/admin grant,
a client-supplied member id, or a hidden UI control.

## Exact integration

1. **Give the Household data a thing kind with ordinary ticks.** `Read` is `viewer`+; `Write` is `participant`+.
   Do not require `admin`/`editor` for family use. Seed one Household list in Pi or make it in a dedicated
   leaf Household place; keep the list id stable.
2. **Share only that thing (or that leaf place) with family accounts.** The owner uses stock Share
   (`Workspace.invite({ target: { thing: listId }, role: "participant" })`, or `Workspace.setRole`), and the
   invitee redeems the link via `/_pi-roam/invite/`, which creates a normal non-owner sign-in. Never flip the
   owner flag and never grant Admin/Editor at Pi. A Participant on a thing is not present at Pi.
3. **Admit server objects live from `givesTo`.** Replace `{ admit: admitOwner }` with the shape below (full
   implementation in `household/server.ts`):

```ts
import { allow, constant, deny, forbidden } from "@earendil-works/pi-roam/v1";
import { callerOfPrincipal, givesTo } from "@earendil-works/pi-roam/v1/server";

host.serve(ShoppingList, ({ workspace, list }, _principal, { write }, self) => ({
  // ...read/write the plugin store keyed by list...
  add: async ({ text }, ctx) => {
    if (!write) throw forbidden("household: write requires the list's write tick",
      messages.message("readOnly"));
    return store.add({ list, text }, ctx);
  },
}), {
  admit: ({ workspace, list }, principal, self) => {
    const caller = callerOfPrincipal(principal);
    if (caller.kind !== "person") return constant(deny("household: people only"));
    return self.derive([givesTo(self, workspace, caller)], ([answers]) => {
      const answer = Object.hasOwn(answers, list) ? answers[list] : undefined;
      if (answer === undefined || answer.kind !== HouseholdListKind.name ||
          !answer.ticks.includes("read")) {
        return deny("household: not a household list here", messages.message("notMember"));
      }
      return allow({ write: answer.ticks.includes("write") });
    });
  },
});
```

For a page, let stock `thingPage`/`useHeld` hold the Household kind so ticks themselves hide ungranted
methods, or use the remote above with `{ workspace, list }` in its params. An HTTP route must apply the same
principal/person and live Household answer check in its handler; never trust a URL person id or a mount.

## Restricted execution rules

- A non-owner family account should hold **only** its Household thing/place role. Do not grant Editor or Admin
  anywhere below Pi: stock machine `use` has `here: true`, so Editor/Admin on a project or session grants
  `This device` Use (files, terminal, session work) even without a Pi role. With only a thing role, tests show
  `ControlPlugins`, `AllPeople`, `Machines`, `Files`, peer sessions, chat and terminals are denied.
- Keep Household state keyed by the list/place; revocation is a role-row removal (`Workspace.unsetRole` or
  `setRole none`) or `AllPeople.removePerson`. Admissions built on `givesTo` cut live references; removing the
  person also ends real sign-ins. Do not cache role decisions.
- If a family member later needs sessions/chat, that is a separate capability: stock Roam gives an Editor of
  their own session Use on This device. Until a separate execution target/device policy withholds This device,
  keep household-only accounts out of Editor/Admin places.

## Proof

`bash roam/identity/run.sh` (Node 26 from `roam/node_modules/node-linux-x64/bin/node`, local
`chrome-headless-shell`) runs the stock test host (`testServer`) with real built-ins, stock invite/sign-in,
real WebSocket admissions, the real Coding terminal UI, role revocation, person removal and a positive owner
file/terminal check. It uses no real accounts, credentials or deployments. It does not cover cluster route
separation, per-person workloads/homes or proxy/network policy; those remain I1 cluster gates.
