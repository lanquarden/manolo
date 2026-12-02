import { WorkspaceRequestError, workspaceRequest } from "@/lib/workspace-api";
import {
  CONVERSATIONS_PATH, parseConversationDetail, parseConversationList,
  type ConversationDetail, type ConversationList,
} from "./model";

function statusOf(error: unknown): number | undefined {
  return error instanceof WorkspaceRequestError ? error.status : undefined;
}

// Neither read names an agent, an owner or a principal. The same-origin relay takes all three from its authenticated
// session, and the only thing this page may influence is which page of the owner's own list it is looking at.
export async function requestConversations({ cursor, limit, signal }: {
  cursor?: string; limit?: number; signal: AbortSignal;
}): Promise<ConversationList> {
  const query = new URLSearchParams({ ...(limit !== undefined && { limit: String(limit) }), ...(cursor && { cursor }) });
  const payload = await workspaceRequest<{ conversations?: unknown; nextCursor?: unknown; truncated?: unknown }>(
    `${CONVERSATIONS_PATH}${query.size > 0 ? `?${query}` : ""}`, { signal });
  return parseConversationList(payload);
}

export async function requestConversation(id: string, signal: AbortSignal): Promise<ConversationDetail> {
  const payload = await workspaceRequest<{ conversation?: unknown }>(`${CONVERSATIONS_PATH}/${encodeURIComponent(id)}`, { signal });
  const detail = parseConversationDetail(payload);
  if (detail.id !== id) throw new Error("Unexpected conversation response.");
  return detail;
}

// The wording a failed read gets. A missing conversation is its own answer - it may have been resolved against rows this
// agent no longer has - and an outage is never shown as an empty conversation.
export function listFailure(error: unknown): string {
  const status = statusOf(error);
  if (status === 401 || status === 403) return "Sign in as an owner and try again.";
  if (status === 404 || status === 405 || status === 501) return "Conversations are not available on this relay.";
  if (error instanceof DOMException && error.name === "TimeoutError") return "The request timed out. Try again.";
  return "Could not load conversations. Try again.";
}

export function detailFailure(error: unknown): string {
  const status = statusOf(error);
  if (status === 404) return "This conversation is no longer available.";
  if (status === 401 || status === 403) return "Sign in as an owner and try again.";
  if (error instanceof DOMException && error.name === "TimeoutError") return "The request timed out. Try again.";
  return "Could not load this conversation. Try again.";
}
