import assert from "node:assert/strict";
import test from "node:test";
import {
  DESCRIPTION_CAP, EMPTY, FILE_CAP, INSTRUCTION_CAP, LEGEND, LEGEND_TEXT, OMITTED_NOTE, PROVENANCE_EXPLANATION,
  PROVENANCE_HINT, PROVENANCE_LABEL, TOOL_CAP, UNPROVABLE, WORKER_INTRO, descriptionClipped, detailOmitted,
  instructionClipped, inventoryRows, legacyText, limitsNote, rowBody, rowSummary, toolState, toolsChip, workerGroups,
} from "./inventory-view.ts";

const revision = "3f9c2a1b7d4e5c60a1b2c3d4e5f60718293a4b5c6d7e8f9012345678abcdef01";

// Synthetic Blueprints only: an invented agent, an invented bundle, no household data.
const conversation = {
  id: "conversation",
  role: "conversation",
  description: "The main Chat conversation.",
  profile: { id: "chat-standard", model: "vendor/harbor-2" },
  tools: ["read", "write", "bash"],
  files: [{ path: "IDENTITY.md", bytes: 1842 }],
};
const task = {
  id: "general",
  role: "task",
  description: "Generic pod Task.",
  profile: { id: "standard", model: "vendor/harbor-2", thinkingLevel: "medium" },
  tools: ["read", "bash", "report_progress", "post_inbox", "finish"],
  files: [{ path: "IDENTITY.md", bytes: 1842 }, { path: "AGENTS.md", bytes: 2914 }],
  globalContext: true,
};
const repositoryTask = { ...task, id: "repo-maintainer", globalContext: false, repository: { name: "sample-repo", base: "main" } };
const legacy = { id: "legacy-notes", role: "task", description: "Legacy text Blueprint.", tools: null, files: [] };
const omitted = { id: "audit-report", role: "task", description: "Long read-only audit." };
// Exactly what `examples/blueprints/manolo/manifest.json` produces for the conversation Blueprint: tools omitted, no profile,
// and CONVERSATION.md in the payload. Its tools being unset is its documented default, not the legacy text format.
const sampleConversation = {
  id: "conversation",
  role: "conversation",
  description: "Main conversation context. Never a delegation target.",
  tools: null,
  files: [{ path: "CONVERSATION.md", bytes: 247 }],
};

const inventory = {
  agent: { id: "atlas", instructions: "You are Atlas.", workSessionRules: "Work in small steps and run the real check." },
  conversation,
  blueprints: [task, repositoryTask, legacy, omitted],
  profiles: [{ id: "standard", model: "vendor/harbor-2", thinkingLevel: "medium" }],
  tools: [{ name: "read", source: "builtin" }, { name: "write", source: "builtin" }],
  skills: [
    { name: "release-checklist", source: "workspace", path: ".agents/skills/release-checklist/SKILL.md" },
    { name: "house-style", source: "global", path: ".agents/skills/house-style/SKILL.md", manual: true },
  ],
  agentsFiles: [{ path: "AGENTS.md", bytes: 2914 }],
};

const group = (body, key) => body.groups.find((entry) => entry.key === key);

test("the list renders the conversation Blueprint first, then the Task catalog", () => {
  const rows = inventoryRows(inventory);
  assert.equal(rows.conversation.id, "conversation");
  assert.deepEqual(rows.tasks.map((row) => row.id), ["general", "repo-maintainer", "legacy-notes", "audit-report"]);
  // A worker that reports no conversation row is not given one.
  assert.deepEqual(inventoryRows({ ...inventory, conversation: undefined }), {
    conversation: null, tasks: inventory.blueprints,
  });
});

test("a collapsed row is compact identity only", () => {
  assert.deepEqual(rowSummary(task), {
    id: "general",
    role: "Task",
    profile: "profile standard",
    tools: "5 tools",
    repository: null,
    globalContext: true,
    description: "Generic pod Task.",
    descriptionClipped: false,
  });
  assert.deepEqual(rowSummary(conversation), {
    id: "conversation",
    role: "Conversation",
    profile: "profile chat-standard",
    tools: "3 tools",
    repository: null,
    globalContext: false,
    description: "The main Chat conversation.",
    descriptionClipped: false,
  });
  assert.equal(rowSummary(repositoryTask).repository, "repo sample-repo");
  assert.equal(rowSummary({ id: "no-profile", role: "task" }).profile, null);
  assert.equal(rowSummary({ id: "blank", description: "   " }).description, null);
});

test("a Conversation Blueprint that omits tools keeps its documented default and its instruction files", () => {
  // The same wire value (`tools: null`) means two different things by role, and only a Task row can be the legacy format.
  assert.equal(toolState(sampleConversation), "worker-default");
  assert.equal(legacyText(sampleConversation), false);
  assert.equal(legacyText(legacy), true);
  assert.equal(toolsChip(sampleConversation), "worker default tools");

  const tools = group(rowBody(sampleConversation), "tools");
  assert.equal(tools.provenance, "unlisted");
  assert.match(tools.note, /documented default/);
  assert.match(tools.note, /cannot enumerate it/);
  assert.doesNotMatch(tools.note, /legacy/i);

  // The blocker: the payload carries CONVERSATION.md, and the legacy wording hid it behind "Nothing is listed here".
  const instructions = group(rowBody(sampleConversation), "instructions");
  assert.equal(instructions.provenance, "configured");
  assert.deepEqual(instructions.files, [{ path: "CONVERSATION.md", bytes: 247 }]);
  assert.doesNotMatch(instructions.note, /legacy|Nothing is listed here/i);

  // The legacy Task row still says its instructions are text the inventory does not carry.
  assert.equal(group(rowBody(legacy), "instructions").provenance, "unlisted");
  assert.match(group(rowBody(legacy), "instructions").note, /Nothing is listed here/);

  // A conversation with declared tools is a configured list, not a default, and its copy does not talk about dispatch.
  assert.equal(legacyText({ ...conversation, tools: ["read"] }), false);
  const declared = group(rowBody({ ...conversation, tools: ["read"] }), "tools");
  assert.deepEqual(declared.names, ["read"]);
  assert.doesNotMatch(declared.note, /dispatched/);
  assert.match(declared.note, /refused rather than dropping it/);
  assert.match(group(rowBody(task), "tools").note, /accepted when the Task is dispatched/);
});

test("the three tool states stay apart and neither of the two non-lists is called empty", () => {
  assert.equal(toolState(task), "declared");
  assert.equal(toolState(legacy), "worker-default");
  assert.equal(toolState(omitted), "omitted");
  assert.equal(detailOmitted(omitted), true);
  assert.equal(detailOmitted(legacy), false);

  assert.equal(toolsChip(task), "5 tools");
  assert.equal(toolsChip({ id: "one", tools: ["read"] }), "1 tool");
  assert.equal(toolsChip({ id: "none", tools: [] }), "no tools declared");
  assert.equal(toolsChip(legacy), "worker default tools");
  assert.equal(toolsChip(omitted), "configuration omitted");

  const workerDefault = group(rowBody(legacy), "tools");
  assert.equal(workerDefault.provenance, "unlisted");
  assert.match(workerDefault.note, /cannot enumerate it/);
  assert.doesNotMatch(workerDefault.note, /no tools|not bound|not opted in/i);

  // The omitted detail is one statement for the whole row, not a set of empty groups.
  assert.equal(rowBody(omitted).omitted, true);
  assert.deepEqual(rowBody(omitted).groups, []);
  assert.match(OMITTED_NOTE, /Configuration omitted/);
});

test("every provenance label has one wording, one hint and one line in the key", () => {
  assert.deepEqual(LEGEND, ["configured", "resolved", "unlisted", "omitted"]);
  for (const kind of LEGEND) {
    assert.ok(PROVENANCE_LABEL[kind], kind);
    assert.ok(PROVENANCE_HINT[kind], kind);
    assert.ok(LEGEND_TEXT[kind], kind);
    assert.ok(PROVENANCE_EXPLANATION.some((entry) => entry.kind === kind), kind);
  }
  // The key also states what the whole view cannot prove, including skills and instruction text.
  assert.ok(UNPROVABLE.some((line) => /Skills are worker-wide/.test(line)));
  assert.ok(UNPROVABLE.some((line) => /instruction text/.test(line)));
  assert.ok(UNPROVABLE.some((line) => /installed on this worker/.test(line)));
});

test("profile facts separate what the bundle configured from what this worker resolved", () => {
  const body = rowBody(task);
  const profile = group(body, "profile");
  assert.equal(profile.provenance, "resolved");
  assert.deepEqual(profile.facts, [
    { term: "Profile", value: "standard", provenance: "configured" },
    { term: "Model", value: "vendor/harbor-2", provenance: "resolved" },
    { term: "Reasoning", value: "medium", provenance: "resolved" },
  ]);

  // `profile.model` is the worker-resolved value; absent reasoning is the worker default, and the payload never carries
  // the worker's own default, so the row says it is not listed.
  const unresolved = group(rowBody(conversation), "profile");
  assert.deepEqual(unresolved.facts, [
    { term: "Profile", value: "chat-standard", provenance: "configured" },
    { term: "Model", value: "vendor/harbor-2", provenance: "resolved" },
    { term: "Reasoning", value: "Not listed — the worker default applies", provenance: "unlisted" },
  ]);

  const noProfile = group(rowBody({ id: "plain", role: "task", tools: ["read"] }), "profile");
  assert.equal(noProfile.provenance, "unlisted");
  assert.deepEqual(noProfile.facts, [
    { term: "Profile", value: "No profile — the worker default applies", provenance: "unlisted" },
  ]);

  // A conversation row carries a model only when this worker resolved the profile, so a profile with no model is one it
  // cannot reach; the worker refuses the turn (409) instead of running on its default, so the copy may not promise a run.
  const unreachable = group(rowBody({
    id: "conversation", role: "conversation", tools: null, profile: { id: "not-served" },
  }), "profile");
  assert.equal(unreachable.provenance, "resolved");
  assert.deepEqual(unreachable.facts, [
    { term: "Profile", value: "not-served", provenance: "configured" },
    { term: "Model", value: "Not listed — this profile is not reachable on this worker", provenance: "unlisted" },
    { term: "Reasoning", value: "Not listed — this profile is not reachable on this worker", provenance: "unlisted" },
  ]);
  assert.match(unreachable.note, /refused \(409\)/);
  assert.match(unreachable.note, /would not run/);
  assert.doesNotMatch(unreachable.note, /default applies/);

  // A Task row's absent model is still the worker default, and a Task whose profile is unreachable is not listed at all.
  assert.equal(group(rowBody(repositoryTask), "profile").note, undefined);
});

test("instruction files are paths and sizes, and a legacy row says its text is not shown", () => {
  const instructions = group(rowBody(task), "instructions");
  assert.equal(instructions.provenance, "configured");
  assert.deepEqual(instructions.files, [{ path: "IDENTITY.md", bytes: 1842 }, { path: "AGENTS.md", bytes: 2914 }]);
  assert.match(instructions.note, /File names and sizes only/);

  const legacyInstructions = group(rowBody(legacy), "instructions");
  assert.equal(legacyInstructions.provenance, "unlisted");
  assert.match(legacyInstructions.note, /carries its instruction text directly/);
  assert.match(legacyInstructions.note, /not the same as no instructions/);

  const empty = group(rowBody({ id: "empty", role: "conversation", tools: ["read"], files: [] }), "instructions");
  assert.deepEqual(empty.files, []);
  assert.match(empty.note, /No instruction files are declared/);
});

test("Global context is a Task opt-in with the active revision, and never applicable to a conversation", () => {
  const optedIn = group(rowBody(task, { revision }), "global-context");
  assert.equal(optedIn.provenance, "configured");
  assert.deepEqual(optedIn.facts, [{ term: "Opt-in", value: "Opted in", provenance: "configured" }]);
  assert.match(optedIn.note, new RegExp(`active revision ${revision.slice(0, 8)}`));

  // An opt-in with no saved revision pins nothing: the row does not claim guidance it cannot prove.
  assert.match(group(rowBody(task, { revision: null }), "global-context").note, /pins no guidance until a Global context revision is saved/);

  const notOptedIn = group(rowBody(repositoryTask), "global-context");
  assert.deepEqual(notOptedIn.facts, [{ term: "Opt-in", value: "Not opted in", provenance: "configured" }]);

  assert.match(group(rowBody(conversation), "global-context").note, /Not applicable: only Task Blueprints can opt in/);
  assert.match(group(rowBody(legacy), "global-context").note, /legacy text format cannot opt in/);
});

test("skills are worker-wide and the copy never claims one applies", () => {
  // A Task gets a skill section only when its Blueprint opts in to Global context AND a revision is pinned: the worker
  // calls readGlobalContext only for a pinned `globalContextRevision` (`src/task-tools.mjs`), never for `read` alone.
  const taskSkills = group(rowBody(task, { skillCount: 3, revision }), "skills");
  assert.match(taskSkills.note, /worker-wide, not a membership/);
  assert.match(taskSkills.note, /skill section built from the Task's own checkout/);
  assert.match(taskSkills.note, /global skills in that revision/);
  assert.match(taskSkills.note, new RegExp(`revision ${revision.slice(0, 8)}`));
  assert.match(taskSkills.note, /offered set is not listed/);
  assert.match(taskSkills.note, /cannot be proven here/);
  assert.doesNotMatch(taskSkills.note, /\bapply\b|\bapplies\b|\bapplied\b/);

  // `read` alone does not get a Task a skill section. With no pinned revision the row claims nothing.
  const noRevision = group(rowBody(task, { skillCount: 3, revision: null }), "skills");
  assert.doesNotMatch(noRevision.note, /skill section built from/);
  assert.match(noRevision.note, /no skill section/);
  assert.match(noRevision.note, /opted in, but no Global context revision is saved/);
  const noContext = group(rowBody(task, { skillCount: 3 }), "skills");
  assert.doesNotMatch(noContext.note, /skill section built from/);
  assert.match(noContext.note, /no skill section/);

  // A Task that does not opt in is offered neither repository nor global skills, whatever its tools.
  const plain = group(rowBody(repositoryTask, { skillCount: 3, revision }), "skills");
  assert.doesNotMatch(plain.note, /skill section built from/);
  assert.match(plain.note, /does not opt in to Global context, so a Task from it gets no skill section/);
  assert.match(plain.note, /repository skills included/);

  // Without `read` the global skills cannot be offered. The Task's own checkout is a separate source this payload never
  // lists, so the row states that instead of claiming no section exists.
  const noRead = group(rowBody({ id: "no-read", role: "task", tools: ["bash"], globalContext: true }, { skillCount: 3, revision }), "skills");
  assert.match(noRead.note, /global skills in the pinned revision are not offered/);
  assert.match(noRead.note, /own checkout can still supply repository skills/);
  assert.doesNotMatch(noRead.note, /so no skill section/);

  // A conversation turn always gets repository skills; global skills only with `read`.
  assert.match(group(rowBody(conversation, { skillCount: 3 }), "skills").note, /always offered repository skills/);
  const chatNoRead = group(rowBody({ ...conversation, tools: ["bash"] }, { skillCount: 3 }), "skills");
  assert.match(chatNoRead.note, /global skills are not offered because read is not in this tool list/);
  // A conversation with the default tool set cannot prove whether read is in it.
  assert.match(group(rowBody(sampleConversation, { skillCount: 3 }), "skills").note, /cannot be proven here/);

  // The state where the payload cannot prove the tool set: the row says so instead of guessing. An omitted row has no
  // groups at all, so it cannot claim anything about skills either.
  const legacySkills = group(rowBody(legacy, { skillCount: 3 }), "skills");
  assert.equal(legacySkills.provenance, "unlisted");
  assert.match(legacySkills.note, /cannot be proven here/);
  assert.deepEqual(rowBody(omitted, { skillCount: 3 }).groups, []);
});

test("an empty returned skill list does not make an eligible Task ineligible", () => {
  // Regression for the blocker: with read, the Global context opt-in and a pinned revision, the renderer appends a skill
  // section whatever the worker-wide list carries. An empty returned list is not proof of ineligibility — a Task's own
  // checkout is another source — so the claim must not depend on the count.
  const empty = group(rowBody(task, { skillCount: 0, revision }), "skills");
  assert.match(empty.note, /read is in the tool list and this Blueprint opts in to Global context/);
  assert.match(empty.note, new RegExp(`revision ${revision.slice(0, 8)}`));
  assert.match(empty.note, /offered set is not listed/);
  assert.doesNotMatch(empty.note, /No skill can be offered/);
  assert.doesNotMatch(empty.note, /no skill section/);
  // A populated list makes the same claim: the count never changed eligibility either way.
  const listed = group(rowBody(task, { skillCount: 3, revision }), "skills");
  assert.match(listed.note, /skill section built from/);
  assert.doesNotMatch(listed.note, /No skill can be offered/);
  // The same row with no context passed at all does not fall back to an ineligibility claim either.
  assert.doesNotMatch(group(rowBody(task), "skills").note, /No skill can be offered/);
});

test("a budget-omitted skill list reads as omission, not emptiness", () => {
  // The 8 KiB budget gives up list entries from its end, so an empty list is the extreme of an omission, not proof that
  // the worker has no skills. Both the row and the worker-wide group say so.
  const row = group(rowBody(task, { skillCount: 0, revision }), "skills");
  assert.match(row.note, /8 KiB budget gives up list entries/);
  assert.match(row.note, /can be an omission/);
  assert.match(row.note, /rather than none existing/);
  assert.doesNotMatch(row.note, /no skills exist/i);
  const conversationRow = group(rowBody(conversation, { skillCount: 0 }), "skills");
  assert.match(conversationRow.note, /can be a budget omission/);
  assert.doesNotMatch(conversationRow.note, /no skill exists/i);

  const skills = workerGroups({ ...inventory, skills: [] }).find((entry) => entry.key === "skills");
  assert.equal(skills.count, "0 listed");
  assert.match(skills.note, /empty list here is an omission/);
  assert.doesNotMatch(skills.note, /no skills exist/i);
  assert.match(EMPTY.skills, /can mean those entries were omitted/);
});

test("an ineligible Task still shows no skill section", () => {
  // No opt-in and no pinned revision means readGlobalContext is never called, so no section is appended whatever the tool
  // list or the returned skills say.
  for (const row of [repositoryTask, { ...task, globalContext: false }]) {
    for (const skillCount of [0, 3]) {
      const skills = group(rowBody(row, { skillCount, revision }), "skills");
      assert.match(skills.note, /no skill section/);
      assert.doesNotMatch(skills.note, /offered set is not listed/);
      assert.doesNotMatch(skills.note, /No skill can be offered/);
    }
  }
  assert.match(group(rowBody(task, { skillCount: 0, revision: null }), "skills").note, /no Global context revision is saved/);
});

test("repository is a binding by name and base, and never its remote or handoff", () => {
  const bound = group(rowBody(repositoryTask), "repository");
  assert.equal(bound.provenance, "configured");
  assert.deepEqual(bound.facts, [
    { term: "Repository", value: "sample-repo", provenance: "configured" },
    { term: "Base", value: "main", provenance: "configured" },
  ]);
  assert.match(bound.note, /remote and handoff URL are never part/);

  const emptyBase = group(rowBody({ ...repositoryTask, repository: { name: "sample-repo", base: "" } }), "repository");
  assert.deepEqual(emptyBase.facts[1], { term: "Base", value: "Not listed", provenance: "unlisted" });

  assert.match(group(rowBody(task), "repository").note, /Not bound — the Task runs in the pod workspace/);
  assert.match(group(rowBody(conversation), "repository").note, /Not bound — the conversation runs in the pod workspace/);

  // No group carries a remote, a handoff, an absolute path, a revision value or instruction text: only names and sizes do.
  const facts = [rowBody(task), rowBody(conversation), rowBody(repositoryTask)]
    .flatMap((body) => body.groups.flatMap((entry) => [...(entry.facts ?? []), ...(entry.files ?? [])]));
  const values = JSON.stringify(facts);
  assert.doesNotMatch(values, /\/srv\/|git@|\.git|revision|[0-9a-f]{40}/);
});

test("truncation is stated, never rendered as a complete value", () => {
  const tools = Array.from({ length: TOOL_CAP }, (_, index) => `tool-${index}`);
  const files = Array.from({ length: FILE_CAP }, (_, index) => ({ path: `part-${index}.md`, bytes: 1024 }));
  const capped = { ...task, tools, files };
  assert.match(group(rowBody(capped), "tools").note, new RegExp(`${TOOL_CAP} names — the payload caps`));
  assert.match(group(rowBody(capped), "instructions").note, new RegExp(`${FILE_CAP} files shown`));
  assert.match(limitsNote(capped), /complete tool list and the complete instruction-file list/);

  const long = { ...task, description: "d".repeat(DESCRIPTION_CAP) };
  assert.equal(descriptionClipped(long), true);
  assert.equal(descriptionClipped({ ...task, description: "d".repeat(DESCRIPTION_CAP - 1) }), false);
  assert.equal(rowSummary(long).descriptionClipped, true);

  // Under the caps there is no cap note, so a complete list is not hedged.
  assert.doesNotMatch(group(rowBody(task), "tools").note, /caps a Blueprint's tool list/);
});

test("an omitted row is one statement and does not claim any field is empty", () => {
  const body = rowBody(omitted);
  assert.equal(body.omitted, true);
  assert.deepEqual(body.groups, []);
  assert.match(body.limits, /Not shown for this Blueprint/);
  assert.doesNotMatch(JSON.stringify(body), /not bound|not opted in|no tools/i);
});

test("a row body always ends with what this payload cannot show", () => {
  for (const row of [conversation, task, repositoryTask, legacy, sampleConversation]) {
    const body = rowBody(row);
    assert.equal(body.omitted, false);
    assert.deepEqual(body.groups.map((entry) => entry.key), [
      "profile", "tools", "instructions", "global-context", "skills", "repository",
    ]);
    assert.match(body.limits, /revision, memory namespace, orchestrator grant, instruction text/);
  }
  assert.match(limitsNote(legacy), /effective tool set, and the model it will use/);
  assert.doesNotMatch(limitsNote(task), /effective tool set/);
  // A conversation row with a resolved model shows it, so the model is not part of what it cannot show.
  assert.doesNotMatch(limitsNote({ ...sampleConversation, profile: { id: "chat", model: "vendor/harbor-2" } }), /model it will use/);
  assert.match(limitsNote(sampleConversation), /effective tool set, and the model it will use/);
});

test("the worker-wide inventory is one group per list, labelled as worker-wide", () => {
  assert.match(WORKER_INTRO, /No Blueprint row above owns them/);
  const groups = workerGroups(inventory);
  assert.deepEqual(groups.map((entry) => entry.key), ["tools", "profiles", "skills", "agentsFiles", "instructions"]);
  assert.deepEqual(groups.map((entry) => entry.tag), [
    "installed on this worker", "reachable here", "discovered", "workspace + repository root", "worker configuration",
  ]);
  assert.deepEqual(groups[0].items, [
    { primary: "read", tags: ["builtin"] },
    { primary: "write", tags: ["builtin"] },
  ]);
  assert.deepEqual(groups[2].items[1], {
    primary: "house-style", tags: ["global", "/skill:house-style"], detail: ".agents/skills/house-style/SKILL.md",
  });
  assert.equal(groups[4].text, "You are Atlas.");
  assert.match(groups[4].note, /Neither is a Blueprint's text/);
  // The runtime's own work-session rules are shown beside the operator's text, not dropped.
  assert.equal(groups[4].rules, "Work in small steps and run the real check.");
});

test("both prompt texts are flagged at the 4,000-character wire cap", () => {
  assert.equal(INSTRUCTION_CAP, 4000);
  const at = (agent) => ({ ...inventory, agent: { id: "atlas", ...agent } });
  const cappedInstructions = workerGroups(at({ instructions: "i".repeat(INSTRUCTION_CAP) }))[4];
  assert.equal(instructionClipped(cappedInstructions.text), true);
  assert.equal(cappedInstructions.clipped, true);
  assert.match(cappedInstructions.note, /4,000-character cap/);

  const cappedRules = workerGroups(at({ instructions: "You are Atlas.", workSessionRules: "r".repeat(INSTRUCTION_CAP) }))[4];
  assert.equal(cappedRules.clipped, true);
  assert.match(cappedRules.note, /4,000-character cap/);

  // Under the cap neither text is hedged, and the rules are absent when the worker does not report them.
  const short = workerGroups(at({ instructions: "You are Atlas." }))[4];
  assert.equal(short.clipped, undefined);
  assert.equal(short.rules, undefined);
  assert.doesNotMatch(short.note, /4,000-character cap/);
  assert.equal(instructionClipped(undefined), false);
});

test("work-session rules dropped for the budget are stated, not silently missing", () => {
  const at = (agent) => ({ ...inventory, agent: { id: "atlas", ...agent } });
  // `fitBudget` drops the rules before it touches the operator's instructions, so an absent rules field is stated where
  // the rules would be shown, together with the clip that the same budget can apply below the cap.
  const dropped = workerGroups(at({ instructions: "You are Atlas." }))[4];
  assert.equal(dropped.rules, undefined);
  assert.equal(dropped.rulesUnlisted, true);
  assert.match(dropped.note, /work-session rules are not listed here/);
  assert.match(dropped.note, /8 KiB budget dropped them first/);
  assert.match(dropped.note, /clip the operator instructions below 4,000 characters/);
  assert.match(dropped.note, /not proof that it is complete/);
  // A short instruction text is not presented as complete while that clip is possible.
  assert.equal(dropped.clipped, undefined);

  // When the rules are present the response fit without dropping them, so the instruction text is not hedged as clipped.
  const present = workerGroups(at({ instructions: "You are Atlas.", workSessionRules: "Rules." }))[4];
  assert.equal(present.rulesUnlisted, undefined);
  assert.doesNotMatch(present.note, /not listed here/);
  assert.doesNotMatch(present.note, /not proof that it is complete/);
});

test("an unreachable Conversation profile never promises a run the worker refuses", () => {
  const unreachable = { ...conversation, profile: { id: "chat-standard" } };
  // The profile row already says the turn is refused (409); it must not promise that a run succeeds.
  const profile = group(rowBody(unreachable), "profile");
  assert.match(profile.note, /refused \(409\)/);
  assert.doesNotMatch(profile.note, /would run|will run|succeeds/);
  // Every group that describes what a private turn does says the turn is refused before it runs.
  assert.match(group(rowBody({ ...unreachable, tools: null }), "tools").note, /refused before it runs/);
  assert.match(group(rowBody(unreachable), "global-context").note, /refused before it runs/);
  assert.match(group(rowBody(unreachable), "skills").note, /refused before it runs/);
  assert.match(group(rowBody(unreachable), "repository").note, /refused before it runs/);
  // A reachable conversation keeps the plain copy: no refusal is invented.
  assert.doesNotMatch(group(rowBody(conversation), "tools").note, /refused before it runs/);

  // The worker-wide profiles note no longer implies that a Blueprint pinned to an unreachable profile is hidden. The
  // Conversation row is still listed, with its model unlisted.
  const profiles = workerGroups(inventory).find((entry) => entry.key === "profiles");
  assert.doesNotMatch(profiles.note, /not listed at all/);
  assert.match(profiles.note, /Conversation row is still listed/);
});

test("every worker-wide group has an empty state in its own words", () => {
  const empty = workerGroups({
    ...inventory, tools: [], profiles: [], skills: [], agentsFiles: [], agent: { id: "atlas", instructions: "" },
  });
  for (const key of ["tools", "profiles", "skills", "agentsFiles"]) {
    const entry = empty.find((group) => group.key === key);
    assert.deepEqual(entry.items, [], key);
    assert.ok(EMPTY[key], key);
  }
  // Empty instructions are rendered as "(none)" by the panel, and the count is honest about it.
  assert.equal(empty[4].count, "0 characters");
  assert.equal(EMPTY.instructions.length > 0, true);
  assert.equal(EMPTY.conversation.length > 0, true);
  assert.equal(EMPTY.tasks.length > 0, true);

  // A list the 8 KiB budget can empty is not reported as an empty worker: the state says it can be an omission.
  for (const key of ["tools", "skills", "agentsFiles"]) {
    assert.match(EMPTY[key], /cut to 8 KiB/, key);
    assert.match(EMPTY[key], /none/, key);
  }
  // Profiles are never trimmed for the budget, so that empty state is still a real absence - and does not name one.
  assert.doesNotMatch(EMPTY.profiles, /8 KiB/);
  assert.match(EMPTY.tools, /No tool names came back/);
  assert.doesNotMatch(EMPTY.tools, /empty tool inventory/);
});
