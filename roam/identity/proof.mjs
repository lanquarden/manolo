// Focused stock Roam 1.11.0 identity/authorization proof. Run from roam/identity through run.sh.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import {
  AllPeople,
  BACKGROUND_CONTEXT as context,
  sessionOf,
  SIGN_IN_STORAGE,
  until,
  Workspace,
} from "@earendil-works/pi-roam/v1";
import { ControlPlugins } from "@earendil-works/pi-roam/v1/control";
import { Machines, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { Files } from "@earendil-works/pi-roam/v1/files";
import { AgentConversation, SessionPresence, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { owner, testServer, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { HouseholdListKind, HouseholdShoppingList } from "./household/contract.ts";

const pass = (line) => console.log(`PASS ${line}`);

async function rejected(what, action) {
  try {
    const value = await action();
    if (value && typeof value.release === "function") value.release();
  } catch (error) {
    return error;
  }
  assert.fail(`${what}: expected refusal, but access was allowed`);
}

async function allowed(what, action) {
  try {
    return await action();
  } catch (error) {
    assert.fail(`${what}: expected allowed, got ${error?.message ?? error}`);
  }
}

const server = await testServer({ plugins: ["household"] }, context);
const clients = [];
let browser;
try {
  const ownerPerson = await owner(server, context);
  assert.equal(ownerPerson.kind, "person");
  const ownerClient = await server.client(ownerPerson, context);
  clients.push(ownerClient);
  const origin = `http://127.0.0.1:${server.port}`;
  const store = await thingsStore(server.host, context);
  const piId = store.pi;
  const ownerRow = await store.person(ownerPerson.person, context);
  assert.equal(ownerRow?.owner, true);

  const listId = await server.host.root(async (ctx) => {
    const one = await ctx.get(OneThing, { kind: HouseholdListKind.name });
    return until(one.thing, (thing) => thing !== "", ctx);
  }, context);
  const deviceId = await server.host.root(async (ctx) => {
    const one = await ctx.get(OneThing, { kind: ThisDevice.name });
    return until(one.thing, (thing) => thing !== "", ctx);
  }, context);
  assert.ok(listId && deviceId);

  const ownerSession = await store.makeWorkspace({
    kind: SessionWorkspace.name,
    workspace: piId,
    name: "Owner session",
    input: { model: null, location: null },
    by: { kind: "person", person: ownerPerson.person },
  }, context);
  const ownerSessionId = sessionOf(ownerSession);

  const carol = await store.createPerson({ name: "Carol", madeBy: { kind: "manual" } }, context);
  assert.equal((await store.person(carol, context))?.owner, false);
  const carolSession = await store.makeWorkspace({
    kind: SessionWorkspace.name,
    workspace: piId,
    name: "Carol session",
    input: { model: null, location: null },
    by: { kind: "person", person: carol },
  }, context);
  const carolSessionId = sessionOf(carolSession);

  const ownerWs = await ownerClient.get(Workspace, { workspace: piId }, context);
  // Real Share API: owner invites a non-owner to one list thing as Participant. No Global or Admin role.
  const invite = await ownerWs.invite({ target: { thing: listId }, role: "participant", uses: 1, note: "Bob" }, context);
  const inviteToken = invite.url.includes("#")
    ? invite.url.slice(invite.url.indexOf("#") + 1)
    : await (async () => {
        // No public address: the invite may be hosted under the test origin.
        const url = new URL(invite.url, origin);
        return url.hash ? url.hash.slice(1) : url.pathname.slice(url.pathname.lastIndexOf("/") + 1);
      })();
  const redeem = await fetch(`${origin}/_pi-roam/invite/`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: inviteToken, name: "Bob" }),
  });
  assert.equal(redeem.status, 200);
  const redeemed = await redeem.json();
  assert.equal(typeof redeemed.token, "string");
  assert.equal((await fetch(`${origin}/_pi-roam/signed-in`, {
    headers: { authorization: `Bearer ${redeemed.token}` },
  })).status, 200);
  const bobRow = (await store.persons(context)).find((row) => row.name === "Bob");
  assert.ok(bobRow);
  assert.equal(bobRow.owner, false);
  const bob = { kind: "person", person: bobRow.person, name: bobRow.name };
  const bobRoles = await store.rolesOf({ kind: "person", person: bobRow.person }, context);
  assert.equal(bobRoles.length, 1);
  assert.equal(bobRoles[0].role, "participant");
  assert.equal(bobRoles[0].at, listId);
  pass("non-owner Bob signs in through a stock invite and holds only Participant on the Household list thing");

  const bobClient = await server.client(bob, context);
  const carolClient = await server.client({ kind: "person", person: carol, name: "Carol" }, context);
  clients.push(bobClient, carolClient);

  // Actual allowed Household access, not a mount or UI check.
  const bobList = await allowed("Bob reads the Household plugin object", () =>
    bobClient.get(HouseholdShoppingList, { workspace: piId, list: listId }, context));
  const added = await allowed("Bob writes the Household list", () => bobList.add({ text: "Milk" }, context));
  assert.equal(added, 1);
  const snap = await bobList.snapshot({}, context);
  assert.equal(snap.revision, 1);
  assert.equal(snap.items[0].text, "Milk");
  const ownerList = await allowed("Owner reads the same list", () =>
    ownerClient.get(HouseholdShoppingList, { workspace: piId, list: listId }, context));
  assert.deepEqual(await ownerList.snapshot({}, context), snap);
  await rejected("Carol without a role reads the Household plugin object", () =>
    carolClient.get(HouseholdShoppingList, { workspace: piId, list: listId }, context));
  // The stock kind's ticks enforce the same boundary without a custom remote.
  const bobKind = await allowed("Bob holds the Household list thing", () =>
    bobClient.get(HouseholdListKind.contract, { workspace: piId, thing: listId }, context));
  assert.ok(bobKind.granted.has("read") && bobKind.granted.has("write"));
  bobKind.release();
  const carolKind = await rejected("Carol cannot hold the Household list thing", () =>
    carolClient.get(HouseholdListKind.contract, { workspace: piId, thing: listId }, context));
  assert.ok(carolKind);
  pass("allowed Household read/write works via stock roles; an ungranted non-owner is refused");

  // Restricted execution and privilege.
  await rejected("Bob cannot open owner plugin control", () => bobClient.get(ControlPlugins, {}, context));
  await rejected("Bob cannot list all people", () => bobClient.get(AllPeople, {}, context));
  await rejected("Bob cannot list machines at Pi", () => bobClient.get(Machines, { workspace: piId }, context));
  await rejected("Bob cannot open This device files", () =>
    bobClient.get(Files, { workspace: piId, machine: deviceId }, context));
  await rejected("Bob cannot access owner session workspace", () =>
    bobClient.get(Workspace, { workspace: ownerSession }, context));
  await rejected("Bob cannot access peer Caroline session workspace", () =>
    bobClient.get(Workspace, { workspace: carolSession }, context));
  await rejected("Bob cannot read owner session chat", () =>
    bobClient.get(AgentConversation, { session: ownerSessionId, conversation: "1" }, context));
  await rejected("Bob cannot watch owner session presence", () =>
    bobClient.get(SessionPresence, { session: ownerSessionId }, context));
  await rejected("Carol cannot access owner session", () =>
    carolClient.get(Workspace, { workspace: ownerSession }, context));
  const carolOwn = await allowed("Carol can access her own session", () =>
    carolClient.get(Workspace, { workspace: carolSession }, context));
  carolOwn.release();
  // Bob cannot create a session (a route to Editor -> This device Use).
  const bobPiMaybe = await (async () => {
    try { return await bobClient.get(Workspace, { workspace: piId }, context); }
    catch { return undefined; }
  })();
  if (bobPiMaybe !== undefined) {
    try {
      assert.equal(typeof bobPiMaybe.makeWorkspace, "undefined");
    } finally {
      bobPiMaybe.release();
    }
  }

  // Positive owner control: actual file read and terminal open on the owner's session.
  const marker = `identity-marker-${Math.random().toString(36).slice(2)}`;
  const markerPath = join(server.home, "identity-marker.txt");
  writeFileSync(markerPath, marker, { mode: 0o600 });
  const ownerMachines = await allowed("Owner lists machines", () =>
    ownerClient.get(Machines, { workspace: piId }, context));
  ownerMachines.release();
  const ownerFiles = await allowed("Owner opens This device files", () =>
    ownerClient.get(Files, { workspace: piId, machine: deviceId }, context));
  const content = await allowed("Owner reads a file on This device", () =>
    ownerFiles.read({ path: markerPath }, context));
  assert.deepEqual(content, { kind: "text", text: marker, size: Buffer.byteLength(marker) });
  ownerFiles.release();
  pass("Bob is refused control, all-people, machines, files and peer sessions; owner reads a real file");

  // Actual terminal proof through the stock Coding page: owner opens a terminal; a Viewer is refused New.
  const eve = await store.createPerson({ name: "Eve", madeBy: { kind: "manual" } }, context);
  const ownerSessionWs = await allowed("Owner holds the owner session", () =>
    ownerClient.get(Workspace, { workspace: ownerSession }, context));
  await ownerSessionWs.setRole({ party: { kind: "person", person: eve }, role: "viewer" }, context);
  ownerSessionWs.release();
  const issue = async (person, name) =>
    server.host.root(async (ctx) => (await ctx.get(SignIns, {})).issue({
      person, name, provider: "test", subject: person, label: "identity proof", kind: "browser",
    }, ctx), context);
  const ownerToken = (await issue(ownerPerson.person, ownerPerson.name)).token;
  const eveToken = (await issue(eve, "Eve")).token;
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN });
  const terminalUrl = `${origin}/w/${piId}/${ownerSession}/-/~side/pi.terminals.pane?app=pi.coding.app`;
  const openAs = async (token) => {
    const browserContext = await browser.newContext();
    const page = await browserContext.newPage();
    await page.goto(`${origin}/_pi-roam/signed-in`).catch(() => {});
    await page.evaluate(([key, value]) => localStorage.setItem(key, value), [SIGN_IN_STORAGE, token]);
    return { browserContext, page };
  };
  const ownerPage = await openAs(ownerToken);
  await ownerPage.page.goto(terminalUrl);
  await ownerPage.page.locator("[data-terminals-pane]").waitFor({ timeout: 15000 });
  await ownerPage.page.locator("[data-terminals-new]").first().click();
  await ownerPage.page.locator("[data-terminals-item]").first().waitFor({ timeout: 15000 });
  assert.ok(await ownerPage.page.locator("[data-terminals-item]").count() > 0);
  await ownerPage.browserContext.close();
  const evePage = await openAs(eveToken);
  await evePage.page.goto(terminalUrl);
  await evePage.page.locator("[data-terminals-pane]").waitFor({ timeout: 15000 });
  await evePage.page.locator("[data-terminals-item]").first().waitFor({ timeout: 15000 });
  assert.equal(await evePage.page.locator("[data-terminals-new]").count(), 0);
  await evePage.browserContext.close();
  const bobPage = await openAs(redeemed.token);
  await bobPage.page.goto(terminalUrl);
  await bobPage.page.waitForFunction(() => document.body.innerText.trim().length > 0, undefined, { timeout: 15000 });
  await bobPage.page.waitForTimeout(500);
  assert.equal(await bobPage.page.locator("[data-terminals-pane]").count(), 0);
  assert.ok(!(await bobPage.page.locator("body").innerText()).includes("New terminal"));
  await bobPage.browserContext.close();
  pass("owner opens a real terminal in Coding; Viewer Eve watches without New; ungranted Bob sees no terminal");

  // Live revocation of the Household role while Bob keeps the held object.
  await allowed("Owner revokes Bob's role on the list thing", async () => {
    await ownerWs.unsetRole({ party: { kind: "person", person: bob.person }, thing: listId }, context);
    return true;
  });
  const revokedCall = await rejected("Bob's held reference cannot write after revocation", () =>
    bobList.add({ text: "Blocked" }, context));
  assert.ok(revokedCall);
  await rejected("Bob's held reference cannot read after revocation", () => bobList.snapshot({}, context));
  await rejected("Bob cannot acquire a fresh Household reference after revocation", () =>
    bobClient.get(HouseholdShoppingList, { workspace: piId, list: listId }, context));
  assert.equal((await ownerList.snapshot({}, context)).items.length, 1);
  pass("role revocation cuts a live Household reference; no queued write lands");

  // A second non-owner joins through a fresh invite, writes, then is removed from the Pi while his object is open.
  const invite2 = await ownerWs.invite({ target: { thing: listId }, role: "participant", uses: 1, note: "Dave" }, context);
  const inviteToken2 = invite2.url.includes("#")
    ? invite2.url.slice(invite2.url.indexOf("#") + 1)
    : await (async () => {
        const url = new URL(invite2.url, origin);
        return url.hash ? url.hash.slice(1) : url.pathname.slice(url.pathname.lastIndexOf("/") + 1);
      })();
  const redeem2 = await fetch(`${origin}/_pi-roam/invite/`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: inviteToken2, name: "Dave" }),
  });
  assert.equal(redeem2.status, 200);
  const redeemed2 = await redeem2.json();
  assert.equal(typeof redeemed2.token, "string");
  const daveRow = (await store.persons(context)).find((row) => row.name === "Dave");
  assert.ok(daveRow && daveRow.owner === false);
  const dave = { kind: "person", person: daveRow.person, name: daveRow.name };
  const daveClient = await server.client(dave, context);
  clients.push(daveClient);
  const daveList = await allowed("Dave reads the Household list", () =>
    daveClient.get(HouseholdShoppingList, { workspace: piId, list: listId }, context));
  assert.equal(await daveList.add({ text: "Bread" }, context), 2);
  const allPeople = await allowed("Owner lists all people", () => ownerClient.get(AllPeople, {}, context));
  await allowed("Owner removes Dave from the Pi during the open client", async () => {
    await allPeople.removePerson({ person: dave.person }, context);
    return true;
  });
  await rejected("Removed Dave's held Household reference is cut", () => daveList.add({ text: "Late" }, context));
  await rejected("Removed Dave cannot acquire a fresh Household reference", () =>
    daveClient.get(HouseholdShoppingList, { workspace: piId, list: listId }, context));
  assert.equal((await fetch(`${origin}/_pi-roam/signed-in`, {
    headers: { authorization: `Bearer ${redeemed2.token}` },
  })).status, 401);
  assert.equal((await store.persons(context)).some((row) => row.person === dave.person), false);
  const after = await ownerList.snapshot({}, context);
  assert.deepEqual(after.items.map((item) => item.text), ["Milk", "Bread"]);
  pass("removing the member during an open client revokes the live reference and ends the real sign-in");

  ownerList.release();
  ownerWs.release();
  ownerMachines.release?.();
  assert.deepEqual(server.errors, []);
  pass("stock Roam test host completed with no background errors");
} finally {
  await browser?.close().catch(() => {});
  for (const client of clients) await client.close(context).catch(() => {});
  await server.close(context);
}
