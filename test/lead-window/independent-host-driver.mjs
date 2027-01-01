// See ./independent-host.md. Run through independent-host.mjs only.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

if (import.meta.main && ['baseline', 'candidate'].includes(process.argv[2])) await run();

async function run() {
  const candidate = process.argv[2] === 'candidate';
  const base = process.cwd();
  assert.ok(base === process.env.HOME && base === import.meta.dirname && /^\/tmp\/iw\.\w{6}$/.test(base));
  const { BACKGROUND_CONTEXT: ctx, Workspace, withTicks, callerKeyOf } = await import('@earendil-works/pi-roam/v1');
  const { SessionAccess } = await import('@earendil-works/pi-roam/v1/server');
  const { AgentConversation, AgentKind, ROOT_MAIN } = await import('@earendil-works/pi-roam/v1/sessions');
  const { TEST_MODEL_PROVIDER, testModelProvider, owner, testServer, thingsStore } = await import('@earendil-works/pi-roam/v1/testing');
  const read = path => readFileSync(path, 'utf8');
  const events = () => read('events').split('\n').filter(Boolean).map(line => JSON.parse(line));
  const calls = [];
  const held = Promise.withResolvers();
  let response = 'answer', outgoing = '', server, client;
  // Observe bytes at the receiving end, regardless of provider/hook testimony.
  const listener = createServer(async (req, res) => {
    assert.equal(req.method, 'POST');
    assert.ok(['/v1/chat/completions', '/independent/v1/chat/completions'].includes(req.url));
    const route = req.url.startsWith('/independent/') ? 'independent' : 'faux';
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const wire = Buffer.concat(chunks).toString('utf8');
    const { model, messages, stream } = JSON.parse(wire);
    assert.ok(model === 'faux-1' && stream && messages.length);
    const lead = wire.includes('OWNER_KEEP');
    const peer = !lead && wire.includes('WAIT_FOR_RELEASE');
    const tool = !peer && response === 'assign';
    calls.push({ route, lead, peer, stock: wire.includes('STOCK_ONLY'), retired: wire.includes('EXCLUDED_SENTINEL'),
      task: wire.includes('WAIT_FOR_RELEASE'), returned: wire.includes('LATE_SENTINEL') });
    if (peer) await held.promise;
    else response = 'answer';
    const delta = tool ? { role: 'assistant', tool_calls: [{ index: 0, id: 'case_one', type: 'function',
      function: { name: 'assign_task', arguments: JSON.stringify({ tasks: [
        { to: 'Reviewer', title: 'Review', details: 'WAIT_FOR_RELEASE' },
      ] }) } }] } : { role: 'assistant', content: peer ? 'LATE_SENTINEL' : outgoing };
    const prompt_tokens = Math.ceil(Buffer.byteLength(wire) / 4);
    const completion_tokens = Math.ceil(Buffer.byteLength(JSON.stringify(delta)) / 4);
    const usage = { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const [part, finish_reason] of [[delta, null], [{}, tool ? 'tool_calls' : 'stop']]) {
      res.write('data: ' + JSON.stringify({ id: 'case', object: 'chat.completion.chunk', created: 1, model,
        choices: [{ index: 0, delta: part, finish_reason }], usage: finish_reason ? usage : undefined }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  try {
    const url = `http://127.0.0.1:${listener.address().port}`;
    writeFileSync('events', '');
    writeFileSync('control', '{}');
    writeFileSync('inventory', '{}');
    cpSync(TEST_MODEL_PROVIDER, 'primary', { recursive: true });
    mkdirSync('alternate');
    for (const path of ['plugin.json', 'contract.ts', 'server.ts']) {
      const text = read('primary/' + path).replace('api: "faux"', 'api: "openai-completions"');
      writeFileSync('primary/' + path, text.replace('http://localhost:0', url + '/v1'));
      writeFileSync('alternate/' + path, text.replaceAll('pi.test-model-provider', 'pi.test-unrelated')
        .replace('"faux" as ProviderTypeId', '"independent" as ProviderTypeId')
        .replace('http://localhost:0', url + '/independent/v1'));
    }
    cpSync('alternate/contract.ts', 'primary/second.ts');
    cpSync('lead-window.ts', 'primary/lead-window.ts');
    writeFileSync('primary/worker.ts', read('independent-host-worker.ts').replace('FIXTURE_CONFIG', JSON.stringify({ base, url })));
    // Fault the disposable extension only. Neither provider check nor stock host is modified.
    const marker = 'const open = harness.value;';
    assert.equal(read('lead-guard.ts').split(marker).length, 2);
    writeFileSync('primary/lead-guard.ts', `import {appendFileSync, readFileSync} from 'node:fs';\n` +
      read('lead-guard.ts').replace(marker, `${marker}
        if(JSON.parse(readFileSync('${base}/control','utf8')).fault==='crash') {
          appendFileSync('${base}/events', JSON.stringify({event:'crash'})+'\\n');
          throw Error('synthetic preparation failure');
        }`));
    const { GridKind } = await import('./grid/contract.ts');
    server = await testServer({ plugins: [base + '/grid'], shipped: [base + '/primary', base + '/alternate'], dataDir: base + '/data' }, ctx);
    const by = await owner(server, ctx);
    client = await server.client(by, ctx);
    const store = await thingsStore(server.host, ctx);
    const root = withTicks(await client.get(Workspace, { workspace: store.pi }, ctx), 'make');
    const { workspace } = await root.makeWorkspace({ kind: 'pi.coding.project', name: 'Trial', input: { folder: base, private: true } }, ctx);
    const project = withTicks(await client.get(Workspace, { workspace }, ctx), 'make');
    const provider = await testModelProvider(server, { workspace, by }, ctx);
    const { thing: alternate } = await project.makeThing({ kind: 'pi.test-unrelated.faux', name: 'Second', input: {} }, ctx);
    const { thing } = await project.makeThing({ kind: GridKind.name, name: 'Trial grid', input: {} }, ctx);
    const grid = withTicks(await client.get(GridKind.contract, { workspace, thing }, ctx), 'edit');
    const add = async name => (await grid.addAgent({ name, model: { provider, model: 'faux-1', thinking: 'off' } }, ctx)).id;
    const session = await add('Lead'), reviewer = await add('Reviewer'), stock = await add('Twin');
    await grid.updateAgent({ id: session, operator: true }, ctx);
    const identity = { session, workspace, grid: thing, provider, model: 'faux-1', scope: 'MD', endpoint: url + '/v1' };
    const configure = fault => writeFileSync('control', JSON.stringify({ binding: { ...identity, mode: 'rolling' }, fault }));
    writeFileSync('inventory', JSON.stringify({ [session]: identity, [reviewer]: 'stock', [stock]: 'stock' }));
    const authority = candidate ? await import('./authority.mjs') : null;
    if (candidate) {
      assert.equal(typeof authority.initialize, 'function');
      await authority.initialize({ identity, stock: [reviewer, stock], temp: base, ownerId: by.person });
    }
    async function restart() {
      configure();
      await client.close(ctx);
      server = await server.restart(ctx);
      client = await server.client(by, ctx);
    }
    async function select(id, target = session) {
      const agentThing = await server.host.root(async c => (await c.get(SessionAccess, {
        session: target, callerKey: callerKeyOf({ kind: 'person', person: by.person }),
      })).answer.value.agentThing, ctx);
      const agent = withTicks(await client.get(AgentKind.contract, { thing: agentThing, workspace: target }, ctx), 'setModel');
      await agent.setModel({ conversation: ROOT_MAIN, model: { provider: id, model: 'faux-1', thinking: 'off' } }, ctx);
    }
    async function waitFor(get) {
      for (let i = 0; i < 300; i++) {
        const value = get();
        if (value) return value;
        await delay(50);
      }
      throw Error('Synthetic run timed out');
    }
    // A real positive control on the same alternate route prevents a dead registry
    // or a broken transport from looking like target isolation.
    let stockCalls = 0;
    async function stockControl() {
      await select(alternate, stock);
      const from = calls.length, index = events().length;
      const feed = withTicks(await client.get(AgentConversation, { session: stock, conversation: ROOT_MAIN }, ctx), 'send');
      outgoing = 'stock answer';
      const requestId = 'stock-' + ++stockCalls;
      await feed.submit({ parts: ['STOCK_ONLY ' + requestId], requestId, whenBusy: 'followUp' }, ctx);
      const rows = () => events().slice(index);
      const end = await waitFor(() => rows().find(r => r.session === stock && r.event === 'end'));
      assert.equal(end.reason, 'answer');
      assert.deepEqual(calls.slice(from), [{ route: 'independent', lead: false, peer: false,
        stock: true, retired: false, task: false, returned: false }]);
      assert.ok(!rows().some(r => ['prepared', 'started'].includes(r.kind)));
    }
    let seq = 0;
    async function step({ fault, release, assign, pad, alternateAttempt, withdrawn } = {}) {
      const from = calls.length, index = events().length;
      configure(fault);
      outgoing = pad ? 'EXCLUDED_SENTINEL' + ' value'.repeat(5000) : 'acknowledged';
      response = assign ? 'assign' : 'answer';
      if (release) held.resolve();
      else {
        const feed = withTicks(await client.get(AgentConversation, { session, conversation: ROOT_MAIN }, ctx), 'send');
        const mark = 'step' + ++seq;
        await feed.submit({ parts: [(seq === 1 ? 'OWNER_KEEP ' : '') + mark], requestId: mark, whenBusy: 'followUp' }, ctx);
      }
      const rows = () => events().slice(index);
      const end = await waitFor(() => rows().find(r => r.session === session && r.event === 'end'));
      const sent = calls.slice(from).filter(c => !c.peer);
      if (candidate && (alternateAttempt || withdrawn)) {
        // A provider mismatch or withdrawn enrollment must be refused before even invoking the faulting hook.
        assert.equal(end.reason, 'model_error');
        assert.deepEqual(sent, []);
        assert.ok(!rows().some(r => r.event === 'stream' || r.kind === 'started' || r.event === 'crash'));
        return;
      }
      if (fault) assert.equal(rows().filter(r => r.event === fault).length, 1);
      if (alternateAttempt) {
        assert.deepEqual(rows().filter(r => r.event === 'crash' || r.event === 'stream').map(r => r.id ?? r.event),
          ['crash', 'independent']);
      }
      if (fault && !alternateAttempt) {
        assert.equal(end.reason, 'model_error');
        assert.deepEqual(sent, []);
        return;
      }
      assert.equal(end.reason, 'answer');
      if (candidate) assert.equal(rows().filter(r => r.kind === 'started').length, sent.length);
      assert.equal(sent.length, assign ? 2 : 1);
      assert.ok(sent.every(c => c.lead && c.route === (alternateAttempt ? 'independent' : 'faux')));
      return sent.at(-1);
    }
    await restart();
    await stockControl();
    const cut = async () => {
      const batch = [];
      for (let i = 0; i < 10; i++) batch.push(await step({ pad: i < 7 }));
      assert.ok(!batch[0].retired && batch[1].retired && !batch.at(-1).retired);
      return batch;
    };
    await cut();
    await step({ fault: 'crash' });
    await step({ fault: 'rewrite' });
    assert.ok((await step({ assign: true })).task);
    await waitFor(() => calls.some(c => c.peer));
    await step({ release: true, fault: 'crash' });
    const recovery = await step();
    assert.ok(recovery.returned && !recovery.retired);
    const next = await cut();
    assert.ok(next.every(c => c.task && c.returned));
    await restart();
    const after = await step();
    assert.ok(after.returned && after.task && !after.retired);
    const feed = withTicks(await client.get(AgentConversation, { session, conversation: ROOT_MAIN }, ctx), 'send');
    const history = (await feed.entries({ limit: 100 }, ctx)).items;
    assert.ok(history.some(e => JSON.stringify(e.model ?? []).includes('EXCLUDED_SENTINEL')));
    assert.ok(history.some(e => JSON.stringify(e.model ?? []).includes('LATE_SENTINEL')));
    assert.ok(!history.some(e => e.head));
    await select(alternate);
    if (candidate) await step({ alternateAttempt: true });
    const exposed = await step({ fault: 'crash', alternateAttempt: true });
    if (!candidate) assert.ok(exposed.retired && exposed.returned && exposed.task);
    await select(provider);
    const final = await step();
    assert.ok(!final.retired && final.returned && final.task);
    assert.equal(calls.filter(c => c.peer).length, 1);
    if (candidate) {
      assert.deepEqual(JSON.parse(read('facts')).refused, []);
      await authority.withdraw();
      await restart();
      const index = events().length;
      await step({ withdrawn: true });
      assert.ok(!events().slice(index).some(r => r.kind === 'prepared'));
    }
    await stockControl();
    assert.equal(calls.filter(c => c.stock).length, stockCalls);
    const independent = calls.filter(c => c.route === 'independent' && !c.stock);
    assert.equal(independent.length, candidate ? 0 : 1);
    if (candidate) assert.ok(events().some(r => r.kind === 'started'));
    console.log(JSON.stringify({ mode: process.argv[2], enrollment: candidate ? 'initialize' : 'baseline',
      stockAlternateSends: stockCalls, primaryFaultSends: 0, lateReturnRecovered: recovery.returned,
      survivesRestart: after.returned, retainedHistory: true, independentFaultSends: independent.length,
      excludedHistoryOnWire: independent.some(c => c.retired), primaryRecovered: final.lead }));
  } finally {
    held.resolve();
    await client?.close(ctx);
    await server?.close(ctx);
    listener.close();
  }
}
