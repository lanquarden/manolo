// What the Blueprint inventory can show, and what it must refuse to claim.
//
// The Capabilities payload is a bounded projection of one worker's Blueprint bundle: it holds names, relative paths, byte
// counts and resolved catalog values, and nothing else. So every value the panel renders carries a provenance label, and a
// field the payload does not carry is stated as missing rather than drawn as an empty value:
//
//  - **configured**: declared in the bundle (an id, a tool name, a file path, the opt-in flag);
//  - **resolved here**: computed by this worker against the catalog it can reach (a profile's model and reasoning);
//  - **not listed**: the payload does not carry the field. It may still exist, and it is not "off";
//  - **omitted**: the response was cut to fit its 8 KiB budget. The Blueprint is still selectable by id.
//
// `tools === null` is the legacy "worker default tool set" and `tools === undefined` is the omitted detail; neither is an
// empty list. Skills are worker-wide: they are never a membership of a Blueprint, so nothing here says a skill applies.
//
// No runtime imports, so `node --test` runs this file directly under the workspace's type stripping.
import type { CapabilityBlueprint, CapabilityInventory } from "./capabilities-model";

export type Provenance = "configured" | "resolved" | "unlisted" | "omitted";

export const PROVENANCE_LABEL: Record<Provenance, string> = {
  configured: "configured",
  resolved: "resolved here",
  unlisted: "not listed",
  omitted: "omitted",
};

export const PROVENANCE_HINT: Record<Provenance, string> = {
  configured: "Declared in the Blueprint bundle",
  resolved: "Computed by this worker from its own catalog",
  unlisted: "Not in this payload; it may still exist",
  omitted: "Dropped to fit the 8 KiB response budget",
};

export const LEGEND: Provenance[] = ["configured", "resolved", "unlisted", "omitted"];

/** The one-phrase gloss the legend shows beside each label. */
export const LEGEND_TEXT: Record<Provenance, string> = {
  configured: "declared in the bundle",
  resolved: "computed by this worker",
  unlisted: "absent from this payload",
  omitted: "cut to fit the 8 KiB budget",
};

/** The whole-detail statement, used both for a row and for the worker-wide groups that can be cut the same way. */
export const OMITTED_NOTE = "Configuration omitted to keep this response inside its 8 KiB budget. Nothing here means “none”: the profile detail, tools, instruction files, repository and Global context opt-in are simply not shown.";

// The wire caps the worker and relay enforce. A value at the cap may have been cut, so the panel says so instead of
// presenting the list as complete.
export const TOOL_CAP = 64;
export const FILE_CAP = 8;
export const DESCRIPTION_CAP = 160;

/** The label key: what the four provenance words mean, in the panel's own words. */
export const PROVENANCE_EXPLANATION: Array<{ kind: Provenance; text: string }> = [
  {
    kind: "configured",
    text: "comes from the Blueprint bundle: the exact names, paths, sizes and flags the manifest holds.",
  },
  {
    kind: "resolved",
    text: "is computed by this worker at load time, for example a profile's model and reasoning level against the catalog it can reach.",
  },
  {
    kind: "unlisted",
    text: "means the payload does not carry the field. It does not mean the value is empty or that the feature is off.",
  },
  {
    kind: "omitted",
    text: "means the response was cut to stay within 8 KiB. The row keeps its id and stays selectable; its configuration is not shown.",
  },
];

/** Facts the inventory deliberately cannot prove, stated once for the whole view. */
export const UNPROVABLE = [
  "The inventory is the bundle loaded at worker start. The conversation selection re-reads it each turn, so a row can lag an operator edit by one restart.",
  "Never in this payload: a Blueprint's revision, memory namespace, orchestrator grant, repository remote or handoff, and instruction text.",
  "Skills are worker-wide, never a Blueprint membership. A prompt is offered them only when its resolved tools include read, and global skills only for an opted-in Task. Whether a model reads one cannot be proven here.",
  "Whether a named tool is installed on this worker or accepted at dispatch is not in this payload.",
];

export const EMPTY = {
  conversation: "This worker reported no conversation Blueprint. Private turns use the worker defaults, and their model and reasoning are not listed here.",
  tasks: "No Task Blueprints are configured. create_task can still create a Task with no Blueprint, but this view cannot show with what.",
  tools: "The worker reported an empty tool inventory. A Blueprint that names a tool would fail on it.",
  profiles: "No model profiles are reachable here. Only the worker's default model can run, and its name is not in this payload.",
  skills: "No skills found in the workspace, its repository root or the active Global context.",
  agentsFiles: "No AGENTS.md found between the workspace and its repository root.",
  instructions: "The worker reported no operator instructions.",
} as const;

export type ToolState = "declared" | "worker-default" | "omitted";

/** `null` is the legacy worker default set, `undefined` the omitted detail. Only an array proves a declared list. */
export function toolState(row: CapabilityBlueprint): ToolState {
  if (row.tools === undefined) return "omitted";
  if (row.tools === null) return "worker-default";
  return "declared";
}

export function detailOmitted(row: CapabilityBlueprint): boolean {
  return toolState(row) === "omitted";
}

/** The one-word identity the collapsed row shows for its tools, next to the profile and repository chips. */
export function toolsChip(row: CapabilityBlueprint): string {
  const state = toolState(row);
  if (state === "omitted") return "configuration omitted";
  if (state === "worker-default") return "worker default tools";
  const names = row.tools ?? [];
  if (names.length === 0) return "no tools declared";
  return `${names.length} ${names.length === 1 ? "tool" : "tools"}`;
}

export function profileChip(row: CapabilityBlueprint): string | null {
  return row.profile?.id ? `profile ${row.profile.id}` : null;
}

export function repositoryChip(row: CapabilityBlueprint): string | null {
  return row.repository ? `repo ${row.repository.name}` : null;
}

/** A description at the payload's cap may itself have been clipped by the worker. */
export function descriptionClipped(row: CapabilityBlueprint): boolean {
  return (row.description?.length ?? 0) >= DESCRIPTION_CAP;
}

export type RowSummary = {
  id: string;
  role: "Conversation" | "Task";
  profile: string | null;
  tools: string;
  repository: string | null;
  globalContext: boolean;
  description: string | null;
  descriptionClipped: boolean;
};

/** Everything the collapsed row shows. It is compact identity only: no values that need the expanded groups to explain. */
export function rowSummary(row: CapabilityBlueprint): RowSummary {
  return {
    id: row.id,
    role: row.role === "conversation" ? "Conversation" : "Task",
    profile: profileChip(row),
    tools: toolsChip(row),
    repository: repositoryChip(row),
    globalContext: row.globalContext === true,
    description: row.description?.trim() ? row.description : null,
    descriptionClipped: descriptionClipped(row),
  };
}

export type Fact = { term: string; value: string; provenance?: Provenance };

export type GroupKey = "profile" | "tools" | "instructions" | "global-context" | "skills" | "repository";

export type Group = {
  key: GroupKey;
  title: string;
  /** The provenance of the group's own heading, when the heading itself makes a claim. */
  provenance?: Provenance;
  facts?: Fact[];
  names?: string[];
  files?: Array<{ path: string; bytes: number }>;
  note?: string;
};

export type RowContext = {
  /** The active Global context revision, read separately by its editor, or `null` when no bundle has been saved. */
  revision?: string | null;
  /** How many skills the worker discovered; used for the empty case only, never to claim one applies. */
  skillCount?: number;
};

const fileCapNote = (count: number) => (count >= FILE_CAP
  ? ` ${FILE_CAP} files shown — the payload caps this list at ${FILE_CAP}, so more may exist.`
  : "");

const toolCapNote = (count: number) => (count >= TOOL_CAP
  ? ` ${TOOL_CAP} names — the payload caps a Blueprint's tool list at ${TOOL_CAP}, so a longer list cannot be proven complete.`
  : "");

function profileGroup(row: CapabilityBlueprint): Group {
  const profile = row.profile;
  if (!profile) {
    return {
      key: "profile",
      title: "Profile & model",
      provenance: "unlisted",
      facts: [{ term: "Profile", value: "No profile — the worker default applies", provenance: "unlisted" }],
      note: "The worker's default model and reasoning level are not in this payload.",
    };
  }
  const facts: Fact[] = [{ term: "Profile", value: profile.id, provenance: "configured" }];
  facts.push(profile.model
    ? { term: "Model", value: profile.model, provenance: "resolved" }
    : { term: "Model", value: "Not listed — the worker default applies", provenance: "unlisted" });
  facts.push(profile.thinkingLevel
    ? { term: "Reasoning", value: profile.thinkingLevel, provenance: "resolved" }
    : { term: "Reasoning", value: "Not listed — the worker default applies", provenance: "unlisted" });
  return { key: "profile", title: "Profile & model", provenance: "resolved", facts };
}

function toolsGroup(row: CapabilityBlueprint): Group {
  const state = toolState(row);
  // An omitted detail never reaches here: the whole body is the omission statement. What remains is the legacy default
  // set and a declared list.
  if (state === "worker-default") {
    return {
      key: "tools",
      title: "Tools",
      provenance: "unlisted",
      note: "The worker's default tool set (a legacy text Blueprint). This view cannot enumerate it; see Worker-wide tools for what this worker has installed.",
    };
  }
  const names = row.tools ?? [];
  return {
    key: "tools",
    title: "Tools",
    provenance: "configured",
    names,
    note: (names.length === 0
      ? "No tool names are declared, so the resolved set is empty and a turn would fail on any tool."
      : "The exact declared names. This view cannot prove they are installed on this worker, or accepted when the Task is dispatched.")
      + toolCapNote(names.length),
  };
}

function instructionsGroup(row: CapabilityBlueprint): Group {
  // The legacy text format carries its instruction text inside the manifest; the inventory never includes that text, and
  // "no files" would be a different claim.
  if (toolState(row) === "worker-default") {
    return {
      key: "instructions",
      title: "Instructions",
      provenance: "unlisted",
      note: "The legacy format carries its instruction text directly, and this inventory does not include it. Nothing is listed here, which is not the same as no instructions.",
    };
  }
  if (row.files === undefined) {
    return {
      key: "instructions",
      title: "Instructions",
      provenance: "unlisted",
      note: "This payload does not carry the instruction files for this Blueprint.",
    };
  }
  return {
    key: "instructions",
    title: "Instructions",
    provenance: "configured",
    files: row.files,
    note: (row.files.length === 0
      ? "No instruction files are declared for this Blueprint."
      : "File names and sizes only; the text itself is not part of this inventory.")
      + fileCapNote(row.files.length),
  };
}

function globalContextGroup(row: CapabilityBlueprint, context: RowContext): Group {
  if (row.role === "conversation") {
    return {
      key: "global-context",
      title: "Global context",
      note: "Not applicable: only Task Blueprints can opt in. A private turn still reads the active revision directly.",
    };
  }
  if (toolState(row) === "worker-default") {
    return {
      key: "global-context",
      title: "Global context",
      note: "Not applicable: the legacy text format cannot opt in.",
    };
  }
  if (row.globalContext === true) {
    const revision = context.revision;
    return {
      key: "global-context",
      title: "Global context",
      provenance: "configured",
      facts: [{ term: "Opt-in", value: "Opted in", provenance: "configured" }],
      note: revision
        ? `A new Task pins the active revision ${revision.slice(0, 8)} when it is created.`
        : "A new Task pins no guidance until a Global context revision is saved.",
    };
  }
  return {
    key: "global-context",
    title: "Global context",
    provenance: "configured",
    facts: [{ term: "Opt-in", value: "Not opted in", provenance: "configured" }],
    note: "A Task from this Blueprint starts without the pod's global guidance.",
  };
}

function skillsGroup(row: CapabilityBlueprint, context: RowContext): Group {
  const title = "Skills";
  if (context.skillCount === 0) {
    return {
      key: "skills",
      title,
      note: `${EMPTY.skills} No skill can be offered to a prompt from this Blueprint.`,
    };
  }
  if (toolState(row) === "worker-default") {
    return {
      key: "skills",
      title,
      provenance: "unlisted",
      note: "Skills are worker-wide, not a membership of this row. This Blueprint uses the worker's default tool set, which this view cannot enumerate, so whether read — and therefore whether skills are offered — cannot be proven here.",
    };
  }
  const canRead = (row.tools ?? []).includes("read");
  const intro = "Skills are worker-wide, not a membership of this row.";
  if (row.role === "conversation") {
    return {
      key: "skills",
      title,
      provenance: undefined,
      note: [
        intro,
        canRead
          ? "A private turn is always offered repository skills, and the global skills are offered because read is in this tool list."
          : "A private turn is always offered repository skills; the global skills are not offered because read is not in this tool list.",
        "Whether the model reads one cannot be proven here.",
      ].join(" "),
    };
  }
  if (!canRead) {
    return {
      key: "skills",
      title,
      note: [
        intro,
        (row.tools ?? []).length === 0
          ? "No tools are declared, so no skill section is appended to this Blueprint's prompt."
          : "read is not in this tool list, so no skill section is appended to this Blueprint's prompt.",
        "Whether the model would read one cannot be proven here.",
      ].join(" "),
    };
  }
  return {
    key: "skills",
    title,
    note: [
      intro,
      "read is in the tool list, so a Task from this Blueprint is offered repository skills from its own checkout (a repository skill wins a name collision).",
      row.globalContext === true
        ? "It is opted in to Global context, so the global skills in its pinned revision are offered too."
        : "It does not opt in to Global context, so the global skills are not offered.",
      "Whether the model reads one cannot be proven here.",
    ].join(" "),
  };
}

function repositoryGroup(row: CapabilityBlueprint): Group {
  if (!row.repository) {
    return {
      key: "repository",
      title: "Repository",
      note: row.role === "conversation"
        ? "Not bound — the conversation runs in the pod workspace."
        : "Not bound — the Task runs in the pod workspace.",
    };
  }
  return {
    key: "repository",
    title: "Repository",
    provenance: "configured",
    facts: [
      { term: "Repository", value: row.repository.name, provenance: "configured" },
      { term: "Base", value: row.repository.base || "Not listed", provenance: row.repository.base ? "configured" : "unlisted" },
    ],
    note: "The remote and handoff URL are never part of this inventory.",
  };
}

/** What a row's expanded body cannot show, whatever else it carries. */
export function limitsNote(row: CapabilityBlueprint): string {
  const truncated = [
    ...(toolState(row) === "declared" && (row.tools ?? []).length >= TOOL_CAP ? ["the complete tool list"] : []),
    ...((row.files?.length ?? 0) >= FILE_CAP ? ["the complete instruction-file list"] : []),
  ];
  const head = "Not shown for this Blueprint: revision, memory namespace, orchestrator grant, instruction text";
  if (toolState(row) === "worker-default") return `${head}, the effective tool set, and the model it will use.`;
  const tail = "whether the named tools are installed on this worker or accepted at dispatch";
  return `${head}${truncated.length > 0 ? `, ${truncated.join(" and ")}` : ""}, and ${tail}.`;
}

export type RowBody = {
  /** The whole detail was cut for the budget: the body is one statement, not a set of empty groups. */
  omitted: boolean;
  groups: Group[];
  limits: string;
};

/** The expanded body of one row: inline groups, each with a provenance label, then what the row cannot show. */
export function rowBody(row: CapabilityBlueprint, context: RowContext = {}): RowBody {
  if (detailOmitted(row)) {
    return {
      omitted: true,
      groups: [],
      limits: "Not shown for this Blueprint: its profile detail, tools, instruction files, repository and Global context opt-in, all omitted to fit the 8 KiB budget.",
    };
  }
  return {
    omitted: false,
    groups: [
      profileGroup(row),
      toolsGroup(row),
      instructionsGroup(row),
      globalContextGroup(row, context),
      skillsGroup(row, context),
      repositoryGroup(row),
    ],
    limits: limitsNote(row),
  };
}

/** The inventory's rows in the order the panel renders them: the conversation Blueprint first, then the Task catalog. */
export function inventoryRows(inventory: CapabilityInventory): {
  conversation: CapabilityBlueprint | null;
  tasks: CapabilityBlueprint[];
} {
  return {
    conversation: inventory.conversation ?? null,
    tasks: inventory.blueprints,
  };
}

export type WorkerGroup = {
  key: "tools" | "profiles" | "skills" | "agentsFiles" | "instructions";
  title: string;
  /** What this list is, in one tag: it is worker-wide, never a Blueprint membership. */
  tag: string;
  count: string;
  note: string;
  items: Array<{ primary: string; tags: string[]; detail?: string }>;
  text?: string;
};

/**
 * The worker-wide inventory: one disclosure group per list the payload carries. Nothing here is a Blueprint membership — a
 * Blueprint selects a tool or a profile by name, and skills are discovered independently of any Blueprint.
 */
export function workerGroups(inventory: CapabilityInventory): WorkerGroup[] {
  const tools: WorkerGroup = {
    key: "tools",
    title: "Tools",
    tag: "installed on this worker",
    count: `${inventory.tools.length} listed`,
    note: "Installed when the worker started. This list is capped at 128 and can lose its tail to the budget, so a missing name is not proof that a tool is unavailable.",
    items: inventory.tools.map((tool) => ({
      primary: tool.name,
      tags: tool.source ? [tool.source] : [],
      ...(tool.description && { detail: tool.description }),
    })),
  };
  const profiles: WorkerGroup = {
    key: "profiles",
    title: "Model profiles",
    tag: "reachable here",
    count: `${inventory.profiles.length} listed`,
    note: "Resolved against this worker's own catalog. A declared profile it cannot reach is dropped, and a Blueprint pinned to it is not listed at all.",
    items: inventory.profiles.map((profile) => ({
      primary: profile.id,
      tags: [profile.model ? `${profile.model}${profile.thinkingLevel ? ` · ${profile.thinkingLevel}` : ""}` : "model not listed"],
      ...(profile.description && { detail: profile.description }),
    })),
  };
  const skills: WorkerGroup = {
    key: "skills",
    title: "Skills",
    tag: "discovered",
    count: `${inventory.skills.length} listed`,
    note: "Discovered in the workspace, its repository root and the active Global context. They are not attached to a Blueprint; each Blueprint's Skills line says whether a prompt would be offered them.",
    items: inventory.skills.map((skill) => ({
      primary: skill.name,
      tags: [skill.source ?? "source not listed", ...(skill.manual ? [`/skill:${skill.name}`] : [])],
      ...(skill.path && { detail: skill.path }),
    })),
  };
  const agentsFiles: WorkerGroup = {
    key: "agentsFiles",
    title: "AGENTS.md files",
    tag: "workspace + repository root",
    count: `${inventory.agentsFiles.length} listed`,
    note: "Read from the workspace up to its repository root. The Global context copy is separate and belongs to the editor below. Sizes only; contents are not in this inventory.",
    items: inventory.agentsFiles.map((file) => ({
      primary: file.path,
      tags: [`${file.bytes} B`, ...(file.source === "global" ? ["Global context"] : [])],
    })),
  };
  const instructions: WorkerGroup = {
    key: "instructions",
    title: "Operator instructions",
    tag: "worker configuration",
    count: `${inventory.agent.instructions.length} characters`,
    note: "The worker's operator instructions. This is not a Blueprint's text: a Blueprint's instruction files are listed on its row, and their contents are not in this inventory.",
    items: [],
    text: inventory.agent.instructions,
  };
  return [tools, profiles, skills, agentsFiles, instructions];
}

export const WORKER_INTRO =
  "These apply to the whole worker. No Blueprint row above owns them: a Blueprint selects a tool or a profile by name, and skills are discovered independently of any Blueprint.";
