// In-process synthetic metered provider for the Roam cost gateway.
// It has no network client and never contacts an upstream service. Token accounting is
// deterministic so reservations made by the gateway are exact upper bounds.

const defaultChunkDelayMs = 0;

function delay(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(abortError());
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function abortError() {
  return Object.assign(new Error('request aborted'), { name: 'AbortError', code: 'aborted' });
}

export function countTokens(text) {
  if (typeof text !== 'string') return 0;
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
        return JSON.stringify(part ?? '');
      })
      .join(' ');
  }
  return content === undefined || content === null ? '' : JSON.stringify(content);
}

// Shared by the gateway (before reservation) and the synthetic provider (usage reporting).
// It intentionally excludes the exposed/upstream model name and token limits; it covers all
// message/text/tool/reasoning fields that affect the synthetic prompt size.
export function countInputTokens(body) {
  const parts = [];
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    parts.push(String(message.role ?? ''));
    parts.push(contentText(message.content));
    if (message.name) parts.push(String(message.name));
    if (message.tool_call_id) parts.push(String(message.tool_call_id));
    if (message.tool_calls) parts.push(JSON.stringify(message.tool_calls));
  }
  if (body?.tools !== undefined) parts.push(JSON.stringify(body.tools));
  if (body?.tool_choice !== undefined) parts.push(JSON.stringify(body.tool_choice));
  if (body?.reasoning_effort !== undefined) parts.push(String(body.reasoning_effort));
  if (body?.reasoning !== undefined) parts.push(JSON.stringify(body.reasoning));
  if (body?.response_format !== undefined) parts.push(JSON.stringify(body.response_format));
  if (body?.stop !== undefined) parts.push(JSON.stringify(body.stop));
  return countTokens(parts.join(' '));
}

function reasoningLabel(body) {
  if (typeof body?.reasoning_effort === 'string' && body.reasoning_effort) return body.reasoning_effort;
  if (typeof body?.reasoning?.effort === 'string' && body.reasoning.effort) return body.reasoning.effort;
  return 'default';
}

function scriptedText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const user = messages.findLast((message) => message?.role === 'user');
  const text = contentText(user?.content).trim();
  if (/(?:^|\s)(?:what\s+is\s+)?2\s*\+\s*2\s*\??$/i.test(text)) return 'Four.';
  return null;
}

function providerText(body, model, maxOutputTokens) {
  const tools = Array.isArray(body?.tools) ? body.tools.length : 0;
  const words = (scriptedText(body) ?? `synthetic ${model} reply reasoning ${reasoningLabel(body)} tools ${tools}`).split(/\s+/);
  const limit = Number.isSafeInteger(maxOutputTokens) && maxOutputTokens > 0 ? maxOutputTokens : words.length;
  return words.slice(0, limit).join(' ');
}

export function createSyntheticProvider(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('synthetic options must be an object');
  }
  const chunkDelayMs = options.chunkDelayMs === undefined ? defaultChunkDelayMs : options.chunkDelayMs;
  if (!Number.isFinite(chunkDelayMs) || chunkDelayMs < 0) throw new TypeError('synthetic.chunkDelayMs must be a non-negative number');
  const cacheReadTokens = options.cacheReadTokens === undefined ? 0 : options.cacheReadTokens;
  const cacheWriteTokens = options.cacheWriteTokens === undefined ? 0 : options.cacheWriteTokens;
  if (!Number.isSafeInteger(cacheReadTokens) || cacheReadTokens < 0) throw new TypeError('synthetic.cacheReadTokens must be a non-negative integer');
  if (!Number.isSafeInteger(cacheWriteTokens) || cacheWriteTokens < 0) throw new TypeError('synthetic.cacheWriteTokens must be a non-negative integer');
  const omitUsageModels = new Set(Array.isArray(options.omitUsageModels) ? options.omitUsageModels : []);
  const omitUsage = options.omitUsage === true;
  const unavailableModels = new Set(Array.isArray(options.unavailableModels) ? options.unavailableModels : []);

  function usageFor(model, body, text) {
    if (omitUsage || omitUsageModels.has(model)) return null;
    const inputTokens = countInputTokens(body);
    const outputTokens = countTokens(text);
    const write = Math.min(cacheWriteTokens, inputTokens);
    const read = Math.min(cacheReadTokens, inputTokens - write);
    return { inputTokens, outputTokens, cachedInputTokens: read, cacheWriteTokens: write };
  }

  return {
    name: 'synthetic',
    available(model) {
      return typeof model === 'string' && !unavailableModels.has(model);
    },
    async complete({ model, body, maxOutputTokens }) {
      const text = providerText(body, model, maxOutputTokens);
      return { text, usage: usageFor(model, body, text) };
    },
    async stream({ model, body, maxOutputTokens, signal, onDelta }) {
      const text = providerText(body, model, maxOutputTokens);
      const words = text.split(/\s+/).filter(Boolean);
      for (let i = 0; i < words.length; i += 1) {
        if (signal?.aborted) throw abortError();
        const delta = i === 0 ? words[i] : ` ${words[i]}`;
        await onDelta(delta);
        if (i < words.length - 1) await delay(chunkDelayMs, signal);
      }
      return { usage: usageFor(model, body, text) };
    },
  };
}
