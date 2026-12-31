// Test seam for the unpacked disposable component only. No plugin in the publisher imports this file.
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const installs = new Map();
export function fixtureFor(dir) {
  const fixture = installs.get(dir);
  if (!fixture) throw Error('Missing disposable test installation');
  return fixture;
}

export async function installScopedFixture(dir) {
  const key = `manolo.test.scoped.${randomUUID()}`;
  const rooms = join(dir, 'test-scopes.json');
  const registry = new Map();
  let serial = Promise.resolve();
  // testServer evaluates the server facet in-process. Only its authenticated
  // worker RPC may consult this volatile policy, separated by test home.
  const contract = `
import {method,obj,str,Server,SessionId} from '@earendil-works/pi-roam/v1';
import {kurowirePlugin} from './plugin.ts';
export const Scoped = kurowirePlugin.remote('test-scoped', {
  version:1, params:{}, hostAddress:()=>Server(),admission:obj({session:SessionId}),
  methods:{use:method(obj({nonce:str()}),obj({value:str()}))},
});`;
  const server = `
import {allow,constant,deny,forbidden} from '@earendil-works/pi-roam/v1';
import {ServerRuntime} from '@earendil-works/pi-roam/v1/server';
import {Scoped} from './test-scoped.ts';
export function serveScoped(host){
  host.serve(Scoped, (_,principal,{session},self)=>{
    const runtime=self.registry(ServerRuntime);
    return {use:async ({nonce},ctx)=>{
      const room=globalThis[${JSON.stringify(key)}]?.get(runtime.value.dataDir)?.get(session);
      if(!room || ctx.principal?.kind!=='worker' || ctx.principal.session!==session)throw forbidden('Not scoped');
      return {value:await room(nonce)};
    }};
  },{admit:(_,p)=>constant(p.kind==='worker'?allow({session:p.session}):deny('Worker only'))});
}`;
  const worker = `
import {readFileSync} from 'node:fs';
import {obj,str,forbidden,contribute} from '@earendil-works/pi-roam/v1';
import {hook,ToolTask,WorkerRuntime} from '@earendil-works/pi-roam/v1/worker';
import {kurowirePlugin} from './plugin.ts';
import {invokeReport} from './question-invocation.ts';
import {GridBridge} from './coordination.ts';
import {Scoped} from './test-scoped.ts';
import {gridTool} from './tools/on-grid.ts';
// Only synthetic IDs and role labels; never authority, grants or prompts.
const role=id=>JSON.parse(readFileSync(${JSON.stringify(rooms)},'utf8'))[id];
export function scoped(held,id){
  const name=role(id);
  if(!name)return undefined;
  return [gridTool(held,{
    name,direct:true,description:'One read-only synthetic operation.',parameters:obj({}),answers:obj({code:str()}),
    run:(args,told)=>invokeReport(told,name,async nonce=>{
      const {ctx}=told;
      if(Object.keys(args).length || role(told.desk.me.id)!==name)throw forbidden('Not scoped');
      const {value}=await (await ctx.get(Scoped,{})).use({nonce},ctx);
      if(name==='vpn_observe')return {code:value};
      const result=await (await ctx.get(GridBridge,{})).delegate(JSON.parse(value),ctx);
      return {code:result.state};
    })
  })];
}
export function scopedLock(host){
  let runtime;
  contribute(host,kurowirePlugin.id('fixture-identity'),self=>{runtime=self.registry(WorkerRuntime);});
  return hook(ToolTask,{
  beforeTool:async call=>{
    const name=role(runtime.value.session);
    if(name && (name!==call.name || Object.keys(call.arguments).length))return {block:'Outside diagnostic scope'};
  }
});}`;
  async function patch(path, prefix, replacements) {
    const file = join(dir, path);
    let source = await readFile(file, 'utf8');
    for (const [needle, replacement] of replacements) {
      if (source.split(needle).length !== 2) throw Error(`Review test hook in ${path}`);
      source = source.replace(needle, replacement);
    }
    await writeFile(file, prefix + '\n' + source);
  }
  await writeFile(rooms, '{}', { flag: 'wx', mode: 0o600 });
  for (const [path, source] of Object.entries({
    'test-scoped.ts': contract,
    'test-worker.ts': worker,
    'test-server.ts': server,
  }))
    await writeFile(join(dir, path), source, { flag: 'wx' });
  await patch('server.ts', `import {serveScoped} from './test-server.ts';`, [
    ['serveCoordination(host);', 'serveCoordination(host); serveScoped(host);'],
  ]);
  // Check again at the real delegate RPC. An ordinary grant cannot stand in
  // for the active scoped invocation, nor can a replacement generation.
  await patch('coordination-server.ts', `import {readFileSync as testRoles} from 'node:fs';`, [
    [
      'withGrant(grid, ctx, (binding, root) => transfer(binding, request, root, task, queueMinutes))',
      `withGrant(grid, ctx, async (binding, root) => {
      const room=globalThis[${JSON.stringify(key)}]?.get(runtime.value.dataDir)?.get(agent);
      if(!room && JSON.parse(testRoles(${JSON.stringify(rooms)},'utf8'))[agent])throw denied();
      if(room)await room.delegate({grid,request,task,queueMinutes},binding);
      return transfer(binding, request, root, task, queueMinutes);
    })`,
    ],
  ]);
  // Strengthen only the two disposable tool proofs. Queue.context alone
  // reports a sole input even while a pending steer waits in the inbox.
  await patch('queue.ts', '', [
    [
      'provesReport(report,conversationKey(at.id),submission);',
      `provesReport(report,conversationKey(at.id),submission) && await (async()=>{
      if(!['vpn_delegate','vpn_observe'].includes(report.call))return true;
      const run=live.run;
      if(run?.first===undefined || run.inputs.length!==1 || live.runFailure ||
         (await tx.doc(InboxDoc,at.id)).items.length || reserved(runtime.value.dir))return false;
      const id=run.inputs[0];
      const sub=await tx.submission(id);
      if(sub?.type!=='input' || sub.status!=='placed' || sub.id!==id || sub.conversationId!==at.id ||
         sub.entry!==run.first || !sub.requestId)return false;
      const receipt=await tx.submissionByRequest(at.id,sub.requestId);
      const who=inputAuthor(await tx.entry(run.first));
      return receipt?.type==='input' && receipt.status==='placed' && receipt.id===id && receipt.entry===run.first &&
        who?.kind==='plugin' && who.plugin===kurowirePlugin.name &&
        who.name===(report.call==='vpn_delegate'?'Scoped request':'Cross-grid delegation') &&
        provesReport(report,conversationKey(at.id),String(id));
    })();`,
    ],
  ]);
  await patch('worker.ts', `import {scoped,scopedLock} from './test-worker.ts';`, [
    ['hooks: [dmFence(host), ...NOTE_LOCK]', 'hooks: [dmFence(host), scopedLock(host), ...NOTE_LOCK]'],
    ['tools: [...sharedTools(held),', 'tools: scoped(held,desk.me.id) ?? [...sharedTools(held),'],
  ]);
  globalThis[key] = registry;
  installs.set(dir, {
    registry,
    rooms,
    register(write) {
      serial = serial.then(() => write(rooms));
      return serial;
    },
    close() {
      delete globalThis[key];
      installs.delete(dir);
    },
  });
}
