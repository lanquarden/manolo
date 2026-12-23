import {
  arr,
  bool,
  editor,
  type IdOf,
  int,
  method,
  obj,
  participant,
  Server,
  type Static,
  str,
  viewer,
  WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { messages } from "./messages.ts";
import { householdPlugin } from "./plugin.ts";

export const ListItem = obj({ id: str(), text: str() });
export type ListItem = Static<typeof ListItem>;

export const ListState = obj({ revision: int({ min: 0 }), items: arr(ListItem) });
export type ListState = Static<typeof ListState>;

/**
 * A household list shared through stock Roam roles. Its Read tick is Viewer+ and its Write tick is
 * Participant+; no tick requires owner or Admin.
 */
export const HouseholdListKind = householdPlugin.thing("list", {
  version: 1,
  make: { atLeast: editor },
  state: { revision: int({ min: 0 }), items: arr(ListItem) },
  methods: {
    add: method(obj({ text: str({ min: 1, max: 200 }) }), int()),
  },
  ticks: {
    read: { label: messages.message("tickRead"), gives: ["revision", "items"], atLeast: viewer },
    write: {
      label: messages.message("tickWrite"),
      gives: ["read", "add"],
      atLeast: participant,
    },
  },
  input: obj({}),
  seed: { name: "Household list", input: {} },
});

export type HouseholdListId = IdOf<typeof HouseholdListKind>;
export const HouseholdListId = str<HouseholdListId>();

/**
 * An app-facing server object, shaped like the pilot's owner-only ShoppingList remote. Its admission
 * reads the caller's stock ticks for `list` in `workspace`; it never calls admitOwner.
 */
export const HouseholdShoppingList = householdPlugin.remote("shopping", {
  version: 1,
  params: { workspace: WorkspaceId, list: HouseholdListId },
  hostAddress: () => Server(),
  admission: obj({ write: bool() }),
  state: { revision: int({ min: 0 }), items: arr(ListItem) },
  methods: {
    snapshot: method(obj({}), ListState),
    add: method(obj({ text: str({ min: 1, max: 200 }) }), int()),
  },
});
