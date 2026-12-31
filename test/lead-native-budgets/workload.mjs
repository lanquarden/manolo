import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const caps = { maxBytes: 8192, maxLines: 250 };
const initial = 'EARLY_DECISIVE_ERROR', tail = 'LATE_EXIT_MARKER';
const fileEnd = 'FILE_DECISIVE_END', worker = 'ISOLATED_WORKER_MARKER', sibling = 'ISOLATED_SIBLING_MARKER';

export function makeInputs(dir) {
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: dir, timeout: 5000, stdio: 'ignore' });
  git('init', '-q');
  writeFileSync(join(dir, 'fixture.txt'), 'BASELINE\n');
  git('add', '--', 'fixture.txt');
  git('-c', 'user.name=Offline Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Fixture baseline');
  writeFileSync(join(dir, 'fixture.txt'), [initial, ...Array.from({ length: 330 }, (_, i) => `${i} ${'f'.repeat(65)}`), fileEnd, ''].join('\n'));
}

export async function installLimits(client, Workspace, withTicks, ctx, id) {
  const { CodingToolsKind } = await import('@earendil-works/pi-roam/v1/tools');
  const place = withTicks(await client.get(Workspace, { workspace: id }, ctx), 'make');
  const coding = await place.makeThing({ kind: 'pi.tools.coding', name: 'Offline output budget', input: { disabled: [], ...caps } }, ctx);
  assert.ok(coding.thing);
  const readable = withTicks(await client.get(CodingToolsKind.contract, { workspace: id, thing: coding.thing }, ctx), 'read');
  assert.deepEqual({ maxBytes: readable.maxBytes.value, maxLines: readable.maxLines.value, disabled: readable.disabled.value }, { disabled: [], ...caps });
}

let prefix = new Map();
function shared(left, right) {
  if (!left) return 0;
  let at = 0;
  while (at < left.length && at < right.length && left[at] === right[at]) at++;
  return at;
}

export function describeWire(messages, tools, summary, model) {
  const serial = Buffer.from(JSON.stringify({ tools, messages }));
  const cacheKey = `${summary}:${model}`;
  const overlap = shared(prefix.get(cacheKey), serial);
  prefix.set(cacheKey, serial);
  const toolResults = messages.filter((m) => m.role === 'tool').map(({ content }) => JSON.stringify(content));
  const result = toolResults.at(-1) ?? '';
  const read = tools?.find((x) => x.function.name === 'read')?.function.description;
  const bash = tools?.find((x) => x.function.name === 'bash')?.function.description;
  return { overlap, read, bash, resultBytes: Buffer.byteLength(result),
    early: result.includes(initial), late: result.includes(tail), fileEnd: result.includes(fileEnd),
    worker: JSON.stringify(messages).includes(worker), sibling: JSON.stringify(messages).includes(sibling),
    nextOffset: Number(result.match(/Use offset=(\d+) to continue/)?.[1] ?? 0),
    exit17: /exited with code 17/i.test(result),
    noSandbox: /bwrap|bubblewrap/i.test(result),
  };
}

function assertIsolated({ wire }) {
  assert.ok(wire.length > 0);
  for (const w of wire) {
    assert.equal(w.worker, false);
    assert.equal(w.sibling, false);
  }
}

const native = (wire, tuned) => {
  assert.match(wire.read, tuned ? /250 lines or 8KB/ : /2,?000 lines or 50KB/);
  assert.match(wire.bash, tuned ? /250 lines or 8KB/ : /2,?000 lines or 50KB/);
};

export async function experiment({ choose, step, restart, search, events, mode }) {
  if (mode === 'stress') {
    choose('oversize');
    await step(100);
    const huge = await step(1, { responses: ['tool'], tool: 90000 });
    assert.deepEqual(huge.summaries[0].marks, ['RUN001', 'RUN002']);
    assert.ok(huge.compactions[0].blocking);
    assert.deepEqual(huge.ordinary[1].marks, []);
    assert.deepEqual(huge.ordinary[1].ids, ['call_pair']);
    assert.ok(huge.ordinary[1].result && huge.ordinary[1].prompt_tokens > 128000);
    console.log(JSON.stringify({ stressBytes: 540000, currentLost: true, pairRetained: true,
      estimatedInput: huge.ordinary[1].prompt_tokens, bytes: huge.ordinary[1].bytes }));
    return;
  }
  const lengths = [5000, 5000, 5000, 5000, 5000, 5000, 1000, 1000, 5000, 5000, 5000, 5000, 5000, 2900, 1000, 1000, 5000, 5000, 5000, 5000, 5000];
  for (const arm of ['stock', 'tuned', 'hook', 'combined']) {
    choose(arm); prefix = new Map();
    const tuned = ['tuned', 'combined'].includes(arm);
    const all = [], recovery = [];
    async function run(n, options) {
      const res = await step(n, options);
      all.push(res);
      assertIsolated(res);
      for (const w of res.ordinary) native(w, tuned);
      return res;
    }
    let first;
    for (const [i, n] of lengths.entries()) {
      if (i === 10) await restart();
      const turn = await run(n, { lookup: i === 20 ? first : undefined });
      first ??= turn.attempts[0].first;
    }
    await search(first);
    const core = all.length;
    const read = (offset) => ({ responses: ['tool'], action: { name: 'read', args: { path: 'fixture.txt', ...(offset ? { offset } : {}) } }, patch: true });
    let r = await run(1, read());
    assert.ok(r.ordinary.at(-1).early);
    let extraReads = 0;
    while (!r.ordinary.at(-1).fileEnd && extraReads < 5) {
      const offset = r.ordinary.at(-1).nextOffset;
      assert.ok(offset > 0);
      extraReads++;
      r = await run(1, read(offset));
      recovery.push(r);
    }
    assert.ok(r.ordinary.at(-1).fileEnd);
    assert.equal(extraReads > 0, tuned);
    let earlyErrors = 0, recoveredErrors = 0;
    for (let i = 0; i < 2; i++) {
      const result = await run(1, { responses: ['tool'], patch: true,
        action: { name: 'bash', args: { command: `git --no-pager diff --no-ext-diff -- fixture.txt; printf '%s\\n' ${tail}${i}; exit 17`, timeout: 5 } } });
      const w = result.ordinary.at(-1);
      assert.ok(!w.noSandbox, 'native shell is blocked; do not substitute a shell');
      assert.ok(w.late && w.exit17);
      assert.equal(w.early, !tuned);
      if (w.early) earlyErrors++;
      else {
        const found = await run(1, { ...read(), action: { name: 'read', args: { path: 'fixture.txt', offset: 1, limit: 1 } } });
        assert.ok(found.ordinary.at(-1).early);
        recovery.push(found);
        recoveredErrors++;
      }
    }
    const retry = await run(1, { responses: ['retry'], patch: true });
    assert.deepEqual(retry.attempts.map((a) => a.attempt), [1, 2]);
    const summarize = (runs) => {
      const kinds = (calls) => ({ count: calls.length, input: calls.reduce((s, w) => s + w.prompt_tokens, 0),
        bytes: calls.reduce((s, w) => s + w.bytes, 0), peak: Math.max(0, ...calls.map((w) => w.prompt_tokens)),
        prefixBytes: calls.reduce((s, w) => s + w.overlap, 0) });
      return { generation: kinds(runs.flatMap((r) => r.ordinary)), summary: kinds(runs.flatMap((r) => r.summaries)),
        heads: runs.flatMap((r) => r.placed).length,
        compactions: runs.flatMap((r) => r.compactions).map(({ reason, blocking }) => ({ reason, blocking })),
        trims: runs.flatMap((r) => r.attempts).filter((a) => a.start > a.prior).length,
        fallback: runs.flatMap((r) => r.attempts).filter((a) => a.fallback).map((a) => a.fallback) };
    };
    console.log(JSON.stringify({ arm, core: summarize(all.slice(0, core)), all: summarize(all),
      recoveryGenerationCalls: recovery.flatMap(r => r.ordinary).length,
      recoveryGenerationInput: recovery.flatMap(r => r.ordinary).reduce((sum, w) => sum + w.prompt_tokens, 0),
      extraReads, earlyErrors, recoveredErrors }));
  }
  for (const [name, marker] of [['worker', worker], ['sibling', sibling]]) {
    choose(name); prefix = new Map();
    const res = await step(1, { suffix: marker, poll: true, pauseMs: 180, responses: ['tool'], action: { name: 'read', args: { path: 'fixture.txt' } } });
    for (const w of res.ordinary) {
      native(w, false);
      assert.equal(w.worker, name === 'worker'); assert.equal(w.sibling, name === 'sibling');
    }
    assert.ok(res.attempts.every(a => !a.enabled));
    assert.ok(res.ordinary.at(-1).fileEnd);
    assert.ok(res.polls >= 2);
    console.log(JSON.stringify({ observer: name, boundedEntryPolls: res.polls, modelPolls: 0 }));
  }
  // Both markers have now reached the provider. Resume the actual combined
  // conversation outside the matched totals, including any summary traffic.
  choose('combined'); prefix = new Map();
  const resumed = await step(1, { patch: true });
  assertIsolated(resumed);
  assert.equal(resumed.attempts[0].enabled, true);
  native(resumed.ordinary[0], true);
  console.log(JSON.stringify({ probe: 'resumed-combined', isolated: true, requests: resumed.wire.length }));
  assert.ok(!events().some(e => e.kind === 'error'));
  choose('ambiguous'); prefix = new Map();
  await step(5000);
  await step(5000);
  const ambiguous = await step(5000, { observeMappingFault: true });
  const faults = events().filter(e => e.kind === 'error').length;
  assert.ok(faults <= 1);
  if (faults) {
    assert.equal(ambiguous.attempts.length, 0);
    assert.deepEqual(ambiguous.ordinary[0].marks, ['RUN001', 'RUN002', 'RUN003']);
  }
  console.log(JSON.stringify({ probe: 'identical-assistant-text', hookErrors: faults,
    dispatched: ambiguous.ordinary.length, marks: ambiguous.ordinary[0].marks }));
  choose('oversize'); prefix = new Map();
  await step(10500); await step(10500); await step(10500);
  const over = await step(1000, { responses: ['overflow'] });
  assert.deepEqual(over.wire.map(w => w.kind), ['overflow', 'summary', 'answer']);
  assert.equal(over.attempts[1].fallback, 'native');
  assert.deepEqual(over.ordinary.map(w => w.marks), [['RUN004'], ['RUN002', 'RUN003', 'RUN004']]);
  console.log(JSON.stringify({ probe: 'overflow', blocking: over.compactions[0].blocking,
    fallback: 'native', reintroduced: over.ordinary[1].marks.filter(m => !over.ordinary[0].marks.includes(m)) }));
}
