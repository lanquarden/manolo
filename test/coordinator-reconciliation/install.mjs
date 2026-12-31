// Changes only the temporary testServer copy. Stop on publisher/source drift.
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
export async function install(dir) {
  async function patch(name, edits) {
    const path = join(dir, name);
    let source = await readFile(path, 'utf8');
    for (const [marker, insert] of edits) {
      if (source.split(marker).length !== 2) throw Error(`Unexpected ${name}`);
      source = source.replace(marker, () => insert + marker);
    }
    await writeFile(path, source);
  }
  await patch('trace-store.ts', [
    [
      'const Graph =',
      `// Private checklist for explicitly enrolled, fresh, one-shot direct routes.
 const intentFields={request:str(),ref:str(),generation:str(),agent:SessionId,operator:SessionId,target:ThingId,
   expires:EpochMs,revision:int(),state:str()};const Intent=obj(intentFields);
 const Checklist=kurowirePlugin.table('fixture-checklist',{version:1,columns:intentFields,key:['request']});
 `,
    ],
    [
      '    forQuestion: method',
      `    arm:method(Intent,bool()),
    inspect:method(obj(key),nullable(Intent)),
    pendingRefs:method(obj({}),arr(str())),
    available:method(obj({...key,ref:str(),revision:int()}),bool()),
 `,
    ],
    ['    const channels =', `    const checklist=self.table(Checklist);\n`],
    [
      '      forQuestion: (key',
      `      arm:(item,ctx)=>self.tx(async tx=>{
        if(item.state!=='armed'||item.revision!==-1||item.expires<=epochNow()||await tx.get(table,{request:item.request})||await tx.get(checklist,{request:item.request}))return false;
        tx.put(checklist,item);return true;
      },ctx),
      inspect:(key,ctx)=>self.tx(async tx=>await tx.get(checklist,key)??null,ctx),
      pendingRefs:(_,ctx)=>self.tx(async tx=>{
        const refs=[];
        for await(const item of tx.rows(checklist,query(Checklist)))if(item.state==='pending'&&item.expires>epochNow())refs.push(item.ref);
        return refs;
      },ctx),
      available:({request,ref,revision},ctx)=>self.tx(async tx=>{
        const item=await tx.get(checklist,{request}),row=await tx.get(table,{request});
        if(!item||item.state!=='pending'||item.ref!==ref||item.expires<=epochNow()||item.revision!==revision||!row||row.active||row.revision!==revision||
          (await tx.get(tickets,{request}))?.phase!=='accepted')return false;
        for await(const other of tx.rows(table,active()))if([other.agent,other.operator].some(id=>id===item.agent||id===item.operator))return false;
        tx.put(checklist,{...item,state:'result-available'});return true;
      },ctx),
 `,
    ],
    [
      "            if (finished && ticket?.phase === 'queued')",
      `            // Inside the same native settle CAS. Admission is NOT a completed notice.
            const item=await tx.get(checklist,{request});
            if(item?.state==='armed'&&item.expires>epochNow()&&finished&&ticket?.phase==='accepted'&&
               row.generation===item.generation&&row.agent===item.agent&&row.target===item.target&&row.operator===item.operator&&
               row.graph.links.length===2&&row.graph.links[1]?.kind===leadPrefix+'complete'&&
               !row.graph.delivered.length&&delivered.length===1&&delivered[0]===leadPrefix+'complete:1')
              tx.put(checklist,{...item,state:'pending',revision:revision+1});
 `,
    ],
  ]);
  await patch('queue-contract.ts', [
    [
      '      proveQuestion: method',
      `      fixtureReceipt:method(obj({main:str(),request:str(),notice:bool(),owner:str(),dispatch:str()}),obj({entry:int(),answer:int()})),\n`,
    ],
  ]);
  await patch('queue.ts', [
    [
      'proveQuestion:async',
      `fixtureReceipt:async({main:pin,request,notice,owner,dispatch},ctx)=>{
      const at=sure(await main(ctx));
      return at.durable.commit(async tx=>{
        const id=at.id,s=settings.value,live=await tx.doc(LiveDoc,id);
        if(!s?.known||s.ended||s.main!==pin||conversationKey(id)!==pin||at.open.closing||harness.value!==at.open||
           reserved(runtime.value.dir)||live.run||live.runFailure||(await tx.doc(InboxDoc,id)).items.length||await awaitsSubagent(tx))
          throw forbidden('Not idle');
        const conversations=await tx.scanConversations({},2);
        if(conversations.items.length!==1||conversations.items[0]?.id!==id)throw forbidden('Other conversation');
        const sub=await tx.submissionByRequest(id,request);
        if(sub?.type!=='input'||sub.status!=='done'||sub.requestId!==request||sub.conversationId!==id||!Number.isSafeInteger(sub.entry)||!Number.isSafeInteger(sub.answer)||sub.answer<=sub.entry)
          throw forbidden('Missing receipt');
        const page=await tx.scanEntries({conversationId:id,order:'ascending',minEntryId:sub.entry},64);
        const who=inputAuthor(page.items[0]);
        if(page.items.length>=64||page.items[0]?.id!==sub.entry||page.items.at(-1)?.id!==sub.answer||
          who?.kind!=='plugin'||who.plugin!==kurowirePlugin.name||who.name!==(notice?'Cross-grid status':'Cross-grid delegation')||
          page.items.slice(1).some(e=>inputAuthor(e)||e.model?.some(m=>m.role==='user'))||
          page.items.at(-1)?.model?.[0]?.stopReason!=='stop')throw forbidden('Ambiguous receipt');
        if(!notice&&(await tx.scanEntries({conversationId:id,order:'ascending'},1)).items[0]?.id!==sub.entry)
           throw forbidden('Not a fresh Lead');
        if(notice){
          // Fresh source session, exactly the owner's one scripted dispatch before
          // the notice. The pre-authorized operation is fixed, never parsed from chat.
          const initial=await tx.submissionByRequest(id,'sessions:'+owner+':owner-start');
          if(initial?.type!=='input'||initial.status!=='done'||initial.answer>=sub.entry)throw forbidden('Missing dispatch');
          const before=await tx.scanEntries({conversationId:id,order:'ascending',maxEntryId:sub.entry-1},64);
          const authors=before.items.map(inputAuthor).filter(Boolean);
          const messages=before.items.flatMap(e=>e.model??[]);
          const calls=messages.filter(m=>m.role==='assistant').flatMap(m=>m.content.filter(p=>p.type==='toolCall'));
          const results=messages.filter(m=>m.role==='toolResult');
          if(before.items.length>=64||before.items[0]?.id!==initial.entry||before.items.at(-1)?.id!==initial.answer||
             authors.length!==1||authors[0].kind!=='person'||authors[0].person!==owner||
             messages.filter(m=>m.role==='user').length!==1||calls.length!==1||calls[0].name!=='codemode'||
             calls[0].arguments.code!==dispatch||results.length!==1||results[0].toolCallId!==calls[0].id||results[0].isError)
            throw forbidden('Unverified dispatch');
        }
        return {entry:sub.entry,answer:sub.answer};
      },ctx);
    },\n    `,
    ],
  ]);
}
