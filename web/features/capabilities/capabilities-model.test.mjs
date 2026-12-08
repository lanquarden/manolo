import assert from "node:assert/strict";
import test from "node:test";
import { capabilitiesMessage, profileLabel, readInventory } from "./capabilities-model.ts";

const base = {
  agent: { id: "manolo", instructions: "Be useful." },
  conversation: { id: "chat", role: "conversation", description: "The main Chat conversation." },
  tools: [{ name: "read", description: "Read a file", source: "builtin" }],
  blueprints: [{ id: "task-general", role: "task" }],
  profiles: [{ id: "fast", model: "small", thinkingLevel: "low" }],
  agentsFiles: [{ path: "AGENTS.md", bytes: 12 }],
  skills: [{ name: "alpha", description: "Summarise.", path: ".agents/skills/alpha/SKILL.md", source: "workspace" }],
};

test("readInventory keeps the bounded inventory the relay projects", () => {
  const inventory = readInventory(base);
  assert.deepEqual(inventory.agent, { id: "manolo", instructions: "Be useful." });
  assert.deepEqual(inventory.tools, [{ name: "read", description: "Read a file", source: "builtin" }]);
  // The conversation Blueprint is one top-level row, never a member of the catalog `create_task` accepts.
  assert.deepEqual(inventory.conversation, { id: "chat", role: "conversation", description: "The main Chat conversation." });
  assert.deepEqual(inventory.blueprints, [{ id: "task-general", role: "task" }]);
  assert.deepEqual(inventory.profiles, [{ id: "fast", model: "small", thinkingLevel: "low" }]);
  assert.deepEqual(inventory.agentsFiles, [{ path: "AGENTS.md", bytes: 12 }]);
  assert.deepEqual(inventory.skills, [{
    name: "alpha", description: "Summarise.", path: ".agents/skills/alpha/SKILL.md", source: "workspace",
  }]);
});

test("readInventory accepts a worker that predates the optional sections", () => {
  const inventory = readInventory({ agent: base.agent });
  assert.deepEqual(inventory, {
    agent: base.agent, tools: [], blueprints: [], profiles: [], agentsFiles: [], skills: [],
  });
  // No conversation row is reported as no conversation row, never as an empty one.
  assert.equal("conversation" in inventory, false);
});

test("readInventory refuses a response without an agent and its instructions", () => {
  assert.throws(() => readInventory(null), /Unexpected capabilities response/);
  assert.throws(() => readInventory({}), /Unexpected capabilities response/);
  assert.throws(() => readInventory({ agent: { id: "x" } }), /Unexpected capabilities response/);
  assert.throws(() => readInventory({ agent: { instructions: "x" } }), /Unexpected capabilities response/);
});

test("readInventory keeps a conversation row out of the Task catalog it is projected beside", () => {
  const inventory = readInventory({
    agent: base.agent,
    conversation: { id: "chat", role: "conversation", tools: ["read"], files: [{ path: "CHAT.md", bytes: 10 }] },
    // A row that reached the catalog with the conversation role is dropped rather than offered as a Task.
    blueprints: [{ id: "task-general", role: "task" }, { id: "chat", role: "conversation" }],
  });
  assert.deepEqual(inventory.blueprints.map((row) => row.id), ["task-general"]);
  assert.deepEqual(inventory.conversation, {
    id: "chat", role: "conversation", tools: ["read"], files: [{ path: "CHAT.md", bytes: 10 }],
  });
});

test("readInventory preserves the three Blueprint tool states and the pinned configuration", () => {
  const inventory = readInventory({
    agent: base.agent,
    blueprints: [
      { id: "exact", tools: ["read", "edit"], files: [{ path: "AGENTS.md", bytes: 20 }], repository: { name: "repo", base: "main" }, globalContext: true },
      { id: "legacy", tools: null },
      { id: "omitted" },
      { id: "bad", tools: ["ok", 7], profile: { id: "fast", model: "small" } },
    ],
  });
  assert.deepEqual(inventory.blueprints[0], {
    id: "exact", tools: ["read", "edit"], files: [{ path: "AGENTS.md", bytes: 20 }],
    repository: { name: "repo", base: "main" }, globalContext: true,
  });
  assert.equal(inventory.blueprints[1].tools, null);
  assert.equal("tools" in inventory.blueprints[2], false);
  assert.deepEqual(inventory.blueprints[3].tools, ["ok"]);
  assert.deepEqual(inventory.blueprints[3].profile, { id: "fast", model: "small" });
});

test("readInventory drops nameless rows instead of rendering empty ones", () => {
  const inventory = readInventory({
    agent: base.agent,
    conversation: { role: "conversation" },
    tools: [{ description: "no name" }],
    profiles: [{}],
    skills: [{ name: "" }],
    agentsFiles: [{ bytes: 1 }],
    blueprints: [{ role: "task" }],
  });
  assert.deepEqual(inventory.tools, []);
  assert.deepEqual(inventory.profiles, []);
  assert.deepEqual(inventory.skills, []);
  assert.deepEqual(inventory.agentsFiles, []);
  assert.deepEqual(inventory.blueprints, []);
  assert.equal("conversation" in inventory, false);
});

test("profileLabel matches the chat model picker", () => {
  assert.equal(profileLabel({ model: "small", thinkingLevel: "low" }), "small · low");
  assert.equal(profileLabel({ model: "small" }), "small");
  assert.equal(profileLabel({}), "model not listed");
});

test("capabilitiesMessage explains an unreachable worker", () => {
  assert.match(capabilitiesMessage(503), /unavailable/);
  assert.match(capabilitiesMessage(401), /session ended/);
  assert.match(capabilitiesMessage(undefined), /Could not reach Manolo/);
  assert.match(capabilitiesMessage(500), /500/);
});

test("statusOf reads the client error status and ignores anything else", async () => {
  const { statusOf } = await import("./capabilities-model.ts");
  assert.equal(statusOf(Object.assign(new Error("x"), { status: 409 })), 409);
  assert.equal(statusOf(new Error("x")), undefined);
  assert.equal(statusOf({ status: "409" }), undefined);
  assert.equal(statusOf(null), undefined);
});
