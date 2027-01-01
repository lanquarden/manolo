// Narrow seams in the pinned engine. Stop packaging on any upstream drift.
export function connectDelegations(path, source) {
  function replace(marker, value) {
    if (source.split(marker).length !== 2) throw Error(`Review delegation hook in ${path}: ${marker}`);
    source = source.replace(marker, () => value);
  }
  // Share the pinned page query verbatim. saidIn itself projects text and is not an audit API.
  if (path === 'transcript.ts') {
    const begin = source.indexOf('const { items, more } = await feed.entries(');
    const end = source.indexOf('// By their ids', begin);
    if (begin < 0 || end < begin) throw Error('Review transcript paging');
    const query = source.slice(begin, end).trim();
    replace(query, 'const { items, more } = await transcriptPage(feed, before, root);');
    replace('const PAGE = 100;', `const PAGE = 100;
      export async function transcriptPage(feed: {entries: (args: {order:"descending",limit:number,maxEntry?:never}, root: Root)=>Promise<{items:unknown[],more:boolean}>},before:number|undefined,root:Root){
        ${query}
        return {items,more};
      }`);
  }
  if (path === 'worker.ts') {
    source =
      `import { HarnessPlugins } from '@earendil-works/pi-roam/v1/worker/harness';\nimport { noticeLock } from './notice-lock.ts';\n` +
      source;
    replace('serveQueue(host);', 'self.contribute(HarnessPlugins, [noticeLock]);\n  serveQueue(host);');
  }
  if (path === 'tools/on-grid.ts') {
    replace('export interface Told {', 'export interface Told { readonly api: Parameters<HarnessTool["execute"]>[1];');
    replace('api: { readonly taskId: unknown }', 'api: Told["api"]');
    replace('{ use, desk, ctx, call:', '{ use, desk, ctx, api, call:');
  }
  if (path === 'queue-contract.ts') {
    replace(
      'methods: {',
      `methods: {
      proveQuestion: method(obj({ nonce:str(), main:str(), owner:str(), call:str(), launch:opt(str()), direct:opt(bool()) }),bool()),
      auditSubmission:method(obj({conversation:str(),requests:arr(str(),{max:2})}),int()),
      context: method(obj({mark: opt(str()), report: opt(obj({ nonce:str(), call:str() }))}), obj({ verified:bool(), marked:bool(), main: str(), submission:str(), inputs: arr(str()), cursor:int(), busy:bool(), stopped:bool() })),`,
    );
    replace('alone: bool(),', 'alone: bool(), main: opt(str()), cursor: opt(int()), expires: opt(num()),');
    replace(
      'stands: method(obj({ requests: arr(str()) })',
      'stands: method(obj({ requests: arr(str()), main: opt(str()), strict: opt(bool()) })',
    );
  }
  if (path === 'stands.ts') {
    // Durable appends blocking compaction summaries as user-role messages,
    // not submissions. Never exempt authored inputs or generic user entries.
    replace('import { AssistantEntry }', 'import { AssistantEntry, CompactionEntry }');
    replace('request: string): Promise<Stand', 'request: string, isolated = false): Promise<Stand');
    replace(
      'return answered(tx, id, input.entry, input.answer);',
      `if (isolated) {
        const next = await firstAfter(tx, id, input.entry, entry =>
          isInput(entry) || (entry.model?.[0]?.role === 'user' &&
            !(entry.kind === CompactionEntry.kind && entry.head !== undefined && entry.head < entry.id)));
        if (next && next.id < input.answer) return { kind: 'ended', reason: 'Mixed inputs', read: true };
      }
      const result = await answered(tx, id, input.entry, input.answer);
      if (isolated && result.kind === 'answered' && result.entry !== input.answer)
        return { kind: 'ended', reason: 'Unverified continuation', read: true };
      return result;`,
    );
  }
  if (path === 'queue.ts') {
    source =
      `import { forbidden } from '@earendil-works/pi-roam/v1';\nimport { proves, provesReport } from './question-invocation.ts';\nimport { markedBy } from './runs/marks.ts';\nimport { reserved } from './dm-worker.ts';\n` + source;
    replace(
      'sayIn(at.durable, at.id, asked, ctx)',
      `sayIn(at.durable, at.id, asked, ctx, runtime.value.dir, () => {
      const s = settings.value;
      return !at.open.closing && harness.value === at.open && s?.known === true && !s.ended && conversationId(s.main) === at.id;
    })`,
    );
    replace(
      'words: Words, ctx: Context)',
      'words: Words & { cursor?: number; expires?:number }, ctx: Context, dir?: string, current?: () => boolean)',
    );
    replace(
      'const said = await durable.commit(async (tx) => {',
      `const said = await durable.commit(async (tx) => {
        if (dir && reserved(dir)) return 'stopped';
        if (current && !current()) return 'lost';`,
    );
    replace(
      'const all: { request: string; stand: Stand }[] = [];',
      `if (strict) {
         const s = settings.value;
         if (reserved(runtime.value.dir) || at.open.closing || harness.value !== at.open ||
             !s?.known || s.ended || s.main !== expected || !(await tx.conversation(id)))
           throw forbidden('Pinned queue unavailable');
       } else if (reserved(runtime.value.dir)) return [];
       const all: { request: string; stand: Stand }[] = [];`,
    );
    // Durable applies queued writes before users. They can otherwise become
    // run.first even with a sole input. Test the inbox in the same commit;
    // submission() after admit is forbidden (read after table write).
    replace('type ConversationId, LiveDoc', 'type ConversationId, InboxDoc, LiveDoc');
    replace('async function sayIn(', 'export async function sayIn(');
    replace(
      'const { run, runFailure } = await tx.doc(LiveDoc, id);',
      `const { run, runFailure } = await tx.doc(LiveDoc, id);
        if ((request.startsWith('manolo:') || words.cursor !== undefined) && !run && runFailure?.reason === 'aborted') return 'stopped';
        if (words.cursor !== undefined) {
          if (run || runFailure || !alone || since !== null || wakes) return 'busy';
          const last = await tx.scanEntries({conversationId:id, order:'descending'},1);
          if ((last.items[0]?.id ?? -1) !== words.cursor) return 'busy';
        }
        const isolated = words.cursor !== undefined || request.startsWith('manolo:') || (alone && since === null &&
          (request.includes('kurowire:back:') || request.startsWith('kurowire:asked:')));
        if (isolated && (await tx.doc(InboxDoc, id)).items.length) return 'busy';`,
    );
    // Verify that the admission actually started a run alone. Throwing here
    // rolls the entire commit back if Pi merged queued inputs from a failure.
    replace(
      'await conversation.admit(tx, draft);',
      `if (words.expires !== undefined && epochNow() >= words.expires) return 'busy';
        if (current && !current()) return 'lost';
        const admitted = await conversation.admit(tx, draft);
        if (isolated) {
          const live = await tx.doc(LiveDoc, id);
          if (live.run?.inputs.length !== 1 || live.run.inputs[0] !== admitted) throw Error('Mixed admission');
        }`,
    );
    replace('await standOf(tx, id, request);', 'await standOf(tx, id, request, expected !== undefined);');
    replace('conversationId, type InputAuthor', 'conversationKey, conversationId, type InputAuthor');
    replace(
      'withdraw: async',
      `auditSubmission:async({conversation,requests},ctx)=>{
        const at=sure(await main(ctx));
        if(reserved(runtime.value.dir)||at.open.closing)return 0;
        return at.durable.commit(async tx=>{
          const id=conversationId(conversation as never);
          for(const request of requests){
            const sub=await tx.submissionByRequest(id,request);
            if(sub?.type==='input'&&sub.entry!==undefined&&sub.conversationId===id&&sub.requestId===request)return Number(sub.entry);
          }
          return 0;
        },ctx);
      },
      proveQuestion:async (proof,ctx)=>{
          const at=sure(await main(ctx));
          if (reserved(runtime.value.dir) || conversationKey(at.id)!==proof.main) return false;
          return at.durable.commit(async tx=>{
            const run=(await tx.doc(LiveDoc,at.id)).run;
            if(!run || run.first===undefined || run.inputs.length!==1 || (await tx.doc(InboxDoc,at.id)).items.length) return false;
            const author=inputAuthor(await tx.entry(run.first));
            const sub=await tx.submission(run.inputs[0]!);
            const s=settings.value;
            if(proof.direct && (!sub?.requestId?.startsWith('sessions:'+proof.owner+':') ||
                (proof.launch!==undefined && sub.requestId!=='sessions:'+proof.owner+':'+proof.launch)))return false;
            return !!sub && sub.type==='input' && sub.entry===run.first && author?.kind==='person' && author.person===proof.owner &&
              !at.open.closing && harness.value===at.open && s?.known===true && !s.ended && conversationId(s.main)===at.id &&
              proves(proof,String(run.inputs[0]),run.first);
          },ctx);
        },
        context: async ({mark,report}, ctx) => {
          const at = sure(await main(ctx));
          return at.durable.commit(async tx => {
            const live = await tx.doc(LiveDoc, at.id);
            const inputs = [];
            for (const id of live.run?.inputs ?? []) inputs.push((await tx.submission(id))?.requestId ?? '');
            const last = await tx.scanEntries({conversationId:at.id, order:'descending'},1);
            const submission=live.run?.inputs.length===1 ? String(live.run.inputs[0]) : '';
            const s=settings.value;
            const verified=!!report && !!submission && !at.open.closing && harness.value===at.open &&
              s?.known===true && !s.ended && conversationId(s.main)===at.id &&
              provesReport(report,conversationKey(at.id),submission);
            return { submission, verified, marked: !!mark && inputs.length === 1 && markedBy(mark, at.id, inputs[0]), main: conversationKey(at.id), inputs, cursor:last.items[0]?.id ?? -1,
              busy:!!live.run || !!live.runFailure || !!(await tx.doc(InboxDoc,at.id)).items.length,
              stopped:!live.run && live.runFailure?.reason==='aborted' };
          }, ctx);
        },
        withdraw: async`,
    );
    replace(
      'await at.open.ready(ctx);',
      `if (asked.main !== undefined && asked.main !== conversationKey(at.id)) return 'lost';
          await at.open.ready(ctx);`,
    );
    // Only uncertain-claim retirement needs positive absence. Ordinary reads
    // still redact a missing or switched main as an empty result.
    replace('stands: async ({ requests }, ctx)', 'stands: async ({ requests, main: expected, strict }, ctx)');
    replace(
      'if (at === undefined) {\n\t\t\t\t\t\treturn [];',
      `if (strict && (!at || conversationKey(at.id) !== expected)) throw forbidden('Pinned queue unavailable');
          if (at === undefined) { return [];`,
    );
    replace(
      '// In one commit:',
      `if (expected !== undefined && expected !== conversationKey(id)) return [];
          // In one commit:`,
    );
  }
  // A process name, PID or observation time cannot establish parentage. Keep
  // bounded worker-local launch evidence until explicit registration. A restart
  // before registration loses evidence; a committed graph link survives it.
  if (path === 'runs/marks.ts') {
    source =
      `import { SessionHarness, SessionSettings } from '@earendil-works/pi-roam/v1/worker/harness';
      import { LiveDoc } from '@earendil-works/pi-roam/v1/worker';
      import { conversationId } from '@earendil-works/pi-roam/v1/harness';
      const launches = new Map<string,{main:string,input:string}>();
      export function markedBy(mark:string,main:string,input:string) {
        const launch = launches.get(mark);
        return !!launch && launch.main === main && launch.input === input;
      }
      const tools = new WeakMap<object, {main:string,submission:string}>();
      export function launching(context:object,main:string,submission:string) {
        tools.set(context,{main,submission});
      }
      let remember: ((mark:string,context:object) => Promise<void>) | undefined;
    ` + source;
    replace(
      'const done = await exec(',
      `if (context.abortSignal) await remember?.(mark, context.abortSignal).catch(nothing);
      const done = await exec(`,
    );
    replace(
      'const envs = self.registry(MachineEnvs);',
      `const envs = self.registry(MachineEnvs);
      const harness = self.registry(SessionHarness), settings = self.registry(SessionSettings);
      remember = async (mark,context) => {
        const tool = tools.get(context);
        if (!tool) return;
        const s = settings.value, open = harness.value;
        if (!s?.known || !open || open.closing) return;
        const main = conversationId(s.main);
        if (main !== tool.main) return;
        const input = await open.durable.commit(async tx => {
          const run = (await tx.doc(LiveDoc, main)).run;
          if (run?.inputs.length === 1 && run.inputs[0] === tool.submission) return (await tx.submission(run.inputs[0]!))?.requestId;
        }, BACKGROUND_CONTEXT);
        if (!input) return;
        if (launches.size >= 512) launches.delete(launches.keys().next().value!);
        launches.set(mark,{main,input});
      };`,
    );
  }
  if (path === 'server/runs.ts') {
    source = `import { registerJob } from '../trace-links.ts';\n` + source;
    replace(
      'const ended = state === undefined',
      `if (await registerJob(site.grid, run, wake, state !== undefined, site.root)) wake = false;
      const ended = state === undefined`,
    );
  }
  if (path === 'runs/watching.ts') {
    source = `import { Traces } from '../trace-store.ts';\n` + source;
    replace(
      'await wakeFor(kept, board, root);',
      `if (!(await (await root.get(Traces, {})).job({id:kept.run.id},root)))
      await wakeFor(kept, board, root);`,
    );
  }
  if (path === 'store.ts') {
    source = `import { Channels } from './coordination-store.ts';\n` + source;
    replace('putTasks: method(', 'reserveDM: method(obj({session: SessionId})), putTasks: method(');
    replace(
      'const tasks = self.table(Tasks);',
      'const tasks = self.table(Tasks), channels = self.table(Channels);',
    );
    replace(
      'putTasks: ({ grid, tasks: rows, delivered }, ctx) =>',
      `reserveDM: ({session},ctx) => self.tx(async tx => {
         for await (const {task} of tx.rows(tasks,TASKS_BY.live({}))) {
           if (task.to === session || task.from === session) throw forbidden('Pending assignment');
         }
         tx.put(channels,{session});
         return null;
       },ctx),
       putTasks: ({ grid, tasks: rows, delivered }, ctx) =>`,
    );
    replace(
      'const isThere = (await tx.get(boards, { grid })) !== undefined;',
      `for (const {from,to} of rows) {
         if (await tx.get(channels,{session:from}) || await tx.get(channels,{session:to})) throw forbidden('Private channel');
       }
       const isThere = (await tx.get(boards, { grid })) !== undefined;`,
    );
  }
  if (path === 'server/sectors.ts') {
    source = `import { protect } from '../coordination-store.ts';\n` + source;
    replace(
      'asked(ctx, async (site, actor) => {\n\t\t\t\tif (actor.operator?.sector === id)',
      `asked(ctx, async (site, actor, board) => {
        if (actor.operator?.sector === id)`,
    );
    replace(
      'await closeSector(site, actor, id, { discard: discard ?? false })',
      'await protect(site.root,actor.operator ? board.agents.filter(a=>a.sector===id).map(a=>a.id) : [],()=>closeSector(site,actor,id,{discard:discard ?? false}))',
    );
    replace(
      'return mergeSector(site, actor, { id, message, squash: squash ?? false, close: close ?? false });',
      'return protect(site.root,actor.operator && close ? board.agents.filter(a=>a.sector===id).map(a=>a.id) : [],()=>mergeSector(site, actor, { id, message, squash: squash ?? false, close: close ?? false }));',
    );
  }
  if (path === 'ops/sectors.ts') {
    // Closing a sector (including merge-and-close) archives its members.
    source = `import { ordinary } from '../coordination-store.ts';\n` + source;
    replace(
      'await checkEnds(',
      `if (actor.operator) await ordinary(root,...board.agents.filter(a=>a.sector===id).map(a=>a.id));
      await checkEnds(`,
    );
  }
  if (path === 'ops/agents.ts') {
    // Cover removal via sector closure as well as a direct remove call.
    source = `import { protect } from '../coordination-store.ts';\n` + source;
    replace(
      'await recall(site, agents, board.sectors, root);',
      `return protect(root,by ? agents.map(a=>a.id) : [],async () => {
         await recall(site, agents, board.sectors, root);`,
    );
    replace('return left;', 'return left; });');
  }
  if (path === 'server/cells.ts') {
    source = `import { protect } from '../coordination-store.ts';\n` + source;
    replace(
      'const id = `cell-${newId()}`;',
      `return protect(root,operator ? members : [],async () => {
        const id = \`cell-\${newId()}\`;`,
    );
    replace('return { id };\n\t\t\t}),\n\t\tupdateCell:', 'return { id }; });\n      }),\n    updateCell:');
  }
  if (path === 'server/agents.ts') {
    source = `import { protect } from '../coordination-store.ts';\n` + source;
    replace(
      '// First: a model',
      `return protect(root, actor.operator ? [id] : [], async () => {
       // First: a model`,
    );
    replace(
      'await nameSession(id, change.name, root);\n\t\t\t\t}\n\t\t\t\treturn null;',
      `await nameSession(id, change.name, root);\n        }\n        return null; });`,
    );
    replace(
      'await moveAgents(site, actor, ids, sector);',
      'await protect(site.root,actor.operator ? ids : [], () => moveAgents(site, actor, ids, sector));',
    );
    replace(
      'await checkEnds(',
      `return protect(site.root, actor.operator ? board.agents.filter(a=>ids.includes(a.id)).map(a=>a.id) : [],async () => {
       await checkEnds(`,
    );
    replace('return { works };', 'return { works }; });');
    replace(
      'await putBack(site, actor, args)',
      'await protect(site.root,actor.operator ? args.agents.map(a=>a.id) : [],()=>putBack(site,actor,args))',
    );
    replace(
      'const name = await adopt(site, actor, { ...who, session, sector, at: spotOf(args) });',
      'const name = await protect(root,actor.operator ? [session] : [],()=>adopt(site, actor, { ...who, session, sector, at: spotOf(args) }));',
    );
    replace(
      'return stopAll(site, actor, board, there);',
      'return protect(site.root,actor.operator ? there.map(a=>a.id) : [],()=>stopAll(site,actor,board,there));',
    );
    replace(
      'await inTurn(wanted, async ({ id, from, name, role }) => {',
      `await protect(root,wanted.map(a=>a.id),()=>inTurn(wanted, async ({ id, from, name, role }) => {`,
    );
    replace(
      'await nameSession(id, name, root);\n\t\t\t\t});',
      'await nameSession(id, name, root);\n        }));',
    );
  }
  if (path === 'server/whole.ts') {
    source = `import { protect } from '../coordination-store.ts';\n` + source;
    replace(
      'await bringBack(site, actor, [...wanted])',
      'await protect(site.root,[...wanted].map(card=>card.agent.id),()=>bringBack(site,actor,[...wanted]))',
    );
  }
  if (path === 'server/tasks.ts') {
    // Operators can reach agents even without links. Reject whole batches
    // before native link creation, traffic, graph updates or transcript reads.
    source = `import { ordinary, protect } from '../coordination-store.ts';\n` + source;
    replace(
      'if (targets.length === 0)',
      `return protect(root,[from,...targets.map(t=>t.target.id)],async () => {
        if (targets.length === 0)`,
    );
    replace('return null;\n\t\t\t}),\n\t\tassign:', 'return null; });\n      }),\n    assign:');
    replace(
      'await checkHourly(grid, board, tasks.length, root);',
      `return protect(root,[from,...targets.map(t=>t.target.id)],async () => {
       await checkHourly(grid, board, tasks.length, root);`,
    );
    replace(
      'return { tasks: given.map(({ id }) => id) };',
      'return { tasks: given.map(({ id }) => id) }; });',
    );
    replace(
      'const run = await runNow(target.id, root);',
      `await ordinary(root, sessionOfAgent(caller), target.id);
       const run = await runNow(target.id, root);`,
    );
    replace(
      'const model = await modelOf(target.id, root);',
      `const model = await modelOf(target.id, root);
       await ordinary(root, sessionOfAgent(caller), target.id);`,
    );
    source = `import { linkTasks, signal, rejectNotice } from '../trace-links.ts';\n` + source;
    replace('// To a cell:', 'await rejectNotice(from, root);\n        // To a cell:');
    replace(
      'await give(grid, me, given, root);',
      `await linkTasks(grid, from, given, root);
        await give(grid, me, given, root);`,
    );
    if (source.split('report: ({ progress, ...telling }, ctx) =>').length !== 2) throw Error('Review report hook');
    replace(
      'return null;\n\t\t\t}),\n\t\tcheck:',
      `if (telling.state === 'blocked' || telling.state === 'review') await signal(grid, by, telling.state, '', root);
        return null;
      }),
      check:`,
    );
  }
  if (path === 'questions/store.ts') {
    replace(
      'put: method(Asked),',
      'one: method(obj({ id: AskedId }), union([Asked, nul()])), put: method(Asked),',
    );
    replace(
      'put: (asked, ctx) =>',
      `one: ({id}, ctx) => self.tx(async tx => (await tx.get(table, {id}))?.asked ?? null, ctx),
      put: (asked, ctx) =>`,
    );
  }
  // scope:main permits any top-level conversation. Capture the actual tool
  // invocation, never an identity from Matter or the currently selected tab.
  if (path === 'contract.ts') {
    replace('ask: method(obj({ id: AskedId, at: EpochMs,',
      'ask: method(obj({ origin: obj({ main: str(), submission: str() }), id: AskedId, at: EpochMs,');
  }
  if (path === 'questions/tool.ts') {
    source = `import { conversationKey } from '@earendil-works/pi-roam/v1/harness';
      import { LiveDoc } from '@earendil-works/pi-roam/v1/worker';
      import { topLevel } from '@earendil-works/pi-roam/v1/worker/harness';\n` + source;
    replace('run: async (matter, { use, ctx, raising }) => {',
      `run: async (matter, { use, ctx, raising, api }) => {
        const main = conversationKey(api.conversationId);
        const submission = await topLevel(api, raising) ? await api.commit(async tx => {
          const { run } = await tx.doc(LiveDoc, api.conversationId);
          return run?.inputs.length === 1 ? String(run.inputs[0]) : '';
        }, raising) : '';`);
    replace('await use.ask({ id: request,', 'await use.ask({ origin: {main, submission}, id: request,');
  }
  if (path === 'questions/calls.ts') {
    source = `import { signal } from '../trace-links.ts';\n` + source;
    replace('ask: ({ id, at, about, waits, questions }, ctx)',
      'ask: ({ origin, id, at, about, waits, questions }, ctx)');
    replace(
      'const task = await taskAtHand(session, root);',
      `const task = await taskAtHand(session, root);
        await signal(grid, session, 'question', id, root, waits, origin);`,
    );
  }
  // Operators with outstanding delegations, like native task takers, need
  // separate runs for each return. Don't steer unrelated returns into them.
  if (path === 'deliver.ts') {
    source = `import { ordinary } from './coordination-store.ts';\n` + source;
    replace(
      'import { SessionControl } from "@earendil-works/pi-roam/v1/sessions";',
      `import { DMFence } from './dm.ts';`,
    );
    replace(
      'await sent(async () => (await root.get(SessionControl, { session: to })).send(said, root), root);',
      `await sent(async () => {
        const control = await root.get(DMFence, {session:to});
        await ordinary(root,to);
        return control.native(said,root);
      }, root);`,
    );
    replace(
      'how: Pick<Telling, "alone" | "wakes">',
      'how: Pick<Telling, "alone" | "wakes"> & { isolated?: boolean }',
    );
    replace(
      'since: first.at, ...how',
      'since: how.isolated ? null : first.at, alone: how.alone, wakes: how.wakes',
    );
  }
  if (path === 'questions/bringing.ts') {
    replace('alone: boolean,\n\troot: Root,', 'alone: boolean, root: Root, isolated = false,');
    replace('since: one.at,', 'since: isolated ? null : one.at,');
  }
  if (path === 'ops/turns.ts') {
    source = `import { activeFor } from '../trace-links.ts';\n` + source;
    replace(
      'const there = await stillOn(has.tasks, isThere, root);',
      `const there = await stillOn(has.tasks, isThere, root);
      const isolated = (has.asked.length || has.backs.length) && (await activeFor(session, root)).length > 0;`,
    );
    replace('has.asked, has.isAwaited, root', 'has.asked, !!isolated || has.isAwaited, root, !!isolated');
    replace('alone: there.length > 0', 'isolated: !!isolated, alone: !!isolated || there.length > 0');
  }
  return source;
}
