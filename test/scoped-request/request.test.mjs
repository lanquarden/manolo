import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { checkValue } from '@earendil-works/pi-roam/v1';
import { createFixture, limit } from './fixture.mjs';

const run = f => f.use(f.owner, f.request(f.owner, f.scope));

test('synthetic completion conforms to pinned Auditor metadata declarations only', async t => {
  // The unmanaged source expects the generated plugin namespace beside it.
  const dir = mkdtempSync(join(import.meta.dirname, '.contract-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  copyFileSync(new URL('../../assistant/kurowire/managed/auditor.ts', import.meta.url), join(dir, 'auditor.ts'));
  writeFileSync(join(dir, 'plugin.ts'), `import {plugin} from '@earendil-works/pi-roam/v1';
    export const kurowirePlugin = plugin('manolo.kurowire');`);
  const { AuditReceipt, InvestigationPage } = await import(pathToFileURL(join(dir, 'auditor.ts')).href);
  const { record, page } = createFixture().harness.sample();
  assert.equal(checkValue(AuditReceipt, record), undefined);
  assert.equal(checkValue(InvestigationPage, page), undefined);
  assert.notEqual(checkValue(AuditReceipt, { ...record, issued: 'invalid' }), undefined);
});

test('one explicit owner request, one scoped report, opaque current-owner evidence and content-free history', () => {
  const f = createFixture();
  const ticket = f.request(f.owner, f.scope);
  assert.ok(ticket);
  assert.equal(f.request(f.owner, f.scope), null);
  for (const fake of [null, { ...ticket }, ticket.id, { ...ticket, scope: f.scope }])
    assert.equal(f.use(f.owner, fake), null);
  assert.equal(f.use({}, ticket), null);
  const report = f.use(f.owner, ticket);
  assert.equal(f.use(f.owner, ticket), null);
  const [key] = report.evidence;
  assert.match(key, /^[a-f0-9-]{36}$/);
  assert.deepEqual(report, { status: 'observed', scanned: 3, failures: 1, gaps: false,
    evidence: [key], nextAction: 'review-evidence' });
  assert.equal(f.evidence({}, key), null);
  assert.equal(f.evidence(f.owner, key + '0'), null);
  const other = createFixture();
  assert.equal(other.evidence(other.owner, key), null);
  assert.deepEqual(f.evidence(f.owner, key), { kind: 'failure', at: 1_799_999_999_990 });
  assert.equal(f.history({}), null);
  const rows = f.history(f.owner);
  assert.deepEqual(rows, ['report', 'evidence'].map(action => ({ action, at: 1_800_000_000_003, request: ticket.id })));
  rows[0].action = 'forged';
  assert.deepEqual(f.history(f.owner).map(row => row.action), ['report', 'evidence', 'history']);
});

test('incomplete coverage never implies success or absence', () => {
  for (const failure of [true, false]) {
    const report = run(createFixture({ gaps: true, failure }));
    assert.equal(report.status, 'incomplete');
    assert.equal(report.gaps, true);
    assert.equal(report.nextAction, 'review-coverage');
    assert.equal(report.failures, Number(failure));
  }
  assert.equal(run(createFixture({ failure: false })).nextAction, 'no-action');
});

test('standing is off, exact, not a request, and cannot authorize a replay or survive revocation', () => {
  const f = createFixture();
  const ask = () => f.request(f.owner, f.scope, 'standing');
  assert.equal(ask(), null);
  assert.equal(f.approveStanding({}, f.scope), false);
  assert.equal(f.request({}, f.scope), null);
  for (const change of [{ operator: 'other' }, { agent: 'other' }, { source: 'other' }, { target: 'other' },
    { conversation: '2' }, { kinds: ['tool'] }, { content: {} }, { extended: true }, { readerApproval: {} }]) {
    const plan = { ...f.scope, ...change };
    assert.equal(f.approveStanding(f.owner, plan), false);
    assert.equal(f.request(f.owner, plan), null);
  }
  assert.equal(f.approveStanding(f.owner, f.scope), true);
  assert.equal(f.use(f.owner), null);
  const ticket = ask();
  assert.ok(f.use(f.owner, ticket));
  assert.equal(f.use(f.owner, ticket), null);
  const next = ask();
  assert.notEqual(next.id, ticket.id);
  assert.equal(f.revoke({}), false);
  assert.equal(f.revoke(f.owner), true);
  assert.equal(f.use(f.owner, next), null);
  assert.equal(ask(), null);
  assert.equal(f.approveStanding(f.owner, f.scope), false);
  assert.equal(f.history(f.owner), null);
});

for (const action of ['report', 'evidence', 'history']) {
  test(`${action}: deny stale scope, drift at final release and receipt failure`, () => {
    for (const mutate of [f => f.revoke(f.owner), f => f.harness.expire(),
      ...Object.keys(createFixture().harness.live).map(key => f => { f.harness.live[key] = null; })]) {
      for (const late of [false, true]) {
        const f = createFixture();
        const [key] = run(f).evidence;
        const ticket = f.request(f.owner, f.scope);
        if (late) f.harness.beforeRelease(() => mutate(f));
        else mutate(f);
        const result = action === 'report' ? f.use(f.owner, ticket) : action === 'evidence'
          ? f.evidence(f.owner, key) : f.history(f.owner);
        assert.equal(result, null);
        assert.equal(f.history(f.owner), null);
        assert.equal(f.evidence(f.owner, key), null);
      }
    }
    const f = createFixture();
    const [key] = run(f).evidence;
    const ticket = f.request(f.owner, f.scope);
    f.harness.failWrites();
    assert.equal(f.use(f.owner, ticket), null);
    assert.equal(f.evidence(f.owner, key), null);
    assert.equal(f.history(f.owner), null);
  });
}

test('tampered completion, owner, scope, page or final evidence cannot justify a read', () => {
  for (const change of [s => { s.owner = 'other'; }, s => { s.record.scope.operator = 'other'; },
    s => { s.record.revoked = true; }, s => { delete s.record.investigation.completed; },
    s => { s.page.more = true; }, s => { s.page.events[0].at++; }, s => { s.page.excerpt = 'invented'; }]) {
    const f = createFixture();
    const ticket = f.request(f.owner, f.scope);
    f.harness.beforeRelease(() => f.harness.corrupt(ticket.id, change));
    assert.equal(f.use(f.owner, ticket), null);
    assert.equal(f.use(f.owner, ticket), null);
    assert.equal(f.history(f.owner), null);
    assert.equal(f.request(f.owner, f.scope), null);
  }
  const f = createFixture();
  const ticket = f.request(f.owner, f.scope);
  const [key] = f.use(f.owner, ticket).evidence;
  f.harness.beforeRelease(() => f.harness.corrupt(ticket.id, s => { s.record.revoked = true; }));
  assert.equal(f.evidence(f.owner, key), null);
  assert.equal(f.history(f.owner), null);
});

test('capacity never evicts a receipt or releases unrecorded reads', () => {
  const f = createFixture();
  const [key] = run(f).evidence;
  for (let i = 1; i < limit; i++) assert.equal(f.history(f.owner).length, i);
  assert.equal(f.evidence(f.owner, key), null);
  assert.equal(f.request(f.owner, f.scope), null);
  assert.equal(f.history(f.owner), null);
  assert.equal(f.revoke(f.owner), true);
});
