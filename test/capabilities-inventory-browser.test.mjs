import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { workspaceChromium } from '../fixtures/workspace-chromium.mjs';
import { startNextRelay } from '../fixtures/next-workspace.mjs';
import { openGlobalContext } from '../src/global-context.mjs';

// Built-browser evidence for the Blueprint inventory, and the regression proof that the Global context editor beside it is
// unchanged.
//
// Everything here is synthetic: an invented agent, invented Blueprints, invented profiles and skills. The page is the real
// `next build` export served by a real `src/relay.mjs`, and the worker behind it is a fixture handler that answers with
// `src/global-context.mjs`'s own store and with the capability payload below - no household data, no credential, and no
// model. Opt-in, like the other built-export tests: `MANOLO_NEXT_WORKSPACE_DIR=web/out`.
const builtDir = process.env.MANOLO_NEXT_WORKSPACE_DIR;
const PASSWORD = 'p'.repeat(32);
const basic = { authorization: `Basic ${Buffer.from(`owner:${PASSWORD}`).toString('base64')}` };

// The synthetic capability payload, shaped exactly as `readCapabilities` and the relay project it: the conversation row on
// its own field, the Task catalog with one declared row, one legacy row and one whose detail was cut for the budget.
const CAPABILITIES = {
  agent: {
    id: 'atlas',
    instructions: 'You are Atlas, the household’s own agent.\nUnderstand the assignment first.',
    workSessionRules: 'Work in small steps and run the real check.',
  },
  conversation: {
    // Exactly the shape `examples/blueprints/manolo/manifest.json` produces: tools omitted (the documented default set),
    // no profile, and a CONVERSATION.md whose size is in the payload.
    id: 'conversation',
    role: 'conversation',
    description: 'Main conversation context. Never a delegation target.',
    tools: null,
    files: [{ path: 'CONVERSATION.md', bytes: 247 }],
  },
  blueprints: [
    {
      id: 'general',
      role: 'task',
      description: 'Generic pod Task for short, self-contained assignments.',
      profile: { id: 'standard', model: 'vendor/harbor-2', thinkingLevel: 'medium' },
      tools: ['read', 'bash', 'report_progress', 'post_inbox', 'finish'],
      files: [{ path: 'IDENTITY.md', bytes: 1842 }, { path: 'AGENTS.md', bytes: 2914 }],
      globalContext: true,
    },
    {
      id: 'repo-maintainer',
      role: 'task',
      description: 'Repository work: read the checkout, change it, hand off a branch.',
      profile: { id: 'standard', model: 'vendor/harbor-2', thinkingLevel: 'medium' },
      tools: ['read', 'write', 'bash', 'report_progress', 'post_inbox', 'finish'],
      files: [{ path: 'REPO.md', bytes: 3410 }],
      repository: { name: 'sample-repo', base: 'main' },
    },
    // A legacy text Blueprint: `null` tools is the worker's default set, never an empty list.
    { id: 'legacy-notes', role: 'task', description: 'Legacy text Blueprint: the worker’s default tools.', tools: null, files: [] },
    // The detail was cut for the 8 KiB budget: `tools` is absent, and the row must not claim any field is empty.
    { id: 'audit-report', role: 'task', description: 'Long read-only audit that reviews a weekly report.' },
  ],
  profiles: [
    { id: 'standard', description: 'Default', model: 'vendor/harbor-2', thinkingLevel: 'medium' },
    { id: 'chat-standard', description: 'Conversation profile', model: 'vendor/harbor-2' },
  ],
  tools: [
    { name: 'read', description: 'Read a file', source: 'builtin' },
    { name: 'bash', description: 'Run a command', source: 'builtin' },
    { name: 'http_fetch', description: 'Fetch a URL', source: 'mcp:notes' },
  ],
  skills: [
    { name: 'release-checklist', description: 'Steps before a release.', path: '.agents/skills/release-checklist/SKILL.md', source: 'workspace' },
    { name: 'house-style', description: 'Tone and formatting.', path: '.agents/skills/house-style/SKILL.md', source: 'global', manual: true },
  ],
  agentsFiles: [{ path: 'AGENTS.md', bytes: 2914 }],
};

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function body(req) {
  let text = '';
  for await (const chunk of req) text += chunk;
  return text === '' ? undefined : JSON.parse(text);
}

// The worker behind the relay: the real Global context store on a temporary directory, and the synthetic inventory. Every
// other route is a 404 so an accidental dependency on one is a failure rather than a coincidence.
function fixtureWorker(global) {
  return async (req, res) => {
    if (req.url === '/v1/capabilities') return json(res, 200, CAPABILITIES);
    if (req.url === '/v1/global-context') {
      if (req.method === 'GET') return json(res, 200, global.view());
      if (req.method === 'PUT') {
        try { return json(res, 200, global.save(await body(req))); }
        catch (error) { return json(res, error.statusCode ?? 503, { error: error.message }); }
      }
    }
    if (req.url === '/v1/global-context/rollback' && req.method === 'POST') {
      try { return json(res, 200, global.rollback(await body(req))); }
      catch (error) { return json(res, error.statusCode ?? 503, { error: error.message }); }
    }
    return json(res, 404, { error: 'not found' });
  };
}

const READ_PANEL = `(() => {
  const panel = document.querySelector('[data-testid="capabilities-panel"]');
  if (!panel) return JSON.stringify({ loaded: false });
  const rows = [...panel.querySelectorAll('details[data-testid^="capability-row-"]')];
  const text = (node) => (node ? node.textContent.replace(/\\s+/g, ' ').trim() : '');
  return JSON.stringify({
    loaded: true,
    rows: rows.map((row) => ({
      id: row.dataset.testid.replace('capability-row-', ''),
      open: row.open,
      summary: text(row.querySelector('summary')),
      summaryTabIndex: row.querySelector('summary').tabIndex,
      provenance: [...row.querySelectorAll('summary [data-provenance]')].map(text),
      body: text(row.querySelector(':scope > div')),
    })),
    legend: [...panel.querySelectorAll('[aria-label="Provenance key"] [data-provenance]')].map((node) => node.dataset.provenance),
    keyItems: [...panel.querySelectorAll('[data-testid="capability-provenance-key"] li')].map(text),
    conversationMissing: Boolean(panel.querySelector('[data-testid="capability-conversation-missing"]')),
    tasksEmpty: Boolean(panel.querySelector('[data-testid="capability-tasks-empty"]')),
    workerWide: [...panel.querySelectorAll('details[data-testid^="worker-wide-"]')].map((row) => ({
      id: row.dataset.testid.replace('worker-wide-', ''),
      summary: text(row.querySelector('summary')),
      body: text(row.querySelector(':scope > div')),
    })),
    global: {
      status: text(panel.querySelector('[data-testid="global-context-status"]')),
      note: text(panel.querySelector('[data-testid="global-context"]')),
      saveDisabled: panel.querySelector('[data-testid="global-context-save"]')?.disabled ?? null,
      undoDisabled: panel.querySelector('[data-testid="global-context-undo"]')?.disabled ?? null,
      text: panel.querySelector('[data-testid="global-context-text"]')?.value ?? null,
    },
    // What a horizontal overflow would show up as. The document itself never scrolls - the shell is a grid whose
    // .workspace-view is the one scroller - so the element measured is that scroller, and an offender list says which
    // child grew past it.
    width: (() => {
      const view = document.querySelector('.workspace-view[data-view="capabilities"]');
      const panel = view ? view.getBoundingClientRect() : null;
      const offenders = view ? [...view.querySelectorAll('*')]
        .map((node) => ({ tag: node.tagName.toLowerCase(), testid: node.dataset.testid ?? null, right: Math.round(node.getBoundingClientRect().right) }))
        .filter((node) => node.right > panel.right + 1)
        .slice(0, 8) : [];
      return {
        scroll: document.documentElement.scrollWidth, inner: window.innerWidth,
        view: view ? { scroll: view.scrollWidth, client: view.clientWidth } : null,
        offenders,
      };
    })(),
    overflows: rows
      .map((row) => {
        const summary = row.querySelector('summary').getBoundingClientRect();
        return { id: row.dataset.testid.replace('capability-row-', ''), right: Math.round(summary.right) };
      }),
  });
})()`;

// Wait for one page condition before acting on the DOM the shell has not drawn yet.
async function until(run, expression, label, tries = 200) {
  for (let attempt = 0; attempt < tries; attempt += 1) {
    if (await run(`Boolean(${expression})`).catch(() => false)) return;
    await sleep(50);
  }
  assert.fail(`the page never reached ${label}`);
}

async function read(run) {
  return JSON.parse(await run(READ_PANEL));
}

async function waitFor(run, check, label, tries = 200) {
  let last;
  for (let attempt = 0; attempt < tries; attempt += 1) {
    try {
      last = await read(run);
      if (check(last)) return last;
    } catch (error) {
      last = { error: error.message.split('\n')[0] };
    }
    await sleep(50);
  }
  assert.fail(`the page never reached ${label}; last state: ${JSON.stringify(last).slice(0, 2000)}`);
}

// Open a tab of the shell. The export is a static page, so the tab is in the DOM before the code that answers a press on it
// has run, and a press dispatched inside that window is dropped by the browser: the tab keeps `aria-selected="false"` and no
// panel renders. `[data-testid="next-workspace-ready"]` is written by an effect after the shell's own session read, which
// cannot happen before hydration attached the handlers; every other built-export test waits for it before pressing
// anything, and this is the same wait - not a retry of the press and not a longer one.
async function openTab(run, id) {
  await until(run, `Boolean(document.querySelector('[data-testid="next-workspace-ready"]'))`, 'the interactive workspace shell');
  await run(`document.querySelector('#${id}-tab').click()`);
}

// A real key press, dispatched to the focused element by the browser rather than simulated in page script.
async function press(command, key) {
  const codes = { Enter: 13, ' ': 32, Tab: 9 };
  const code = key === ' ' ? 'Space' : key;
  await command('Input.dispatchKeyEvent', {
    type: 'keyDown', key, code, windowsVirtualKeyCode: codes[key], nativeVirtualKeyCode: codes[key],
    // Chrome only activates a summary for a key event that carries its character: Enter sends CR, Space a space.
    text: key === 'Enter' ? '\r' : ' ',
  });
  await command('Input.dispatchKeyEvent', {
    type: 'keyUp', key, code, windowsVirtualKeyCode: codes[key], nativeVirtualKeyCode: codes[key],
  });
}

async function focusSummary(run, id) {
  const focused = await run(`(() => {
    const row = document.querySelector('details[data-testid="capability-row-${id}"]');
    const summary = row ? row.querySelector('summary') : null;
    if (!summary) return 'missing';
    summary.focus();
    return document.activeElement === summary ? 'focused' : 'not-focused';
  })()`);
  assert.equal(focused, 'focused', `the ${id} summary takes focus`);
}

test('the built inventory lists every Blueprint, expands by keyboard and never overflows narrow', {
  timeout: 300_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'manolo-capabilities-evidence-'));
  t.after(() => rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const global = openGlobalContext(dataDir);
  // A real saved revision with a previous one, so the editor has something to restore.
  const revisionAtLoad = global.save({ revision: null, files: { 'AGENTS.md': '# Shared guidance\nRead a repository’s AGENTS.md before changing it.\n' } }).revision;

  const { base } = await startNextRelay(t, {
    mode: 'local',
    relayEnv: { MANOLO_DEMO: '1', MANOLO_NEXT_WORKSPACE_DIR: builtDir },
    worker: fixtureWorker(global),
  });

  const { command, run } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: basic });
  await command('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await command('Page.navigate', { url: `${base}/` });
  await openTab(run, 'capabilities');

  // ---- The list: one row per Blueprint, conversation first, then the Task catalog.
  const wide = await waitFor(run, (seen) => seen.loaded && seen.rows.length === 5, 'the Blueprint inventory');
  assert.deepEqual(wide.rows.map((row) => row.id), ['conversation', 'general', 'repo-maintainer', 'legacy-notes', 'audit-report']);
  assert.equal(wide.conversationMissing, false);
  assert.equal(wide.tasksEmpty, false);
  // Collapsed rows are closed, focusable through the one summary each, and state only compact identity.
  assert.ok(wide.rows.every((row) => row.open === false), 'every row starts collapsed');
  assert.ok(wide.rows.every((row) => row.summaryTabIndex >= 0), 'each summary is a focus stop');
  assert.match(wide.rows[0].summary, /conversation/);
  assert.match(wide.rows[0].summary, /no profile/);
  // Tools omitted on a Conversation Blueprint is its documented default set, worded exactly like a legacy row's state and
  // never as an empty list.
  assert.match(wide.rows[0].summary, /worker default tools/);
  assert.match(wide.rows[1].summary, /profile standard/);
  assert.match(wide.rows[1].summary, /5 tools/);
  assert.match(wide.rows[1].summary, /git context|global context/);
  assert.match(wide.rows[2].summary, /repo sample-repo/);
  // The two states that are not an empty list are not worded as one.
  assert.match(wide.rows[3].summary, /worker default tools/);
  assert.match(wide.rows[4].summary, /configuration omitted/);
  assert.doesNotMatch(wide.rows[0].summary, /no tools/i);
  assert.doesNotMatch(wide.rows[3].summary, /no tools/i);
  assert.doesNotMatch(wide.rows[4].summary, /no tools/i);

  // ---- The provenance key: four labels, and what the view cannot prove.
  assert.deepEqual(wide.legend, ['configured', 'resolved', 'unlisted', 'omitted']);
  // The key explains all four labels, then what the view cannot prove at all.
  for (const label of ['configured', 'resolved here', 'not listed', 'omitted']) {
    assert.ok(wide.keyItems.some((line) => line.startsWith(label)), label);
  }
  assert.ok(wide.keyItems.some((line) => /Skills are worker-wide/.test(line)));
  assert.ok(wide.keyItems.some((line) => /instruction text/.test(line)));

  // ---- Worker-wide inventory: one disclosure group per list, never inside a Blueprint row.
  assert.deepEqual(wide.workerWide.map((group) => group.id), ['tools', 'profiles', 'skills', 'agentsFiles', 'instructions']);
  assert.match(wide.workerWide[0].summary, /installed on this worker/);
  assert.match(wide.workerWide[0].summary, /3 listed/);
  assert.match(wide.workerWide[2].summary, /discovered/);
  assert.match(wide.workerWide[4].summary, /worker configuration/);
  // The runtime's work-session rules are shown beside the operator's instructions: they are part of what every turn starts
  // from, and the redesign must not drop them silently.
  await run(`document.querySelector('details[data-testid="worker-wide-instructions"]').open = true`);
  const prompts = await waitFor(run, (seen) => /Work session rules/.test(seen.workerWide[4].body), 'the worker prompt texts');
  assert.match(prompts.workerWide[4].body, /You are Atlas/);
  assert.match(prompts.workerWide[4].body, /Work in small steps and run the real check/);
  await run(`document.querySelector('details[data-testid="worker-wide-instructions"]').open = false`);

  // ---- Disclosure open/close through the keyboard, on the same native summary.
  await focusSummary(run, 'general');
  await press(command, 'Enter');
  // The row's Global context and skills copy depend on the revision this screen has read: wait for that read to have
  // answered, so the assertions below are about the known-revision state and not a race with the second GET.
  let opened = await waitFor(
    run,
    (seen) => seen.rows[1].open && seen.rows[1].body.includes(revisionAtLoad.slice(0, 8)),
    'the general row opened with Enter, with the active Global context revision known',
  );
  assert.match(opened.rows[1].body, /Profile & model/);
  assert.match(opened.rows[1].body, /vendor\/harbor-2/);
  assert.match(opened.rows[1].body, /resolved here/);
  assert.match(opened.rows[1].body, /IDENTITY\.md/);
  assert.match(opened.rows[1].body, /Opted in/);
  assert.match(opened.rows[1].body, /Skills are worker-wide, not a membership of this row/);
  // Skills copy states eligibility from the three provable inputs, and never promises a built section or a skill.
  assert.match(opened.rows[1].body, /eligible for a skill section/);
  assert.match(opened.rows[1].body, /read is in its declared tool list/);
  assert.doesNotMatch(opened.rows[1].body, /appends a skill section built|wins a name collision/);
  // The returned list is not the Task's offered set, and the row never turns an empty list into ineligibility.
  assert.match(opened.rows[1].body, /offered set is not listed/);
  assert.doesNotMatch(opened.rows[1].body, /No skill can be offered/);
  assert.match(opened.rows[1].body, /Not shown for this Blueprint/);
  // The chevron is drawn from the open state, so the expanded row is visibly open and not only semantically so.
  await sleep(250);
  const chevron = await run(`(() => {
    const row = document.querySelector('details[data-testid="capability-row-general"]');
    const svg = row.querySelector('summary svg');
    const style = getComputedStyle(svg);
    return JSON.stringify({ rotate: style.rotate, transform: style.transform });
  })()`);
  // Tailwind v4 sets the `rotate` property, not `transform`: the chevron turns only while its own `details` is open.
  assert.equal(JSON.parse(chevron).rotate, '90deg', 'the open row rotates its chevron');
  // The conversation row is prompt context: no opt-in claim, and no instruction text.
  await focusSummary(run, 'conversation');
  await press(command, ' ');
  opened = await waitFor(run, (seen) => seen.rows[0].open, 'the conversation row opened with Space');
  assert.match(opened.rows[0].body, /Not applicable: only Task Blueprints can opt in/);
  assert.match(opened.rows[0].body, /No profile — the worker default applies/);
  // The real sample bundle's conversation row carries CONVERSATION.md: a conversation that leaves tools unset is not the
  // legacy text format, so its instruction file is listed instead of hidden behind "Nothing is listed here".
  assert.match(opened.rows[0].body, /CONVERSATION\.md/);
  assert.match(opened.rows[0].body, /247 B/);
  assert.match(opened.rows[0].body, /documented default/);
  assert.doesNotMatch(opened.rows[0].body, /legacy/i);
  assert.doesNotMatch(opened.rows[0].body, /Nothing is listed here/);
  assert.doesNotMatch(opened.rows[0].body, /You are Atlas|household/);
  // A legacy row says its tool set cannot be enumerated, and its omitted sibling says nothing is claimed.
  await focusSummary(run, 'legacy-notes');
  await press(command, 'Enter');
  opened = await waitFor(run, (seen) => seen.rows[3].open, 'the legacy row opened');
  assert.match(opened.rows[3].body, /cannot enumerate it/);
  assert.match(opened.rows[3].body, /not the same as no instructions/);
  await focusSummary(run, 'audit-report');
  await press(command, 'Enter');
  opened = await waitFor(run, (seen) => seen.rows[4].open, 'the omitted row opened');
  assert.match(opened.rows[4].body, /Configuration omitted/);
  assert.match(opened.rows[4].body, /Nothing here means/);
  // Pressing again closes it: the same one control both ways.
  await press(command, 'Enter');
  opened = await waitFor(run, (seen) => !seen.rows[4].open, 'the omitted row closed with Enter');
  assert.equal(opened.rows[4].open, false);

  // ---- Tab reaches the row summaries, so the whole list is operable without a pointer.
  await run(`document.querySelector('[data-testid="capabilities-refresh"]').focus()`);
  let reached = false;
  for (let index = 0; index < 40 && !reached; index += 1) {
    await press(command, 'Tab');
    reached = await run(`(() => {
      const active = document.activeElement;
      const row = active && active.closest('details[data-testid^="capability-row-"]');
      return Boolean(row && row.querySelector('summary') === active);
    })()`);
  }
  assert.equal(reached, true, 'Tab reaches a Blueprint row summary');

  // ---- Narrow width: same list, no horizontal overflow, metadata under the id.
  await command('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  const narrow = await waitFor(run, (seen) => seen.width.inner === 390, 'the 390 px viewport');
  // The document itself never scrolls: the shell is a grid and `.workspace-view` is the one scroller. Measuring
  // documentElement.scrollWidth would pass while the real scroller was wide of the viewport, so this asserts the element
  // that actually scrolls and names what grew past it.
  assert.ok(narrow.width.view, 'the capabilities view scroller is on the page');
  assert.equal(narrow.width.view.scroll <= narrow.width.view.client, true,
    `no horizontal overflow inside .workspace-view at 390 px (scrollWidth ${narrow.width.view.scroll}, clientWidth ${narrow.width.view.client}, offenders ${JSON.stringify(narrow.width.offenders)})`);
  for (const row of narrow.overflows) assert.ok(row.right <= 390, `the ${row.id} summary stays inside 390 px (right ${row.right})`);
  const stacked = await run(`(() => {
    const row = document.querySelector('details[data-testid="capability-row-general"]');
    const summary = row.querySelector('summary');
    const id = summary.firstElementChild.nextElementSibling.getBoundingClientRect();
    const meta = summary.querySelector(':scope > span.flex-wrap').getBoundingClientRect();
    return JSON.stringify({ metaBelowId: meta.top >= id.bottom - 2, metaLeft: Math.round(meta.left), idLeft: Math.round(id.left) });
  })()`);
  assert.equal(JSON.parse(stacked).metaBelowId, true, 'the meta pair moves under the id at 390 px');

  // The key evidence, captured rather than described: the built page at both widths.
  for (const [name, metrics] of [['wide', { width: 1280, height: 1600, mobile: false }], ['narrow', { width: 390, height: 1400, mobile: true }]]) {
    await command('Emulation.setDeviceMetricsOverride', { ...metrics, deviceScaleFactor: 1 });
    await sleep(150);
    const shot = await command('Page.captureScreenshot', { format: 'png' });
    t.diagnostic(`screenshot ${name}: ${Buffer.from(shot.data, 'base64').length} bytes`);
    assert.ok(Buffer.from(shot.data, 'base64').length > 10_000, `the ${name} screenshot has content`);
  }
  // The inventory is read-only: nothing the page did in this run wrote the bundle.
  assert.equal(global.view().revision, revisionAtLoad);
});

test('the Global context editor still saves, restores, discards and reports a conflict', {
  timeout: 300_000,
  skip: !builtDir && 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export',
}, async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'manolo-capabilities-global-'));
  t.after(() => rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const global = openGlobalContext(dataDir);
  const saved = global.save({ revision: null, files: { 'AGENTS.md': '# Shared guidance\nPrefer small commits.\n' } });

  const { base } = await startNextRelay(t, {
    mode: 'local',
    relayEnv: { MANOLO_DEMO: '1', MANOLO_NEXT_WORKSPACE_DIR: builtDir },
    worker: fixtureWorker(global),
  });

  const { command, run } = await workspaceChromium(t);
  await command('Network.setExtraHTTPHeaders', { headers: basic });
  await command('Page.navigate', { url: `${base}/` });
  await openTab(run, 'capabilities');
  const shown = await waitFor(run, (seen) => seen.loaded && seen.global.text !== null, 'the Global context editor');
  assert.match(shown.global.note, new RegExp(`Revision ${saved.revision}`));
  assert.equal(shown.global.saveDisabled, true, 'nothing to save until the draft changes');
  assert.equal(shown.global.undoDisabled, false, 'the previous revision can be restored');

  const edit = async (text) => {
    await run(`(() => {
      const area = document.querySelector('[data-testid="global-context-text"]');
      const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setValue.call(area, ${JSON.stringify(text)});
      area.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
  };

  // ---- Discard: a draft is thrown away and nothing is written.
  await edit('# Shared guidance\nAn edit that is discarded.\n');
  let state = await waitFor(run, (seen) => seen.global.saveDisabled === false, 'the draft to arm Save');
  assert.equal(state.global.undoDisabled, true, 'a dirty draft cannot be rolled back over');
  await run(`document.querySelector('[data-testid="global-context-discard"]').click()`);
  await run(`[...document.querySelectorAll('button')].find((node) => node.textContent.trim() === 'Discard changes').click()`);
  state = await waitFor(run, (seen) => seen.global.status.includes('discarded'), 'the discard confirmation');
  assert.match(state.global.status, /Unsaved changes discarded/);
  assert.equal(state.global.saveDisabled, true);
  assert.equal(global.view().revision, saved.revision, 'a discarded draft never reached the worker');

  // ---- Save: the editor writes the draft and the page shows the new revision.
  await edit('# Shared guidance\nPrefer small commits.\nNever publish a secret.\n');
  await waitFor(run, (seen) => seen.global.saveDisabled === false, 'the draft to arm Save again');
  await run(`document.querySelector('[data-testid="global-context-save"]').click()`);
  state = await waitFor(run, (seen) => /Global context saved/.test(seen.global.status), 'the save confirmation');
  const afterSave = global.view();
  assert.notEqual(afterSave.revision, saved.revision, 'the save published a new revision');
  assert.equal(afterSave.previous, saved.revision, 'the previous revision is the one that was active');
  assert.match(afterSave.files['AGENTS.md'], /Never publish a secret/);
  assert.match(state.global.note, new RegExp(`Revision ${afterSave.revision}`));
  // The inventory is still rendered beside it: saving does not refresh it away, and it never writes it.
  assert.equal(state.rows.length, 5);

  // ---- Conflict: a concurrent revision makes this page's save stale, and the draft survives.
  global.save({ revision: afterSave.revision, files: { 'AGENTS.md': '# Concurrent edit\n' } });
  await edit('# Shared guidance\nA draft based on the stale revision.\n');
  await waitFor(run, (seen) => seen.global.saveDisabled === false, 'the stale draft to arm Save');
  await run(`document.querySelector('[data-testid="global-context-save"]').click()`);
  state = await waitFor(run, (seen) => /Copy your unsaved edits|Copy your edit/.test(seen.global.status), 'the conflict message');
  assert.match(state.global.status, /Copy your unsaved edits/);
  assert.equal(global.view().files['AGENTS.md'].includes('A draft based on the stale revision'), false,
    'a stale save changed nothing on the worker');
  assert.match(state.global.text, /A draft based on the stale revision/, 'the draft is still in the editor');

  // ---- Restore: the previous revision comes back through its own route. The conflict left this page on the revision it
  // loaded, so it reloads that state first - exactly the recovery the stale-save message tells the owner to perform.
  await run(`document.querySelector('[data-testid="global-context-discard"]').click()`);
  await run(`[...document.querySelectorAll('button')].find((node) => node.textContent.trim() === 'Discard changes').click()`);
  await waitFor(run, (seen) => seen.global.status.includes('discarded'), 'the discard of the stale draft');
  await run(`document.querySelector('[data-testid="capabilities-refresh"]').click()`);
  await waitFor(run, (seen) => seen.global.note.includes(global.view().revision), 'the concurrent revision after a refresh');
  await run(`document.querySelector('[data-testid="global-context-undo"]').click()`);
  state = await waitFor(run, (seen) => /Previous revision restored/.test(seen.global.status), 'the restore confirmation');
  assert.equal(global.view().revision, afterSave.revision, 'restore moved the active revision back');
  assert.match(state.global.note, new RegExp(`Revision ${afterSave.revision}`));

  // ---- Access is the relay's, unchanged: the same route without the owner's credentials is refused.
  assert.equal((await fetch(`${base}/api/global-context`)).status, 401);
  assert.equal((await fetch(`${base}/api/capabilities`)).status, 401);
  assert.equal((await fetch(`${base}/api/global-context`, { headers: basic })).status, 200);
  assert.equal((await fetch(`${base}/api/capabilities`, { headers: basic })).status, 200);
});
