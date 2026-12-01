import assert from "node:assert/strict";
import test from "node:test";
import { mcpMessage, readMcpState, safeAuthUrl } from "./mcp-model.ts";

test("readMcpState keeps usable servers and drops rows the panel cannot name", () => {
  const state = readMcpState({
    servers: [
      { name: "home", state: "connected", tools: 3, description: "House tools" },
      { name: "", state: "connected", tools: 1 },
      null,
      { state: "connected" },
    ],
    error: "mcp.json has an unknown field: foo",
    config: "{\n  \"mcpServers\": {}\n}\n",
  });
  assert.deepEqual(state.servers, [{ name: "home", state: "connected", tools: 3, description: "House tools" }]);
  assert.equal(state.error, "mcp.json has an unknown field: foo");
  assert.equal(state.config, "{\n  \"mcpServers\": {}\n}\n");
});

test("readMcpState defaults a missing inventory without dereferencing it", () => {
  assert.deepEqual(readMcpState({}), { servers: [], error: null, config: "" });
  assert.deepEqual(readMcpState({ servers: "nope", error: 1, config: 2 }), { servers: [], error: null, config: "" });
  assert.throws(() => readMcpState(null), /Unexpected MCP response/);
});

test("readMcpState treats a negative tool count and an unsafe auth URL as absent", () => {
  const [server] = readMcpState({
    servers: [{ name: "s", state: "unreachable", tools: -1, authUrl: "javascript:alert(1)" }],
  }).servers;
  assert.equal(server.tools, 0);
  assert.equal("authUrl" in server, false);
});

test("safeAuthUrl only hands an http(s) authorization page to window.open", () => {
  assert.equal(safeAuthUrl("https://auth.example/authorize?state=1"), "https://auth.example/authorize?state=1");
  assert.equal(safeAuthUrl("http://127.0.0.1:8080/callback"), "http://127.0.0.1:8080/callback");
  assert.equal(safeAuthUrl("javascript:alert(1)"), undefined);
  assert.equal(safeAuthUrl("data:text/html,hi"), undefined);
  assert.equal(safeAuthUrl("/relative"), undefined);
  assert.equal(safeAuthUrl(""), undefined);
  assert.equal(safeAuthUrl(42), undefined);
});

test("mcpMessage names the refusal instead of echoing a bare status", () => {
  assert.match(mcpMessage(400), /mcp\.json was rejected/);
  assert.match(mcpMessage(503), /unavailable/);
  assert.match(mcpMessage(401), /session ended/);
  assert.match(mcpMessage(undefined), /Could not reach Manolo/);
});
