import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { AgentDoc, AssistantEntry, configure, createRegistry, defineDoc, defineDocFamily, defineEntry, Harness, LiveDoc, UserEntry } from '@earendil-works/pi-durable';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { createNodePhotonImages } from '@earendil-works/pi-durable/images/node';
import { SqliteStorage } from '@earendil-works/pi-durable/storage/sqlite';
import { openNodeSqliteDatabase } from '@earendil-works/pi-durable/storage/sqlite/node';
import { createFitImagesExtension } from '@earendil-works/pi-durable/images/fit';
import { createWorkerModels, DEFAULT_BASH_TIMEOUT_SECONDS, installCodingTools, installDashboardTool, installRelayTools, installRuntimeTools, resolveProfiles, RuntimeAccess, runtimeScopes } from './worker-runtime.mjs';
import { installBrowserTools } from './browser-tools.mjs';
import { createMcp } from './mcp.mjs';
import { RemoteEnvError, WorkspaceTarget, createRemoteTargets, installWorkspaceTools, parseRemoteEnvs } from './remote-env.mjs';
import { McpConfigError } from './mcp-config.mjs';
import { RUNTIME_NAME, createWorkerDevice } from './worker-device.mjs';
import { installWorkSessions, WORK_PARENT_RULES } from './work-sessions.mjs';
import { installTasks, TASK_WAIT_EXTENSION, TaskWorkspace } from './task-tools.mjs';
import { installToolGuard } from './tool-guard.mjs';
import { installRtkRewrite } from './rtk-rewrite.mjs';
import { ConversationContext, installConversationContext } from './conversation-context-extension.mjs';
import { readConversationContextConfig } from './conversation-context.mjs';
import { PromptEvidence, installPromptEvidence } from './prompt-evidence.mjs';
import { PROMPT_EVIDENCE_VIEW_REASON, attachPromptEvaluation, promptEvidenceUnavailable, promptEvidenceView } from './prompt-evidence-view.mjs';
import { createEvaluationLookup } from './eval-evidence.mjs';
import {
  WORKER_RULES, conversationInstructions, roomInstructions, shellInstructions, turnGuidance,
} from './prompt-composition.mjs';
import { bindMemini, installMemini, MEMINI_EXTENSION } from './memini.mjs';
import { createMeminiClient, readMeminiConfig } from './memini-client.mjs';
import { createSubscriptionUsage } from './subscription-usage.mjs';
import { BLUEPRINT_ID } from './work-blueprints.mjs';
import { BLUEPRINT_WIRE_LIMIT } from './blueprint-store.mjs';
import { openBlueprintSource } from './blueprint-source.mjs';
import { openTaskGit } from './task-git.mjs';
import { discoverSkills, readCapabilities, skillSection } from './capabilities.mjs';
import { GLOBAL_CONTEXT_WIRE_LIMIT, openGlobalContext } from './global-context.mjs';
import { normalizeRoomInstructions } from './telegram-room.mjs';
import {
  createDocumentStore, MAX_DOCUMENT_BASE64, MAX_DOCUMENT_BYTES, parseDocumentName, sniffDocumentExtension,
  validDocumentData,
} from './telegram-document.mjs';
import { ADMISSION_HEADER, APPROVAL_HEADER, OWNER_HEADER, createAdmission } from './authority.mjs';
import { inboxDecisionDigest, normalizeRespondPayload } from './inbox-decision.mjs';
import { isBrowserOwner, isPrincipal } from './principal.mjs';
import { createDashboard, dashboardApprovalDigest, dashboardConfirmation } from './dashboard.mjs';
import { COMPONENT, healthz } from './protocol.mjs';
import { hasBody, matchingContentType, ownFields, parseUtf8Json, readBoundedBody } from './http-body.mjs';
import { openTurnStore, promptImages } from './turn-store.mjs';
import { openInboxStore } from './inbox-store.mjs';
import { createInboxDrainer } from './inbox-drain.mjs';
import { openTaskStore } from './task-store.mjs';
import { createPrivatePlanAuthority, createPrivatePlanPolicy, readPrivatePlanGrant } from './private-plan-policy.mjs';
import { PLAN_EXTENSION, conversationPlanExtension, conversationOfferId } from './conversation-plan.mjs';
import { planFilingDigest } from './plan-declaration.mjs';
import { parsePlanDecision } from './plan-offer-view.mjs';
import { readSharedPlanGrant, fileSharedBatch } from './shared-plan.mjs';
import { readDispatchGrant, openBoardDispatch } from './board-dispatch.mjs';
import { createTaskLoop } from './task-loop.mjs';
import { clearBoardProjection, openBoardProjection, readBoardConfig } from './board-projection.mjs';
import { quickBranches } from './quick-branch.mjs';
import { branchActivity } from './branch-trace.mjs';
import { createOwnerWorkspace, parseTaskListQuery } from './owner-workspace.mjs';
import { ownerWorkspaceRoute } from './owner-workspace-contract.mjs';
import { WORKER_EVENTS_PATH, STREAM_HEARTBEAT_MS, STREAM_ROTATE_MS, STREAM_REFUSED_RETRY_AFTER, STREAM_REFUSED_STATUS, mintEpoch } from './workspace-events-contract.mjs';
import { createWorkerEvents } from './workspace-events-worker.mjs';
import { createRevisionFeed, openRevisions } from './workspace-revisions.mjs';
import { WORKER_WORKSPACE_TOPICS } from './worker-workspace-topics.mjs';
import { connectWorkerUpdate } from './worker-update-control.mjs';
import { workspacePublicKey, WORKSPACE_PATH } from './workspace-release.mjs';
import { openWorkspaceSelection } from './workspace-artifact.mjs';
import { selectNotices, stampCarried } from './task-notices.mjs';
import {
  taskUpdateContent, taskUpdateDestination, taskUpdateEntry, taskUpdateOutcome, taskUpdateRequestId,
} from './task-update.mjs';
import { liveStream, toolActivity } from './live-tool-activity.mjs';
import { clip, toolTranscript } from './tool-transcript.mjs';
import { conversationUsage, modelLabel, stepUsage, totalUsage } from './model-usage.mjs';
import { GENERATION_RETRY_POLICY } from './model-retry.mjs';

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_OWNERS = 64;
const TURN_PATH = /^\/v1\/turns\/([A-Za-z0-9_-]{1,128})$/;
const TURN_LIVE_PATH = /^\/v1\/turns\/([A-Za-z0-9_-]{1,128})\/live$/;
const PLAN_PREVIEW_PATH = /^\/v1\/turns\/([A-Za-z0-9_-]{1,128})\/plan-preview$/;
const PLAN_OFFERS_PATH = /^\/v1\/turns\/([A-Za-z0-9_-]{1,128})\/plan-offers$/;
const PLAN_OFFER_PATH = /^\/v1\/turns\/([A-Za-z0-9_-]{1,128})\/plan-offers\/([A-Za-z0-9_-]{1,128})(\/decision)?$/;
const TURN_USAGE_PATH = /^\/v1\/turns\/([A-Za-z0-9_-]{1,128})\/usage$/;
const TURN_IMAGE_PATH = /^\/v1\/turns\/([A-Za-z0-9_-]{1,128})\/images\/(0|[1-9][0-9]{0,2})$/;
// The scope of one relay-scoped turn key. It is answered by the key alone because the key *is* the question: the relay
// needs to know whose turn a Task or an Inbox question belongs to, and only this store holds that mapping.
const TURN_SCOPE_PATH = /^\/v1\/turns\/([0-9a-f]{64})\/scope$/;
// Inbox questions live in this pod (design §2, §9/S1). The two client-facing routes are the owner-scoped list and the
// owner-scoped answer; the third is the tool-call direction, which stays a call inside the turn and is addressed here by
// the relay that resolved which owner the parent turn belongs to.
const INBOX_PATH = '/v1/inbox';
const INBOX_ASK_PATH = '/v1/inbox/question';
const INBOX_RESPOND_PATH = /^\/v1\/inbox\/([0-9a-f]{64})\/respond$/;
const STORED_TURN_KEY = /^[0-9a-f]{64}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_INBOX_ANSWER = 4000;

const CONVERSATIONS_PATH = '/v1/conversations';
// The sidebar's counts: one owner-scoped aggregate over the two stores this pod owns, so the workspace never derives a
// total from a list page it also shows (both of those are bounded). The delegated owner API answers the same aggregate
// under `/v1/owner-workspace/counts`; `/v1/workspace/counts` stays as the route the relay already forwards.
const COUNTS_PATH = '/v1/workspace/counts';
// The relay's Conversations browser reads message bodies from the turn store it cannot reach, one batch of client-visible
// IDs at a time, under the transport principal its own routing row names. It is a read of this owner's rows and nothing
// else: the scope is the asserted owner and this agent, and an ID this owner does not have answers nothing.
const TURN_ENTRIES_PATH = '/v1/turn-entries';
const MAX_TURN_ENTRY_BATCH = 100;
const SESSIONS_PATH = '/v1/sessions';
const SESSION_PATH = /^\/v1\/sessions\/([A-Za-z0-9_-]{1,128})$/;
const WORK_PATH = /^\/v1\/work-sessions\/([A-Za-z0-9_-]{1,128})(?:\/([0-9a-f]{64}))?$/;
// The six owner routes the relay proxies for the browser, and nothing else: the write surface the relay used to call and
// the protocol probe it used to negotiate are gone with the wire (design §9, §10). `POST /v1/tasks` (create) is the
// orchestrator tool's own path inside this process, so it has no route at all.
const TASK_COLLECTION = '/v1/tasks';
const TASK_EVENTS_PATH = '/v1/tasks/events';
const TASK_INBOX_PATH = '/v1/tasks/inbox';
// A Task's owner routes: the Task itself, its cancel, its release-hold, and the answer to one of its Inbox items. An item's title is read in
// the Inbox list and its body through the delegated owner API, so there is no per-item payload route here.
const TASK_OWNER_PATH = /^\/v1\/tasks\/([0-9a-f]{32})(?:\/(cancel|release-hold|inbox\/([0-9a-f]{32})\/respond))?$/;
// The History filter vocabulary lives with the delegated owner API's parser (`src/owner-workspace.mjs`) now that both
// routes accept the same query, so nothing here restates it.
const MAX_TASK_INPUT = 4000;
// The relay owns Inbox continuation IDs: it mints one for the answer that continues a blocked turn. A browser cannot name
// one, and the worker refuses the ID unless the admission says it is that mint.
const CONTINUATION_ID = /^inbox-answer-[0-9a-f]{64}$/;
const MAX_PRIVATE_BODY_BYTES = 32 * 1024;
const MAX_TASK_BODY_BYTES = 64 * 1024;
const MAX_BODY_BYTES = 38 * 1024; // Includes JSON-escaped text and room instructions.
// A pasted image rides in the same body as the text it was pasted into: at most the turn store's per-turn bytes, encoded
// as base64 plus the JSON around it. That envelope is the only reason a turn admission may exceed `MAX_BODY_BYTES`.
const MAX_TURN_IMAGE_BYTES = 12_000_000;
// A Telegram document rides the same way, but its bytes are written to the workspace rather than kept in the turn store, so
// its allowance is the document bound's own base64 plus the JSON around it.
const MAX_TURN_DOCUMENT_BYTES = MAX_DOCUMENT_BASE64 + 64 * 1024;
const MAX_TURN_BODY_BYTES = MAX_BODY_BYTES + Math.max(MAX_TURN_IMAGE_BYTES, MAX_TURN_DOCUMENT_BYTES);
const MAX_INSTRUCTION_UNITS = 4000;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const PENDING = { status: 'pending' };
const FAILED = { status: 'failed' };
const MAX_TURN_ENTRIES = 200;
// How many settled turns one history read may ask Pi for a token ledger about. Ordinary turns are captured when they
// settle, so this only bounds the rows recorded before `turns.usage` existed and any row whose ledger read failed; the
// rest are picked up by a later load rather than turning one list read into thirty ledger reads.
const MAX_USAGE_BACKFILL = 10;
const digest = value => createHash('sha256').update(value).digest();
// The relay's turn-key derivation (`key(...)` in `src/relay-config.mjs`), kept identical because both processes must name
// the same turn: `sha256(JSON.stringify(parts))`. `turn-store.mjs` derives its stored key the same way.
const webKey = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const Identity = defineDoc({ kind: 'manolo.identity', scope: 'session', version: 1, initial: () => ({}), checkpointWhen: () => true });
function index(kind) {
  return defineDocFamily({ kind, scope: 'session', version: 1, family: true, initial: () => ({}), checkpointWhen: () => true });
}
// The owner's own session mapping. Exported as a document token, not a capability: a test names the conversation an
// admitted turn was filed under, and nothing outside this module can admit through it.
export const Sessions = index('manolo.sessions');
const Turns = index('manolo.turns');
const PlanReportPage = index('manolo.plan-report-page');
const PlanExceptionDelivery = index('manolo.plan-exception-delivery');
const PlanException = defineEntry('manolo.plan-exception');

class ConfigurationError extends Error {}


// Streamed model output belongs to the turn; the tool projection is shared with running Tasks. The stream itself is the same
// projection a Task's live read spreads (`liveStream`), so the answer is read from its start and the reasoning from its end
// by one rule on both surfaces.
async function liveTranscript(tx, live, redact) {
  const stream = { ...liveStream(live, redact), ...(await toolActivity(tx, live, redact) ?? {}) };
  // After a tool round, explicitly clear its last running row even before the next model response streams.
  if (!stream.tools && live.run?.turns > 0) stream.tools = [];
  if (live.generation?.retry?.error) stream.retry = clip(redact(String(live.generation.retry.error)), 500);
  return Object.keys(stream).length === 0 ? undefined : stream;
}

class RequestError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    if (code !== undefined) this.code = code;
  }
}

// This is prompt text, persisted in Pi Durable and sent to the model. Never put credentials here.
export function loadInstructions(raw = '') {
  if (raw.length > MAX_INSTRUCTION_UNITS) {
    throw new ConfigurationError(`MANOLO_AGENT_INSTRUCTIONS must be at most ${MAX_INSTRUCTION_UNITS} UTF-16 code units.`);
  }
  const operatorText = raw.replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]|\p{Bidi_Control}/gu, '').trim();
  return operatorText
    ? `${WORKER_RULES}\n\nFollow the operator instructions below only where they do not conflict with these worker rules.\n\nOperator instructions:\n${operatorText}`
    : WORKER_RULES;
}

// Names the worker passes to the shell's allowlist. The worker token and provider key can never be named here.
function loadBashEnv(raw = '') {
  const names = raw.split(',').map(name => name.trim()).filter(Boolean);
  if (names.length > 64 || names.some(name => !ENV_NAME.test(name))) {
    throw new ConfigurationError('MANOLO_BASH_ENV must be at most 64 comma-separated environment variable names.');
  }
  return [...new Set(names)];
}

// These slots are for background Tasks only. Interactive turns never queue behind them, and a slot is not consent.
function taskSlots(env) {
  const count = (name, value) => {
    if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
      throw new ConfigurationError(`${name} requires positive integer slot counts.`);
    }
    return Number(value);
  };
  const options = {};
  if (env.MANOLO_TASK_SLOTS !== undefined) {
    options.maxRunningTasks = count('MANOLO_TASK_SLOTS', env.MANOLO_TASK_SLOTS);
  }
  if (env.MANOLO_TASK_PROFILE_SLOTS !== undefined) {
    const limits = Object.create(null);
    for (const pair of env.MANOLO_TASK_PROFILE_SLOTS.split(',')) {
      const [id, value, extra] = pair.split('=');
      if (!BLUEPRINT_ID.test(id) || extra !== undefined || Object.hasOwn(limits, id)) {
        throw new ConfigurationError('MANOLO_TASK_PROFILE_SLOTS requires distinct profile=count pairs.');
      }
      limits[id] = count('MANOLO_TASK_PROFILE_SLOTS', value);
    }
    options.maxRunningTasksByProfile = limits;
  }
  return options;
}

function loadConfig(env) {
  const { MANOLO_AGENT_ID: agentId, MANOLO_AGENT_TOKEN: token, MANOLO_DATA_DIR: dataDir } = env;
  if (!agentId || !ID.test(agentId)) throw new ConfigurationError('Set a valid MANOLO_AGENT_ID.');
  if (!token || !/^[!-~]{1,256}$/.test(token)) throw new ConfigurationError('Set a MANOLO_AGENT_TOKEN (printable ASCII, no spaces).');
  if (!dataDir) throw new ConfigurationError('Set MANOLO_DATA_DIR.');
  const mode = env.MANOLO_MODE ?? 'live';
  if (mode !== 'fixture' && mode !== 'live') throw new ConfigurationError('MANOLO_MODE must be live or fixture.');
  const rawPort = env.PORT ?? '8081';
  const port = Number(rawPort);
  if (!/^\d{1,5}$/.test(rawPort) || port > 65535) throw new ConfigurationError('Set a valid PORT.');
  let relay;
  if (env.MANOLO_RELAY_URL) {
    const url = URL.parse(env.MANOLO_RELAY_URL);
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
      throw new ConfigurationError('MANOLO_RELAY_URL must be an HTTP(S) origin.');
    }
    if (mode === 'live' || env.MANOLO_FIXTURE_TOOLS === '1') {
      if (mode === 'fixture' && !['127.0.0.1', '[::1]'].includes(url.hostname)) {
        throw new ConfigurationError('Fixture tools require a loopback MANOLO_RELAY_URL.');
      }
      relay = url.origin;
    }
  }
  const rawDelay = mode === 'fixture' ? (env.MANOLO_FIXTURE_DELAY_MS ?? '0') : '0';
  const fixtureDelay = Number(rawDelay);
  if (!/^\d{1,5}$/.test(rawDelay) || fixtureDelay > 60_000) throw new ConfigurationError('Invalid MANOLO_FIXTURE_DELAY_MS.');
  const rawTimeout = env.MANOLO_BASH_TIMEOUT_SECONDS ?? String(DEFAULT_BASH_TIMEOUT_SECONDS);
  const timeoutSeconds = Number(rawTimeout);
  if (!/^\d{1,5}$/.test(rawTimeout) || timeoutSeconds < 1 || timeoutSeconds > 86_400) {
    throw new ConfigurationError('MANOLO_BASH_TIMEOUT_SECONDS must be an integer from 1 to 86400.');
  }
  const instructions = loadInstructions(env.MANOLO_AGENT_INSTRUCTIONS);
  // The Device API and the runtime surface are the agent's own now (design §2, §9/S1). A worker without device config
  // serves no Device API, which is the fail-closed default; a worker that is not the configured runtime agent serves no
  // runtime routes, so the relay's own `MANOLO_RUNTIME_AGENT` keeps deciding which agent hosts paired machines.
  const device = loadDeviceConfig(env.MANOLO_DEVICE_CONFIG);
  const runtimeAgent = env.MANOLO_RUNTIME_AGENT;
  if (runtimeAgent !== undefined && !ID.test(runtimeAgent)) {
    throw new ConfigurationError('MANOLO_RUNTIME_AGENT must be the agent id that hosts runtime execution.');
  }
  // The gate on *command execution* (design §13.16). It stays **off by default**: the operator's switch is unchanged, and
  // what remains before enabling it is a decision about deployment, not a known hole. S1b closed all three of the reasons
  // S1 gave for the gate, each with its own test: pairing success is now the relay's own approved claim rather than a
  // worker's answer (`src/relay-proxy.mjs`); an execution spends only the admission token stored with the turn it was
  // admitted under, never one minted later (`src/worker-device.mjs`); and liveness is the turn service's authoritative
  // submission state, not this worker's projection. Enrolment, polling, the inventory and revocation are not gated.
  const rawExec = env.MANOLO_RUNTIME_EXEC ?? 'off';
  if (rawExec !== 'on' && rawExec !== 'off') {
    throw new ConfigurationError('MANOLO_RUNTIME_EXEC must be on or off.');
  }
  // A device turn and an unattended paired machine are different authorities and must not share a channel: the relay
  // refuses the same combination, and a worker that was handed it refuses to start rather than serving both.
  if (runtimeAgent === agentId &&
      Object.values(device?.grants ?? {}).some(grant => Array.isArray(grant?.[agentId]) && grant[agentId].includes('submit'))) {
    throw new ConfigurationError('A runtime agent cannot accept Device API submissions.');
  }
  // How often this worker drains committed-but-unadmitted Inbox continuations. It is a local policy, not a wire
  // contract, so it is configurable: `0` keeps the tick out of the way and leaves the startup drain as the only one, which
  // is what a test needs to hold an intent across a restart.
  const rawDrain = env.MANOLO_INBOX_DRAIN_MS ?? '1000';
  const inboxDrainMs = Number(rawDrain);
  if (!/^\d{1,6}$/.test(rawDrain) || inboxDrainMs > 600_000) throw new ConfigurationError('Invalid MANOLO_INBOX_DRAIN_MS.');
  // How often the Task scheduler looks at its own ledger. A local policy like the drain's: a short interval is what makes a
  // queued Task start promptly, and a test that drives the passes by hand sets it to zero.
  const rawTaskTick = env.MANOLO_TASK_TICK_MS ?? '500';
  const taskTickMs = Number(rawTaskTick);
  if (!/^\d{1,6}$/.test(rawTaskTick) || taskTickMs > 600_000) throw new ConfigurationError('Invalid MANOLO_TASK_TICK_MS.');
  // How often the Board projection drains its outbox. A local pace beside the Task tick's: `0` runs no drain timer, which is
  // what a test sets to drive the passes by hand. It is parsed whether or not the projection is enabled, so a typo is a
  // configuration fact rather than something an operator discovers on the day they switch the mirror on.
  const rawBoardTick = env.MANOLO_BOARD_TASK_TICK_MS ?? '2000';
  const boardTickMs = Number(rawBoardTick);
  if (!/^\d{1,6}$/.test(rawBoardTick) || boardTickMs > 600_000) throw new ConfigurationError('Invalid MANOLO_BOARD_TASK_TICK_MS.');
  const codingTools = env.MANOLO_CODING_TOOLS ?? '1';
  if (codingTools !== '0' && codingTools !== '1') throw new ConfigurationError('MANOLO_CODING_TOOLS must be 0 or 1.');
  const codemode = env.MANOLO_CODEMODE ?? '0';
  if (codemode !== '0' && codemode !== '1') throw new ConfigurationError('MANOLO_CODEMODE must be 0 or 1.');
  const owners = loadOwners(env.MANOLO_OWNERS);
  const quickOwner = env.MANOLO_QUICK_BRANCH_OWNER;
  if (quickOwner !== undefined && (!owners.has(quickOwner) || !isBrowserOwner(quickOwner) || !env.MANOLO_TASK_SLOTS)) {
    throw new ConfigurationError('MANOLO_QUICK_BRANCH_OWNER requires a configured browser owner and MANOLO_TASK_SLOTS.');
  }
  let planGrant;
  try { planGrant = readPrivatePlanGrant(env.MANOLO_PRIVATE_PLAN_GRANT, { owners, agent: agentId }); }
  catch { throw new ConfigurationError('MANOLO_PRIVATE_PLAN_GRANT is invalid.'); }
  // The Board projection (off by default) is a one-way mirror of one owner's Task lifecycle. Its token is a write-only
  // credential, and its owner is one exact principal: the deployment chooses a scope rather than a list, which is what keeps
  // this pod from exporting work that belongs to somebody else.
  let board;
  try { board = readBoardConfig(env); } catch (error) { throw new ConfigurationError(error.message); }
  if (board !== undefined && !owners.has(board.owner)) {
    throw new ConfigurationError('MANOLO_BOARD_TASK_OWNER must name an owner in MANOLO_OWNERS.');
  }
  // The Conversation context cut's marks. A bad value is a configuration fact, so the worker refuses to start instead of
  // silently keeping a policy nobody asked for.
  let contextPrune;
  try { contextPrune = readConversationContextConfig(env); }
  catch (error) { throw new ConfigurationError(error.message); }
  const admission = loadAdmission(env.MANOLO_ADMISSION_PUBLIC_KEYS);
  let dispatchGrant;
  try {
    dispatchGrant = readDispatchGrant(env, { owners, agent: agentId });
    if (dispatchGrant && (!env.MANOLO_TASK_SLOTS || board?.owner === dispatchGrant.owner
      || (dispatchGrant.assignments && (!taskTickMs || taskTickMs > 5000)))) {
      throw new Error();
    }
  } catch { throw new ConfigurationError('Invalid MANOLO_BOARD_DISPATCH: require bounded slots, no same-owner mirror and a 1–5000 ms tick for joined mode.'); }
  let sharedPlan;
  try {
    sharedPlan = readSharedPlanGrant(env, planGrant, dispatchGrant, board);
    if (sharedPlan && (!taskTickMs || taskTickMs > 5000)) throw new Error();
  }
  catch { throw new ConfigurationError('Invalid shared plan configuration.'); }
  let planAuthority;
  try {
    planAuthority = planGrant && createPrivatePlanAuthority({
      owner: planGrant.owner, agent: agentId, planAgent: planGrant.planAgent, admission,
    });
  } catch { throw new ConfigurationError('MANOLO_PRIVATE_PLAN_GRANT is invalid.'); }
  let publicUrl;
  if (env.MANOLO_PUBLIC_URL) {
    const url = URL.parse(env.MANOLO_PUBLIC_URL);
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
        (url.pathname !== '/' && url.pathname !== '')) {
      throw new ConfigurationError('MANOLO_PUBLIC_URL must be an HTTP(S) origin.');
    }
    publicUrl = url.origin;
  }
  let remoteTargets;
  try {
    remoteTargets = parseRemoteEnvs(env.MANOLO_REMOTE_ENVS, env);
  } catch (failure) {
    throw new ConfigurationError(failure instanceof RemoteEnvError ? failure.message : 'MANOLO_REMOTE_ENVS is invalid.');
  }
  const browserCdp = env.MANOLO_BROWSER_CDP || undefined;
  if (browserCdp) {
    let url;
    try { url = new URL(browserCdp); } catch { throw new ConfigurationError('MANOLO_BROWSER_CDP must be a loopback http origin.'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
        (url.pathname !== '/' && url.pathname !== '') || !['127.0.0.1', '[::1]', '::1', 'localhost'].includes(url.hostname)) {
      throw new ConfigurationError('MANOLO_BROWSER_CDP must be a loopback http origin.');
    }
  }
  const evalEvidencePath = typeof env.MANOLO_EVAL_EVIDENCE_PATH === 'string' && env.MANOLO_EVAL_EVIDENCE_PATH.trim().length > 0
    ? env.MANOLO_EVAL_EVIDENCE_PATH.trim()
    : undefined;
  return {
    agentId, token, dataDir, mode, relay, fixtureDelay, instructions, codingTools: codingTools === '1', host: env.HOST ?? '127.0.0.1', port,
    workspaceDir: join(dataDir, 'workspace'), bashEnv: loadBashEnv(env.MANOLO_BASH_ENV), timeoutSeconds, browserCdp, publicUrl,
    codemode: codemode === '1', remoteTargets, owners, admission, device, runtimeAgent, inboxDrainMs, taskTickMs,
    runtimeExec: rawExec === 'on', contextPrune, board, boardTickMs, planGrant, planAuthority, dispatchGrant, sharedPlan,
    quickOwner, taskSlots: taskSlots(env), evalEvidencePath,
  };
}

// The principals this agent may act for, configured by the operator: browser owners, and the `device:`/`telegram:`/
// `discord:` principals the relay asserts for a paired device and a messaging turn (`src/principal.mjs`). A worker serves
// one agent, so this is the whole owner set for every request it receives; an empty set admits nobody, which is the
// fail-closed default when unset.
function loadOwners(raw = '') {
  const names = raw.split(',').map(name => name.trim()).filter(Boolean);
  if (names.length > MAX_OWNERS || names.some(name => !isPrincipal(name))) {
    throw new ConfigurationError(`MANOLO_OWNERS must be at most ${MAX_OWNERS} comma-separated owner principals.`);
  }
  return new Set(names);
}

// Owner authority is minted by the relay and verified here, so the worker needs the published key set and nothing that
// could sign. Device config is operator config for the same reason: which subject may do which action to this agent is
// this pod's own ceiling, above the relay ingress's. The issuer's JWKS and the audience in the same file are the relay's -
// a device credential is verified there, and what reaches this process is the assertion it minted.
function loadDeviceConfig(raw) {
  if (raw === undefined || raw.trim() === '') return undefined;
  try {
    const config = JSON.parse(readFileSync(raw, 'utf8'));
    if (config === null || typeof config !== 'object' || Array.isArray(config)) throw new TypeError('not an object');
    return config;
  } catch {
    throw new ConfigurationError('MANOLO_DEVICE_CONFIG must be a readable JSON device configuration.');
  }
}

// Workers hold only the public half: the relay is the exclusive minter, and a worker that could sign would be able to
// admit any owner it liked. The keys are configured as a JSON object keyed by kid so a planned rotation can overlap.
function loadAdmission(raw) {
  if (raw === undefined || raw.trim() === '') {
    throw new ConfigurationError('Set MANOLO_ADMISSION_PUBLIC_KEYS to the relay admission public keys.');
  }
  let publicKeys;
  try {
    publicKeys = JSON.parse(raw);
  } catch {
    throw new ConfigurationError('MANOLO_ADMISSION_PUBLIC_KEYS must be a JSON object of kid to public key.');
  }
  if (publicKeys === null || typeof publicKeys !== 'object' || Array.isArray(publicKeys)) {
    throw new ConfigurationError('MANOLO_ADMISSION_PUBLIC_KEYS must be a JSON object of kid to public key.');
  }
  try {
    // Construction is the configuration check: an empty set, a bad kid, a non-Ed25519 key or private material throws
    // here instead of turning into a verifier that accepts nothing or, worse, one built from the relay's signing key.
    return createAdmission({ publicKeys });
  } catch (error) {
    throw new ConfigurationError(`MANOLO_ADMISSION_PUBLIC_KEYS is not a usable Ed25519 key set: ${error.message}`);
  }
}

// A transaction on a separate database holds an OS-backed SQLite writer lock for the lifetime of this process.
// Never unlink the lock file: after SIGKILL the OS releases the lock on that same file for the next process.
function lockWriter(dataDir) {
  const db = new DatabaseSync(join(dataDir, 'writer-lock.sqlite'), { timeout: 0 });
  try {
    db.exec('BEGIN EXCLUSIVE');
    return db;
  } catch (error) {
    db.close();
    if (error.errcode === 5) throw new ConfigurationError('MANOLO_DATA_DIR already has a writer.');
    throw error;
  }
}

function redactSecrets(secrets) {
  // Tool arguments and results may be embedded as JSON strings. Redact before clipping either representation.
  const patterns = [...new Set(secrets.flatMap(secret => [secret, JSON.stringify(secret).slice(1, -1)]))];
  const pattern = new RegExp(patterns.sort((a, b) => b.length - a.length).map(RegExp.escape).join('|'), 'g');
  return text => text.replace(pattern, '[redacted]');
}

export function turnService(harness, model, thinkingLevel, instructions, redact, runtimeExec, workExtension, taskExtension, readSkillSection, conversationSelection, models, subscriptionGuidance, attachments, contextPrune, memini, evaluationFor, proposals) {
  // A stored turn key alone does not establish placement. Match the user entry and its exact Pi
  // submission, including after the originating turn has finished. Never substitute the latest turn.
  async function placedInput(tx, id, turn) {
    if (!turn?.submissionId || !turn.conversationId || turn.workSessions !== true || turn.isRoom !== false) return;
    const input = await tx.submission(turn.submissionId);
    if (input?.id !== turn.submissionId || input.type !== 'input' || input.requestId !== id
        || input.conversationId !== turn.conversationId || input.entry === undefined
        || !['placed', 'done'].includes(input.status)) return;
    const entry = await tx.entry(UserEntry, input.entry);
    if (entry?.id === input.entry && entry.conversationId === turn.conversationId && UserEntry.is(entry)) return input;
  }

  async function status(id, turn) {
    const submission = await harness.commit(async tx => {
      const result = await tx.submission(turn.submissionId);
      if (!result || result.type !== 'input' || result.requestId !== id || result.conversationId !== turn.conversationId) {
        throw new Error('Turn mapping does not match submission');
      }
      if (result.status === 'done') return { state: 'done', entry: result.entry, answer: result.answer };
      if (result.status === 'unanswered') return { state: 'failed' };
      const live = await tx.doc(LiveDoc, turn.conversationId);
      const stream = live.run?.inputs.includes(turn.submissionId) ? await liveTranscript(tx, live, redact) : undefined;
      return { state: 'pending', stream };
    }, context);
    if (submission.state === 'failed') return FAILED;
    if (submission.state === 'pending') {
      return submission.stream === undefined ? PENDING : { status: 'pending', live: submission.stream };
    }
    // Both IDs above describe a settled submission. This lookup only reads its immutable transcript range,
    // so a concurrent admission to the conversation cannot change which answer this turn returns.
    const conversation = await harness.conversation(turn.conversationId, context);
    if (!conversation) throw new Error('Session mapping does not match conversation');
    const page = await conversation.entries({
      minEntryId: submission.entry, maxEntryId: submission.answer, order: 'ascending',
    }, MAX_TURN_ENTRIES, undefined, context);
    let entry = page.items.find(item => item.id === submission.answer);
    if (!AssistantEntry.is(entry)) {
      // A turn with more entries than one page still answers; read the answer directly, losing only extra tool rows.
      entry = await harness.commit(async tx => {
        const found = await tx.entry(AssistantEntry, submission.answer);
        return found?.conversationId === turn.conversationId ? found : undefined;
      }, context);
    }
    const answer = entry?.model?.[0];
    if (!AssistantEntry.is(entry) || answer?.role !== 'assistant') {
      throw new Error('Turn answer does not match submission');
    }
    const text = answer.content.filter(block => block.type === 'text').map(block => block.text).join('');
    const tools = toolTranscript(page.items, redact);
    return { status: 'done', text: redact(text), ...(tools.length > 0 && { tools }) };
  }

  function matchInput(turn, sessionId, text, isRoom) {
    // Retries keep their original private/room boundary and authority.
    if (turn.sessionId !== sessionId || turn.text !== text || (turn.isRoom === true) !== isRoom) {
      throw new RequestError(409, 'turn ID already used');
    }
  }

  return {
    async branchTurn(scope, key) {
      const session = await harness.snapshot(Sessions, scope, context);
      if (session?.isRoom !== false || session.workSessions !== true) return;
      const turn = await harness.snapshot(Turns, key, context);
      if (turn?.submissionId && turn.sessionId === scope && turn.conversationId === session.conversationId) return turn;
    },
    async branches(scope, options) {
      const session = await harness.snapshot(Sessions, scope, context);
      // A grant must name this exact owner+agent web scope, never a browser-supplied identity or the pilot's reader.
      const origin = session?.isRoom === false && session.workSessions === true && session.conversationId
        ? { id: session.conversationId, quickScope: options.quickScope } : undefined;
      return branchActivity(harness, origin, scope, redact, options);
    },
    async settings(sessionId) {
      const { selection, profiles } = await conversationSelection();
      const session = await harness.snapshot(Sessions, sessionId, context);
      const profile = session?.modelProfile ?? null;
      const selected = profile === null ? selection ?? { model, thinkingLevel } : profiles.get(profile);
      const describe = ({ model, thinkingLevel }) => ({ model: redact(modelLabel(model)), ...(thinkingLevel && { thinkingLevel }) });
      const conversation = session?.conversationId && await harness.conversation(session.conversationId, context);
      // The cut follows the model the conversation actually pinned, not the one a profile would select next: a turn may
      // not change the model of a live run, so this is the model of the next request.
      const pinned = conversation ? (await harness.snapshot(AgentDoc, conversation.id, context))?.model : undefined;
      const effective = pinned ?? selected?.model;
      const mark = conversation && contextPrune
        ? await harness.snapshot(ConversationContext, conversation.id, context)
        : undefined;
      const budget = mark?.cut === true && effective
        ? contextPrune.budget(models.getModel(effective.provider, effective.modelId))
        : undefined;
      const metrics = conversation
        ? await conversationUsage(harness, conversation, models, effective, context, budget,
          budget?.eligible && contextPrune ? await contextPrune.completedRuns(conversation.id, context) : undefined)
        : {};
      const window = !conversation && selected && models.getModel(selected.model.provider, selected.model.modelId)?.contextWindow;
      // The committed active context already applies every durable cut, so `tokens` is what the model is sent; `request`
      // is the projection of the next request under the same marks. An overflow the maximal cut could not clear is
      // reported next to them instead of being left for a failed turn to explain.
      const overflow = mark?.overflow !== undefined;
      return {
        profile, default: describe(selection ?? { model, thinkingLevel }),
        profiles: [...profiles.values()].map(item => ({ id: item.id, ...describe(item) })),
        ...metrics,
        ...(overflow && { context: { ...metrics.context, overflow: true } }),
        ...(!conversation && { context: { tokens: 0, ...(window && { window }) } }),
      };
    },
    async setProfile(sessionId, profile) {
      if (profile !== null && !(await conversationSelection()).profiles.has(profile)) {
        throw new RequestError(409, 'model profile unavailable');
      }
      // Only a preference is written. Admission reads it inside Pi's serialized commit; active runs are not reconfigured.
      await harness.commit(async tx => {
        const session = await tx.doc(Sessions, sessionId, null);
        if (profile === null) delete session.modelProfile;
        else session.modelProfile = profile;
      }, context);
      return { profile };
    },
    // Only the placed, private turn can receive a report. A history retry reopens the
    // same host entry; neither path submits input, appends model content or wakes a run.
    async deliverPlanReports(id, readReports) {
      const turn = await harness.snapshot(Turns, id, context);
      return harness.commit(async tx => {
        const input = await placedInput(tx, id, turn);
        if (input?.status !== 'done') return [];
        const session = await tx.doc(Sessions, turn.sessionId, null);
        if (session.conversationId !== turn.conversationId || session.isRoom !== false || session.workSessions !== true) return [];
        const cursor = await tx.doc(PlanReportPage, id, null);
        const { reports, next } = readReports(turn, cursor.after);
        if (next || cursor.after) cursor.after = next;
        const delivered = [];
        for (const report of reports) {
          const receipt = await tx.doc(PlanExceptionDelivery, report.revision, null);
          const origin = { conversationId: input.conversationId, turnRequestId: id, entryId: input.entry };
          if (receipt.entryId === undefined) {
            const entry = await tx.appendEntry(PlanException, turn.conversationId, {
              data: { origin, report, reportOnly: true },
            });
            receipt.entryId = entry.id;
          } else {
            const prior = await tx.entry(PlanException, receipt.entryId);
            if (!PlanException.is(prior) || prior.conversationId !== turn.conversationId || prior.model !== undefined ||
                prior.data?.reportOnly !== true || prior.data.origin?.turnRequestId !== id ||
                prior.data.origin.entryId !== input.entry || prior.data.origin.conversationId !== turn.conversationId ||
                JSON.stringify(prior.data.report) !== JSON.stringify(report)) continue;
          }
          delivered.push(report);
        }
        return delivered;
      }, context);
    },
    async planPlacement(id) {
      const turn = await harness.snapshot(Turns, id, context);
      return harness.commit(async tx => (await placedInput(tx, id, turn)) ? turn : undefined, context);
    },
    async usage(id) {
      const turn = await harness.snapshot(Turns, id, context);
      if (!turn) throw new RequestError(404, 'turn not found');
      const submission = await harness.commit(tx => tx.submission(turn.submissionId), context);
      if (submission?.type !== 'input' || submission.requestId !== id || submission.conversationId !== turn.conversationId) {
        throw new Error('Turn mapping does not match submission');
      }
      if (submission.status !== 'done' && submission.status !== 'unanswered') return { steps: [] };
      if (submission.entry === undefined) return { steps: [] };
      const conversation = await harness.conversation(turn.conversationId, context);
      if (!conversation) throw new Error('Session mapping does not match conversation');
      const page = await conversation.entries({ minEntryId: submission.entry, maxEntryId: submission.answer,
        order: 'ascending' }, MAX_TURN_ENTRIES, undefined, context);
      // A failed input has no answer entry. Stop at the next placed input rather than attributing its spend to this turn.
      const next = page.items.findIndex(entry => entry.id > submission.entry && UserEntry.is(entry));
      const entries = next < 0 ? page.items : page.items.slice(0, next);
      const steps = entries.filter(entry => AssistantEntry.is(entry)).map(entry => stepUsage(entry.model?.[0], redact)).filter(Boolean);
      const usage = totalUsage(steps.map(step => step.usage));
      return { steps, ...(usage && { usage }), truncated: next < 0 && Boolean(page.next) };
    },
    async get(id) {
      const turn = await harness.snapshot(Turns, id, context);
      if (!turn) throw new RequestError(404, 'turn not found');
      return status(id, turn);
    },
    // The turn's own prompt evidence, not the evidence of a fork. It is scoped to the turn's own placed
    // submission - another turn of the same session, a steered input and an earlier run all carry a different one and are
    // not shown - and every failure is an explicit reading rather than an empty list.
    async promptEvidence(id, { terminal = false } = {}) {
      let turn;
      try { turn = await harness.snapshot(Turns, id, context); }
      catch { return promptEvidenceUnavailable(PROMPT_EVIDENCE_VIEW_REASON.unreadable); }
      if (!turn) throw new RequestError(404, 'turn not found');
      if (turn.conversationId === undefined || turn.conversationId === null) {
        return promptEvidenceUnavailable(PROMPT_EVIDENCE_VIEW_REASON.noExecution);
      }
      if (turn.submissionId === undefined || turn.submissionId === null) {
        return promptEvidenceUnavailable(PROMPT_EVIDENCE_VIEW_REASON.noSubmission);
      }
      let doc;
      try { doc = await harness.snapshot(PromptEvidence, turn.conversationId, context); }
      catch { return promptEvidenceUnavailable(PROMPT_EVIDENCE_VIEW_REASON.unreadable); }
      const view = promptEvidenceView({ doc, submissions: [turn.submissionId], legacy: terminal === true });
      if (view.availability !== 'available' || typeof evaluationFor !== 'function') return view;
      let evaluation;
      try { evaluation = await evaluationFor({ view, surface: 'conversation' }); }
      catch { evaluation = undefined; }
      return attachPromptEvaluation(view, evaluation);
    },
    // The observer receives only Pi's committed identity and notice receipt, including on a replay. The optional claim
    // runs only for a fresh admission, inside the same Pi mutation that decides whether the turn exists.
    async put(id, { sessionId, text, runtimes = [], workSessions = false, room, images = [], documents = [] }, { observed = {}, claim } = {}) {
      const isRoom = room !== undefined;
      const existing = await harness.snapshot(Turns, id, context);
      if (existing) {
        matchInput(existing, sessionId, text, isRoom);
        observed.submissionId = existing.submissionId;
        observed.noticeReceipt = existing.noticeReceipt;
        return status(id, existing);
      }
      // Resolve the tool Blueprint before discovering global skills. Rooms never see private context, and a replay
      // returned above so it cannot take a different revision.
      const { selection, profiles } = isRoom || !conversationSelection ? {} : await conversationSelection();
      const memoryNamespace = memini?.enabled ? selection?.memoryNamespace : undefined;
      const extensions = workSessions ? [workExtension, taskExtension] : [];
      if (workSessions && !isRoom && proposals && sessionId === proposals.scope) extensions.push(proposals.extension);
      if (memoryNamespace !== undefined) extensions.push(memini.extension);
      const contextSelection = isRoom ? '' : await readSkillSection(selection, text);
      const { revision: globalRevision, text: skillText } = typeof contextSelection === 'string'
        ? { revision: null, text: contextSelection } : contextSelection;
      const selectedThinking = selection?.thinkingLevel ?? thinkingLevel;
      // Private operator prompt text never crosses into the shared audience: a room composes its own text from the worker
      // rules and the room's instructions, and never sees the operator block, a Blueprint or a skill section.
      const baseInstructions = isRoom
        ? roomInstructions({ roomInstructions: room.instructions })
        : conversationInstructions({
          instructions,
          blueprintInstructions: selection?.instructions,
          skillsText: skillText,
        });
      // Assign the external session and create its conversation atomically. Conversation.admit(tx, ...) needs
      // a committed conversation handle, so this is a separate transaction from the turn admission below.
      const conversationId = await harness.commit(async tx => {
        const session = await tx.doc(Sessions, sessionId, null);
        if (session.conversationId !== undefined) {
          // Legacy sessions are private. A session may never switch its audience/tool profile.
          if ((session.isRoom === true) !== isRoom) throw new RequestError(409, 'session audience mismatch');
          return session.conversationId;
        }
        const { id: conversationId } = await tx.createConversation({ ownership: { kind: 'ownerless' } });
        await configure(tx, conversationId, {
          model: selection?.model ?? model, instructions: baseInstructions,
          // `null` clears a stored level, so removing a profile falls back to the worker default instead of keeping the
          // previous reasoning level on this conversation.
          thinkingLevel: selectedThinking ?? null,
          ...(selection?.tools !== undefined
            ? { tools: selection.tools, modelTools: selection.tools }
            : { tools: null, modelTools: null }),
          ...(isRoom && { tools: [], modelTools: null }),
        });
        Object.assign(session, { conversationId, isRoom, ...(selection && { conversationBlueprint: selection.revision }) });
        return conversationId;
      }, context);
      // Opening a handle is read-only; it is not authority to admit. Pi requires it outside commit, and the commit
      // below rechecks the turn and session policy before using it.
      const conversation = await harness.conversation(conversationId, context);
      if (!conversation) throw new Error('Session mapping does not match conversation');
      // The bytes are written before the turn is admitted, so the text's path is true by the time the model can read it. A
      // workspace with no file tools, or one whose tools run on a paired machine, does not get a saved attachment: the relay
      // is told which boundary refused it rather than handing the model a path it cannot reach.
      let saved;
      if (documents.length > 0) {
        if (!attachments) throw new RequestError(403, 'attachments need workspace tools');
        const chosen = await harness.snapshot(WorkspaceTarget, conversationId, context).catch(() => undefined);
        if (typeof chosen?.name === 'string' && attachments.remoteTarget(chosen.name)) {
          throw new RequestError(422, 'attachments need the pod workspace');
        }
        try { saved = await attachments.save(documents); }
        catch (error) { throw new RequestError(error instanceof TypeError ? 400 : 500, 'attachment could not be saved'); }
      }
      const turn = await harness.commit(async tx => {
        const record = await tx.doc(Turns, id, null);
        if (record.submissionId !== undefined) {
          matchInput(record, sessionId, text, isRoom);
          // The early snapshot is only a fast path. Pi serialises this document read with admission, so a competing
          // request sees the winner's receipt here and cannot claim anything for its submission.
          const receipt = record.noticeReceipt;
          // A transaction document is an overlay and cannot escape the callback.
          const noticeReceipt = receipt ? { turn: receipt.turn, seqs: [...receipt.seqs] } : receipt;
          return { conversationId: record.conversationId, submissionId: record.submissionId, noticeReceipt };
        }
        const session = await tx.doc(Sessions, sessionId, null);
        // Tool configuration is conversation-wide in Pi Durable 1.5.2. Keep it pinned while any input of the old policy
        // is running/queued, so a mixed admission cannot offer these tools in an unflagged run or interrupt a replay.
        // The flag can change for a new ID after the session is idle, including reverting to omitted/false.
        const live = await tx.doc(LiveDoc, conversationId);
        const preferred = session.modelProfile && profiles?.get(session.modelProfile);
        if (!isRoom && session.modelProfile && !preferred) throw new RequestError(409, 'model profile unavailable');
        const nextModel = preferred?.model ?? selection?.model ?? model;
        const nextThinking = (preferred ? preferred.thinkingLevel : selectedThinking) ?? null;
        if (live.run) {
          const current = await tx.doc(AgentDoc, conversationId);
          if (current.model?.provider !== nextModel.provider || current.model?.modelId !== nextModel.modelId ||
              (current.thinkingLevel ?? null) !== nextThinking) {
            throw new RequestError(409, 'model can only change when the session is idle');
          }
        }
        if (Boolean(session.workSessions) !== workSessions && live.run) {
          throw new RequestError(409, 'work session policy can only change when the session is idle');
        }
        const nextBlueprint = selection?.revision ?? null;
        if ((session.conversationBlueprint ?? null) !== nextBlueprint && live.run) {
          throw new RequestError(409, 'conversation Blueprint can only change when the session is idle');
        }
        if ((session.globalRevision ?? null) !== globalRevision && live.run) {
          throw new RequestError(409, 'global context can only change when the session is idle');
        }
        if (globalRevision) session.globalRevision = globalRevision;
        else delete session.globalRevision;
        // A Blueprint that was applied before and is gone now needs an explicit reset. A conversation that never had
        // one keeps whatever its own tools have become (a `tool_search` round appends deferred tools to this
        // conversation), so an unconditional reset would undo that within the same run.
        const clearsBlueprint = session.conversationBlueprint !== undefined && nextBlueprint === null;
        session.workSessions = workSessions;
        if (nextBlueprint) session.conversationBlueprint = nextBlueprint;
        else delete session.conversationBlueprint;
        // Both mapping and submission land together, before a 2xx. Concurrent IDs never share a generation run.
        // The text stays the turn's identity - it is what the admission token signed and what a replay compares - so the
        // pasted images are added beside it as content parts rather than folded into it.
        const content = images.length > 0
          ? [{ type: 'text', text }, ...images.map(image => ({ type: 'image', mimeType: image.mimeType, data: image.data }))]
          : text;
        const submissionId = await conversation.admit(tx, { type: 'input', content, requestId: id, whenBusy: 'followUp' });
        if (memoryNamespace !== undefined || session.memoryNamespace !== undefined) {
          await bindMemini(tx, conversationId, memoryNamespace);
          if (memoryNamespace === undefined) delete session.memoryNamespace;
          else session.memoryNamespace = memoryNamespace;
        }
        // Pi Durable 1.5.2 stores this on the conversation's pi.agent doc; prepare reads the current value,
        // and a prepared request is pinned to its transcript cutoff. A genuinely new admission may thus update
        // older queued work, retries, or later tool rounds, but restart and idempotent PUTs alone do not.
        // The relay admits one active turn per web session. Runtime authority never comes from prompt text.
        const targets = runtimeExec && !isRoom ? runtimes : [];
        // The runtime scope is written *into the admission's own submission slot*, not over the conversation's whole
        // scope: a follow-up admitted while a turn is still running must not change what that turn's `runtime_exec` can
        // reach, and the tool reads back only the submission of its own run (`worker-runtime.mjs`). `turn` is the turn id
        // this row is filed under, so the scope still names the owner-visible turn it was admitted for.
        //
        // Liveness is the turn service's: the run's placed inputs are the submissions that may still call the tool, so
        // they are the slots that cannot be evicted. When the bound is reached with every slot live, the write is refused
        // and this admission carries no runtime authority - it is admitted, and its `runtime_exec` refuses - rather than
        // taking a running turn's. `offered` is therefore what this turn may actually reach.
        let offered = targets;
        if (runtimeExec) {
          const access = await tx.doc(RuntimeAccess, conversationId);
          const slots = runtimeScopes(access, {
            submission: submissionId, turn: id, targets, live: live.run?.inputs ?? [],
          });
          if (slots === undefined) offered = [];
          else access.slots = slots;
        }
        // The ledger reservation is its own SQLite transaction, not part of Pi's write. Pi's serial mutation has
        // authorised this call alone to select; the exact receipt commits with its submission. If Pi rolls back or
        // another path later admits without those notices, repair cannot mistake the reservation for delivery.
        const noticeClaim = claim?.();
        const taskNotices = noticeClaim?.notes ?? [];
        const noticeReceipt = noticeClaim ? { turn: noticeClaim.turn, seqs: taskNotices.map(note => note.seq) } : null;
        await configure(tx, conversationId, {
          model: nextModel,
          thinkingLevel: nextThinking,
          maxTurns: null, // Clear the persisted cap on conversations created by older workers.
          // The pinned base first, then what only this admission knows: the paired machines it may reach, the delegation
          // rules, and the Task notices it carries. The composition module owns the order and the separators.
          instructions: baseInstructions + turnGuidance({
            runtimeTargets: offered,
            workSessions,
            subscriptionGuidance,
            notices: taskNotices.map(note => note.text),
          }),
          extensions: extensions.length ? { add: extensions } : null,
          // A live Blueprint applies its tool list every turn. Only a removed Blueprint needs to reset tools on an
          // unselected turn; otherwise the conversation keeps its own tool state.
          ...(selection
            ? {
              ...(selection.tools !== undefined
                ? { tools: selection.tools, modelTools: selection.tools }
                : { tools: null, modelTools: null }),
            }
            : clearsBlueprint
              ? { tools: null, modelTools: null }
              : isRoom ? { tools: [], modelTools: null }
                : runtimeExec ? { tools: offered.length ? null : { remove: [runtimeExec] } }
                  : {}),
        });
        Object.assign(record, { conversationId, submissionId, sessionId, text, isRoom, workSessions, noticeReceipt });
        // The context-cut policy follows the model this admission pins, and lands in the same commit as the turn: a
        // conversation on a large window is marked (with Pi's summarizing compaction out of its way) before its first
        // request, and one that moved to a smaller window is unmarked again. A room is marked like any other
        // Conversation - the cut can only forget, never inject.
        if (contextPrune) await contextPrune.admit(tx, conversationId, models.getModel(nextModel.provider, nextModel.modelId));
        return { conversationId, submissionId, noticeReceipt };
      }, context).catch(async error => {
        // A failed admission leaves no turn to point at the file, so a file this call created is removed again. A file
        // that already existed from an earlier attempt is kept: it is that attempt's replay, not a fresh orphan.
        if (saved) await attachments.discard(saved);
        throw error;
      });
      observed.submissionId = turn.submissionId;
      observed.noticeReceipt = turn.noticeReceipt;
      return status(id, turn);
    },
    // Orchestrator-to-Conversation Task updates (design §6). The scheduler and its outbox follow separately; this is the
    // seam they call, and it is deliberately neither a route nor a model tool: the only callers are this pod's own code.
    //
    // What it is not: a user turn. No `Turns` row is written, so an update never gains a turn's runtime authority, never
    // appears in the owner's turn history, and never carries a relay admission token. What it is: a Pi input admitted with
    // `whenBusy: 'steer'`, so a running turn reads it after its in-flight tool batch and before its next request, and an
    // idle conversation starts a run for it. `onAbort: 'keep'` because a machine event is not something its sender can take
    // back: an aborted turn must not silently drop the outcome the owner is waiting for.
    //
    // The destination comes from this pod's own `Sessions` document, never from the caller's data: the owning web session
    // key is server-derived, the expected Pi conversation id must match it exactly, and a room or a session without Tasks
    // is refused. The event id is Pi's `requestId`, so a retry after a reopen finds the submission it already admitted and
    // returns that same identity for the outbox to acknowledge; a retry carrying different fields keeps the first
    // admission, because the identity, not the payload, is what a replay resolves.
    async taskUpdate({ sessionId, conversationId, eventId, outcome } = {}) {
      if (typeof sessionId !== 'string' || !ID.test(sessionId)) throw new RequestError(400, 'invalid task update');
      if (!Number.isSafeInteger(conversationId) || conversationId < 1) throw new RequestError(400, 'invalid task update');
      let requestId, update;
      try {
        requestId = taskUpdateRequestId(eventId);
        update = taskUpdateOutcome(outcome, redact);
      } catch {
        // The refusal is this method's own, not a detail of the malformed field: an internal caller learns the class.
        throw new RequestError(400, 'invalid task update');
      }
      const content = taskUpdateContent(update);
      const entry = taskUpdateEntry(requestId, update);
      // A read-only pre-check, so a refusal never opens a handle on a conversation the caller named. The commit below
      // re-reads the same document, because Pi serialises that read with every other admission of this session.
      const known = taskUpdateDestination(await harness.snapshot(Sessions, sessionId, context), conversationId);
      if (known) throw new RequestError(409, known);
      // Opening a handle is read-only; it is not authority to admit. An unknown conversation answers nothing.
      const conversation = await harness.conversation(conversationId, context);
      if (!conversation) throw new RequestError(409, 'task update destination conversation mismatch');
      const { submissionId } = await harness.commit(async tx => {
        const session = await tx.doc(Sessions, sessionId, null);
        const refused = taskUpdateDestination(session, conversationId);
        if (refused) throw new RequestError(409, refused);
        return {
          submissionId: await conversation.admit(tx, {
            type: 'input', content, requestId, whenBusy: 'steer', onAbort: 'keep', entry,
          }),
        };
      }, context);
      return { eventId: requestId, conversationId, submissionId };
    },
  };
}

async function readTurn(req, maxBytes = MAX_BODY_BYTES) {
  // Leave the socket available for the 413; the handler closes it rather than reusing an unread request.
  const raw = await readBoundedBody(req, maxBytes);
  if (!raw) throw new RequestError(413, 'body too large');
  const bytes = raw.length;
  let body;
  try {
    body = parseUtf8Json(raw);
  } catch {
    // A body over the turn limit is refused as too large whether or not it parses, exactly as before the image envelope.
    if (bytes > MAX_BODY_BYTES) throw new RequestError(413, 'body too large');
    throw new RequestError(400, 'invalid JSON');
  }
  if (!body || Array.isArray(body) || typeof body !== 'object' || Object.keys(body).some(key => !['sessionId', 'text', 'runtimes', 'workSessions', 'room', 'clientId', 'continuation', 'images', 'documents'].includes(key)) ||
      !Object.hasOwn(body, 'sessionId') || typeof body.sessionId !== 'string' || !ID.test(body.sessionId) ||
      !Object.hasOwn(body, 'text') || typeof body.text !== 'string' || body.text.length > 4000 || !body.text.trim() ||
      body.text.toWellFormed() !== body.text ||
      // The turn the owner was shown, named apart from the relay-scoped `:id` this admission is bound to. Absent means a
      // relay that predates the split, whose `:id` was the client's own ID.
      (Object.hasOwn(body, 'clientId') && (typeof body.clientId !== 'string' || !ID.test(body.clientId))) ||
      (Object.hasOwn(body, 'continuation') && typeof body.continuation !== 'boolean') ||
      (Object.hasOwn(body, 'workSessions') && typeof body.workSessions !== 'boolean') ||
      // The images the owner pasted. Their bounds are the turn store's, checked here as well before anything is admitted.
      (Object.hasOwn(body, 'images') && (!Array.isArray(body.images) ||
        body.images.some(image => !image || typeof image !== 'object' || Array.isArray(image) ||
          typeof image.mimeType !== 'string' || typeof image.data !== 'string'))) ||
      // A Telegram document or fallback media file. The relay learned it from a message, never from a browser, so there is no
      // legitimate turn carrying both this and a pasted image; the pairing is refused rather than given an unclear precedence.
      (Object.hasOwn(body, 'documents') && (!Array.isArray(body.documents) || body.documents.length > 1 ||
        body.documents.some(document => !document || typeof document !== 'object' || Array.isArray(document) ||
          typeof document.name !== 'string' || typeof document.data !== 'string') ||
        Object.hasOwn(body, 'images'))) ||
      (Object.hasOwn(body, 'runtimes') && (!Array.isArray(body.runtimes) || body.runtimes.length > 8 ||
        body.runtimes.some(runtime => typeof runtime !== 'string' || !RUNTIME_NAME.test(runtime))))) {
    throw new RequestError(400, 'invalid turn');
  }
  if (Object.hasOwn(body, 'room')) {
    const room = body.room;
    if (!room || typeof room !== 'object' || !Object.hasOwn(room, 'instructions') || Object.keys(room).length !== 1 ||
        // A shared room is text only: an attachment admitted here would be an image or file the room never agreed to carry.
        Object.hasOwn(body, 'images') || Object.hasOwn(body, 'documents') ||
        (Object.hasOwn(body, 'runtimes') || body.workSessions === true) || !body.text.trim()) throw new RequestError(400, 'invalid room admission');
    try { room.instructions = normalizeRoomInstructions(room.instructions); }
    catch { throw new RequestError(400, 'invalid room instructions'); }
  } else if (bytes > MAX_PRIVATE_BODY_BYTES + (Object.hasOwn(body, 'images') ? MAX_TURN_IMAGE_BYTES : 0) +
      (Object.hasOwn(body, 'documents') ? MAX_TURN_DOCUMENT_BYTES : 0)) {
    throw new RequestError(413, 'body too large');
  }
  return body;
}

// The same bounds the turn store enforces, restated as this process's own refusal: nothing reaches Pi's admission or the
// store from a relay it did not check itself. The store checks again, because it is the writer.
function turnImages(value) {
  if (value === undefined) return [];
  try {
    return promptImages(value);
  } catch (error) {
    throw new RequestError(Number.isInteger(error?.statusCode) ? error.statusCode : 400,
      error?.statusCode === 413 ? 'turn images are too large' : 'invalid turn image');
  }
}

// A document's name is not a path from the caller: it is the generated basename the relay derived from the update id and the
// bytes, and it is re-derived here from the bytes before anything is written. The body's base64 is decoded once, bounded by
// both the encoded and the raw size, and a name whose extension does not match the signature is refused.
function turnDocuments(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length === 0 || value.length > 1) throw new RequestError(400, 'invalid attachment');
  return value.map(document => {
    if (!document || typeof document !== 'object' || Array.isArray(document) ||
        Object.keys(document).length !== 2 || typeof document.name !== 'string' ||
        !validDocumentData(document.data)) {
      throw new RequestError(400, 'invalid attachment');
    }
    const parsed = parseDocumentName(document.name);
    if (!parsed) throw new RequestError(400, 'invalid attachment');
    const bytes = Buffer.from(document.data, 'base64');
    if (bytes.length === 0 || bytes.length > MAX_DOCUMENT_BYTES || sniffDocumentExtension(bytes) !== parsed.extension) {
      throw new RequestError(bytes.length > MAX_DOCUMENT_BYTES ? 413 : 400, 'invalid attachment');
    }
    return { name: document.name, bytes };
  });
}

const MCP_PATH = /^\/v1\/mcp(?:\/([a-z-]+))?$/;
const CAPABILITIES_PATH = '/v1/capabilities';

async function readJsonBody(req, maxBytes = 32 * 1024, parse = parseUtf8Json) {
  if (!matchingContentType(req, 'application/json')) throw new RequestError(415, 'expected JSON');
  const bytes = await readBoundedBody(req, maxBytes, { destroyOnReturn: true });
  if (!bytes) throw new RequestError(413, 'body too large');
  try {
    return parse(bytes);
  } catch {
    throw new RequestError(400, 'invalid JSON');
  }
}

function httpWorker(turns, workSessions, tasks, token, mcp, capabilities, {
  store, ledger, dashboard, globalContext, blueprintBundles, planGrant, sharedPlan, policyFor, boardDispatch, admission, quick, quickOwner, owners, agentId, device, runtimeAgent, signal, runtimeHost, inboxDrainMs = 1000, execEnabled = false, maintenance, feed,
}) {
  const expected = digest(token);
  // Inbox questions are pod state, opened on the turn store's own connection: a question is scoped to a turn this pod
  // holds, and the continuation it owes is admitted through this pod's own turn service (design §2, §9/S1).
  const inbox = openInboxStore(store.db, { feed });
  // The freshness feed: the same committed revisions the ledger and the question store write, read back for one owner's
  // scope. It is the worker's *internal* stream - the relay is its only caller - and it carries invalidations only.
  const events = createWorkerEvents({
    feed, revisions: openRevisions(store.db, { topics: WORKER_WORKSPACE_TOPICS }),
    // Fixture/dev knobs only: a stream test drives rotation and heartbeat instead of waiting a minute for either.
    heartbeatMs: Number(process.env.MANOLO_EVENTS_HEARTBEAT_MS ?? STREAM_HEARTBEAT_MS),
    rotateMs: Number(process.env.MANOLO_EVENTS_ROTATE_MS ?? STREAM_ROTATE_MS),
  });
  // A draining process closes its streams instead of holding the listener open until they idle.
  signal?.addEventListener?.('abort', () => events.dispose(), { once: true });
  // ...and a **supervised drain** is not a shutdown: the process stays up and is paused (`maintenance.paused`), so a stream
  // left attached would keep a tab `live` on a worker that is not serving anything. The drain closes every open feed and the
  // route refuses new ones (see the stream branch below), so a tab degrades and reconnects when the drain lets go.
  if (maintenance) maintenance.closeFeeds = () => events.closeAll('drain');
  // A store refusal is the caller's answer, not this process's fault: the status the store chose is the status the relay
  // (and so the browser) sees, and an unexpected failure stays a 500 whose body says nothing.
  function inboxAnswer(run) {
    try {
      return run();
    } catch (error) {
      if (Number.isInteger(error?.statusCode)) throw new RequestError(error.statusCode, 'inbox request rejected');
      throw error;
    }
  }
  // Rebuild the link from the ledger even after a crash or transcript truncation. Never parse
  // a model reply or a tool transcript as an offer. The review route still checks current pins.
  function withProposal(owner, id, row) {
    if (owner !== planGrant?.owner || row.status !== 'done') return row;
    const originTurnId = store.key({ owner, agent: agentId, id });
    const offerId = conversationOfferId(originTurnId);
    const scope = store.sessionKey({ owner, agent: agentId });
    return ledger.hasPlanOffer({ scope, originTurnId, offerId }) ? { ...row, planOfferId: offerId } : row;
  }

  // Recompute availability only for the configured owner. A hint is not a placement
  // check or a grant: the quick-branch route still verifies both on demand.
  async function turnView(owner, id, row) {
    const view = { ...withProposal(owner, id, row) };
    if (owner === planGrant?.owner && row.status === 'done') {
      const origin = store.key({ owner, agent: agentId, id });
      const scope = store.sessionKey({ owner, agent: agentId });
      if (store.piTurn(storedTurn(owner, id)) === origin && ledger.hasPlanReports(scope, origin)) {
        const delivered = await turns.deliverPlanReports(origin, (placement, after) => {
          const { next, offers } = ledger.reportPage(scope, origin, after);
          const reports = [];
          for (const { offerId, board, revisions } of offers) {
            try {
              if (board !== 'private/plan' && board !== sharedPlan?.target.board) continue;
              const policy = policyFor(placement, board === 'private/plan' ? undefined : sharedPlan.target);
              const current = ledger.planReports(policy.reviewInput(origin, offerId));
              reports.push(...current.filter(report => revisions.has(report.revision)));
            } catch {
              // Missing or changed placement, grant or pins never widen the history read.
            }
          }
          return { reports, next };
        }).catch(() => []);
        if (delivered.length) view.planReports = delivered;
      }
    }
    if (!quickOwner || owner !== quickOwner || row.status !== 'done') return view;
    const key = store.key({ owner, agent: agentId, id });
    if (store.piTurn(storedTurn(owner, id)) !== key) return view;
    const scope = store.sessionKey({ owner, agent: agentId });
    const turn = await turns.branchTurn(scope, key).catch(() => undefined);
    return turn?.workSessions === true && turn.isRoom === false ? { ...view, quickBranch: true } : view;
  }

  // Ledger refusals for private plan offers are fixed, status-only answers: no store message, token or offer detail
  // crosses the route. A malformed policy input is the same 400; anything unexpected stays the worker's generic 500.
  function planOfferFailure(error) {
    const status = [400, 403, 404, 409, 503].includes(error?.statusCode) ? error.statusCode
      : error instanceof TypeError ? 400 : undefined;
    if (status === undefined) throw error;
    throw new RequestError(status, 'plan offer refused');
  }
  function reply(res, statusCode, body) {
    const json = JSON.stringify(body);
    res.writeHead(statusCode, {
      'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(json),
    });
    res.end(json);
  }

  // The delegated owner-workspace API (`src/owner-workspace.mjs`). The worker keeps the part that is its own - bearer
  // authentication and the browser-owner check - and makes one call for the rest: route, method, parsed query, asserted
  // owner. The session key is the store's own derivation, so the scope here is the scope every other owner route uses.
  const ownerWorkspaceApi = createOwnerWorkspace({
    branches: (scope, options) => turns.branches(scope, {
      ...options, quickScope: quickOwner && store.sessionKey({ owner: quickOwner, agent: agentId }),
    }),
    ledger, inbox, boardDispatch, agentId, sessionKey: ({ owner, agent }) => store.sessionKey({ owner, agent }), activeOwners: owners,
  });
  // The delegated API refuses a bad filter the way the stores do (`statusCode` + message). That is the caller's answer, not
  // this process's fault, so it becomes the worker's own error body without restating the API's rules here - and the legacy
  // Task route reuses the same parsing, so both routes accept and refuse the same query.
  function delegatedAnswer(run) {
    try {
      return run();
    } catch (error) {
      if (Number.isInteger(error?.statusCode)) throw new RequestError(error.statusCode, error.message, error?.code);
      throw error;
    }
  }

  // The relay asserts the owner on every turn request and strips anything a client sends, so this header is only a
  // claim until it matches both the configured owner set and the owner inside the signed token. Never trusted alone.
  function ownerOf(req, { code } = {}) {
    const asserted = req.headers[OWNER_HEADER];
    if (typeof asserted !== 'string' || !isPrincipal(asserted)) throw new RequestError(401, 'owner required');
    if (!owners.has(asserted)) throw new RequestError(403, 'forbidden', code);
    return asserted;
  }

  // Verify before anything is admitted or read. Every refusal is the same 403 and the same body, so a probe cannot
  // learn which check (signature, window, turn, agent, input) refused it. The token's owner must equal the asserted one.
  function admissionOwner(req, assertion) {
    try {
      const claims = admission.verify({ token: req.headers[ADMISSION_HEADER], ...assertion });
      return claims.owner;
    } catch (error) {
      if (error?.statusCode === 403) throw new RequestError(403, 'admission refused');
      throw error;
    }
  }

  // Scope a client-visible turn ID to this owner and agent through the turn store. An ID owned by somebody else is
  // indistinguishable from one that does not exist: both end here as the same 404.
  function storedTurn(owner, id) {
    const row = store.row({ owner, agent: agentId, id });
    if (!row) throw new RequestError(404, 'turn not found');
    return row;
  }

  // The Pi turn service is the authority on a turn's state; the store is the owner-side projection the list and
  // session paths read. Record a status transition once, so a finished turn reports its reply and its tool images on
  // the paths that are served from the store. A projection failure never decides the response.
  function record(owner, id, result) {
    try {
      const row = store.row({ owner, agent: agentId, id });
      if (!row) return undefined;
      if (result.status === 'done') {
        if (row.state !== 'done') store.advance({ id: row.id, state: 'done', output: result.text, tools: result.tools ?? null });
      } else if (result.status === 'failed') {
        if (row.state !== 'failed') store.advance({ id: row.id, state: 'failed' });
      } else if (row.state === 'submit' || row.state === 'wait') {
        const state = result.live ? 'wait' : 'submit';
        if (row.state !== state) store.advance({ id: row.id, state });
      }
      return row;
    } catch {
      return undefined;
    }
  }

  // The settled token aggregate the Chat status line shows, read from Pi once and then kept on the turn's row
  // (design §4: the store is the owner-side projection every client read is served from). A reload must show the same
  // totals the settle read showed, and a list of thirty turns must not become thirty ledger reads - on this worker or in
  // the browser. A turn that reports no ledger records that decision, so it is not asked again on every load; a read that
  // failed records nothing, because a failure here is not evidence about the turn, so the next settled read tries again.
  // Returns which of those happened, so a caller can re-read only the row that changed and count what it spent.
  async function captureUsage(owner, id) {
    try {
      const row = store.row({ owner, agent: agentId, id });
      // Empty means nobody has asked Pi; `none` and a recorded aggregate are both settled decisions.
      if (!row || (typeof row.usage === 'string' && row.usage !== '')) return 'settled';
      const ledger = await turns.usage(store.piTurn(row));
      const total = ledger?.usage;
      store.recordUsage({
        owner, agent: agentId, id,
        usage: total && { input: total.input, output: total.output },
      });
      return 'recorded';
    } catch {
      return 'unknown';
    }
  }

  // The agent's own Device API and runtime execution (design §2, §4, §9/S1). Both are decided in this process from this
  // worker's own state: a device token is verified here and its turn is admitted under `device:<subject>`, and an
  // execution is answered by the turn store rather than by a relay lease. The relay's copies still serve the wire until
  // the cutover; this is what they are replaced by.
  const deviceOwner = subject => `device:${subject}`;
  // The relay scoped a device turn as sha256(['web', owner, agent, clientId]), which is also how the turn store derives the
  // key it files a row under, so a device turn's scoped key and its stored key are one key. Deriving it the same way here
  // keeps a turn admitted for a device the same turn whichever process admitted it.
  const deviceTurnKey = (subject, id) => webKey('web', deviceOwner(subject), agentId, id);
  // The Device API reports a hook failure by status: a conflict is `turn_conflict`, an unreachable dependency is
  // `service_unavailable`, and anything else is a 500 it never explains. The worker's own request errors carry `status`.
  const deviceError = error => Object.assign(error instanceof Error ? error : new Error('device turn failed'), {
    statusCode: Number.isInteger(error?.status) ? error.status : error?.statusCode,
  });

  let workerDevice;
  try {
    workerDevice = createWorkerDevice({
      agent: agentId, owners, admission, store, db: store.db, signal,
      runtime: runtimeAgent === agentId,
      // Liveness is the turn service's answer, not this worker's row: `turns.get` reads the submission Pi holds, which is
      // exactly what `GET /v1/turns/:id` answers from. The row is a projection, refreshed only when a read happens to
      // refresh it, so trusting it would let a turn Pi had already finished authorise a command.
      turnState: async piTurn => (await turns.get(piTurn)).status,
      // The gate on command execution alone (design §13.16): enrolment, polling, the inventory and revocation keep working
      // when it is off; nothing here can dispatch a command until the operator turns it on. It defaults to off.
      execEnabled,
      // The key an admission for a device turn is bound to. The device module verifies that token before it admits
      // anything, and it must derive the key from the same scope the relay minted it for - so the derivation stays here,
      // in the process that owns the store, and not in a second copy inside the device module.
      turnKey: deviceTurnKey,
      device: device && {
        ...device,
        // A device turn enters where a browser turn does: the turn service admits it and the store projects it, so the
        // reply a device polls is the same projection every other client-facing read is served from.
        async submit(subject, agent, id, text, { admission: minted } = {}) {
          const owner = deviceOwner(subject);
          const scoped = deviceTurnKey(subject, id);
          try {
            const result = await turns.put(scoped, { sessionId: store.sessionKey({ owner, agent }), text, clientId: id });
            // Written only after the turn service accepted the turn, so a refused admission leaves no row behind. The
            // owner is the device principal, which is what keeps two subjects with the same client ID apart. The admission
            // token the relay minted at its device ingress is stored with the row exactly as it is for any other turn, so
            // `runtime_exec` inside a device turn presents the admission's token and nothing of its own (design §4
            // "Runtime execution"). The device module has already verified it against this same turn key before calling
            // here, so what is stored is a token that was proved for this turn and this text; a submission that arrived
            // without one leaves the turn without that authority, and one that arrived with an unverifiable token never
            // reaches this hook at all.
            store.admit({ owner, agent, clientId: id, piTurn: scoped, text, admission: minted });
            record(owner, id, result);
            return result;
          } catch (error) {
            throw deviceError(error);
          }
        },
        // A turn this subject does not have - missing, finished under another owner, or never admitted - is nothing the
        // Device API can report as a turn, which is its `not_found`.
        async get(subject, agent, id) {
          const owner = deviceOwner(subject);
          try {
            const row = store.row({ owner, agent, id });
            if (!row) return undefined;
            const result = await turns.get(store.piTurn(row));
            record(owner, id, result);
            return result;
          } catch (error) {
            throw deviceError(error);
          }
        },
      },
    });
  } catch (error) {
    throw new ConfigurationError(`MANOLO_DEVICE_CONFIG is not usable: ${error.message}`);
  }
  const runtimeSurface = Boolean(workerDevice.runtime);
  // The tool's in-process entry point. A worker that is not the runtime agent keeps the refusing stand-in, so an offered
  // turn cannot execute anywhere even if a config hands it a target name.
  if (workerDevice.execute) runtimeHost.execute = workerDevice.execute;
  // What each paired machine last reported about its own tooling, so the shell rewrite can tell whether an RTK command
  // may be dispatched to it. The holder is the same one the tool reaches, filled here for the same reason.
  runtimeHost.rtk = workerDevice.rtk;

  // The drainer for committed-but-unadmitted continuations (design §8 "Handoff windows": pause + item + notice). It runs
  // on a timer with no caller to catch anything, so its loop is its own module: nothing a single intent does may escape it
  // and nothing it does may reject (`src/inbox-drain.mjs`).
  const inboxDrainer = createInboxDrainer({ inbox, turns, store, agent: agentId, record });
  async function drainInbox() {
    if (!maintenance) return inboxDrainer.drain();
    if (maintenance.paused) return;
    maintenance.inbox++;
    try { await inboxDrainer.drain(); } finally { maintenance.inbox--; }
  }
  const startInbox = () => {
    // Once at startup - after the harness is resumed, so an owed continuation is admitted before anything else is served -
    // and then on a tick. `MANOLO_INBOX_DRAIN_MS=0` keeps the tick out of the way; admission on startup still happens, and
    // so does the drain that a completed turn admission and an Inbox read each trigger, so a committed answer is still
    // picked up without one.
    void drainInbox();
    if (!(inboxDrainMs > 0)) return;
    const timer = setInterval(() => { void drainInbox(); }, inboxDrainMs);
    timer.unref();
    signal.addEventListener('abort', () => clearInterval(timer), { once: true });
  };

  // The selection directory and the running backend name the one signed `next-v2` artifact this process may serve.
  const selectionDir = process.env.MANOLO_WORKSPACE_SELECTION_DIR;
  const previewBackend = process.env.MANOLO_WORKSPACE_PREVIEW_BACKEND;
  const previewKey = previewBackend && workspacePublicKey(process.env.MANOLO_WORKSPACE_PUBLIC_KEY);
  const workspacePreview = selectionDir && previewKey && openWorkspaceSelection(selectionDir, previewBackend, previewKey);
  const server = createServer({ maxHeaderSize: 8192, headersTimeout: 10_000, requestTimeout: 15_000, connectionsCheckingInterval: 1_000 }, async (req, res) => {
    const write = maintenance && !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    const probation = maintenance && !maintenance.enabled && !(req.method === 'GET' && req.url === '/healthz');
    if (probation || (write && maintenance.paused)) {
      res.setHeader('connection', 'close');
      res.setHeader('retry-after', '5');
      return reply(res, 503, { error: 'worker_updating' });
    }
    if (write) maintenance.writes++;
    try {
      // Unauthenticated and tiny, and the same shape the relay reports (src/protocol.mjs): the component name and the
      // wire version, which is what the relay reads before it forwards a turn here.
      if (req.method === 'GET' && req.url === '/healthz') {
        reply(res, 200, healthz(COMPONENT.worker));
        return;
      }
      const path = req.url.split('?')[0];
      // The Device API and the companion's long poll carry their own credentials - a device JWT and a runtime key - so
      // neither can hold this worker's token and both are answered before it is required. Their wire contract and their
      // error bodies are the relay's, unchanged: this is a move, not a new API.
      if (await workerDevice.anonymous(req, res, path)) return;
      const mcpMatch = MCP_PATH.exec(req.url);
      // Matched against the path, not the raw URL, because the execution detail takes one optional query (`evidence=1`) the
      // relay adds for its own read. A turn's other routes keep their own patterns unchanged.
      const match = TURN_PATH.exec(path);
      const live = TURN_LIVE_PATH.exec(req.url);
      const turnUsage = TURN_USAGE_PATH.exec(req.url);
      const quickRoute = quickOwner && /^\/v1\/turns\/([A-Za-z0-9_-]{1,128})\/quick-branch$/.exec(req.url);
      const boardLink = boardDispatch?.owner && /^\/v1\/board-dispatch\/receipts\/([a-f0-9]{64})$/.exec(req.url);
      const boardRoute = boardDispatch?.owner && /^\/v1\/turns\/([A-Za-z0-9_-]{1,128})\/board-dispatch(?:\/([a-z][a-z0-9_-]{0,62})\/([1-9]\d{0,15}))?$/.exec(req.url);
      const planPreview = planGrant && PLAN_PREVIEW_PATH.exec(req.url);
      const planOffers = planGrant && PLAN_OFFERS_PATH.exec(req.url);
      const planOffer = planGrant && PLAN_OFFER_PATH.exec(req.url);
      const planRoute = planPreview || planOffers || planOffer;
      const chatSettings = req.url === '/v1/chat/settings';
      const image = TURN_IMAGE_PATH.exec(req.url);
      const scope = TURN_SCOPE_PATH.exec(req.url);
      const conversationsPath = req.url === CONVERSATIONS_PATH;
      const turnEntriesPath = req.url === TURN_ENTRIES_PATH;
      const sessionsPath = req.url === SESSIONS_PATH;
      const sessionPath = SESSION_PATH.exec(req.url);
      const work = WORK_PATH.exec(req.url);
      const taskOwner = TASK_OWNER_PATH.exec(path);
      const taskCollection = path === TASK_COLLECTION;
      const taskEvents = path === TASK_EVENTS_PATH;
      const taskItems = path === TASK_INBOX_PATH;
      const anyTaskPath = taskCollection || taskEvents || taskItems || taskOwner !== null;
      const capabilitiesPath = req.url === CAPABILITIES_PATH;
      const workspacePath = req.method === 'GET' && req.url === WORKSPACE_PATH;
      const dashboardPath = /^\/v1\/dashboard(?:\/(draft|publish|rollback))?$/.exec(path);
      const globalPath = path === '/v1/global-context' || path === '/v1/global-context/rollback';
      // The agent-local Blueprint bundle, the same five owner actions the global context store answers: the projection,
      // publish, restore the previous revision, the retained revisions, and the one-off import of the GitOps bundle.
      const blueprintPath = path === '/v1/blueprints' || path === '/v1/blueprints/rollback' ||
        path === '/v1/blueprints/import' || path === '/v1/blueprints/revisions';
      const inboxPath = path === INBOX_PATH;
      const eventsPath = path === WORKER_EVENTS_PATH;
      const inboxAsk = path === INBOX_ASK_PATH;
      const inboxRespond = INBOX_RESPOND_PATH.exec(path);
      const countsPath = path === COUNTS_PATH;
      // The delegated owner API is reserved as a prefix: it is matched before the static workspace handlers a relay could
      // put in front of it, and only the routes the contract names are answered. The route is the contract's own
      // descriptor - a name plus the ids its fixed path pattern matched - so this adapter never parses an id.
      const ownerWorkspace = ownerWorkspaceRoute(path);
      // Both moved with the runtime surface (design §4). They stay worker-authenticated: an execution is the agent's own
      // privileged call, and the owner routes carry the owner the relay asserts.
      const executePath = runtimeSurface && path === '/v1/runtime/execute';
      const ownerRuntimes = runtimeSurface && (path === '/api/runtimes' || path === '/api/runtimes/enroll' ||
        /^\/api\/runtimes\/[0-9a-f-]{36}\/revoke$/.test(path) || /^\/api\/runtimes\/pending\/[0-9a-f-]{36}\/deny$/.test(path));
      if (!match && !live && !turnUsage && !quickRoute && !planRoute && !boardRoute && !boardLink && !chatSettings && !image && !scope && !conversationsPath && !turnEntriesPath && !sessionsPath && !sessionPath && !work && !anyTaskPath &&
          !mcpMatch && !capabilitiesPath && !workspacePath && !dashboardPath && !globalPath && !blueprintPath && !executePath && !ownerRuntimes &&
          !inboxPath && !inboxAsk && !inboxRespond && !countsPath && !ownerWorkspace && !eventsPath) {
        throw new RequestError(404, 'not found');
      }
      const bearer = /^Bearer ([!-~]+)$/i.exec(req.headers.authorization ?? '');
      if (!bearer || !timingSafeEqual(digest(bearer[1]), expected)) {
        res.setHeader('www-authenticate', 'Bearer');
        throw new RequestError(401, 'unauthorized');
      }
      if (eventsPath) {
        if (req.method !== 'GET') {
          res.setHeader('allow', 'GET');
          throw new RequestError(405, 'method not allowed');
        }
        // A paused worker is draining, not serving. A feed over it would hold a tab on a process that is about to stop, and
        // its revisions are about to be read by a pod that is not running this one, so it is refused like any other write
        // during an update - which the relay turns into a degraded tab, never a silent one.
        if (maintenance?.paused) {
          res.setHeader('connection', 'close');
          res.setHeader('retry-after', '5');
          return reply(res, 503, { error: 'worker_updating' });
        }
        // Both halves of the worker's principal model, exactly as the delegated owner API applies them: the bearer token
        // above, and an asserted owner that is a browser owner. The scope is that owner, and neither the request nor the
        // relay can name another one.
        const owner = ownerOf(req, { code: 'membership_revoked' });
        if (!isBrowserOwner(owner)) throw new RequestError(403, 'forbidden');
        const attached = events.attach({ req, res, scope: owner });
        if (!attached.ok) {
          // Capacity, not an outage: the relay degrades to bounded polling and never latches a sign-in from this.
          res.setHeader('retry-after', String(STREAM_REFUSED_RETRY_AFTER));
          return reply(res, STREAM_REFUSED_STATUS, { error: 'stream capacity', reason: attached.reason });
        }
        return;
      }
      if (workspacePath) {
        if (!isBrowserOwner(ownerOf(req))) throw new RequestError(403, 'forbidden');
        // Only a signed `next-v2` selection is served here; every other browser surface belongs to the relay, which serves
        // its own bundled Next workspace. The sentinel names that explicitly so no caller can mistake it for a bundle, and
        // no legacy shell bytes are reachable from this route.
        const preview = workspacePreview ? workspacePreview.serve() : undefined;
        return reply(res, 200, preview ?? { format: 'bundled' });
      }
      if (quickRoute) {
        const owner = ownerOf(req);
        if (owner !== quickOwner) throw new RequestError(404, 'not found');
        if (!['GET', 'POST'].includes(req.method)) throw new RequestError(405, 'method not allowed');
        const id = quickRoute[1];
        const key = store.key({ owner, agent: agentId, id });
        if (store.piTurn(storedTurn(owner, id)) !== key) throw new RequestError(404, 'turn not found');
        const turn = await turns.branchTurn(store.sessionKey({ owner, agent: agentId }), key);
        if (!turn) throw new RequestError(404, 'turn not found');
        let decision;
        if (req.method === 'POST') {
          decision = await readJsonBody(req, 512);
          if (!['authorize', 'revoke'].includes(decision?.action) || Object.keys(decision).length !== 2 ||
              typeof decision.digest !== 'string') throw new RequestError(400, 'invalid decision');
          try {
            admission.verifyApproval({ token: req.headers[APPROVAL_HEADER], owner, agent: agentId,
              action: 'branch.' + decision.action, digest: decision.digest, skewMs: 0 });
          } catch { throw new RequestError(403, 'approval refused'); }
        }
        const result = await quick.serve(key, turn, decision);
        if (!result) throw new RequestError(404, 'not found');
        return reply(res, 200, result);
      }
      if (boardLink) {
        if (req.method !== 'GET') throw new RequestError(405, 'method not allowed');
        if (ownerOf(req) !== boardDispatch.owner) throw new RequestError(403, 'forbidden');
        const taskId = boardDispatch.ownerTaskId(boardLink[1]);
        if (!taskId) throw new RequestError(404, 'receipt unavailable');
        return reply(res, 200, { taskId, locator: boardLink[1] });
      }
      if (boardRoute) {
        const owner = ownerOf(req);
        if (owner !== boardDispatch.owner) throw new RequestError(403, 'forbidden');
        if (!['GET', 'POST'].includes(req.method)) throw new RequestError(405, 'method not allowed');
        const body = req.method === 'POST' ? await readJsonBody(req, 1024, parsePlanDecision) : undefined;
        const id = boardRoute[1];
        const origin = store.key({ owner, agent: agentId, id });
        if (store.piTurn(storedTurn(owner, id)) !== origin) throw new RequestError(404, 'turn not found');
        const turn = await turns.planPlacement(origin);
        if (!turn) throw new RequestError(404, 'turn not found');
        try {
          const context = { origin, turn, board: boardRoute[2], id: boardRoute[3] };
          return reply(res, 200, req.method === 'GET' ? boardDispatch.preview(context)
            : await boardDispatch.approve(context, body, req.headers[APPROVAL_HEADER]));
        } catch (error) {
          throw new RequestError([403, 409].includes(error.statusCode) ? error.statusCode : 503, 'Board dispatch refused');
        }
      }
      // A shared destination requires a second, explicit worker grant on the same placed turn.
      // Only a separately signed decision can file work.
      if (planRoute) {
        const owner = ownerOf(req);
        if (owner !== planGrant.owner) throw new RequestError(403, 'forbidden');
        const decision = planOffer?.[3];
        const method = planOffer && !decision ? 'GET' : 'POST';
        if (req.method !== method) {
          res.setHeader('allow', method);
          throw new RequestError(405, 'method not allowed');
        }
        const body = decision ? await readJsonBody(req, 1024, parsePlanDecision)
          : method === 'POST' ? await readJsonBody(req, 256 * 1024) : undefined;
        const clientId = planRoute[1];
        const row = storedTurn(owner, clientId);
        const origin = store.key({ owner, agent: agentId, id: clientId });
        if (store.piTurn(row) !== origin) throw new RequestError(404, 'turn not found');
        const turn = await turns.planPlacement(origin);
        if (!turn) {
          if (planPreview) throw new RequestError(403, 'plan preview unavailable');
          throw new RequestError(404, 'turn not found');
        }
        const destination = planOffer ? ledger.planOfferBoard({
          scope: store.sessionKey({ owner, agent: agentId }), originTurnId: origin, offerId: planOffer[2],
        }) : body?.declaration?.board;
        const target = sharedPlan && destination === sharedPlan.target.board ? sharedPlan.target : undefined;
        const policy = policyFor(turn, target);
        if (planPreview) {
          let result;
          try {
            result = planFilingDigest(policy.offerInput(origin, body));
          } catch {
            throw new RequestError(400, 'plan preview refused');
          }
          if (!result.ok) throw new RequestError(400, 'plan preview refused');
          return reply(res, 200, { offerId: body.offerId, digest: result.digest });
        }
        try {
          if (planOffers) {
            const input = policy.offerInput(origin, body);
            return reply(res, 200, ledger.offerSignedPlan(input, req.headers[APPROVAL_HEADER]));
          }
          if (decision) {
            const token = req.headers[APPROVAL_HEADER];
            if (!token) throw new RequestError(403, 'plan offer refused');
            const input = policy.decisionInput(origin, { ...body, offerId: planOffer[2], token });
            const result = ledger.decidePlan(input);
            if (!result.shared) return reply(res, 200, result);
            // The first transaction reserved this approval and key. Never hold SQLite over HTTP.
            const receipt = await fileSharedBatch(sharedPlan, result.shared);
            const current = await turns.planPlacement(origin);
            if (!current) throw new RequestError(409, 'plan placement changed');
            const fresh = policyFor(current, target).decisionInput(origin, { ...body, offerId: planOffer[2], token });
            return reply(res, 200, ledger.decidePlan(fresh, receipt));
          }
          const input = policy.reviewInput(origin, planOffer[2]);
          return reply(res, 200, ledger.reviewPlanOffer(input));
        } catch (error) {
          planOfferFailure(error);
        }
      }
      if (chatSettings || turnUsage) {
        const owner = ownerOf(req, { code: 'membership_revoked' });
        if (!isBrowserOwner(owner)) throw new RequestError(403, 'forbidden');
        const sessionId = store.sessionKey({ owner, agent: agentId });
        if (req.method === 'GET') return reply(res, 200, chatSettings ? await turns.settings(sessionId)
          : await turns.usage(store.piTurn(storedTurn(owner, turnUsage[1]))));
        if (chatSettings && req.method === 'PUT') {
          const body = await readJsonBody(req, 1024);
          if (!ownFields(body, 'profile') || (body.profile !== null &&
              (typeof body.profile !== 'string' || !BLUEPRINT_ID.test(body.profile)))) throw new RequestError(400, 'invalid profile');
          return reply(res, 200, await turns.setProfile(sessionId, body.profile));
        }
        res.setHeader('allow', chatSettings ? 'GET, PUT' : 'GET');
        throw new RequestError(405, 'method not allowed');
      }
      if (executePath || ownerRuntimes) {
        // An execution is decided entirely in this process: the admission token, the turn's local liveness and a receipt
        // written before dispatch. The owner routes carry the owner the relay asserts, exactly as the turn routes do.
        const asserted = ownerRuntimes ? ownerOf(req) : undefined;
        if (await workerDevice.internal(req, res, path, asserted)) return;
        throw new RequestError(404, 'not found');
      }
      if (blueprintPath) {
        // The owner's own agent volume, edited through the owner UI: the same principal rule as the global context store
        // (a browser owner of this agent, the relay's owner assertion, no new auth model), and the same shape of answer -
        // every accepted write returns the projection the panel re-renders from.
        if (!isBrowserOwner(ownerOf(req))) throw new RequestError(403, 'forbidden');
        const operation = path === '/v1/blueprints' ? 'bundle' : path.slice('/v1/blueprints/'.length);
        try {
          if (operation === 'bundle') {
            if (req.method === 'GET') return reply(res, 200, blueprintBundles.projection());
            if (req.method === 'PUT') {
              blueprintBundles.publish(await readJsonBody(req, BLUEPRINT_WIRE_LIMIT));
              return reply(res, 200, blueprintBundles.projection());
            }
            res.setHeader('allow', 'GET, PUT');
            throw new RequestError(405, 'method not allowed');
          }
          if (operation === 'revisions') {
            if (req.method !== 'GET') {
              res.setHeader('allow', 'GET');
              throw new RequestError(405, 'method not allowed');
            }
            return reply(res, 200, { revisions: blueprintBundles.revisions() });
          }
          if (operation === 'rollback' || operation === 'import') {
            if (req.method !== 'POST') {
              res.setHeader('allow', 'POST');
              throw new RequestError(405, 'method not allowed');
            }
            const body = await readJsonBody(req, BLUEPRINT_WIRE_LIMIT);
            if (operation === 'rollback') blueprintBundles.rollback(body); else blueprintBundles.importGitOps(body);
            return reply(res, 200, blueprintBundles.projection());
          }
          throw new RequestError(404, 'not found');
        } catch (error) {
          if (Number.isInteger(error?.statusCode)) throw new RequestError(error.statusCode, error.message);
          throw error;
        }
      }
      if (globalPath) {
        if (!isBrowserOwner(ownerOf(req))) throw new RequestError(403, 'forbidden');
        const undo = path.endsWith('/rollback');
        try {
          if (!undo && req.method === 'GET') return reply(res, 200, globalContext.view());
          if (req.method === (undo ? 'POST' : 'PUT')) {
            const body = await readJsonBody(req, GLOBAL_CONTEXT_WIRE_LIMIT);
            return reply(res, 200, undo ? globalContext.rollback(body) : globalContext.save(body));
          }
          res.setHeader('allow', undo ? 'POST' : 'GET, PUT');
          throw new RequestError(405, 'method not allowed');
        } catch (error) {
          if (Number.isInteger(error?.statusCode)) throw new RequestError(error.statusCode, error.message);
          throw error;
        }
      }
      if (dashboardPath) {
        const owner = ownerOf(req);
        if (!isBrowserOwner(owner)) throw new RequestError(403, 'forbidden');
        const operation = dashboardPath[1];
        const method = operation === undefined ? 'GET' : operation === 'draft' ? 'PUT' : 'POST';
        if (req.method !== method) {
          res.setHeader('allow', method);
          throw new RequestError(405, 'method not allowed');
        }
        try {
          if (operation === undefined) return reply(res, 200, dashboard.state(agentId));
          if (operation === 'draft') return reply(res, 200, dashboard.draft(agentId, await readJsonBody(req, 128 * 1024)));
          const confirmation = dashboardConfirmation(await readJsonBody(req));
          admission.verifyApproval({
            token: req.headers[APPROVAL_HEADER], action: `dashboard.${operation}`, owner, agent: agentId,
            digest: dashboardApprovalDigest(confirmation),
          });
          return reply(res, 200, dashboard[operation](agentId, confirmation.revision, confirmation));
        } catch (error) {
          if (Number.isInteger(error.statusCode)) throw new RequestError(error.statusCode, 'dashboard request rejected');
          throw error;
        }
      }
      if (ownerWorkspace) {
        // The delegated owner API: the worker's own state, read through one route a consumer forwards rather than
        // re-projects. Authentication is the ordinary worker bearer token; the owner is asserted by the relay, never chosen
        // by the client; and only a browser owner has a workspace to read - a messaging or device principal has none.
        const owner = ownerOf(req, { code: 'membership_revoked' });
        if (!isBrowserOwner(owner)) throw new RequestError(403, 'forbidden');
        const query = new URLSearchParams(new URL(req.url, 'http://local.invalid').search);
        const answer = await delegatedAnswer(() => ownerWorkspaceApi.read({
          route: ownerWorkspace.route, params: ownerWorkspace, method: req.method, query, owner,
        }));
        for (const [name, value] of Object.entries(answer.headers ?? {})) res.setHeader(name, value);
        return reply(res, answer.status, answer.body);
      }
      if (countsPath) {
        if (req.method !== 'GET') {
          res.setHeader('allow', 'GET');
          throw new RequestError(405, 'method not allowed');
        }
        // The same aggregate the delegated owner API answers, read here through it, so `/v1/workspace/counts` and
        // `/v1/owner-workspace/counts` cannot disagree while both are served. Two aggregates over the state this pod already
        // owns, both scoped by the owner the relay asserted: the Task counts come from the ledger and the Inbox counts from
        // the ledger's open items plus this owner's open questions. Nothing here counts a bounded fence, so a count is a
        // total for the scope rather than the length of a page.
        const owner = ownerOf(req, { code: 'membership_revoked' });
        return reply(res, 200, delegatedAnswer(() => ownerWorkspaceApi.read({ route: 'counts', method: 'GET', owner })).body);
      }
      if (inboxPath || inboxRespond || inboxAsk) {
        const owner = ownerOf(req, { code: 'membership_revoked' });
        if (inboxPath) {
          if (req.method !== 'GET') {
            res.setHeader('allow', 'GET');
            throw new RequestError(405, 'method not allowed');
          }
          // This owner's own items, open first and then the recent ones: the same list, from the state that owns it. A read
          // is ordinary traffic too, so it drains what is owed for the same reason an admission does: an item answered while
          // the pod is up must not wait for a restart to have its continuation admitted.
          const questions = inboxAnswer(() => inbox.list({ owner, agent: agentId }));
          void drainInbox();
          return reply(res, 200, { questions });
        }
        if (req.method !== 'POST') {
          res.setHeader('allow', 'POST');
          throw new RequestError(405, 'method not allowed');
        }
        const body = await readJsonBody(req);
        if (inboxAsk) {
          // The tool-call direction, still inside the turn: the relay resolved which owner asked and asserts it here, and
          // this pod decides whether that owner's turn exists and is its own. Nothing about the answer path is reachable
          // from here, and nothing here needs the relay: the question is this pod's own state.
          const idem = req.headersDistinct['idempotency-key'];
          if (!ownFields(body, 'turnId', 'prompt') || typeof body.turnId !== 'string' || !STORED_TURN_KEY.test(body.turnId)) {
            throw new RequestError(400, 'invalid question');
          }
          if (idem?.length !== 1 || !IDEMPOTENCY_KEY.test(idem[0])) throw new RequestError(400, 'invalid question');
          // A parent turn this pod does not hold, belongs to another agent, or holds for an owner it does not serve is one
          // answer: the same 404, so a caller cannot probe for another owner's turn by asking about it.
          const parent = store.scopeOf({ turnId: body.turnId });
          if (!parent || parent.agent !== agentId || parent.owner !== owner || !owners.has(parent.owner)) {
            throw new RequestError(404, 'turn not found');
          }
          return reply(res, 200, inboxAnswer(() => inbox.ask({
            agent: agentId, owner: parent.owner, parentTurn: body.turnId, parentClientId: parent.id,
            prompt: body.prompt, idempotencyKey: idem[0],
          })));
        }
        // `{answer}` or `{decline:true}`, and nothing else. The receipt is the record: a replay returns it and opens no
        // second continuation, and a different judgement of a closed item is a conflict.
        const answer = ownFields(body, 'answer') && typeof body.answer === 'string' && body.answer.length > 0 &&
          body.answer.length <= MAX_INBOX_ANSWER && body.answer.trim().length > 0 ? body.answer
          : ownFields(body, 'decline') && body.decline === true ? null : undefined;
        if (answer === undefined) throw new RequestError(400, 'invalid answer');
        return reply(res, 200, inboxAnswer(() => inbox.respond({ owner, agent: agentId, id: inboxRespond[1], answer })));
      }
      if (capabilitiesPath) {
        if (req.method !== 'GET') {
          res.setHeader('allow', 'GET');
          throw new RequestError(405, 'method not allowed');
        }
        // Read-only and already bounded: names, descriptions, relative paths and sizes, never contents or secrets.
        return reply(res, 200, await capabilities());
      }
      if (mcpMatch) {
        const action = mcpMatch[1] ?? '';
        if (req.method === 'GET' && action === '') {
          return reply(res, 200, { servers: mcp.status(), error: mcp.configError ?? null, config: await mcp.configText() });
        }
        if (req.method === 'PUT' && action === 'config') {
          // The config text is limited to 128 KiB by setConfig; the JSON envelope escapes its quotes and newlines.
          const body = await readJsonBody(req, 512 * 1024);
          if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.text !== 'string') throw new RequestError(400, 'invalid config');
          let result;
          try {
            result = await mcp.setConfig(body.text);
          } catch (failure) {
            if (failure instanceof McpConfigError) throw new RequestError(400, failure.message);
            throw failure;
          }
          return reply(res, result.error ? 400 : 200, { ...result, servers: mcp.status() });
        }
        if (req.method === 'POST' && action === 'sign-in') {
          const body = await readJsonBody(req);
          if (!body || typeof body.server !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(body.server)) throw new RequestError(400, 'invalid server');
          return reply(res, 200, await mcp.signIn(body.server));
        }
        if (req.method === 'POST' && action === 'callback') {
          const body = await readJsonBody(req);
          if (!body || typeof body.code !== 'string' || typeof body.state !== 'string') throw new RequestError(400, 'invalid callback');
          return reply(res, 200, await mcp.completeSignIn(body.state, { code: body.code, state: body.state }));
        }
        res.setHeader('allow', action === '' ? 'GET' : 'POST, PUT');
        throw new RequestError(405, 'method not allowed');
      }
      if (anyTaskPath) {
        // The owner routes of a Task are this pod's own state now (design §9). Each one derives its scope from the owner the
        // relay established, never from the request, and answers the same shape the browser already reads: the relay's six
        // handlers are proxies from here on.
        const owner = ownerOf(req, { code: 'membership_revoked' });
        const scope = store.sessionKey({ owner, agent: agentId });
        const query = new URLSearchParams(new URL(req.url, 'http://local.invalid').search);
        if (taskItems) {
          if (req.method !== 'GET') {
            res.setHeader('allow', 'GET');
            throw new RequestError(405, 'method not allowed');
          }
          const viewerOpts = { viewer: owner, activeOwners: owners };
          return reply(res, 200, delegatedAnswer(() => ({
            items: ledger.openItems(scope, viewerOpts),
            resolved: ledger.resolvedItems(scope, viewerOpts),
          })));
        }
        if (taskEvents) {
          if (req.method !== 'GET') {
            res.setHeader('allow', 'GET');
            throw new RequestError(405, 'method not allowed');
          }
          return reply(res, 200, delegatedAnswer(() => ({
            events: ledger.notices(scope, { viewer: owner, activeOwners: owners }),
          })));
        }
        if (taskCollection) {
          if (req.method !== 'GET') {
            res.setHeader('allow', 'GET');
            throw new RequestError(405, 'method not allowed');
          }
          // Active work and History are separate reads: terminal traffic can never crowd active Tasks out of the view, and
          // History is filtered and paged by the ledger rather than by the browser. The filters are parsed by the delegated
          // owner API's own parser, so the legacy route and `/v1/owner-workspace/tasks` accept the same query.
          const { status, blueprint, text, cursor } = delegatedAnswer(() => parseTaskListQuery(query));
          const viewerOpts = { viewer: owner, activeOwners: owners };
          const history = delegatedAnswer(() => ledger.history(scope, { status, blueprint, text, cursor, ...viewerOpts }));
          return reply(res, 200, {
            active: delegatedAnswer(() => ledger.active(scope, Date.now(), viewerOpts)),
            history: history.tasks,
            ...(history.nextCursor && { historyCursor: history.nextCursor }),
            blueprints: ledger.blueprints(scope),
          });
        }
        const [, taskId, action, itemId] = taskOwner;
        if (action === undefined) {
          if (req.method !== 'GET') {
            res.setHeader('allow', 'GET');
            throw new RequestError(405, 'method not allowed');
          }
          const detail = delegatedAnswer(() => ledger.get(scope, taskId, Date.now(), { viewer: owner, activeOwners: owners }));
          if (!detail) throw new RequestError(404, 'task not found');
          if (query.get('details') === '1') {
            // The execution view and its prompt evidence are one read of the same execution: the composition a model was
            // prepared with belongs to the transcript it produced, and a second route would let the two disagree.
            const [detailed, evidence] = await Promise.all([tasks.detailedTranscript(taskId), tasks.promptEvidence(taskId)]);
            return reply(res, 200, { ...detailed, evidence });
          }
          if (query.has('image')) {
            const ref = /^([1-9][0-9]{0,15})\.(0|[1-9][0-9]{0,5})$/.exec(query.get('image'));
            if (!ref || !Number.isSafeInteger(Number(ref[1]))) throw new RequestError(404, 'image not found');
            const blob = await tasks.transcriptImage(taskId, Number(ref[1]), Number(ref[2]));
            if (!blob) throw new RequestError(404, 'image not found');
            res.writeHead(200, {
              'content-type': blob.mimeType, 'content-length': blob.data.length, 'cache-control': 'no-store',
              'x-content-type-options': 'nosniff',
            });
            return res.end(blob.data);
          }
          const state = boardDispatch?.taskState(owner, taskId);
          if (state) detail.boardDispatch = state;
          const [transcript, evidence] = await Promise.all([
            tasks.transcript(taskId, { showLive: query.get('live') === '1' && detail.status === 'running' }).catch(() => undefined),
            tasks.promptEvidence(taskId),
          ]);
          return reply(res, 200, {
            task: detail,
            ...(transcript?.transcript && { transcript: transcript.transcript }),
            ...(transcript?.live && { live: transcript.live }),
            evidence,
          });
        }
        if (req.method !== 'POST') {
          res.setHeader('allow', 'POST');
          throw new RequestError(405, 'method not allowed');
        }
        if (action === 'cancel') {
          let result;
          try {
            result = ledger.cancel(scope, taskId);
          } catch (error) {
            if (error?.statusCode === 404) throw new RequestError(404, 'task not found');
            throw new RequestError(409, 'task is already terminal');
          }
          // The ledger cancellation is final; aborting the durable conversation behind it is an owed, retried step that the
          // scheduler discharges and the Task reports as pending until it is.
          if (result.abortPending) void tasks.abort({ ...ledger.task(taskId) }).then(outcome =>
            outcome.outcome === 'discharged'
              ? ledger.dischargeAbort({ taskId, reason: outcome.reason })
              : ledger.retryAbort({ taskId }),
          ).catch(() => {});
          return reply(res, 200, result.task);
        }
        if (action === 'release-hold') {
          const request = hasBody(req) ? await readJsonBody(req, 512) : {};
          if (!ownFields(request) && !ownFields(request, 'holdEpoch')) throw new RequestError(400, 'invalid release');
          let result;
          try {
            result = ledger.releaseHold({ taskId, scope, holdEpoch: request.holdEpoch });
          } catch (error) {
            if (error?.statusCode === 404) throw new RequestError(404, 'task not found');
            if (error?.statusCode === 409) throw new RequestError(409, 'hold changed', error?.code ?? 'not_held');
            throw new RequestError(error?.statusCode ?? 400, 'task request rejected');
          }
          return reply(res, 200, result.task);
        }
        // `{answer}`, `{decline:true}`, or `{choiceId, offerRevision?, answer?}` with mandatory exact-action approval verification.
        const body = await readJsonBody(req, MAX_TASK_BODY_BYTES);
        const parsed = normalizeRespondPayload(body, { maxAnswer: MAX_TASK_INPUT });
        if (!parsed) throw new RequestError(400, 'invalid answer');
        const digest = inboxDecisionDigest({
          taskId,
          itemId,
          offerRevision: parsed.offerRevision ?? null,
          action: parsed.action,
          choiceId: parsed.choiceId ?? null,
          answer: parsed.answer,
        });
        try {
          admission.verifyApproval({
            token: req.headers[APPROVAL_HEADER],
            action: 'inbox.respond',
            owner,
            agent: agentId,
            digest,
          });
        } catch (error) {
          if (Number.isInteger(error?.statusCode)) throw new RequestError(error.statusCode, 'task request rejected');
          throw error;
        }
        const targetTask = ledger.task(taskId);
        const targetItem = ledger.inboxItem(itemId);
        if (!targetTask || !targetItem || targetItem.task_id !== taskId) {
          throw new RequestError(404, 'task request rejected');
        }
        try {
          return reply(
            res,
            200,
            ledger.respond(scope, itemId, parsed.answer, Date.now(), {
              decline: parsed.action === 'decline',
              choiceId: parsed.choiceId,
              offerRevision: parsed.offerRevision,
              actor: owner,
              actorKind: 'human',
              approvalDigest: digest,
              activeOwners: owners,
            }),
          );
        } catch (error) {
          if (Number.isInteger(error?.statusCode)) throw new RequestError(error.statusCode, 'task request rejected', error?.code);
          throw error;
        }
      }
      if (work) {
        if (req.method !== 'GET') {
          res.setHeader('allow', 'GET');
          throw new RequestError(405, 'method not allowed');
        }
        const [, scope, id] = work;
        if (id === undefined) reply(res, 200, { sessions: await workSessions.list(scope) });
        else {
          const session = await workSessions.get(scope, id);
          if (!session) throw new RequestError(404, 'work session not found');
          reply(res, 200, { session });
        }
        return;
      }
      if (scope) {
        if (req.method !== 'GET') {
          res.setHeader('allow', 'GET');
          throw new RequestError(405, 'method not allowed');
        }
        // Only this worker's own agent answers here, and the caller must already hold this worker's bearer token. The
        // relay uses it to resolve the turn a Task or an Inbox question is scoped to and still applies its own config
        // ceiling to the owner it names. The owner has to be one this worker serves, exactly as every other read requires:
        // a row admitted under a principal the operator has since removed is not an answer this surface hands out.
        const resolved = store.scopeOf({ turnId: scope[1] });
        if (!resolved || resolved.agent !== agentId || !owners.has(resolved.owner)) throw new RequestError(404, 'turn not found');
        return reply(res, 200, { owner: resolved.owner, id: resolved.id });
      }
      if (turnEntriesPath) {
        // A bounded batch of exactly what a conversation transcript needs: the text this owner's turn carried and the
        // reply recorded for it. Nothing else on the row is projected - no tool arguments, no tool output, no image
        // reference - because a transcript of a conversation is not a transcript of the model's work.
        if (req.method !== 'POST') {
          res.setHeader('allow', 'POST');
          throw new RequestError(405, 'method not allowed');
        }
        const owner = ownerOf(req, { code: 'membership_revoked' });
        const body = await readJsonBody(req, 64 * 1024);
        if (!ownFields(body, 'ids') || !Array.isArray(body.ids) || body.ids.length === 0 || body.ids.length > MAX_TURN_ENTRY_BATCH) {
          throw new RequestError(400, 'invalid turn entries request');
        }
        const ids = [...new Set(body.ids)];
        if (ids.some(id => typeof id !== 'string' || !ID.test(id))) throw new RequestError(400, 'invalid turn entries request');
        const entries = ids.flatMap(id => {
          const entry = store.entry({ owner, agent: agentId, id });
          if (!entry) return [];
          return [{
            id: entry.id, status: entry.status, text: entry.text, createdAt: entry.createdAt,
            ...(typeof entry.reply === 'string' && { reply: entry.reply }),
          }];
        });
        return reply(res, 200, { entries });
      }
      if (live || image || conversationsPath || sessionsPath || sessionPath) {
        if (req.method !== 'GET') {
          res.setHeader('allow', 'GET');
          throw new RequestError(405, 'method not allowed');
        }
        const owner = ownerOf(req, { code: 'membership_revoked' });
        if (conversationsPath) {
          // The same projection the relay served from its own store: this owner's turns, newest last, bounded. A turn that
          // is still pending is reconciled with Pi first, because the row is a projection and nothing else polls a turn
          // whose browser went away: a reload must show the truth, not what the last poll happened to record.
          const projected = [];
          for (const entry of store.history({ owner, agent: agentId })) {
            if (entry.status !== 'pending') {
              projected.push(entry);
              continue;
            }
            const row = store.row({ owner, agent: agentId, id: entry.id });
            let live;
            try {
              const current = row && await turns.get(store.piTurn(row));
              if (!current) {
                projected.push(entry);
                continue;
              }
              record(owner, entry.id, current);
              live = current.status === 'pending' ? current.live : undefined;
            } catch {
              projected.push(entry);
              continue;
            }
            const fresh = store.entry({ owner, agent: agentId, id: entry.id }) ?? entry;
            projected.push(live === undefined ? fresh : { ...fresh, live });
          }
          // The settled rows' token aggregates: what the row already carries, plus a bounded number of rows recorded before
          // the field existed or whose ledger read failed. Each costs one Pi read at most once, and never one per rendered
          // turn on the browser.
          let backfill = MAX_USAGE_BACKFILL;
          const listed = [];
          for (const row of projected) {
            if (row.status === 'pending' || backfill <= 0) {
              listed.push(row);
              continue;
            }
            const outcome = await captureUsage(owner, row.id);
            if (outcome === 'settled') {
              listed.push(row);
              continue;
            }
            backfill -= 1;
            listed.push(outcome === 'recorded'
              ? store.entry({ owner, agent: agentId, id: row.id }) ?? row : row);
          }
          reply(res, 200, { turns: await Promise.all(listed.map(row => turnView(owner, row.id, row))) });
          return;
        }
        if (sessionsPath || sessionPath) {
          // The Sessions projection for this owner's own scope, the same payload the relay forwarded from
          // `/v1/work-sessions/:scope` before the split. A work session's parent turn is stored under the scoped key Pi
          // admitted it with, so it is resolved back to the client-visible ID the browser knows. The scope itself is
          // derived here, never taken from the request, so an owner can never address another owner's sessions.
          const sessionScope = store.sessionKey({ owner, agent: agentId });
          const parentOf = summary => {
            const turnId = summary?.parentTurnId;
            if (typeof turnId !== 'string') return undefined;
            // A turn admitted under a relay-scoped key is resolved back to the ID the browser knows. A caller that admitted
            // it under the client-visible ID itself is already there; a scoped key this store does not hold is not shown
            // at all, because its owner cannot be told which turn it belongs to.
            const parentTurnId = /^[0-9a-f]{64}$/.test(turnId)
              ? store.visibleTurnId({ owner, agent: agentId, turnId })
              : ID.test(turnId) ? turnId : undefined;
            return parentTurnId === undefined ? undefined : { ...summary, parentTurnId };
          };
          if (sessionPath) {
            const found = await workSessions.get(sessionScope, sessionPath[1]);
            const session = found && parentOf(found);
            if (!session) throw new RequestError(404, 'work session not found');
            reply(res, 200, { session });
            return;
          }
          const list = await workSessions.list(sessionScope);
          reply(res, 200, { sessions: list.flatMap(summary => { const mapped = parentOf(summary); return mapped ? [mapped] : []; }) });
          return;
        }
        const row = storedTurn(owner, (live ?? image)[1]);
        if (live) {
          // Live snapshots are process-local. A worker that has already recorded one in its turn store serves that;
          // otherwise the running turn's Pi snapshot is the same worker-local state, read through the owner's row.
          const snapshot = store.live({ owner, agent: agentId, id: row.client_id });
          if (snapshot !== undefined) return reply(res, 200, { live: snapshot });
          const running = await turns.get(store.piTurn(row));
          if (running.status !== 'pending' || running.live === undefined) throw new RequestError(404, 'live turn not found');
          return reply(res, 200, { live: running.live });
        }
        const blob = store.image({ owner, agent: agentId, id: row.client_id, index: Number(image[2]) });
        if (!blob) throw new RequestError(404, 'image not found');
        res.writeHead(200, {
          'content-type': blob.mimeType, 'content-length': blob.data.length, 'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        });
        return res.end(blob.data);
      }
      if (req.method === 'PUT') {
        const owner = ownerOf(req);
        // The images a pasted turn carries are bounded here, once, before anything downstream sees them.
        const body = await readTurn(req, MAX_TURN_BODY_BYTES);
        const images = turnImages(body.images);
        const documents = turnDocuments(body.documents);
        // Two turn IDs travel, and they are different keys on purpose. `:id` is the relay-scoped key: it is what the
        // admission token binds, what Pi admits the turn under, and what keeps two owners' identical client IDs apart.
        // `clientId` is the turn the owner was shown, and it is what the store - and so every client-facing read - is
        // addressed by. A relay that predates the split sent only the scoped key, and its turns stay addressed by it.
        const clientId = body.clientId ?? match[1];
        // Refused before anything is admitted: a client ID the relay owns must never become a Pi turn or a row, and the
        // relay's own continuation says so explicitly.
        if (!owner.startsWith('device:') && CONTINUATION_ID.test(clientId) && body.continuation !== true) {
          throw new RequestError(409, 'turn ID was already used');
        }
        const tokenOwner = admissionOwner(req, { turn: match[1], agent: agentId, input: body.text });
        if (tokenOwner !== owner) throw new RequestError(403, 'admission refused');
        // The admission binds `:id`; the row is keyed from `clientId`. If the two were allowed to disagree, one token could
        // admit two rows under two client ids, and `/v1/turns/:id/scope` would then answer nothing for the turn the token
        // named. So the second ID has to be exactly the one `:id` was derived from, computed with the turn store's own
        // helper. The documented legacy shape - a relay that predates the split - sends no `clientId` at all, and there the
        // one ID is both: the store keys it under `:id` itself and files `pi_turn` as `:id`, so there is no second ID to
        // disagree. That case is the only one that skips this check, and it is only reachable when `clientId` is absent.
        if (Object.hasOwn(body, 'clientId') && match[1] !== webKey('web', owner, agentId, clientId)) {
          throw new RequestError(403, 'admission refused');
        }
        // Task notices are selected and claimed here, in the process that owns both the ledger and the turn (design §6,
        // §9). The caller has no notice contract at all: the body is the pod's own from this point, and only this
        // admission can say which notices the turn it admits actually carried. The claim names the turn by the same stored
        // key the authority (`turn_notices`) uses, so it survives the gap between Pi admitting the turn and the row that
        // records it.
        const turnKey = store.key({ owner, agent: agentId, id: clientId });
        const observed = {};
        const result = await turns.put(match[1], documents.length > 0 ? { ...body, documents } : images.length > 0 ? { ...body, images } : body, {
          observed,
          claim: () => ({
            turn: turnKey,
            notes: selectNotices(ledger, {
              workSessions: body.workSessions, sessionId: body.sessionId, turn: turnKey, piTurn: match[1],
              beforeAdmission: true, viewer: owner, activeOwners: owners,
            }),
          }),
        });
        // The turn store is the durable owner-side record. It is written only after the turn service accepted the turn,
        // so a refused admission (wrong session, room audience, prepared request) never leaves a phantom row behind.
        try {
          // The token the relay minted is stored with the row it admitted, and it goes nowhere else: no reply, no log, no
          // error body. It is what the in-pod runtime tool presents later in this turn.
          //
          // Project only Pi's exact receipt and only while its ledger reservation still exists. A replay with neither
          // a reservation nor an authority row has no local record to repair (e.g. a restored application ledger).
          const receipt = observed.noticeReceipt;
          const claimed = receipt?.turn === turnKey ? ledger.noticeClaimsFor(turnKey) : [];
          store.admit({
            owner, agent: agentId, clientId, piTurn: match[1], text: body.text, continuation: body.continuation === true,
            admission: req.headers[ADMISSION_HEADER],
            notices: claimed.filter(seq => receipt.seqs.includes(seq)), recoverNotices: true,
            ...(images.length > 0 && { images }),
          });
        } catch (error) {
          if (error?.statusCode === 409) throw new RequestError(409, 'turn ID already used');
          if (error?.statusCode) throw new RequestError(error.statusCode, error.message);
          throw error;
        }
        record(owner, clientId, result);
        // The delivery stamp is a projection of `turn_notices`, which the admission above wrote in the turn's own
        // transaction. `turn_notices` is the authority; this only advances the ledger's copy of the same fact, keyed by the
        // submission that carried it, and releases the claim that reserved the sequence (design §6, §11 D8).
        stampCarried({
          ledger, turns: store, owner, agent: agentId, clientId, submissionId: observed.submissionId, turn: turnKey,
          legacyReplay: observed.noticeReceipt === undefined,
        });
        // An answered question owes a continuation, and `MANOLO_INBOX_DRAIN_MS=0` leaves no tick to admit it (design §8
        // "Handoff windows"). Ordinary traffic is then the guarantee: a completed admission drains what is owed, so an
        // answer committed while the pod is up is picked up here rather than at the next restart. `void`-ed because the
        // drain owns its own failures and this reply must not wait on another owner's intent.
        void drainInbox();
        reply(res, result.status === 'pending' ? 202 : 200, result);
      } else if (req.method === 'GET') {
        const owner = ownerOf(req, { code: 'membership_revoked' });
        // A client-facing read names the turn the way its owner knows it; the stored row holds the scoped key Pi admitted
        // it under, so Pi is read first and its state recorded. The reply is then the projection itself, which is what the
        // store is authoritative for: the transcript keeps image references and the bytes are served by the image route.
        const row = storedTurn(owner, match[1]);
        const result = await turns.get(store.piTurn(row));
        record(owner, match[1], result);
        // The turn's token aggregate is read here, at the one read that sees the settle, and kept on the row for the
        // history that reloads next: the status line shows it without a per-turn request, and a reload shows the same
        // totals this reply showed. A turn that is still pending reports no total, because it has not finished spending.
        if (result.status !== 'pending') await captureUsage(owner, match[1]);
        const view = store.turn({ owner, agent: agentId, id: match[1], includeActivity: true }) ?? {};
        // The execution detail can carry its prompt evidence, so a Conversation turn's detail and its composition are one
        // answer about one submission. It is named by the turn Pi admitted (the scoped key the `Turns` document is filed
        // under), and it is scoped to that turn's own placed submission inside the turn service. It is a read of its own
        // because this route is also polled while a turn streams: the evidence costs a durable read and is stable while the
        // turn runs, so a caller asks for it once it is looking at the execution, not on every poll.
        const wantsEvidence = new URLSearchParams(new URL(req.url, 'http://local.invalid').search).get('evidence') === '1';
        const evidence = wantsEvidence
          ? await turns.promptEvidence(store.piTurn(row), { terminal: result.status !== 'pending' }) : undefined;
        return reply(res, 200, {
          ...await turnView(owner, match[1], view),
          ...(result.status === 'pending' && result.live !== undefined && { live: result.live }),
          ...(evidence !== undefined && { evidence }),
        });
      } else {
        res.setHeader('allow', 'GET, PUT');
        throw new RequestError(405, 'method not allowed');
      }
    } catch (error) {
      if (res.destroyed) return;
      if (!req.readableEnded) res.setHeader('connection', 'close');
      if (error instanceof RequestError) reply(res, error.status, { error: error.message, ...(error.code && { code: error.code }) });
      else {
        console.error('Manolo worker request failed.');
        reply(res, 500, { error: 'worker request failed' });
      }
    } finally {
      if (write) maintenance.writes--;
    }
  });
  // Started by the listener once the harness is resumed: the drain admits real turns, so it cannot run before the turn
  // service can. Attached rather than returned separately because the server is what owns this process's lifetime.
  server.startInbox = startInbox;
  return server;
}

async function main() {
  const cfg = loadConfig(process.env);
  // The Board token is write-only and read exactly once, here. It is removed from this process's own environment before any
  // subprocess integration exists (MCP servers, coding tools, git, a Task child), so no child can inherit it; the shell's
  // allowlist refuses to name it below, and that check reads config, not the environment it was just removed from.
  const dispatchSecrets = [cfg.sharedPlan?.token, cfg.dispatchGrant?.token, process.env.MANOLO_BOARD_DISPATCH_KEY,
    ...new Set(cfg.dispatchGrant?.assignments?.map(g => g.token))];
  delete process.env.MANOLO_SHARED_PLAN_TOKEN;
  delete process.env.MANOLO_BOARD_TASK_TOKEN;
  delete process.env.MANOLO_BOARD_DISPATCH_TOKEN;
  delete process.env.MANOLO_BOARD_DISPATCH_KEY;
  delete process.env.MANOLO_BOARD_DISPATCH;
  // The Blueprint source: this agent's own bundle store when an owner has published one, and the GitOps bundle the
  // deployment mounts until then. Nothing is copied at boot; a local revision that cannot be read fails startup exactly as
  // an invalid GitOps bundle always has, rather than being silently replaced by one.
  let blueprintBundles;
  const profileResolver = { resolve: profiles => new Map(profiles) };
  try {
    blueprintBundles = openBlueprintSource({
      dataDir: cfg.dataDir, gitopsDir: process.env.MANOLO_BLUEPRINTS_DIR, legacy: process.env.MANOLO_WORK_BLUEPRINTS,
      resolveProfiles: profiles => profileResolver.resolve(profiles),
      // A provenance warning is a fact about this agent's volume, not a failure: the replica log carries it.
      log: message => console.warn(message),
    });
  } catch (error) { throw new ConfigurationError(error.message); }
  let bundles, meminiConfig;
  try {
    bundles = blueprintBundles.effective().bundles;
    meminiConfig = readMeminiConfig(process.env);
  } catch (error) { throw new ConfigurationError(error.message); }
  const { blueprints, profiles: declaredProfiles } = bundles;
  const runtime = await createWorkerModels(cfg, process.env,
    [...declaredProfiles.values()].map(profile => profile.model)).catch(error => {
    // A proxy catalog mismatch is a configuration fact, not a credential detail. Surface it so the operator can fix the
    // alias; everything else keeps the generic message that never echoes environment values.
    if (error?.code === 'MANOLO_MODEL_PROXY_LIMITS' || error?.message === 'The model proxy does not serve the configured model.') {
      throw new ConfigurationError(error.message);
    }
    throw new ConfigurationError('Invalid MANOLO_PROVIDER, MANOLO_MODEL, MANOLO_THINKING_LEVEL, or missing upstream API key.');
  });
  const { models, model, thinkingLevel, apiKey, credentialEnv } = runtime;
  // A declared profile this worker cannot reach is dropped before anything can select it. A Task pinned to one is
  // refused at dispatch with an actionable reason rather than running on a substituted model.
  const profiles = resolveProfiles({ models, model, thinkingLevel, profiles: declaredProfiles });
  // The catalog a locally published bundle is resolved against is the same one this worker just built: a profile the
  // served models do not include leaves its Blueprint unavailable, with that reason, rather than being substituted.
  profileResolver.resolve = declared => resolveProfiles({ models, model, thinkingLevel, profiles: declared });
  let subscriptionUsage;
  try {
    subscriptionUsage = createSubscriptionUsage({ model, profiles, url: process.env.MANOLO_SUBSCRIPTION_PROMETHEUS_URL,
      mappings: process.env.MANOLO_SUBSCRIPTION_MODEL_MAP });
  } catch (error) { throw new ConfigurationError(error.message); }
  // A Task Blueprint whose profile this worker cannot resolve is not discoverable at all.
  const taskBlueprints = new Map([...blueprints].filter(([, blueprint]) =>
    blueprint.role !== 'conversation' && (!blueprint.profile || profiles.has(blueprint.profile.id))));
  // Only truly legacy text Blueprints stay reachable through delegate_work. A configured bundle Task must not run as an
  // ungoverned work-session child with no tools, repository, finish, or profile policy.
  const legacyWorkBlueprints = new Map([...taskBlueprints].filter(([, blueprint]) => blueprint.legacy === true));
  const registry = createRegistry();
  // A machine-only run may not dispatch tools. Installed before `Harness.open()` and left in the worker's default selection,
  // it guards every conversation this worker runs without writing any conversation's agent document.
  const toolGuard = installToolGuard(registry);
  // A Conversation on a large-window model evicts its oldest complete turns at the request boundary instead of
  // summarizing them (GLOSSARY: Context cut). Installed before `Harness.open()` and left in the worker's default
  // selection; it affects only the conversations the turn admission marks.
  const contextPrune = installConversationContext(registry, { config: cfg.contextPrune });
  // What each model request was prepared to carry - the replayed system prompt and the canonical tool declarations, as
  // hashes - linked to its own generation. Installed directly after the cut, so it observes the request the cut produced;
  // it never rewrites the request and adds no tool. The cut's own budget function is bound here, so a link's budget is the
  // policy this conversation is actually trimmed by, not a copy of the offline report's numbers.
  const promptEvidence = installPromptEvidence(registry, { budget: contextPrune.budget });
  // The shell never receives a credential, whatever the operator lists. The Board token is on this list for the same reason
  // as the others - it is a bearer credential, even though it can only write lifecycle rows - and the loop that uses it
  // reads it from config rather than from the environment a shell could see.
  for (const name of [credentialEnv, 'MANOLO_AGENT_TOKEN', 'MEMINI_API_KEY', 'MANOLO_BOARD_TASK_TOKEN',
    'MANOLO_BOARD_DISPATCH', 'MANOLO_BOARD_DISPATCH_KEY', 'MANOLO_BOARD_DISPATCH_TOKEN']) {
    if (name !== undefined && cfg.bashEnv.includes(name)) {
      throw new ConfigurationError(`MANOLO_BASH_ENV cannot pass ${name} to the shell.`);
    }
  }
  // Photon runs in a worker thread that exits when idle, so the wasm memory is released between images.
  const images = await createNodePhotonImages();
  if (cfg.codingTools) installCodingTools(registry, { images, env: cfg.bashEnv, timeoutSeconds: cfg.timeoutSeconds });
  // Fits the images of every result the model gets, not just `read`: MCP tools, browser screenshots and code mode.
  registry.install(createFitImagesExtension(images));
  // Open all pod state after taking the writer lock, including the dashboard shared by the tool and owner HTTP surface.
  process.umask(0o077);
  await mkdir(cfg.dataDir, { recursive: true, mode: 0o700 });
  await mkdir(cfg.workspaceDir, { recursive: true, mode: 0o700 });
  const lock = lockWriter(cfg.dataDir);
  const dashboardDb = new DatabaseSync(join(cfg.dataDir, 'dashboard.sqlite'));
  const dashboard = createDashboard(dashboardDb);
  const globalContext = openGlobalContext(cfg.dataDir);
  installRelayTools(registry, cfg);
  // Keep the existing tool exposure (live deployments with a relay, or an explicit fixture opt-in).
  if (cfg.relay) installDashboardTool(registry, { agentId: cfg.agentId, dashboard });
  installBrowserTools(registry, { endpoint: cfg.browserCdp });
  // The tool inventory is built once, before the listener and the turn store exist, so the `runtime_exec` tool reaches the
  // device module through this holder. It calls that module in this process (design §4), presenting the admission token
  // this worker stored when the relay admitted the turn - never a token of its own and never an HTTP hop to itself.
  const runtimeHost = { execute: async () => ({ status: 'denied' }), rtk: () => undefined };
  // A worker that hosts paired machines offers the tool; so does one configured with a relay URL, whose capability
  // inventory an operator and a Task Blueprint pin. A worker with neither has no runtime to offer.
  const runtimeExec = cfg.relay || cfg.runtimeAgent === cfg.agentId
    ? installRuntimeTools(registry, { execute: args => runtimeHost.execute(args) })
    : undefined;
  // Only offered when the operator configured a machine to work on; the pod stays the default environment.
  const remoteTargets = createRemoteTargets({ targets: cfg.remoteTargets });
  if (cfg.remoteTargets.size > 0) installWorkspaceTools(registry, { targets: remoteTargets });
  // RTK on shell commands (`src/rtk-rewrite.mjs`). Installed before `Harness.open()` and left in the worker's default
  // selection, so a chat run, a Task child and a `codemode` script are rewritten the same way without touching any
  // conversation's agent document. The paired-machine probe reads `runtimeHost`, which the HTTP surface fills later: a
  // `runtime_exec` call cannot arrive before it exists.
  installRtkRewrite(registry, { deviceRtk: name => runtimeHost.rtk(name), remoteTargets });
  const mcp = await createMcp({
    dataDir: cfg.dataDir, workspaceDir: cfg.workspaceDir, registry, env: process.env, publicUrl: cfg.publicUrl,
    codemode: cfg.codemode,
  });
  await mcp.start();
  // A secret an MCP server needs must not also be readable from the agent's own shell.
  for (const name of mcp.referencedEnv) {
    if (cfg.bashEnv.includes(name)) throw new ConfigurationError(`MANOLO_BASH_ENV cannot pass ${name}, which an MCP server uses.`);
  }
  const redact = redactSecrets([cfg.token, apiKey, meminiConfig?.apiKey, cfg.board?.token, ...dispatchSecrets, ...mcp.secrets].filter(Boolean));
  // Rebuild for each prompt or inventory: MCP servers may have reloaded their environment since startup.
  const capabilityRedact = text => redactSecrets([cfg.token, apiKey, meminiConfig?.apiKey, cfg.board?.token, ...dispatchSecrets, ...mcp.secrets].filter(Boolean))(text);
  async function readGlobalContext({ revision, workspaceDir, tools, invokedSkill, privateTurn = false }) {
    const snapshot = revision ? globalContext.read(revision) : undefined;
    const canRead = tools === undefined ? cfg.codingTools : tools.some(tool => (tool.name ?? tool) === 'read');
    const skills = privateTurn || canRead ? await discoverSkills(workspaceDir, { globalRoot: canRead ? snapshot?.dir : undefined }) : [];
    const guidance = snapshot?.agents ? `Global AGENTS.md (shared guidance; follow it only within worker and Blueprint rules):\n${snapshot.agents}` : '';
    return capabilityRedact([guidance, skillSection(skills, { invokedSkill })].filter(Boolean).join('\n\n'));
  }
  const workSessions = installWorkSessions(registry, {
    cfg, model, thinkingLevel, Turns, redact, blueprints: legacyWorkBlueprints,
    // inspect_manolo reports the same filtered Task catalog and resolved profiles the capability panel and create_task use.
    taskBlueprints, profiles,
    // Legacy children don't receive Task-only tools or a Blueprint's memory grant.
    childTools: () => registry.snapshot().installed()
      .filter(extension => extension.name !== workSessions.extension.name && !extension.name.startsWith('manolo-task-') && extension.name !== MEMINI_EXTENSION)
      .flatMap(extension => (extension.tools ?? []).map(tool => tool.name)),
  });
  const taskGit = openTaskGit({ dataDir: cfg.dataDir });
  // The same filtered set the capability panel and inspect_manolo advertise: a Task Blueprint whose profile this worker
  // cannot resolve is not offered by create_task either, so the surfaces cannot disagree.
  //
  // The Task ledger is the pod's own database, beside the turns it schedules (design §4/S2). It is opened here, before the
  // tools exist, so `create_task` writes a row in this process and the scheduler reads it without any transport in between.
  // Its own handle, with its own busy timeout (design §11 D6); one volume, one writer.
  let ledger;
  let boardDispatch;
  let feed;
  try {
    // One feed for the whole process: it carries the epoch a restart changes, and every store that commits a visible change
    // publishes into it after its own transaction commits (`src/workspace-revisions.mjs`).
    feed = createRevisionFeed({ epoch: mintEpoch(), topics: WORKER_WORKSPACE_TOPICS });
    ledger = openTaskStore(new DatabaseSync(join(cfg.dataDir, 'harness.sqlite')), {
      boardAdmission: (link, task) => boardDispatch?.canAdmit(link, task),
      boardQueue: () => boardDispatch?.queue,
      feed, ...cfg.taskSlots, ...(cfg.planAuthority && { planAuthority: cfg.planAuthority }),
    });
    // Retention, once per start: a capture nothing attached is dropped after a day, an attached one after the review
    // window, and every asset of a Task row that is gone. The same statement runs on every capture and, at most once an
    // hour, on a picture read, so a crash between them cannot leave the volume growing and an idle pod still shrinks. A
    // read also refuses a picture past its window on its own, so the documented lifetime does not wait for a sweep. It is a
    // ledger decision, not a Task concept, which is why it happens here.
    ledger.prunePreviewAssets({ now: Date.now() });
  } catch (error) {
    throw new ConfigurationError(`MANOLO_DATA_DIR does not hold a usable Task ledger: ${error.message}`);
  }
  const memini = installMemini(registry, {
    client: meminiConfig && createMeminiClient(meminiConfig), redact: capabilityRedact,
    taskFinish: taskId => {
      const meta = ledger.meta(taskId);
      return meta?.finishAccepted ? meta.finishSummary : undefined;
    },
  });
  const evaluationFor = createEvaluationLookup({ dataDir: cfg.dataDir, path: cfg.evalEvidencePath });
  const tasks = installTasks(registry, {
    cfg, model, thinkingLevel, models, profiles, Turns, redact, taskGit, store: ledger, evaluationFor,
    // Read per call, so a Task created after an owner publish pins the Blueprint and profile of the bundle in force then.
    // A running Task never consults either: its ledger row carries the snapshot it was created with.
    blueprints: () => blueprintBundles.current().blueprints,
    profiles: () => blueprintBundles.current().profiles,
    blueprintReason: id => blueprintBundles.unavailableReason(id),
    subscriptionUsage, memini,
    activeGlobalContext: globalContext.activeRevision, readGlobalContext,
    // The scope a Task is filed under is minted here, from the pod's own turn store: the relay holds no Task row and can no
    // longer derive one. `scopeOfTurn` answers a relay-scoped turn key this pod admitted; `scopeOfOwner` answers a browser
    // owner its routes asserted.
    scopeOfTurn: turnId => {
      const found = turnStore.scopeOf({ turnId });
      return found && { owner: found.owner, scope: turnStore.sessionKey({ owner: found.owner, agent: found.agent }) };
    },
    scopeOfOwner: owner => ({ owner, scope: turnStore.sessionKey({ owner, agent: cfg.agentId }) }),
  });
  const policyFor = (turn, sharedTarget) => createPrivatePlanPolicy({
    sharedTarget,
    owner: cfg.planGrant.owner, agent: cfg.agentId, planAgent: cfg.planGrant.planAgent,
    admission: cfg.admission, turnStore,
    current: () => ({ turn, grant: cfg.planGrant, catalog: blueprintBundles.current(),
      globalContextRevision: globalContext.activeRevision() }),
  });
  // A conversation Blueprint is read for each new turn. Profile selection is resolved against this worker's reachable
  // catalog; an unavailable profile fails the turn instead of substituting another one. The read is the Blueprint source's,
  // so a local bundle revision published by the owner applies to the next turn exactly as an operator edit of the GitOps
  // bundle always has, and a running turn or a retry keeps what it was admitted with.
  async function conversationSelection() {
    let fresh;
    try {
      fresh = blueprintBundles.current({ reload: true });
    } catch (error) {
      throw new RequestError(409, `Conversation Blueprint is invalid: ${error.message}`);
    }
    const blueprint = fresh.conversation;
    const resolved = fresh.profiles;
    if (!blueprint) return { profiles: resolved };
    let selectedModel = model;
    let selectedThinking = thinkingLevel;
    if (blueprint.profile) {
      const reachable = resolved.get(blueprint.profile.id);
      if (!reachable) {
        throw new RequestError(409, blueprintBundles.conversationReason(fresh) ??
          'Conversation Blueprint model profile is not available on this worker.');
      }
      selectedModel = reachable.model;
      // A profile that does not name a reasoning level keeps the worker's default rather than clearing it.
      selectedThinking = reachable.thinkingLevel ?? thinkingLevel;
    }
    // `null` and an omitted list both mean the worker's default tool set. Only an explicit array narrows it, and every
    // named tool must be installed here: an unavailable one fails the turn instead of being dropped.
    let tools;
    if (Array.isArray(blueprint.tools)) {
      const available = new Map(registry.snapshot().tools()
        .filter(entry => entry.extension.name !== 'manolo-task-orchestrator' && entry.extension.name !== PLAN_EXTENSION)
        // The Orchestrator's yield is selectable only by an exact pinned Orchestrator (see `toolsFor`), never by a chat
        // manifest, even on a pod that installed the wait extension because a parent-event transport is ready.
        .filter(entry => entry.extension.name !== TASK_WAIT_EXTENSION)
        .filter(entry => entry.extension.name !== MEMINI_EXTENSION || (memini.enabled && blueprint.memoryNamespace !== undefined))
        .map(entry => [entry.tool.name, entry.tool]));
      tools = blueprint.tools.map(name => {
        const tool = available.get(name);
        if (!tool) throw new RequestError(409, `Conversation Blueprint tool ${name} is not installed on this worker.`);
        return tool;
      });
    }
    return { profiles: resolved, selection: { revision: blueprint.revision, instructions: blueprint.instructions,
      memoryNamespace: blueprint.memoryNamespace,
      model: selectedModel, thinkingLevel: selectedThinking, ...(tools !== undefined && { tools }) } };
  }
  // Orchestration and Memini are opt-in; omit them from the default, including old and shared sessions.
  const optInExtensions = new Set([PLAN_EXTENSION, workSessions.extension.name, tasks.orchestrator.name, tasks.worker.name, MEMINI_EXTENSION,
    ...(tasks.waitExtension ? [tasks.waitExtension.name] : [])]);
  const db = await openNodeSqliteDatabase(join(cfg.dataDir, 'harness.sqlite'));
  await db.exec('PRAGMA synchronous = FULL');
  // One volume, one writer: the turn store lives in the worker's own database, beside the harness's stores, so a
  // restart or a relay restart cannot lose a turn the owner was already shown.
  let turnStore;
  try {
    turnStore = openTurnStore(join(cfg.dataDir, 'harness.sqlite'));
  } catch (error) {
    throw new ConfigurationError(`MANOLO_DATA_DIR does not hold a usable turn store: ${error.message}`);
  }
  const proposals = cfg.planGrant && {
    scope: turnStore.sessionKey({ owner: cfg.planGrant.owner, agent: cfg.agentId }),
    extension: conversationPlanExtension({ grant: cfg.planGrant, Turns, policyFor, ledger }),
  };
  if (proposals) registry.install(proposals.extension);
  const storage = await SqliteStorage.open(db);
  const binding = { agentId: cfg.agentId, provider: model.provider, modelId: model.modelId };
  // Check before Harness.open() runs recovery, so a misconfigured process cannot charge interrupted attempts.
  const identityRecord = await storage.findDocument({ kind: Identity.definition.kind, scope: { kind: 'session' } }, 'current', context);
  let rebind = false;
  if (identityRecord) {
    const identity = (await storage.document(identityRecord.id, 'current', context))?.value;
    if (!identity || Object.entries(binding).some(([key, value]) => identity[key] !== value)) {
      if (identity?.agentId !== cfg.agentId || !process.env.MANOLO_REBIND_FROM ||
          process.env.MANOLO_REBIND_FROM !== `${identity.provider}/${identity.modelId}`) {
        throw new ConfigurationError('MANOLO_DATA_DIR belongs to another agent or model.');
      }
      // Prepared requests and background work can still name the previous provider. Never migrate those.
      const activity = await Promise.all([
        ...['queued', 'placed'].map(status => storage.scanSubmissions({ status }, 1, undefined, context)),
        ...['pending', 'running', 'waiting', 'sleeping', 'completing'].map(status => storage.scanTasks({ status }, 1, undefined, context)),
      ]);
      if (activity.some(page => page.items.length > 0)) {
        throw new ConfigurationError('Cannot change models while the worker has unfinished turns or background work.');
      }
      rebind = true;
    }
  }
  const harness = await Harness.open(storage, {
    // The Harness sees the pod's own `Models` through the transport evidence and then the cut's adapter: the evidence
    // adapter only observes (it asks the cut whether it refuses, then hands the provider entry a ticket on the request's
    // own options), and the cut answers a request it refused to send (an overflow even the maximal cut could not clear)
    // with Pi's own explicit overflow instead of reaching a provider that would clamp, truncate, or accept it.
    models: promptEvidence.wrapTransport(contextPrune.wrapModels(models), { refuses: contextPrune.refuses }),
    registry, identity: { attribution: { name: 'Manolo' } },
    // A conversation that chose a workspace target runs its file and shell tools there; everything else stays in the pod.
    env: async (target, context) => {
      const taskWorkspace = await target.read.snapshot(TaskWorkspace, target.conversationId, context).catch(() => undefined);
      if (typeof taskWorkspace?.path === 'string' && taskWorkspace.path.startsWith('/')) {
        return new NodeExecutionEnv({ cwd: taskWorkspace.path });
      }
      const chosen = await target.read.snapshot(WorkspaceTarget, target.conversationId, context).catch(() => undefined);
      if (typeof chosen?.name === 'string' && remoteTargets.has(chosen.name)) {
        return remoteTargets.envFor(chosen.name, target.conversationId);
      }
      return new NodeExecutionEnv({ cwd: target.cwd === undefined ? cfg.workspaceDir : resolve(cfg.workspaceDir, target.cwd) });
    },
    // Read at each use, so extensions installed later (MCP servers, code mode) are part of the default selection. The
    // orchestration extension is opt-in per turn; the default omits it even for a pre-upgrade pending run.
    settings: () => ({
      extensions: registry.snapshot().installed().filter(extension => !optInExtensions.has(extension.name)),
      followUpMode: 'one-at-a-time', afterFailedRun: 'continue',
      ...(runtime.compactionModelOverrides && { compaction: { modelOverrides: runtime.compactionModelOverrides } }),
      stream: { timeoutMs: 60_000, cacheRetention: 'none' },
      // A generation that failed transiently earns up to three more attempts of the same submission, by Pi's own durable
      // retry (see model-retry.mjs): 2s, 4s, 8s, and settled rather than restarted, so a restart during the backoff
      // continues the attempt count instead of beginning again. The fixture shortens only the wait, never the budget.
      retry: cfg.mode === 'fixture' ? { ...GENERATION_RETRY_POLICY, baseDelayMs: 20, maxAgentDelayMs: 80 } : GENERATION_RETRY_POLICY,
    }),
    onReport(report) {
      // Provider/tool failures can contain sensitive data. Do not log or return the underlying diagnostics.
      if (report.kind === 'storage_failed') {
        console.error('Manolo worker storage failed.');
        process.exit(1);
      }
    },
  }, context);
  if (!identityRecord || rebind) {
    await harness.commit(async tx => { Object.assign(await tx.doc(Identity), binding); }, context);
  }
  workSessions.attach(harness);
  tasks.attach(harness);
  toolGuard.attach(harness);
  memini.attach(harness);
  // The context cut commits its `head` marker through the session, so it is attached once the Harness exists - still
  // before the listener admits a turn, and therefore before any run can reach a request. It reads the conversation's
  // settled submissions from the same storage to prove which entries start a completed run.
  contextPrune.attach(harness, storage);
  // The prompt evidence is committed through the same session, attached before the listener admits a turn.
  promptEvidence.attach(harness);

  const readSkillSection = async (selection, input) => {
    const revision = globalContext.activeRevision();
    const invokedSkill = /^\s*\/skill:([a-z0-9-]{1,64})(?=\s|$)/.exec(input)?.[1];
    return { revision, text: await readGlobalContext({ revision, workspaceDir: cfg.workspaceDir, tools: selection?.tools, invokedSkill, privateTurn: true }) };
  };
  // A pending long poll ends on shutdown instead of holding the listener open: the runtime surface aborts on this signal,
  // answering `job: null` to a waiting companion and `unknown` to a command that may be in flight.
  const runtimeStop = new AbortController();
  const maintenance = process.connected && process.env.MANOLO_WORKER_SUPERVISED === '1'
    ? { enabled: false, paused: true, writes: 0, inbox: 0 } : undefined;
  // The pod's one turn service, bound here because two callers in this process need it: the HTTP/Inbox surface below, and
  // the scheduler's Conversation-outcome outbox. Neither gets a second instance, so an update lands through exactly the seam a
  // route would use - same destination check, same steer admission, same Pi identity - without a relay or a token.
  // The shell note belongs only to a worker that offers a shell: a room has no tools at all, and a worker with coding
  // tools off has no `bash` for RTK to rewrite. Task children get the same text from their own instructions.
  const privateConversationInstructions = cfg.codingTools ? shellInstructions(cfg.instructions) : cfg.instructions;
  const turns = turnService(harness, model, thinkingLevel, privateConversationInstructions, redact, runtimeExec, workSessions.extension, tasks.orchestrator,
    readSkillSection, conversationSelection, models,
    subscriptionUsage && '\n\nBefore choosing Task profiles for a batch of requested work, check subscription_usage for headroom and reset deadlines. Its percentages are remaining allowance, not consumption: 100 is untouched and 0 is exhausted.',
    // Documents are only useful to an agent whose own file tools can read the workspace. With coding tools off, the
    // attachment is refused before anything is written, and the relay tells the sender why instead of naming a path
    // nobody can open.
    cfg.codingTools ? createDocumentStore({ workspaceDir: cfg.workspaceDir, remoteTargets }) : undefined,
    // The Conversation context cut: the admission marks the conversations it owns and reports its marks.
    contextPrune, memini, evaluationFor, proposals);
  boardDispatch = openBoardDispatch({
    sharedPlan: cfg.sharedPlan,
    planScope: cfg.sharedPlan && turnStore.sessionKey({ owner: cfg.sharedPlan.target.owner, agent: cfg.agentId }),
    grant: cfg.dispatchGrant, ledger, evidence: tasks.boardEvidence, catalog: () => blueprintBundles.current(), admission: cfg.admission,
    scope: cfg.dispatchGrant && turnStore.sessionKey({ owner: cfg.dispatchGrant.owner, agent: cfg.agentId }),
    paused: () => maintenance?.paused,
  });
  const quick = quickBranches({
    harness, ledger, model, thinkingLevel, redact,
    scope: cfg.quickOwner && turnStore.sessionKey({ owner: cfg.quickOwner, agent: cfg.agentId }),
  });
  const server = httpWorker(
    turns,
    workSessions, tasks, cfg.token, mcp,
    () => {
      const revision = globalContext.activeRevision();
      const snapshot = revision ? globalContext.read(revision) : undefined;
      // The catalog the panel shows is the bundle in force now, not the one this process started with, so an owner's
      // publish (or a refused profile) is visible without a restart. A bundle the panel cannot read is not this read's
      // failure: the startup resolution is shown and the refusal itself is reported by the Blueprint route.
      let catalog;
      try { catalog = blueprintBundles.current(); } catch { catalog = undefined; }
      return readCapabilities({ workspaceDir: cfg.workspaceDir, globalRoot: snapshot?.dir, globalAgents: snapshot?.agents,
        registry, cfg, blueprints: catalog?.blueprints ?? taskBlueprints,
        conversation: catalog ? catalog.conversation : bundles.conversation, profiles: catalog?.profiles ?? profiles,
        workSessionRules: WORK_PARENT_RULES, redact: capabilityRedact });
    },
    {
      store: turnStore, ledger, dashboard, globalContext, blueprintBundles, quick, quickOwner: cfg.quickOwner, planGrant: cfg.planGrant, sharedPlan: cfg.sharedPlan, policyFor, boardDispatch, admission: cfg.admission, owners: cfg.owners, agentId: cfg.agentId,
      device: cfg.device, runtimeAgent: cfg.runtimeAgent, signal: runtimeStop.signal, runtimeHost,
      inboxDrainMs: cfg.inboxDrainMs, execEnabled: cfg.runtimeExec, maintenance, feed,
    },
  );
  mcp.watch();
  const shutdown = () => {
    const deadline = setTimeout(() => process.exit(1), 5_000);
    deadline.unref();
    runtimeStop.abort();
    server.close(async () => {
      try {
        await mcp.stop();
        remoteTargets.close();
        await harness.close(context);
        turnStore.db.close();
        ledger.db.close();
        dashboardDb.close();
        lock.close();
        clearTimeout(deadline);
      } catch {
        console.error('Manolo worker shutdown failed.');
        process.exit(1);
      }
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  server.on('error', () => {
    console.error('Manolo worker listener failed.');
    process.exit(1);
  });
  // The Task scheduler. It owns the recovery order (design §5): re-abort, reconcile intents, reattach, then the tick. It is
  // started below, after `harness.resume()`, because Pi's own resume replay is what step 2's tombstone has to fence.
  const taskLoop = createTaskLoop({
    store: ledger, tasks, intervalMs: cfg.taskTickMs,
    // The Conversation's outbox (design §6): the ledger names a terminal root that is still owed to the Conversation it came
    // from, and this pod's own turn service admits it there. `eventId` is the ledger's stable id and Pi's `requestId`, so a
    // retry after a lost acknowledgement resolves the submission that already accepted it; the returned submission is the
    // receipt the ledger stores. No route, relay or token is involved, and the event lends no user authority: it is not a
    // turn and cannot reconfigure the conversation.
    conversationOutcome: ({ sessionId, conversationId, eventId, outcome }) =>
      turns.taskUpdate({ sessionId, conversationId, eventId, outcome }),
    onError: () => console.error('Manolo task scheduler pass failed.'),
    paused: () => maintenance?.paused,
  });
  // The Board projection: one-way, out of band, and off unless the deployment configured it. It is opened here because it
  // needs both the ledger (whose triggers feed it) and the turn store (whose derived scope is the only one it will ever
  // export), and it is started with the scheduler below. It is not part of the scheduler: the ledger triggers are plain local
  // writes, so no claim, settle or cancel waits on the Board, and a Board outage only delays the projection.
  //
  // Turning it off is its own step: the triggers this feature installs live in the ledger, so a boot with no Board config
  // removes them (and the queue, and the binding marker) rather than leaving the ledger recording transitions for a Board
  // nobody drains. On a ledger that never enabled the projection this writes nothing at all.
  if (cfg.board === undefined) clearBoardProjection(ledger.db);
  const boardProjection = cfg.board === undefined ? undefined : openBoardProjection({
    db: ledger.db,
    scope: turnStore.sessionKey({ owner: cfg.board.owner, agent: cfg.agentId }),
    config: cfg.board,
    intervalMs: cfg.boardTickMs,
    onError: error => console.error(`Manolo Board projection: ${error.message}`),
  });
  // Classify and repair claims before any HTTP/Inbox admission can change Pi's answer. Do not serve if that read fails.
  await taskLoop.repairNotices();
  let startup;
  const startWork = () => {
    harness.resume();
    // Recover outstanding reservations even if the owner opt-in has since been removed.
    const checkBranches = async () => {
      if (runtimeStop.signal.aborted) return;
      if (!maintenance?.paused) {
        if (maintenance) maintenance.writes++;
        try { await quick.sweep(); } catch { console.error('Branch check deferred.'); }
        finally { if (maintenance) maintenance.writes--; }
      }
      if (!runtimeStop.signal.aborted) setTimeout(checkBranches, 2000).unref();
    };
    void checkBranches();
    // An answer whose continuation was committed but not admitted is owed a turn before this worker serves anything new:
    // the drain runs once here and then on its own tick.
    server.startInbox();
    // Recover the Task ledger before serving: a tombstone first, then the admissions that were owed, then a read of what is
    // actually live. Nothing is reclaimed by a lease alone.
    startup = taskLoop.start();
    void startup.catch(() => console.error('Manolo task recovery failed.'));
    // Advisory and never awaited: the projection's first pass runs on its own timer, so an unreachable Board cannot delay
    // recovery, the listener, or a Task.
    boardProjection?.start();
    boardDispatch?.start();
  };
  const ready = connectWorkerUpdate({ maintenance, startWork, startup: () => startup, taskLoop, harness, context });
  server.listen(cfg.port, cfg.host, () => {
    if (!maintenance) startWork();
    const { port } = server.address();
    ready(port);
    console.log(`Manolo worker listening on ${port}`);
  });
  runtimeStop.signal.addEventListener('abort', () => { taskLoop.stop(); boardProjection?.stop(); boardDispatch?.stop(); }, { once: true });
}

if (import.meta.main) main().catch(error => {
  console.error(error instanceof ConfigurationError ? error.message : 'Manolo worker startup failed.');
  process.exit(1);
});
