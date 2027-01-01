import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { evidence } from './evidence.mjs';
import { gate } from './gate.mjs';

const session = 'target', owner = 'owner', request = 'sessions:owner:task';
const binding = {session,model:'fake',provider:'one',grid:'grid',workspace:'workspace',scope:'MD',endpoint:'http://127.0.0.1:1/v1'};
const model = {id:'fake',provider:'one',baseUrl:binding.endpoint,api:'openai-completions'};
function setup(t) {
  const tmp = mkdtempSync('/tmp/lhe.');
  t.after(()=>rmSync(tmp,{recursive:true,force:true}));
  const path = tmp+'/facts';
  writeFileSync(path,JSON.stringify({session,sequence:0,completed:[],refused:[]}));
  const approve = patch => writeFileSync(path+'.pending',JSON.stringify({request,session,owner,conversation:1,
    generation:1,kind:'synthetic-new-task',...patch}));
  const open = () => evidence(path,session,owner);
  return {approve,open};
}

test('no contradictory question, worker, wrong owner, missing or restored receipt can retire an input', t=>{
  const {approve,open} = setup(t);
  const facts = open();
  assert.equal(facts.claim(session,1,owner,request,1),false);
  for (const id of ['inputs:person:owner:kurowire:asked:fixture:0','agent:owner:task','sessions:other:task']) {
    approve({request:id});
    assert.equal(facts.claim(session,1,owner,id,1),false);
  }
  approve({owner:'other'});
  assert.equal(facts.claim(session,1,'other',request,1),false);
  approve();
  assert.equal(facts.claim(session,1,owner,request,2),false);
  assert.equal(facts.claim(session,1,owner,request,1),true);
  approve();
  assert.equal(open().claim(session,2,owner,request,1),false);
});

test('a matching provider error or a fault after overflow does not prove a pre-send veto', t=>{
  const {approve,open} = setup(t);
  const facts = open();
  const g = gate(session,{...facts,stock:()=>false,prepare:()=>({kind:'target',permit:{},generation:1,binding})});
  const end = (taskId,first) => g.ended([{conversationId:1,end:{taskId,first,reason:'model_error',detail:'Lead request withheld'}}]);
  const runtime = {taskId:1,conversationId:1,signal:new AbortController().signal};
  const ref = {provider:model.provider,modelId:model.id};
  assert.ok(g.begin(runtime,ref,1));
  g.seal(runtime.signal,binding,[],()=>true);
  assert.ok(g.ready(runtime,model,[]));
  end(1,1);
  approve();
  runtime.taskId = 2;
  assert.ok(g.begin(runtime,ref,1));
  g.overflow(runtime.signal,2,owner,request);
  g.fault(runtime.signal);
  assert.equal(g.ready(runtime,model,[]),false);
  end(2,2);
  assert.deepEqual(facts.recovery(session,1,1).evidence.refused,[]);
});

test('no context or preparation, alternate registrations, stale generations and refresh signals fail closed',()=>{
  assert.throws(()=>gate(undefined,{}));
  const g = gate(session,{stock:()=>false,prepare:()=>({kind:'target',permit:{},generation:1,binding})});
  const runtime = {conversationId:1,signal:new AbortController().signal};
  const ref = {provider:model.provider,modelId:model.id};
  assert.equal(g.begin({...runtime,conversationId:'1'},ref,1),false);
  assert.equal(g.begin(runtime,{...ref,provider:'two'},1),false);
  assert.ok(g.begin(runtime,ref,1));
  let current = true;
  g.seal(runtime.signal,binding,[],()=>current);
  assert.ok(g.ready(runtime,model,[]));
  const route = {id:'one',streamSimple(){}};
  assert.throws(()=>g.authorize(route,model,{messages:[]},runtime.signal));
  g.register(route);
  assert.throws(()=>g.authorize(route,model,{messages:[]},new AbortController().signal));
  current = false;
  assert.throws(()=>g.authorize(route,model,{messages:[]},runtime.signal));
});

test('enrollment start rechecks recovery and consumes the signal even if the revision changed', async ()=>{
  let revision = 1, entries = 0;
  const g = gate(session, {
    stock:()=>false,
    prepare:()=>({kind:'target',permit:{},generation:1,binding}),
    dispatch(_permit,route,start) {
      assert.deepEqual(route,{...binding,conversation:'1'});
      entries++;
      revision++;
      start();
    },
  });
  const signal = new AbortController().signal;
  const runtime = {conversationId:1,signal};
  assert.ok(g.begin(runtime,{provider:model.provider,modelId:model.id},1));
  g.seal(signal,binding,[],()=>revision===1);
  assert.ok(g.ready(runtime,model,[]));
  const provider = g.register({id:'one',streamSimple(){}});
  g.authorize(provider,model,{messages:[]},signal);
  g.held(signal,'one',model,[]);
  const transport = g.transport(signal,model);
  transport.payload({messages:[]});
  const invoke = () => transport.fetch(binding.endpoint+'/chat/completions',{method:'POST',body:'{"messages":[]}'});
  await assert.rejects(invoke,/Lead request withheld/);
  await assert.rejects(invoke,/Lead request withheld/);
  assert.equal(entries,1);
});
