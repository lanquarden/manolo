export const LIVE_TOOL_STATUSES = new Set(['pending', 'running', 'sleeping', 'waiting', 'done', 'ok', 'error']);
const MAX_LIVE_TOOL_OUTPUT = 4000;

// A streaming preview needs the end, not the beginning, of the retained output. The live snapshot already has its own
// (larger) bounds; add the extra loss at this projection without trimming another line from a short snapshot.
export function liveOutput(slot, redact = text => text) {
  const output = typeof slot.output === 'string' ? redact(slot.output) : '';
  let droppedLines = Number.isSafeInteger(slot.droppedLines) && slot.droppedLines > 0 ? slot.droppedLines : 0;
  let droppedBytes = Number.isSafeInteger(slot.droppedBytes) && slot.droppedBytes > 0 ? slot.droppedBytes : 0;
  let start = Math.max(0, output.length - MAX_LIVE_TOOL_OUTPUT);
  if (start > 0) {
    // Avoid beginning the slice halfway through a surrogate pair or a CRLF.
    const char = output.charCodeAt(start);
    if ((char >= 0xDC00 && char <= 0xDFFF) || (char === 10 && output.charCodeAt(start - 1) === 13)) start++;
    const removed = output.slice(0, start);
    droppedBytes += Buffer.byteLength(removed);
    droppedLines += removed.match(/\r\n|\r|\n/g)?.length ?? 0;
  }
  return {
    ...(output && { output: output.slice(start) }),
    ...(droppedLines > 0 && { droppedLines: Math.min(droppedLines, Number.MAX_SAFE_INTEGER) }),
    ...(droppedBytes > 0 && { droppedBytes: Math.min(droppedBytes, Number.MAX_SAFE_INTEGER) }),
  };
}
