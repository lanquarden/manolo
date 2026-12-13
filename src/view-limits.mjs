// Shared by the worker's producers and relay's projections. The relay still applies its own checks to each response.
export const MAX_TURN_INPUT = 4000;
// How much of the generation's own stream a live projection may carry. The reasoning is watched from its newest end, so the
// bound keeps a tail; the answer is read from its first line, so that one keeps a prefix.
export const MAX_LIVE_STREAM = 16_000;
export const MAX_TURN_HISTORY = 30;
export const MAX_TURN_TOOLS = 24;
export const MAX_TOOL_DIAGNOSTICS = 20;
export const MAX_TOOL_IMAGES = 2;
export const MAX_TOOL_IMAGE_BASE64 = 4_500_000;
export const MAX_TURN_IMAGE_BASE64 = 8_000_000;
export const TOOL_IMAGE_TYPE = /^image\/(?:png|jpeg|gif|webp)$/;

// The newest characters of a streamed value, for the fields a reader watches from the end. `clip()` starts at the first
// character, which is right for a name or a command and wrong for reasoning: prefix clipping freezes the text a reader is
// following at the limit and never shows the newest delta. The result is at most `limit` UTF-16 units, the leading ellipsis
// included, and never begins inside a surrogate pair, so an emoji at the boundary is dropped whole rather than halved.
// `web/features/activity/model.ts` keeps the same rule for the display budget.
export function tailText(value, limit = MAX_LIVE_STREAM) {
  if (typeof value !== 'string' || value.length <= limit) return value;
  const isLowSurrogate = code => code >= 0xdc00 && code <= 0xdfff;
  // One unit of the budget is the marker itself.
  let start = value.length - (limit - 1);
  // A tail that began on a low surrogate would begin on half a pair: skip it, and let the pair it belonged to stay dropped.
  if (isLowSurrogate(value.charCodeAt(start))) start += 1;
  return `…${value.slice(start)}`;
}

export const TASK_STATUSES = Object.freeze(['queued', 'running', 'waiting', 'done', 'failed', 'cancelled']);
export const REVIEW_VERDICTS = Object.freeze(['go', 'go_with_nits', 'no_go']);
export const REVIEW_VERDICT_UNSTATED = 'unstated';
export const MAX_TASK_TITLE = 120;
export const MAX_TASK_INPUT = 4000;
export const MAX_TASK_PROMPT = 2000;
export const MAX_TASK_NOTE = 500;
export const MAX_TASK_SUMMARY = 2500;
export const MAX_TASK_LIST = 100;
export const MAX_TASK_ITEMS = 20;
export const MAX_TASK_PROGRESS = 50;