import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startExportQuestionFixture } from '../pilots/infinitary/effect.mjs';

test('a bound export-format question survives a lost acknowledgment and concurrent replay after restart',
  { timeout: 45_000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'pilot207-effect-'));
    let fixture;
    t.after(async () => {
      await fixture?.close();
      await rm(root, { force: true, recursive: true });
    });
    fixture = await startExportQuestionFixture(root);
    const parent = await fixture.admitParent('owner', 'export-parent');
    const sibling = await fixture.admitParent('owner', 'sibling-parent');
    const foreign = await fixture.admitParent('tester', 'foreign-parent');
    const source = { home: 'synthetic-home', task: 'P207-1' };
    await assert.rejects(fixture.issue(source, { ...parent, owner: 'tester' }), /parent scope owner mismatch/);
    await assert.rejects(fixture.issue(source, { ...parent, parentTurn: foreign.parentTurn }), /parent scope refused: HTTP 404/);
    await assert.rejects(fixture.issue(source, foreign), /Invalid Manolo parent scope/);
    const operation = await fixture.issue(source, parent);
    const bindingPath = join(root, 'export-question.json');
    const binding = await readFile(bindingPath, 'utf8');
    assert.deepEqual(JSON.parse(binding), operation);
    await assert.rejects(fixture.issue(source, sibling), { code: 'EEXIST' });

    const delivery = { ...operation, cardId: 'card-before', toolCallId: 'tool-before', marker: '[pilot207]' };
    for (const change of [
      { operationId: 'unissued-id' },
      { source: { ...source, home: 'outside-home' } },
      { source: { ...source, task: 'P207-2' } },
      { destination: { ...parent, owner: 'tester' } },
      { destination: foreign },
      { destination: sibling },
      { destination: { ...parent, agent: 'different-agent' } },
      { payload: { prompt: 'Use JSON now.' } },
    ]) {
      await assert.rejects(fixture.deliver({ ...delivery, ...change, userText: JSON.stringify(operation) }),
        /delivery outside the issued operation/);
    }
    assert.deepEqual(await fixture.readInbox('owner'), []);
    assert.deepEqual(await fixture.readInbox('tester'), []);

    await assert.rejects(fixture.deliver(delivery, { dropAck: true }), { code: 'PILOT_ACK_LOST' });
    const before = await fixture.readInbox('owner');
    assert.equal(before.length, 1);
    const [{ id, createdAt, ...question }] = before;
    assert.match(id, /^[0-9a-f]{64}$/);
    assert.ok(Number.isFinite(Date.parse(createdAt)));
    assert.deepEqual(question, { parentTurnId: 'export-parent', ...operation.payload, status: 'open' });
    assert.deepEqual(await fixture.readInbox('tester'), []);

    await fixture.close();
    fixture = await startExportQuestionFixture(root);
    assert.deepEqual(await fixture.readInbox('owner'), before, 'same committed question before any replay');
    const receipts = await Promise.all(['a', 'b', 'c'].map(suffix => fixture.deliver({
      ...operation, cardId: `card-${suffix}`, toolCallId: `tool-${suffix}`,
    })));
    assert.deepEqual(receipts, Array(3).fill({ id, status: 'open' }));
    await assert.rejects(fixture.deliver({ ...delivery, payload: { prompt: 'Different format request?' } }),
      /delivery outside the issued operation/);
    assert.deepEqual(await fixture.readInbox('owner'), before);
    assert.deepEqual(await fixture.readInbox('tester'), []);
    assert.equal(await readFile(bindingPath, 'utf8'), binding);
    t.diagnostic(`owner observed one durable question ${id}; all ${receipts.length} concurrent replays returned its ID`);
  });
