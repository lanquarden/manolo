// Capability inventory projection. The relay already bounds every field, but a version-skewed worker or a partial payload
// must not make the panel dereference `undefined`. No imports, so the unit test runs this file directly.

export type CapabilityTool = { name: string; description?: string; source?: string };
export type CapabilityProfile = { id: string; description?: string; model?: string; thinkingLevel?: string };
export type CapabilityFile = { path: string; bytes: number; source?: string };
export type CapabilitySkill = {
  name: string;
  description?: string;
  path?: string;
  source?: string;
  manual?: boolean;
};
export type CapabilityBlueprintFile = { path: string; bytes: number };
export type CapabilityBlueprint = {
  id: string;
  role?: string;
  globalContext?: boolean;
  description?: string;
  profile?: { id: string; model?: string; thinkingLevel?: string };
  // `null` is a legacy text Blueprint that uses the worker's default tool set; absent means the payload dropped the
  // detail to stay inside its size budget. They render differently, so the distinction is kept.
  tools?: string[] | null;
  files?: CapabilityBlueprintFile[];
  repository?: { name: string; base: string };
};
export type CapabilityInventory = {
  agent: { id: string; instructions: string; workSessionRules?: string };
  /**
   * The conversation Blueprint: prompt context for Chat, never a Task target, so it is reported on its own field and never
   * inside `blueprints` (which is exactly the catalog `create_task` accepts). Absent when the worker reports none.
   */
  conversation?: CapabilityBlueprint;
  tools: CapabilityTool[];
  blueprints: CapabilityBlueprint[];
  profiles: CapabilityProfile[];
  agentsFiles: CapabilityFile[];
  skills: CapabilitySkill[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown, limit: number): string | undefined =>
  typeof value === "string" && value.length > 0 ? value.slice(0, limit) : undefined;

const byteCount = (value: unknown): number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;

function list<T>(value: unknown, read: (item: unknown) => T | undefined): T[] {
  return Array.isArray(value) ? value.map(read).filter((item): item is T => item !== undefined) : [];
}

function readTool(value: unknown): CapabilityTool | undefined {
  const name = isRecord(value) ? text(value.name, 64) : undefined;
  if (!name) return undefined;
  const record = value as Record<string, unknown>;
  return {
    name,
    ...(text(record.description, 200) !== undefined && { description: text(record.description, 200) }),
    ...(text(record.source, 64) !== undefined && { source: text(record.source, 64) }),
  };
}

function readProfile(value: unknown): CapabilityProfile | undefined {
  const id = isRecord(value) ? text(value.id, 64) : undefined;
  if (!id) return undefined;
  const record = value as Record<string, unknown>;
  return {
    id,
    ...(text(record.description, 200) !== undefined && { description: text(record.description, 200) }),
    ...(text(record.model, 128) !== undefined && { model: text(record.model, 128) }),
    ...(text(record.thinkingLevel, 16) !== undefined && { thinkingLevel: text(record.thinkingLevel, 16) }),
  };
}

function readFile(value: unknown): CapabilityFile | undefined {
  const path = isRecord(value) ? text(value.path, 1024) : undefined;
  if (!path) return undefined;
  const record = value as Record<string, unknown>;
  return {
    path,
    bytes: byteCount(record.bytes),
    ...(record.source === "global" && { source: "global" as const }),
  };
}

function readSkill(value: unknown): CapabilitySkill | undefined {
  const name = isRecord(value) ? text(value.name, 64) : undefined;
  if (!name) return undefined;
  const record = value as Record<string, unknown>;
  return {
    name,
    ...(text(record.description, 200) !== undefined && { description: text(record.description, 200) }),
    ...(text(record.path, 1024) !== undefined && { path: text(record.path, 1024) }),
    ...(text(record.source, 32) !== undefined && { source: text(record.source, 32) }),
    ...(record.manual === true && { manual: true }),
  };
}

function readBlueprint(value: unknown): CapabilityBlueprint | undefined {
  const id = isRecord(value) ? text(value.id, 64) : undefined;
  if (!id) return undefined;
  const record = value as Record<string, unknown>;
  const profile = isRecord(record.profile) && text(record.profile.id, 64) !== undefined
    ? {
      id: text(record.profile.id, 64) as string,
      ...(text(record.profile.model, 128) !== undefined && { model: text(record.profile.model, 128) }),
      ...(text(record.profile.thinkingLevel, 16) !== undefined && { thinkingLevel: text(record.profile.thinkingLevel, 16) }),
    }
    : undefined;
  const repository = isRecord(record.repository) && text(record.repository.name, 64) !== undefined
    ? { name: text(record.repository.name, 64) as string, base: text(record.repository.base, 128) ?? "" }
    : undefined;
  const files = Array.isArray(record.files)
    ? record.files.flatMap((file) => {
      const path = isRecord(file) ? text(file.path, 256) : undefined;
      return path ? [{ path, bytes: byteCount((file as Record<string, unknown>).bytes) }] : [];
    })
    : undefined;
  const tools = Array.isArray(record.tools)
    ? record.tools.flatMap((tool) => (typeof tool === "string" ? [tool.slice(0, 64)] : []))
    : record.tools === null ? null : undefined;
  return {
    id,
    ...(record.role === "task" || record.role === "conversation" ? { role: record.role } : {}),
    ...(record.globalContext === true && { globalContext: true }),
    ...(text(record.description, 200) !== undefined && { description: text(record.description, 200) }),
    ...(profile && { profile }),
    ...(tools === null && { tools: null }),
    ...(Array.isArray(tools) && { tools }),
    ...(files !== undefined && { files }),
    ...(repository && { repository }),
  };
}

export function readInventory(value: unknown): CapabilityInventory {
  if (!isRecord(value) || !isRecord(value.agent)) throw new Error("Unexpected capabilities response.");
  const agent = value.agent;
  if (text(agent.id, 128) === undefined || typeof agent.instructions !== "string") {
    throw new Error("Unexpected capabilities response.");
  }
  // A worker that predates the conversation row, or reports none, sends no field: the panel says so rather than inventing a
  // row. When it is present it is the same shape as a catalog row, with the conversation role.
  const conversation = isRecord(value.conversation) ? readBlueprint(value.conversation) : undefined;
  return {
    agent: {
      id: agent.id as string,
      instructions: agent.instructions.slice(0, 4_000),
      ...(typeof agent.workSessionRules === "string" && { workSessionRules: agent.workSessionRules.slice(0, 4_000) }),
    },
    ...(conversation && { conversation: { ...conversation, role: "conversation" as const } }),
    tools: list(value.tools, readTool),
    // `blueprints` is the catalog `create_task` accepts: every row it advertises is a Task, and the conversation row is not
    // among them. A row carrying any other role is dropped rather than rendered as a Task.
    blueprints: list(value.blueprints, readBlueprint).filter((blueprint) => blueprint.role !== "conversation"),
    profiles: list(value.profiles, readProfile),
    agentsFiles: list(value.agentsFiles, readFile),
    skills: list(value.skills, readSkill),
  };
}

/** The same short label the chat model picker uses: `model · thinkingLevel`. */
export function profileLabel(profile: { model?: string; thinkingLevel?: string }): string {
  const model = profile.model ?? "model not listed";
  return profile.thinkingLevel ? `${model} · ${profile.thinkingLevel}` : model;
}

export function capabilitiesMessage(status: number | undefined): string {
  if (status === undefined) return "Could not reach Manolo. Check the connection and try again.";
  if (status === 503) return "The agent's worker is unavailable. Try again in a moment.";
  if (status === 401) return "Your session ended. Sign in again.";
  if (status === 404) return "The capability inventory is unavailable on this worker.";
  return `Could not load capabilities (${status}).`;
}

/** Read `WorkspaceRequestError.status` without importing the client, so this module stays runnable under `node --test`. */
export function statusOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" && Number.isInteger(status) ? status : undefined;
}
