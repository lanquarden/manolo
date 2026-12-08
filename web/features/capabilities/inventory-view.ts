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
// `tools === null` is the worker's default tool set and `tools === undefined` is the omitted detail; neither is an empty
// list. Only a Task row can carry the legacy text format, and only a Conversation row can leave `tools` unset as its
// documented default, so the two `null` cases are told apart by role. Skills are worker-wide: they are never a membership
// of a Blueprint, so nothing here says a skill applies.
//
// Two honesty rules beyond the four labels:
//
//  - Skills copy states **eligibility**, never output. `src/worker.mjs` discovers skills for a private turn, or for a
//    prompt whose resolved tool set holds `read`, and a Task calls `readGlobalContext` only when its pinned snapshot
//    carries a `globalContextRevision`. So read, the Global context opt-in and a pinned revision are the provable inputs;
//    which skills exist is discovery, and no skill name is promised.
//  - A zero-length returned list is a list that **may** have been trimmed by the 8 KiB budget, which gives up entries from
//    its end to fit. It is never reported as a confirmed omission, because the payload cannot separate the two.
//
// The active Global context revision is a third case: `undefined` (this screen has not read it) is not `null` (the read
// succeeded and no bundle is saved). "We cannot tell" is rendered as its own state, never as "there is none".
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
// The worker clips the operator instructions and the work-session rules to this many characters (`src/capabilities.mjs`),
// and the relay forwards at most the same. Text at the cap may have been cut.
export const INSTRUCTION_CAP = 4000;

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
  "Skills are worker-wide, never a Blueprint membership. A Task's prompt is eligible for a skill section only when read is in its tool list, its Blueprint opts in to Global context and a revision is pinned - eligibility, never a promise that any particular skill exists. A private turn discovers its repository skills and, with read in its tools, the global ones. Whether a model reads one cannot be proven here.",
  "Whether a named tool is installed on this worker or accepted at dispatch is not in this payload.",
];

// A list the 8 KiB budget can empty loses entries from its end to fit, so an empty one is not proof of an empty worker -
// and not proof of an omission either. The payload cannot tell a list discovery found empty from one the budget emptied, so
// the copy says the trimming is possible rather than that it happened.
const TRIMMABLE = "The response is cut to 8 KiB and gives up list entries from its end to fit, so an empty list here can mean the entries were trimmed to fit rather than that none exist.";

export const EMPTY = {
  conversation: "This worker reported no conversation Blueprint. Private turns use the worker defaults, and their model and reasoning are not listed here.",
  tasks: "No Task Blueprints are configured. create_task can still create a Task with no Blueprint, but this view cannot show with what.",
  tools: `No tool names came back. ${TRIMMABLE}`,
  profiles: "The worker listed no model profiles it can reach, so only its default model can run, and that model's name is not in this payload.",
  skills: `No skills came back. ${TRIMMABLE}`,
  agentsFiles: `No AGENTS.md files came back. ${TRIMMABLE}`,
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

/**
 * The legacy text format is the only producer of a Task row whose `tools` is `null`: a bundle Task Blueprint must list its
 * exact tools. A Conversation Blueprint is allowed to leave `tools` unset, and that is its documented default — the worker's
 * own tool set — with its instruction files still in the payload. Reading that `null` as "legacy text Blueprint" hides
 * files the payload does carry, so the two are told apart by role.
 */
export function legacyText(row: CapabilityBlueprint): boolean {
  return row.tools === null && row.role !== "conversation";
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
  /**
   * The active Global context revision, read separately by its editor: a revision string, `null` when that read succeeded
   * and no bundle is saved, and absent when the read has not answered (still loading, or it failed). Unknown is its own
   * state: "no revision is saved" is a fact about the bundle, "unknown" a fact about this screen.
   */
  revision?: string | null;
  /**
   * How many skills the returned worker-wide list carries. It only words that list: the count is never a gate on whether a
   * prompt is offered skills, because an empty one proves neither ineligibility (a Task's checkout is a separate source) nor
   * completeness (the 8 KiB budget gives up list entries from its end).
   */
  skillCount?: number;
};

/**
 * A Conversation Blueprint whose profile this worker cannot resolve is refused at admission (409, "model profile
 * unavailable"), so no private turn runs. Copy about what a turn does must not promise a run that this worker refuses.
 */
export function conversationUnreachable(row: CapabilityBlueprint): boolean {
  return row.role === "conversation" && row.profile !== undefined && !row.profile.model;
}

/** The revision state this screen can prove: a pinned revision, a read that found none, or no answer yet. */
export type RevisionState = "pinned" | "absent" | "unknown";

export function revisionState(context: RowContext): RevisionState {
  if (context.revision === undefined) return "unknown";
  return typeof context.revision === "string" && context.revision !== "" ? "pinned" : "absent";
}

/**
 * What this payload can prove about skills reaching a prompt: eligibility, never output. `src/worker.mjs` discovers skills
 * for a private turn, or for a prompt whose resolved tool set holds `read`, and a Task calls `readGlobalContext` only when
 * its pinned snapshot carries a `globalContextRevision`. So read, the opt-in and a pinned revision are the three inputs, and
 * whether a section is appended still depends on what discovery finds in the Task's checkout and the pinned revision.
 */
export type SkillEligibility = "eligible" | "ineligible" | "unknown";

export function taskSkillEligibility(row: CapabilityBlueprint, context: RowContext): SkillEligibility {
  // A legacy text Blueprint cannot opt in (`src/work-blueprints.mjs` allows `globalContext` only on a bundle Task row).
  if (row.globalContext !== true) return "ineligible";
  const state = toolState(row);
  // Without read the worker never calls `discoverSkills` for this prompt, so neither source is discovered.
  if (state === "declared" && !(row.tools ?? []).includes("read")) return "ineligible";
  const revision = revisionState(context);
  if (revision === "absent") return "ineligible";
  if (state !== "declared" || revision === "unknown") return "unknown";
  return "eligible";
}

const SKILLS_WORKER_WIDE = "Skills are worker-wide, not a membership of this row.";
// The budget gives up list entries from their end, so a zero-length returned list may be a trimmed one. The payload
// carries no signal that separates the two, so neither certainty is claimed.
const SKILLS_TRIMMED = "The 8 KiB budget gives up list entries from their end to fit, so the empty list here can mean the entries were trimmed rather than that none exist.";
// The one fact every Conversation row keeps about its own admission: an unreachable profile refuses the turn outright.
const CONVERSATION_REFUSED = "No private turn is admitted while this Conversation Blueprint names a profile this worker cannot resolve: the worker refuses it before it runs (409, “model profile unavailable”), so none of this is applied today.";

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
  // A conversation row carries a model only when this worker resolved its profile (`src/capabilities.mjs` never falls back
  // to manifest text for it). So a profile with no model on this row is one the worker cannot reach — and a private turn
  // is then refused at admission (409, "model profile unavailable") rather than run on the worker default, which is not
  // something the panel may imply.
  const unreachable = conversationUnreachable(row);
  const missing = unreachable ? "Not listed — this profile is not reachable on this worker" : "Not listed — the worker default applies";
  facts.push(profile.model
    ? { term: "Model", value: profile.model, provenance: "resolved" }
    : { term: "Model", value: missing, provenance: "unlisted" });
  facts.push(profile.thinkingLevel
    ? { term: "Reasoning", value: profile.thinkingLevel, provenance: "resolved" }
    : { term: "Reasoning", value: missing, provenance: "unlisted" });
  return {
    key: "profile",
    title: "Profile & model",
    provenance: "resolved",
    facts,
    ...(unreachable && {
      note: "A private turn whose Conversation Blueprint names a profile this worker cannot resolve is refused (409) instead of falling back to the worker default, so a turn here would not run until the profile is reachable or the manifest changes.",
    }),
  };
}

function toolsGroup(row: CapabilityBlueprint): Group {
  const state = toolState(row);
  // An omitted detail never reaches here: the whole body is the omission statement. What remains is the worker's default
  // tool set (a legacy Task, or a Conversation Blueprint that left `tools` unset) and a declared list.
  // The worker refuses an unreachable Conversation turn, so copy about what a turn does has to be conditional on it.
  const refused = conversationUnreachable(row);
  const refusedTools = " No turn is admitted here, so no tool set is applied today: this worker refuses it before it runs (409, “model profile unavailable”) because the Conversation profile is not reachable, instead of running it on the worker default.";
  if (state === "worker-default") {
    return {
      key: "tools",
      title: "Tools",
      provenance: "unlisted",
      note: legacyText(row)
        ? "The legacy text format declares no tool list, so the worker's default tool set applies. This view cannot enumerate it; see Worker-wide tools for what this worker has installed."
        : `This Conversation Blueprint leaves tools unset, which is its documented default: ${refused ? "were such a turn admitted, it would run with the worker's own default tool set" : "a private turn runs with the worker's own default tool set"}. This view cannot enumerate it; see Worker-wide tools for what this worker has installed.${refused ? refusedTools : ""}`,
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
      : row.role === "conversation"
        ? (refused
          // The names are configured, but the turn they belong to is refused: nothing may read as "these will be applied".
          ? "The exact declared names. No private turn is admitted while this Conversation Blueprint's profile is unreachable: the worker refuses it before it runs (409, “model profile unavailable”), so these names select no tool set today. This view cannot prove they are installed on this worker either."
          : "The exact declared names. This view cannot prove they are installed on this worker; a private turn naming one it does not have is refused rather than dropping it.")
        : "The exact declared names. This view cannot prove they are installed on this worker, or accepted when the Task is dispatched.")
      + toolCapNote(names.length),
  };
}

function instructionsGroup(row: CapabilityBlueprint): Group {
  // Only the legacy text format carries its instruction text inside the manifest instead of as files, and the inventory
  // never includes that text: "no files" would be a different claim. A Conversation Blueprint's files are in the payload
  // even when its tools are unset, so they are listed like any other Blueprint's.
  if (legacyText(row)) {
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
      note: `Not applicable: only Task Blueprints can opt in. A private turn ${conversationUnreachable(row) ? "would read the active revision directly, once its profile is reachable; while it is not, the turn is refused before it runs." : "still reads the active revision directly."}`,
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
    const revision = revisionState(context);
    return {
      key: "global-context",
      title: "Global context",
      provenance: "configured",
      facts: [{ term: "Opt-in", value: "Opted in", provenance: "configured" }],
      note: revision === "pinned"
        ? `A new Task pins the active revision ${(context.revision as string).slice(0, 8)} when it is created.`
        // The read succeeded and found no bundle: a confirmed absence, which is a different claim from an unread one.
        : revision === "absent"
          ? "A new Task pins no guidance until a Global context revision is saved."
          : "This screen has not read the active Global context revision (the read is still loading, or it failed), so whether a new Task from this Blueprint pins one cannot be told here.",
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

/** What a private turn's skills would be, in the mood the row can prove: a refused turn only in the conditional. */
function conversationDiscovery(row: CapabilityBlueprint, context: RowContext): string {
  const state = toolState(row);
  const canRead = state === "declared" && (row.tools ?? []).includes("read");
  const revision = revisionState(context);
  const refused = conversationUnreachable(row);
  const open = refused ? "Were such a turn admitted, it would discover" : "A private turn discovers";
  if (state !== "declared") {
    return `${open} its repository skills from its own workspace, and the global skills of the active revision only when read is in its resolved tool set; this row leaves the tool set to the worker's default, which this view cannot enumerate, so whether read is in it cannot be told here.`;
  }
  if (!canRead) {
    return `${open} its repository skills from its own workspace; the global skills of the active revision ${refused ? "would not be" : "are not"} discovered, because read is not in this tool list.`;
  }
  const global = revision === "absent"
    ? ` and the global skills of the active revision; read is in this tool list, but no Global context revision is saved, so ${refused ? "the global half would be" : "the global half is"} empty`
    : revision === "unknown"
      ? ", and, because read is in this tool list, the global skills of the active revision - which this screen has not read, so whether any global skill exists cannot be told here"
      : ", and the global skills of the active revision because read is in this tool list";
  return `${open} its repository skills from its own workspace${global}.`;
}

function skillsGroup(row: CapabilityBlueprint, context: RowContext): Group {
  const title = "Skills";
  // A row whose tool set this view cannot enumerate carries no skill list either, and the heading says so. Every other
  // Skills group lists nothing at all, so it carries no label rather than a claim about a list it does not have.
  const provenance: Provenance | undefined = toolState(row) === "worker-default" ? "unlisted" : undefined;
  // The budget can empty a list it cut, so a zero-length returned list is worded as possibly trimmed, never as certainly
  // omitted: the payload carries no signal that separates the two, so neither certainty is claimed.
  const trimmed = (context.skillCount ?? 0) === 0 ? SKILLS_TRIMMED : "";
  if (row.role === "conversation") {
    const refused = conversationUnreachable(row);
    return {
      key: "skills",
      title,
      provenance,
      note: [
        SKILLS_WORKER_WIDE,
        conversationDiscovery(row, context),
        trimmed,
        // An unreachable profile refuses the turn (409), so nothing about what a turn does may stand unqualified.
        refused ? CONVERSATION_REFUSED : "Whether the model reads one cannot be proven here.",
      ].filter(Boolean).join(" "),
    };
  }
  // A Task's prompt is eligible for a skill section only on the three inputs `src/worker.mjs` actually checks: `read` in
  // the resolved tool set, the Global context opt-in, and a pinned revision (`src/task-tools.mjs` calls `readGlobalContext`
  // only for a `globalContextRevision`). None of them is a promise about which skills exist.
  const eligibility = taskSkillEligibility(row, context);
  const revision = revisionState(context);
  const inputs = "The worker checks exactly read in the tool list, the Global context opt-in and a pinned revision.";
  if (eligibility === "ineligible") {
    const why = row.globalContext !== true
      ? (legacyText(row)
        ? "The legacy text format cannot opt in to Global context, so a Task from it gets no skill section - repository skills included - whatever its tools are."
        : "This Blueprint does not opt in to Global context, so a Task from it gets no skill section - repository skills included - whatever its tools are.")
      : toolState(row) === "declared" && !(row.tools ?? []).includes("read")
        ? "read is not in this declared tool list, so the worker discovers no skills for this Blueprint's Tasks at all - neither the Task's own checkout nor the global skills in the pinned revision - and no skill section is appended."
        : "No Global context revision is saved, so a Task from this Blueprint pins none and gets no skill section - repository skills included.";
    return {
      key: "skills",
      title,
      provenance,
      note: [SKILLS_WORKER_WIDE, "The worker appends no skill section to a Task's prompt unless read is in its tool list, the Blueprint opts in to Global context and a revision is pinned.", why, "Whether the model would read one cannot be proven here."].join(" "),
    };
  }
  if (eligibility === "unknown") {
    const unknown = [
      ...(revision === "unknown"
        ? ["this screen has not read the active Global context revision, so whether a Task from it pins one is unknown"]
        : []),
      ...(toolState(row) !== "declared"
        ? ["the row leaves the tool set to the worker's default, which this view cannot enumerate, so whether read is in it is unknown"]
        : []),
    ];
    return {
      key: "skills",
      title,
      provenance,
      note: [
        SKILLS_WORKER_WIDE,
        `This Blueprint opts in to Global context, so its eligibility comes down to the remaining inputs, and not all of them can be proven here: ${unknown.join(" and ")}.`,
        inputs,
        "Whether the model would read one cannot be proven here.",
      ].join(" "),
    };
  }
  return {
    key: "skills",
    title,
    provenance,
    note: [
      SKILLS_WORKER_WIDE,
      `This Blueprint is eligible for a skill section: read is in its declared tool list, it opts in to Global context, and a Task created while revision ${(context.revision as string).slice(0, 8)} is active pins it. Those three inputs are the eligibility the worker checks; whether a section is appended still depends on what discovery finds, so no specific skill is promised here.`,
      "The offered set is not listed here: a Task's skills come from its own checkout and from the pinned revision, and neither source is in this payload.",
      trimmed,
      "Whether the model reads one cannot be proven here.",
    ].filter(Boolean).join(" "),
  };
}

function repositoryGroup(row: CapabilityBlueprint): Group {
  if (!row.repository) {
    return {
      key: "repository",
      title: "Repository",
      note: row.role === "conversation"
        ? (conversationUnreachable(row)
          ? "Not bound — the conversation would run in the pod workspace, but a private turn is refused before it runs while its profile is not reachable."
          : "Not bound — the conversation runs in the pod workspace.")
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
  // The model is only unlisted when this row does not carry one; a resolved model is shown, so it is not a limit.
  const model = row.profile?.model ? "" : ", and the model it will use";
  if (toolState(row) === "worker-default") return `${head}, the effective tool set${model}.`;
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
  /** The operator instructions, shown verbatim. */
  text?: string;
  /** The runtime's work-session rules, shown beside the operator instructions and owned by the same worker. */
  rules?: string;
  /** The rules are not in this payload: this worker sends none, or the 8 KiB budget dropped them to fit. */
  rulesUnlisted?: boolean;
  /** One of the two texts is at the 4,000-character wire cap, so it may have been clipped rather than ending there. */
  clipped?: boolean;
};

/** The worker clips both prompt texts to 4,000 characters; one at the cap may have been cut. */
export function instructionClipped(text: string | undefined): boolean {
  return (text?.length ?? 0) >= INSTRUCTION_CAP;
}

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
    note: "Installed when the worker started. This list is capped at 128 and can lose its tail to the 8 KiB budget, so a missing name is not proof that a tool is unavailable.",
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
    note: "Resolved against this worker's own catalog. A declared profile it cannot reach is dropped, and a Task Blueprint pinned to it is not in the catalog at all; the Conversation row is still listed, with its model unlisted, because its turns are refused rather than run on the worker default. This list is never trimmed for the budget: it is empty only when nothing is reachable.",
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
    note: inventory.skills.length === 0
      ? `Discovered in the workspace, its repository root and the active Global context. None came back, which can mean the 8 KiB budget trimmed the list to fit - the response is cut to that budget and gives up list entries from its end - rather than that no skill exists. They are not attached to a Blueprint; each Blueprint's Skills line says whether a prompt is eligible for them.`
      : "Discovered in the workspace, its repository root and the active Global context. They are not attached to a Blueprint; each Blueprint's Skills line says whether a prompt is eligible for them. At most 12 are listed, and the list can lose its tail to the 8 KiB budget, so a missing skill is not proof that it does not exist.",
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
    note: "Read from the workspace up to its repository root. The Global context copy is separate and belongs to the editor below. Sizes only; contents are not in this inventory. At most 16 are listed, and the list can lose its tail to the 8 KiB budget.",
    items: inventory.agentsFiles.map((file) => ({
      primary: file.path,
      tags: [`${file.bytes} B`, ...(file.source === "global" ? ["Global context"] : [])],
    })),
  };
  // The two prompt texts the worker composes every turn from: the operator's instructions and the runtime's own work-session
  // rules. Both are clipped to 4,000 characters on the wire, which the copy says out loud rather than presenting a clipped
  // text as a complete one.
  const rules = inventory.agent.workSessionRules;
  const rulesUnlisted = rules === undefined;
  const clipped = instructionClipped(inventory.agent.instructions) || instructionClipped(rules);
  const instructions: WorkerGroup = {
    key: "instructions",
    title: "Operator instructions",
    tag: "worker configuration",
    count: `${inventory.agent.instructions.length} characters`,
    note: [
      "The worker's operator instructions, and the runtime's work-session rules beside them. Neither is a Blueprint's text: a Blueprint's instruction files are listed on its row, and their contents are not in this inventory.",
      clipped
        ? `Shown at the ${INSTRUCTION_CAP.toLocaleString("en-US")}-character cap: the worker clips both texts there, so the end may be cut rather than absent.`
        : "",
      // `fitBudget` drops the rules first and only then clips the operator text, so an unlisted rules field is the one
      // observable sign that a text short of the cap can still have been cut. Saying only "under the cap" would present a
      // truncated instruction as a complete one.
      rulesUnlisted
        ? `The runtime's work-session rules are not listed here: this worker reports none, or the 8 KiB budget dropped them first to fit. When the budget drops them it can also clip the operator instructions below ${INSTRUCTION_CAP.toLocaleString("en-US")} characters, so a text that ends short of that cap is not proof that it is complete.`
        : "",
    ].filter(Boolean).join(" "),
    items: [],
    text: inventory.agent.instructions,
    ...(rules !== undefined && { rules }),
    ...(rulesUnlisted && { rulesUnlisted: true }),
    ...(clipped ? { clipped: true } : {}),
  };
  return [tools, profiles, skills, agentsFiles, instructions];
}

export const WORKER_INTRO =
  "These apply to the whole worker. No Blueprint row above owns them: a Blueprint selects a tool or a profile by name, and skills are discovered independently of any Blueprint.";
