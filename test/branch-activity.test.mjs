import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { defineEntry } from '@earendil-works/pi-durable';
import {
  createProvider, newParent, openHarness, publishBranch, quickBranch, revokeBranchTraceAccess,
} from '../pilots/fork/pilot.mjs';
import { BranchTrace, TaskExecution, branchActivity, openBranchTrace } from '../src/branch-trace.mjs';

test('branch activity pages real #102 publications, not turns, copied pointers, or ungranted forks', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'branch-activity-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const provider = createProvider();
  const harness = await openHarness(join(dir, 'pi.sqlite'), provider.provider);
  t.after(() => harness.close(context));
  const parent = await newParent(harness);
  const reader = 'a'.repeat(64);
  const redact = text => text.replaceAll('SECRET', '[redacted]');
  const read = (options = {}) => branchActivity(harness, parent, reader, redact, options);
  provider.answers.set('BRANCH:FIRST', 'SECRET exact answer');
  const { branch } = await quickBranch(harness, provider, parent, 'FIRST');
  assert.deepEqual(await read(), { branches: [] });
  const { traceEntryId: entryId } = await publishBranch(harness, {
    branchId: branch.branchId, outcomeRevision: 1, summary: 'SECRET summary', reader,
  });
  const other = await quickBranch(harness, provider, parent, 'OTHER');
  const ungranted = await publishBranch(harness, {
    branchId: other.branch.branchId, outcomeRevision: 1, summary: 'no grant for reader',
  });
  const copy = await harness.commit(async tx => {
    const trace = await tx.entry(BranchTrace, entryId);
    return tx.appendEntry(BranchTrace, parent.id, { data: trace.data });
  }, context);
  const missingId = 'c'.repeat(64);
  await harness.commit(tx => tx.appendEntry(BranchTrace, parent.id, { data: { branchId: missingId } }), context);
  const calls = provider.calls.length;
  const list = await read();
  assert.equal(list.branches.length, 1);
  assert.equal(await harness.snapshot(TaskExecution, missingId, context), undefined, 'GET created an execution document');
  assert.deepEqual(await read({ before: 1 }), { branches: [] });
  const [row] = list.branches;
  assert.deepEqual(row, {
    entryId, executionId: branch.executionId, summary: '[redacted] summary', status: 'published', publishedAt: row.publishedAt,
  });
  assert.ok(Number.isFinite(Date.parse(row.publishedAt)));
  assert.equal(await read({ entryId: copy.id }), undefined);
  assert.equal(await read({ entryId: ungranted.traceEntryId }), undefined);
  assert.equal(await read({ entryId: branch.originEntry }), undefined);
  const detail = await read({ entryId });
  assert.deepEqual(detail.branch, row);
  assert.equal(detail.entries.at(-1).text, '[redacted] exact answer');
  assert.doesNotMatch(JSON.stringify(detail), /SECRET|OTHER|forkConversationId|turnRequestId|reader/);

  // The list bounds the origin scan, even if not one visible branch is on its first page.
  const filler = defineEntry('test.activity-filler');
  await harness.commit(async tx => {
    for (let i = 0; i < 50; i++) await tx.appendEntry(filler, parent.id, { data: {} });
  }, context);
  const first = await read();
  assert.deepEqual(first.branches, []);
  assert.ok(first.before > entryId);
  assert.deepEqual(await read({ before: first.before }), list);
  assert.deepEqual(await read({ entryId }), detail);
  const withdrawn = await openBranchTrace(harness, parent, {
    entryId, reader, redact, beforeRender: () => revokeBranchTraceAccess(harness, branch.branchId),
  });
  assert.deepEqual(withdrawn, { opened: false, reason: 'access_changed' });
  assert.equal(await read({ entryId }), undefined);
  assert.deepEqual(await read({ before: first.before }), { branches: [] });
  assert.equal(provider.calls.length, calls);
});
