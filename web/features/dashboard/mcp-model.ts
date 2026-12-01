// MCP state is rendered, never trusted: the relay forwards the worker's inventory, and this module is the only place that
// decides what the panel may dereference. No imports, so the unit test runs it through Node's type stripping.

export type McpServer = {
  name: string;
  state: string;
  tools: number;
  kind?: string;
  enabled?: boolean;
  description?: string;
  error?: string;
  authUrl?: string;
};

export type McpState = { servers: McpServer[]; error: string | null; config: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown, limit: number): string | undefined =>
  typeof value === "string" && value.length > 0 ? value.slice(0, limit) : undefined;

function readServer(value: unknown): McpServer | undefined {
  if (!isRecord(value)) return undefined;
  const name = text(value.name, 32);
  if (!name) return undefined;
  return {
    name,
    state: text(value.state, 32) ?? "unknown",
    tools: typeof value.tools === "number" && Number.isSafeInteger(value.tools) && value.tools >= 0 ? value.tools : 0,
    ...(text(value.kind, 16) !== undefined && { kind: text(value.kind, 16) }),
    ...(typeof value.enabled === "boolean" && { enabled: value.enabled }),
    ...(text(value.description, 300) !== undefined && { description: text(value.description, 300) }),
    ...(text(value.error, 500) !== undefined && { error: text(value.error, 500) }),
    ...(safeAuthUrl(value.authUrl) !== undefined && { authUrl: safeAuthUrl(value.authUrl) }),
  };
}

/** The inventory projection: unknown servers are dropped, a missing config is an empty string. */
export function readMcpState(value: unknown): McpState {
  if (!isRecord(value)) throw new Error("Unexpected MCP response.");
  const servers = Array.isArray(value.servers)
    ? value.servers.map(readServer).filter((server): server is McpServer => server !== undefined)
    : [];
  return {
    servers,
    error: typeof value.error === "string" && value.error.length > 0 ? value.error : null,
    config: typeof value.config === "string" ? value.config : "",
  };
}

/**
 * An authorization URL is opened in a new tab, so it must be a real http(s) URL. A `javascript:` or `data:` value from a
 * misbehaving server is dropped rather than becoming a clickable script.
 */
export function safeAuthUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > 4_096) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? value : undefined;
  } catch {
    return undefined;
  }
}

export function mcpMessage(status: number | undefined): string {
  if (status === undefined) return "Could not reach Manolo. Check the connection and try again.";
  if (status === 503) return "The agent's worker is unavailable. Try again in a moment.";
  if (status === 401) return "Your session ended. Sign in again.";
  if (status === 400) {
    return "mcp.json was rejected. Use the shared mcpServers shape, only known fields, and ${NAME} references that are " +
      "set in the worker environment.";
  }
  return `Could not update MCP servers (${status}).`;
}
