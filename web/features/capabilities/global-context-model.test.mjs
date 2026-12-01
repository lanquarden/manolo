import assert from "node:assert/strict";
import test from "node:test";
import {
  acceptableNewPath, bundleBytes, draftDirty, globalMessage, readFileMap, readGlobalState, safeRelativePath,
} from "./global-context-model.ts";

const revision = (letter) => letter.repeat(64);

test("acceptableNewPath mirrors the paths the worker stores", () => {
  assert.equal(acceptableNewPath("AGENTS.md"), true);
  assert.equal(acceptableNewPath(".agents/skills/alpha/SKILL.md"), true);
  assert.equal(acceptableNewPath(".agents/skills/my-skill/references/notes.txt"), true);
  assert.equal(acceptableNewPath(".agents/skills/Alpha/SKILL.md"), false);
  assert.equal(acceptableNewPath(".agents/skills/alpha"), false);
  assert.equal(acceptableNewPath(".agents/skills/alpha/"), false);
  assert.equal(acceptableNewPath("notes.md"), false);
  assert.equal(acceptableNewPath("/AGENTS.md"), false);
  assert.equal(acceptableNewPath("AGENTS.md/extra"), false);
  assert.equal(acceptableNewPath("../AGENTS.md"), false);
  assert.equal(acceptableNewPath(""), false);
});

test("safeRelativePath rejects traversal, control characters and empty segments", () => {
  assert.equal(safeRelativePath("a/b.txt"), true);
  assert.equal(safeRelativePath("a//b.txt"), false);
  assert.equal(safeRelativePath("a/./b.txt"), false);
  assert.equal(safeRelativePath("a/../b.txt"), false);
  assert.equal(safeRelativePath("a\\b.txt"), false);
  assert.equal(safeRelativePath("a/\u0007.txt"), false);
  assert.equal(safeRelativePath("a".repeat(241)), false);
});

test("readGlobalState rebuilds the revision, previous revision and file map", () => {
  const state = readGlobalState({
    revision: revision("a"),
    previous: null,
    files: { "AGENTS.md": "# Guidance", ".agents/skills/alpha/SKILL.md": "# Alpha" },
  });
  assert.equal(state.revision, revision("a"));
  assert.equal(state.previous, null);
  assert.deepEqual([...state.files], [
    ["AGENTS.md", "# Guidance"],
    [".agents/skills/alpha/SKILL.md", "# Alpha"],
  ]);
});

test("readGlobalState refuses malformed revisions, file maps and unsafe text", () => {
  const valid = { revision: revision("a"), previous: null, files: {} };
  assert.throws(() => readGlobalState({ ...valid, revision: "short" }), /Unexpected Global context response/);
  assert.throws(() => readGlobalState({ ...valid, previous: 3 }), /Unexpected Global context response/);
  assert.throws(() => readGlobalState({ ...valid, files: [] }), /Unexpected Global context response/);
  assert.throws(() => readGlobalState({ ...valid, files: { "../x": "text" } }), /Unexpected Global context response/);
  assert.throws(() => readGlobalState({ ...valid, files: { "AGENTS.md": 7 } }), /Unexpected Global context response/);
  assert.throws(
    () => readGlobalState({ ...valid, files: { "AGENTS.md": "bell\u0007" } }),
    /Unexpected Global context response/,
  );
  assert.throws(() => readGlobalState(null), /Unexpected Global context response/);
});

test("readFileMap accepts the exported wrapper and a bare map", () => {
  assert.deepEqual([...readFileMap({ files: { "AGENTS.md": "# A" } })], [["AGENTS.md", "# A"]]);
  assert.deepEqual([...readFileMap({ "AGENTS.md": "# A" })], [["AGENTS.md", "# A"]]);
  assert.throws(() => readFileMap({ "AGENTS.md": 1 }), /must be text/);
  assert.throws(() => readFileMap({ "notes.md": "x" }), /Only AGENTS\.md or \.agents\/skills/);
  assert.throws(() => readFileMap({ "../AGENTS.md": "x" }), /Only AGENTS\.md or \.agents\/skills/);
  assert.throws(() => readFileMap({ "AGENTS.md": "x", ".agents\\x": "y" }), /Only AGENTS\.md or \.agents\/skills/);
  assert.throws(() => readFileMap([]), /Paste a JSON object/);
});

test("draftDirty sees an added, removed or changed file and nothing else", () => {
  const saved = new Map([["AGENTS.md", "a"], [".agents/skills/alpha/SKILL.md", "b"]]);
  assert.equal(draftDirty(saved, new Map(saved)), false);
  assert.equal(draftDirty(saved, new Map([["AGENTS.md", "a"]])), true);
  assert.equal(draftDirty(saved, new Map([...saved, ["AGENTS.md", "c"]])), true);
  assert.equal(draftDirty(saved, new Map([...saved, [".agents/skills/beta/SKILL.md", ""]])), true);
});

test("bundleBytes counts UTF-8 bytes, which is what the worker bounds", () => {
  assert.equal(bundleBytes(new Map([["AGENTS.md", "abc"]])), 3);
  assert.equal(bundleBytes(new Map([["AGENTS.md", "é"]])), 2);
  assert.equal(bundleBytes(new Map()), 0);
});

test("globalMessage separates a stale save from a lost draft", () => {
  assert.match(globalMessage(409, true), /Copy your unsaved edits/);
  assert.match(globalMessage(409, false), /Refresh Capabilities/);
  assert.match(globalMessage(400, false), /AGENTS\.md or files inside/);
  assert.match(globalMessage(413, false), /too large/);
  assert.match(globalMessage(507, false), /full/);
  assert.match(globalMessage(404, false), /unavailable/);
  assert.equal(globalMessage(undefined, false), "Could not reach Manolo. Check the connection and try again.");
});
