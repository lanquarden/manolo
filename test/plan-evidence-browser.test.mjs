// Opt-in browser proof for the generated #97 pilot snapshot, and the one surface that may show it.
//
// The snapshot is an artifact on disk (`MANOLO_PLAN_EVIDENCE_FILE`), produced outside this repository by the pilot run. This
// test does not regenerate it and does not paraphrase it: it reads the exact bytes, seeds them as a Task report through the
// ledger's own `park`, answers that report so it is a *record* and not an actionable approval, and then asserts what the
// shipped owner workspace draws for the owner and what it withholds from an unrelated principal.
//
// The report travels the surface it must travel: the item's bounded Markdown body (`src/inbox-body.mjs`) read over the
// delegated route (`/api/agent-workspace/v2/inbox/<taskId>/body`) and drawn by the shipped Next reader. Nothing here adds a
// route, a field, a renderer or a pilot-specific code path; a snapshot this surface cannot carry is a failure of the test's
// premise, stated as one.
//
// Both prerequisites are opt-in and independent of the suite's own guards:
//   MANOLO_NEXT_WORKSPACE_DIR=/path/to/web/out        the built workspace, as every browser test here needs
//   MANOLO_PLAN_EVIDENCE_FILE=/path/to/snapshot.md    the generated snapshot to prove
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { workspaceChromium } from '../fixtures/workspace-chromium.mjs';
import { AGENT, PASSWORD, PRIMARY_TOKEN, basic, builtDir, launchWorker, scopeOf, startRelay } from '../fixtures/workspace-freshness.mjs';
import { MAX_INBOX_BODY_BYTES } from '../src/inbox-body.mjs';
import { openTaskStore } from '../src/task-store.mjs';

const WIDE = { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false };
const T0 = 1_700_000_000_000;
const OTHER_PASSWORD = 'o'.repeat(32);
const evidenceFile = process.env.MANOLO_PLAN_EVIDENCE_FILE;

// The plan the snapshot must be about: one step per key, so a report that names three of five implementations (or four of five
// reviews) is refused here rather than passing as "about #97".
const PLAN_KEYS = [
  ...Array.from({ length: 5 }, (_, index) => `impl-${index + 1}`),
  ...Array.from({ length: 5 }, (_, index) => `review-${index + 1}`),
  'integration',
];
// The verdict that must appear literally: a snapshot whose only unaccepted review was softened to "changes requested" is not
// evidence of the gate this pilot is about.
const REQUIRED_VERDICT = 'no_go';
// Nothing a private workspace, a planted credential or a header value would put in an owner-facing artifact.
const PRIVATE_MARKERS = [/PRIVATE-/, /\/home\//, /\/Users\//, /(?:^|[^A-Za-z0-9])sk-[A-Za-z0-9]/, /Bearer\s/];
const FULL_COMMIT = /\b[0-9a-f]{40}\b/g;
// Any hex run a reader could mistake for a commit. The ledger's ids are 32 hex, a review binds 40 and a digest is 64, so a run
// of any other length is a truncation somebody would have to resolve by hand.
const HEX_RUN = /\b[0-9a-f]{7,}\b/g;
const HEX_LENGTHS = new Set([32, 40, 64]);

const normalise = text => text.replace(/\r\n?/g, '\n').trim();

// What the snapshot claims, read off the snapshot itself: the keys it names, the commits it cites, and the private material it
// must not carry. The DOM assertions later compare against exactly these values, so the browser is checked against the file
// rather than against a second copy of its content.
function readSnapshot(text) {
  for (const key of PLAN_KEYS) assert.ok(text.includes(key), `the snapshot must name ${key}`);
  assert.ok(text.includes(REQUIRED_VERDICT), `the snapshot must name the ${REQUIRED_VERDICT} verdict literally`);

  const commits = [...new Set(text.match(FULL_COMMIT) ?? [])];
  assert.ok(commits.length >= 1, 'the snapshot must cite at least one commit as the full 40 hex it reviewed');

  // Every hex run is a value somebody will act on, so every one is full length: the ledger's own 32-hex id, the 40 hex a review
  // binds, or a 64-hex digest. A 7- or 12-character sha in a snapshot is a branch tip or an abbreviation, and a review binds an
  // exact commit.
  for (const match of text.matchAll(HEX_RUN)) {
    assert.ok(
      HEX_LENGTHS.has(match[0].length),
      `the snapshot cites a ${match[0].length}-hex value (${match[0]}); a reviewed commit is the full 40 hex`,
    );
  }
  for (const marker of PRIVATE_MARKERS) {
    assert.doesNotMatch(text, marker, `the snapshot must carry no private marker (${marker})`);
  }
  return { commits };
}

// One Task, one report, answered. The report's body is the exact snapshot; answering it is what makes the row a resolved
// record rather than an open approval the owner could act on.
function seed(dir, markdown) {
  const store = openTaskStore(new DatabaseSync(join(dir, 'harness.sqlite')));
  const scope = scopeOf('owner');
  const task = store.create({
    owner: 'owner',
    agent: AGENT,
    scope,
    originTurnId: 'turn-plan-evidence',
    input: 'Read the #97 pilot snapshot',
    title: '#97 pilot benchmark',
    finishRequired: false,
    key: 'seed-plan-evidence',
    now: T0,
  });
  const claimed = store.claim(T0 + 1);
  assert.equal(claimed.id, task.id);
  store.recordAdmission({
    taskId: task.id,
    executionId: claimed.execution_id,
    submissionId: 'submission-plan-evidence',
    now: T0 + 2,
  });
  const parked = store.park({
    taskId: task.id,
    executionId: claimed.execution_id,
    submissionId: 'submission-plan-evidence',
    kind: 'report',
    title: '#97 pilot benchmark snapshot',
    body: markdown,
    key: 'park-plan-evidence',
    now: T0 + 10,
    author: AGENT,
  });
  // A plain answer, no choiceId: the row is resolved with nothing to approve, and no typed offer exists to re-answer.
  const receipt = store.respond(scope, parked.itemId, 'Read. No decision taken here.', T0 + 20);
  const status = store.db.prepare('SELECT status FROM task_inbox_items WHERE id=?').get(parked.itemId)?.status;
  store.db.close();
  assert.equal(status, 'answered', 'the seeded report must be resolved before the browser reads it');
  return { taskId: task.id, itemId: parked.itemId, receiptId: receipt.receiptId };
}

const otherBasic = { authorization: `Basic ${Buffer.from(`other:${OTHER_PASSWORD}`).toString('base64')}` };

test(
  'the generated #97 pilot snapshot renders as a read-only report for its owner, and is absent for an unrelated principal',
  {
    timeout: 240_000,
    skip: !builtDir
      ? 'opt-in: set MANOLO_NEXT_WORKSPACE_DIR to a built web/out export'
      : !evidenceFile
        ? 'opt-in: set MANOLO_PLAN_EVIDENCE_FILE to the generated #97 pilot snapshot'
        : false,
  },
  async (t) => {
    const path = resolve(evidenceFile);
    const snapshot = normalise(await readFile(path, 'utf8'));
    assert.ok(snapshot.length > 0, 'the snapshot file must not be empty');
    assert.ok(
      Buffer.byteLength(snapshot, 'utf8') <= MAX_INBOX_BODY_BYTES,
      `the snapshot is ${Buffer.byteLength(snapshot, 'utf8')} bytes; an Inbox body carries ${MAX_INBOX_BODY_BYTES}`,
    );
    const { commits } = readSnapshot(snapshot);

    const dir = await mkdtemp(join(tmpdir(), 'manolo-plan-evidence-'));
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    const primaryDir = join(dir, 'primary');
    const secondaryDir = join(dir, 'secondary');
    await mkdir(primaryDir, { recursive: true });
    await mkdir(secondaryDir, { recursive: true });
    const seeded = seed(primaryDir, snapshot);

    const worker = launchWorker(t, primaryDir, { owners: ['owner'] });
    // A second principal on its own worker: the relay rule is one owner per agent, so "somebody else" is a real second agent
    // with its own ledger, and its Inbox is asked the same question the owner's was.
    const stranger = launchWorker(t, secondaryDir, { agent: 'secondary', token: 's'.repeat(32), owners: ['other'] });
    const relay = await startRelay(t, {
      agents: { primary: await worker.url(), secondary: await stranger.url() },
      owners: {
        owner: { agent: 'primary', passwordEnv: 'OWNER_PASSWORD' },
        other: { agent: 'secondary', passwordEnv: 'OTHER_PASSWORD' },
      },
      tokens: { primary: PRIMARY_TOKEN, secondary: 's'.repeat(32) },
      passwords: { OWNER_PASSWORD: PASSWORD, OTHER_PASSWORD },
    });
    const { base } = relay;
    const bodyPath = `${base}/api/agent-workspace/v2/inbox/${seeded.taskId}/body?item=${seeded.itemId}`;

    const { command, run } = await workspaceChromium(t);
    // A drawing failure is not a slow read. The Inbox renderer is the vendored markdown-it, so a source it cannot parse throws
    // in the page and the workspace replaces itself with its error page: without this, that reads as "the row never opened"
    // twenty seconds later, which names nothing an owner could act on. The recorder is installed in the page before the first
    // read lands and only ever *reports*: it turns a timeout into the exception the browser actually raised.
    const watchPageErrors = () => run(`(() => {
      window.__planEvidenceErrors = [];
      addEventListener('error', event => window.__planEvidenceErrors.push(String(event.error?.stack || event.message || 'error')));
      addEventListener('unhandledrejection', event => window.__planEvidenceErrors.push('rejection: ' + String(event.reason?.stack || event.reason)));
      return true;
    })()`);
    const wait = async (js, label, attempts = 400) => {
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        if (await run(js)) return;
        await sleep(50);
      }
      const raised = await run('(window.__planEvidenceErrors ?? []).slice(0, 2).join(" | ")');
      assert.fail(raised ? `${label}: the page raised ${raised}` : label);
    };

    // 1. The owner reads the report: the resolved row opens, its body is drawn, and it is drawn as a record.
    await command('Network.setExtraHTTPHeaders', { headers: basic });
    await command('Emulation.setDeviceMetricsOverride', WIDE);
    const ownerRead = await fetch(bodyPath, { headers: basic });
    assert.equal(ownerRead.status, 200, "the owner's own delegated body read answers");
    const ownerPayload = await ownerRead.json();
    assert.equal(ownerPayload.body.markdown, snapshot, 'the stored body is the snapshot byte for byte');

    await command('Page.navigate', { url: `${base}/?inbox=task:${seeded.itemId}` });
    await watchPageErrors();
    await wait('Boolean(document.querySelector(\'[data-testid="next-workspace-ready"]\'))', 'the workspace did not load');
    await wait('Boolean(document.querySelector(\'#inbox-panel [data-reader-item]\'))', 'the resolved report did not open');
    await wait(
      'Boolean(document.querySelector(\'#inbox-panel [data-inbox-body], #inbox-panel [data-inbox-body-plain]\'))',
      'the report body was never drawn',
    );

    const report = await run(`(() => {
      const reader = document.querySelector('#inbox-panel [data-reader-item]');
      const body = document.querySelector('#inbox-panel [data-inbox-body], #inbox-panel [data-inbox-body-plain]');
      return {
        kind: reader?.dataset.kind ?? '',
        source: reader?.dataset.source ?? '',
        state: reader?.querySelector('[data-offer-state]')?.textContent ?? '',
        text: body?.textContent ?? '',
        opinion: body?.getAttribute('data-inbox-body-plain') === '' ? 'plain' : 'rendered',
        controls: reader?.querySelectorAll('form, textarea, [data-choice-group="true"], [data-decision-bar="true"]').length ?? 0,
        decisionBar: document.querySelectorAll('#inbox-panel [data-decision-bar="true"]').length,
        sentReview: document.querySelectorAll('#inbox-panel [data-review-sent]').length,
      };
    })()`);

    assert.equal(report.kind, 'report');
    assert.equal(report.source, 'task');
    assert.match(report.state, /Answered/);
    assert.equal(report.opinion, 'rendered', 'the pinned Markdown renderer, not the plain fallback, draws the body');
    for (const key of PLAN_KEYS) assert.ok(report.text.includes(key), `the drawn report must show ${key}`);
    assert.ok(report.text.includes(REQUIRED_VERDICT), `the drawn report must show the ${REQUIRED_VERDICT} verdict`);
    for (const commit of commits) assert.ok(report.text.includes(commit), `the drawn report must show the full commit ${commit}`);
    for (const marker of PRIVATE_MARKERS) {
      assert.doesNotMatch(report.text, marker, `the drawn report must carry no private marker (${marker})`);
    }
    // Read-only is a property of the drawn row, not a promise: a resolved report has no decision bar, no form and no choice
    // group, so nothing in this artifact can be approved, declined or re-sent from it.
    assert.equal(report.controls, 0, 'a resolved report draws no action control');
    assert.equal(report.decisionBar, 0, 'a resolved report has no decision bar');
    // A closed report is read, not reviewed: the review rail and its send affordance are drawn only while there is a decision
    // to send, so the absence of a sent-review block is the same statement as the absence of the decision bar.
    assert.equal(report.sentReview, 0, 'a resolved report draws no sendable review');

    // 2. Nobody else reads it. The same hosted URL, the same item id, a signed-in principal that is not the owner.
    const strangerRead = await fetch(bodyPath, { headers: otherBasic });
    assert.equal(strangerRead.status, 404, "another principal's body read is refused, and indistinguishably from a missing item");

    await command('Network.setExtraHTTPHeaders', { headers: otherBasic });
    await command('Page.navigate', { url: `${base}/?inbox=task:${seeded.itemId}` });
    await wait('Boolean(document.querySelector(\'[data-testid="next-workspace-ready"]\'))', 'the workspace did not load for the other principal');
    await wait('Boolean(document.querySelector(\'[data-inbox-missing]\'))', 'the other principal was not told the item is not in this Inbox');

    const strangerDom = await run(`(() => {
      const panel = document.querySelector('#inbox-panel')?.textContent ?? '';
      return {
        readers: document.querySelectorAll('#inbox-panel [data-reader-item]').length,
        bodies: document.querySelectorAll('#inbox-panel [data-inbox-body], #inbox-panel [data-inbox-body-plain]').length,
        panel,
      };
    })()`);
    assert.equal(strangerDom.readers, 0, "another principal's reader draws no row");
    assert.equal(strangerDom.bodies, 0, "another principal's reader draws no body");
    for (const key of [...PLAN_KEYS, REQUIRED_VERDICT, ...commits]) {
      assert.ok(!strangerDom.panel.includes(key), `another principal's Inbox must not show ${key}`);
    }
  },
);
