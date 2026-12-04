import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { contentText, createAssistantMessageEventStream, createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, getCurrentSystemMessage, getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import { clampMaxTokensToContext } from '@earendil-works/pi-ai/api/simple-options';
import { estimateContextTokens } from '@earendil-works/pi-ai/utils/estimate';
import { DEFAULT_COMPACTION_POLICY, defineDoc, defineExtension, defineTool, LiveDoc, ProviderDoc, wrapTool } from '@earendil-works/pi-durable';
import { createBashTool, createEditTool, createReadTool, createWriteTool } from '@earendil-works/pi-durable/tools';
import { WORK_TOOL_NAMES } from './work-sessions.mjs';
import { withRetryableInterruptions } from './model-retry.mjs';
import { placedUserInput } from './run-inputs.mjs';

// The model list is bounded by bytes, not by entry count: dropping its tail could deny a pinned model the proxy still serves.
const MAX_PROXY_CATALOG_BYTES = 512 * 1024;
const PROXY_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const positiveLimit = value => Number.isSafeInteger(value) && value > 0 ? value : undefined;
function lowerLimit(a, b) {
  return a === undefined ? b : b === undefined ? a : Math.min(a, b);
}
function lowerLimits(a, b) {
  return { contextWindow: lowerLimit(a?.contextWindow, b?.contextWindow), maxTokens: lowerLimit(a?.maxTokens, b?.maxTokens) };
}

async function readProxyCatalog(url, apiKey, signal) {
  try {
    const response = await fetch(url, { headers: { authorization: `Bearer ${apiKey}` }, redirect: 'error', signal });
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      return undefined;
    }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > MAX_PROXY_CATALOG_BYTES) return undefined;
      chunks.push(chunk);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)));
  } catch {
    return undefined;
  }
}

async function proxyCatalog(url, apiKey, defaultId) {
  const signal = AbortSignal.timeout(5_000);
  const body = await readProxyCatalog(new URL('/v1/models', url), apiKey, signal);
  if (!Array.isArray(body?.data)) return undefined;
  const listed = new Map();
  for (const entry of body.data) {
    const id = entry?.id;
    if (typeof id !== 'string' || !PROXY_MODEL_ID.test(id)) continue;
    listed.set(id, lowerLimits(listed.get(id), {
      contextWindow: lowerLimit(positiveLimit(entry.context_length), positiveLimit(entry.max_context_length)),
      maxTokens: positiveLimit(entry.max_completion_tokens),
    }));
  }
  if (!listed.has(defaultId)) throw new Error('The model proxy does not serve the configured model.');
  if ([...listed.values()].some(limits => !limits.contextWindow || !limits.maxTokens)) {
    // CLIProxyAPI's OpenAI list can be ID-only. Its Gemini-shaped view exposes ContextLength/MaxCompletionTokens
    // as inputTokenLimit/outputTokenLimit. Treat the former as a conservative Pi context bound; do not add output to it.
    // This view contributes metadata only. It cannot extend the authorized catalog, even if its key filter differs.
    const metadata = await readProxyCatalog(new URL('/v1beta/models', url), apiKey, signal);
    for (const entry of Array.isArray(metadata?.models) ? metadata.models : []) {
      if (typeof entry?.name !== 'string' || !entry.name.startsWith('models/')) continue;
      const id = entry.name.slice('models/'.length);
      if (!listed.has(id)) continue;
      listed.set(id, lowerLimits(listed.get(id), {
        contextWindow: positiveLimit(entry.inputTokenLimit), maxTokens: positiveLimit(entry.outputTokenLimit),
      }));
    }
  }
  return listed;
}

function proxyLimitsError(message) {
  return Object.assign(new Error(message), { code: 'MANOLO_MODEL_PROXY_LIMITS' });
}

// Whether a proxied model is offered images. Pi's OpenAI-compatible transport replaces an image block with a placeholder
// when the model does not declare `image` in `input`, so a wrong answer here is silent: the model is told a picture was
// omitted instead of being shown it. The proxy is one OpenAI-compatible endpoint whose routes this deployment serves to
// vision-capable models, so images are declared by default and an operator names the exact routes that cannot take one.
function configuredProxyTextOnly(raw) {
  if (raw === undefined || raw === '') return new Set();
  const invalid = () => proxyLimitsError('MANOLO_MODEL_PROXY_TEXT_ONLY must be a comma-separated list of exact proxy model IDs.');
  if (typeof raw !== 'string') throw invalid();
  const ids = raw.split(',').map(id => id.trim()).filter(Boolean);
  if (ids.some(id => !PROXY_MODEL_ID.test(id))) throw invalid();
  return new Set(ids);
}

function configuredProxyLimits(raw) {
  if (raw === undefined || raw === '') return new Map();
  const invalid = () => proxyLimitsError('MANOLO_MODEL_PROXY_LIMITS must map exact proxy model IDs to integer contextWindow and maxTokens limits (0 < maxTokens < contextWindow).');
  let map;
  try { map = JSON.parse(raw); } catch { throw invalid(); }
  if (!map || typeof map !== 'object' || Array.isArray(map)) throw invalid();
  return new Map(Object.entries(map).map(([id, limits]) => {
    if (!PROXY_MODEL_ID.test(id) || !hasFields(limits, 'contextWindow', 'maxTokens') ||
        !positiveLimit(limits.contextWindow) || !positiveLimit(limits.maxTokens) || limits.maxTokens >= limits.contextWindow) {
      throw invalid();
    }
    return [id, limits];
  }));
}

// Explicit API-key providers only. No OAuth, CLI credential stores, cloud profiles, or token files.
const PROVIDERS = new Map(Object.entries({
  anthropic: ['anthropicProvider', 'ANTHROPIC_API_KEY'],
  deepseek: ['deepseekProvider', 'DEEPSEEK_API_KEY'],
  google: ['googleProvider', 'GEMINI_API_KEY'],
  groq: ['groqProvider', 'GROQ_API_KEY'],
  mistral: ['mistralProvider', 'MISTRAL_API_KEY'],
  openai: ['openaiProvider', 'OPENAI_API_KEY'],
  'opencode-go': ['opencodeGoProvider', 'OPENCODE_API_KEY'],
  openrouter: ['openrouterProvider', 'OPENROUTER_API_KEY'],
  xai: ['xaiProvider', 'XAI_API_KEY'],
}));

export async function createWorkerModels(cfg, env, profileModelIds = []) {
  if (cfg.mode === 'fixture') {
    const models = createModels();
    const modelIds = [...new Set(['fixture', ...profileModelIds])];
    const faux = fauxProvider({ provider: 'manolo-fixture', models: modelIds.map(id => ({ id, name: id, reasoning: true, input: ['text'] })) });
    const inspectSetup = env.MANOLO_FIXTURE_INSPECT_SETUP === '1';
    // How many model requests each conversation has made, keyed by the provider session Pi persists for it. A failed
    // attempt is not part of the conversation's context (error and aborted entries are excluded from it), so the messages
    // alone cannot say which generation this is, and a directive that fails "the second attempt" needs a count that a
    // replayed request sees the same way.
    const attempts = new Map();
    // A Task child asks for an explicit finish. The fixture follows the same protocol so the durable finish gate is
    // exercised instead of being bypassed by a bare final turn.
    const answer = async ({ messages }, options, state, model) => {
      if (cfg.fixtureDelay) await sleep(cfg.fixtureDelay, undefined, { signal: options?.signal });
      const session = options?.sessionId ?? 'fixture';
      const attempt = (attempts.get(session) ?? 0) + 1;
      attempts.set(session, attempt);
      // Fixture mode only, and a demo can run for a long time: keep the count bounded by dropping the oldest conversation.
      if (attempts.size > 256) attempts.delete(attempts.keys().next().value);
      const inputs = messages.filter(message => message.role === 'user').map(message => contentText(message.content));
      const text = inputs.at(-1) ?? '';
      const directive = name => text.split('\n').some(line => line.trim() === name);
      const systemInstructions = getCurrentSystemMessage(messages)?.sections?.instructions ?? '';
      const taskChild = systemInstructions.includes('executing one durable Task');
      // A Task child can be held at a known point until the test publishes a gate file. That makes an ordering that
      // matters - a lost start acknowledgement, a workspace lost while the submission is live, a restored checkout -
      // controlled by the test instead of by a delay that happens to be long enough. Fixture mode only.
      const gate = taskChild
        ? text.split('\n').map(line => line.trim()).find(line => line.startsWith('fixture:gate:'))?.slice('fixture:gate:'.length)
        : undefined;
      if (gate) {
        while (!existsSync(gate)) {
          if (options?.signal?.aborted) break;
          await sleep(25, undefined, { signal: options?.signal }).catch(() => {});
          if (options?.signal?.aborted) break;
        }
      }
      if (inspectSetup && text === 'fixture:setup') {
        const system = getCurrentSystemMessage(messages);
        // Inspect what arrived at the fixture provider, without echoing prompt text, env or auth options.
        const instructionsSha256 = createHash('sha256').update(system?.sections?.instructions ?? '').digest('hex');
        const tools = system?.toolsAdded?.map(tool => tool.name) ?? [];
        return fauxAssistantMessage(JSON.stringify({ instructionsSha256, tools }));
      }
      if (inspectSetup && directive('fixture:instructions')) {
        const system = getCurrentSystemMessage(messages);
        // The admitted prompt text itself, for tests that assert repository skills reach a private turn and not a room.
        return fauxAssistantMessage((system?.sections?.instructions ?? '').slice(0, 4000));
      }
      // `fixture:error:<attempts|all>|<provider message>[|<tool call JSON>]` fails the named model generations of this
      // conversation with the provider text a test names, so a transient stream interruption and the retry it should earn
      // - or a failure it must not repeat - is reproduced exactly instead of by causing a real provider fault. `attempts`
      // is one index or a comma-separated list, and attempt 1 is the conversation's first request. The optional tool call
      // streams in the failed generation as a partial, so a test can prove such a call is never dispatched.
      const failure = /^fixture:error:(\d+(?:,\d+)*|all)\|([^|]+)(?:\|(.+))?$/.exec(
        text.split('\n').map(line => line.trim()).find(line => line.startsWith('fixture:error:')) ?? '');
      if (failure && (failure[1] === 'all' || failure[1].split(',').includes(String(attempt)))) {
        let partial;
        try { partial = failure[3] && fauxToolCall(JSON.parse(failure[3]).name, JSON.parse(failure[3]).args); } catch { partial = undefined; }
        return fauxAssistantMessage([fauxText('Interrupted before the answer was finished.'), ...(partial ? [partial] : [])],
          { stopReason: 'error', errorMessage: failure[2].trim() });
      }
      if (text === 'fixture:history') return fauxAssistantMessage(JSON.stringify(inputs.slice(0, -1)));
      // A corrective turn after a bare final: finish on the first corrective, so the one-corrective path can be tested.
      if (taskChild && text.includes('ended this Task')) {
        if (inputs.some(input => input.includes('fixture:bare-forever'))) return fauxAssistantMessage('Bare final without finish.');
        if (messages.at(-1)?.role === 'toolResult') return fauxAssistantMessage('Fixture task finished');
        return fauxAssistantMessage(fauxToolCall('finish', { summary: 'corrective finish' }), { stopReason: 'toolUse' });
      }
      if (directive('fixture:bare-forever')) return fauxAssistantMessage('Bare final without finish.');
      if (directive('fixture:bare')) return fauxAssistantMessage('Bare final without finish.');
      if (directive('fixture:model')) {
        return fauxAssistantMessage(JSON.stringify({ model: model?.id ?? null, reasoning: options?.reasoning ?? null }));
      }
      if (directive('fixture:finish-pr')) {
        if (messages.at(-1)?.role === 'toolResult') return fauxAssistantMessage('Fixture task finished');
        return fauxAssistantMessage(fauxToolCall('finish', {
          summary: 'pull request finished', pullRequestUrl: 'https://github.com/lanquarden/manolo/pull/1',
        }), { stopReason: 'toolUse' });
      }
      if (directive('fixture:finish')) {
        if (messages.at(-1)?.role === 'toolResult') return fauxAssistantMessage('Fixture task finished');
        return fauxAssistantMessage(fauxToolCall('finish', { summary: `selected:${model?.id ?? 'none'}:${options?.reasoning ?? 'none'}` }), { stopReason: 'toolUse' });
      }
      if (text === 'fixture:fail') {
        return fauxAssistantMessage([], { stopReason: 'error', errorMessage: 'Fixture failure' });
      }
      // A scripted sequence of real tool calls, for the fixture cases where one Task execution has to make more than one
      // call: the Inbox comparison opens and captures thirty-two panes before it posts one report. Fixture mode only, and
      // deliberately dumb - the script is a JSON file the test wrote (`fixture-tool-script:<path>`), each step names one
      // real tool and its arguments, and `$<call>.<field>` in an argument is a field of an earlier step's result. Nothing
      // here decides what a tool does; it only makes the call a model following those results would have made.
      const scriptPath = text.split('\n').map(line => line.trim())
        .find(line => line.startsWith('fixture-tool-script:'))?.slice('fixture-tool-script:'.length);
      if (scriptPath) {
        let script;
        try {
          const raw = readFileSync(scriptPath, 'utf8');
          script = raw.length <= 64 * 1024 ? JSON.parse(raw) : undefined;
        } catch { script = undefined; }
        const steps = script?.steps;
        if (!Array.isArray(steps) || steps.length === 0 || steps.length > 128 ||
            steps.some(step => typeof step?.name !== 'string' || typeof step?.args !== 'object' || step.args === null)) {
          return fauxAssistantMessage('Invalid fixture tool script');
        }
        const turnStart = messages.findLastIndex(message => message.role === 'user');
        const turn = messages.slice(turnStart);
        const issued = turn.filter(message => message.role === 'assistant')
          .flatMap(message => (message.content ?? []).filter(block => block.type === 'toolCall'));
        const resultById = new Map(turn.filter(message => message.role === 'toolResult')
          .map(message => [message.toolCallId, message]));
        const results = new Map();
        let done = 0;
        for (const [index, call] of issued.entries()) {
          if (index >= steps.length || steps[index].name !== call.name) {
            return fauxAssistantMessage('Invalid fixture tool script order');
          }
          const result = resultById.get(call.id);
          if (!result) break;
          const content = (result.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n');
          if (result.isError) return fauxAssistantMessage(`Fixture tool failed: ${content.slice(0, 200)}`);
          let value;
          try { value = JSON.parse(content); } catch { value = content; }
          results.set(steps[index].call ?? String(index), value);
          done = index + 1;
        }
        // Every step has a result: the script is complete, and the Task is where the script left it (a post_inbox step
        // parks it, so this is only reached once an owner answers that item).
        if (done === steps.length) return fauxAssistantMessage('Fixture tool script finished');
        const next = steps[done];
        const substitute = value => {
          if (typeof value === 'string' && value.startsWith('$')) {
            const [name, field = 'asset'] = value.slice(1).split('.');
            const found = results.get(name);
            if (found === undefined || typeof found !== 'object' || found[field] === undefined) {
              throw new Error(`the script names a result it does not have: ${name}.${field}`);
            }
            return found[field];
          }
          if (Array.isArray(value)) return value.map(substitute);
          if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, substitute(entry)]));
          return value;
        };
        let args;
        try { args = substitute(next.args); } catch { return fauxAssistantMessage('Invalid fixture tool script reference'); }
        return fauxAssistantMessage(fauxToolCall(next.name, args), { stopReason: 'toolUse' });
      }
      if (text.startsWith('fixture-tool:') || text.includes('\nfixture-tool:')) {
        try {
          // A Task execution prefixes its own framing, so the directive may sit on a later line of the same message.
          const line = text.split('\n').find(line => line.startsWith('fixture-tool:'));
          const { name, args } = JSON.parse(line.slice('fixture-tool:'.length));
          if (cfg.relay || WORK_TOOL_NAMES.includes(name)) {
            // Match the directive's call to its own result rather than trusting the last message's role: after a
            // restart the harness can append a system message behind the result.
            const turnStart = messages.findLastIndex(message => message.role === 'user');
            const turn = messages.slice(turnStart);
            const lastCall = [...turn].reverse().find(message => message.role === 'assistant' &&
              (message.content ?? []).some(block => block.type === 'toolCall' && block.name === name));
            const callId = lastCall?.content.find(block => block.type === 'toolCall' && block.name === name)?.id;
            const toolResult = callId === undefined ? undefined
              : [...turn].reverse().find(message => message.role === 'toolResult' && message.toolCallId === callId);
            if (toolResult) {
              const result = toolResult.isError ? 'Fixture tool failed' : 'Fixture tool succeeded';
              // The echoed summary carries the tool's own structured result into the Task outcome and transcript, so a test
              // can prove an Inbox answer reached this exact submission rather than only that the Task finished.
              const echoed = (toolResult.content ?? []).filter(block => block.type === 'text')
                .map(block => block.text).join('\n').slice(0, 2000);
              const summary = !toolResult.isError && directive('fixture:finish-echo') && echoed ? echoed : result;
              // Inside a Task execution, a tool result is followed by the mandatory finish call rather than bare prose.
              const calledFinish = turn.some(message => message.role === 'assistant' &&
                (message.content ?? []).some(block => block.type === 'toolCall' && block.name === 'finish'));
              if (taskChild && !calledFinish) {
                return fauxAssistantMessage(fauxToolCall('finish', { summary }), { stopReason: 'toolUse' });
              }
              return fauxAssistantMessage(summary);
            }
            return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });
          }
        } catch {
          if (cfg.relay) return fauxAssistantMessage('Invalid fixture tool input');
        }
      }
      return fauxAssistantMessage(`Fixture: ${text}`);
    };
    const provider = { ...faux.provider };
    for (const method of ['stream', 'streamSimple']) {
      provider[method] = (...args) => {
        // The faux provider shifts its queue synchronously at stream creation, before it calls the factory.
        faux.appendResponses([answer]);
        return faux.provider[method](...args);
      };
    }
    models.setProvider(withRetryableInterruptions(provider));
    // The fixture honors the configured default reasoning level, so a test can tell the worker default apart from a
    // Blueprint's profile. An unsupported level fails startup like a real provider would.
    const thinkingLevel = env.MANOLO_THINKING_LEVEL || undefined;
    const catalogModel = models.getModel(provider.id, 'fixture');
    if (thinkingLevel && (!catalogModel || !getSupportedThinkingLevels(catalogModel).includes(thinkingLevel))) {
      throw new Error('Unsupported thinking level');
    }
    return { models, model: { provider: provider.id, modelId: 'fixture' }, ...(thinkingLevel && { thinkingLevel }) };
  }
  const providerId = env.MANOLO_PROVIDER;
  const modelId = env.MANOLO_MODEL;
  if (providerId === 'model-proxy') return createProxyModels(modelId, env);
  const [factory, keyName] = PROVIDERS.get(providerId) ?? [];
  const apiKey = factory && env[keyName]?.trim();
  if (!apiKey || !modelId) throw new Error('Provider configuration missing');
  const models = createModels({
    authContext: { env: async name => name === keyName ? apiKey : undefined, fileExists: async () => false },
  });
  const provider = (await import(`@earendil-works/pi-ai/providers/${providerId}`))[factory]();
  models.setProvider(withRetryableInterruptions({ ...provider, auth: { apiKey: provider.auth.apiKey } }));
  const catalogModel = models.getModel(providerId, modelId);
  if (!catalogModel || (await models.checkAuth(providerId))?.type !== 'api_key') {
    throw new Error('Unsupported model or missing key');
  }
  const thinkingLevel = env.MANOLO_THINKING_LEVEL || (providerId === 'opencode-go' && modelId === 'deepseek-v4.1-flash' ? 'high' : undefined);
  if (thinkingLevel && !getSupportedThinkingLevels(catalogModel).includes(thinkingLevel)) {
    throw new Error('Unsupported thinking level');
  }
  return { models, model: { provider: providerId, modelId }, thinkingLevel, apiKey, credentialEnv: keyName };
}

function proxyCompactionOverrides(catalogModels) {
  const defaults = DEFAULT_COMPACTION_POLICY;
  const defaultMinimumWindow = defaults.keepRecentTokens + defaults.reserveTokens + defaults.backgroundTokens;
  return Object.fromEntries(catalogModels.flatMap(({ id, provider, contextWindow }) => {
    if (contextWindow >= defaultMinimumWindow) return [];
    const quarter = Math.floor(contextWindow / 4);
    // Leave a removable prefix well before the blocking threshold. The reserve is independent of the model's output
    // ceiling: it is time to compact, not a request to consume the entire advertised output budget.
    return [[`${provider}/${id}`, {
      keepRecentTokens: Math.min(defaults.keepRecentTokens, quarter),
      reserveTokens: Math.min(defaults.reserveTokens, Math.max(2, quarter)),
      backgroundTokens: Math.min(defaults.backgroundTokens, quarter),
    }]];
  }));
}

function proxyContextOverflow(model) {
  const events = createAssistantMessageEventStream();
  const error = {
    role: 'assistant', api: model.api, provider: model.provider, model: model.id, content: [], timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: model.cost },
    stopReason: 'error', errorMessage: 'Context window exceeded: estimated input leaves no room for model output.',
  };
  events.push({ type: 'error', reason: 'error', error });
  return events;
}

async function createProxyModels(modelId, env) {
  const credentialEnv = 'MANOLO_MODEL_PROXY_KEY';
  const apiKey = env[credentialEnv]?.trim();
  const url = URL.parse(env.MANOLO_MODEL_PROXY_URL ?? '');
  if (!apiKey || !modelId || !PROXY_MODEL_ID.test(modelId) || !url ||
      !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      url.pathname !== '/v1') throw new Error('Invalid model proxy configuration');
  const configured = configuredProxyLimits(env.MANOLO_MODEL_PROXY_LIMITS);
  const textOnly = configuredProxyTextOnly(env.MANOLO_MODEL_PROXY_TEXT_ONLY);
  const listed = await proxyCatalog(url, apiKey, modelId);
  const provider = 'model-proxy';
  const thinkingLevel = env.MANOLO_THINKING_LEVEL;
  const catalogModels = [];
  // An exact served ID with known budgets stays available for pinned Tasks even after its Blueprint profile is removed.
  // If discovery is unavailable, only the explicitly configured default can be trusted; limits never authorize an alias.
  for (const id of new Set([modelId, ...(listed ? [...listed.keys()].sort() : [])])) {
    const { contextWindow, maxTokens } = lowerLimits(listed?.get(id), configured.get(id));
    if (!contextWindow || contextWindow < 2 || !maxTokens) {
      if (id === modelId) throw proxyLimitsError('The configured model has no usable proxy token limits. Set MANOLO_MODEL_PROXY_LIMITS or expose the model limits in the proxy catalog.');
      continue;
    }
    catalogModels.push({
      id, name: id, provider, baseUrl: url.href, api: 'openai-completions',
      input: textOnly.has(id) ? ['text'] : ['text', 'image'], reasoning: true, contextWindow, maxTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      compat: {
        supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: true,
        // The OpenCode Go plugin passes Chat Completions bodies through. Its DeepSeek route expects max_tokens.
        ...(id.startsWith('opencode-go/') && { maxTokensField: 'max_tokens' }),
      },
    });
  }
  if (thinkingLevel && !getSupportedThinkingLevels(catalogModels[0]).includes(thinkingLevel)) throw new Error('Unsupported proxy thinking level');
  // Reuse only the Chat Completions transport, never OpenRouter's URL, catalog or OAuth resolver.
  const { openrouterProvider } = await import('@earendil-works/pi-ai/providers/openrouter');
  const transport = openrouterProvider();
  const stream = (simple, model, transcript, opts) => {
    const inputTokens = estimateContextTokens(transcript).tokens;
    // Pi's transport floors its request at one output token, even when no room is left. Report a standard overflow
    // instead of sending an impossible request, so Pi Durable can use its normal compact-and-retry path.
    if (inputTokens >= model.contextWindow) return proxyContextOverflow(model);
    const maxTokens = Math.min(model.maxTokens, positiveLimit(opts?.maxTokens) ?? model.maxTokens);
    const options = { ...opts, maxTokens,
      headers: { ...opts?.headers, 'user-agent': 'Manolo/1.0', ...(opts?.sessionId && { 'x-opencode-session': opts.sessionId }) },
    };
    // Pi's simple stream already estimates remaining context; the raw transport does not.
    return simple ? transport.streamSimple(model, transcript, options)
      : transport.stream(model, transcript, { ...options, maxTokens: clampMaxTokensToContext(model, transcript, maxTokens) });
  };
  const models = createModels();
  // A provider entering the catalog is where its stream is classified for Pi's retry decision (see model-retry.mjs): the
  // proxy's own upstream wording for a dropped stream is not one pi-ai recognizes, so an interruption a second attempt
  // would have answered failed the whole Task instead.
  models.setProvider(withRetryableInterruptions({
    id: provider, name: 'Model proxy', baseUrl: url.href,
    auth: { apiKey: { name: 'Model proxy key', resolve: async () => ({ auth: { apiKey }, source: credentialEnv }) } },
    getModels: () => catalogModels,
    stream: (model, transcript, options) => stream(false, model, transcript, options),
    streamSimple: (model, transcript, options) => stream(true, model, transcript, options),
  }));
  if ((await models.checkAuth(provider))?.type !== 'api_key') throw new Error('Model proxy key unavailable');
  return { models, model: { provider, modelId }, thinkingLevel, apiKey, credentialEnv,
    compactionModelOverrides: proxyCompactionOverrides(catalogModels) };
}

function schema(properties) {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
}
const idSchema = { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$' };
const textSchema = maxLength => ({ type: 'string', minLength: 1, maxLength });
const inboxSchema = schema({ to: idSchema, text: textSchema(4000) });
const draftSchema = schema({
  title: textSchema(120),
  widgets: { type: 'array', maxItems: 20, items: schema({ kind: { type: 'string', enum: ['heading', 'note'] }, text: textSchema(2000) }) },
});
function boundedText(value, limit) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= limit;
}
function hasFields(value, ...fields) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

async function readRelayJson(response) {
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new Error('unexpected relay response');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let json = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 64 * 1024) throw new Error('relay response too large');
      json += decoder.decode(value, { stream: true });
    }
    return JSON.parse(json + decoder.decode());
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

// File and shell tools for the worker's own workspace. The shell gets an allowlist of the worker's environment, so a
// new credential name cannot leak by default; `env` adds names the operator wants available. This is not a sandbox.
// The process can still read /proc/self/environ and run as the container's user.
export const DEFAULT_BASH_TIMEOUT_SECONDS = 1800;
export const BASH_ENV_NAMES = ['PATH', 'HOME', 'USER', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'TERM'];
export function installCodingTools(registry, { images, env = [], timeoutSeconds = DEFAULT_BASH_TIMEOUT_SECONDS }) {
  const names = new Set([...BASH_ENV_NAMES, ...env]);
  const visibleEnv = () => Object.fromEntries([...names].flatMap(name => {
    const value = process.env[name];
    return typeof value === 'string' ? [[name, value]] : [];
  }));
  const bash = createBashTool({ prepare(execution) { execution.env = visibleEnv(); execution.inheritEnv = false; } });
  // These are also callable from a `codemode` script, so a script can inspect or change the workspace between calls
  // to other tools. `callers` never widens the model's own set: 'model' is still there.
  const scriptable = tool => ({ ...tool, callers: [...new Set([...(tool.callers ?? ['model']), 'model', 'tools'])] });
  registry.install(defineExtension({
    name: 'coding-tools',
    tools: [scriptable(createReadTool({ images })), scriptable(createWriteTool()), scriptable(createEditTool()), scriptable(bash)],
    // A turn waits on a command with no timeout, so every call gets one even when the model omits it.
    wraps: [wrapTool(createBashTool(), tool => ({
      ...tool,
      execute: (args, api, context) => tool.execute({ ...args, timeout: args.timeout ?? timeoutSeconds }, api, context),
    }))],
  }));
}

// The runtime scope of one conversation's admissions, **per submission** (design §1, §4). It used to be a single
// conversation-wide `{turn, targets}`, which meant a follow-up submission overwrote the scope the turn still running was
// using - a later turn could widen or empty what an in-flight `runtime_exec` saw. The scope is now keyed by the Pi
// submission the admission created (`slots`), so an admission writes only its own entry and a tool call reads only its
// own: the entry a running turn was admitted with cannot be changed by anything admitted afterwards.
//
// `slots` rather than a document family, because a conversation's scopes are all read and written at admission, which is
// one commit: keeping them in one document makes the write atomic and lets the bound be enforced where the writes happen.
// A document stored by the previous shape has no `slots`, so every read finds nothing and execution fails closed - which
// is the right answer for a scope this worker cannot place in a submission.
export const RuntimeAccess = defineDoc({
  kind: 'manolo.runtime-access', scope: 'conversation', version: 1, initial: () => ({ slots: {} }), checkpointWhen: () => true,
});
// How many submissions' scopes one conversation keeps. The bound is a safety valve, not a cache policy, and dropping an
// entry costs an authority (a tool call refuses) rather than granting one - so it is never paid with a *live* turn.
export const MAX_RUNTIME_SCOPES = 8;

/**
 * The value an admission writes: its own submission's scope, with settled entries dropped past the bound.
 * `previous` is the stored document (or the commit's draft), so a caller cannot write a scope it did not read first.
 *
 * **Only a settled slot is ever evicted.** `live` is the set of submissions the turn service still holds - a run's placed
 * inputs - and an entry it names is a turn that may still call `runtime_exec`, so dropping one would deny a live turn its
 * authority. When the bound is reached and every slot is live, nothing is evicted and `undefined` is returned: the caller
 * must then admit the turn *without* a runtime scope, which is a refusal of this admission's authority rather than a
 * silent theft of somebody else's. Both outcomes fail closed; only one of them breaks work that is still running.
 *
 * An old-shape document (no `slots`) carries no scope any read can place in a submission, so admission starts from empty
 * and every existing turn fails closed until it is admitted again - which is the right answer for scope material this
 * worker cannot attribute.
 */
export function runtimeScopes(previous, { submission, turn, targets, live }) {
  const slots = { ...(previous?.slots ?? {}) };
  // A submission ID is unique, so re-writing one is a no-op rather than a refresh; deleting first keeps it counted once
  // and makes the entry the newest for eviction purposes.
  delete slots[submission];
  const entries = Object.entries(slots);
  const room = MAX_RUNTIME_SCOPES - 1;
  let kept = entries;
  if (entries.length > room) {
    // A caller that cannot say what is live makes every slot live: an unrecognised entry is not evidence that its turn is
    // finished, and confusing the two is how a running turn loses its runtime.
    const isLive = id => (Array.isArray(live) ? live.includes(id) : true);
    const evictable = new Set(entries.filter(([id]) => !isLive(id)).slice(0, entries.length - room).map(([id]) => id));
    kept = entries.filter(([id]) => !evictable.has(id));
    if (kept.length > room) return undefined;
  }
  return Object.fromEntries([...kept, [submission, { submission, turn, targets }]]);
}

/** The scope of one submission, or nothing when this document does not hold it. */
export function runtimeScopeOf(access, submission) {
  const entry = access?.slots?.[submission];
  return entry?.submission === submission ? entry : undefined;
}

// The in-pod runtime tool (design §4 "Runtime execution"). It calls the worker's device module in this process instead of
// its own listener: no HTTP hop, no second credential, and the admission token it presents is the one the worker stored
// when the relay admitted this very turn. What the tool can therefore never do is decide its own authority - the module
// re-derives the turn from this worker's store, verifies the stored token against that row, and refuses anything whose
// turn is no longer running.
//
// Which turn, though, is not the conversation's newest admission: it is the owner's submission of this tool call's own
// run. A conversation can hold a running turn and a queued follow-up at once, and reading "the latest scope" would hand
// the new turn's authority to the running one's tool call. So the lookup is the same shape the work-session and Task tools
// use: the run's single real placed input, resolved by identity (src/run-inputs.mjs) so a Task update steered into the run
// is ignored, bound to this tool task's own slot so a replay reads the same submission. Anything else - no slot for this
// task, two real inputs, an unplaced or unknown input, or an update-only run - resolves nothing and the call is refused.
async function runtimeScopeFor(api, context) {
  const live = await api.snapshot(LiveDoc, api.conversationId, context);
  if (!live?.tools?.some(slot => slot.taskId === api.taskId)) return undefined;
  // Submissions and their entries are table records, so they are read through the tool's serialized commit.
  const input = await api.commit(tx => placedUserInput(tx, api.conversationId, live?.run?.inputs), context);
  if (!input) return undefined;
  return runtimeScopeOf(await api.snapshot(RuntimeAccess, api.conversationId, context), input.id);
}

export function installRuntimeTools(registry, { execute }) {
  if (!execute) return;
  const exec = defineTool({
    name: 'runtime_exec', callers: ['model'], replay: 'unsafe',
    description: 'Run a shell command on a paired runtime listed in this turn’s instructions. Use ordinary bash for the pod. Relative cwd is resolved on the runtime under its home directory. Never retry an unknown outcome automatically.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['target', 'command'], properties: {
        target: { type: 'string', pattern: '^[a-z][a-z0-9-]{0,31}$' },
        command: textSchema(8000), cwd: textSchema(4096),
        timeoutSeconds: { type: 'integer', minimum: 1, maximum: 120 },
      },
    },
    async execute({ target, command, cwd, timeoutSeconds = 30 }, api, context) {
      const access = await runtimeScopeFor(api, context);
      if (!access?.turn || !Array.isArray(access.targets) || !access.targets.includes(target)) {
        throw new Error('This runtime is not available for this turn.');
      }
      const timeoutMs = timeoutSeconds * 1000;
      // The invocation keeps running after an abort: the command may already have reached the machine, and the receipt
      // that refuses a replay is taken before dispatch. The tool reports the loss, and says not to retry.
      const running = execute({ turn: access.turn, target, command, cwd, timeoutMs }).catch(() => ({ status: 'unknown' }));
      const signal = context.abortSignal;
      const aborted = signal && new Promise(resolve => {
        if (signal.aborted) resolve({ status: 'unknown' });
        else signal.addEventListener('abort', () => resolve({ status: 'unknown' }), { once: true });
      });
      const result = await (aborted ? Promise.race([running, aborted]) : running);
      // A gated worker says so, and says that nothing ran: this is a control an operator turned off, not an outcome nobody
      // can name, so it must never be reported as one (design §13.16).
      if (result?.status === 'disabled') throw new Error('Runtime execution is disabled on this worker (MANOLO_RUNTIME_EXEC); no command was run.');
      if (result?.status === 'replayed') throw new Error(`${target}: this command was already dispatched; do not retry automatically.`);
      if (result?.status === 'denied') throw new Error('Runtime request was denied before dispatch.');
      if (result?.status === 'unavailable') throw new Error(`${target} is offline or busy; command was not dispatched.`);
      if (result?.status !== 'completed' || typeof result.output !== 'string' || result.output.length > 8000 ||
          typeof result.timedOut !== 'boolean' || (result.exitCode !== null && !Number.isSafeInteger(result.exitCode))) {
        throw new Error(`${target}: command outcome unknown. Do not retry automatically.`);
      }
      const status = result.timedOut ? 'timed out after it may have run; do not retry automatically' : `exit status ${result.exitCode ?? 'unknown'}`;
      return {
        output: [{ type: 'text', text: `[${target}] ${status}\n${result.output}` }],
        isError: result.timedOut || result.exitCode !== 0,
      };
    },
  });
  registry.install(defineExtension({ name: 'manolo-runtimes', tools: [exec] }));
  return exec;
}

export function installRelayTools(registry, { relay, agentId, token }) {
  if (!relay) return;
  function relayTool(name, description, parameters, method, path, shape) {
    return defineTool({ name, description, parameters, replay: 'unsafe', async execute(args, api, context) {
      const body = shape(args);
      if (!body) throw new Error('Invalid tool arguments');
      const sessionId = (await api.snapshot(ProviderDoc, api.conversationId, context))?.sessionId;
      if (!sessionId) throw new Error('Missing relay call identity');
      const key = createHash('sha256').update(JSON.stringify([agentId, sessionId, api.taskId])).digest('hex');
      const timeout = AbortSignal.timeout(8_000);
      const signal = context.abortSignal ? AbortSignal.any([timeout, context.abortSignal]) : timeout;
      try {
        const response = await fetch(relay + path, {
          method, redirect: 'error', signal,
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'idempotency-key': key },
          body: JSON.stringify(body),
        });
        await readRelayJson(response);
      } catch {
        // A timeout, disconnect, or invalid receipt may happen after the relay committed the operation.
        throw new Error('Relay operation outcome unknown; do not retry automatically.');
      }
      // Do not send arbitrary remote response content to the model or persist it as a tool result.
      return { output: [{ type: 'text', text: 'Accepted by Manolo relay.' }] };
    } });
  }
  registry.install(defineExtension({
    name: 'manolo-relay',
    tools: [
      relayTool('send_inbox', 'Send a text message to a Manolo agent inbox. The relay decides which recipients are allowed.',
        inboxSchema, 'POST', '/v1/inbox', args => {
          if (hasFields(args, 'to', 'text') && typeof args.to === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(args.to) &&
              boundedText(args.text, 4000)) return { to: args.to, text: args.text };
        }),
    ],
  }));
}

export function installDashboardTool(registry, { agentId, dashboard }) {
  registry.install(defineExtension({
    name: 'manolo-dashboard',
    tools: [defineTool({
      name: 'write_dashboard_draft',
      description: 'Replace your local dashboard draft (does not publish). Use plain text only.',
      parameters: draftSchema,
      replay: 'unsafe', // Re-running a draft after an interruption could replace a newer human edit.
      execute(args) {
        const { draft } = dashboard.draft(agentId, args);
        return { output: [{ type: 'text', text: `Saved dashboard draft revision ${draft.revision}.` }] };
      },
    })],
  }));
}

// Profiles are named model/reasoning selections resolved against the models this worker can actually reach. A profile
// that names another provider, an unknown model, or an unsupported thinking level is not resolved, so it is not
// discoverable and a Task pinned to it is refused rather than silently downgraded.
export function resolveProfiles({ models, model, thinkingLevel, profiles = new Map() }) {
  const resolved = new Map();
  for (const profile of profiles.values()) {
    const provider = profile.provider ?? model.provider;
    const catalog = models.getModel(provider, profile.model);
    if (!catalog) continue;
    if (profile.thinkingLevel !== undefined && !getSupportedThinkingLevels(catalog).includes(profile.thinkingLevel)) continue;
    resolved.set(profile.id, {
      id: profile.id,
      description: profile.description,
      model: { provider, modelId: profile.model },
      thinkingLevel: profile.thinkingLevel,
    });
  }
  return resolved;
}
