// The Conversations browser's data contract. Everything here is a shape the relay owns: this module only accepts the
// prompt's fields, refuses anything else, and words what it received. A malformed answer is an error, never a row the
// panel would render half of - the same rule the Session list follows.

export const CONVERSATIONS_PATH = "/api/conversations";
export const CONVERSATION_ID = /^[0-9a-f]{32}$/;
// The sources the relay's projection can author. `a2a` is peer notes, not a second navigator: it is one group of
// conversations in this same list.
const KINDS = new Set(["telegram-direct", "discord-direct", "telegram-room", "a2a"]);
const ATTACHMENTS = new Set(["voice", "document"]);
const DIRECTIONS = new Set(["received", "sent"]);
const MESSAGE_STATUS = new Set(["pending", "done", "failed"]);

export type ConversationKind = "telegram-direct" | "discord-direct" | "telegram-room" | "a2a";
export type ConversationSummary = {
  id: string;
  kind: ConversationKind;
  source: string;
  label: string;
  lastAt: string | null;
  legacy: boolean;
};
export type ConversationMessage = {
  direction: "received" | "sent";
  text: string;
  at: string | null;
  truncated: boolean;
  unavailable: boolean;
  attachment?: "voice" | "document";
  sender?: string;
  status?: "pending" | "done" | "failed";
};
export type ConversationDetail = {
  id: string;
  kind: ConversationKind;
  source: string;
  label: string;
  lastAt: string | null;
  legacy: boolean;
  messages: ConversationMessage[];
  truncated: boolean;
  unavailable: number;
};
export type ConversationList = {
  conversations: ConversationSummary[];
  nextCursor?: string;
  truncated: boolean;
};

const text = (value: unknown, max = 400): string | undefined =>
  typeof value === "string" && value.trim() !== "" && value.length <= max ? value : undefined;

function summaryOf(value: unknown): ConversationSummary {
  const row = value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
  if (!row || typeof row.id !== "string" || !CONVERSATION_ID.test(row.id)) throw new Error("Unexpected conversations response.");
  const kind = row.kind;
  if (typeof kind !== "string" || !KINDS.has(kind)) throw new Error("Unexpected conversations response.");
  const source = text(row.source, 64);
  const label = text(row.label);
  if (source === undefined || label === undefined) throw new Error("Unexpected conversations response.");
  const lastAt = row.lastAt;
  if (lastAt !== null && typeof lastAt !== "string") throw new Error("Unexpected conversations response.");
  return { id: row.id, kind: kind as ConversationKind, source, label, lastAt, legacy: row.legacy === true };
}

export function parseConversationList(payload: { conversations?: unknown; nextCursor?: unknown; truncated?: unknown } | null): ConversationList {
  if (!Array.isArray(payload?.conversations)) throw new Error("Unexpected conversations response.");
  const conversations = payload.conversations.map(summaryOf);
  const nextCursor = payload.nextCursor;
  if (nextCursor !== undefined && (typeof nextCursor !== "string" || !/^[0-9]{1,16}\.[0-9a-f]{32}$/.test(nextCursor))) {
    throw new Error("Unexpected conversations response.");
  }
  return { conversations, ...(nextCursor !== undefined && { nextCursor }), truncated: payload.truncated === true };
}

function messageOf(value: unknown): ConversationMessage {
  const row = value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
  if (!row || typeof row.direction !== "string" || !DIRECTIONS.has(row.direction)) throw new Error("Unexpected conversation response.");
  if (typeof row.text !== "string") throw new Error("Unexpected conversation response.");
  const at = row.at;
  if (at !== undefined && at !== null && typeof at !== "string") throw new Error("Unexpected conversation response.");
  const attachment = row.attachment;
  if (attachment !== undefined && (typeof attachment !== "string" || !ATTACHMENTS.has(attachment))) {
    throw new Error("Unexpected conversation response.");
  }
  const status = row.status;
  if (status !== undefined && (typeof status !== "string" || !MESSAGE_STATUS.has(status))) throw new Error("Unexpected conversation response.");
  const sender = row.sender;
  if (sender !== undefined && typeof sender !== "string") throw new Error("Unexpected conversation response.");
  return {
    direction: row.direction as ConversationMessage["direction"],
    text: row.text,
    at: typeof at === "string" ? at : null,
    truncated: row.truncated === true,
    unavailable: row.unavailable === true,
    ...(attachment !== undefined && { attachment: attachment as ConversationMessage["attachment"] }),
    ...(sender !== undefined && { sender }),
    ...(status !== undefined && { status: status as ConversationMessage["status"] }),
  };
}

export function parseConversationDetail(payload: { conversation?: unknown } | null): ConversationDetail {
  const row = payload?.conversation && typeof payload.conversation === "object"
    ? (payload.conversation as Record<string, unknown>) : undefined;
  if (!row) throw new Error("Unexpected conversation response.");
  const summary = summaryOf(row);
  if (!Array.isArray(row.messages)) throw new Error("Unexpected conversation response.");
  if (row.truncated !== true && row.truncated !== false) throw new Error("Unexpected conversation response.");
  if (!Number.isSafeInteger(row.unavailable) || (row.unavailable as number) < 0) throw new Error("Unexpected conversation response.");
  return {
    ...summary,
    messages: row.messages.map(messageOf),
    truncated: row.truncated === true,
    unavailable: row.unavailable as number,
  };
}

// A stored time is rendered in the owner's own locale. An unknown time (a row from before the relay recorded one) says so
// instead of guessing an order or borrowing another row's time.
export function formatWhen(value: string | null): string {
  if (value === null) return "Time not recorded";
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "Time not recorded";
}

// Who a row is from. A shared room names the member who spoke; a DM has the conversation's own peer; a note has the other
// agent. The agent's own recorded reply is labelled as Manolo's, never as a confirmed delivery.
export function authorLabel(conversation: Pick<ConversationSummary, "kind" | "label">, message: Pick<ConversationMessage, "direction" | "sender">): string {
  if (message.direction === "sent") return conversation.kind === "a2a" ? `To ${conversation.label}` : "Manolo";
  if (message.sender !== undefined) return `Member ${message.sender}`;
  return conversation.kind === "a2a" ? `From ${conversation.label}` : conversation.label;
}

export function attachmentLabel(attachment: "voice" | "document"): string {
  return attachment === "voice" ? "Voice note (transcribed)" : "Attachment (not shown)";
}

// What the list promises, in the owner's words, per source. The wording stays the relay's own: DMs, shared rooms and peer
// notes, not "all history" and not a claim that anything was delivered.
export function sourceNote(kind: ConversationKind): string {
  if (kind === "telegram-room") return "Messages that woke Manolo in a shared room.";
  if (kind === "a2a") return "Notes exchanged with another agent through the relay. Delivery is not confirmed.";
  return "Direct messages Manolo received on this transport.";
}
