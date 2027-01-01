import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

// Only the unpacked test copy. Nothing imports this from the publisher.
export async function install(dir) {
  const key = `manolo.test.audit-report.${randomUUID()}`;
  const bindings = new Map();
  const files = {
    'fixture-report.ts': `import {arr,bool,int,method,obj,oneOf,Server,str} from '@earendil-works/pi-roam/v1';
import {kurowirePlugin} from './plugin.ts';
const Ref=str({min:36,max:36});
const Topic=oneOf('coverage','failures');
const State=oneOf('pending','acknowledged','retrieved','revoked');
export const Reports=kurowirePlugin.remote('fixture-report',{version:1,params:{},hostAddress:()=>Server(),admission:obj({}),methods:{
  list:method(obj({}),arr(obj({ref:Ref,topic:Topic,state:State}),{max:16})),
  request:method(obj({topic:Topic})),
  retrieve:method(obj({ref:Ref}),obj({status:oneOf('observed','incomplete'),scanned:int(),failures:int(),gaps:bool(),evidence:arr(Ref,{max:32})})),
  evidence:method(obj({ref:Ref,key:Ref}),obj({kind:oneOf('failure'),label:oneOf('Synthetic worker failure')})),
  revoke:method(obj({ref:Ref})),
}});`,
    'fixture-report-server.ts': `import {callerKeyOf,constant,deny,forbidden} from '@earendil-works/pi-roam/v1';
import {admitOwner,OwnerAccess,ServerRuntime} from '@earendil-works/pi-roam/v1/server';
import {Reports} from './fixture-report.ts';
import {SignIns} from '@earendil-works/pi-roam/v1/server/sign-in';
function no(){throw forbidden('Report unavailable');}
export function serveReports(host){
  host.serve(Reports,(_params,principal,_admitted,self)=>{
    const runtime=self.registry(ServerRuntime);
    async function perform(ctx,fn){
      const p=ctx.principal;
      if(principal.kind!=='person'||p?.kind!=='person'||!p.signIn||p.person!==principal.person)no();
      const value=globalThis[${JSON.stringify(key)}]?.get(runtime.value.dataDir);
      if(!value)no();
      const access=await ctx.get(OwnerAccess,{callerKey:callerKeyOf(p)});
      const signIns=await ctx.get(SignIns,{});
      const page=await signIns.rows.ofPersonByLastUse.page({person:p.person},32,ctx);
      if(page.next||!page.items.some(row=>row.signIn===p.signIn))no();
      function check(){
        if(ctx.abortSignal?.aborted||access.state.value.kind!=='live'||!access.owner.value||
          globalThis[${JSON.stringify(key)}]?.get(runtime.value.dataDir)!==value)no();
      }
      check();
      const actor=Object.freeze({home:value.home,person:p.person,signIn:p.signIn});
      try{return fn(value,actor); }catch{no();}
    }
    return {
      list:(_,ctx)=>perform(ctx,(v,a)=>v.ledger.list(a)),
      request:({topic},ctx)=>perform(ctx,(v,a)=>{
        const reservation=v.ledger.reserve(a,topic);
        if(reservation)v.launch(a,reservation);
        return null;
      }),
      retrieve:({ref},ctx)=>perform(ctx,(v,a)=>{
        const {status,scanned,failures,gaps,evidence}=v.ledger.retrieve(a,ref);
        return {status,scanned,failures,gaps,evidence};
      }),
      evidence:({ref,key},ctx)=>perform(ctx,(v,a)=>v.ledger.evidence(a,ref,key)),
      revoke:({ref},ctx)=>perform(ctx,(v,a)=>{v.ledger.revoke(a,ref);return null;}),
    };
  },{admit:(args,p,self)=>p.kind==='person'&&p.signIn?admitOwner(args,p,self):constant(deny('Report unavailable'))});
}`,
    'today/fixture-report-view.tsx': `import {useEffect,useRef,useState} from 'react';
import {useAction,useHeld} from '@earendil-works/pi-roam/v1/web';
import {Reports} from '../fixture-report.ts';
const topics={coverage:'Coverage',failures:'Failures'};
const labels={pending:'Pending — not delivered; no automatic retry',acknowledged:'Worker acknowledged — report not retrieved',retrieved:'Report retrieved',revoked:'Revoked'};
export function AuditReports(){
  const hold=useHeld(Reports,{},[]), held=hold.kind==='ready'?hold.held:undefined;
  const {overlap}=useAction(held);
  const [rows,setRows]=useState([]),[status,setStatus]=useState('loading'),[report,setReport]=useState(null),[detail,setDetail]=useState(null);
  const version=useRef(0);
  function update(op, select){
    const n=++version.current;
    setStatus('loading');setRows([]);setReport(null);setDetail(null);
    if(!held){setStatus('unavailable');return;}
    void overlap(async ctx=>{
      const selected=op?await op(held.plain,ctx):null;
      return {selected,rows:await held.plain.list({},ctx)};
    }).then(result=>{
      if(n!==version.current)return;
      if(result.kind==='done'){
        setRows(result.value.rows);setStatus('ready');select?.(result.value.selected,result.value.rows);
      }else setStatus('unavailable');
    });
  }
  useEffect(()=>{update();return()=>{version.current++;};},[held,overlap]);
  return <section data-audit-reports data-status={status}>
    <h2>Offline Auditor reports</h2>
    <p>Synthetic evidence only. A request uses one fresh worker; it is not an investigation grant.</p>
    {status==='unavailable'&&<p>Reports unavailable</p>}
    {status==='ready'&&Object.entries(topics).map(([topic,label])=>
      <button key={topic} disabled={rows.some(r=>r.topic===topic)} onClick={()=>update((api,ctx)=>api.request({topic},ctx))}>Request {label} report</button>)}
    <button disabled={!held} onClick={()=>update()}>Refresh reports</button>
    <ul>{rows.map(row=><li key={row.ref}>
      <strong>{topics[row.topic]}</strong> · {labels[row.state]}
      {['acknowledged','retrieved'].includes(row.state)&&<button onClick={()=>update((api,ctx)=>api.retrieve({ref:row.ref},ctx),(body,current)=>{if(current.some(r=>r.ref===row.ref&&r.state==='retrieved'))setReport({ref:row.ref,body});})}>Retrieve {topics[row.topic]} report</button>}
      {row.state!=='revoked'&&<button onClick={()=>update((api,ctx)=>api.revoke({ref:row.ref},ctx))}>Revoke {topics[row.topic]} report</button>}
    </li>)}</ul>
    {held&&report&&<div data-audit-report-detail>
      <p>{report.body.gaps?'Coverage incomplete':'Observed'} · {report.body.scanned} scanned · {report.body.failures} failures</p>
      {report.body.evidence.map((key,i)=><button key={key} onClick={()=>update((api,ctx)=>api.evidence({ref:report.ref,key},ctx),(x,current)=>{if(current.some(r=>r.ref===report.ref&&r.state==='retrieved')){setReport(report);setDetail(x);}})}>Review evidence {i+1}</button>)}
      {detail&&<p>{detail.label}</p>}
    </div>}
  </section>;
}`,
  };
  for (const [file, text] of Object.entries(files)) await writeFile(join(dir, file), text, { flag: 'wx' });
  async function patch(file, header, needle, replacement) {
    const path = join(dir, file), before = await readFile(path, 'utf8');
    if (before.split(needle).length !== 2) throw Error(`Review report fixture insertion in ${file}`);
    await writeFile(path, `${header}\n${before.replace(needle, replacement)}`);
  }
  await patch('server.ts', `import {serveReports} from './fixture-report-server.ts';`,
    'servePersonalDM(host);', 'servePersonalDM(host); serveReports(host);');
  await patch('today/web.tsx', `import {AuditReports} from './fixture-report-view.tsx';`,
    '<h1>Today</h1>', '<h1>Today</h1><AuditReports />');
  globalThis[key] = bindings;
  return { bind(dir, value) { bindings.set(dir, value); }, unbind(dir) { bindings.delete(dir); }, close() { delete globalThis[key]; } };
}
