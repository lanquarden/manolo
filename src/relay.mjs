import { createHash, createPrivateKey, createPublicKey, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { LIVE_TOOL_STATUSES, liveOutput } from './live-tool-output.mjs';
import { ADMISSION_HEADER, APPROVAL_HEADER, OWNER_HEADER, createAdmission } from './authority.mjs';
import {
  MAX_CHOICE_LABEL, MAX_INBOX_CHOICES, MAX_OFFER_AUDIENCE, MIN_INBOX_CHOICES,
  inboxDecisionDigest, isValidChoiceId, isValidOfferRevision, normalizeRespondPayload,
} from './inbox-decision.mjs';
import { createConversationBrowser } from './conversations.mjs';
import { inboxCommandText, isInboxCommand } from './inbox-command.mjs';
import { dashboardApprovalDigest, dashboardConfirmation, dashboardView } from './dashboard.mjs';
import { DESKTOP_PATH, isDesktopPath, proxyDesktop, readBrowserUrls, upgradeDesktop } from './browser-proxy.mjs';
import { edgeKey, ID, key, loadRelayConfig, routeKey, SNOWFLAKE } from './relay-config.mjs';
import { openRelayStore } from './relay-store.mjs';
import { createDeviceIngress, createRuntimeIngress } from './relay-proxy.mjs';
import { isBrowserOwner, isPrincipal, transportPrincipal } from './principal.mjs';
import { createSpeechFromEnv, readBounded, VOICE_TURN_SOURCE } from './speech.mjs';
import { COMPONENT, healthz, protocolWatch } from './protocol.mjs';
import { inspectBoard } from './shared-board.mjs';
import { boardDispatchView, boundedDispatchState, canDispatch } from './board-dispatch-view.mjs';
import { hasBody, isObject, matchingContentType, ownFields, parseUtf8Json, readBoundedBody } from './http-body.mjs';
import {
  MAX_TURN_INPUT, MAX_TURN_HISTORY, MAX_TURN_TOOLS, MAX_TOOL_DIAGNOSTICS, MAX_TOOL_IMAGES,
  MAX_TOOL_IMAGE_BASE64, MAX_TURN_IMAGE_BASE64, TOOL_IMAGE_TYPE, TASK_STATUSES,
  MAX_TASK_TITLE, MAX_TASK_INPUT, MAX_TASK_NOTE, MAX_TASK_SUMMARY,
  MAX_TASK_LIST, MAX_TASK_ITEMS, MAX_TASK_PROGRESS, MAX_LIVE_STREAM, tailText,
} from './view-limits.mjs';
import { OWNER_WORKSPACE_LIMITS, OWNER_WORKSPACE_PREFIX, OWNER_WORKSPACE_VERSION } from './owner-workspace-contract.mjs';
import { boundedTaskPlan, PLAN_FILING_ACTION } from './plan-declaration.mjs';
import { parsePlanDecision, planDecisionReceipt, planOfferReceipt, planOfferReview } from './plan-offer-view.mjs';
import { boundedPromptEvidence } from './prompt-evidence-view.mjs';
import { refusalFacts, refusalRuleSupported } from './refusals.mjs';
import { EXECUTION_HISTORY_ISSUES } from './execution-health.mjs';
import {
  EXECUTION_HEALTH_VIEW_SCHEMA, HEALTH_VIEW_HISTORY_ISSUES, HEALTH_VIEW_HOLD_CODES,
  HEALTH_VIEW_PERMITTED_ACTIONS, MAX_HEALTH_TIMESTAMP,
} from './execution-health-view.mjs';
import {
  STREAM_HEARTBEAT_MS, STREAM_ROTATE_MS, WORKSPACE_EVENTS_PATH, mintEpoch,
} from './workspace-events-contract.mjs';
import { createRelayEvents } from './workspace-events-relay.mjs';
import { createRevisionFeed } from './workspace-revisions.mjs';
import { createTelegramTransport } from './telegram.mjs';
import {
  DOCUMENT_FAILURE_TEXT, DOCUMENT_NO_TOOLS_TEXT, DOCUMENT_REMOTE_WORKSPACE_TEXT, documentName, documentRelativePath,
  documentTurnText, sniffDocumentExtension,
} from './telegram-document.mjs';
import { admittedRoom, roomBotUsername } from './telegram-room.mjs';
import { createTelegramXmppTransport } from './telegram-xmpp.mjs';
import { createTypingActivity } from './typing-activity.mjs';
import { createWebSessions } from './web-session.mjs';
import { createNextWorkspace } from './relay-next-workspace.mjs';
import { createRelayWorkspace, loadBundledNextWorkspace } from './relay-workspace.mjs';
import { GLOBAL_CONTEXT_WIRE_LIMIT, validateGlobalFiles } from './global-context.mjs';
import { BLUEPRINT_WIRE_LIMIT, MAX_REVISIONS, validateBlueprintFiles } from './blueprint-store.mjs';
import { WORKSPACE_NEXT_WIRE_LIMIT, WORKSPACE_PATH } from './workspace-release.mjs';
import { BLUEPRINT_ID, TASK_CATALOG_LIMIT, TASK_PROFILE_LIMIT } from './work-blueprints.mjs';
import {
  CONTINUITY_CONTEXT_LOST_TEXT, CONTINUITY_WORK_KINDS, formatContinuityContext, formatContinuityReference,
  isContinuityPrincipal, normalizeContinuityPlain, openSurfaceContinuity, UNSAFE_CONTINUITY_CONTROLS,
} from './surface-continuity.mjs';

const webHost = process.env.HOST ?? '127.0.0.1';
const internalHost = process.env.MANOLO_INTERNAL_HOST ?? '127.0.0.1';
// Optional public workspace origin for the /inbox link and browser dispatch origin checks.
const publicOrigin = process.env.MANOLO_PUBLIC_URL;
const deviceHost = process.env.MANOLO_DEVICE_HOST ?? '127.0.0.1';
const runtimeAgent = process.env.MANOLO_RUNTIME_AGENT;
const runtimeHost = process.env.MANOLO_RUNTIME_HOST ?? '127.0.0.1';
const demo = process.env.MANOLO_DEMO === '1';
const demoNetwork = process.env.MANOLO_DEMO_ALLOW_NETWORK === '1';
const isLoopback = host => host === '127.0.0.1' || host === '::1' || host === 'localhost';
const loopbackOnly = [webHost, internalHost, deviceHost].every(isLoopback);
if (demo && !loopbackOnly && !demoNetwork) throw new Error('MANOLO_DEMO requires loopback listeners or MANOLO_DEMO_ALLOW_NETWORK=1');
if (demo && !loopbackOnly) console.warn('WARNING: weak demo passwords on a non-loopback listener; use only for an isolated smoke test');
// The Next page is the relay's only UI. In a loopback demo it may come from a locally built static export named by
// MANOLO_NEXT_WORKSPACE_DIR: opt-in by directory, refused outside the demo posture, and separate from the signed release
// and the image bundle served at the same `/`. The constructor reads and validates the export once, so a bad build fails
// startup, not a page.
const nextWorkspace = process.env.MANOLO_NEXT_WORKSPACE_DIR !== undefined && process.env.MANOLO_NEXT_WORKSPACE_DIR !== ''
  ? createNextWorkspace({ dir: process.env.MANOLO_NEXT_WORKSPACE_DIR, demo, loopback: isLoopback(webHost) })
  : undefined;
if (nextWorkspace) {
  console.log(`next-workspace serving / and ${nextWorkspace.assetCount} assets from ${nextWorkspace.root} (unsigned local build, demo only)`);
}
// The owner grammar is shared (`src/principal.mjs`) and it is not the bare identifier grammar: a paired device is admitted
// as `device:<subject>` and a messaging turn as `telegram:<userId>`/`discord:<userId>`, so anything that reaches a worker
// as an owner has to be a bounded principal. Nothing here derives an owner from a request body; this only refuses a
// malformed one before it is signed. "Browser owner" is a narrower question - no namespace, ever - and it is asked only
// where the answer decides whether a browser session exists at all.
const isOwnerId = isPrincipal;

/**
 * The relay is the only component that may mint owner admission (docs/relay-split.md §1): it signs a turn's admission with
 * an Ed25519 private key that never leaves this process, and every worker holds only the matching public half. A missing or
 * unusable key therefore fails startup here, with the variable named, instead of surfacing as a refused turn later.
 */
function admissionAuthority(env) {
  const raw = env.MANOLO_ADMISSION_PRIVATE_KEY;
  const kid = env.MANOLO_ADMISSION_KID;
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error('Set MANOLO_ADMISSION_PRIVATE_KEY to the Ed25519 admission signing key');
  }
  if (typeof kid !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(kid)) {
    throw new Error('Set MANOLO_ADMISSION_KID to the published admission key id');
  }
  try {
    // A JSON JWK is what the deployment carries; a PEM is accepted because that is what an operator's tooling emits.
    const source = raw.trimStart().startsWith('{') ? JSON.parse(raw) : raw;
    const privateKey = typeof source === 'string' ? createPrivateKey(source) : createPrivateKey({ key: source, format: 'jwk' });
    // The published set is derived from the signing key, so the relay cannot mint under a kid no worker pins. Only the
    // public half is published; deriving it here is also what keeps a second, differently-shaped secret out of the chart.
    const publicKeys = { [kid]: createPublicKey(privateKey).export({ format: 'jwk' }) };
    return createAdmission({ privateKey, publicKeys, kid });
  } catch (error) {
    throw new Error(`MANOLO_ADMISSION_PRIVATE_KEY is not a usable Ed25519 signing key: ${error.message}`);
  }
}

const config = loadRelayConfig(process.env.MANOLO_RELAY_CONFIG, process.env, { demo });
if (config.sharedBoards.size && demo && !loopbackOnly) throw new Error('Shared Boards cannot use network-exposed demo credentials');
const browserUrls = readBrowserUrls(process.env.MANOLO_BROWSER_URLS);
for (const agent of browserUrls.keys()) {
  if (!config.agents.has(agent)) throw new Error(`MANOLO_BROWSER_URLS references an unknown agent: ${agent}`);
}
// One or more agents may host web work sessions, in a comma-separated list.
const workSessionAgents = new Set((process.env.MANOLO_WORK_SESSION_AGENT ?? '')
  .split(',').map(name => name.trim()).filter(Boolean));
if (workSessionAgents.size && demo && !loopbackOnly) throw new Error('Work sessions cannot use network-exposed demo credentials');
for (const name of workSessionAgents) {
  if (!config.agents.has(name) || ![...config.owners.values()].some(owner => owner.agent === name)) {
    throw new Error('Work sessions require a configured agent with a browser owner');
  }
  // A runtime agent may host work sessions: the paired runtimes are attached per admitted web turn below, to the owner's
  // own conversation, and a delegated work-session child is created inside the worker without them. The child therefore
  // never inherits the parent's paired-device authority, which is the property this used to enforce by exclusion.
}
const workSessionsEnabled = agentName => workSessionAgents.has(agentName);
// This selects a browser view, not a worker capability or an admission policy.
const infinitaryAgent = process.env.MANOLO_INFINITARY_AGENT;
if (infinitaryAgent !== undefined) {
  if (!config.agents.has(infinitaryAgent) || ![...config.owners.values()].some(owner => owner.agent === infinitaryAgent)) {
    throw new Error('MANOLO_INFINITARY_AGENT must name an exact configured agent with a browser owner');
  }
  if (infinitaryAgent === runtimeAgent || workSessionsEnabled(infinitaryAgent) || browserUrls.has(infinitaryAgent)) {
    throw new Error('MANOLO_INFINITARY_AGENT cannot select an agent configured for runtime, work sessions, or browser desktop');
  }
}
// The finish protocol is the only success path a Task has. The relay-wide `MANOLO_TASK_FINISH=legacy` rollout override died
// with the wire: it existed to let a pre-finish worker settle a bare final, and no such worker can be dispatched now that the
// admission happens inside the pod that holds the tool.
const rooms = [...config.rooms.values()];
// Where this relay can deliver an agent-initiated notification: the same configured routes and rooms that admit inbound
// traffic, indexed by the destination a worker names (the chat it already talks to, never an arbitrary chat id). The
// index names the owning agent, so a worker token can only reach its own agent's destinations.
const notifyDestinations = new Map();
for (const [id, agentName] of config.routes) {
  const [transport, userId, chatId] = JSON.parse(id);
  notifyDestinations.set(`${transport}:${chatId}`, { agent: agentName, transport, userId, chatId, room: false });
}
for (const [chatId, room] of config.rooms) {
  notifyDestinations.set(`telegram:${chatId}`, { agent: room.agent, transport: 'telegram', chatId, room: true });
}
const telegramMode = process.env.MANOLO_TELEGRAM_MODE;
const useXmpp = telegramMode === 'xmpp';
if (rooms.length && telegramMode !== undefined && telegramMode !== 'direct') {
  throw new Error('Telegram rooms require direct Bot API mode; XMPP is not supported');
}
const botUsername = rooms.length
  ? roomBotUsername(process.env.MANOLO_TELEGRAM_BOT_USERNAME, rooms.some(room => room.wake === 'mentions'))
  : undefined;
// A paired machine executes with the companion user's full OS permissions, so which agent holds it is config, not
// reachability. It must be non-demo, have a browser owner, and serve no room: a room has many senders and no single
// accountable one. A direct route is allowed on purpose - it is one pinned transport identity whose turns this deployment
// already trusts with the pod's shell - so `relayConfig.routes` no longer disqualifies the runtime agent. Device API
// submissions and work sessions stay excluded, separately below.
if (runtimeAgent && (demo || !config.agents.has(runtimeAgent) || ![...config.owners.values()].some(owner => owner.agent === runtimeAgent) ||
    rooms.some(room => room.agent === runtimeAgent))) {
  throw new Error('A runtime agent requires non-demo authentication, a browser owner, and no room routes');
}
const dataDir = process.env.MANOLO_DATA_DIR;
if (!dataDir) throw new Error('Set MANOLO_DATA_DIR');
const admission = admissionAuthority(process.env);
const telegramToken = process.env.MANOLO_TELEGRAM_TOKEN;
const discordToken = process.env.MANOLO_DISCORD_TOKEN;
const stop = new AbortController();
if (config.transports.has('telegram') && !useXmpp && !telegramToken) throw new Error('Set MANOLO_TELEGRAM_TOKEN for direct Telegram');
if (config.transports.has('telegram') && useXmpp && telegramToken) throw new Error('Remove MANOLO_TELEGRAM_TOKEN from the relay when using the XMPP bridge');
if (config.transports.has('discord') && !discordToken) throw new Error('Set MANOLO_DISCORD_TOKEN for Discord routes');
const botScope = useXmpp ? process.env.MANOLO_TELEGRAM_BOT_ID : telegramToken?.split(':')[0];
const telegram = config.transports.has('telegram') && (useXmpp
  ? createTelegramXmppTransport(process.env, stop.signal)
  : createTelegramTransport({ token: telegramToken, baseUrl: process.env.MANOLO_TELEGRAM_BASE_URL, speech: createSpeechFromEnv(process.env),
    roomsEnabled: rooms.length > 0, botUsername }));
const discordScope = config.transports.has('discord') ? Buffer.from(discordToken.split('.')[0], 'base64url').toString('ascii') : null;
if (discordScope !== null && !SNOWFLAKE.test(discordScope)) throw new Error('Invalid MANOLO_DISCORD_TOKEN format');
let discordClient;
process.umask(0o077);
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const writerLock = new DatabaseSync(join(dataDir, 'writer-lock.sqlite'), { timeout: 0 });
try { writerLock.exec('BEGIN EXCLUSIVE'); } catch { throw new Error('Relay data directory already has a writer or cannot be locked'); }
// The relay's own feed: its note revision is the only workspace state this process commits, and a restart changes the epoch
// that tells a stale cursor to take a fresh baseline.
const relayFeed = createRevisionFeed({ epoch: mintEpoch() });
const store = openRelayStore(join(dataDir, 'relay.sqlite'), { feed: relayFeed });
const continuity = openSurfaceContinuity(join(dataDir, 'continuity.sqlite'));
// The relay-scoped turn key: `:id` on the worker's turn route, the turn the admission token binds, and the key of the
// worker's own row. It is derived here and never rendered to the browser, which keeps the ID it generated instead.
const webTurnKey = (owner, id) => key('web', owner.name, owner.agent, id);
// The Conversations browser (src/conversations.mjs). Its routing state is this relay's own queue tables and its text is the
// worker's turn store; every call is scoped to the authenticated owner's agent, which is derived per request and never
// taken from one. Constructed once because the store lives as long as the process.
const conversations = createConversationBrowser({ store, readTurns: readTurnEntries });
// MCP OAuth: the authorization server redirects the owner's browser to <publicUrl>/mcp/oauth/callback, and the state
// names the owner's worker. Entries expire, so an abandoned sign-in cannot be replayed against a later one.
const mcpSignIns = new Map();
const rememberSignIn = (state, agent) => {
  if (mcpSignIns.size >= 32) mcpSignIns.delete(mcpSignIns.keys().next().value);
  mcpSignIns.set(state, { agent, at: Date.now() });
};
const takeSignIn = state => {
  const entry = mcpSignIns.get(state);
  if (!entry) return undefined;
  mcpSignIns.delete(state);
  return Date.now() - entry.at > 15 * 60_000 ? undefined : entry;
};
const telegramTyping = telegram && typeof telegram.typing === 'function'
  ? createTypingActivity(telegram.typing.bind(telegram), stop.signal) : null;
if (telegram) store.bindBot(botScope);
const devicePath = process.env.MANOLO_DEVICE_CONFIG;
const deviceConfig = devicePath ? JSON.parse(readFileSync(devicePath, 'utf8')) : null;
// The Device API is the agent's now (design §2, §9/S1). The relay keeps the ingress - the configured issuer keys and the
// grant list, which is the device ceiling - and forwards the request to the worker that holds the turns. The device's own
// credential stops here: what crosses is a relay-signed assertion of what the relay admitted, so a pod holds no bearer it
// could replay at another agent where the same subject has a grant. The worker applies its own grant list and answers with
// the Device API's own wire.
const device = deviceConfig ? createDeviceIngress({
  device: deviceConfig, agents: config.agents, forward: forwardToWorker,
  // The relay verified the device credential and its grant, so what crosses to the pod is an assertion of *what it
  // admitted* rather than the credential itself: this subject, this agent, this operation and this turn. The admission
  // token is minted here too, for the same reason a web submission gets one - it is what the in-pod runtime tool presents
  // inside a device turn - and it binds the same relay-scoped key the worker files the row under.
  mint: claims => admission.mintDevice(claims),
  admit: ({ owner, agent, clientId, input }) => admission.mint({ turn: key('web', owner, agent, clientId), owner, agent, input }),
}) : null;
if (device && Object.values(deviceConfig.grants).some(grant => Object.keys(grant).some(agent => !config.agents.has(agent)))) {
  throw new Error('Device grant references an unknown agent');
}
if (runtimeAgent && Object.values(deviceConfig?.grants ?? {}).some(grant => grant[runtimeAgent]?.includes('submit'))) {
  throw new Error('A runtime agent cannot accept Device API submissions');
}
// Paired machines, and the pairing and revocation approvals (design §4, §7, §14.22). The worker owns the registry, the
// pairing code and the long poll; the relay owns the approval, because it is the only component that knows which owner
// asked. A code minted for one owner can therefore only be spent by a pairing that names that owner, this agent and this
// exact material - and only once that owner has confirmed the device's name and key fingerprint, because the approval is
// not minted when the companion presents the code (the worker parks the claim and answers 428) but when the owner approves
// the claim they were shown.
const runtimes = runtimeAgent ? createRuntimeIngress({
  agent: runtimeAgent,
  forward: forwardToWorker,
  mint: claims => admission.mintApproval(claims),
  ownerAllowed: name => config.owners.get(name)?.agent === runtimeAgent,
}) : null;
// One endpoint carries both selection shapes. The wire budget is the larger (Next) one because the worker decides which
// shape it returns; each shape still applies its own, stricter bounds after parsing.
const workspace = createRelayWorkspace(process.env.MANOLO_WORKSPACE_PUBLIC_KEY, owner =>
  workerApi(owner.agent, WORKSPACE_PATH, { owner: owner.name, maxBytes: WORKSPACE_NEXT_WIRE_LIMIT, timeout: 5000 }),
  loadBundledNextWorkspace(), nextWorkspace);
// Markdown and Mermaid rendering run in the browser with the same pinned packages the worker uses. Serving them from the
// image keeps the page's CSP at `script-src 'self'`: no CDN, no inline script.
const VENDOR = new Map([
  ['/vendor/markdown-it.min.js', ['../node_modules/markdown-it/dist/markdown-it.min.js', 'text/javascript; charset=utf-8']],
  ['/vendor/pele.js', ['../node_modules/pele/dist/pele.js', 'text/javascript; charset=utf-8']],
].map(([path, [file, type]]) => [path, { type, body: readFileSync(new URL(file, import.meta.url)) }]));

// Browser sign-in. The relay keeps sessions in memory; a restart signs everyone out.
const loginPage = readFileSync(new URL('./relay-web/login.html', import.meta.url), 'utf8');
const LOGIN_CSP = "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
const sessions = createWebSessions();
// The freshness stream: `/api/workspace/events` is answered by this process, from one upstream per owner+agent plus this
// relay's own note revision. It re-uses the session store above, so a revoked cookie ends its stream on the next heartbeat.
const workspaceEvents = createRelayEvents({
  agents: config.agents, sessions, noteRevisions: store.revisions, noteFeed: relayFeed,
  // Fixture/dev knobs only: a stream test drives rotation and heartbeat instead of waiting a minute for either.
  heartbeatMs: Number(process.env.MANOLO_EVENTS_HEARTBEAT_MS ?? STREAM_HEARTBEAT_MS),
  rotateMs: Number(process.env.MANOLO_EVENTS_ROTATE_MS ?? STREAM_ROTATE_MS),
});
const COOKIE = 'manolo_session';
const PRIVATE_CHAT_HEADER = 'x-manolo-private-chat';
const cookieSecure = process.env.MANOLO_COOKIE_SECURE !== '0';
const proxyHeader = process.env.MANOLO_PROXY_AUTH_HEADER;
if (proxyHeader !== undefined && !/^[a-z0-9-]{1,64}$/.test(proxyHeader)) throw new Error('MANOLO_PROXY_AUTH_HEADER must be a lowercase header name');
if (proxyHeader === PRIVATE_CHAT_HEADER) throw new Error('MANOLO_PROXY_AUTH_HEADER cannot use the Private chat precondition');
if (proxyHeader) {
  console.warn('WARNING: MANOLO_PROXY_AUTH_HEADER trusts an upstream identity header; enable it only behind an authenticating gateway');
}
const loginFailures = new Map();
const MAX_LOGIN_FAILURES = 10;
const LOGIN_FAILURE_WINDOW = 10 * 60_000;
function loginBlocked(address) {
  const entry = loginFailures.get(address);
  if (!entry) return false;
  if (entry.reset <= Date.now()) {
    loginFailures.delete(address);
    return false;
  }
  return entry.count >= MAX_LOGIN_FAILURES;
}
function recordLoginFailure(address) {
  const now = Date.now();
  if (loginFailures.size > 1000) for (const [key, value] of loginFailures) if (value.reset <= now) loginFailures.delete(key);
  const entry = loginFailures.get(address);
  if (!entry || entry.reset <= Date.now()) {
    loginFailures.set(address, { count: 1, reset: Date.now() + LOGIN_FAILURE_WINDOW });
    return;
  }
  entry.count += 1;
}

// A refusal, with the status the surface answers and - where the caller must be able to tell one 503 from another - a
// body of its own. Without a body the generic shape below is what a client already sees, so nothing existing changes.
const fail = (statusCode, body) => Object.assign(new Error('Request rejected'), { statusCode, ...(body && { body }) });
const digest = (s) => createHash('sha256').update(s).digest();
const equal = (a, b) => timingSafeEqual(digest(a), digest(b));
const isText = value => typeof value === 'string' && value.length > 0 && value.length <= 4000 && value.trim().length > 0;
// An Inbox question lives in the agent's pod now, so the relay's relation to it is a proxy's: it validates what it forwards
// and what it forwards back. These are the pool's own bounds, restated where this process checks its answer.
const MAX_INBOX_PROMPT = 2000;
const QUESTION_ID = /^[0-9a-f]{64}$/;
const QUESTION_STATUS = new Set(['open', 'answered', 'declined']);
// Reserve room for the IDs and the owner's answer in the worker's 4000-unit input.
const isInboxPrompt = value => isText(value) && value.length <= 2000 && JSON.stringify(value).length <= 2500;


// The relay no longer resolves a Task's scope, dispatches an execution or negotiates a protocol: the ledger and the child
// execution are the pod's own state (design §4/S2), and the six browser routes below are proxies to it. What the relay still
// decides is what it always decided for a proxied surface - whether this owner may be addressed for this agent at all.

function respond(res, status, body, additional) {
  res.writeHead(status, { 'content-type': 'application/json', ...additional });
  res.end(JSON.stringify(body));
}

function limits(res, web) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (web) {
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader('Referrer-Policy', 'no-referrer');
  }
}

async function readJson(req, maxBytes = 32 * 1024) {
  if (!matchingContentType(req, 'application/json')) throw fail(415);
  const bytes = await readBoundedBody(req, maxBytes);
  if (!bytes) throw fail(413);
  let value;
  try { value = JSON.parse(bytes.toString('utf8')); } catch { throw fail(400); }
  if (!isObject(value)) throw fail(400);
  return value;
}

function sessionToken(req) {
  const cookies = req.headersDistinct.cookie;
  if (cookies?.length !== 1) return;
  const values = cookies[0].split(';').map(part => part.trim())
    .filter(part => part.startsWith(`${COOKIE}=`)).map(part => part.slice(COOKIE.length + 1));
  return values.length === 1 ? values[0] : undefined;
}

// A gateway can assert the identity once it has authenticated the browser. Only a configured header
// is trusted, only for a known owner, and only when exactly one copy arrives.
function proxyOwner(req) {
  if (!proxyHeader) return;
  const values = req.headersDistinct[proxyHeader];
  if (values?.length !== 1 || !/^[A-Za-z0-9_.@-]{1,128}$/.test(values[0])) return;
  const entry = config.owners.get(values[0]);
  if (!entry) return;
  return { name: values[0], ...entry, via: 'proxy' };
}

function cookieOwner(req) {
  const token = sessionToken(req);
  if (token === undefined) return;
  const name = sessions.resolve(token);
  const entry = name === undefined ? undefined : config.owners.get(name);
  if (!entry) return;
  return { name, ...entry, via: 'cookie', token };
}

function ownerAuth(req) {
  const proxied = proxyOwner(req);
  if (proxied) return proxied;
  const cookie = cookieOwner(req);
  if (cookie) return cookie;
  const authorization = req.headers.authorization ?? '';
  const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(authorization);
  if (!match) return;
  const decoded = Buffer.from(match[1], 'base64').toString('utf8');
  const sep = decoded.indexOf(':');
  if (sep < 1) return;
  const name = decoded.slice(0, sep);
  const entry = config.owners.get(name);
  if (equal(decoded.slice(sep + 1), entry?.password ?? '\0') && entry) return { name, ...entry, via: 'basic' };
}

// A Private chat tab remembers the identity it rendered, while another tab can replace the shared cookie.
// This optional precondition only narrows an already authenticated request; it never supplies an identity.
function requirePrivateChatIdentity(req, owner) {
  const values = req.headersDistinct[PRIVATE_CHAT_HEADER];
  if (values !== undefined && (values.length !== 1 || owner.agent !== infinitaryAgent ||
      values[0] !== JSON.stringify([owner.name, owner.agent]))) {
    throw fail(401, { error: 'Sign in as an owner' });
  }
}

function agentAuth(req) {
  const match = /^Bearer ([\x21-\x7e]{32,256})$/i.exec(req.headers.authorization ?? '');
  if (!match) return;
  let id;
  for (const [agent, entry] of config.agents) if (equal(match[1], entry.token)) id = agent;
  return id;
}

const TOOL_STATUS = new Set(['ok', 'error', 'pending']);
const TOOL_SEVERITY = new Set(['info', 'warn', 'error']);
const MAX_TURN_BLOB_BYTES = 8_000_000;
const MAX_PROMPT_IMAGES = 4;
// A pasted image is base64 in the same body as the text it belongs to: the turn store's per-turn bytes, encoded, plus the
// JSON around them. Nothing else on this relay accepts a body this large.
const MAX_TURN_IMAGE_BYTES = 12_000_000;
const MAX_TURN_BODY_BYTES = 32 * 1024 + MAX_TURN_IMAGE_BYTES;

const clipText = (value, limit) => typeof value === 'string' ? value.slice(0, limit) : undefined;

function relayDiagnostics(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAX_TOOL_DIAGNOSTICS).flatMap(each => {
    if (!each || typeof each !== 'object') return [];
    const message = clipText(each.message, 500);
    if (!message) return [];
    return [{ severity: TOOL_SEVERITY.has(each.severity) ? each.severity : 'info', code: clipText(each.code, 64) ?? '', message }];
  });
}

// Completed tool calls share a projection. Only a turn result may carry image data; history and Task transcripts use
// references to their respective image routes. Apply the bounds here even though the worker also bounds its output.
function relayTools(value, mode = 'history') {
  if (!Array.isArray(value)) return [];
  let imageBudget = MAX_TURN_IMAGE_BASE64;
  return value.slice(0, MAX_TURN_TOOLS).flatMap(item => {
    if (!isObject(item)) return [];
    const name = clipText(item.name, 64);
    if (!name) return [];
    const tool = { name, status: TOOL_STATUS.has(item.status) ? item.status : 'pending' };
    for (const field of ['args', 'output', 'diff']) {
      const text = clipText(item[field], mode === 'result' && field === 'args' ? 2000 : 8000);
      if (text !== undefined) tool[field] = text;
    }
    if (Number.isFinite(item.durationMs)) tool.durationMs = Math.round(item.durationMs);
    // A refused Task call crosses as the contract it retained, in the Task transcript only. The worker has already dropped
    // the text and the diagnostic that repeated it; this re-reads the facts with the same module that wrote them, and binds
    // them to the row's own tool: a field this relay does not know, an untyped action, a sentence posing as a measurement or
    // a rule that tool does not raise is dropped rather than handed to a template. The relay cannot see the harness code the
    // worker matched against (`refusalRuleSupported` is the weaker check for that reason), so it never widens what the
    // worker published - it only refuses more. A history row is not a retained Task record and never carries one.
    if (mode === 'task' && item.refusal !== undefined) {
      const refusal = refusalFacts(item.refusal);
      if (refusal && refusalRuleSupported(tool.name, refusal.rule)) tool.refusal = refusal;
    }
    const diagnostics = relayDiagnostics(item.diagnostics);
    if (diagnostics.length) tool.diagnostics = diagnostics;
    if (Array.isArray(item.images)) {
      const images = item.images.slice(0, MAX_TOOL_IMAGES).flatMap(image => {
        if (!image || typeof image !== 'object' || !TOOL_IMAGE_TYPE.test(image.mimeType ?? '')) return [];
        if (mode === 'result' && typeof image.data === 'string') {
          if (image.data.length > MAX_TOOL_IMAGE_BASE64 || image.data.length > imageBudget ||
              !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data)) return [];
          imageBudget -= image.data.length;
          return [{ mimeType: image.mimeType, data: image.data }];
        }
        if (!Number.isSafeInteger(image.index) || image.index < 0 || image.index > (mode === 'task' ? 999_999 : 999)) return [];
        if (mode === 'task') {
          if (!Number.isSafeInteger(image.entryId) || image.entryId < 1) return [];
          return [{ mimeType: image.mimeType, entryId: image.entryId, index: image.index }];
        }
        return [{ mimeType: image.mimeType, index: image.index }];
      });
      if (images.length) tool.images = images;
    }
    return [tool];
  });
}

// What the browser may attach to a turn: the same four types, the same base64 alphabet, the same per-image characters and
// per-turn bytes the tool-image path uses. The relay is the first process to see these bytes, so it bounds them here; the
// worker checks the same bounds again and the turn store checks them before it writes a blob.
function relayTurnImages(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_PROMPT_IMAGES) throw fail(400);
  let budget = MAX_TURN_BLOB_BYTES;
  return value.map(image => {
    if (!image || typeof image !== 'object' || Array.isArray(image)) throw fail(400);
    const { mimeType, data } = image;
    if (typeof mimeType !== 'string' || !TOOL_IMAGE_TYPE.test(mimeType) ||
        typeof data !== 'string' || data.length > MAX_TOOL_IMAGE_BASE64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw fail(400);
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length === 0) throw fail(400);
    if (bytes.length > budget) throw fail(413);
    budget -= bytes.length;
    return { mimeType, data };
  });
}
// The prompt's images in a stored row are references - `{mimeType, index}` - exactly as a tool transcript's are: their
// bytes are served by the image route of that turn. A row that carries inline data, or an index outside that route's own
// range, is dropped rather than forwarded, because no read path here is allowed to carry base64.
function relayPromptImages(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAX_PROMPT_IMAGES).flatMap(image => {
    if (!image || typeof image !== 'object' || Array.isArray(image) || !TOOL_IMAGE_TYPE.test(image.mimeType ?? '')) return [];
    if (typeof image.data !== 'undefined') return [];
    return Number.isSafeInteger(image.index) && image.index >= 0 && image.index <= 999
      ? [{ mimeType: image.mimeType, index: image.index }] : [];
  });
}

// The compact per-turn token aggregate, as the worker recorded it when the turn settled: two counters, nothing else.
// A missing counter is not a zero and a partial pair is not a total, so anything that is not both is served without one -
// the status line then omits the count instead of claiming a number nobody reported.
function relayTurnTokens(value) {
  if (!isObject(value)) return undefined;
  const { input, output } = value;
  return Number.isSafeInteger(input) && input >= 0 && Number.isSafeInteger(output) && output >= 0 ? { input, output } : undefined;
}

// What the browser may show while a turn runs: bounded streamed text, reasoning and running tool output.
//
// The two streamed fields are bounded in opposite directions, as they are in the worker's own projection: the answer is read
// from its first line, so it keeps a prefix; the reasoning is watched from its newest end, so it keeps a tail with a leading
// ellipsis. Clipping the reasoning by prefix would freeze the text the reader is following at the limit, and would make the
// line's "earlier reasoning not shown" claim false - the part dropped would be the newest one.
function relayLive(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const live = {};
  const text = clipText(value.text, MAX_LIVE_STREAM);
  if (text) live.text = text;
  const thinking = tailText(value.thinking, MAX_LIVE_STREAM);
  if (thinking) live.thinking = thinking;
  // A retry is the provider's own sentence, which is what the browser's line shows. A Task projects the classified object
  // Pi's retry decision produced (the deadline and the kind stay in the pod, where the retry is decided); the sentence is
  // what crosses, so a Task waiting on a backoff reads as Waiting instead of looking hung.
  const retry = typeof value.retry === 'string'
    ? clipText(value.retry, 500)
    : clipText(value.retry?.error, 500);
  if (retry) live.retry = retry;
  if (Number.isSafeInteger(value.turns) && value.turns >= 0) live.turns = value.turns;
  const attempt = Number.isSafeInteger(value.attempt) ? value.attempt : value.retry?.attempt;
  if (Number.isSafeInteger(attempt) && attempt >= 0) live.attempt = attempt;
  if (Array.isArray(value.tools)) {
    const tools = value.tools.slice(0, MAX_TURN_TOOLS).flatMap(slot => {
      if (!slot || typeof slot !== 'object' || typeof slot.name !== 'string') return [];
      const status = LIVE_TOOL_STATUSES.has(slot.status) ? slot.status : 'pending';
      const tool = { name: clipText(slot.name, 64), status, ...liveOutput(slot) };
      if (status === 'running' && Number.isSafeInteger(slot.startedAt) && slot.startedAt > 0) tool.startedAt = slot.startedAt;
      if (typeof slot.args === 'string') tool.args = clipText(slot.args, 2001);
      if (typeof slot.diff === 'string') tool.diff = clipText(slot.diff, 6001);
      if (Number.isSafeInteger(slot.durationMs) && slot.durationMs >= 0) tool.durationMs = slot.durationMs;
      const diagnostics = relayDiagnostics(slot.diagnostics);
      if (diagnostics.length) tool.diagnostics = diagnostics;
      return [tool];
    });
    live.tools = tools;
  }
  return Object.keys(live).length > 0 ? live : undefined;
}


function turnActions(turn, agent) {
  if (turn.status !== 'done' || !workSessionsEnabled(agent)) return {};
  const reports = new Map();
  if (Array.isArray(turn.planReports)) {
    for (const item of turn.planReports.slice(0, 100)) {
      if (typeof item?.revision !== 'string' || !/^[a-f0-9]{64}$/.test(item.revision) ||
          typeof item.taskId !== 'string' || !/^[a-f0-9]{32}$/.test(item.taskId) ||
          typeof item.step !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(item.step) ||
          !Array.isArray(item.reasons) || !item.reasons.length || item.reasons.length > 7 ||
          !item.reasons.every(r => ['prerequisite_failed', 'prerequisite_cancelled', 'no_go', 'unstated', 'go', 'go_with_nits', 'missing', 'unknown'].includes(r))) continue;
      const { revision, taskId, step, reasons } = item;
      reports.set(revision, { revision, taskId, step, reasons });
    }
  }
  return {
    ...(reports.size && { planReports: [...reports.values()] }),
    ...(typeof turn.planOfferId === 'string' && /^[a-f0-9]{64}$/.test(turn.planOfferId) && { planOfferId: turn.planOfferId }),
    ...(turn.quickBranch === true && { quickBranch: true }),
  };
}

// The browser's history, from the worker's own projection of the owner's turns. Same rows, same field names, same order;
// a row that does not survive the checks is dropped rather than rendered, and a response with no list at all is an outage.
function relayHistory(payload, agent) {
  if (!Array.isArray(payload?.turns)) throw fail(503);
  return payload.turns.slice(0, MAX_TURN_HISTORY).flatMap(row => {
    if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.id !== 'string' || !ID.test(row.id) ||
        typeof row.text !== 'string' || typeof row.createdAt !== 'string' ||
        !['pending', 'done', 'failed'].includes(row.status)) return [];
    const tools = row.status === 'done' ? relayTools(row.tools) : [];
    const live = row.status === 'pending' ? relayLive(row.live) : undefined;
    const images = relayPromptImages(row.images);
    // The turn's own settled token aggregate, recorded by the worker that spent it. It rides the history row so a reload
    // shows the totals without a per-turn ledger read; a row that reports none carries no `usage` at all.
    const usage = relayTurnTokens(row.usage);
    return [{
      ...turnActions(row, agent),
      id: row.id, text: row.text.slice(0, MAX_TURN_INPUT), createdAt: row.createdAt.slice(0, 40), status: row.status,
      ...(images.length > 0 && { images }),
      ...(row.status === 'pending' && { activity: row.activity === 'running' ? 'running' : 'queued' }),
      ...(row.status === 'done' && typeof row.reply === 'string' && { reply: row.reply.slice(0, 16000) }),
      ...(tools.length > 0 && { tools }),
      ...(live !== undefined && { live }),
      ...(usage && { usage }),
    }];
  });
}

// The Inbox-question list, from the state that owns it. Same rows and same field names the relay served from its own
// table; a row that does not survive these checks is dropped rather than rendered, and a response with no list at all is
// an outage rather than an empty Inbox.
function relayQuestions(payload) {
  if (!Array.isArray(payload?.questions)) throw fail(503);
  return payload.questions.slice(0, 100).flatMap(row => {
    if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.id !== 'string' || !QUESTION_ID.test(row.id) ||
        typeof row.parentTurnId !== 'string' || !ID.test(row.parentTurnId) || typeof row.prompt !== 'string' ||
        !QUESTION_STATUS.has(row.status) ||
        (row.continuationTurnId !== undefined &&
          (typeof row.continuationTurnId !== 'string' || !INBOX_CONTINUATION.test(row.continuationTurnId)))) return [];
    return [{
      id: row.id, parentTurnId: row.parentTurnId, prompt: row.prompt.slice(0, MAX_INBOX_PROMPT), status: row.status,
      // Additive: the pod records when the question was asked. The Inbox mixes Chat questions with a Task's items and sorts
      // the two by real time, so it passes this through when the pod has it. A pod that predates the column sends none, and
      // the browser then says nothing rather than inventing a date for the row.
      ...(clipText(row.createdAt, 40) !== undefined && { createdAt: row.createdAt.slice(0, 40) }),
      ...(row.continuationTurnId !== undefined && { continuationTurnId: row.continuationTurnId }),
    }];
  });
}

// One question's receipt, as the browser has always received it: the judgement that closed the item, and the continuation
// it owes when there is one. Anything else is a version skew and a 503, never a partly-trusted receipt.
function relayReceipt(id, payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.id !== id ||
      !['answered', 'declined'].includes(payload.status) ||
      (payload.continuationTurnId !== undefined &&
        (typeof payload.continuationTurnId !== 'string' || !INBOX_CONTINUATION.test(payload.continuationTurnId)))) throw fail(503);
  return {
    id: payload.id, status: payload.status,
    ...(payload.continuationTurnId !== undefined && { continuationTurnId: payload.continuationTurnId }),
  };
}

// The receipt the asking tool accepts: an ID and the question's status, nothing else.
function relayQuestion(payload) {
  const status = payload?.status;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
      typeof payload.id !== 'string' || !QUESTION_ID.test(payload.id) || !QUESTION_STATUS.has(status)) throw fail(503);
  return { id: payload.id, status };
}

// The Task notice projection is the pod's: its admission selects and stamps, `turn_notices` is the authority, and the
// ledger's `task_events` is repaired from it at startup (design §6). The relay neither offers nor stamps a notice.

// The Task projections. The ledger is the pod's now, so the relay forwards a read and returns what the browser already
// reads - the same fields, bounded and type-checked, so a version skew or a bug in a worker cannot hand a template a value
// it would dereference and cannot stream an unbounded body onto the page. A malformed answer is a 503, never a partial row.
const isTaskId = value => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
// One Inbox item of a Task. Its `title` is the whole visible item - the one line the browser shows - and its optional
// Markdown body is a read of its own, so a routine row carries no body, no flag about one and no artwork reference: the
// body and the pictures it names are the delegated reads under `/api/agent-workspace/v2/inbox/...`. A malformed answer is a
// 503 like every other projection here.
const isTaskItem = item => isObject(item) && isTaskId(item.id) && ['question', 'report'].includes(item.kind) &&
  typeof item.title === 'string';
function relayChoices(raw) {
  if (!Array.isArray(raw) || raw.length < MIN_INBOX_CHOICES || raw.length > MAX_INBOX_CHOICES) return undefined;
  const seen = new Set();
  const choices = [];
  let recommendedCount = 0;
  for (const entry of raw) {
    if (!isObject(entry) || !isValidChoiceId(entry.id) || seen.has(entry.id)) return undefined;
    if (typeof entry.label !== 'string' || entry.label.trim().length === 0) return undefined;
    seen.add(entry.id);
    const recommended = entry.recommended === true;
    if (recommended) recommendedCount += 1;
    choices.push({ id: entry.id, label: entry.label.slice(0, MAX_CHOICE_LABEL), ...(recommended && { recommended: true }) });
  }
  return recommendedCount === 1 ? choices : undefined;
}
function relayOfferAudience(raw) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_OFFER_AUDIENCE) return undefined;
  const members = raw.filter(entry => isPrincipal(entry));
  return members.length === raw.length ? members : undefined;
}
function relayDecision(raw) {
  if (!isObject(raw) || typeof raw.receiptId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(raw.receiptId)) return undefined;
  const choiceId = raw.choiceId !== undefined ? (isValidChoiceId(raw.choiceId) ? raw.choiceId : undefined) : undefined;
  if (raw.choiceId !== undefined && choiceId === undefined) return undefined;
  const actor = clipText(raw.actor, 128);
  const actorKind = raw.actorKind === 'human' || raw.actorKind === 'agent' ? raw.actorKind : undefined;
  if (actor === undefined || actorKind === undefined) return undefined;
  const offerRevision = isValidOfferRevision(raw.offerRevision) ? raw.offerRevision : undefined;
  const respondedAt = clipText(raw.respondedAt, 40);
  const executionId = isTaskId(raw.executionId) ? raw.executionId : undefined;
  return {
    ...(choiceId !== undefined && { choiceId }),
    actor,
    actorKind,
    receiptId: raw.receiptId,
    ...(offerRevision !== undefined && { offerRevision }),
    ...(respondedAt !== undefined && { respondedAt }),
    ...(executionId !== undefined && { executionId }),
  };
}
const taskItemView = item => {
  if (!isTaskItem(item) || !['open', 'answered', 'declined', 'cancelled', 'fenced'].includes(item.status)) return;
  const choices = relayChoices(item.choices);
  const offerRevision = isValidOfferRevision(item.offerRevision) ? item.offerRevision : undefined;
  const offerAuthor = clipText(item.offerAuthor, 128);
  const offerAudience = relayOfferAudience(item.offerAudience);
  const supersededBy = clipText(item.supersededBy, 64);
  const decision = relayDecision(item.decision);
  // `taskId` is part of the Inbox list's shape, not of a Task's own item rows, so it is passed through when the worker sends
  // it and never required here. The Inbox projection validates it separately.
  return {
    id: item.id, ...(isTaskId(item.taskId) && { taskId: item.taskId }),
    kind: item.kind, title: item.title.slice(0, MAX_TASK_TITLE), status: item.status,
    ...(typeof item.response === 'string' && { response: item.response.slice(0, MAX_TASK_INPUT) }),
    ...(clipText(item.respondedAt, 40) !== undefined && { respondedAt: item.respondedAt.slice(0, 40) }),
    ...(clipText(item.deliveredAt, 40) !== undefined && { deliveredAt: item.deliveredAt.slice(0, 40) }),
    ...(clipText(item.createdAt, 40) !== undefined && { createdAt: item.createdAt.slice(0, 40) }),
    ...(choices && { choices }),
    ...(offerRevision && { offerRevision }),
    ...(offerAuthor && { offerAuthor }),
    ...(offerAudience && { offerAudience }),
    ...(supersededBy && { supersededBy }),
    ...(decision && { decision }),
  };
};
// The waiting note (issue #99) is a closed vocabulary with bounded values, forwarded only as a complete note: `capacity`
// and `profile` must carry both counts (a profile also its bucket), and `retry` its parseable time, because each of
// those is the claim the reason makes. A note that cannot prove its own reason is dropped whole rather than printed, and
// a row that carried none keeps none, so a worker that predates this field is projected exactly as before.
const WAITING_REASONS = Object.freeze(['capacity', 'profile', 'retry']);
const WAITING_PROFILE = /^[a-z][a-z0-9-]{0,31}$/;
const waitingCount = value => Number.isSafeInteger(value) && value >= 0 && value <= OWNER_WORKSPACE_LIMITS.slots;
function taskWaitingView(waiting) {
  if (!isObject(waiting) || !WAITING_REASONS.includes(waiting.reason)) return undefined;
  const used = waitingCount(waiting.used) ? waiting.used : undefined;
  const limit = waitingCount(waiting.limit) && waiting.limit >= 1 ? waiting.limit : undefined;
  const bucket = typeof waiting.profile === 'string' && WAITING_PROFILE.test(waiting.profile) ? waiting.profile : undefined;
  const retryAt = clipText(waiting.retryAt, 40) !== undefined && !Number.isNaN(Date.parse(waiting.retryAt))
    ? waiting.retryAt.slice(0, 40) : undefined;
  if (waiting.reason === 'capacity') {
    if (used === undefined || limit === undefined) return undefined;
    return { reason: 'capacity', used, limit, ...(retryAt !== undefined && { retryAt }) };
  }
  if (waiting.reason === 'profile') {
    if (used === undefined || limit === undefined || bucket === undefined) return undefined;
    return { reason: 'profile', profile: bucket, used, limit, ...(retryAt !== undefined && { retryAt }) };
  }
  return retryAt === undefined ? undefined : { reason: 'retry', retryAt };
}
const HOLD_CODE_SET = new Set(HEALTH_VIEW_HOLD_CODES);
const PERMITTED_ACTION_SET = new Set(HEALTH_VIEW_PERMITTED_ACTIONS);
const HOLD_FAILURE_CLASS = /^[a-z][a-z0-9_]{0,39}$/;
function relayTaskHold(hold) {
  if (!isObject(hold) || !HOLD_CODE_SET.has(hold.code)) return undefined;
  if (typeof hold.failureClass !== 'string' || !HOLD_FAILURE_CLASS.test(hold.failureClass)) return undefined;
  if (!Number.isSafeInteger(hold.attempts) || hold.attempts < 0) return undefined;
  const at = clipText(hold.at, 40);
  if (at === undefined || Number.isNaN(Date.parse(at))) return undefined;
  const reason = clipText(hold.reason, MAX_TASK_NOTE);
  if (reason === undefined) return undefined;
  return { code: hold.code, reason, at, failureClass: hold.failureClass, attempts: hold.attempts,
    ...(Number.isSafeInteger(hold.epoch) && hold.epoch >= 0 && { epoch: hold.epoch }) };
}
function relayPermittedActions(raw, hold) {
  if (!hold || !Array.isArray(raw)) return undefined;
  const actions = [...new Set(raw.filter(action => typeof action === 'string' && PERMITTED_ACTION_SET.has(action)))];
  return actions.length > 0 ? actions : undefined;
}
// One Task row: the fields the workspace renders, and nothing a template would have to guard.
function taskRowView(row, detail = false) {
  if (!isObject(row) || !isTaskId(row.id) || typeof row.title !== 'string' ||
      !TASK_STATUSES.includes(row.status) || typeof row.createdAt !== 'string') return;
  const inboxItem = taskItemView(row.inboxItem);
  const hold = relayTaskHold(row.hold);
  const summary = {
    id: row.id, title: row.title.slice(0, MAX_TASK_TITLE), status: row.status, scheduled: row.scheduled === true,
    notBefore: clipText(row.notBefore, 40) ?? null, createdAt: row.createdAt.slice(0, 40),
    updatedAt: clipText(row.updatedAt, 40),
    ...(row.blueprint && typeof row.blueprint === 'object' && typeof row.blueprint.id === 'string' && {
      blueprint: { id: row.blueprint.id.slice(0, 64), revision: clipText(row.blueprint.revision, 64) },
    }),
    ...(row.profile && typeof row.profile === 'object' && typeof row.profile.id === 'string' && { profile: row.profile }),
    ...(row.review && typeof row.review === 'object' && { review: row.review }),
    ...(row.handoff && typeof row.handoff === 'object' && { handoff: row.handoff }),
    ...(row.finish && typeof row.finish === 'object' && { finish: row.finish }),
    ...(typeof row.blocked === 'string' && { blocked: row.blocked.slice(0, MAX_TASK_NOTE) }),
    ...(hold !== undefined && { hold }),
    ...(row.requiresPullRequest === true && { requiresPullRequest: true }),
    ...(typeof row.originTurnId === 'string' && { originTurnId: row.originTurnId.slice(0, 128) }),
    ...(typeof row.outcome === 'string' && { outcome: row.outcome.slice(0, MAX_TASK_SUMMARY) }),
    ...(typeof row.failure === 'string' && { failure: row.failure.slice(0, MAX_TASK_SUMMARY) }),
    ...(isTaskId(row.executionId) && { executionId: row.executionId }),
    ...(row.abortPending === true && { abortPending: true }),
    ...(clipText(row.stopConfirmedAt, 40) !== undefined && { stopConfirmedAt: row.stopConfirmedAt.slice(0, 40) }),
    ...(typeof row.progress === 'string' && { progress: row.progress.slice(0, MAX_TASK_NOTE) }),
    ...(inboxItem && { inboxItem }),
    // The row's place in the tree, forwarded from the ledger that derived it and bounded like every other field. A parent
    // is named only by a verified id; a malformed one is dropped instead of half-sent, and the two totals are forwarded
    // only as real counts (active never above the total it belongs to).
    ...(isTaskId(row.parentTaskId) && {
      parentTaskId: row.parentTaskId,
      ...(typeof row.parentTaskTitle === 'string' && { parentTaskTitle: row.parentTaskTitle.slice(0, MAX_TASK_TITLE) }),
    }),
    ...(row.isOrchestrator === true && { isOrchestrator: true }),
    ...(Number.isSafeInteger(row.childCount) && row.childCount >= 0 && {
      childCount: row.childCount,
      ...(Number.isSafeInteger(row.activeChildCount) && row.activeChildCount >= 0 && row.activeChildCount <= row.childCount &&
        { activeChildCount: row.activeChildCount }),
    }),
    ...(() => { const waiting = taskWaitingView(row.waiting); return waiting === undefined ? {} : { waiting }; })(),
  };
  if (!detail) return summary;
  // The requested catalog revision is detail-only, exactly as the worker serves it: the sealed snapshot records it only when
  // the create named one, and the list projection has no field for it. It is bounded and validated like every other
  // forwarded value, so a malformed hash is dropped rather than half-sent, and it never stands in for the resolved revision.
  const requested = row.blueprint?.catalogRevision;
  const blueprint = summary.blueprint && typeof requested === 'string' && /^[0-9a-f]{64}$/.test(requested)
    ? { ...summary.blueprint, catalogRevision: requested } : summary.blueprint;
  const items = Array.isArray(row.items) ? row.items.slice(0, MAX_TASK_ITEMS).map(taskItemView).filter(Boolean) : [];
  const activeItem = taskItemView(row.activeItem);
  const permittedActions = relayPermittedActions(row.permittedActions, hold);
  const plan = row.plan !== undefined ? boundedTaskPlan(row.plan) : undefined;
  const boardDispatch = boundedDispatchState(row.boardDispatch);
  return {
    ...summary,
    ...(permittedActions !== undefined && { permittedActions }),
    ...(blueprint && { blueprint }),
    input: clipText(row.input, MAX_TASK_INPUT) ?? '',
    items,
    ...(activeItem && { activeItem }),
    progress: Array.isArray(row.progress)
      ? row.progress.slice(0, MAX_TASK_PROGRESS).flatMap(note => (note && typeof note.note === 'string' && typeof note.at === 'string'
        ? [{ note: note.note.slice(0, MAX_TASK_NOTE), at: note.at.slice(0, 40) }] : []))
      : [],
    ...(plan !== undefined && { plan }),
    ...(boardDispatch && { boardDispatch }),
  };
}
// The Tasks half of the browser Inbox: the open items of this owner's own conversation, in the shape the panel already
// reads. The pod sends the list already filtered by `open`; this only validates and bounds what it forwards.
function relayTaskItems(payload) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.items)) throw fail(503);
  return payload.items.slice(0, MAX_TASK_ITEMS).flatMap(item => {
    if (!isTaskItem(item) || !isTaskId(item.taskId) || typeof item.createdAt !== 'string') return [];
    const choices = relayChoices(item.choices);
    const offerRevision = isValidOfferRevision(item.offerRevision) ? item.offerRevision : undefined;
    const offerAuthor = clipText(item.offerAuthor, 128);
    const offerAudience = relayOfferAudience(item.offerAudience);
    // `taskTitle` is the Task the item belongs to and `title` the item itself: two different lines, never one field doing
    // both jobs. The body of the item is a read of its own and is never part of this list.
    return [{
      id: item.id, taskId: item.taskId, taskTitle: clipText(item.taskTitle, MAX_TASK_TITLE) ?? '',
      kind: item.kind, title: item.title.slice(0, MAX_TASK_TITLE), createdAt: item.createdAt.slice(0, 40),
      ...(choices && { choices }),
      ...(offerRevision && { offerRevision }),
      ...(offerAuthor && { offerAuthor }),
      ...(offerAudience && { offerAudience }),
    }];
  });
}
// The Tasks half of the browser Inbox, closed items: the rows the ledger has recorded an answer, decline or cancellation
// for. It is a separate bounded read and a separate field, so the open list above keeps the shape it had; a worker that does
// not send the list at all (a build that predates it) gives no field rather than an empty one, because "nothing was resolved"
// and "this relay cannot list resolved items" must not look the same.
function relayResolvedTaskItems(payload) {
  if (!isObject(payload) || payload.resolved === undefined) return undefined;
  // A `resolved` that is not a list is *this field's* failure, not the Inbox's: the list is dropped and the open queue - the
  // rows the owner can actually answer - is served as it is. A 503 here would take the whole Inbox off the screen because one
  // additive half-read of it was malformed, which is the opposite of what a half-read is for.
  if (!Array.isArray(payload.resolved)) return undefined;
  return payload.resolved.slice(0, MAX_TASK_ITEMS).flatMap(item => {
    if (!isTaskItem(item) || !isTaskId(item.taskId) || typeof item.createdAt !== 'string') return [];
    if (!['answered', 'declined', 'cancelled', 'fenced'].includes(item.status)) return [];
    const respondedAt = clipText(item.respondedAt, 40);
    const choices = relayChoices(item.choices);
    const offerRevision = isValidOfferRevision(item.offerRevision) ? item.offerRevision : undefined;
    const offerAuthor = clipText(item.offerAuthor, 128);
    const offerAudience = relayOfferAudience(item.offerAudience);
    const supersededBy = clipText(item.supersededBy, 64);
    const decision = relayDecision(item.decision);
    return [{
      id: item.id, taskId: item.taskId, taskTitle: clipText(item.taskTitle, MAX_TASK_TITLE) ?? '',
      kind: item.kind, title: item.title.slice(0, MAX_TASK_TITLE), status: item.status,
      createdAt: item.createdAt.slice(0, 40),
      ...(respondedAt !== undefined && { respondedAt }),
      ...(choices && { choices }),
      ...(offerRevision && { offerRevision }),
      ...(offerAuthor && { offerAuthor }),
      ...(offerAudience && { offerAudience }),
      ...(supersededBy && { supersededBy }),
      ...(decision && { decision }),
    }];
  });
}
// The sidebar's counts. They are the pod's own aggregates over the owner's scope, so this is only a shape check: an
// answer with a missing or impossible number is a 503 and never a zero. A zero is a fact the workspace is allowed to show;
// a made-up one would say "nothing is waiting for you" during an outage, which is the one thing the counts must not say.
const validCount = value => Number.isSafeInteger(value) && value >= 0;
function relayWorkspaceCounts(payload) {
  const tasks = payload && typeof payload === 'object' ? payload.tasks : undefined;
  const inbox = payload && typeof payload === 'object' ? payload.inbox : undefined;
  if (!tasks || typeof tasks !== 'object' || !inbox || typeof inbox !== 'object') throw fail(503);
  const { running, paused } = tasks;
  const { questions, reports } = inbox;
  if (![running, paused, questions, reports].every(validCount)) throw fail(503);
  return { tasks: { running, paused }, inbox: { questions, reports } };
}
function relayTaskEvents(payload) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.events)) throw fail(503);
  return {
    events: payload.events.slice(0, 20).flatMap(event => (event && typeof event.text === 'string' &&
      typeof event.createdAt === 'string' && typeof event.taskId === 'string' && typeof event.kind === 'string'
      ? [{ taskId: event.taskId.slice(0, 32), kind: event.kind.slice(0, 32), text: event.text.slice(0, 500), createdAt: event.createdAt.slice(0, 40) }]
      : [])),
  };
}
function relayTaskList(payload) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.active) || !Array.isArray(payload.history)) throw fail(503);
  return {
    active: payload.active.slice(0, MAX_TASK_LIST).map(row => taskRowView(row)).filter(Boolean),
    history: payload.history.slice(0, MAX_TASK_LIST).map(row => taskRowView(row)).filter(Boolean),
    ...(typeof payload.historyCursor === 'string' && /^[0-9]{1,16}$/.test(payload.historyCursor) && { historyCursor: payload.historyCursor }),
    blueprints: Array.isArray(payload.blueprints)
      ? payload.blueprints.filter(id => typeof id === 'string' && BLUEPRINT_ID.test(id)).slice(0, 32) : [],
  };
}
function relayConversation(transcript) {
  return transcript.slice(0, 100).flatMap(entry => {
    if (!entry || !['user', 'assistant'].includes(entry.role) || typeof entry.text !== 'string') return [];
    return [{ role: entry.role, text: entry.text.slice(0, 16000) }];
  });
}
function relayTaskDetail(payload) {
  const task = payload && typeof payload === 'object' ? taskRowView(payload.task, true) : undefined;
  if (!task) throw fail(503);
  const transcript = Array.isArray(payload.transcript) ? relayConversation(payload.transcript) : [];
  const live = task.status === 'running' ? relayLive(payload.live) : undefined;
  const evidence = boundedPromptEvidence(payload?.evidence);
  // A live projection can be more than a tool round: between generations it carries the streaming reasoning or text, which
  // is exactly the gap the Task detail used to show as nothing. A retry is one of those fields - the first generation can be
  // rate-limited before it streams anything - so it crosses here like the Chat route's own live, or the Task detail could
  // never say it is waiting on one. Bound to the same fields the Chat route serves.
  return { task, ...(transcript.length > 0 && { transcript }),
    ...(live && (live.tools?.length || live.thinking || live.text || live.retry) && { live }),
    // The execution's prompt evidence, rebuilt through the producer's own allowlist so the browser-facing shape is
    // enforced on both sides of the wire. A field this build cannot validate is dropped: it is additive detail, and it
    // must never take the Task itself off the screen.
    ...(evidence !== undefined && { evidence }) };
}

// #104's health projection, forwarded from the worker that computed it over this exact execution's retained entries. Like
// the Inbox's resolved list this is an additive field, so a worker that predates it, or a projection that does not survive
// these checks, leaves the field absent instead of failing the transcript around it: the transcript is the owner's record,
// the health detail is advisory. No free-form report text crosses: a candidate carries its tool name and entry IDs, a
// pending call its tool and measured wait, and an incomplete history its codes. The board, a lease and a slot never appear.
const HEALTH_VIEW_STATUS = new Set(['observed', 'attention', 'incomplete', 'unavailable']);
const HEALTH_VIEW_ISSUES = new Set([...EXECUTION_HISTORY_ISSUES, ...HEALTH_VIEW_HISTORY_ISSUES]);
const HEALTH_VIEW_OUTCOMES = new Set(['failed', 'ok']);
const HEALTH_VIEW_PENDING = new Set(['observed', 'hung', 'unknown']);
const HEALTH_VIEW_FINDINGS = new Set(['slow-inference', 'hung-tool', 'whole-turn-backstop']);
const healthCount = (value, { positive = false } = {}) => Number.isSafeInteger(value) && (positive ? value > 0 : value >= 0);
// The workspace formats a retained instant with `toISOString()`, which throws outside what a `Date` can represent. The
// projection already refuses such a value; this is the second gate, so a worker that predates that bound cannot hand the
// browser a timestamp its own renderer fails on.
const healthDate = value => healthCount(value, { positive: true }) && value <= MAX_HEALTH_TIMESTAMP;
const healthName = value => (typeof value === 'string' && value.length > 0
  ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 64) : undefined);
const healthEntry = value => (healthCount(value, { positive: true }) ? value : undefined);
const healthHistory = value => (value === 'complete' || value === 'incomplete' ? value : undefined);
function relayExecutionHealth(raw) {
  if (!isObject(raw) || raw.schema !== EXECUTION_HEALTH_VIEW_SCHEMA || !HEALTH_VIEW_STATUS.has(raw.status)) return undefined;
  let hold;
  if (raw.hold !== undefined) {
    hold = relayTaskHold(raw.hold);
    if (hold === undefined) return undefined;
  }
  let permittedActions;
  if (raw.permittedActions !== undefined) {
    if (!hold || !Array.isArray(raw.permittedActions) || raw.permittedActions.length === 0 ||
        !raw.permittedActions.every(action => typeof action === 'string' && PERMITTED_ACTION_SET.has(action))) {
      return undefined;
    }
    permittedActions = [...new Set(raw.permittedActions)];
  }
  // The worker's own projection failure is a state of its own, not a missing field: it says the evidence could not be read.
  if (raw.status === 'unavailable') {
    return {
      schema: EXECUTION_HEALTH_VIEW_SCHEMA, status: 'unavailable',
      ...(hold !== undefined && { hold }),
      ...(permittedActions !== undefined && { permittedActions }),
    };
  }
  const { history, repetition, timing } = raw;
  if (!isObject(history) || typeof history.complete !== 'boolean' || typeof history.truncated !== 'boolean' ||
      typeof history.foreignEntries !== 'boolean' || !Array.isArray(history.issues)) return undefined;
  if (history.issues.length > 6 || !history.issues.every(issue => HEALTH_VIEW_ISSUES.has(issue))) return undefined;
  const issues = history.issues;
  if (!isObject(repetition) || !isObject(timing)) return undefined;
  if (!Array.isArray(repetition.candidates) || !Array.isArray(timing.pending) || !Array.isArray(timing.findings)) return undefined;
  // Every list is capped, and a worker that sends more than the projection itself allows is not truncated here: the field is
  // refused, because a silently shortened list would read as the whole evidence.
  if (repetition.candidates.length > 5 || timing.pending.length > 5 || timing.findings.length > 5) return undefined;
  const bad = Symbol('bad');
  const int = (value, positive = false) => (healthCount(value, { positive }) ? value : bad);
  const nullableInt = (value, positive = false) => (value === null ? null : int(value, positive));
  const nullableDate = value => (value === null ? null : (healthDate(value) ? value : bad));
  const candidates = repetition.candidates.map(candidate => {
    if (!isObject(candidate) || healthName(candidate.tool) === undefined ||
        !HEALTH_VIEW_OUTCOMES.has(candidate.outcome) || !healthHistory(candidate.history)) return bad;
    const streak = int(candidate.streak, true);
    const threshold = int(candidate.threshold, true);
    const firstEntryId = int(candidate.firstEntryId, true);
    const crossingEntryId = int(candidate.crossingEntryId, true);
    if ([streak, threshold, firstEntryId, crossingEntryId].includes(bad)) return bad;
    return { tool: healthName(candidate.tool), outcome: candidate.outcome, streak, threshold, firstEntryId, crossingEntryId,
      history: candidate.history };
  });
  if (candidates.includes(bad)) return undefined;
  const { inference, tools, turn } = timing;
  if (!isObject(inference) || !isObject(tools) || !isObject(turn) ||
      typeof tools.overlapping !== 'boolean' || (typeof turn.open !== 'boolean' && turn.open !== null) ||
      typeof turn.backstop !== 'boolean') return undefined;
  const pending = timing.pending.map(call => {
    if (!isObject(call) || healthName(call.tool) === undefined || !HEALTH_VIEW_PENDING.has(call.status)) return bad;
    const waitingMs = nullableInt(call.waitingMs);
    const thresholdMs = call.thresholdMs === undefined ? undefined : int(call.thresholdMs, true);
    if (waitingMs === bad || thresholdMs === bad) return bad;
    return { tool: healthName(call.tool), waitingMs, status: call.status, ...(thresholdMs !== undefined && { thresholdMs }) };
  });
  if (pending.includes(bad)) return undefined;
  const findings = timing.findings.map(finding => (isObject(finding) && HEALTH_VIEW_FINDINGS.has(finding.kind)
    ? { kind: finding.kind, thresholdMs: int(finding.thresholdMs, true) } : bad));
  if (findings.some(finding => finding === bad || finding.thresholdMs === bad)) return undefined;
  const entries = int(raw.entries);
  const operations = int(raw.operations);
  const totalCandidates = int(repetition.totalCandidates);
  const pendingTotal = int(timing.pendingTotal);
  const findingTotal = int(timing.findingTotal);
  const failureThreshold = int(repetition.failureThreshold, true);
  const successThreshold = int(repetition.successThreshold, true);
  const inferenceRow = {
    requests: int(inference.requests), known: int(inference.known), unknown: int(inference.unknown),
    totalMs: int(inference.totalMs), longestMs: nullableInt(inference.longestMs), slowRequests: int(inference.slowRequests),
    thresholdMs: int(inference.thresholdMs, true),
  };
  const toolsRow = {
    completed: int(tools.completed), known: int(tools.known), unknown: int(tools.unknown),
    totalMs: int(tools.totalMs), wallMs: int(tools.wallMs), overlapMs: int(tools.overlapMs),
  };
  const turnRow = {
    elapsedMs: nullableInt(turn.elapsedMs), lastEvidenceAt: nullableDate(turn.lastEvidenceAt),
    thresholdMs: int(turn.thresholdMs, true),
  };
  const observedAt = nullableDate(raw.observedAt);
  const firstEntryId = nullableInt(raw.firstEntryId, true);
  const lastEntryId = nullableInt(raw.lastEntryId, true);
  const lastEvidenceAt = nullableDate(raw.lastEvidenceAt);
  const hungToolMs = int(timing.hungToolMs, true);
  const rows = [entries, operations, totalCandidates, pendingTotal, findingTotal, failureThreshold, successThreshold,
    ...Object.values(inferenceRow), ...Object.values(toolsRow), ...Object.values(turnRow),
    observedAt, firstEntryId, lastEntryId, lastEvidenceAt, hungToolMs];
  if (rows.includes(bad) || entries < 0 || operations < 0 || operations > entries ||
      totalCandidates < candidates.length || pendingTotal < pending.length || findingTotal < findings.length) return undefined;
  return {
    schema: EXECUTION_HEALTH_VIEW_SCHEMA, status: raw.status, observedAt,
    entries, operations, firstEntryId, lastEntryId, lastEvidenceAt,
    history: { complete: history.complete, issues, truncated: history.truncated, foreignEntries: history.foreignEntries },
    repetition: { failureThreshold, successThreshold, totalCandidates, candidates },
    timing: {
      inference: inferenceRow, tools: { ...toolsRow, overlapping: tools.overlapping },
      pending, pendingTotal,
      turn: { open: turn.open, backstop: turn.backstop, ...turnRow },
      findings, findingTotal, hungToolMs,
    },
    ...(hold !== undefined && { hold }),
    ...(permittedActions !== undefined && { permittedActions }),
  };
}

function relayTaskTranscript(payload) {
  if (!Array.isArray(payload?.entries)) throw fail(503);
  const entries = payload.entries.slice(0, 100).flatMap(entry => {
    if (!entry || !['user', 'assistant', 'event'].includes(entry.role) || typeof entry.text !== 'string') return [];
    const tools = entry.role === 'assistant' ? relayTools(entry.tools, 'task') : [];
    return [{ role: entry.role, text: entry.text.slice(0, 16001), ...(tools.length && { tools }),
      ...(Number.isSafeInteger(entry.entryId) && entry.entryId > 0 && { entryId: entry.entryId }),
      ...(entry.role === 'assistant' && entry.step && { step: entry.step }) }];
  });
  const { usage, context, model, thinkingLevel } = payload;
  const evidence = boundedPromptEvidence(payload.evidence);
  const health = relayExecutionHealth(payload.health);
  return { entries, truncated: payload.truncated === true, usage, context, model, thinkingLevel,
    ...(evidence !== undefined && { evidence }),
    ...(health !== undefined && { health }) };
}

// The Sessions projection for the owner's own agent. The worker holds the work-session store and resolves each session's
// parent turn to the ID the browser knows, so nothing here reads a relay row: a version skew is a 503, a session outside
// the owner's scope is the same 404 whether it exists or not.
async function workerSessions(owner, id) {
  if (!workSessionsEnabled(owner.agent)) throw fail(404);
  const payload = await workerApi(owner.agent, `/v1/sessions${id ? `/${id}` : ''}`, {
    owner: owner.name, maxBytes: 1_048_576, timeout: 8000,
  });
  const summary = row => {
    if (!row || typeof row.id !== 'string' || !ID.test(row.id) || typeof row.parentTurnId !== 'string' ||
        !ID.test(row.parentTurnId) || !['queued', 'running', 'waiting', 'done', 'failed'].includes(row.status) ||
        row.target !== 'pod') return null;
    const blueprint = row.blueprint;
    return { id: row.id, parentTurnId: row.parentTurnId, status: row.status, target: row.target,
      title: clipText(row.title, 120) ?? 'Work session',
      ...(typeof blueprint?.id === 'string' && BLUEPRINT_ID.test(blueprint.id) &&
        typeof blueprint?.revision === 'string' && /^[0-9a-f]{64}$/.test(blueprint.revision) &&
        { blueprint: { id: blueprint.id, revision: blueprint.revision } }),
    };
  };
  if (!id) {
    if (!Array.isArray(payload?.sessions)) throw fail(503);
    return { sessions: payload.sessions.slice(0, 100).map(summary).filter(Boolean) };
  }
  const row = payload?.session;
  const session = summary(row);
  if (!session || session.id !== id || !Array.isArray(row.transcript)) throw fail(404);
  session.transcript = relayConversation(row.transcript);
  return { session };
}

// Tool images are blobs. The relay streams the worker's answer and never re-encodes it, and the owner assertion is the
// only thing addressing the image - so an owner's foreign turn and a missing one are the same 404.
//
// A body is read *with* its cap rather than after it (`readBounded`: the chunks are counted as they arrive, an announced
// length over the cap is refused before the first byte, and the stream is torn down the moment the count passes it). An
// upstream that answers a gigabyte - or never ends - therefore costs this relay the cap and no more, instead of being
// buffered whole and refused afterwards. An empty, unreadable or oversized body is a 503.
async function boundedRejectionBody(result, status) {
  if (status !== 403 && status !== 409) {
    await result.body?.cancel();
    return undefined;
  }
  try {
    const parsed = JSON.parse((await readBounded(result, 4096, AbortSignal.timeout(2000))).toString('utf8'));
    if (typeof parsed?.code === 'string' && /^[a-z0-9_]{1,40}$/.test(parsed.code)) {
      return { error: 'Request rejected', code: parsed.code };
    }
  } catch { /* Bounded error body only; status still governs. */ }
  return undefined;
}

async function workerImage(owner, path, { limit = MAX_TURN_BLOB_BYTES, types = TOOL_IMAGE_TYPE } = {}) {
  const { url, token } = config.agents.get(owner.agent);
  await speaks(owner.agent);
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(8000)]);
  let result;
  try {
    result = await fetch(`${url}${path}`, {
      redirect: 'error', headers: { authorization: `Bearer ${token}`, [OWNER_HEADER]: owner.name }, signal,
    });
  } catch { throw fail(503); }
  if (!result.ok) {
    const status = result.status === 404 || result.status === 410 || result.status === 403 ? result.status : 503;
    throw fail(status, await boundedRejectionBody(result, status));
  }
  const type = result.headers.get('content-type') ?? '';
  if (!types.test(type)) {
    await result.body?.cancel();
    throw fail(503);
  }
  let data;
  try { data = Buffer.from(await readBounded(result, limit)); } catch { throw fail(503); }
  if (data.length === 0 || data.length > limit) throw fail(503);
  return { type, data };
}

// A picture is bytes with the type this relay read from them, never cacheable and never sniffed.
function respondImage(res, { type, data }) {
  res.writeHead(200, {
    'content-type': type, 'content-length': data.length, 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  return res.end(data);
}

// Every relay-to-worker turn request asserts the owner the relay itself established, and a submission also carries a
// freshly minted admission token bound to this turn, this owner, this agent and the exact submitted text. Reads assert the
// owner alone; the worker scopes its row to it. Both are set here because this is the one function every relay turn call
// passes through: the web submit, the Inbox-answer continuation, the messaging dispatch and the device submission all end
// in this call. The owner is never taken from a request body - a caller here has already resolved it from config or from
// the transport identity the route check admitted.
//
// A submission names two turn IDs, because they answer two questions. `id` is the relay-scoped key the admission is bound
// to and the key Pi admits the turn under, so two owners of one agent cannot collide; the worker refuses a submission whose
// `clientId` does not derive it, which is what keeps one admission to one row. `clientId` is the turn the owner was shown;
// it travels in the body so the worker files its row - and answers every client-facing read - under that ID. `clientId` is
// always the ID of the turn this relay admitted, never a field a client supplied; a caller whose owner is a messaging
// transport principal derives `id` from that principal and names the durable job's own ID as `clientId`.
async function worker(agent, id, input, owner, clientId = id, inspect = false) {
  const { url, token } = config.agents.get(agent);
  if (!isOwnerId(owner)) throw new TypeError('A turn needs the owner the relay established');
  await speaks(agent);
  const body = input && { ...input, clientId };
  // The two addresses are the two IDs: a submission names the relay-scoped key Pi admits the turn under, and a read names
  // the client-visible ID its owner knows. A caller with one ID uses it for both.
  const target = input ? id : clientId;
  // Ordinary status polls and messaging adapters need no durable evidence read.
  const query = !input && inspect ? '?evidence=1' : '';
  let result;
  try {
    result = await fetch(`${url}/v1/turns/${target}${query}`, {
      method: input ? 'PUT' : 'GET', redirect: 'error',
      headers: {
        authorization: `Bearer ${token}`,
        [OWNER_HEADER]: owner,
        // The token signs the text the worker will verify, so it is that same string, not a re-encoding of the body.
        ...(input && {
          'content-type': 'application/json',
          [ADMISSION_HEADER]: admission.mint({ turn: id, owner, agent, input: input.text }),
        }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      // A document submission carries its bytes as base64 in this body, so it gets a longer deadline than a text turn; a
      // retry is paced by the queue, not by this timeout.
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(input?.documents ? 30_000 : 8000)]),
    });
  } catch { throw fail(503); }
  // A refusal is not a success: the worker's 4xx is final for this turn and the caller reports the turn as failed.
  if (!result.ok) {
    const status = result.status >= 400 && result.status < 500 ? result.status : 503;
    throw fail(status, await boundedRejectionBody(result, status));
  }
  let turn;
  try { turn = await result.json(); } catch { throw fail(503); }
  if (!['pending', 'done', 'failed'].includes(turn?.status)) throw fail(503);
  // The turn's execution detail carries its prompt evidence too, rebuilt through the producer's own allowlist. A field this
  // build cannot validate is dropped rather than failing the whole turn: the execution is the answer, the evidence is
  // additive detail about it.
  const evidence = inspect ? boundedPromptEvidence(turn.evidence) : undefined;
  const detail = { ...(evidence !== undefined && { evidence }) };
  if (turn.status === 'done' && typeof turn.text === 'string') {
    const tools = relayTools(turn.tools, 'result');
    const usage = relayTurnTokens(turn.usage);
    return { ...turnActions(turn, agent), status: 'done', text: turn.text.slice(0, 16000), ...(tools.length > 0 && { tools }), ...(usage && { usage }), ...detail };
  }
  if (turn.status === 'pending') {
    const live = relayLive(turn.live);
    return {
      status: 'pending',
      // The worker reports the activity of the turn in its own projection; it is queued until the turn has output.
      ...(turn.activity === 'running' || turn.activity === 'queued' ? { activity: turn.activity } : {}),
      ...(live !== undefined && { live }),
      ...detail,
    };
  }
  const usage = relayTurnTokens(turn.usage);
  return { status: 'failed', text: 'This turn could not be completed.', ...(usage && { usage }), ...detail };
}

const escapeHtml = value => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const sessionCookie = (token, maxAge) => `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${cookieSecure ? '; Secure' : ''}`;
const clearedCookie = () => `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${cookieSecure ? '; Secure' : ''}`;

function sendLogin(res, status, message) {
  const body = loginPage.replace('<!--LOGIN-ERROR-->', message
    ? `<p id="login-error" class="login-error" role="alert">${escapeHtml(message)}</p>` : '');
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
    'content-security-policy': LOGIN_CSP, 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    ...(status === 401 && { 'www-authenticate': 'Basic realm="Manolo", charset="UTF-8"' }),
  });
  res.end(body);
}

async function readLoginForm(req) {
  if (!matchingContentType(req, 'application/x-www-form-urlencoded', { single: true })) throw fail(415);
  const bytes = await readBoundedBody(req, 4096);
  if (!bytes) throw fail(413);
  const form = new URLSearchParams(bytes.toString('utf8'));
  return { username: form.get('username') ?? '', password: form.get('password') ?? '' };
}

async function login(req, res) {
  // A cross-site form post must not be able to sign the browser into someone else's account.
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && !['same-origin', 'none'].includes(site)) throw fail(403);
  const address = req.socket.remoteAddress ?? 'unknown';
  if (loginBlocked(address)) {
    return sendLogin(res, 429, 'Too many failed sign-in attempts. Wait a few minutes and try again.');
  }
  const { username, password } = await readLoginForm(req);
  const entry = config.owners.get(username);
  const valid = entry !== undefined && password.length <= 256 && equal(password, entry.password);
  if (!valid) {
    recordLoginFailure(address);
    // One message for every failure: never reveal whether the username exists.
    return sendLogin(res, 401, 'That username and password did not match.');
  }
  loginFailures.delete(address);
  const { token, maxAge } = sessions.issue(username);
  res.writeHead(303, { location: '/', 'set-cookie': sessionCookie(token, maxAge), 'cache-control': 'no-store' });
  res.end();
}

// Owner-facing MCP management talks to the owner's own worker. The relay holds the agent token; the browser never does.
// A request forwarded to one agent's worker, byte for byte: the path as it arrived, the method, the caller's own
// credential and a body the relay already bounded. Responses are read here, bounded, and written by the caller, so a
// worker cannot stream an unbounded answer into the relay. An unreachable worker throws, and every caller turns that into
// a 503 - never into an empty success.
async function forwardToWorker(agent, {
  method = 'GET', path, authorization, owner, contentType, body, headers, timeout = 15_000,
} = {}) {
  const worker = config.agents.get(agent);
  if (!worker) throw fail(404);
  await speaks(agent);
  let response;
  try {
    response = await fetch(`${worker.url}${path}`, {
      method,
      redirect: 'error',
      headers: {
        // A caller that brought its own credential keeps it - a device JWT, a companion's runtime key - and anything else
        // is sent as this process, which is what the owner routes and an execution require.
        authorization: authorization ?? `Bearer ${worker.token}`,
        ...(owner !== undefined && { [OWNER_HEADER]: owner }),
        ...(contentType !== undefined && { 'content-type': contentType }),
        ...headers,
      },
      ...(body !== undefined && { body }),
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(timeout)]),
    });
  } catch { throw fail(503); }
  let payload;
  try {
    payload = await readBounded(response, 512 * 1024, AbortSignal.timeout(timeout));
  } catch { throw fail(503); }
  return { status: response.status, headers: response.headers, body: payload };
}

// The relay refuses to serve a worker whose wire it does not speak (design §8). Every forward, every turn read, every
// dispatch and every task call passes through here first, so a rolling upgrade that leaves a pod a version behind answers
// `503 protocol_skew` with the two numbers, instead of a 404 from a route that moved or a turn that is admitted and never
// answered. The probe is unauthenticated on the worker and cached for seconds, never forever: a matching worker costs one
// extra request per window, and a skewing one is re-checked so an upgrade is noticed without restarting the relay.
//
// Nothing else changes: a worker that reports no version at all is not skew - it is older than the contract, or down - and
// the request is what refuses it, with the answer that surface already used.
async function speaks(agent) {
  const worker = config.agents.get(agent);
  if (!worker) throw fail(404);
  const skew = await protocolWatch.check(worker.url);
  if (skew) throw fail(503, skew);
}

async function workerApi(agent, path, { method = 'GET', body, maxBytes = 256 * 1024, owner, approval, timeout = 30_000 } = {}) {
  const { url, token } = config.agents.get(agent);
  await speaks(agent);
  let response;
  try {
    response = await fetch(`${url}${path}`, {
      method, redirect: 'error',
      headers: {
        authorization: `Bearer ${token}`,
        // Turn state is owner-scoped on the worker. The assertion is the owner this relay established, never one taken
        // from a request body, and it is re-checked on the worker against its configured owner set.
        ...(owner !== undefined && { [OWNER_HEADER]: owner }),
        ...(approval !== undefined && { [APPROVAL_HEADER]: approval }),
        ...(body !== undefined && { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
  } catch { throw fail(503); }
  // A worker is trusted, but a version skew or a bug must not be able to stream an unbounded body into the relay.
  let result;
  try {
    result = JSON.parse((await readBounded(response, maxBytes, AbortSignal.timeout(timeout))).toString('utf8'));
  } catch { throw fail(503); }
  if (!response.ok) {
    const status = response.status >= 400 && response.status < 500 ? response.status : 503;
    const code = (status === 403 || status === 409) && typeof result?.code === 'string' && /^[a-z0-9_]{1,40}$/.test(result.code)
      ? result.code : undefined;
    throw fail(status, code ? { error: 'Request rejected', code } : undefined);
  }
  return result;
}

async function readPlanBody(req, maxBytes, parse) {
  if (!matchingContentType(req, 'application/json', { single: true })) throw fail(415);
  const bytes = await readBoundedBody(req, maxBytes);
  if (!bytes) throw fail(413);
  try { return parse(bytes); } catch { throw fail(400); }
}

// The relay cannot resolve the worker's catalog or Conversation. Ask the owner's worker for the
// exact digest, then send the same proposal back for independent revalidation. No caller-supplied
// digest, signature or identity crosses this boundary. plan.offer can persist a proposal only.
async function savePlanOffer(req, owner, clientId) {
  const body = await readPlanBody(req, 256 * 1024, parseUtf8Json);
  if (!ownFields(body, 'offerId', 'declaration') || !isObject(body.declaration)
      || typeof body.offerId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(body.offerId)) throw fail(400);
  const turn = `/v1/turns/${clientId}`;
  const request = { method: 'POST', owner: owner.name, body, maxBytes: 1024, timeout: 8000 };
  const preview = planOfferReceipt(await workerApi(owner.agent, `${turn}/plan-preview`, request), body.offerId);
  if (!preview) throw fail(503);
  const approval = admission.mintApproval({
    owner: owner.name, agent: owner.agent, action: 'plan.offer', digest: preview.digest,
  });
  const result = await workerApi(owner.agent, `${turn}/plan-offers`, { ...request, approval });
  const receipt = planOfferReceipt(result, body.offerId);
  if (receipt?.digest !== preview.digest) throw fail(503);
  return receipt;
}

async function reviewPlanOffer(owner, path, offerId) {
  const payload = await workerApi(owner.agent, path, {
    owner: owner.name, maxBytes: 2 * 1024 * 1024, timeout: 8000,
  });
  const view = planOfferReview(payload, offerId);
  if (!view) throw fail(503);
  return view;
}

async function decidePlanOffer(req, owner, path, offerId) {
  const body = await readPlanBody(req, 1024, parsePlanDecision);
  // The owner's digest is a precondition, not signing material. Re-read even on retry; only the
  // worker transaction can decide a race or return an existing receipt.
  const view = await reviewPlanOffer(owner, path, offerId);
  if (view.digest !== body.digest || (view.decision !== null && view.decision !== body.decision)) throw fail(409);
  const approval = admission.mintApproval({
    owner: owner.name, agent: owner.agent, digest: view.digest,
    action: body.decision === 'approve' ? PLAN_FILING_ACTION : 'plan.decline',
  });
  const result = await workerApi(owner.agent, `${path}/decision`, {
    method: 'POST', owner: owner.name, body, approval, maxBytes: 1024, timeout: 8000,
  });
  const receipt = planDecisionReceipt(result, offerId, body);
  if (!receipt) throw fail(503);
  return receipt;
}

// A selector narrows the owner's grant; it never chooses a worker or supplies assignment fields.
// Keep the same route through preview and approval, including the legacy unqualified form.
async function boardDispatch(req, owner, clientId, selector) {
  const site = req.headers['sec-fetch-site'];
  const origin = req.headers.origin;
  const expected = publicOrigin ? URL.parse(publicOrigin)?.origin : `${cookieSecure ? 'https' : 'http'}://${req.headers.host}`;
  if ((site !== undefined && site !== 'same-origin') || (origin !== undefined && (origin === 'null' || origin !== expected))) throw fail(403);
  const grants = config.sharedBoards.get(owner.name);
  if (!canDispatch(grants, owner.agent, selector)) throw fail(403);
  const suffix = selector ? `/${selector.board}/${selector.id}` : '';
  const path = `/v1/turns/${clientId}/board-dispatch${suffix}`;
  async function readView(options, preview) {
    let raw;
    try {
      raw = await workerApi(owner.agent, path, { owner: owner.name, maxBytes: 32 * 1024, timeout: 8000, ...options });
    } catch (error) {
      throw fail(error.statusCode ?? 503);
    }
    // Logout during either hop must withhold the input, even if Basic auth could now take over.
    const current = ownerAuth(req);
    if (current?.name !== owner.name || current.via !== owner.via) throw fail(401);
    return boardDispatchView(raw, grants, owner.agent, preview, selector);
  }
  if (req.method === 'GET') return readView();
  if (req.headers['x-manolo-request'] !== '1') throw fail(403);
  const body = await readPlanBody(req, 1024, parsePlanDecision);
  if (body.decision !== 'approve') throw fail(400);
  const preview = await readView();
  if (preview.digest !== body.digest) throw fail(409);
  const approval = admission.mintApproval({
    owner: owner.name, agent: owner.agent, action: 'board.dispatch', digest: preview.digest,
  });
  return readView({ method: 'POST', body, approval }, preview);
}

async function dashboardApi(owner, path, options) {
  const result = await workerApi(owner.agent, path, { ...options, owner: owner.name, maxBytes: 512 * 1024, timeout: 8000 });
  try { return dashboardView(result); }
  catch { throw fail(503); }
}

// The only read of what a conversation said. A transport job keeps routing and a turn key but its body was scrubbed when
// the job became terminal, so the worker's turn store is the one retained copy. The batch is bounded, the scope is the
// transport principal the relay's own row recorded - never a client's - and the projection is exactly the text and the
// recorded reply: no tool arguments, tool output, image references, documents or workspace paths travel through here.
// A worker that predates the batch read (404), or one that does not serve this transport principal (403), retains nothing
// this relay can show: that is reported per message as "not retained", never as an empty conversation or an outage.
async function readTurnEntries(agent, principal, ids) {
  let payload;
  try {
    payload = await workerApi(agent, '/v1/turn-entries', {
      method: 'POST', owner: principal, body: { ids }, maxBytes: 2 * 1024 * 1024, timeout: 8000,
    });
  } catch (error) {
    // An older worker (404) or one that does not serve this transport principal (403) has nothing retained to show.
    // Anything else - an outage, or this relay's own credential being refused - is a 503 and never a 401 that would send
    // the owner to the sign-in page over a session that is perfectly valid.
    if (error?.statusCode === 404 || error?.statusCode === 403) return new Map();
    throw fail(503);
  }
  if (!payload || !Array.isArray(payload.entries)) throw fail(503);
  const entries = new Map();
  for (const entry of payload.entries) {
    if (!entry || typeof entry.id !== 'string' || !ID.test(entry.id) || typeof entry.text !== 'string' ||
        !['pending', 'done', 'failed'].includes(entry.status)) throw fail(503);
    entries.set(entry.id, { text: entry.text, status: entry.status, ...(typeof entry.reply === 'string' && { reply: entry.reply }) });
  }
  return entries;
}

async function globalContextApi(owner, path, method, body) {
  const result = await workerApi(owner.agent, path, { owner: owner.name, method, body, maxBytes: GLOBAL_CONTEXT_WIRE_LIMIT, timeout: 8000 });
  const revision = value => value === null || (typeof value === 'string' && /^[0-9a-f]{64}$/.test(value));
  try {
    if (!revision(result?.revision) || !revision(result?.previous)) throw fail(503);
    return { revision: result.revision, previous: result.previous, files: validateGlobalFiles(result.files) };
  } catch { throw fail(503); }
}

// The agent-local Blueprint bundle, projected the way the global context store is: the relay validates the worker's answer
// against the same shapes and caps the worker applies, so a skewed or malformed document becomes a 503 instead of a body a
// template would dereference. The relay stores nothing and interprets nothing - the bundle lives on the agent's own volume.
const BLUEPRINT_SOURCES = ['local', 'gitops'];
const BLUEPRINT_ORIGINS = ['published', 'changed-on-disk'];
const BLUEPRINT_VIA = ['import', 'publish', 'rollback'];
function blueprintProjection(value) {
  const revision = candidate => candidate === null || (typeof candidate === 'string' && /^[0-9a-f]{64}$/.test(candidate));
  const text = (item, key, limit) => (typeof item?.[key] === 'string' ? item[key].slice(0, limit) : undefined);
  if (!isObject(value) || !BLUEPRINT_SOURCES.includes(value.source)) throw fail(503);
  if (!revision(value.revision) || !revision(value.previous)) throw fail(503);
  if (value.origin !== null && !BLUEPRINT_ORIGINS.includes(value.origin)) throw fail(503);
  if (value.via !== null && !BLUEPRINT_VIA.includes(value.via)) throw fail(503);
  for (const key of ['blueprints', 'profiles', 'repositories', 'revisions', 'warnings']) {
    if (!Array.isArray(value[key])) throw fail(503);
  }
  const path = item => Array.isArray(item?.files) ? item.files.slice(0, 8).flatMap(file => typeof file?.path === 'string'
    ? [{ path: file.path.slice(0, 256), bytes: Number.isSafeInteger(file.bytes) && file.bytes >= 0 ? file.bytes : 0 }] : []) : [];
  const profile = item => (isObject(item?.profile) && typeof item.profile.id === 'string'
    ? { id: item.profile.id.slice(0, 64), ...(text(item.profile, 'model', 128) !== undefined && { model: text(item.profile, 'model', 128) }),
      ...(typeof item.profile.thinkingLevel === 'string' && { thinkingLevel: item.profile.thinkingLevel.slice(0, 16) }) }
    : undefined);
  const blueprint = item => {
    if (typeof item?.id !== 'string') return undefined;
    const resolved = profile(item);
    return {
      id: item.id.slice(0, 64),
      role: item.role === 'conversation' ? 'conversation' : 'task',
      ...(text(item, 'description', 200) !== undefined && { description: text(item, 'description', 200) }),
      ...(resolved && { profile: resolved }),
      ...(Array.isArray(item.tools) && { tools: item.tools.slice(0, 64).flatMap(tool => typeof tool === 'string' ? [tool.slice(0, 64)] : []) }),
      ...(item.tools === null && { tools: null }),
      ...(isObject(item.repository) && typeof item.repository.name === 'string' && {
        repository: { name: item.repository.name.slice(0, 64), ...(text(item.repository, 'base', 128) !== undefined && { base: text(item.repository, 'base', 128) }) },
      }),
      ...(item.globalContext === true && { globalContext: true }),
      ...(item.orchestrator === true && { orchestrator: true }),
      files: path(item),
      available: item.available === true,
      ...(text(item, 'reason', 400) !== undefined && { reason: text(item, 'reason', 400) }),
    };
  };
  // An empty file map is what a GitOps-sourced projection carries; a local one is the bundle's own text, judged by the same
  // validator a publish is judged by (and by the same caps), so an oversized or non-text answer is a skew, not a document.
  const empty = isObject(value.files) && Object.keys(value.files).length === 0;
  const files = empty ? {} : validateBlueprintFiles(value.files);
  return {
    source: value.source, revision: value.revision, previous: value.previous,
    origin: value.origin, via: value.via, createdAt: text(value, 'createdAt', 40) ?? null, changed: value.changed === true,
    ...(text(value, 'unavailable', 400) !== undefined && { unavailable: text(value, 'unavailable', 400) }),
    files,
    blueprints: value.blueprints.slice(0, TASK_CATALOG_LIMIT).map(blueprint).filter(Boolean),
    ...(blueprint(value.conversation) && { conversation: blueprint(value.conversation) }),
    profiles: value.profiles.slice(0, TASK_PROFILE_LIMIT).flatMap(item => typeof item?.id === 'string' ? [{
      id: item.id.slice(0, 64),
      ...(text(item, 'description', 200) !== undefined && { description: text(item, 'description', 200) }),
      ...(text(item, 'model', 128) !== undefined && { model: text(item, 'model', 128) }),
      ...(typeof item.thinkingLevel === 'string' && { thinkingLevel: item.thinkingLevel.slice(0, 16) }),
      available: item.available === true,
    }] : []),
    repositories: value.repositories.slice(0, 16).flatMap(item => typeof item?.name === 'string' ? [{
      name: item.name.slice(0, 64), ...(text(item, 'base', 128) !== undefined && { base: text(item.base, 128) }), permitted: item.permitted === true,
    }] : []),
    revisions: blueprintRevisions(value.revisions),
    warnings: value.warnings.slice(0, 8).flatMap(item => isObject(item) && typeof item.code === 'string' && typeof item.message === 'string'
      ? [{ code: item.code.slice(0, 40), message: item.message.slice(0, 400) }] : []),
  };
}

// One retained revision, as the panel lists it: the id a pin resolves to, where it came from, and whether it is the one in
// force.
function blueprintRevisions(list) {
  return list.slice(0, MAX_REVISIONS).flatMap(item => typeof item?.revision === 'string' && /^[0-9a-f]{64}$/.test(item.revision) ? [{
    revision: item.revision,
    origin: BLUEPRINT_ORIGINS.includes(item.origin) ? item.origin : 'published',
    via: BLUEPRINT_VIA.includes(item.via) ? item.via : null,
    ...(typeof item.createdAt === 'string' && { createdAt: item.createdAt.slice(0, 40) }),
    active: item.active === true,
  }] : []);
}

async function blueprintsApi(owner, path, method, body) {
  let result;
  try {
    result = await workerApi(owner.agent, path, { owner: owner.name, method, body, maxBytes: BLUEPRINT_WIRE_LIMIT, timeout: 8000 });
  } catch (error) {
    // A worker that refuses this relay's own credential or owner assertion is an outage here, never a 401/403 that would
    // send a signed-in owner to the sign-in page over a session that is perfectly valid.
    if (error?.statusCode === 401 || error?.statusCode === 403) throw fail(503);
    throw error;
  }
  try {
    // The retained-revision list is its own small document; everything else is the projection.
    if (Array.isArray(result?.revisions) && !('source' in result)) return { revisions: blueprintRevisions(result.revisions) };
    return blueprintProjection(result);
  } catch { throw fail(503); }
}

// The panel renders what it gets, so the relay projects a worker's inventory onto the fields it reads: a version skew or
// a malformed row becomes 503 instead of a null a template would dereference.
const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

function capabilityInventory(value) {
  const text = (item, key, limit = 4096) => (typeof item?.[key] === 'string' ? item[key].slice(0, limit) : undefined);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail(503);
  const agent = value.agent;
  if (!agent || typeof agent !== 'object' || Array.isArray(agent) || typeof agent.instructions !== 'string' ||
      typeof agent.id !== 'string') throw fail(503);
  const rows = (key, project, limit) => {
    const list = value[key];
    if (!Array.isArray(list)) throw fail(503);
    return list.slice(0, limit).map(project).filter(Boolean);
  };
  // A worker that predates a section returns no field at all; that is an empty inventory, not a broken response.
  const optionalRows = (key, project, limit) => {
    const list = value[key];
    return Array.isArray(list) ? list.slice(0, limit).map(project).filter(Boolean) : [];
  };
  // The catalog for creating work, forwarded as the worker filtered it. The limit is the validated configured maximum
  // for both Blueprint formats, so this projection can never hide a row that create_task still accepts. `tools` stays
  // absent when the worker omitted the detail, and stays `null` when the Blueprint uses the worker's default set.
  //
  // One row shape serves the catalog and the conversation Blueprint: the conversation row is prompt context for Chat and
  // is never a Task target, so it is forwarded on its own top-level field and never inside `blueprints`.
  const blueprintRow = item => {
    if (typeof item?.id !== 'string') return undefined;
    const profile = item.profile && typeof item.profile === 'object' && typeof item.profile.id === 'string'
      ? {
        id: item.profile.id.slice(0, 64),
        ...(text(item.profile, 'model', 128) !== undefined && { model: text(item.profile, 'model', 128) }),
        ...(THINKING_LEVELS.includes(item.profile.thinkingLevel) && { thinkingLevel: item.profile.thinkingLevel }),
      } : undefined;
    const repository = item.repository && typeof item.repository === 'object' && typeof item.repository.name === 'string'
      ? { name: item.repository.name.slice(0, 64), base: text(item.repository, 'base', 128) ?? '' } : undefined;
    const files = Array.isArray(item.files) ? item.files.slice(0, 8).flatMap(file =>
      typeof file?.path === 'string'
        ? [{ path: file.path.slice(0, 256), bytes: Number.isSafeInteger(file.bytes) && file.bytes >= 0 ? file.bytes : 0 }]
        : []) : undefined;
    const tools = Array.isArray(item.tools)
      ? item.tools.slice(0, 64).flatMap(tool => typeof tool === 'string' ? [tool.slice(0, 64)] : []) : item.tools;
    return {
      id: item.id.slice(0, 64),
      ...(item.role === 'task' || item.role === 'conversation' ? { role: item.role } : {}),
      ...(item.globalContext === true && { globalContext: true }),
      ...(text(item, 'description', 200) !== undefined && { description: text(item, 'description', 200) }),
      ...(profile && { profile }),
      ...(tools === null && { tools: null }),
      ...(Array.isArray(tools) && { tools }),
      ...(files !== undefined && { files }),
      ...(repository && { repository }),
    };
  };
  const conversation = value.conversation && typeof value.conversation === 'object' && !Array.isArray(value.conversation)
    ? blueprintRow(value.conversation) : undefined;
  return {
    agent: {
      id: agent.id.slice(0, 128),
      instructions: agent.instructions.slice(0, 4000),
      ...(typeof agent.workSessionRules === 'string' && { workSessionRules: agent.workSessionRules.slice(0, 4000) }),
    },
    ...(conversation && { conversation }),
    tools: rows('tools', item => typeof item?.name === 'string' && {
      name: item.name.slice(0, 64),
      ...(text(item, 'description', 200) !== undefined && { description: text(item, 'description', 200) }),
      ...(text(item, 'source', 64) !== undefined && { source: text(item, 'source', 64) }),
    }, 128),
    blueprints: rows('blueprints', blueprintRow, TASK_CATALOG_LIMIT),
    profiles: optionalRows('profiles', item => typeof item?.id === 'string' && {
      id: item.id.slice(0, 64),
      ...(text(item, 'description', 200) !== undefined && { description: text(item, 'description', 200) }),
      ...(text(item, 'model', 128) !== undefined && { model: text(item, 'model', 128) }),
      ...(THINKING_LEVELS.includes(item?.thinkingLevel) && { thinkingLevel: item.thinkingLevel }),
    }, TASK_PROFILE_LIMIT),
    agentsFiles: rows('agentsFiles', item => typeof item?.path === 'string' && {
      path: item.path.slice(0, 1024),
      bytes: Number.isSafeInteger(item.bytes) && item.bytes >= 0 ? item.bytes : 0,
      ...(item.source === 'global' && { source: 'global' }),
    }, 16),
    skills: rows('skills', item => typeof item?.name === 'string' && {
      name: item.name.slice(0, 64),
      ...(text(item, 'description', 200) !== undefined && { description: text(item, 'description', 200) }),
      ...(text(item, 'path', 1024) !== undefined && { path: text(item, 'path', 1024) }),
      ...(text(item, 'source', 32) !== undefined && { source: text(item, 'source', 32) }),
      ...(item?.manual === true && { manual: true }),
    }, 16),
  };
}

// A bounded, read-only delegation to the worker's own workspace API. The relay used to reshape every one of these reads in
// this process, which meant a view owned by the pod could not change without a relay release. This prefix removes that
// coupling: the relay owns exactly two things here - who the browser is, and the one transformation
// `/api/agent-workspace/<version>/<segments>` -> `/v<N>/owner-workspace/<segments>` - and the worker owns the routes, the
// filters and the documents under it, including an Inbox item's Markdown body and its pictures. There is deliberately no
// route or parameter vocabulary in this file: a canonical suffix this build has never heard of is the worker's to answer or
// refuse, and a new worker route needs no relay release at all.
const AGENT_WORKSPACE_PREFIX = '/api/agent-workspace';
// The version this surface serves is the owner-workspace contract's own, read from it rather than repeated here, so the
// browser's prefix and the worker's namespace cannot drift apart: `/api/agent-workspace/v2/...` is `/v2/owner-workspace/...`.
const AGENT_WORKSPACE_VERSION = `v${OWNER_WORKSPACE_VERSION}`;
const AGENT_WORKSPACE_WORKER_PREFIX = OWNER_WORKSPACE_PREFIX;
// Canonical, ASCII, nonempty: nothing to percent-decode, no dot segment, no case folding and no empty segment, so a browser
// cannot spell a worker path this process did not derive from its own fixed prefix. Depth and length are fixed and short.
const AGENT_WORKSPACE_SEGMENT = /^[a-z0-9][a-z0-9-]{0,31}$/;
const AGENT_WORKSPACE_MAX_SEGMENTS = 4;
// The wire caps: a query longer than any read needs, and the same 1 MiB the relay's own Task list already allowed. Every
// delegated read shares both, because how many routes exist is the worker's business and not a number in this table.
const AGENT_WORKSPACE_MAX_QUERY = 2048;
const AGENT_WORKSPACE_MAX_BYTES = 1_048_576;
const reservedAgentWorkspace = path => path === AGENT_WORKSPACE_PREFIX || path.startsWith(`${AGENT_WORKSPACE_PREFIX}/`);

// The query is re-serialized by URLSearchParams, so what the worker receives is this process's canonical encoding of the same
// parameters - same keys, same order, same repeats, same values - and never the browser's bytes. Nothing here knows a
// parameter name, which is what lets a worker add a filter without a relay edit.
function agentWorkspaceQuery(search) {
  if (search.length < 2) return '';
  const canonical = new URLSearchParams(search).toString();
  if (canonical === '') return '';
  // Decoding can expand a raw query beyond the bound, so the canonical form is bounded too.
  if (canonical.length > AGENT_WORKSPACE_MAX_QUERY) throw fail(414);
  return `?${canonical}`;
}

// The reserved prefix is answered entirely here: the version, the segments or the method decide what the browser gets, and an
// unrecognised one is this surface's own refusal rather than another route's guess. Only a canonical read at this build's
// version reaches the worker's owner-workspace namespace, and it reaches it with the relay's own credential and owner
// assertion.
async function agentWorkspace(req, res, path, search, owner) {
  const rest = path.slice(AGENT_WORKSPACE_PREFIX.length);
  const segments = rest.startsWith('/') ? rest.slice(1).split('/') : [];
  // A version is required and it is the only one this build serves: the bare prefix, a bare version segment and any other
  // version are all 404 here, and none of them reaches a worker.
  if (segments.length < 2 || segments[0] !== AGENT_WORKSPACE_VERSION) throw fail(404);
  const suffix = segments.slice(1);
  if (suffix.length > AGENT_WORKSPACE_MAX_SEGMENTS ||
      !suffix.every(segment => AGENT_WORKSPACE_SEGMENT.test(segment))) throw fail(404);
  // An over-long raw query is refused with 414 before it is parsed; the canonical form is bounded too, because decoding can
  // expand it. Nothing about a parameter is interpreted here.
  if (search.length > AGENT_WORKSPACE_MAX_QUERY) throw fail(414);
  // The shape is settled before the method, so a malformed name is a 404 whatever the request asks: the namespace has no
  // write of any kind, and every canonical name is a read this process will not perform for anything but GET.
  if (req.method !== 'GET') return respond(res, 405, { error: 'Method not allowed' }, { allow: 'GET' });
  // The same policy the legacy reads apply: an agent that hosts no work sessions has none of this state, and that is a 404
  // rather than a delegated read. The worker re-checks the owner against its own set; the assertion is the relay's.
  if (!workSessionsEnabled(owner.agent)) throw fail(404);
  const query = agentWorkspaceQuery(search);
  let payload;
  try {
    // The credential is the agent token this process holds and the assertion is the owner this relay established; neither is
    // the browser's, and no header of the browser's request is carried across.
    payload = await workerApi(owner.agent, `${AGENT_WORKSPACE_WORKER_PREFIX}/${suffix.join('/')}${query}`, {
      owner: owner.name, maxBytes: AGENT_WORKSPACE_MAX_BYTES, timeout: 8000,
    });
  } catch (error) {
    // What the worker says about this relay's credential is not something to forward as a browser's answer: a worker that
    // refuses the agent token or the owner assertion is an outage here (503), never a 401/403 that would send an owner who is
    // signed in to the sign-in page. A query the worker refuses is the caller's (400, exactly as the legacy read answered it),
    // and a route the worker does not have - including one this build has never heard of - is that worker's 404. Everything
    // else is a 503, keeping the protocol-skew body when that is what refused it.
    const status = error?.statusCode;
    throw status === 404 ? fail(404)
      : status === 410 ? fail(410)
      : status === 400 ? fail(400)
      : status === 403 && error?.body?.code ? fail(403, error.body)
      : fail(503, status === 503 ? error.body : undefined);
  }
  // The worker's answer is a single JSON object and nothing else. A list, a string, a null or a number is a contract this
  // relay does not have with that worker, so it is a 503 rather than a body the workspace would be the first to interpret.
  if (!isObject(payload)) throw fail(503);
  // A slow worker can outlive the session that requested a private trace.
  if (ownerAuth(req)?.name !== owner.name) throw fail(401);
  return respond(res, 200, payload);
}

async function web(req, res, path, search = '') {
  if (path === '/login') {
    if (req.method === 'GET') return sendLogin(res, 200);
    if (req.method === 'POST') return login(req, res);
    return respond(res, 405, { error: 'Method not allowed' }, { allow: 'GET, POST' });
  }
  if (path === '/logout' && req.method === 'POST') {
    const owner = ownerAuth(req);
    if (owner) requirePrivateChatIdentity(req, owner);
    if (req.headers['x-manolo-request'] !== '1') throw fail(403);
    if (!owner) return respond(res, 401, { error: 'Sign in as an owner' });
    if (owner.token !== undefined) sessions.revoke(owner.token);
    return respond(res, 200, { ok: true }, { 'set-cookie': clearedCookie() });
  }
  // The sign-in page's stylesheet always comes from the relay image, not from a worker.
  if (req.method === 'GET' && path === '/style.css') return workspace.loginAsset(res, path);
  if (req.method === 'GET' && VENDOR.has(path)) {
    const { type, body } = VENDOR.get(path);
    res.writeHead(200, { 'content-type': type, 'cache-control': 'public, max-age=86400, immutable', 'x-content-type-options': 'nosniff' });
    return res.end(body);
  }
  const owner = ownerAuth(req);
  if (!owner) {
    // A browser navigation gets the sign-in page; an API caller keeps the machine-readable 401.
    if (req.method === 'GET' && !path.startsWith('/api/') && req.headers.accept?.includes('text/html')) {
      res.writeHead(303, { location: '/login', 'cache-control': 'no-store' });
      return res.end();
    }
    return respond(res, 401, { error: 'Sign in as an owner' }, { 'www-authenticate': 'Basic realm="Manolo", charset="UTF-8"' });
  }
  requirePrivateChatIdentity(req, owner);
  // The workspace freshness stream. It is claimed after the owner check and before every JSON route, because it is the one
  // response on this surface that is not a JSON document and is not bounded by the JSON client. A relay whose agent hosts
  // no work sessions has no such state (404, exactly like the counts), and a skewed worker degrades the browser instead of
  // 404-ing the route; the frame boundary is the relay's own.
  if (path === WORKSPACE_EVENTS_PATH) {
    if (req.method !== 'GET') {
      res.setHeader('allow', 'GET');
      throw fail(405);
    }
    if (!workSessionsEnabled(owner.agent)) throw fail(404);
    await speaks(owner.agent);
    workspaceEvents.attach(req, res, owner);
    return;
  }
  // The delegated owner-workspace surface, reserved under `/api/agent-workspace`: it is claimed before any other API route so
  // nothing below can answer a path in it, and the browser comes through the owner check above like every other API read.
  if (reservedAgentWorkspace(path)) return agentWorkspace(req, res, path, search, owner);
  // Inspection is a separate, read-only namespace. Never route a Board ID to a worker.
  if (path === '/api/shared' || path.startsWith('/api/shared/')) {
    if (req.method !== 'GET') return respond(res, 405, { error: 'Method not allowed' }, { allow: 'GET' });
    if (hasBody(req) || req.url !== path + search) throw fail(400);
    const view = await inspectBoard(config.sharedBoards.get(owner.name), path, search, {
      agent: owner.agent,
      lookup: workSessionsEnabled(owner.agent) && (locator => workerApi(owner.agent,
        '/v1/board-dispatch/receipts/' + locator, { owner: owner.name, maxBytes: 512, timeout: 1500 })),
    });
    if (ownerAuth(req)?.name !== owner.name) throw fail(401);
    return respond(res, 200, view);
  }
  if (req.method === 'GET' && path === '/api/session') {
    const boards = config.sharedBoards.get(owner.name);
    return respond(res, 200, { user: owner.name, agent: owner.agent, via: owner.via, browser: browserUrls.has(owner.agent),
      ...(boards && { sharedBoards: [...boards.keys()] }),
      ...(owner.agent === infinitaryAgent && { workspace: 'infinitary' }) });
  }
  // The Conversations browser: a read-only view of the retained conversations of the signed-in owner's own agent. The
  // agent, the owner and every principal come from the authenticated session and from the relay's own routing rows; the
  // query names a cursor and a page size and nothing else, and a detail ID is resolved against this agent's own
  // conversations only. There is no write, no send and no attachment route here.
  if (req.method === 'GET' && path === '/api/conversations') {
    const query = new URLSearchParams(search);
    return respond(res, 200, await conversations.list(owner.agent, {
      cursor: query.get('cursor') ?? undefined, limit: query.get('limit') ?? undefined,
    }));
  }
  const conversation = /^\/api\/conversations\/([0-9a-f]{32})$/.exec(path);
  if (req.method === 'GET' && conversation) {
    const detail = await conversations.detail(owner.agent, conversation[1]);
    if (!detail) throw fail(404);
    return respond(res, 200, detail);
  }
  // The agent's desktop, proxied only for the signed-in owner's own agent; the path never names an agent.
  if (isDesktopPath(path)) {
    const base = browserUrls.get(owner.agent);
    if (!base) throw fail(404);
    if (path === DESKTOP_PATH) return respond(res, 308, { error: 'Desktop lives at /desktop/' }, { location: `${DESKTOP_PATH}/${search}` });
    res.removeHeader('content-security-policy');
    res.removeHeader('x-content-type-options');
    return proxyDesktop(req, res, base, path.slice(DESKTOP_PATH.length), search);
  }
  // Read-only capability inventory for the owner's own agent. The relay holds the agent token; the browser never does.
  if (path === '/api/capabilities') {
    if (req.method !== 'GET') throw fail(404);
    const inventory = await workerApi(owner.agent, '/v1/capabilities', { maxBytes: 64 * 1024 });
    return respond(res, 200, capabilityInventory(inventory));
  }
  if (path === '/api/global-context' || path === '/api/global-context/rollback') {
    const undo = path.endsWith('/rollback');
    const workerPath = undo ? '/v1/global-context/rollback' : '/v1/global-context';
    if (!undo && req.method === 'GET') return respond(res, 200, await globalContextApi(owner, workerPath, 'GET'));
    if (req.method !== (undo ? 'POST' : 'PUT')) throw fail(404);
    if (req.headers['x-manolo-request'] !== '1') throw fail(403);
    const body = await readJson(req, GLOBAL_CONTEXT_WIRE_LIMIT);
    return respond(res, 200, await globalContextApi(owner, workerPath, req.method, body));
  }
  // The agent-local Blueprint bundle: the same five owner actions as the global context store, forwarded to the worker that
  // owns the bundle. The relay authenticates, forwards and validates the answer; it never stores a bundle, and an agent's
  // bundle is only ever reachable through that agent's own worker.
  if (path === '/api/blueprints' || path.startsWith('/api/blueprints/')) {
    const operation = path === '/api/blueprints' ? undefined : path.slice('/api/blueprints/'.length);
    if (operation === undefined && req.method === 'GET') return respond(res, 200, await blueprintsApi(owner, '/v1/blueprints', 'GET'));
    if (operation === 'revisions' && req.method === 'GET') return respond(res, 200, await blueprintsApi(owner, '/v1/blueprints/revisions', 'GET'));
    if (operation !== undefined && operation !== 'rollback' && operation !== 'import') throw fail(404);
    if (req.method !== (operation === undefined ? 'PUT' : 'POST')) throw fail(404);
    if (req.headers['x-manolo-request'] !== '1') throw fail(403);
    const body = await readJson(req, BLUEPRINT_WIRE_LIMIT);
    return respond(res, 200, await blueprintsApi(owner, `/v1/blueprints${operation === undefined ? '' : `/${operation}`}`, req.method, body));
  }
  if (path === '/api/mcp' || path.startsWith('/api/mcp/')) {
    if (req.method === 'GET' && path === '/api/mcp') {
      // The MCP config rides in this response JSON-escaped, so its wire budget is larger than the 128 KiB text limit.
      const state = await workerApi(owner.agent, '/v1/mcp', { maxBytes: 512 * 1024 });
      // A sign-in started while connecting (before the owner asked) is already pending in the worker; adopt its state
      // so the callback route recognizes it.
      for (const server of state.servers ?? []) if (server.authState) rememberSignIn(server.authState, owner.agent);
      return respond(res, 200, state);
    }
    if (req.headers['x-manolo-request'] !== '1') throw fail(403);
    if (req.method === 'PUT' && path === '/api/mcp/config') {
      // The worker enforces 128 KiB on the config text itself; the envelope is larger because JSON escapes it.
      const body = await readJson(req, 512 * 1024);
      if (!ownFields(body, 'text') || typeof body.text !== 'string') throw fail(400);
      return respond(res, 200, await workerApi(owner.agent, '/v1/mcp/config', { method: 'PUT', body: { text: body.text } }));
    }
    if (req.method === 'POST' && path === '/api/mcp/sign-in') {
      const body = await readJson(req);
      if (!ownFields(body, 'server') || !ID.test(body.server)) throw fail(400);
      const started = await workerApi(owner.agent, '/v1/mcp/sign-in', { method: 'POST', body: { server: body.server } });
      if (started.state) rememberSignIn(started.state, owner.agent);
      return respond(res, 200, started);
    }
    throw fail(404);
  }
  // The authorization server redirects the owner's browser here; a state started by another owner is refused.
  if (req.method === 'GET' && path === '/mcp/oauth/callback') {
    const query = new URLSearchParams(search);
    const state = query.get('state') ?? '';
    const code = query.get('code') ?? '';
    const entry = state === '' ? undefined : takeSignIn(state);
    const page = (status, message) => {
      res.removeHeader('content-security-policy');
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" });
      res.end(`<!doctype html><meta charset="utf-8"><title>Manolo · MCP sign-in</title>` +
        `<body style="font:15px/1.5 system-ui;margin:3rem auto;max-width:34rem;padding:0 1rem;background:#17171b;color:#eeeef3">` +
        `<p>${message}</p><p><a style="color:#c4acff" href="/">Back to Manolo</a></p>`);
    };
    if (!entry || entry.agent !== owner.agent) return page(400, 'This sign-in link is unknown or has expired. Start it again from the workspace.');
    if (query.get('error')) return page(400, 'The authorization server refused the sign-in. Try again from the workspace.');
    if (code === '') return page(400, 'The authorization server returned no code.');
    try {
      const result = await workerApi(owner.agent, '/v1/mcp/callback', { method: 'POST', body: { code, state } });
      // `result.server` is the worker's own name for the MCP server - worker-controlled text on the relay's own origin.
      // The page is served without a script policy that would help here, so the value is escaped rather than trusted: this
      // is the one place a worker's string reaches relay HTML, and escaping it is what keeps it a string.
      return page(200, `Signed in. ${typeof result.server === 'string' && result.server !== ''
        ? `The ${escapeHtml(result.server)} server is reconnecting.` : ''} You can close this tab.`);
    } catch {
      return page(502, 'The agent could not complete the sign-in. Try again from the workspace.');
    }
  }
  // The Next page owns `/` and its two asset namespaces after owner auth, including its own HEAD and 405 handling. Every
  // path it claims is answered here - including a 404 - so nothing unresolved can fall through to another surface.
  if (workspace.nextPath(path)) return workspace.serve(res, path, owner, req.method);
  if (runtimes && owner.agent === runtimeAgent && /^\/api\/runtimes(?:\/|$)/.test(path)) {
    if (req.method !== 'GET' && req.headers['x-manolo-request'] !== '1') throw fail(403);
    // The worker answers the inventory, mints the pairing code and applies the revocation; the relay supplies the owner
    // assertion and, for a revocation, the approval bound to that exact device.
    return runtimes.owner(req, res, path, owner.name);
  }
  if (req.method === 'GET' && path === '/api/dashboard') {
    return respond(res, 200, await dashboardApi(owner, '/v1/dashboard'));
  }
  // The workspace sidebar's counts: one owner-scoped read of the two aggregates the pod holds. A relay whose agent has no
  // work sessions has no such state at all, so this is a 404 there - the same "this relay does not have that feature" the
  // Tasks routes answer - and an unreachable pod is a 503. Neither is ever a body of zeros.
  if (req.method === 'GET' && path === '/api/workspace/counts') {
    if (!workSessionsEnabled(owner.agent)) throw fail(404);
    return respond(res, 200, relayWorkspaceCounts(await workerApi(owner.agent, '/v1/workspace/counts', {
      owner: owner.name, maxBytes: 4096, timeout: 8000,
    })));
  }
  if (req.method === 'GET' && path === '/api/inbox') {
    const work = workSessionsEnabled(owner.agent);
    // Inbox questions and Task items are both the agent's own state now, so both lists are the owner's worker's answer,
    // scoped by the owner this relay established (design §9). An unreachable worker is a 503 and never an empty list: a
    // household that cannot see an open decision would read "nothing to answer" into an outage.
    const [questions, items] = work
      ? await Promise.all([
        workerApi(owner.agent, '/v1/inbox', { owner: owner.name, maxBytes: 262_144, timeout: 8000 }),
        workerApi(owner.agent, '/v1/tasks/inbox', { owner: owner.name, maxBytes: 262_144, timeout: 8000 }),
      ])
      : [undefined, undefined];
    return respond(res, 200, {
      messages: store.messages(owner.agent),
      ...(work && { questions: relayQuestions(questions) }),
      ...(work && { taskItems: relayTaskItems(items) }),
      ...(work && { resolvedTaskItems: relayResolvedTaskItems(items) }),
    });
  }
  // Tasks are the pod's state; these six routes are proxies, and none of them names an owner the request could choose.
  if (req.method === 'GET' && path === '/api/tasks/events') {
    if (!workSessionsEnabled(owner.agent)) throw fail(404);
    return respond(res, 200, relayTaskEvents(await workerApi(owner.agent, '/v1/tasks/events', {
      owner: owner.name, maxBytes: 262_144, timeout: 8000,
    })));
  }
  if (req.method === 'GET' && path === '/api/tasks') {
    if (!workSessionsEnabled(owner.agent)) throw fail(404);
    // Active work and History are separate reads: terminal traffic can never crowd active Tasks out of the view. The
    // query is validated here and answered by the ledger that owns it.
    const query = new URLSearchParams(search);
    const status = query.get('status') ?? 'history';
    if (!['history', 'done', 'failed', 'cancelled'].includes(status)) throw fail(400);
    const blueprint = query.get('blueprint') ?? undefined;
    if (blueprint !== undefined && !BLUEPRINT_ID.test(blueprint)) throw fail(400);
    const text = query.get('text')?.slice(0, 120) || undefined;
    const cursor = query.get('cursor') ?? undefined;
    if (cursor !== undefined && !/^[0-9]{1,16}$/.test(cursor)) throw fail(400);
    const forwarded = new URLSearchParams({ status, ...(blueprint && { blueprint }), ...(text && { text }), ...(cursor && { cursor }) });
    return respond(res, 200, relayTaskList(await workerApi(owner.agent, `/v1/tasks?${forwarded}`, {
      owner: owner.name, maxBytes: 1_048_576, timeout: 8000,
    })));
  }
  const taskDetail = /^\/api\/tasks\/([0-9a-f]{32})$/.exec(path);
  if (req.method === 'GET' && taskDetail) {
    if (!workSessionsEnabled(owner.agent)) throw fail(404);
    const workerPath = `/v1/tasks/${taskDetail[1]}`;
    const query = new URLSearchParams(search);
    if (query.has('image')) {
      const ref = query.get('image');
      if (!/^[1-9][0-9]{0,15}\.(0|[1-9][0-9]{0,5})$/.test(ref)) throw fail(404);
      return respondImage(res, await workerImage(owner, `${workerPath}?image=${ref}`));
    }
    const details = query.get('details') === '1';
    const view = details ? '?details=1' : query.get('live') === '1' ? '?live=1' : '';
    const payload = await workerApi(owner.agent, workerPath + view, {
      owner: owner.name, maxBytes: 1_048_576, timeout: 8000,
    });
    return respond(res, 200, details ? relayTaskTranscript(payload) : relayTaskDetail(payload));
  }
  // An item's Markdown body and the pictures it names are reads of their own, served under the delegated
  // `/api/agent-workspace/v2/inbox/...` namespace above, so no bearer-shaped route of this table answers them: the relay
  // forwards them without knowing what a body is, and a worker that changes one needs no relay release.
  const session = /^\/api\/sessions(?:\/([A-Za-z0-9_-]{1,128}))?$/.exec(path);
  if (req.method === 'GET' && session) return respond(res, 200, await workerSessions(owner, session[1]));
  if (path === '/api/chat/settings' && ['GET', 'PUT'].includes(req.method)) {
    let body;
    if (req.method === 'PUT') {
      if (req.headers['x-manolo-request'] !== '1') throw fail(403);
      body = await readJson(req, 1024);
      if (!ownFields(body, 'profile') || (body.profile !== null &&
          (typeof body.profile !== 'string' || !BLUEPRINT_ID.test(body.profile)))) throw fail(400);
    }
    return respond(res, 200, await workerApi(owner.agent, '/v1/chat/settings', {
      method: req.method, body, owner: owner.name, maxBytes: 16_384, timeout: 8000,
    }));
  }
  const dispatch = /^\/api\/turns\/([A-Za-z0-9_-]{1,128})\/board-dispatch(?:\/([a-z][a-z0-9_-]{0,62})\/([1-9]\d{0,15}))?$/.exec(path);
  if (dispatch) {
    const [, clientId, board, id] = dispatch;
    if (!workSessionsEnabled(owner.agent) || (board && !Number.isSafeInteger(Number(id)))) throw fail(404);
    if (!['GET', 'POST'].includes(req.method)) {
      res.setHeader('allow', 'GET, POST');
      throw fail(405);
    }
    if (req.url !== path || (req.method === 'GET' && hasBody(req))) throw fail(400);
    return respond(res, 200, await boardDispatch(req, owner, clientId, board ? { board, id } : undefined));
  }
  const planOffer = /^\/api\/turns\/([A-Za-z0-9_-]{1,128})\/plan-offers(?:\/([A-Za-z0-9_-]{1,128})(\/decision)?)?$/.exec(path);
  if (planOffer) {
    if (!workSessionsEnabled(owner.agent)) throw fail(404);
    if (search) throw fail(400);
    const [, clientId, offerId, decision] = planOffer;
    const method = offerId && !decision ? 'GET' : 'POST';
    if (req.method !== method) {
      res.setHeader('allow', method);
      throw fail(405);
    }
    if (method === 'POST' && req.headers['x-manolo-request'] !== '1') throw fail(403);
    if (!offerId) return respond(res, 200, await savePlanOffer(req, owner, clientId));
    const offerPath = `/v1/turns/${clientId}/plan-offers/${offerId}`;
    return respond(res, 200, decision ? await decidePlanOffer(req, owner, offerPath, offerId)
      : await reviewPlanOffer(owner, offerPath, offerId));
  }
  const quick = /^\/api\/turns\/([A-Za-z0-9_-]{1,128})\/quick-branch$/.exec(path);
  if (quick) {
    if (!workSessionsEnabled(owner.agent)) throw fail(404);
    if (!['GET', 'POST'].includes(req.method)) throw fail(405);
    if (req.url !== path || (req.method === 'GET' && hasBody(req))) throw fail(400);
    const target = '/v1/turns/' + quick[1] + '/quick-branch';
    const read = async options => {
      const result = await workerApi(owner.agent, target, { owner: owner.name, maxBytes: 4096, timeout: 8000, ...options });
      const current = ownerAuth(req);
      if (current?.name !== owner.name || current.via !== owner.via) throw fail(401);
      return result;
    };
    if (req.method === 'GET') return respond(res, 200, await read());
    if (req.headers['x-manolo-request'] !== '1') throw fail(403);
    const body = await readJson(req, 512);
    if (!ownFields(body, 'action', 'digest') || !['authorize', 'revoke'].includes(body.action) ||
        typeof body.digest !== 'string' || !/^[a-f0-9]{64}$/.test(body.digest)) throw fail(400);
    const view = await read();
    const digest = body.action === 'revoke' ? view.executionId : view.digest;
    if (digest !== body.digest) throw fail(409);
    const approval = admission.mintApproval({ owner: owner.name, agent: owner.agent, action: 'branch.' + body.action, digest });
    return respond(res, 200, await read({ method: 'POST', body, approval }));
  }
  const turnUsage = /^\/api\/turns\/([A-Za-z0-9_-]{1,128})\/usage$/.exec(path);
  if (req.method === 'GET' && turnUsage) return respond(res, 200, await workerApi(owner.agent, `/v1/turns/${turnUsage[1]}/usage`, {
    owner: owner.name, maxBytes: 98_304, timeout: 8000,
  }));
  // Turn state belongs to the agent's pod. Every read below forwards the owner this relay established and returns the
  // worker's answer: a browser sees the ID it generated, never the relay-scoped key underneath it.
  if (req.method === 'GET' && path === '/api/turns') {
    const payload = await workerApi(owner.agent, '/v1/conversations', { owner: owner.name, maxBytes: 2_097_152, timeout: 8000 });
    return respond(res, 200, { turns: relayHistory(payload, owner.agent) });
  }
  const image = /^\/api\/turn-image\/([A-Za-z0-9_-]{1,128})\/(\d{1,3})$/.exec(path);
  if (req.method === 'GET' && image) {
    return respondImage(res, await workerImage(owner, `/v1/turns/${image[1]}/images/${Number(image[2])}`));
  }
  const turn = /^\/api\/turns\/([A-Za-z0-9_-]{1,128})$/.exec(path);
  if (req.method === 'GET' && turn) {
    const inspect = new URLSearchParams(search).get('evidence') === '1';
    return respond(res, 200, await worker(owner.agent, turn[1], undefined, owner.name, turn[1], inspect));
  }
  if (req.method === 'POST' || req.method === 'PUT') {
    if (req.headers['x-manolo-request'] !== '1') throw fail(403);
    const taskCancel = /^\/api\/tasks\/([0-9a-f]{32})\/cancel$/.exec(path);
    if (req.method === 'POST' && taskCancel) {
      if (!workSessionsEnabled(owner.agent)) throw fail(404);
      // The cancellation is the ledger's decision and the abort behind it is the pod's owed step, so the relay forwards and
      // returns the tombstone exactly as the ledger recorded it.
      return respond(res, 200, await workerApi(owner.agent, `/v1/tasks/${taskCancel[1]}/cancel`, {
        method: 'POST', owner: owner.name, maxBytes: 131_072, timeout: 8000,
      }));
    }
    const taskReleaseHold = /^\/api\/tasks\/([0-9a-f]{32})\/release-hold$/.exec(path);
    if (req.method === 'POST' && taskReleaseHold) {
      if (!workSessionsEnabled(owner.agent)) throw fail(404);
      const release = hasBody(req) ? await readJson(req, 512) : {};
      if (!ownFields(release) && !ownFields(release, 'holdEpoch')) throw fail(400);
      const released = await workerApi(owner.agent, `/v1/tasks/${taskReleaseHold[1]}/release-hold`, {
        body: release,
        method: 'POST', owner: owner.name, maxBytes: 131_072, timeout: 8000,
      });
      const projected = taskRowView(released);
      if (!projected) throw fail(503);
      return respond(res, 200, projected);
    }
    const taskRespond = /^\/api\/tasks\/([0-9a-f]{32})\/inbox\/([0-9a-f]{32})\/respond$/.exec(path);
    if (req.method === 'POST' && taskRespond) {
      if (!workSessionsEnabled(owner.agent)) throw fail(404);
      const parsed = normalizeRespondPayload(await readJson(req), { maxAnswer: MAX_TASK_INPUT });
      if (!parsed) throw fail(400);
      const digest = inboxDecisionDigest({
        taskId: taskRespond[1],
        itemId: taskRespond[2],
        offerRevision: parsed.offerRevision ?? null,
        action: parsed.action,
        choiceId: parsed.choiceId ?? null,
        answer: parsed.answer,
      });
      const approval = admission.mintApproval({
        owner: owner.name,
        agent: owner.agent,
        action: 'inbox.respond',
        digest,
      });
      // The receipt is the pod's: a replay returns the recorded one and a different judgement of a closed item is a conflict.
      return respond(res, 200, await workerApi(owner.agent, `/v1/tasks/${taskRespond[1]}/inbox/${taskRespond[2]}/respond`, {
        method: 'POST', owner: owner.name, body: parsed.forwarded, approval, maxBytes: 131_072, timeout: 8000,
      }));
    }
    const question = /^\/api\/inbox\/questions\/([0-9a-f]{64})\/respond$/.exec(path);
    if (req.method === 'POST' && question) {
      if (!workSessionsEnabled(owner.agent)) throw fail(404);
      const body = await readJson(req);
      const answer = ownFields(body, 'answer') && isText(body.answer) ? body.answer
        : ownFields(body, 'decline') && body.decline === true ? null : undefined;
      if (answer === undefined) throw fail(400);
      // The worker owns the receipt and the continuation it owes, and commits both in one transaction (design §8 "Handoff
      // windows"). The relay therefore submits nothing here: a replay of the same answer returns the recorded receipt and
      // opens no second turn, and an outage between the answer and its continuation can no longer strand the answer,
      // because the worker drains the intent it already committed. An unreachable worker is a 503, never a silent success.
      const receipt = await workerApi(owner.agent, `/v1/inbox/${question[1]}/respond`, {
        method: 'POST', owner: owner.name, body: answer === null ? { decline: true } : { answer },
      });
      return respond(res, 200, relayReceipt(question[1], receipt));
    }
    if (req.method === 'PUT' && path === '/api/dashboard/draft') {
      const body = await readJson(req, 128 * 1024);
      return respond(res, 200, await dashboardApi(owner, '/v1/dashboard/draft', { method: 'PUT', body }));
    }
    if (req.method === 'POST' && ['/api/dashboard/publish', '/api/dashboard/rollback'].includes(path)) {
      const body = dashboardConfirmation(await readJson(req));
      const operation = path.split('/').at(-1);
      const approval = admission.mintApproval({
        owner: owner.name, agent: owner.agent, action: `dashboard.${operation}`, digest: dashboardApprovalDigest(body),
      });
      return respond(res, 200, await dashboardApi(owner, `/v1/dashboard/${operation}`, { method: 'POST', body, approval }));
    }
    if (req.method === 'POST' && path === '/api/turns') {
      const body = await readJson(req, MAX_TURN_BODY_BYTES);
      // `images` is the one optional field beside the ID and the text: what the owner pasted. Its bounds are checked here
      // before anything is forwarded, so an oversized or foreign type never reaches the pod that stores it.
      const fields = ownFields(body, 'id', 'text') ? ['id', 'text']
        : ownFields(body, 'id', 'text', 'images') ? ['id', 'text', 'images'] : undefined;
      if (!fields || typeof body.id !== 'string' || !ID.test(body.id) || !isText(body.text)) throw fail(400);
      const images = fields.includes('images') ? relayTurnImages(body.images) : [];
      // The relay mints Inbox continuation IDs, so a browser claiming one is refused here and never becomes a turn. The
      // worker refuses the same ID for defence in depth.
      if (INBOX_CONTINUATION.test(body.id)) throw fail(409);
      // Submitted straight to the worker: no relay row and no queue, so an unreachable worker is this caller's 503 and not
      // a turn parked behind a restart. The browser keeps the ID it generated and the reply is read back by that ID.
      const scope = store.webSession(owner.name, owner.agent);
      // The paired runtimes this turn may be offered are the worker's own inventory now, so they are read from the worker at
      // admission instead of from a relay copy. Only the runtime agent's own owner is asked at all, and an unreachable
      // inventory yields none: the turn is admitted without runtime authority rather than with a device the worker does
      // not hold.
      const targets = runtimes && owner.agent === runtimeAgent ? await runtimes.targets(owner.name) : [];
      const result = await worker(owner.agent, webTurnKey(owner, body.id), {
        sessionId: scope, text: body.text,
        ...(images.length > 0 && { images }),
        ...(workSessionsEnabled(owner.agent) && { workSessions: true }),
        ...(targets.length > 0 && { runtimes: targets }),
      }, owner.name, body.id);
      // Undelivered Task notices ride along with the turn, but they are selected, attached and stamped by the pod's own
      // admission (design §6, §9): the relay neither reads `task_events` nor learns which notice a turn carried. The shape
      // of this request and of its answer is unchanged.
      // An admission is always queued: the browser polls for the live output from here on, exactly as before.
      if (result.status === 'pending') return respond(res, 200, { status: 'pending', activity: 'queued' });
      // A replay of a finished turn answers with the worker's own projection, so the transcript and its image references are
      // the stored ones and never Pi's inline bytes.
      return respond(res, 200, await worker(owner.agent, webTurnKey(owner, body.id), undefined, owner.name, body.id));
    }
  }
  throw fail(404);
}

async function internal(req, res, path) {
  const agent = agentAuth(req);
  if (!agent) throw fail(401);
  if (runtimes && req.method === 'POST' && path === '/v1/runtime/execute') {
    return runtimes.execute(req, res, agent);
  }
  // The only path by which an agent reaches a transport (design §3): a worker names a destination it is already
  // configured to talk to, never a chat id it invents. `key` is the idempotency scope, so a worker outbox that retries
  // an enqueue is a no-op, and the same key with a different payload is refused instead of becoming a second message.
  if (req.method === 'POST' && path === '/v1/notify') {
    const body = await readJson(req);
    const allowedNotifyKeys = new Set(['key', 'transport', 'target', 'text', 'correlation']);
    if (!Object.keys(body).every(field => allowedNotifyKeys.has(field)) ||
        !['key', 'transport', 'target', 'text'].every(field => Object.hasOwn(body, field)) ||
        typeof body.key !== 'string' || !ID.test(body.key) ||
        typeof body.transport !== 'string' || !config.transports.has(body.transport) ||
        typeof body.target !== 'string' || !ID.test(body.target) || !isText(body.text)) throw fail(400);
    const destination = notifyDestinations.get(`${body.transport}:${body.target}`);
    if (!destination || destination.agent !== agent) throw fail(400);
    const correlation = parseNotifyCorrelation(body.correlation, destination.room, agent);
    const digestPayload = correlation
      ? [body.transport, body.target, body.text, correlation]
      : [body.transport, body.target, body.text];
    const digest = createHash('sha256').update(JSON.stringify(digestPayload)).digest('hex');
    // The same durable queue the messaging loop drains, addressed the way that loop addresses one of this agent's
    // destinations. The text never reaches a log line here or anywhere below.
    const sessionId = destination.room
      ? key('telegram-room', botScope, destination.chatId, agent)
      : key(destination.transport, destination.transport === 'discord' ? discordScope : botScope,
        destination.userId, destination.chatId, agent);
    return respond(res, 202, { ok: true, ...store.enqueueNotification({
      agent, transport: destination.transport, key: body.key, digest, text: body.text,
      sessionId, userId: destination.userId, chatId: destination.chatId, bot: discordScope, room: destination.room,
      correlation,
    }) });
  }
  if (req.method === 'POST' && path === '/v1/inbox/question') {
    if (!workSessionAgents.size) throw fail(404);
    // Keep the old split: an unconfigured relay has no route, an unlisted agent is forbidden.
    if (!workSessionsEnabled(agent)) throw fail(403);
    const idem = req.headersDistinct['idempotency-key'];
    if (idem?.length !== 1 || !ID.test(idem[0])) throw fail(400);
    const body = await readJson(req);
    // The parent turn lives on the worker now, so the scope is resolved there and the relay still decides which owners it
    // may address for this agent. A turn another agent admitted is refused before it is stored.
    if (!ownFields(body, 'turnId', 'prompt') || typeof body.turnId !== 'string' || !ID.test(body.turnId) ||
        !isInboxPrompt(body.prompt)) throw fail(400);
    if (!/^[0-9a-f]{64}$/.test(body.turnId)) throw fail(404);
    const parent = await workerApi(agent, `/v1/turns/${body.turnId}/scope`);
    const parentOwner = parent?.owner;
    if (typeof parentOwner !== 'string' || !isBrowserOwner(parentOwner) ||
        typeof parent.id !== 'string' || !ID.test(parent.id) || config.owners.get(parentOwner)?.agent !== agent) {
      throw fail(404);
    }
    // The question is stored by the worker that holds the parent turn, under the owner this relay just resolved and the
    // idempotency key the asking turn supplied, so a replay of the same tool call is the same question (design §2, §4).
    // The relay still decides *whether* this agent may address that owner at all - the check above - and the worker
    // applies its own owner set on top. An unreachable worker is this tool call's unknown outcome, never a silent success.
    const opened = await forwardToWorker(agent, {
      method: 'POST', path: '/v1/inbox/question', owner: parentOwner, contentType: 'application/json',
      headers: { 'idempotency-key': idem[0] },
      body: JSON.stringify({ turnId: body.turnId, prompt: body.prompt }),
    });
    // A refusal this call cannot interpret is an outage, not a receipt: the asking tool only ever sees a validated one.
    if (opened.status !== 200) throw fail(opened.status >= 400 && opened.status < 500 ? opened.status : 503);
    let receipt;
    try { receipt = parseUtf8Json(opened.body); } catch { throw fail(503); }
    return respond(res, 200, relayQuestion(receipt));
  }
  // The worker-facing Task surface is gone: the ledger, the scheduler and the child execution are one process now, so
  // there is no write for another process to make and no protocol for two of them to negotiate (design §6, §10).
  if (req.method === 'POST' && path === '/v1/inbox') {
    const body = await readJson(req);
    if (!ownFields(body, 'to', 'text') || typeof body.to !== 'string' || !ID.test(body.to) || !isText(body.text)) throw fail(400);
    if (!config.inbox.has(edgeKey(agent, body.to))) throw fail(403);
    const idem = req.headers['idempotency-key'] ?? randomUUID();
    if (!ID.test(idem)) throw fail(400);
    return respond(res, 200, store.inbox(agent, body.to, body.text, idem));
  }
  throw fail(404);
}

// Match the path as sent, including on upgrade. URL normalization must never
// turn a Shared request into a request for a different workspace surface.
function webUrl(target) {
  const url = URL.parse(target, 'http://local.invalid');
  if (!url) throw fail(400);
  // Static resources have always treated noncanonical names as missing.
  if (url.pathname !== target.split('?', 1)[0]) throw fail(target.startsWith('/api/') ? 400 : 404);
  return url;
}

function serve(handler, port, host, onUpgrade) {
  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000, connectionsCheckingInterval: 1000 }, async (req, res) => {
    limits(res, handler === web);
    try {
      const url = handler === web ? webUrl(req.url) : new URL(req.url, 'http://local.invalid');
      if (handler !== device && url.pathname === '/healthz' && req.method === 'GET') {
        return respond(res, 200, healthz(COMPONENT.relay));
      }
      await handler(req, res, url.pathname, url.search);
    } catch (error) {
      if (res.headersSent || res.destroyed) return res.destroy();
      const status = Number.isInteger(error.statusCode) && error.statusCode >= 400 && error.statusCode <= 599 ? error.statusCode : 500;
      if (status === 500) console.error('Relay request failed unexpectedly');
      respond(res, status, error.body ?? { error: status >= 500 ? 'Service unavailable' : 'Request rejected' },
        !req.readableEnded ? { connection: 'close' } : undefined);
    }
  });
  if (onUpgrade) server.on('upgrade', onUpgrade);
  server.listen(port, host, () => console.log(`${handler.name} listening on ${server.address().address}:${server.address().port}`));
  return server;
}

// A websocket handshake bypasses `web()`, so it repeats the owner check and keeps the agent fixed by the owner.
function webUpgrade(req, socket, head) {
  const reject = (status, headers = '') => socket.end(`HTTP/1.1 ${status}\r\n${headers}connection: close\r\ncontent-length: 0\r\n\r\n`);
  let url;
  try { url = webUrl(req.url); } catch { return reject('400 Bad Request'); }
  if (!isDesktopPath(url.pathname)) return reject('404 Not Found');
  const owner = ownerAuth(req);
  if (!owner) return reject('401 Unauthorized', 'www-authenticate: Basic realm="Manolo", charset="UTF-8"\r\n');
  const base = browserUrls.get(owner.agent);
  if (!base) return reject('404 Not Found');
  if (!upgradeDesktop(req, socket, head, base)) reject('404 Not Found');
}

async function pollTelegram() {
  let wait = 1000;
  while (!stop.signal.aborted) {
    try {
      const updates = await telegram.poll(store.cursor(), stop.signal);
      store.ingest(updates, config.routes, botScope, config.rooms);
      wait = 1000;
      if (updates.length === 0) await sleep(250, undefined, { signal: stop.signal });
    } catch {
      if (stop.signal.aborted) break;
      console.error('Telegram polling failed; retrying');
      await sleep(wait, undefined, { signal: stop.signal });
      wait = Math.min(wait * 2, 60_000);
    }
  }
}

const CORRELATION_FIELDS = new Set(['ownerPrincipal', 'workKind', 'workId', 'conversationRef', 'title', 'summary']);
function isAgentContinuityOwner(agent, ownerPrincipal) {
  if (isBrowserOwner(ownerPrincipal)) {
    return config.owners.get(ownerPrincipal)?.agent === agent;
  }
  for (const [rk, routeAgent] of config.routes) {
    if (routeAgent !== agent) continue;
    const [transport, userId] = JSON.parse(rk);
    if (`${transport}:${userId}` === ownerPrincipal) return true;
  }
  return continuity.hasActiveLink({ agent, principal: ownerPrincipal });
}

function parseNotifyCorrelation(raw, isRoom, agent) {
  if (raw === undefined) return null;
  if (isRoom || !isObject(raw)) throw fail(400);
  if (!Object.keys(raw).every(field => CORRELATION_FIELDS.has(field)) ||
      !['ownerPrincipal', 'workKind', 'workId', 'title'].every(field => Object.hasOwn(raw, field))) {
    throw fail(400);
  }
  if (typeof raw.ownerPrincipal !== 'string' || !isContinuityPrincipal(raw.ownerPrincipal)) throw fail(400);
  if (!CONTINUITY_WORK_KINDS.includes(raw.workKind)) throw fail(400);
  if (typeof raw.workId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(raw.workId)) throw fail(400);
  if (raw.conversationRef !== undefined && (typeof raw.conversationRef !== 'string' ||
      !raw.conversationRef.trim() || raw.conversationRef.length > 128 || UNSAFE_CONTINUITY_CONTROLS.test(raw.conversationRef))) {
    throw fail(400);
  }
  if (typeof raw.title !== 'string' || UNSAFE_CONTINUITY_CONTROLS.test(raw.title) || raw.title.length > 240) throw fail(400);
  const title = normalizeContinuityPlain(raw.title, MAX_TASK_TITLE, { redact: true });
  if (!title) throw fail(400);
  if (raw.summary !== undefined && (typeof raw.summary !== 'string' || raw.summary.length > 1000)) throw fail(400);
  if (!isAgentContinuityOwner(agent, raw.ownerPrincipal)) throw fail(403);
  return {
    ownerPrincipal: raw.ownerPrincipal,
    workKind: raw.workKind,
    workId: raw.workId,
    ...(raw.conversationRef !== undefined && { conversationRef: raw.conversationRef.trim() }),
    title,
    ...(raw.summary !== undefined && { summary: raw.summary }),
  };
}

const isFinal = err => err.permanent || (err.statusCode >= 400 && err.statusCode < 500 && ![408, 429].includes(err.statusCode));
// A queued turn may be admitted, or delivered, long after the question, and to a principal whose link has since been
// revoked. The job holds the pin the turn was given; the continuity store decides whether that exact row, under those
// links, still stands. `spent` is not `none`: a turn that never resolved anything owes the user the answer it produced,
// while a turn whose resolution is gone owes them nothing derived from it.
function pinnedContinuity(stored, { agent, surface, principal, chatId }) {
  if (typeof stored !== 'string' || !stored) return { status: 'none', reference: null };
  let pin;
  try { pin = JSON.parse(stored); } catch { return { status: 'spent', reference: null }; }
  if (!pin || typeof pin !== 'object') return { status: 'spent', reference: null };
  if (pin.status === 'none') return { status: 'none', reference: null };
  if (pin.status !== 'resolved') return { status: 'spent', reference: null };
  const reference = continuity.recheckReference(pin, { agent, surface, principal, chatId });
  return reference ? { status: 'live', reference } : { status: 'spent', reference: null };
}

// The durable, immutable half of a resolution: which correlation row, whose work, for which person under which link
// generations. An unresolved turn pins `{status:'none'}` too, so a retry cannot acquire a reference it never had.
function pinContinuityReference(resolution) {
  if (resolution?.status === 'resolved' && resolution.identity) {
    return JSON.stringify({ status: 'resolved', matchedBy: resolution.matchedBy, ...resolution.identity });
  }
  return JSON.stringify({ status: 'none' });
}
// The relay's own Inbox-answer turns. A browser cannot submit one: its submission is refused before admission.
const INBOX_CONTINUATION = /^inbox-answer-[0-9a-f]{64}$/;
const retryAt = attempts => Date.now() + Math.min(2 ** Math.min(attempts, 9) * 1000, 300_000);

async function runMessage(transport, adapter, job) {
  const { agent, user_id: userId, chat_id: chatId, turn_id: id, session_id: sessionId } = job;
  const advance = (...args) => store.advance(transport, job, ...args);
  const typing = transport === 'telegram' ? telegramTyping : null;
  // A messaging turn belongs to the person the transport says it is, and the route or room check below is what admits
  // them. That user id is the only principal a messaging turn has - there is no browser session - so it is the owner the
  // relay asserts to the worker, never anything the message itself claims. It is asserted as a *transport* principal,
  // `telegram:<userId>` or `discord:<userId>`, and never as the bare user id: a bare id is a legal browser owner name, so
  // spelling a messaging turn that way made one Telegram user's history readable by an unrelated browser owner on the same
  // agent. A notification has no author: it was admitted by the agent's own token against a configured destination, and
  // only that destination is rechecked here.
  const owner = transportPrincipal(transport, String(userId));
  const notify = job.notify_digest != null;
  // Recheck durable jobs against the current config before worker admission and before every delivery.
  const isRoom = transport === 'telegram' && job.room_mentioned != null;
  // What this turn resolved, re-read from the job: a reply is delivered in a later pass than the turn that answered it, and
  // a retry re-admits the same turn, so the job row is the only durable place to remember it across both.
  let continuityReference = typeof job.continuity_reference === 'string' && job.continuity_reference
    ? job.continuity_reference
    : '';
  // The same re-check answers two moments: the admission of a submit, and the delivery of an answer. Both read the job's
  // pin rather than resolving again, so neither can pick up a reference the turn was not given.
  const continuityCheck = () => pinnedContinuity(continuityReference, {
    agent, surface: transport, principal: owner, chatId: String(chatId),
  });
  const room = isRoom ? config.rooms.get(chatId) : undefined;
  const allowed = notify
    // An outbound notification owes no turn, has no author to admit, and has nothing to reply to: the destination is
    // the whole check, re-read from the config that admitted it.
    ? (config.rooms.get(chatId)?.agent === agent && sessionId === key('telegram-room', botScope, chatId, agent)) ||
      config.routes.get(routeKey({ transport, userId, chatId })) === agent
    : isOwnerId(owner) && (isRoom
      ? room?.agent === agent && admittedRoom(room, userId, job.room_mentioned === 1) &&
        sessionId === key('telegram-room', botScope, chatId, agent) &&
        !job.voice_file_id && !job.voice_reply && !job.image_file_id && !job.document_file_id &&
        Number.isSafeInteger(job.reply_message_id) && job.reply_message_id > 0
      : config.routes.get(routeKey({ transport, userId, chatId })) === agent);
  if (!allowed) {
    typing?.end(chatId);
    return advance('dead');
  }
  // An explicitly requested Web Inbox. A private chat whose whole message is `/inbox` is answered here, in the process
  // that already holds the route: no worker, no model turn, no Task or item read and no notification queue. The answer is
  // the workspace's own origin, so nothing about an offer - its title, its body, its audience, its revision - can travel
  // to a chat that may not be the audience, and nothing is decided: the page is where a decision is made, against an
  // authenticated offer and a durable receipt. A room is not this surface (its messages are its members' conversation and
  // `/inbox` there stays an ordinary turn), and a notification job has no author to answer.
  if (!notify && !isRoom && job.state === 'submit' && !job.voice_file_id && !job.image_file_id && !job.document_file_id &&
      isInboxCommand(job.input)) {
    typing?.end(chatId);
    return advance('send', inboxCommandText(publicOrigin));
  }
  if (notify || job.state === 'send') typing?.end(chatId);
  else typing?.begin(chatId);
  try {
    if (job.voice_file_id) {
      const text = await adapter.transcribeVoice(job.voice_file_id, stop.signal);
      return store.transcribed(job, text);
    }
    if (job.state === 'send') {
      // The pin is re-checked before anything derived from it leaves the relay. A reference that no longer re-checks -
      // revoked, relinked, deleted, expired, or replaced by another row carrying the same id - does not merely lose its
      // visible line: the answer itself was produced under context this principal may no longer be given, so it is
      // withheld and one generic reply goes out instead. A turn that resolved nothing has no context to lose and is
      // delivered exactly as the agent wrote it.
      const pinned = notify || isRoom ? { status: 'none', reference: null } : continuityCheck();
      const output = pinned.status === 'spent' ? CONTINUITY_CONTEXT_LOST_TEXT : job.output;
      const reference = formatContinuityReference(pinned.reference);
      const delivery = { chatId, userId, eventId: job.event_id, text: reference ? `${reference}\n\n${output}` : output,
        ...(job.reply_message_id != null && { messageId: job.reply_message_id }),
      };
      // A withheld answer is not spoken either: the generic reply is text on every surface.
      const sent = job.voice_reply && pinned.status !== 'spent'
        ? await adapter.sendVoice(delivery, stop.signal)
        : await adapter.send(delivery, stop.signal);
      const outboundMessageId = sent?.messageId != null ? String(sent.messageId) : undefined;
      if (notify && !isRoom && job.notify_correlation && outboundMessageId) {
        try {
          const correlation = JSON.parse(job.notify_correlation);
          continuity.recordOutbound({
            surface: transport,
            chatId: String(chatId),
            messageId: outboundMessageId,
            agent,
            ownerPrincipal: correlation.ownerPrincipal,
            workKind: correlation.workKind,
            workId: correlation.workId,
            ...(correlation.conversationRef !== undefined && { conversationRef: correlation.conversationRef }),
            title: correlation.title,
            ...(correlation.summary !== undefined && { summary: correlation.summary }),
            audience: 'dm',
          });
        } catch {
          console.error('Failed to record continuity correlation');
        }
      }
      return advance('sent', outboundMessageId ? { outboundMessageId } : undefined);
    }
    // A queued picture is fetched here and nowhere else: the job holds a file id, so an attachment survives a restart without
    // the queue ever storing an image. A submission is replayed under the same turn id on retry, and the worker's admission
    // compares the attachment references it already holds - so fetching the same file again is a no-op, not a second turn.
    const images = job.image_file_id && job.state === 'submit'
      ? [await adapter.fetchImage({ fileId: job.image_file_id }, stop.signal)] : undefined;
    // A document is fetched the same way, but its bytes do not ride the turn as content: they are written into the receiving
    // agent's workspace before the turn is admitted, and the turn text names the exact workspace-relative path. The name is
    // generated from the update id and the bytes' own signature, so a retry is the same file rather than a second copy.
    const hasVoicePrefix = !job.document_file_id && typeof job.input === 'string' && job.input.startsWith(VOICE_TURN_SOURCE);
    const userText = hasVoicePrefix ? job.input.slice(VOICE_TURN_SOURCE.length) : job.input;
    // The resolution is pinned once, before the first admission, and every retry reuses that same pin. A retry after a
    // lost acknowledgement therefore re-sends the identical banner rather than re-resolving against correlations that
    // arrived in between, and a turn that resolved nothing stays resolving nothing.
    const pinned = !isRoom && job.state === 'submit'
      ? store.claimContinuity(transport, job, () => {
        const resolution = continuity.resolveContinuity({
          agent,
          surface: transport,
          principal: owner,
          chatId: String(chatId),
          isRoom: false,
          ...(job.reply_to_message_id != null && { replyToMessageId: job.reply_to_message_id }),
          text: userText,
        });
        return { prompt: formatContinuityContext(resolution), reference: pinContinuityReference(resolution) };
      })
      : { prompt: '', reference: null };
    const banner = pinned.prompt;
    if (pinned.reference) continuityReference = pinned.reference;
    let text = job.input;
    let documents;
    if (job.document_file_id && job.state === 'submit') {
      const bytes = await adapter.fetchDocument({ fileId: job.document_file_id }, stop.signal);
      const name = documentName(job.update_id, sniffDocumentExtension(bytes));
      const relativePath = documentRelativePath(name);
      const captionWithBanner = banner
        ? (userText.trim() ? `${banner}\n\n${userText}` : banner)
        : job.input;
      text = documentTurnText(captionWithBanner, relativePath);
      documents = [{ name, data: bytes.toString('base64') }];
    } else if (banner) {
      if (hasVoicePrefix) {
        const body = `${banner}\n\n${userText}`;
        const room = MAX_TURN_INPUT - VOICE_TURN_SOURCE.length;
        const boundedBody = body.length <= room ? body : body.slice(0, room).replace(/[\uD800-\uDBFF]$/u, '');
        text = `${VOICE_TURN_SOURCE}${boundedBody}`;
      } else {
        const joined = `${banner}\n\n${userText}`;
        text = joined.length <= MAX_TURN_INPUT
          ? joined
          : `${banner}\n\n${userText.slice(0, MAX_TURN_INPUT - banner.length - 2).replace(/[\uD800-\uDBFF]$/u, '')}`;
      }
    }
    // The pin is re-checked immediately before every admission, after any attachment was fetched: that fetch is the one
    // await between the claim and the worker, and it is exactly the window a revocation can land in. A resolved context
    // that is gone by now is not resubmitted in any altered form - the turn is never admitted, and the generic reply
    // goes out instead. A retry after a lost acknowledgement therefore either replays the identical pinned turn or
    // replays none of it.
    if (job.state === 'submit' && !isRoom && continuityCheck().status === 'spent') {
      return advance('send', CONTINUITY_CONTEXT_LOST_TEXT);
    }
    // A messaging turn names the same two IDs a web turn does (design §4 "Two turn ids"). The durable job's id is the turn
    // the transport thread shows, so it is the client-visible ID; the relay-scoped key the worker admits it under is
    // derived from this principal, this agent and that ID, exactly as a browser submission's is. That derivation is what
    // keeps two principals' identical IDs apart in one worker's turn table, and a read still names the visible ID alone.
    const submission = job.state === 'submit' ? {
      sessionId, text,
      ...(images !== undefined && { images }),
      ...(documents !== undefined && { documents }),
      ...(isRoom && { room: { instructions: room.instructions } }),
    } : undefined;
    const turn = await worker(agent, submission ? key('web', owner, agent, id) : id, submission, owner, id);
    if (turn.status === 'pending') return advance('wait', null, Date.now() + 1000);
    typing?.end(chatId);
    return advance('send', turn.text || 'The agent returned no text.');
  } catch (err) {
    typing?.end(chatId);
    if (stop.signal.aborted) return;
    if (isFinal(err)) {
      if (job.voice_file_id) return store.voiceFallback(job, 'I could not transcribe this voice note. Please try sending text.');
      // A file that cannot be written or read at all is final for this job. The answer says which boundary refused it - no
      // workspace tools, a non-pod workspace, or the transfer itself - and never names a path the agent cannot read.
      if (job.state === 'submit' && job.document_file_id) {
        const fallback = err.statusCode === 403 ? DOCUMENT_NO_TOOLS_TEXT
          : err.statusCode === 422 ? DOCUMENT_REMOTE_WORKSPACE_TEXT : DOCUMENT_FAILURE_TEXT;
        return advance('send', fallback);
      }
      // A picture that cannot be read at all - expired on Telegram's side, too large for a turn, or not one of the four types
      // this deployment can show a model - is final for this job, and saying so is the only answer that is not silence.
      if (job.state === 'submit' && job.image_file_id) {
        return advance('send', 'I could not read that image. Please send it again, or describe it in text.');
      }
      if (job.state === 'send' && job.voice_reply) return store.voiceFallback(job, job.output);
      if (job.state !== 'send') return advance('send', 'This turn could not be completed.');
      console.error(`${transport} rejected a delivery`);
      return advance('dead');
    }
    advance(job.state, job.output, retryAt(job.attempts + 1), job.attempts + 1);
  }
}


// The Task scheduler lives in the pod now (design §4, §5). The relay kept it while it owned the ledger; what is left here is
// transport work, and `runTasks`/`runTask`/`runStop` have no successor in this process.

async function drain(read, run) {
  while (!stop.signal.aborted) {
    await Promise.all(read(Date.now()).map(run));
    await sleep(350, undefined, { signal: stop.signal });
  }
}

async function runDiscord() {
  const { createDiscordTransport } = await import('./discord.mjs');
  while (!stop.signal.aborted) {
    const adapter = createDiscordTransport({ token: discordToken });
    try {
      await adapter.start(envelope => {
        if (stop.signal.aborted) return;
        try { store.ingestDiscord(envelope, config.routes, discordScope); }
        catch { console.error('Discord message could not be persisted'); process.exit(1); }
      }, stop.signal);
      if (stop.signal.aborted) break;
      discordClient = adapter;
      await adapter.closed;
    } catch {
      if (!stop.signal.aborted) console.error('Discord connection failed; retrying');
    } finally {
      discordClient = undefined;
      await adapter.stop();
    }
    if (!stop.signal.aborted) await sleep(30_000, undefined, { signal: stop.signal });
  }
}

const listeners = [
  serve(web, Number(process.env.PORT ?? 8080), webHost, webUpgrade),
  serve(internal, Number(process.env.MANOLO_INTERNAL_PORT ?? 8082), internalHost),
];
if (device) listeners.push(serve(device, Number(process.env.MANOLO_DEVICE_PORT ?? 8083), deviceHost));
if (runtimes) listeners.push(serve(runtimes.device, Number(process.env.MANOLO_RUNTIME_PORT ?? 8084), runtimeHost));
// The relay queues transport work only: a turn and a Task both belong to the agent's pod, so there is no web turn queue and
// no Task scheduler to drain here.
const loops = [];
if (telegram) loops.push(pollTelegram(), drain(store.due, job => runMessage('telegram', telegram, job)));
if (discordScope) loops.push(runDiscord(), drain(now => discordClient ? store.discordReady(now, discordScope) : [], job => runMessage('discord', discordClient, job)));
for (const loop of loops) loop.catch(() => { if (!stop.signal.aborted) { console.error('Relay loop stopped unexpectedly'); process.exit(1); } });
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, async () => {
  if (stop.signal.aborted) return;
  stop.abort();
  // A draining relay closes its streams and aborts their upstreams rather than waiting for them to idle.
  workspaceEvents.closeAll('drain');
  const forced = setTimeout(() => process.exit(1), 10000).unref();
  await Promise.allSettled([...loops, ...listeners.map(server => new Promise(resolve => server.close(resolve)))]);
  continuity.db.close();
  store.db.close();
  writerLock.close();
  clearTimeout(forced);
});
