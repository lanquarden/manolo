// The pending turn record, ported from the legacy shell's suite (`test/pending-turn.test.mjs`) to the Next module the page
// actually imports. The window being closed is unchanged (design §8 "Handoff windows"): the worker commits an admission,
// the reply is lost or the page is reloaded, and the browser must not lose the ID that ties it to that turn.
//
// The module reads `localStorage` itself rather than taking a store, exactly as the browser gives it one, so each case
// installs a fake `globalThis.localStorage` and leaves the real functions under test.

import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import {
  PENDING_TURN_STORAGE,
  clearPendingTurn,
  pendingTurnKey,
  readPendingTurn,
  writePendingTurn,
} from "./pending.ts";

const OWNER = "owner";
const AGENT = "canary";

function install(store) {
  Object.defineProperty(globalThis, "localStorage", { value: store, configurable: true, writable: true });
  return store;
}

const fakeStorage = () => {
  const entries = new Map();
  return {
    entries,
    getItem: (key) => (entries.has(key) ? entries.get(key) : null),
    setItem: (key, value) => { entries.set(key, String(value)); },
    removeItem: (key) => { entries.delete(key); },
  };
};

beforeEach(() => { install(fakeStorage()); });
afterEach(() => { Object.defineProperty(globalThis, "localStorage", { value: undefined, configurable: true, writable: true }); });

test("a pending turn is filed per owner and agent, and read back exactly", () => {
  const turn = { id: "5b0fa0f1-6d70-4d2c-9a55-0a4e0cbb2f1a", text: "Which date?" };
  assert.equal(writePendingTurn(OWNER, AGENT, turn), true);
  assert.deepEqual(readPendingTurn(OWNER, AGENT), turn);
  // Another conversation in the same browser has its own record: one owner's submission is not another's.
  assert.equal(readPendingTurn(OWNER, "other"), undefined);
  assert.equal(readPendingTurn("tester", AGENT), undefined);
  assert.equal(pendingTurnKey(OWNER, AGENT), `${PENDING_TURN_STORAGE}.${OWNER}.${AGENT}`);
  // The key is the legacy one, so a page handed over from the retired shell finds the same record.
  assert.equal(PENDING_TURN_STORAGE, "manolo.pending-turn.v1");
});

test("an unusable key or turn is refused rather than stored", () => {
  const store = globalThis.localStorage;
  assert.equal(pendingTurnKey("owner:not-a-browser-name", AGENT), undefined);
  assert.equal(pendingTurnKey(OWNER, ""), undefined);
  for (const turn of [undefined, null, {}, { id: "not a valid id", text: "x" }, { id: "ok", text: "" },
    { id: "ok", text: "   " }, { id: "ok", text: "x".repeat(4001) }, { id: "ok", text: 7 }]) {
    assert.equal(writePendingTurn(OWNER, AGENT, turn), false, JSON.stringify(turn));
  }
  assert.equal(store.entries.size, 0);
});

test("storage that is absent, disabled or full degrades to \"not remembered\" instead of throwing", () => {
  const broken = {
    getItem() { throw new Error("denied"); },
    setItem() { throw new Error("denied"); },
    removeItem() { throw new Error("denied"); },
  };
  install(broken);
  assert.equal(writePendingTurn(OWNER, AGENT, { id: "ok", text: "x" }), false);
  assert.deepEqual(readPendingTurn(OWNER, AGENT), undefined);
  assert.equal(clearPendingTurn(OWNER, AGENT, "ok"), false);

  // A browser with no storage at all (or one whose getter throws, as Safari's does under a policy) is the same case.
  Object.defineProperty(globalThis, "localStorage", {
    get() { throw new Error("SecurityError"); }, configurable: true,
  });
  assert.equal(writePendingTurn(OWNER, AGENT, { id: "ok", text: "x" }), false);
  assert.deepEqual(readPendingTurn(OWNER, AGENT), undefined);
});

test("a corrupted record is dropped instead of being offered as a resume", () => {
  const store = globalThis.localStorage;
  const key = pendingTurnKey(OWNER, AGENT);
  for (const raw of ["", "not json", '{"id":"ok"}', '{"text":"hello"}', "[]", '{"id":"bad id","text":"hello"}',
    JSON.stringify({ id: "ok", text: "x".repeat(4001) }), "x".repeat(20_000)]) {
    store.setItem(key, raw);
    assert.deepEqual(readPendingTurn(OWNER, AGENT), undefined, raw.slice(0, 40));
    assert.equal(store.entries.has(key), false, "the unusable record is removed");
  }
});

test("clearing is scoped to the turn that was answered", () => {
  const store = globalThis.localStorage;
  const first = { id: "first", text: "One" };
  const second = { id: "second", text: "Two" };
  writePendingTurn(OWNER, AGENT, first);
  // A different tab's newer submission is not cleared by an older turn finishing.
  assert.equal(clearPendingTurn(OWNER, AGENT, second.id), false);
  assert.deepEqual(readPendingTurn(OWNER, AGENT), first);
  // Its own answer clears it, and clearing again is harmless.
  assert.equal(clearPendingTurn(OWNER, AGENT, first.id), true);
  assert.equal(readPendingTurn(OWNER, AGENT), undefined);
  assert.equal(clearPendingTurn(OWNER, AGENT, first.id), true);
  // An unconditional clear is what a corrupted record uses: it names no turn that could be another tab's.
  writePendingTurn(OWNER, AGENT, second);
  assert.equal(clearPendingTurn(OWNER, AGENT, undefined), true);
  assert.equal(store.entries.size, 0);
});

test("a reload finds the record the page wrote before it was interrupted", () => {
  // The Next page never re-POSTs a turn; it reads this record to offer the owner their text back and a read-only status
  // check. So the guarantee is that the same record survives a reload, scoped to the same conversation.
  writePendingTurn(OWNER, AGENT, { id: "interrupted-1", text: "Which date should I use?" });
  assert.equal(readPendingTurn(OWNER, AGENT).id, "interrupted-1");
  assert.equal(readPendingTurn(OWNER, AGENT).text, "Which date should I use?");
  // A different conversation on the same browser does not see it.
  assert.equal(readPendingTurn(OWNER, "other"), undefined);
});
