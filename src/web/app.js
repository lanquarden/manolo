import { clearPendingTurn, newTurnId, readPendingTurn, writePendingTurn } from './pending-turn.mjs';

const byId = (id) => document.getElementById(id);
const POLL_INTERVAL_MS = 800;
const POLL_WINDOW_MS = 10 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const SESSION_PATH = '/api/session';
const LOGOUT_PATH = '/logout';
const LOGIN_PATH = '/login';

let leavingWorkspace = false;
function redirectToLogin() {
  // One navigation only: parallel requests can each come back 401.
  if (leavingWorkspace) return;
  leavingWorkspace = true;
  location.replace(LOGIN_PATH);
}

function textNode(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

function timeNode(value) {
  const date = new Date(value);
  const valid = !Number.isNaN(date.getTime());
  const time = textNode('time', valid ? date.toLocaleString() : '');
  if (valid) time.dateTime = date.toISOString();
  return time;
}

async function api(path, method = 'GET', body, timeout = REQUEST_TIMEOUT_MS) {
  const options = {
    method,
    mode: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(timeout),
  };
  if (body !== undefined) {
    options.headers = { 'Content-Type': 'application/json', 'X-Manolo-Request': '1' };
    options.body = JSON.stringify(body);
  }
  const response = await fetch(path, options);
  if (!response.ok) {
    // A browser session that ended means the sign-in page, not an inline error. The initial
    // session probe handles its own 401 so the workspace never navigates twice.
    if (response.status === 401 && path !== SESSION_PATH) redirectToLogin();
    throw Object.assign(new Error(`Request failed (${response.status}).`), { status: response.status });
  }
  return response.json();
}

function failure(error) {
  if (error.status === 401) return 'Sign in as an owner and try again.';
  if (error.name === 'TimeoutError') return 'The request timed out.';
  return error.status ? error.message : 'Could not complete the request.';
}

const tabList = byId('workspace-tabs');
const tabs = [...tabList.querySelectorAll('[role="tab"]')];
// The browser tab only exists for an agent with a desktop, so keyboard navigation skips hidden tabs.
const visibleTabs = () => tabs.filter(tab => !tab.hidden);
const compactNav = matchMedia('(max-width: 48.999rem)');
function orientTabs() {
  tabList.setAttribute('aria-orientation', compactNav.matches ? 'horizontal' : 'vertical');
}
let desktopOpen = false;

function showTab(selected) {
  if (desktopOpen && selected.id !== 'browser-tab') {
    // Release the desktop and its tunnel; opening the tab again reconnects.
    desktopOpen = false;
    browserFrame.src = 'about:blank';
    browserFrame.hidden = true;
  }
  for (const tab of tabs) {
    const active = selected === tab;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    byId(tab.getAttribute('aria-controls')).hidden = !active;
  }
  if (selected.id === 'chat-tab') scrollChatToEnd();
  if (selected.id === 'sessions-tab') void refreshSessions();
  if (selected.id === 'tasks-tab') void refreshTasks();
  if (selected.id === 'inbox-tab') void refreshInbox();
  if (selected.id === 'browser-tab') openDesktop();
  if (selected.id === 'capabilities-tab') refreshCapabilities();
}
for (const tab of tabs) tab.addEventListener('click', () => showTab(tab));
tabList.addEventListener('keydown', (event) => {
  const list = visibleTabs();
  const index = list.indexOf(event.target);
  if (index < 0) return;
  const previous = compactNav.matches ? 'ArrowLeft' : 'ArrowUp';
  const next = compactNav.matches ? 'ArrowRight' : 'ArrowDown';
  let destination;
  if (event.key === previous) destination = (index + list.length - 1) % list.length;
  else if (event.key === next) destination = (index + 1) % list.length;
  else if (event.key === 'Home') destination = 0;
  else if (event.key === 'End') destination = list.length - 1;
  else return;
  event.preventDefault();
  showTab(list[destination]);
  list[destination].focus();
});
compactNav.addEventListener('change', orientTabs);
orientTabs();

const dashboardControls = byId('dashboard-controls');
const dashboardStatus = byId('dashboard-status');
const publishButton = byId('publish-dashboard');
const draftInput = byId('draft-spec');
let dashboard;
let draftEdited = false;

function renderVersion(target, version, emptyText) {
  target.replaceChildren();
  if (!version) {
    target.append(textNode('p', emptyText));
    return;
  }
  target.append(
    textNode('p', `Revision ${version.revision}`, 'revision-tag'),
    textNode('h3', version.spec.title, 'plain-text'),
  );
  for (const widget of version.spec.widgets) {
    if (widget.kind === 'heading') target.append(textNode('h4', widget.text, 'plain-text'));
    if (widget.kind === 'note') target.append(textNode('p', widget.text, 'plain-text'));
  }
}

function renderDashboard() {
  renderVersion(byId('published-dashboard'), dashboard.current, 'Nothing published yet.');
  renderVersion(byId('draft-dashboard'), dashboard.draft, 'No saved draft.');
  publishButton.disabled = !dashboard.draft;

  const history = byId('dashboard-history');
  history.replaceChildren();
  if (dashboard.history.length === 0) history.append(textNode('li', 'No past publications yet.'));
  for (const version of dashboard.history) {
    const row = textNode('li', `Revision ${version.revision}: ${version.spec.title}`);
    const restore = textNode('button', `Restore revision ${version.revision}`);
    restore.type = 'button';
    restore.addEventListener('click', () => updateDashboard(
      '/api/dashboard/rollback', 'POST', dashboardConfirmation(version), 'Revision restored.',
    ));
    row.append(restore);
    history.append(row);
  }
  if (dashboard.draft && !draftEdited) draftInput.value = JSON.stringify(dashboard.draft.spec, null, 2);
}

async function updateDashboard(path, method, body, success) {
  if (dashboardControls.disabled) return;
  dashboardControls.disabled = true;
  dashboardStatus.textContent = 'Working…';
  try {
    dashboard = await api(path, method, body);
    renderDashboard();
    dashboardStatus.textContent = success;
    if (path.endsWith('/draft')) draftEdited = false;
  } catch (error) {
    const messages = {
      400: path.endsWith('/draft') ? 'Draft rejected. Use the required fields and bounded plain text.'
        : 'Refresh the dashboard before confirming a revision.',
      409: 'The dashboard changed or is busy. Refresh before retrying.',
      413: 'Draft is too large. Shorten the specification and try again.',
    };
    dashboardStatus.textContent = messages[error.status] ?? failure(error);
  } finally {
    dashboardControls.disabled = false;
  }
}

function refreshDashboard() {
  return updateDashboard('/api/dashboard', 'GET', undefined, '');
}

function dashboardConfirmation(version) {
  return { revision: version.revision, digest: version.digest, currentRevision: dashboard.current?.revision ?? null };
}

byId('refresh-dashboard').addEventListener('click', refreshDashboard);
publishButton.addEventListener('click', () => {
  if (dashboard?.draft) {
    void updateDashboard('/api/dashboard/publish', 'POST', dashboardConfirmation(dashboard.draft), 'Draft published.');
  }
});
draftInput.addEventListener('input', () => { draftEdited = true; });
byId('draft-form').addEventListener('submit', (event) => {
  event.preventDefault();
  let spec;
  try {
    spec = JSON.parse(draftInput.value);
  } catch {
    dashboardStatus.textContent = 'Enter valid JSON before saving the draft.';
    return;
  }
  void updateDashboard('/api/dashboard/draft', 'PUT', spec, 'Draft saved. Review the preview before publishing.');
});

const refreshInboxButton = byId('refresh-inbox');
const inboxStatus = byId('inbox-status');
const inboxPanel = byId('inbox-panel');
const questionsSection = byId('inbox-questions-section');
const questionsList = byId('inbox-questions');
const WORKER_INPUT_LIMIT = 4000;
const questionViews = new Map();
let inboxBusy = false;
let verifyInboxBeforeResponding = false;

function setInboxBusy(busy) {
  inboxBusy = busy;
  refreshInboxButton.disabled = busy;
  for (const { controls } of questionViews.values()) {
    if (controls) controls.disabled = busy || verifyInboxBeforeResponding;
  }
}

function validInboxId(value) {
  return typeof value === 'string' && value.length > 0 && value !== '.' && value !== '..';
}

function inboxQuestion({ id, parentTurnId, prompt, status, continuationTurnId }) {
  if (!validInboxId(id) || !validInboxId(parentTurnId) || typeof prompt !== 'string'
    || !['open', 'answered', 'declined'].includes(status)
    || (continuationTurnId !== undefined && !validInboxId(continuationTurnId))) {
    throw new Error('Unexpected inbox question');
  }
  return { id, parentTurnId, prompt, status, continuationTurnId };
}

function answerBudget({ id, parentTurnId, prompt }) {
  // Match the relay's continuation framing: the worker counts UTF-16 units after JSON quoting.
  const context = `Previous assistant context (original web turn ${parentTurnId}; inbox question ${id}):\n${JSON.stringify(prompt)}\n\nOwner input (answer):\n`;
  return WORKER_INPUT_LIMIT - context.length;
}

function createQuestionView(question, draft = '') {
  const { prompt, status, continuationTurnId } = question;
  const row = document.createElement('li');
  row.className = 'inbox-question';
  row.tabIndex = -1;
  row.append(textNode('p', prompt, 'plain-text'), textNode('p', {
    open: 'Awaiting a response', answered: 'Answered', declined: 'Declined',
  }[status], 'question-state'));
  const view = { question, row };

  if (status === 'open') {
    const form = document.createElement('form');
    const controls = document.createElement('fieldset');
    const label = textNode('label', 'Your answer');
    const answer = document.createElement('textarea');
    const budget = answerBudget(question);
    answer.rows = 2;
    answer.maxLength = Math.max(0, budget - 2); // The surrounding JSON quotes need two units.
    answer.required = true;
    answer.value = draft;
    label.append(answer);
    const actions = document.createElement('div');
    actions.className = 'question-actions';
    const send = textNode('button', 'Send answer', 'primary-button');
    send.type = 'submit';
    const decline = textNode('button', 'Decline');
    decline.type = 'button';
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const text = answer.value.trim();
      if (!text) {
        inboxStatus.textContent = 'Enter an answer before sending.';
        return;
      }
      if (JSON.stringify(text).length > budget) {
        inboxStatus.textContent = 'This answer is too long for the continuation. Shorten it and try again.';
        return;
      }
      void respondToQuestion(view, { answer: text });
    });
    decline.addEventListener('click', () => void respondToQuestion(view, { decline: true }));
    actions.append(send, decline);
    controls.append(label, actions);
    form.append(controls);
    row.append(form);
    Object.assign(view, { controls, answer });
  } else if (continuationTurnId) {
    const button = textNode('button', 'Refresh and view in Chat');
    button.type = 'button';
    const notice = textNode('p', '', 'question-state');
    notice.setAttribute('role', 'status');
    button.addEventListener('click', () => void viewContinuation(continuationTurnId, button, notice));
    row.append(button, notice);
    view.continuationButton = button;
  }
  return view;
}

function renderInboxQuestions(questions) {
  questionsSection.hidden = questions === undefined;
  const visibleIds = new Set((questions ?? []).map(({ id }) => id));
  for (const [id, { row }] of questionViews) {
    if (visibleIds.has(id)) continue;
    row.remove();
    questionViews.delete(id);
  }
  for (const [index, question] of (questions ?? []).entries()) {
    const previous = questionViews.get(question.id);
    let view = previous;
    if (!previous || JSON.stringify(previous.question) !== JSON.stringify(question)) {
      view = createQuestionView(question, previous?.answer?.value);
      previous?.row.remove();
      questionViews.set(question.id, view);
    }
    const atIndex = questionsList.children[index];
    if (view.row !== atIndex) questionsList.insertBefore(view.row, atIndex ?? null);
  }
  byId('inbox-questions-empty').hidden = Boolean(questions?.length);
}

async function refreshInbox() {
  if (inboxBusy) return;
  setInboxBusy(true);
  inboxStatus.textContent = 'Loading inbox…';
  try {
    const { messages, questions, taskItems } = await api('/api/inbox');
    const nextQuestions = questions?.map(inboxQuestion);
    const entries = messages.map(({ from, text, createdAt }) => {
      const item = document.createElement('li');
      item.append(textNode('strong', from), timeNode(createdAt), textNode('div', text, 'plain-text'));
      return item;
    });
    byId('inbox').replaceChildren(...entries);
    byId('inbox-messages-empty').hidden = Boolean(entries.length);
    renderInboxQuestions(nextQuestions);
    renderInboxTaskItems((taskItems ?? []).map(inboxTaskItem));
    inboxStatus.textContent = verifyInboxBeforeResponding ? 'Inbox refreshed. Check the question’s current status before retrying.' : '';
    verifyInboxBeforeResponding = false;
  } catch (error) {
    inboxStatus.textContent = `${failure(error)} Use “Refresh inbox” to try again.`;
  } finally {
    setInboxBusy(false);
  }
}

async function respondToQuestion(view, body) {
  if (inboxBusy || verifyInboxBeforeResponding) return;
  const { question, row } = view;
  const restoreFocus = row.contains(document.activeElement);
  setInboxBusy(true);
  inboxStatus.textContent = body.decline ? 'Declining question…' : 'Sending answer…';
  try {
    const { id, status, continuationTurnId } = await api(`/api/inbox/questions/${encodeURIComponent(question.id)}/respond`, 'POST', body);
    if (id !== question.id || status !== (body.decline ? 'declined' : 'answered')) throw new Error('Unexpected question receipt');
    const updated = createQuestionView(inboxQuestion({ ...question, status, continuationTurnId }));
    questionViews.set(id, updated);
    row.replaceWith(updated.row);
    inboxStatus.textContent = body.decline ? 'Question declined.' : 'Answer sent.';
    if (restoreFocus && !inboxPanel.hidden && document.activeElement === document.body) {
      (updated.continuationButton ?? updated.row).focus();
    }
  } catch (error) {
    // A lost response or a conflict can mean the question was already resolved. Read
    // the latest state before allowing another response; never replay a POST ourselves.
    verifyInboxBeforeResponding = !error.status || error.status >= 500 || [404, 408, 409].includes(error.status);
    inboxStatus.textContent = verifyInboxBeforeResponding
      ? `${failure(error)} Use “Refresh inbox” to check the question before retrying.`
      : `${failure(error)} Review your response and try again.`;
  } finally {
    setInboxBusy(false);
  }
}

async function viewContinuation(id, button, notice) {
  if (chatBusy) {
    notice.textContent = 'Chat is busy. Try again after the current Chat request finishes.';
    return;
  }
  button.disabled = true;
  notice.textContent = 'Refreshing Chat…';
  try {
    if (!await refreshHistory()) {
      notice.textContent = 'Could not refresh Chat. Use “Refresh and view in Chat” to try again.';
      return;
    }
    const row = chatRows.get(id)?.row;
    if (!row) {
      notice.textContent = 'The continuation is not in recent Chat history. Try refreshing again.';
      return;
    }
    notice.textContent = '';
    // Do not steal the tab if the owner left the Inbox while history loaded.
    if (!inboxPanel.hidden && button.isConnected) {
      showTab(byId('chat-tab'));
      row.tabIndex = -1;
      row.focus({ preventScroll: true });
      row.scrollIntoView({ block: 'start' });
    }
  } finally {
    button.disabled = false;
  }
}

refreshInboxButton.addEventListener('click', refreshInbox);

const runtimeSection = byId('paired-runtimes');
const runtimeControls = byId('runtime-controls');
const runtimeList = byId('runtime-list');
const runtimeRequests = byId('runtime-requests');
const runtimeRequestsHelp = byId('runtime-requests-help');
const runtimeStatus = byId('runtime-status');
const runtimePairing = byId('runtime-pairing');
const runtimeCode = byId('runtime-code');
const runtimeCodeExpiry = byId('runtime-code-expiry');
const runtimesPath = '/api/runtimes';
const runtimeRequestsPath = `${runtimesPath}/pending`;
let runtimeCodeTimer;
let runtimeRequestsTimer;
let renderedRuntimeRequests;
// A pairing request is only ever described by what the owner needs to judge it: the name the device claims and a short
// fingerprint of its key. The key itself is never sent to the browser, so a compromised page cannot walk away with one.
const PENDING_FIELDS = request => request !== null && typeof request === 'object' &&
  typeof request.pairingId === 'string' && request.pairingId !== '' && typeof request.name === 'string' &&
  typeof request.fingerprint === 'string' && /^[0-9a-f]{16}$/.test(request.fingerprint) && Number.isFinite(request.expiresAt);

function clearRuntimeCode() {
  clearTimeout(runtimeCodeTimer);
  runtimePairing.hidden = true;
  runtimeCode.textContent = '';
  runtimeCodeExpiry.textContent = '';
  runtimeCodeExpiry.removeAttribute('datetime');
}

// Grouped so a fingerprint can be read aloud and compared with what the companion printed.
const fingerprintLabel = fingerprint => fingerprint.match(/.{1,4}/g).join(' ');

function renderRuntimeRequests(requests) {
  // A poll that finds the same claims must not replace the button under the owner's pointer.
  const rendered = JSON.stringify(requests);
  if (rendered === renderedRuntimeRequests) return;
  renderedRuntimeRequests = rendered;
  const rows = requests.map(({ pairingId, name, fingerprint, expiresAt }) => {
    const row = document.createElement('li');
    const expiry = textNode('time', new Date(expiresAt).toLocaleTimeString());
    expiry.dateTime = new Date(expiresAt).toISOString();
    const approve = textNode('button', 'Approve');
    approve.type = 'button';
    approve.setAttribute('aria-label', `Approve ${name}`);
    approve.addEventListener('click', () => {
      void runtimeAction('Approving pairing…', async () => {
        let paired;
        try {
          paired = await api(`${runtimeRequestsPath}/${encodeURIComponent(pairingId)}/approve`, 'POST', {});
        } catch (error) {
          // The claim expired with its code, or was decided in another tab. Either way it is gone, so the list is reloaded
          // instead of the panel being hidden as a stale-row 404.
          if (error.status !== 404) throw error;
          await loadRuntimes('That pairing is no longer pending.');
          return;
        }
        if (typeof paired?.id !== 'string' || !paired.id) throw new Error('Unexpected approval response');
        await loadRuntimes(`${name} paired.`);
      });
    });
    const deny = textNode('button', 'Deny');
    deny.type = 'button';
    deny.setAttribute('aria-label', `Deny ${name}`);
    deny.addEventListener('click', () => {
      if (!window.confirm(`Deny pairing for “${name}”? The pairing code stops working.`)) return;
      void runtimeAction('Denying pairing…', async () => {
        try {
          await api(`${runtimeRequestsPath}/${encodeURIComponent(pairingId)}/deny`, 'POST', {});
        } catch (error) {
          // Already decided in another tab, or expired with its code: the row goes either way.
          if (error.status !== 404) throw error;
        }
        await loadRuntimes(`${name} denied.`);
      });
    });
    row.append(textNode('span', `${name} — key ${fingerprintLabel(fingerprint)} — expires `), expiry, approve, deny);
    return row;
  });
  runtimeRequests.replaceChildren(...rows);
  runtimeRequests.hidden = rows.length === 0;
  runtimeRequestsHelp.hidden = rows.length === 0;
}

// The pending list is refreshed on the runtimes panel's own cadence, so a device that presents a code appears without the
// owner having to guess that they must press Refresh.
async function loadRuntimeRequests() {
  try {
    const requests = await api(runtimeRequestsPath);
    if (!Array.isArray(requests)) return;
    renderRuntimeRequests(requests.filter(PENDING_FIELDS));
  } catch {
    // A transient failure leaves the rows that are already shown; the next tick tries again.
  }
}

function pollRuntimeRequests() {
  clearTimeout(runtimeRequestsTimer);
  runtimeRequestsTimer = setTimeout(async () => {
    if (!runtimeSection.hidden && !runtimeControls.disabled && document.visibilityState === 'visible') {
      await loadRuntimeRequests();
    }
    pollRuntimeRequests();
  }, 4000);
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void loadRuntimeRequests();
});

async function runtimeAction(progress, action, hideOnNotFound = false) {
  if (runtimeControls.disabled) return;
  runtimeControls.disabled = true;
  runtimeStatus.textContent = progress;
  try {
    await action();
  } catch (error) {
    if (error.status === 401 || (hideOnNotFound && error.status === 404)) {
      runtimeSection.hidden = true;
      runtimeList.replaceChildren();
      clearRuntimeCode();
    }
    runtimeStatus.textContent = failure(error);
  } finally {
    runtimeControls.disabled = false;
  }
}

async function loadRuntimes(message = '') {
  const [{ runtimes }, requests] = await Promise.all([api(runtimesPath), api(runtimeRequestsPath).catch(() => [])]);
  const rows = runtimes.map(({ id, name, online }) => {
    const row = document.createElement('li');
    const revoke = textNode('button', 'Revoke');
    revoke.type = 'button';
    revoke.setAttribute('aria-label', `Revoke ${name}`);
    revoke.addEventListener('click', () => {
      if (!window.confirm(`Revoke access for “${name}”?`)) return;
      void runtimeAction('Revoking runtime…', async () => {
        try {
          const { ok } = await api(`${runtimesPath}/${encodeURIComponent(id)}/revoke`, 'POST', {});
          if (ok !== true) throw new Error('Unexpected revoke response');
          row.remove();
        } catch (error) {
          // A stale row may already have been revoked in another tab.
          if (error.status !== 404) throw error;
          await loadRuntimes('Runtime is no longer paired.');
          return;
        }
        runtimeStatus.textContent = runtimeList.children.length ? 'Runtime revoked.' : 'Runtime revoked. No paired runtimes.';
      }, true);
    });
    row.append(textNode('span', `${name} — ${online ? 'Online' : 'Offline'}`), revoke);
    return row;
  });
  runtimeList.replaceChildren(...rows);
  renderRuntimeRequests((Array.isArray(requests) ? requests : []).filter(PENDING_FIELDS));
  runtimeStatus.textContent = message || (rows.length ? '' : 'No paired runtimes.');
  runtimeSection.hidden = false;
}

function refreshRuntimes() {
  return runtimeAction('Refreshing runtimes…', loadRuntimes, true);
}

byId('refresh-runtimes').addEventListener('click', refreshRuntimes);
byId('generate-pairing-code').addEventListener('click', () => {
  void runtimeAction('Generating pairing code…', async () => {
    clearRuntimeCode();
    const { code, expires } = await api(`${runtimesPath}/enroll`, 'POST', {});
    const expiry = new Date(expires);
    const remaining = expires - Date.now();
    if (typeof code !== 'string' || !code || !Number.isFinite(expires) || !Number.isFinite(expiry.getTime())) {
      throw new Error('Unexpected pairing code response');
    }
    if (remaining <= 0) {
      runtimeStatus.textContent = 'Pairing code expired. Generate a new code.';
      return;
    }
    runtimeCode.textContent = code;
    runtimeCodeExpiry.textContent = expiry.toLocaleTimeString();
    runtimeCodeExpiry.dateTime = expiry.toISOString();
    runtimePairing.hidden = false;
    const generatedMessage = 'Pairing code generated. Keep it private.';
    runtimeStatus.textContent = generatedMessage;
    runtimeCodeTimer = setTimeout(() => {
      clearRuntimeCode();
      if (runtimeStatus.textContent === generatedMessage) runtimeStatus.textContent = 'Pairing code expired.';
    }, remaining);
  }, true);
});

const chatInput = byId('chat-text');
const chatStatus = byId('chat-status');
const chatLog = byId('chat-log');
const chatEmpty = byId('chat-empty');
const transcript = byId('chat-transcript');
const chatPanel = byId('chat-panel');
const sendButton = byId('send-chat');
const checkButton = byId('check-turn');
const refreshHistoryButton = byId('refresh-chat');
const chatModels = byId('chat-model-controls');
const chatProfile = byId('chat-model');
const chatUsage = byId('chat-usage');
const modelStatus = byId('chat-model-status');
const CHAT_SETTINGS = '/api/chat/settings';
let profileSaving = false;
let settingsRequest = 0;
let savedProfile = null;
const HISTORY_LIMIT = 30;
let turns = new Map();
let unconfirmedTurn;
let historyLoaded = false;
// The pending turn is filed under the owner and agent the session reported, so one browser signed into two conversations
// keeps two separate records. A browser that refuses storage keeps the id in memory, exactly as it did before.
let chatScope;
const pendingStorage = () => {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage;
  } catch {
    return undefined;
  }
};
const storedPending = () => (chatScope ? readPendingTurn(pendingStorage(), chatScope.owner, chatScope.agent) : undefined);
const rememberPending = (turn) => {
  if (!chatScope) return;
  writePendingTurn(pendingStorage(), chatScope.owner, chatScope.agent, turn);
};
const forgetPending = (id) => {
  if (!chatScope) return;
  clearPendingTurn(pendingStorage(), chatScope.owner, chatScope.agent, id);
};
let chatBusy = false;
const chatRows = new Map();

function pendingTurn() {
  return [...turns.values()].findLast((turn) => turn.status === 'pending');
}

function setChatBusy(busy) {
  chatBusy = busy;
  const pending = pendingTurn();
  // Serialize history loads, submits and checks; a snapshot can't overwrite a newer reply.
  refreshHistoryButton.disabled = busy;
  sendButton.disabled = busy || profileSaving || !historyLoaded || Boolean(pending);
  chatProfile.disabled = busy || profileSaving || Boolean(pending) || chatProfile.options.length < 2;
  checkButton.disabled = busy;
  checkButton.hidden = !pending;
}

function idleChatStatus() {
  if (pendingTurn()) return 'A reply is pending. Use “Check reply” before sending another message.';
  return '';
}

const tokenCount = value => Number.isSafeInteger(value) && value >= 0;
const formatTokens = new Intl.NumberFormat().format;

function usageText(usage) {
  const counts = [usage?.input, usage?.output, usage?.cacheRead, usage?.cacheWrite];
  return counts.every(tokenCount)
    ? counts.map((n, i) => `${['Uncached in', 'Out', 'Cache read', 'Cache write'][i]} ${formatTokens(n)}`).join(' · ')
    : 'No token usage reported';
}

function contextText(context) {
  if (!tokenCount(context?.tokens)) return '';
  const size = `Context ≈${formatTokens(context.tokens)}`;
  const limit = tokenCount(context.window) && context.window > 0
    ? ` / ${formatTokens(context.window)} (${Math.round(100 * context.tokens / context.window)}%)` : '';
  return `${size}${limit} tokens${context.compacting ? ' · Compacting' : ''}`;
}

function compactTokens(n) {
  const scale = n >= 1e9 ? 1e9 : n >= 1e6 ? 1e6 : n >= 1e3 ? 1e3 : 1;
  if (scale === 1) return String(n);
  const amount = n / scale;
  return amount.toFixed(amount < 10 ? 1 : 0) + ({ 1e3: 'k', 1e6: 'M', 1e9: 'B' })[scale];
}

function chatUsageLine(usage, context) {
  const parts = [];
  if ([usage?.input, usage?.output, usage?.cacheRead, usage?.cacheWrite].every(tokenCount)) {
    const { input, output, cacheRead, cacheWrite } = usage;
    const prompt = input + cacheRead + cacheWrite;
    parts.push(`↑${compactTokens(input)}`, `↓${compactTokens(output)}`,
      `R${compactTokens(cacheRead)}`, `W${compactTokens(cacheWrite)}`);
    if (prompt > 0) parts.push(`CH${(100 * cacheRead / prompt).toFixed(1)}%`);
  }
  if (tokenCount(context?.tokens)) {
    parts.push(tokenCount(context.window) && context.window > 0
      ? `${(100 * context.tokens / context.window).toFixed(1)}%/${compactTokens(context.window)}`
      : `Context ≈${compactTokens(context.tokens)}`);
    if (context.compacting) parts.push('Compacting');
  }
  return parts.join(' ');
}

const profileLabel = ({ model, thinkingLevel }) => `${model}${thinkingLevel ? ` · ${thinkingLevel}` : ''}`;

async function refreshChatSettings({ feedback = '' } = {}) {
  const request = ++settingsRequest;
  try {
    const state = await api(CHAT_SETTINGS);
    if (request !== settingsRequest) return;
    const { default: defaultModel, profiles, profile, usage, context } = state;
    const options = [new Option(`Default · ${profileLabel(defaultModel)}`, ''),
      ...profiles.map(item => new Option(`${item.id} · ${profileLabel(item)}`, item.id))];
    const unavailable = profile !== null && !profiles.some(item => item.id === profile);
    if (unavailable) options.push(new Option(`${profile} (unavailable)`, profile));
    savedProfile = profile;
    chatProfile.replaceChildren(...options);
    chatProfile.value = profile ?? '';
    chatUsage.textContent = chatUsageLine(usage, context);
    chatUsage.hidden = !chatUsage.textContent;
    chatUsage.title = [usage && `Conversation total: ${usageText(usage)} · CH = cache hit rate`, contextText(context)]
      .filter(Boolean).join(' · ');
    chatUsage.setAttribute('aria-label', chatUsage.title);
    modelStatus.textContent = feedback || (unavailable ? 'Choose an available profile before sending.' : '');
    chatModels.hidden = false;
  } catch {
    if (request === settingsRequest && !chatModels.hidden) {
      modelStatus.textContent = feedback || 'Model settings and usage could not be refreshed.';
    }
  } finally {
    setChatBusy(chatBusy);
  }
}

chatProfile.addEventListener('change', async () => {
  const profile = chatProfile.value || null;
  profileSaving = true;
  ++settingsRequest;
  setChatBusy(chatBusy);
  let feedback;
  try {
    await api(CHAT_SETTINGS, 'PUT', { profile });
    savedProfile = profile;
    feedback = 'Saved for the next turn.';
  } catch (error) {
    chatProfile.value = savedProfile ?? '';
    feedback = error.status === 409 ? 'That model profile is no longer available.' : failure(error);
  } finally {
    await refreshChatSettings({ feedback });
    profileSaving = false;
    setChatBusy(chatBusy);
  }
});

function scrollChatToEnd() {
  if (!chatPanel.hidden) transcript.scrollTop = transcript.scrollHeight;
}

const SESSIONS_PATH = '/api/sessions';
const SESSION_STATUS = new Map([
  ['queued', 'Queued'], ['running', 'Running'], ['waiting', 'Waiting'], ['done', 'Done'], ['failed', 'Failed'],
]);
const ACTIVE_SESSION_STATES = new Set(['queued', 'running', 'waiting']);
const sessionsTab = byId('sessions-tab');
const sessionListView = byId('sessions-list-view');
const sessionList = byId('session-list');
const sessionsStatus = byId('sessions-status');
const includeEnded = byId('include-ended');
const sessionDetail = byId('session-detail');
const sessionTitle = byId('session-title');
const sessionMeta = byId('session-meta');
const sessionDetailStatus = byId('session-detail-status');
const sessionTranscript = byId('session-transcript');
let sessions;
let sessionsByTurn = new Map();
let sessionsError = '';
let sessionsBlocked = false;
let sessionsRefreshing = false;
let queuedSessionsRefresh;
let sessionsPollUntil = 0;
let sessionsPollTimer;
let renderedSessionList;
let selectedSession;
let detailRequest;

function sessionSummary({ id, parentTurnId, title, status, target, blueprint }) {
  // An ID is a single URL path segment, never an endpoint or a navigation URL.
  if (typeof id !== 'string' || !id || id === '.' || id === '..') throw new Error('Invalid session ID');
  return {
    id, parentTurnId, status, blueprint: typeof blueprint?.id === 'string' ? blueprint.id : undefined,
    title: typeof title === 'string' && title.trim() ? title : 'Untitled session',
    target: typeof target === 'string' && target.trim() ? target : 'Not assigned',
  };
}

function sessionMetadata(session) {
  return [
    textNode('span', `Status: ${SESSION_STATUS.get(session.status) ?? 'Unknown'}`),
    textNode('span', `Target: ${session.target}`, 'plain-text'),
    ...(session.blueprint ? [textNode('span', `Blueprint: ${session.blueprint}`, 'plain-text')] : []),
  ];
}

function sessionButton(session, className) {
  const button = textNode('button', session.title, className);
  button.type = 'button';
  button.dataset.sessionId = session.id;
  button.addEventListener('click', () => {
    if (byId('sessions-panel').hidden) showTab(sessionsTab);
    openSession(session);
  });
  return button;
}

function renderChatSessionLinks(id, view) {
  const related = sessionsByTurn.get(id) ?? [];
  const key = JSON.stringify(related.map(({ id, title }) => [id, title]));
  if (key === view.relatedKey) return;
  view.relatedKey = key;
  view.links.replaceChildren(...related.map((session) => sessionButton(session, 'chat-session-link')));
  view.links.hidden = !related.length;
}

function focusSessionRow(id) {
  const button = [...sessionList.querySelectorAll('button')].find((row) => row.dataset.sessionId === id);
  (button ?? includeEnded).focus();
}

function renderSessionList() {
  const visible = (sessions ?? []).filter(({ status }) => includeEnded.checked || ACTIVE_SESSION_STATES.has(status));
  const key = JSON.stringify(visible);
  if (key !== renderedSessionList) {
    renderedSessionList = key;
    const focusedId = sessionList.contains(document.activeElement) && document.activeElement.dataset.sessionId;
    sessionList.replaceChildren(...visible.map((session) => {
      const row = document.createElement('li');
      const meta = document.createElement('div');
      meta.className = 'session-meta';
      meta.append(...sessionMetadata(session));
      row.append(sessionButton(session, 'session-list-title'), meta);
      return row;
    }));
    if (focusedId) focusSessionRow(focusedId);
  }
  const emptyMessage = includeEnded.checked ? 'No sessions yet.' : 'No active sessions.';
  const message = sessionsError || (!sessions ? 'Loading sessions…' : visible.length ? '' : emptyMessage);
  if (sessionsStatus.textContent !== message) sessionsStatus.textContent = message;
}

function indexSessions() {
  sessionsByTurn = new Map();
  for (const session of sessions ?? []) {
    if (!session.parentTurnId) continue;
    const related = sessionsByTurn.get(session.parentTurnId) ?? [];
    related.push(session);
    sessionsByTurn.set(session.parentTurnId, related);
  }
  // Summary polling never rewrites the chat, scroll position or composer.
  for (const [id, view] of chatRows) renderChatSessionLinks(id, view);
}

function sessionAccessDenied(error) {
  return error.status === 401 || error.status === 403;
}

function clearSessionDetail(message) {
  detailRequest = undefined;
  sessionTitle.textContent = 'Session';
  sessionMeta.replaceChildren();
  sessionTranscript.replaceChildren();
  sessionDetailStatus.textContent = message;
}

async function refreshSessions({ force = false, afterCurrent = false } = {}) {
  if (sessionsBlocked && !force) return;
  if (sessionsRefreshing) {
    if (afterCurrent || force) queuedSessionsRefresh = { force: force || queuedSessionsRefresh?.force };
    return;
  }
  clearTimeout(sessionsPollTimer);
  sessionsRefreshing = true;
  if (force || (!sessions && !sessionsError)) sessionsStatus.textContent = 'Loading sessions…';
  try {
    const result = await api(SESSIONS_PATH);
    sessions = result.sessions.map(sessionSummary);
    sessionsBlocked = false;
    sessionsError = '';
  } catch (error) {
    const unavailable = [404, 405, 501].includes(error.status);
    const denied = sessionAccessDenied(error);
    sessionsBlocked = unavailable || denied;
    sessionsError = unavailable ? 'Sessions are not available on this relay.'
      : denied ? 'Sign in as an owner and try again.'
      : `${failure(error)} Use “Refresh sessions” to try again.`;
    if (sessionsBlocked) {
      sessions = undefined;
      if (selectedSession) clearSessionDetail(sessionsError);
    }
  } finally {
    indexSessions();
    renderSessionList();
    sessionsRefreshing = false;
    if (queuedSessionsRefresh) {
      const next = queuedSessionsRefresh;
      queuedSessionsRefresh = undefined;
      void refreshSessions(next);
    } else if (!sessionsBlocked && pendingTurn() && performance.now() < sessionsPollUntil) {
      // Separate from turn polling: summary errors can't change its cadence or end it.
      sessionsPollTimer = setTimeout(() => {
        if (pendingTurn() && performance.now() < sessionsPollUntil) void refreshSessions();
      }, sessionsError ? 15_000 : 2_000);
    }
  }
}

async function refreshSessionDetail() {
  const id = selectedSession;
  const request = Symbol();
  detailRequest = request;
  sessionDetailStatus.textContent = 'Loading transcript…';
  try {
    const { session } = await api(`${SESSIONS_PATH}/${encodeURIComponent(id)}`);
    if (detailRequest !== request) return; // Navigation or an authorization error superseded this read.
    const summary = sessionSummary(session);
    if (summary.id !== id) throw new Error('Unexpected session ID');
    const rows = session.transcript.map(({ role, text }) => {
      const row = document.createElement('li');
      const body = document.createElement('div');
      body.textContent = text;
      row.append(textNode('strong', role, 'plain-text'), mountMarkdown(body, text));
      return row;
    });
    sessionTitle.textContent = summary.title;
    sessionMeta.replaceChildren(...sessionMetadata(summary));
    sessionTranscript.replaceChildren(...rows);
    sessionDetailStatus.textContent = rows.length ? '' : 'No transcript yet.';
  } catch (error) {
    if (detailRequest !== request) return;
    clearSessionDetail(error.status === 404 ? 'This session is no longer available.'
      : sessionAccessDenied(error) ? 'Sign in as an owner and try again.'
      : `${failure(error)} Use “Refresh sessions” to try again.`);
  }
}

function openSession(session) {
  selectedSession = session.id;
  sessionTitle.textContent = session.title;
  sessionMeta.replaceChildren(...sessionMetadata(session));
  sessionTranscript.replaceChildren();
  sessionListView.hidden = true;
  sessionDetail.hidden = false;
  sessionTitle.focus();
  void refreshSessionDetail();
}

byId('back-to-sessions').addEventListener('click', () => {
  const id = selectedSession;
  selectedSession = undefined;
  clearSessionDetail('');
  sessionDetail.hidden = true;
  sessionListView.hidden = false;
  focusSessionRow(id);
});
includeEnded.addEventListener('change', renderSessionList);
byId('refresh-sessions').addEventListener('click', () => {
  void refreshSessions({ force: true });
  if (selectedSession) void refreshSessionDetail();
});

const TOOL_STATUS = { ok: 'ok', error: 'failed', pending: 'queued', running: 'running', done: 'ok' };

function renderThinking(thinking) {
  const details = document.createElement('details');
  details.className = 'chat-thinking';
  details.append(textNode('summary', 'Thinking'));
  details.append(textNode('div', thinking, 'chat-thinking-text'));
  return details;
}

// The prompt's own images: the ones the owner pasted into the composer. A turn this browser is still showing from memory
// carries the preview of the bytes it just sent; one loaded from history carries only the index the turn store filed them
// under, and those bytes come from the same image route a tool's images do. No base64 of an attachment is ever part of
// history or of the transcript the model answered.
function renderPromptImages(images, id) {
  const list = document.createElement('ul');
  list.className = 'chat-prompt-images';
  for (const image of images) {
    const item = document.createElement('li');
    const img = document.createElement('img');
    img.src = Number.isSafeInteger(image.index)
      ? `/api/turn-image/${encodeURIComponent(id)}/${image.index}`
      : String(image.preview ?? '');
    img.alt = 'Image attached to this message';
    img.loading = 'lazy';
    item.append(img);
    list.append(item);
  }
  return list;
}

function renderPrompt(text, images, id) {
  const prompt = document.createElement('div');
  prompt.className = 'chat-prompt plain-text';
  prompt.append(textNode('p', text));
  if (Array.isArray(images) && images.length > 0) prompt.append(renderPromptImages(images, id));
  return prompt;
}

function renderToolImage(src) {
  const frame = document.createElement('figure');
  frame.className = 'tool-image';
  const img = document.createElement('img');
  img.src = src;
  img.alt = 'Image returned by a tool';
  img.loading = 'lazy';
  frame.append(img);
  return frame;
}

function renderTools(tools, imageUrl) {
  const list = document.createElement('ul');
  list.className = 'chat-tools';
  for (const tool of tools) {
    const item = document.createElement('li');
    const details = document.createElement('details');
    details.className = 'chat-tool';
    details.dataset.status = tool.status;
    // An image the agent read is the point of the call, so show it without another click.
    if (tool.images?.length) details.open = true;
    const summary = document.createElement('summary');
    summary.append(
      textNode('span', tool.name, 'tool-name'),
      textNode('span', TOOL_STATUS[tool.status] ?? tool.status, 'tool-status'),
    );
    const preview = (tool.args ?? '').replace(/\s+/g, ' ').trim();
    if (preview) summary.append(textNode('span', preview.slice(0, 90), 'tool-preview'));
    details.append(summary);
    for (const image of tool.images ?? []) details.append(renderToolImage(imageUrl(image)));
    if (Number.isFinite(tool.durationMs)) details.append(textNode('p', `${tool.durationMs} ms`, 'tool-dropped'));
    if (tool.args) details.append(textNode('pre', tool.args, 'tool-args'));
    if (tool.diff) details.append(textNode('pre', tool.diff, 'tool-diff'));
    if (tool.output) details.append(textNode('pre', tool.output, 'tool-output'));
    if (tool.droppedLines) details.append(textNode('p', `${tool.droppedLines} earlier lines dropped.`, 'tool-dropped'));
    if (tool.diagnostics?.length) {
      const notes = document.createElement('ul');
      notes.className = 'tool-diagnostics';
      for (const note of tool.diagnostics) {
        notes.append(textNode('li', note.message, `tool-diagnostic ${note.severity}`));
      }
      details.append(notes);
    }
    item.append(details);
    list.append(item);
  }
  return list;
}

// The renderer is a separate module and also needs markdown-it's bundle. Loading it lazily means a missing or broken
// renderer degrades to the plain text that is already visible, instead of taking the whole workspace down.
let markdownModule;
const loadMarkdown = () => (markdownModule ??= import('./markdown.mjs').catch(() => null));

/** Fill `holder` with markdown once it renders; until then the plain text is already visible. */
function mountMarkdown(holder, text) {
  if (typeof text !== 'string' || text === '') return holder;
  void loadMarkdown().then(module => module?.renderMarkdown(text)).then(node => {
    if (!node) return;
    holder.className = node.className;
    holder.replaceChildren(...node.childNodes);
  }).catch(() => {
    // Keep the plain text: a rendering failure must never hide the answer.
  });
  return holder;
}

function pendingActivityLabel(activity) {
  if (activity === 'queued') return 'Queued.';
  if (activity === 'running') return 'Running.';
  return 'Reply pending.';
}

function stepText(step) {
  const status = step.status === 'error' ? ' · Failed' : step.status === 'aborted' ? ' · Aborted' : '';
  return `${step.model}${status} — ${usageText(step.usage)}`;
}

function renderTurnUsage(id) {
  const details = document.createElement('details');
  details.className = 'model-usage';
  const status = textNode('p', '');
  status.setAttribute('role', 'status');
  const steps = document.createElement('ol');
  const summary = textNode('summary', 'Usage');
  summary.setAttribute('aria-label', 'Turn token usage');
  details.append(summary, status, steps);
  let loading = false;
  let loaded = false;
  details.addEventListener('toggle', async () => {
    if (!details.open || loading || loaded) return;
    loading = true;
    status.textContent = 'Loading token usage…';
    try {
      const { steps: rows, usage, truncated } = await api(`/api/turns/${encodeURIComponent(id)}/usage`);
      status.textContent = `${truncated ? 'Shown steps only' : 'Model steps total'}: ${usageText(usage)}`;
      steps.replaceChildren(...rows.map(step => textNode('li', stepText(step))));
      loaded = true;
    } catch (error) {
      status.textContent = error.status === 404 ? 'Token usage is unavailable for this turn.' : 'Could not load token usage. Reopen to retry.';
    } finally { loading = false; }
  });
  return details;
}

function renderChatAnswer({ id, status, activity, reply, tools, live }) {
  const answer = document.createElement('div');
  answer.className = 'chat-answer';
  answer.dataset.state = status;
  answer.append(textNode('strong', 'Manolo'));
  const imageUrl = image => `/api/turn-image/${encodeURIComponent(id)}/${image.index}`;
  if (status === 'done') {
    if (Array.isArray(tools) && tools.length > 0) answer.append(renderTools(tools, imageUrl));
    answer.append(mountMarkdown(textNode('div', reply ?? '(No reply text.)', 'plain-text'), reply));
  } else {
    const message = status === 'failed' ? 'Turn failed.' : pendingActivityLabel(activity);
    answer.append(textNode('div', message, 'chat-turn-state'));
    if (status === 'failed' && reply) answer.append(textNode('div', reply, 'plain-text'));
    if (status === 'pending' && live) {
      if (live.thinking) answer.append(renderThinking(live.thinking));
      if (live.tools?.length) answer.append(renderTools(live.tools, imageUrl));
      if (live.text) answer.append(textNode('div', live.text, 'chat-stream plain-text'));
      if (live.retry) answer.append(textNode('div', 'Retrying the model request…', 'chat-turn-state'));
    }
  }
  if (status === 'done' || status === 'failed') answer.append(renderTurnUsage(id));
  return answer;
}

function renderHistory() {
  const visible = [...turns.values()].slice(-HISTORY_LIMIT);
  const visibleIds = new Set(visible.map(({ id }) => id));
  for (const [id, { row }] of chatRows) {
    if (visibleIds.has(id)) continue;
    row.remove();
    chatRows.delete(id);
  }
  for (const turn of visible) {
    const { id, text, images } = turn;
    let view = chatRows.get(id);
    if (!view) {
      const row = document.createElement('li');
      row.className = 'chat-turn';
      const prompt = renderPrompt(text, images, id);
      const answer = renderChatAnswer(turn);
      const links = document.createElement('div');
      links.className = 'chat-session-links';
      links.setAttribute('role', 'group');
      links.setAttribute('aria-label', 'Related sessions');
      row.append(textNode('strong', 'You', 'chat-user'), prompt, answer, links);
      view = { row, turn, prompt, answer, links };
      chatRows.set(id, view);
      renderChatSessionLinks(id, view);
    } else if (view.turn !== turn) {
      // Keep work links intact (including keyboard focus) while live chat updates the answer.
      // The prompt is rebuilt only when it changed, so a poll that only advances the answer does not reload its images.
      if (view.turn.text !== text || view.turn.images !== images) {
        const prompt = renderPrompt(text, images, id);
        view.prompt.replaceWith(prompt);
        view.prompt = prompt;
      }
      const answer = renderChatAnswer(turn);
      view.answer.replaceWith(answer);
      view.answer = answer;
      view.turn = turn;
    }
  }
  timelineTurns = visible;
  renderTimeline();
}

// A Task notice is a recorded event with its own time, so it belongs between the turns it fell between instead of in a
// strip above the composer. One list holds both kinds of row, and each keeps its node while its content is refreshed, so
// a notice a reader is about to click does not move out from under the pointer.
let timelineTurns = [];
let taskNotices = [];
const noticeRows = new Map();

const noticeKey = notice => `${notice.taskId}\u0000${notice.createdAt}\u0000${notice.text}`;
const eventTime = value => {
  const at = Date.parse(value ?? '');
  return Number.isNaN(at) ? undefined : at;
};

function noticeRow(notice) {
  const key = noticeKey(notice);
  const cached = noticeRows.get(key);
  if (cached) return cached;
  const row = document.createElement('li');
  row.className = 'task-notice';
  const view = textNode('button', 'View task');
  view.type = 'button';
  view.addEventListener('click', () => void openTaskById(notice.taskId));
  row.append(timeNode(notice.createdAt), textNode('span', notice.text, 'plain-text'), view);
  noticeRows.set(key, row);
  return row;
}

function setTaskNotices(notices) {
  taskNotices = notices;
  const live = new Set(notices.map(noticeKey));
  for (const key of noticeRows.keys()) if (!live.has(key)) noticeRows.delete(key);
}

// A row with no usable timestamp keeps its arrival order at the end, rather than sorting as if it came from 1970.
function timelineOrder(a, b) {
  if (a.at === undefined || b.at === undefined) return a.at === b.at ? 0 : a.at === undefined ? 1 : -1;
  return a.at - b.at;
}

function timelineNodes() {
  const items = [
    ...timelineTurns.flatMap(turn => {
      const view = chatRows.get(turn.id);
      return view ? [{ at: eventTime(turn.createdAt), row: view.row }] : [];
    }),
    ...taskNotices.map(notice => ({ at: eventTime(notice.createdAt), row: noticeRow(notice) })),
  ];
  return items
    .map((item, index) => ({ ...item, index }))
    .sort((a, b) => timelineOrder(a, b) || a.index - b.index)
    .map(item => item.row);
}

function renderTimeline() {
  // Move only the rows that are out of place: insertBefore re-inserts a node even when it is already in the list, and
  // that would drop the focus of a button a reader is on.
  let cursor = chatLog.firstElementChild;
  for (const row of timelineNodes()) {
    if (row === cursor) {
      cursor = row.nextElementSibling;
      continue;
    }
    chatLog.insertBefore(row, cursor);
  }
  while (cursor) {
    const next = cursor.nextElementSibling;
    cursor.remove();
    cursor = next;
  }
  chatEmpty.hidden = !historyLoaded || timelineTurns.length > 0 || taskNotices.length > 0;
  scrollChatToEnd();
}

async function refreshHistory() {
  if (chatBusy) return;
  setChatBusy(true);
  chatStatus.textContent = 'Loading chat history…';
  try {
    const history = await api('/api/turns');
    const saved = new Map(history.turns.map((turn) => [turn.id, turn]));
    // The turn this browser was submitting when the page went away. Its ID is the admission key, so the record survives a
    // reload; once the turn is in history it is confirmed and the record is dropped. Until then it is offered back as the
    // unconfirmed submission it is, and a retry reuses that same ID rather than orphaning an admitted turn.
    const owed = storedPending();
    if (owed && saved.has(owed.id)) forgetPending(owed.id);
    const unconfirmed = owed && !saved.has(owed.id) ? owed : undefined;
    const notSaved = Boolean(unconfirmed) || Boolean(unconfirmedTurn && !saved.has(unconfirmedTurn.id));
    if (notSaved && !chatInput.value) chatInput.value = (unconfirmed ?? unconfirmedTurn).text;
    unconfirmedTurn = unconfirmed;
    turns = saved;
    historyLoaded = true;
    renderHistory();
    if (!profileSaving) void refreshChatSettings();
    if (pendingTurn()) sessionsPollUntil = performance.now() + POLL_WINDOW_MS;
    void refreshSessions({ afterCurrent: true });
    void refreshTaskNotices();
    chatStatus.textContent = notSaved
      ? 'The last submission was not found in history. Review before retrying. ' + idleChatStatus()
      : idleChatStatus();
    return true;
  } catch (error) {
    chatStatus.textContent = `${failure(error)} Use “Refresh history” to try again.`;
    return false;
  } finally {
    setChatBusy(false);
  }
}

function recordTurnStatus(id, result) {
  if (!['done', 'failed', 'pending'].includes(result?.status)) throw new Error('Unexpected turn status');
  // Any answer about this turn means it is admitted, so the pending record has done its job.
  forgetPending(id);
  if (unconfirmedTurn?.id === id) unconfirmedTurn = undefined;
  const turn = turns.get(id);
  if (result.status === 'pending') {
    const { activity } = result;
    // A status-only update should not discard the last live output.
    const live = result.live ?? turn.live;
    if (activity !== turn.activity || live !== turn.live) {
      turns.set(id, { ...turn, activity, live });
      renderHistory();
    }
    return;
  }
  turns.set(id, {
    ...turn, status: result.status, activity: undefined, live: undefined,
    reply: typeof result.text === 'string' ? result.text : undefined,
    tools: Array.isArray(result.tools) ? result.tools : undefined,
  });
  while (turns.size > HISTORY_LIMIT) turns.delete(turns.keys().next().value);
  renderHistory();
}

async function runTurn(turn, submit) {
  setChatBusy(true);
  chatStatus.textContent = 'Waiting for Manolo…';
  const { id, text } = turn;
  const path = `/api/turns/${encodeURIComponent(id)}`;
  // Only the bytes this page still holds go back on the wire: a turn rebuilt from history carries indices, and its images
  // are already stored.
  const images = (turn.images ?? []).filter(image => typeof image.data === 'string').map(({ mimeType, data }) => ({ mimeType, data }));
  try {
    let result = submit ? await api('/api/turns', 'POST', { id, text, ...(images.length > 0 && { images }) }) : await api(path);
    recordTurnStatus(id, result);
    // Stream while the turn runs: poll the relay faster than history refreshes, but never more than the window.
    const deadline = performance.now() + POLL_WINDOW_MS;
    let nextSettingsRefresh = performance.now() + 5000;
    sessionsPollUntil = deadline;
    void refreshSessions({ afterCurrent: true });
    while (result.status === 'pending') {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0) break;
      await new Promise((resolve) => setTimeout(resolve, Math.min(POLL_INTERVAL_MS, remaining)));
      const left = Math.floor(deadline - performance.now());
      if (left <= 0) break;
      result = await api(path, 'GET', undefined, Math.max(1_000, Math.min(REQUEST_TIMEOUT_MS, left)));
      recordTurnStatus(id, result);
      if (result.status !== 'pending') void refreshSessions({ afterCurrent: true });
      else if (!chatModels.hidden && performance.now() >= nextSettingsRefresh) {
        nextSettingsRefresh = performance.now() + 5000;
        void refreshChatSettings();
      }
    }
    if (result.status !== 'pending') void refreshChatSettings();
    chatStatus.textContent = idleChatStatus();
  } catch (error) {
    const rejected = error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status);
    if (submit && unconfirmedTurn?.id === id && rejected) {
      unconfirmedTurn = undefined;
      forgetPending(id);
      turns.delete(id);
      if (!chatInput.value) chatInput.value = text;
      renderHistory();
    }
    chatStatus.textContent = failure(error) + (pendingTurn() ? ' Use “Check reply” or “Refresh history”.' : '');
  } finally {
    setChatBusy(false);
  }
}

const chatForm = byId('chat-form');
const attachmentsList = byId('chat-attachments');

// What a pasted image is held to, in the same bounds the turn store enforces: four of the types the image route serves,
// base64 within its per-image characters and its per-turn bytes. The browser refuses here so the owner is told why, not so
// the bounds are enforced: the relay and the pod check them again.
const PROMPT_IMAGE_TYPES = new Map([
  ['image/png', 'PNG'], ['image/jpeg', 'JPEG'], ['image/gif', 'GIF'], ['image/webp', 'WebP'],
]);
const MAX_PROMPT_IMAGES = 4;
const MAX_PROMPT_IMAGE_CHARS = 4_500_000;
const MAX_PROMPT_IMAGE_BYTES = 8_000_000;
// The bytes the composer is holding. They live in this page only: nothing is written to storage, history or a transcript.
let attachments = [];

const base64Chars = bytes => Math.ceil(bytes / 3) * 4;
const attachmentBytes = () => attachments.reduce((total, image) => total + image.bytes, 0);

// Why an image cannot be attached, or nothing when it can. One plain sentence for the owner, never silence.
function attachmentRefusal(file) {
  if (!PROMPT_IMAGE_TYPES.has(file.type)) return `That image is not supported. Attach a ${[...PROMPT_IMAGE_TYPES.values()].join(', ')}.`;
  if (file.size === 0) return 'That image is empty.';
  if (base64Chars(file.size) > MAX_PROMPT_IMAGE_CHARS) return 'That image is too large. Attach an image under about 3 MB.';
  if (attachmentBytes() + file.size > MAX_PROMPT_IMAGE_BYTES) return 'Those images are too large together. Attach fewer or smaller images.';
  if (attachments.length >= MAX_PROMPT_IMAGES) return `You can attach up to ${MAX_PROMPT_IMAGES} images to one message.`;
  return '';
}

function renderAttachments() {
  attachmentsList.replaceChildren(...attachments.map((image, index) => {
    const item = document.createElement('li');
    item.className = 'chat-attachment';
    const preview = document.createElement('img');
    preview.src = image.preview;
    preview.alt = '';
    const name = textNode('span', image.name || `${PROMPT_IMAGE_TYPES.get(image.mimeType)} image`, 'chat-attachment-name');
    const remove = textNode('button', 'Remove', 'chat-attachment-remove');
    remove.type = 'button';
    remove.setAttribute('aria-label', `Remove ${image.name || 'attached image'} ${index + 1}`);
    remove.addEventListener('click', () => {
      attachments = attachments.filter(each => each !== image);
      renderAttachments();
      chatInput.focus();
    });
    item.append(preview, name, remove);
    return item;
  }));
  attachmentsList.hidden = attachments.length === 0;
}

const readImage = file => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result));
  reader.onerror = () => reject(reader.error ?? new Error('Unreadable image'));
  reader.readAsDataURL(file);
});

async function attach(files) {
  const refusals = [];
  for (const file of files) {
    const refusal = attachmentRefusal(file);
    if (refusal) {
      refusals.push(refusal);
      continue;
    }
    try {
      const url = await readImage(file);
      const separator = url.indexOf(',');
      // Only the base64 a data URL carries is an image this composer can send; anything else is reported, not dropped.
      if (separator < 0 || !url.slice(0, separator).endsWith(';base64')) throw new Error('Unreadable image');
      const data = url.slice(separator + 1);
      if (data.length > MAX_PROMPT_IMAGE_CHARS) {
        refusals.push('That image is too large. Attach an image under about 3 MB.');
        continue;
      }
      attachments.push({ mimeType: file.type, data, preview: url, name: file.name, bytes: file.size });
    } catch {
      refusals.push('That image could not be read. Try pasting it again.');
    }
  }
  renderAttachments();
  // The refusal is spoken through the same role=status line every other composer message uses.
  if (refusals.length > 0) chatStatus.textContent = refusals.join(' ');
}

chatInput.addEventListener('paste', (event) => {
  // Every pasted file is considered, so a type this composer does not take is refused out loud rather than ignored.
  const files = [...(event.clipboardData?.items ?? [])]
    .filter(item => item.kind === 'file')
    .map(item => item.getAsFile())
    .filter(file => file !== null);
  if (files.length === 0) return;
  // The pasted image is this composer's, not the textarea's: pasted text still inserts as it did.
  event.preventDefault();
  void attach(files);
});

chatInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
    event.preventDefault();
    if (!sendButton.disabled) chatForm.requestSubmit(sendButton);
  }
});
chatForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const text = chatInput.value.trim();
  if (chatBusy || profileSaving || !historyLoaded || pendingTurn() || !text) return;
  // A retry of a submission whose answer was lost is the same turn: the ID this browser already persisted is what the
  // worker admitted under, so reusing it is what makes the retry idempotent instead of a second turn. Text that has changed
  // since is a different submission and gets a different ID.
  const owed = storedPending();
  const id = owed && owed.text === text ? owed.id : newTurnId(globalThis.crypto);
  if (!id) {
    chatStatus.textContent = 'Chat requires HTTPS or localhost.';
    return;
  }
  const images = attachments.map(({ mimeType, data }) => ({ mimeType, data }));
  const turn = { id, text, status: 'pending', activity: 'queued',
    ...(images.length > 0 && { images: attachments.map(({ mimeType, data, preview }) => ({ mimeType, data, preview })) }) };
  // Written before the request, because the window this closes is the request being lost: a reload between here and the
  // reply has to find the ID that was sent.
  rememberPending({ id, text });
  turns.set(turn.id, turn);
  unconfirmedTurn = turn;
  chatInput.value = '';
  attachments = [];
  renderAttachments();
  renderHistory();
  void runTurn(turn, true);
});
checkButton.addEventListener('click', () => {
  const turn = pendingTurn();
  if (!chatBusy && turn) void runTurn(turn, false);
});
refreshHistoryButton.addEventListener('click', refreshHistory);

const sessionUser = byId('session-user');
const signOutButton = byId('sign-out');
const sessionStatus = byId('session-status');
let signingOut = false;

function showSignedIn(user, agent) {
  // The scope a pending submission is filed under. An agent name this page cannot use leaves the record keyed by the owner
  // alone, which is still one conversation per browser.
  chatScope = { owner: user, agent: typeof agent === 'string' && agent ? agent : 'agent' };
  sessionUser.textContent = user;
  sessionUser.dataset.state = 'signed-in';
  signOutButton.disabled = false;
}

async function loadSession() {
  try {
    const session = await api(SESSION_PATH);
    const { user, agent } = session;
    if (typeof user !== 'string' || !user.trim()) throw new Error('Unexpected session response');
    showSignedIn(user, agent);
    applyBrowserAvailability(Boolean(session.browser));
  } catch (error) {
    if (error.status === 401) return redirectToLogin();
    // Never guess a name: an unknown session stays neutral and says why.
    sessionUser.textContent = 'Unknown';
    sessionUser.dataset.state = 'unknown';
    sessionStatus.textContent = `${failure(error)} Reload the page to try again.`;
  }
}

async function signOut() {
  if (signingOut) return;
  signingOut = true;
  signOutButton.disabled = true;
  sessionStatus.textContent = 'Signing out…';
  try {
    // The relay requires the same request header its other state changes use.
    const result = await api(LOGOUT_PATH, 'POST', {});
    if (result?.ok !== true) throw new Error('Unexpected sign-out response');
    redirectToLogin();
  } catch (error) {
    // A 401 means the session already ended; api() has started the sign-in navigation.
    if (error.status === 401) return;
    signingOut = false;
    signOutButton.disabled = false;
    sessionStatus.textContent = `Could not sign out. ${failure(error)} You are still signed in.`;
  }
}

signOutButton.addEventListener('click', () => void signOut());

const themeSelect = byId('theme-select');
if (themeSelect && globalThis.manoloTheme) {
  themeSelect.value = globalThis.manoloTheme.current();
  themeSelect.addEventListener('change', () => globalThis.manoloTheme.apply(themeSelect.value));
}

const capabilitiesStatus = byId('capabilities-status');
const capabilitiesButton = byId('refresh-capabilities');
let capabilityRequest = 0;
// Blueprint ids the owner expanded. Re-rendering after a refresh replaces the rows, so the set is re-applied; a full page
// reload starts collapsed again.
const expandedBlueprints = new Set();

function capabilityList(id, rows, empty, render) {
  const list = byId(id);
  list.replaceChildren(...rows.map(render));
  if (rows.length === 0) {
    const item = document.createElement('li');
    item.className = 'capability-empty';
    item.textContent = empty;
    list.append(item);
  }
}

function configCell(list, term) {
  const cell = document.createElement('dd');
  list.append(textNode('dt', term), cell);
  return cell;
}

function configText(list, term, text) {
  configCell(list, term).append(textNode('span', text));
}

function renderBlueprints(blueprints) {
  const list = byId('capability-blueprints');
  const ids = new Set(blueprints.map(blueprint => blueprint.id));
  for (const id of expandedBlueprints) if (!ids.has(id)) expandedBlueprints.delete(id);
  list.replaceChildren(...blueprints.map(blueprint => {
    const row = document.createElement('details');
    row.className = 'blueprint-row';
    row.open = expandedBlueprints.has(blueprint.id);
    row.addEventListener('toggle', () => {
      if (row.open) expandedBlueprints.add(blueprint.id);
      else expandedBlueprints.delete(blueprint.id);
    });
    const summary = document.createElement('summary');
    summary.className = 'blueprint-summary';
    summary.append(textNode('span', blueprint.id, 'capability-name'), textNode('span', blueprint.role ?? 'task', 'badge'));
    // The same profile create_task pins, so this row and the tool cannot disagree about a Blueprint.
    summary.append(textNode('span', blueprint.profile?.id ? `profile ${blueprint.profile.id}` : 'no profile', 'badge'));
    row.append(summary);
    if (blueprint.description) row.append(textNode('p', blueprint.description, 'capability-detail blueprint-description'));
    // The payload drops the expanded detail before it drops a selectable Blueprint id; say so instead of implying empty.
    if (blueprint.tools === undefined) {
      row.append(textNode('p', 'Configuration omitted to keep the panel within its size budget.', 'capability-detail'));
      return row;
    }
    const config = document.createElement('dl');
    config.className = 'blueprint-config';
    configText(config, 'Role', blueprint.role ?? 'task');
    if (blueprint.globalContext === true) configText(config, 'Global context', 'Pinned when a Task is created');
    if (blueprint.profile?.id) {
      configText(config, 'Profile', blueprint.profile.id);
      configText(config, 'Model', blueprint.profile.model ?? 'Not listed');
      configText(config, 'Reasoning', blueprint.profile.thinkingLevel ?? 'Profile default');
    } else {
      configText(config, 'Profile', 'None (worker default)');
    }
    const tools = configCell(config, 'Tools');
    if (blueprint.tools === null) {
      // A legacy text Blueprint keeps the worker's default selection instead of naming exact tools.
      tools.append(textNode('span', 'Worker default tool set', 'capability-detail'));
    } else if (blueprint.tools.length === 0) {
      tools.append(textNode('span', 'No tools', 'capability-detail'));
    } else {
      const badges = document.createElement('span');
      badges.className = 'blueprint-tools';
      for (const tool of blueprint.tools) badges.append(textNode('span', tool, 'badge'));
      tools.append(badges);
    }
    const repository = configCell(config, 'Repository');
    if (blueprint.repository) {
      repository.append(textNode('span', blueprint.repository.name, 'capability-name'), textNode('span', `base ${blueprint.repository.base}`, 'badge'));
    } else repository.append(textNode('span', 'None (pod workspace)', 'capability-detail'));
    const files = configCell(config, 'Instruction files');
    const fileRows = blueprint.files ?? [];
    if (fileRows.length === 0) {
      files.append(textNode('span', 'No instruction files', 'capability-detail'));
    } else {
      const lines = document.createElement('span');
      lines.className = 'blueprint-files';
      for (const file of fileRows) {
        const line = document.createElement('span');
        line.className = 'blueprint-file';
        line.append(textNode('span', file.path, 'capability-path'), textNode('span', `${file.bytes} B`, 'badge'));
        lines.append(line);
      }
      files.append(lines);
    }
    row.append(config);
    return row;
  }));
  if (blueprints.length === 0) list.append(textNode('p', 'No blueprints configured.', 'capability-empty'));
}

function renderCapabilities(state) {
  byId('capability-instructions').textContent = state.agent?.instructions || '(none)';
  renderBlueprints(state.blueprints ?? []);
  capabilityList('capability-profiles', state.profiles ?? [], 'No named model profiles configured.', profile => {
    const item = document.createElement('li');
    item.append(textNode('strong', profile.id), textNode('span', profileLabel(profile), 'badge'));
    if (profile.description) item.append(textNode('p', profile.description, 'capability-detail'));
    return item;
  });
  capabilityList('capability-skills', state.skills ?? [], 'No skills found.', skill => {
    const item = document.createElement('li');
    item.append(textNode('span', skill.name, 'capability-name'), textNode('span', 'SKILL.md', 'badge'));
    if (skill.source === 'global') item.append(textNode('span', 'Global context', 'badge'));
    if (skill.manual) item.append(textNode('span', `/skill:${skill.name}`, 'badge'));
    if (skill.description) item.append(textNode('p', skill.description, 'capability-detail'));
    if (skill.path) item.append(textNode('p', skill.path, 'capability-path'));
    return item;
  });
  capabilityList('capability-agents-files', state.agentsFiles ?? [], 'No AGENTS.md found.', file => {
    const item = document.createElement('li');
    item.append(textNode('span', file.path, 'capability-path'), textNode('span', `${file.bytes} B`, 'badge'));
    if (file.source === 'global') item.append(textNode('span', 'Global context', 'badge'));
    return item;
  });
}

async function refreshCapabilityInventory() {
  const request = ++capabilityRequest;
  capabilitiesButton.disabled = true;
  capabilitiesStatus.textContent = 'Loading…';
  try {
    const state = await api('/api/capabilities');
    if (request !== capabilityRequest) return;
    renderCapabilities(state);
    capabilitiesStatus.textContent = '';
  } catch (error) {
    if (request === capabilityRequest) capabilitiesStatus.textContent = failure(error);
  } finally {
    if (request === capabilityRequest) capabilitiesButton.disabled = false;
  }
}

function refreshCapabilities() {
  void refreshCapabilityInventory();
  void refreshGlobalContext();
}
capabilitiesButton.addEventListener('click', refreshCapabilities);

const GLOBAL_CONTEXT_PATH = '/api/global-context';
const globalControls = byId('global-context-controls');
const globalStatus = byId('global-context-status');
const globalFiles = byId('global-context-files');
const globalText = byId('global-context-text');
const globalPath = byId('global-context-path');
const globalJson = byId('global-context-json');
const globalRemove = byId('global-context-remove');
const globalSave = byId('global-context-save');
const globalUndo = byId('global-context-undo');
const globalReload = byId('global-context-reload');
let globalSaved;
let globalDraft = new Map();

function globalDirty() {
  return Boolean(globalSaved && (globalSaved.files.size !== globalDraft.size
    || [...globalDraft].some(([path, text]) => globalSaved.files.get(path) !== text)));
}

function renderGlobalActions() {
  const dirty = globalDirty();
  globalSave.disabled = !dirty;
  globalUndo.disabled = dirty || globalSaved?.previous == null;
  globalReload.hidden = !dirty;
  byId('global-context-dirty').hidden = !dirty;
}

function selectGlobalFile() {
  const text = globalDraft.get(globalFiles.value);
  globalText.value = text ?? '';
  globalText.disabled = globalRemove.disabled = text === undefined;
}

function renderGlobalDraft(selected = globalFiles.value) {
  const paths = [...globalDraft.keys()].sort();
  globalFiles.replaceChildren(...(paths.length ? paths : ['']).map(path => {
    const option = textNode('option', path || 'No files');
    option.value = path;
    return option;
  }));
  globalFiles.disabled = paths.length === 0;
  if (globalDraft.has(selected)) globalFiles.value = selected;
  selectGlobalFile();
  renderGlobalActions();
}

function validGlobalPath(path) {
  return !/[\\\x00-\x1f\x7f]/.test(path) && path.split('/').every(part => part && part !== '.' && part !== '..');
}

function globalFileMap(files) {
  if (!files || typeof files !== 'object' || Array.isArray(files)) throw new Error('Expected a file map');
  const entries = Object.entries(files);
  if (!entries.every(([path, text]) => validGlobalPath(path) && typeof text === 'string')) throw new Error('Invalid file map');
  return new Map(entries);
}

function showGlobalContext(state) {
  const { revision, previous } = state;
  if (![revision, previous].every(value => value === null || typeof value === 'string')) throw new Error('Invalid revision');
  globalSaved = { revision, previous, files: globalFileMap(state.files) };
  globalDraft = new Map(globalSaved.files);
  globalControls.hidden = false;
  renderGlobalDraft();
}

function globalContextError(error) {
  if (error.status === 404) return 'Global context is unavailable on this worker.';
  if (error.status === 409) return globalDirty()
    ? 'The saved revision changed. Copy your unsaved edits before discarding the draft and reloading.'
    : 'The saved revision changed. Refresh Capabilities before trying again.';
  if (error.status === 400) return 'Check file paths, text and size. Use AGENTS.md or files inside .agents/skills/<skill>/.';
  if (error.status === 413) return 'The Global context bundle is too large.';
  return failure(error);
}

async function refreshGlobalContext(discard = false) {
  // Refreshing Capabilities must not erase a draft or silently change the revision it was based on.
  if (globalControls.disabled || (globalDirty() && !discard)) return;
  globalControls.disabled = true;
  globalStatus.textContent = 'Loading Global context…';
  try {
    showGlobalContext(await api(GLOBAL_CONTEXT_PATH));
    globalStatus.textContent = discard ? 'Saved files reloaded.' : '';
  } catch (error) {
    globalStatus.textContent = globalContextError(error);
  } finally {
    globalControls.disabled = false;
  }
}

async function writeGlobalContext(rollback = false) {
  if (!globalSaved || globalControls.disabled || (rollback ? globalUndo.disabled : globalSave.disabled)) return;
  const { revision, previous } = globalSaved;
  globalControls.disabled = true;
  globalStatus.textContent = rollback ? 'Restoring previous revision…' : 'Saving Global context…';
  try {
    const state = rollback
      ? await api(`${GLOBAL_CONTEXT_PATH}/rollback`, 'POST', { revision, target: previous })
      : await api(GLOBAL_CONTEXT_PATH, 'PUT', { revision, files: Object.fromEntries(globalDraft) });
    showGlobalContext(state);
    globalStatus.textContent = rollback ? 'Previous revision restored.' : 'Global context saved.';
    void refreshCapabilityInventory();
  } catch (error) {
    globalStatus.textContent = globalContextError(error);
  } finally {
    globalControls.disabled = false;
  }
}

globalFiles.addEventListener('change', selectGlobalFile);
globalText.addEventListener('input', () => {
  if (!globalDraft.has(globalFiles.value)) return;
  globalDraft.set(globalFiles.value, globalText.value);
  renderGlobalActions();
});
byId('global-context-add').addEventListener('submit', event => {
  event.preventDefault();
  const path = globalPath.value.trim();
  if (!validGlobalPath(path)) {
    globalStatus.textContent = 'Enter a relative file path without empty, . or .. segments.';
    return;
  }
  if (globalDraft.has(path)) {
    globalStatus.textContent = 'That file already exists.';
    return;
  }
  globalDraft.set(path, '');
  globalPath.value = '';
  globalStatus.textContent = '';
  renderGlobalDraft(path);
  globalText.focus();
});
globalRemove.addEventListener('click', () => {
  globalDraft.delete(globalFiles.value);
  renderGlobalDraft();
  (globalFiles.disabled ? globalPath : globalFiles).focus();
});
byId('global-context-import').addEventListener('click', () => {
  let files;
  try {
    const data = JSON.parse(globalJson.value);
    // The seed exporter wraps the map in { files }. Also accept the map on its own.
    const wrapped = data && Object.keys(data).length === 1 && Object.hasOwn(data, 'files');
    files = globalFileMap(wrapped ? data.files : data);
  } catch {
    globalStatus.textContent = 'Paste a JSON object mapping relative file paths to text.';
    return;
  }
  if ([...files].some(([path, text]) => globalDraft.has(path) && globalDraft.get(path) !== text)
    && !window.confirm('Replace the contents of matching files in your draft?')) return;
  for (const [path, text] of files) globalDraft.set(path, text);
  globalJson.value = '';
  globalStatus.textContent = 'JSON imported into the draft.';
  renderGlobalDraft();
});
globalSave.addEventListener('click', () => void writeGlobalContext());
globalUndo.addEventListener('click', () => void writeGlobalContext(true));
globalReload.addEventListener('click', () => {
  if (window.confirm('Discard all unsaved Global context changes and load the saved files?')) void refreshGlobalContext(true);
});

void loadSession();
void refreshDashboard();
const browserTab = byId('browser-tab');
const browserFrame = byId('browser-frame');
const browserStatus = byId('browser-status');
const reloadBrowserButton = byId('reload-browser');
let browserAvailable = false;

function openDesktop() {
  if (!browserAvailable) return;
  browserFrame.hidden = false;
  desktopOpen = true;
  if (!browserFrame.getAttribute('src') || browserFrame.getAttribute('src') === 'about:blank') browserFrame.src = '/desktop/';
}

function applyBrowserAvailability(available) {
  browserAvailable = available;
  browserTab.hidden = !available;
  if (!available) return;
  if (browserStatus.textContent === 'The desktop is loading.') {
    browserStatus.textContent = 'The agent and you share this window; activity appears on both.';
  }
}

reloadBrowserButton.addEventListener('click', () => {
  if (!browserAvailable) return;
  desktopOpen = true;
  browserFrame.hidden = false;
  browserFrame.src = '/desktop/';
});

const mcpList = byId('mcp-list');
const mcpStatus = byId('mcp-status');
const mcpConfig = byId('mcp-config');
const mcpForm = byId('mcp-form');
const refreshMcpButton = byId('refresh-mcp');

function renderMcp(state) {
  const rows = (state.servers ?? []).map(server => {
    const item = document.createElement('li');
    const title = textNode('span', `${server.name} · ${server.tools} tool${server.tools === 1 ? '' : 's'}`);
    const state_ = textNode('span', server.state, 'badge');
    const actions = document.createElement('span');
    actions.className = 'mcp-actions';
    if (server.authUrl) {
      const signIn = textNode('button', 'Sign in');
      signIn.type = 'button';
      signIn.addEventListener('click', () => {
        window.open(server.authUrl, '_blank', 'noopener');
        mcpStatus.textContent = `Authorize ${server.name} in the new tab; this list refreshes afterwards.`;
      });
      actions.append(signIn);
    }
    item.append(title, state_, actions);
    if (server.error) item.append(textNode('p', server.error, 'plain-text'));
    return item;
  });
  mcpList.replaceChildren(...rows);
  if (!rows.length) mcpList.append(textNode('li', 'No MCP servers configured.'));
  if (state.error) mcpStatus.textContent = state.error;
  // Do not fight the owner's edits: only replace the editor when it is not focused.
  if (document.activeElement !== mcpConfig && typeof state.config === 'string') mcpConfig.value = state.config;
}

async function refreshMcp() {
  refreshMcpButton.disabled = true;
  try {
    const state = await api('/api/mcp');
    renderMcp(state);
    if (!state.error) mcpStatus.textContent = '';
  } catch (error) {
    mcpStatus.textContent = failure(error);
  } finally {
    refreshMcpButton.disabled = false;
  }
}

refreshMcpButton.addEventListener('click', () => void refreshMcp());
mcpForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  mcpStatus.textContent = 'Saving…';
  try {
    const state = await api('/api/mcp/config', 'PUT', { text: mcpConfig.value });
    renderMcp(state);
    mcpStatus.textContent = state.error ?? 'Applied.';
  } catch (error) {
    mcpStatus.textContent = failure(error);
  }
});

// --- Tasks: the durable queue, grouped by state and blueprint ----------------------------------------------

const TASKS_PATH = '/api/tasks';
const TASK_STATUS_LABEL = new Map([
  ['queued', 'Queued'], ['running', 'Running'], ['waiting', 'Waiting for input'],
  ['done', 'Done'], ['failed', 'Failed'], ['cancelled', 'Cancelled'],
]);
const TASK_GROUPS = ['scheduled', 'queued', 'running', 'waiting'];
const TASK_ID = /^[0-9a-f]{32}$/;
const TASK_TERMINAL = new Set(['done', 'failed', 'cancelled']);
const tasksTab = byId('tasks-tab');
const tasksPanel = byId('tasks-panel');
const tasksListView = byId('tasks-list-view');
const taskTree = byId('task-tree');
const taskHistory = byId('task-history');
const tasksStatus = byId('tasks-status');
const taskHistoryEmpty = byId('task-history-empty');
const taskHistoryMore = byId('task-history-more');
const taskFilterStatus = byId('task-filter-status');
const taskFilterBlueprint = byId('task-filter-blueprint');
const taskFilterText = byId('task-filter-text');
const taskDetail = byId('task-detail');
const taskDetailTitle = byId('task-detail-title');
const taskDetailMeta = byId('task-detail-meta');
const taskDetailStatus = byId('task-detail-status');
const taskDetailInbox = byId('task-detail-inbox');
const taskDetailInboxBody = byId('task-detail-inbox-body');
const taskDetailInboxForm = byId('task-detail-inbox-form');
const taskProgressList = byId('task-progress');
const taskTranscriptList = byId('task-transcript');
const taskTranscriptToggle = byId('task-transcript-toggle');
const taskTranscriptDetails = byId('task-transcript-details');
const taskTranscriptStatus = byId('task-transcript-status');
const taskTranscriptUsage = byId('task-transcript-usage');
const taskTranscriptEntries = byId('task-transcript-entries');
let taskTranscriptRequest;
const taskOutcome = byId('task-outcome');
const cancelTaskButton = byId('cancel-task');
let activeTasks;
let historyTasks;
let historyCursor;
// True once the owner has appended a page: a background poll then extends what is loaded instead of replacing it.
let historyPaged = false;
let taskBlueprints = [];
let selectedTask;
let tasksError = '';
let tasksRefreshTimer;
let historyTimer;
let historyRequest;
let renderedTreeKey;

function validTaskId(value) {
  return typeof value === 'string' && TASK_ID.test(value);
}

function taskSummary(raw) {
  if (!raw || typeof raw !== 'object' || !validTaskId(raw.id)) throw new Error('Unexpected task');
  if (!TASK_STATUS_LABEL.has(raw.status)) throw new Error('Unexpected task status');
  const blueprint = raw.blueprint && typeof raw.blueprint.id === 'string' && raw.blueprint.id
    ? { id: raw.blueprint.id, revision: typeof raw.blueprint.revision === 'string' ? raw.blueprint.revision : undefined }
    : undefined;
  const inboxItem = raw.inboxItem && validTaskId(raw.inboxItem.id)
    ? { id: raw.inboxItem.id, kind: raw.inboxItem.kind, status: raw.inboxItem.status, prompt: raw.inboxItem.prompt }
    : undefined;
  return {
    id: raw.id,
    title: typeof raw.title === 'string' && raw.title.trim() ? raw.title : 'Untitled task',
    status: raw.status,
    scheduled: raw.scheduled === true,
    notBefore: typeof raw.notBefore === 'string' ? raw.notBefore : undefined,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : undefined,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : undefined,
    blueprint,
    profile: typeof raw.profile?.id === 'string' && typeof raw.profile?.model === 'string' ? raw.profile : undefined,
    originTurnId: typeof raw.originTurnId === 'string' ? raw.originTurnId : undefined,
    outcome: typeof raw.outcome === 'string' ? raw.outcome : undefined,
    failure: typeof raw.failure === 'string' ? raw.failure : undefined,
    progress: typeof raw.progress === 'string' ? raw.progress : undefined,
    // A recoverable block (an unavailable profile, a lost or switched workspace) is visible where the owner looks: the
    // active list and the Task detail, not only an event in the conversation.
    blocked: typeof raw.blocked === 'string' && raw.blocked.trim() ? raw.blocked : undefined,
    inboxItem,
    // Cancelling the ledger row and stopping the worker are separate facts: `abortPending` is the owed stop.
    abortPending: raw.abortPending === true,
    stopConfirmedAt: typeof raw.stopConfirmedAt === 'string' ? raw.stopConfirmedAt : undefined,
  };
}

// A queued Task with a future not-before is Scheduled; it is one row, not a second state.
function taskGroup(task) {
  if (task.status === 'queued') return task.scheduled ? 'scheduled' : 'queued';
  if (task.status === 'running' || task.status === 'waiting') return task.status;
  return undefined;
}

function blueprintLabel(task) {
  return task.blueprint?.id ?? 'No blueprint';
}

function taskMeta(task) {
  const meta = [textNode('span', `Status: ${TASK_STATUS_LABEL.get(task.status) ?? 'Unknown'}`)];
  const add = text => meta.push(textNode('span', text, 'plain-text'));
  add(`Blueprint: ${blueprintLabel(task)}`);
  if (task.profile) add(`Profile: ${task.profile.id} · ${profileLabel(task.profile)}`);
  if (task.scheduled && task.notBefore) meta.push(textNode('span', `Scheduled for ${new Date(task.notBefore).toLocaleString()}`));
  if (task.blocked) add(`Blocked: ${task.blocked}`);
  if (task.progress) add(`Latest: ${task.progress}`);
  if (task.status === 'waiting' && task.inboxItem?.status === 'open') {
    add(task.inboxItem.kind === 'question' ? 'Waiting for your answer' : 'Waiting for your review');
  }
  if (task.status === 'cancelled') {
    add(task.abortPending ? 'Worker stop not confirmed yet'
      : task.stopConfirmedAt ? `Worker stopped ${new Date(task.stopConfirmedAt).toLocaleString()}` : 'Cancelled before dispatch');
  }
  if (task.outcome) add(`Outcome: ${task.outcome}`);
  if (task.failure) add(`Failed: ${task.failure}`);
  return meta;
}

function taskRow(task) {
  const button = textNode('button', task.title, 'task-link');
  button.type = 'button';
  button.dataset.taskId = task.id;
  button.addEventListener('click', () => void openTaskById(task.id));
  const meta = textNode('div', '', 'session-meta');
  meta.append(...taskMeta(task));
  const row = document.createElement('li');
  row.append(button, meta);
  return row;
}

function renderTaskTree() {
  const groups = new Map(TASK_GROUPS.map(id => [id, new Map()]));
  for (const task of activeTasks ?? []) {
    const byBlueprint = groups.get(taskGroup(task));
    if (!byBlueprint) continue;
    const blueprint = blueprintLabel(task);
    if (!byBlueprint.has(blueprint)) byBlueprint.set(blueprint, []);
    byBlueprint.get(blueprint).push(task);
  }
  const key = JSON.stringify([...groups].map(([id, byBlueprint]) => [id, [...byBlueprint]]));
  if (key === renderedTreeKey) return;
  renderedTreeKey = key;
  const focused = taskTree.contains(document.activeElement) ? document.activeElement.dataset.taskId : undefined;
  const sections = [];
  for (const [id, byBlueprint] of groups) {
    if (!byBlueprint.size) continue;
    const section = document.createElement('section');
    section.className = 'task-group';
    section.dataset.group = id;
    const count = [...byBlueprint.values()].reduce((total, rows) => total + rows.length, 0);
    const heading = document.createElement('h2');
    const label = id === 'scheduled' ? 'Scheduled' : TASK_STATUS_LABEL.get(id);
    heading.append(textNode('span', label), textNode('span', String(count), 'badge'));
    section.append(heading);
    for (const [blueprint, rows] of [...byBlueprint].sort(([left], [right]) => left.localeCompare(right))) {
      const block = document.createElement('div');
      block.className = 'task-blueprint';
      block.append(textNode('h3', blueprint));
      const list = document.createElement('ul');
      list.append(...rows.map(taskRow));
      block.append(list);
      section.append(block);
    }
    sections.push(section);
  }
  taskTree.replaceChildren(...sections);
  if (focused) {
    const button = [...taskTree.querySelectorAll('button')].find(row => row.dataset.taskId === focused);
    button?.focus();
  }
  if (sections.length === 0 && activeTasks) {
    taskTree.append(textNode('p', 'No active tasks.', 'status'));
  }
}

function renderTaskHistory() {
  taskHistory.replaceChildren(...(historyTasks ?? []).map(taskRow));
  taskHistoryMore.hidden = !historyCursor;
  taskHistoryEmpty.hidden = historyTasks?.length !== 0;
}

function renderTaskFilters() {
  const current = taskFilterBlueprint.value;
  taskFilterBlueprint.replaceChildren(new Option('All', ''), ...taskBlueprints.map(blueprint => new Option(blueprint, blueprint)));
  taskFilterBlueprint.value = taskBlueprints.includes(current) ? current : '';
}

function renderTasks() {
  renderTaskTree();
  renderTaskFilters();
  renderTaskHistory();
  const message = tasksError || (!activeTasks ? 'Loading tasks…' : '');
  if (tasksStatus.textContent !== message) tasksStatus.textContent = message;
}

function scheduleTasksRefresh() {
  clearTimeout(tasksRefreshTimer);
  if (tasksPanel.hidden || !activeTasks?.some(task => !TASK_TERMINAL.has(task.status))) return;
  tasksRefreshTimer = setTimeout(() => {
    if (!tasksPanel.hidden) void refreshTasks({ background: true });
  }, 4000);
}

function historyQuery({ append = false } = {}) {
  const params = new URLSearchParams({ status: taskFilterStatus.value });
  if (taskFilterBlueprint.value) params.set('blueprint', taskFilterBlueprint.value);
  const text = taskFilterText.value.trim();
  if (text) params.set('text', text);
  if (append && historyCursor) params.set('cursor', historyCursor);
  return params;
}

// Active work and History are separate server reads. History is filtered and paged by the ledger, so a long run of
// terminal Tasks can never push active work out of the view or force the browser to hold every record. A background
// poll that keeps the panel live must not replace the pages the owner already loaded: new terminal rows are merged in
// front of them, and the cursor at the end of the loaded pages stays valid because the tail itself is unchanged.
async function refreshTasks({ append = false, background = false } = {}) {
  // An explicit request wins over a running poll, and no new poll can supersede it while it is in flight.
  clearTimeout(tasksRefreshTimer);
  const request = Symbol();
  historyRequest = request;
  // Set while the request is in flight so the merge knows which History the pages it is about to extend belongs to.
  const paging = !append && background && historyPaged && historyTasks !== undefined;
  try {
    const result = await api(`${TASKS_PATH}?${historyQuery({ append })}`);
    if (historyRequest !== request) return;
    if (!Array.isArray(result.active) || !Array.isArray(result.history)) throw new Error('Unexpected task list');
    activeTasks = result.active.map(taskSummary);
    const page = result.history.map(taskSummary);
    if (paging) {
      // Use the fresh first page (including updates to existing rows), then keep the older pages and their cursor.
      const fresh = new Set(page.map(task => task.id));
      historyTasks = [...page, ...historyTasks.filter(task => !fresh.has(task.id))];
    } else {
      historyTasks = append ? [...(historyTasks ?? []), ...page] : page;
      historyCursor = typeof result.historyCursor === 'string' ? result.historyCursor : undefined;
      historyPaged = append;
    }
    taskBlueprints = Array.isArray(result.blueprints) ? result.blueprints.filter(name => typeof name === 'string') : [];
    tasksError = '';
    renderTasks();
    if (selectedTask) void refreshTaskDetail();
  } catch (error) {
    if (historyRequest !== request) return;
    const unavailable = [404, 405, 501].includes(error.status);
    const denied = error.status === 401 || error.status === 403;
    tasksError = unavailable ? 'Tasks are not available on this relay.'
      : denied ? 'Sign in as an owner and try again.'
      : `${failure(error)} Use “Refresh” to try again.`;
    if (unavailable || denied) {
      activeTasks = undefined;
      historyTasks = undefined;
      renderedTreeKey = undefined;
      if (selectedTask) clearTaskDetail(tasksError);
    }
    renderTasks();
  }
  scheduleTasksRefresh();
}

function closeTaskTranscript() {
  taskTranscriptRequest = undefined;
  taskTranscriptToggle.setAttribute('aria-expanded', 'false');
  taskTranscriptToggle.textContent = 'Details';
  taskTranscriptDetails.hidden = true;
  taskTranscriptEntries.replaceChildren();
  taskTranscriptStatus.textContent = '';
  taskTranscriptUsage.hidden = true;
}

taskTranscriptToggle.addEventListener('click', async () => {
  const id = selectedTask;
  if (!id || !taskTranscriptDetails.hidden) return closeTaskTranscript();
  const request = taskTranscriptRequest = Symbol();
  taskTranscriptToggle.setAttribute('aria-expanded', 'true');
  taskTranscriptToggle.textContent = 'Hide details';
  taskTranscriptDetails.hidden = false;
  taskTranscriptStatus.textContent = 'Loading detailed transcript…';
  const url = `${TASKS_PATH}/${encodeURIComponent(id)}`;
  try {
    const { entries, truncated, usage, context, model, thinkingLevel } = await api(`${url}?details=1`);
    if (taskTranscriptRequest !== request) return;
    if (!Array.isArray(entries)) throw new Error('Unexpected Task transcript');
    taskTranscriptEntries.replaceChildren(...entries.map(entry => {
      const row = document.createElement('li');
      if (entry.role !== 'event') row.append(textNode('strong', entry.role === 'assistant' ? 'Manolo' : 'Task'));
      if (entry.tools?.length) row.append(renderTools(entry.tools, image => `${url}?image=${image.entryId}.${image.index}`));
      if (entry.text) row.append(textNode('div', entry.text, 'plain-text'));
      if (entry.step) row.append(textNode('p', stepText(entry.step), 'model-usage'));
      return row;
    }));
    taskTranscriptUsage.hidden = !context;
    taskTranscriptUsage.textContent = [model && profileLabel({ model, thinkingLevel }), contextText(context),
      `Execution total: ${usageText(usage)}`].filter(Boolean).join(' · ');
    taskTranscriptStatus.textContent = truncated ? 'This transcript is limited to recent execution history.'
      : entries.length === 0 ? 'No detailed transcript yet.' : '';
  } catch (error) {
    if (taskTranscriptRequest === request) taskTranscriptStatus.textContent = `${failure(error)} Reopen Details to try again.`;
  }
});

function clearTaskDetail(message) {
  closeTaskTranscript();
  selectedTask = undefined;
  taskDetailTitle.textContent = 'Task';
  taskDetailMeta.replaceChildren();
  taskDetailInbox.hidden = true;
  taskDetailInboxForm.replaceChildren();
  taskProgressList.replaceChildren();
  taskTranscriptList.replaceChildren();
  taskOutcome.textContent = '';
  cancelTaskButton.hidden = true;
  taskDetailStatus.textContent = message;
}

async function refreshTaskDetail() {
  const id = selectedTask;
  // Keep a confirmation that is already showing; only an empty status turns into a loading hint.
  if (!taskDetailStatus.textContent) taskDetailStatus.textContent = 'Loading task…';
  try {
    const { task: raw, transcript } = await api(`${TASKS_PATH}/${encodeURIComponent(id)}`);
    if (selectedTask !== id) return;
    const task = taskSummary(raw);
    taskDetailTitle.textContent = task.title;
    taskDetailMeta.replaceChildren(...taskMeta(task));
    // The ledger names the item the owner should act on: the newest open item, else the newest item.
    const active = raw.activeItem && validTaskId(raw.activeItem.id) ? raw.activeItem : undefined;
    taskDetailInbox.hidden = !active;
    if (active) taskDetailInboxBody.textContent = `${active.kind === 'question' ? 'Question' : 'Report'} · ${active.status}: ${active.prompt}`;
    taskDetailInboxForm.replaceChildren();
    if (active?.status === 'open') {
      taskDetailInboxForm.append(taskItemForm({ id: active.id, taskId: task.id, taskTitle: task.title, kind: active.kind, prompt: active.prompt },
        message => { taskDetailStatus.textContent = message; }));
    } else if (typeof active?.response === 'string') {
      taskDetailInboxForm.append(textNode('p', `Your response: ${active.response}`, 'plain-text'));
    }
    const notes = Array.isArray(raw.progress) ? raw.progress : [];
    taskProgressList.replaceChildren(...notes.map(note => {
      const row = document.createElement('li');
      row.append(timeNode(note.at), textNode('span', note.note, 'plain-text'));
      return row;
    }));
    if (notes.length === 0) taskProgressList.append(textNode('li', 'No progress notes yet.'));
    const entries = Array.isArray(transcript) ? transcript : [];
    taskTranscriptList.replaceChildren(...entries.map(entry => {
      const row = document.createElement('li');
      row.append(textNode('strong', entry.role === 'assistant' ? 'Manolo' : 'Task', 'plain-text'), textNode('div', entry.text, 'plain-text'));
      return row;
    }));
    if (entries.length === 0) taskTranscriptList.append(textNode('li', 'No execution transcript yet.'));
    taskOutcome.textContent = task.outcome ?? task.failure ?? '';
    cancelTaskButton.hidden = TASK_TERMINAL.has(task.status);
    cancelTaskButton.disabled = false;
    if (taskDetailStatus.textContent === 'Loading task…') taskDetailStatus.textContent = '';
  } catch (error) {
    if (selectedTask !== id) return;
    taskDetailStatus.textContent = error.status === 404
      ? 'This task is no longer available.'
      : `${failure(error)} Use “Refresh” to try again.`;
  }
}

// A notice can name a Task that is no longer on the first History page, so the detail is fetched by ID, not by lookup.
async function openTaskById(id) {
  if (!validTaskId(id)) return;
  if (tasksPanel.hidden) showTab(tasksTab);
  if (selectedTask !== id) closeTaskTranscript();
  selectedTask = id;
  tasksListView.hidden = true;
  taskDetail.hidden = false;
  taskDetailTitle.textContent = 'Task';
  taskDetailTitle.focus();
  await refreshTaskDetail();
}

byId('back-to-tasks').addEventListener('click', () => {
  clearTaskDetail('');
  taskDetail.hidden = true;
  tasksListView.hidden = false;
  byId('refresh-tasks').focus();
});
byId('refresh-tasks').addEventListener('click', () => {
  tasksError = '';
  void refreshTasks();
});
taskHistoryMore.addEventListener('click', () => void refreshTasks({ append: true }));
taskFilterStatus.addEventListener('change', () => void refreshTasks());
taskFilterBlueprint.addEventListener('change', () => void refreshTasks());
taskFilterText.addEventListener('input', () => {
  // Server-side text filtering, debounced so typing does not issue a request per keystroke.
  clearTimeout(historyTimer);
  historyTimer = setTimeout(() => void refreshTasks(), 250);
});
cancelTaskButton.addEventListener('click', async () => {
  const id = selectedTask;
  if (!id || cancelTaskButton.disabled) return;
  // No modal: the button is the confirmation, and the status says what cancellation does not undo.
  cancelTaskButton.disabled = true;
  taskDetailStatus.textContent = 'Cancelling…';
  try {
    const result = await api(`${TASKS_PATH}/${encodeURIComponent(id)}/cancel`, 'POST', {});
    taskDetailStatus.textContent = result?.abortPending
      ? 'Task cancelled. The worker stop is not confirmed yet; it is retried and shown in the Task.'
      : 'Task cancelled.';
    await refreshTasks();
    if (selectedTask === id) await refreshTaskDetail();
    void refreshTaskNotices();
  } catch (error) {
    cancelTaskButton.disabled = false;
    taskDetailStatus.textContent = `${failure(error)} Use “Refresh” to check the current state.`;
  }
});

// Inbox items a Task opened. Answering one resumes that Task; it never starts a chat turn.
function inboxTaskItem(raw) {
  if (!raw || typeof raw !== 'object' || !validTaskId(raw.id) || !validTaskId(raw.taskId) ||
      !['question', 'report'].includes(raw.kind) || typeof raw.prompt !== 'string' || raw.prompt.length === 0) {
    throw new Error('Unexpected task item');
  }
  return {
    id: raw.id, taskId: raw.taskId, kind: raw.kind, prompt: raw.prompt,
    taskTitle: typeof raw.taskTitle === 'string' ? raw.taskTitle : 'Task',
  };
}

function taskItemForm(item, report) {
  const form = document.createElement('form');
  const label = textNode('label', item.kind === 'question' ? 'Your answer' : 'Review note');
  const answer = document.createElement('textarea');
  answer.rows = 2;
  answer.maxLength = 4000;
  answer.required = item.kind === 'question';
  label.append(answer);
  const actions = document.createElement('div');
  actions.className = 'question-actions';
  const send = textNode('button', item.kind === 'question' ? 'Send answer' : 'Send review', 'primary-button');
  send.type = 'submit';
  const decline = textNode('button', 'Decline');
  decline.type = 'button';
  const controls = [send, decline, answer];
  const setBusy = busy => { for (const control of controls) control.disabled = busy; };
  const submit = async body => {
    setBusy(true);
    report(body.decline ? 'Declining…' : 'Sending…');
    try {
      const receipt = await api(`${TASKS_PATH}/${encodeURIComponent(item.taskId)}/inbox/${encodeURIComponent(item.id)}/respond`, 'POST', body);
      if (receipt?.itemId !== item.id || !['answered', 'declined'].includes(receipt.status)) throw new Error('Unexpected task receipt');
      report(body.decline ? 'Declined. The Task is queued to continue.' : 'Answer sent. The Task is queued to resume.');
      void refreshInbox();
      void refreshTasks();
      void refreshTaskNotices();
      if (selectedTask === item.taskId) void refreshTaskDetail();
    } catch (error) {
      // A lost or conflicting response may already have resumed the Task: re-read before another attempt.
      report(`${failure(error)} Refresh to check the Task before retrying.`);
      void refreshInbox();
      void refreshTasks();
    } finally {
      setBusy(false);
    }
  };
  form.addEventListener('submit', event => {
    event.preventDefault();
    const text = answer.value.trim();
    if (!text && item.kind === 'question') {
      report('Enter an answer before sending.');
      return;
    }
    void submit(text ? { answer: text } : { decline: true });
  });
  decline.addEventListener('click', () => void submit({ decline: true }));
  actions.append(send, decline);
  form.append(label, actions);
  return form;
}

const inboxTasksSection = byId('inbox-tasks-section');
const inboxTasksList = byId('inbox-tasks');
const inboxTasksEmpty = byId('inbox-tasks-empty');
let renderedInboxTasks;

function renderInboxTaskItems(items) {
  inboxTasksSection.hidden = items === undefined;
  const key = JSON.stringify(items ?? []);
  if (key === renderedInboxTasks) return;
  renderedInboxTasks = key;
  const rows = (items ?? []).map(item => {
    const row = document.createElement('li');
    row.className = 'inbox-question';
    row.append(textNode('p', `${item.taskTitle} · ${item.kind === 'question' ? 'question' : 'report'}`, 'question-state'),
      textNode('p', item.prompt, 'plain-text'));
    const status = textNode('p', '', 'question-state');
    status.setAttribute('role', 'status');
    row.append(taskItemForm(item, message => { status.textContent = message; }), status);
    return row;
  });
  inboxTasksList.replaceChildren(...rows);
  inboxTasksEmpty.hidden = rows.length > 0 || items === undefined;
}

// Durable Task notices in the originating conversation: recorded events, never a synthetic chat turn.
async function refreshTaskNotices() {
  try {
    const { events } = await api(`${TASKS_PATH}/events`);
    if (!Array.isArray(events)) throw new Error('Unexpected task events');
    setTaskNotices(events.slice(-10).filter(event => validTaskId(event.taskId) && typeof event.text === 'string'));
  } catch {
    // An older relay has no task notices; the chat stays as it is.
    setTaskNotices([]);
  }
  renderTimeline();
}

void refreshInbox();
void refreshHistory();
void refreshTasks();
void refreshTaskNotices();
void refreshRuntimes();
pollRuntimeRequests();
void refreshMcp();
