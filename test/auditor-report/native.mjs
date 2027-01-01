import assert from 'node:assert/strict';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/pi-roam/v1';
import { builtInPlugin, testHarness } from '@earendil-works/pi-roam/v1/testing';
import { fauxAssistantMessage as answer, fauxToolCall } from '@earendil-works/pi-ai';
import { openReports } from '../fresh-topic/reports.mjs';

// Synthetic fixture only; no investigation grant, real source or evidence text.
export async function freshWorker(server, actor, report, { tag, output = report, seen }) {
  const h = await testHarness(server, { plugins: [builtInPlugin('subagents')], settings: 'agent thing' }, ctx);
  const index = openReports(':memory:', (who, session) => who === actor && session === h.session);
  const task = `${tag}\nReturn this synthetic report unchanged.\n${JSON.stringify(report)}`;
  const request = { name: 'Report topic', context: 'fresh', tools: [], task, wait: true };
  const ref = index.reserve(actor, h.session, tag, task);
  let requests = 0;
  try {
    async function respond(c) {
      const last = c.messages.at(-1);
      if (JSON.stringify(last).includes('SUPERVISOR_CANARY')) {
        const code = `await tools.pi__subagents__tools__spawn(${JSON.stringify(request)});` +
          `return (await tools.pi__subagents__tools__list({})).agents.find(a=>a.name==='Report topic')`;
        return answer([fauxToolCall('codemode', { code })], { stopReason: 'toolUse' });
      }
      if (last.role === 'user') {
        assert.ok(last.content.some(part => part.text === task));
        assert.ok(!JSON.stringify(c).includes('SUPERVISOR_CANARY'));
        assert.ok(!c.tools?.length && c.messages.every(m => !m.toolsAdded?.length && !m.sections?.codemode));
        requests++;
        return answer(JSON.stringify(output));
      }
      return answer('Worker finished');
    }
    h.respond(Array(5).fill(respond));
    assert.equal((await h.ask('SUPERVISOR_CANARY', ctx)).status, 'done');
    const result = h.results().at(-1);
    assert.ok(result && !result.isError);
    const worker = JSON.parse(result.text.split('Output:\n').at(-1));
    assert.deepEqual(worker.tools, []);
    assert.equal(worker.location, null);
    assert.equal(requests, 1);
    assert.equal(h.errors.length, 0);
    seen.push([h.session, worker.conversation]);
    await index.bind(actor, ref, worker.conversation, h);
    await index.reconcile(actor, ref, h);
    return index.read(actor, ref);
  } finally { index.close(); await h.close(ctx); }
}
