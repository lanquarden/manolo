// Byte-pinned disposable host only. See ./proof.md.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, cpSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';

export function replace(text, key, value) {
  assert.equal(text.split(key).length, 2, `Host drift: ${key}`);
  return text.replace(key, () => value);
}
export function patch(root) {
  assert.match(root, /^\/tmp\/(lh|iw)\.[A-Za-z0-9]{6}$/);
  assert.equal(realpathSync(root),root);
  assert.equal(statSync(root).mode & 0o077,0);
  const roam = join(root, 'node_modules/@earendil-works/pi-roam');
  assert.equal(realpathSync(roam),roam);
  function edit(file, hash, edits, prefix = '') {
    const path = join(roam, file);
    assert.equal(realpathSync(path),path);
    assert.equal(statSync(path).nlink,1);
    let source = readFileSync(path, 'utf8');
    assert.equal(createHash('sha256').update(source).digest('hex'), hash);
    for (const [key, value] of edits) source = replace(source, key, value);
    writeFileSync(path, prefix + source);
  }
  cpSync(new URL('../../assistant/kurowire/managed/lead-enrollment.ts', import.meta.url), join(root,'lead-enrollment.ts'));
  cpSync(new URL('./evidence.mjs', import.meta.url), join(root,'evidence.mjs'));
  cpSync(new URL('./gate.mjs', import.meta.url), join(roam,'dist/gate.mjs'));
  edit('dist/worker.js','0041b12b059bbe4f105f066516c2130a30574c60d901c298c727e75257034509',[
    ['function workerCoreFacet(runtime){',`function workerCoreFacet(runtime){
      const lead=makeLeadGate(runtime.session,openLeadAuthority());
      Object.defineProperty(globalThis,'__offlineLead',{value:lead});`],
    ['runtime.report(error,{kind:"host",callback:"env"})', `if(!globalThis.__offlineLead.stock())return failModelError(runtime,'Lead request withheld',context);runtime.report(error,{kind:"host",callback:"env"})`],
    ['let input={conversationId,agent,env,shown:', 'let leadFault=false,input={conversationId,agent,env,shown:'],
    ['shown,(error,section2)=>runtime.report(error,{kind:"extension",...optionalExtension(sectionExtension(agent,section2.key))}),context),entry2=',
     'shown,(error,section2)=>{leadFault=true;runtime.report(error,{kind:"extension",...optionalExtension(sectionExtension(agent,section2.key))})},context);if(leadFault&&!globalThis.__offlineLead.stock())return failModelError(runtime,"Lead request withheld",context);let entry2='],
    ['function deliver2(host3,notes,context){','function deliver2(host3,notes,context){globalThis.__offlineLead.ended(notes);'],
    ['threshold=compacted===void 0?', 'threshold=globalThis.__offlineLead.stock()&&compacted===void 0?'],
    ['compaction=overflow&&compacted===void 0?', 'compaction=globalThis.__offlineLead.stock()&&overflow&&compacted===void 0?'],
    ...['phases:{select:async(task,runtime,context)=>{if(cutOffTooOften(task,runtime))return failCutOff(runtime,task,context);',
        'summarize:async(task,runtime,context)=>{if(cutOffTooOften(task,runtime))return failCutOff(runtime,task,context);']
      .map(key => [key, key + 'if(!globalThis.__offlineLead.stock())return complete(runtime,context);']),
    ['messages2=view2.messages;await runtime.hooks.each("beforeRequest"',`messages2=view2.messages;
      if(!globalThis.__offlineLead.begin(runtime,ref,attempt))return failModelError(runtime,'Lead request withheld',context);
      await runtime.hooks.each("beforeRequest"`],
    ['let options={...streamOptions,signal:runtime.signal,telemetry:context.telemetry,sessionId:await ensureProviderSessionId(runtime,context)',
     `if(!globalThis.__offlineLead.ready(runtime,model,messages2))return failModelError(runtime,'Lead request withheld',context);
      let options={...streamOptions,signal:runtime.signal,telemetry:context.telemetry,sessionId:await ensureProviderSessionId(runtime,context)`],
    ['let message=await runtime.models.fetchDeferred(',`if(!globalThis.__offlineLead.stock())return failModelError(runtime,'Lead request withheld',context);let message=await runtime.models.fetchDeferred(`],
    ['if(invocation.controller.signal.aborted)throw error;this.#report(error,{kind:"extension_error"',
     `if(!globalThis.__offlineLead.stock()&&(name2==='beforeRequest'||name2==='beforeProviderRequest'))globalThis.__offlineLead.fault(invocation.controller.signal);
      if(invocation.controller.signal.aborted)throw error;this.#report(error,{kind:"extension_error"`],
  ], `import {gate as makeLeadGate} from './gate.mjs';import {openLeadAuthority} from '../../../../authority.mjs';\n`);
  edit('plugins/providers/held-provider.ts','a635b91e71a441ccd22e73c64716477c2db36608039100c952b861754ea6652e',[
    ['return {\n\t\tid: thing,','return globalThis.__offlineLead.register({\n\t\tid: thing,'],
    ['return stream;\n\t\t},\n\t};','return stream;\n\t\t},\n\t});'],
    ['const level = clampThinkingLevel(sent,',`globalThis.__offlineLead.code(code);const level = clampThinkingLevel(sent,`],
    ['const asked = retained(options);',`globalThis.__offlineLead.held(options?.signal, thing, model, context.messages);
      const asked = retained(options);`],
    ['later(model, options, bound ? {} : undefined,',`globalThis.__offlineLead.stock() ? later(model, options, bound ? {} : undefined,`],
    ['code.stream(sent, context, retained(sentOptions)),\n\t\t\t),',`code.stream(sent, context, retained(sentOptions)),
      ) : (()=>{throw Error('Lead request withheld')})(),`],
    ['const now = definedNow(model.id).model;',`if(!globalThis.__offlineLead.stock())throw Error('Lead request withheld');const now = definedNow(model.id).model;`],
  ]);
  // Workers receive the gate at core facet construction. This shared chunk
  // also loads outside the worker (no session) in the unmodified test server.
  edit('dist/chunks/chunk-GJYRHJZF.js','304b8a5ad544c45ae178c7d1da374141291f9a493795723900d8c943a9e67361',[
    ['return provider2.streamSimple(requestModel,transcript,requestOptions)',
     `globalThis.__offlineLead?.authorize(provider2,requestModel,transcript,requestOptions?.signal);return provider2.streamSimple(requestModel,transcript,requestOptions)`],
    ...['}stream(model2,context,options){','}streamDeferred(model2,handle,options){',
        'async cancelDeferred(model2,handle,options){','async generateImages(model2,context,options){','async classify(model2,context,options){']
      .map(key => [key, key+`if(globalThis.__offlineLead&&!globalThis.__offlineLead.stock())throw Error('Lead request withheld');`]),
  ]);
  edit('plugins/providers/cache-warming.ts','13890b109a4e2df9cd970293eab179dd3e1012d3deedcce1e722488a33750bb0',[
    ['this.#start(api.conversationId, message);', 'if(globalThis.__offlineLead.stock())this.#start(api.conversationId, message);'],
    ['async #refresh(run: Run): Promise<void> {',`async #refresh(run: Run): Promise<void> {
      if (!globalThis.__offlineLead.stock()) { this.#stop(run); return; }`],
  ]);
}
