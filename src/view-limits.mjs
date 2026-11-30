// Shared by the worker's producers and relay's projections. The relay still applies its own checks to each response.
export const MAX_TURN_INPUT = 4000;
export const MAX_TURN_HISTORY = 30;
export const MAX_TURN_TOOLS = 24;
export const MAX_TOOL_DIAGNOSTICS = 20;
export const MAX_TOOL_IMAGES = 2;
export const MAX_TOOL_IMAGE_BASE64 = 4_500_000;
export const MAX_TURN_IMAGE_BASE64 = 8_000_000;
export const TOOL_IMAGE_TYPE = /^image\/(?:png|jpeg|gif|webp)$/;

export const TASK_STATUSES = Object.freeze(['queued', 'running', 'waiting', 'done', 'failed', 'cancelled']);
export const MAX_TASK_TITLE = 120;
export const MAX_TASK_INPUT = 4000;
export const MAX_TASK_PROMPT = 2000;
export const MAX_TASK_NOTE = 500;
export const MAX_TASK_SUMMARY = 2500;
export const MAX_TASK_LIST = 100;
export const MAX_TASK_ITEMS = 20;
export const MAX_TASK_PROGRESS = 50;