// See ./proof.md. Build only in a freshly allocated scratch directory.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { patch, replace } from './patch.mjs';

if (import.meta.main && process.argv.length > 2) {
  assert.deepEqual(process.argv.slice(2), ['proof']);
  process.umask(0o077);
  await import('../../assistant/kurowire/managed/lead-enrollment.ts');
  for (const scope of ['MD', 'Home Ops', 'Personal Brand']) run(scope);
}

function run(scope) {
  const root = resolve(import.meta.dirname, '../..');
  const tmp = mkdtempSync('/tmp/lh.');
  try {
    for (const name of ['pi-roam', 'pi-durable', 'pi-ai'])
      assert.equal(JSON.parse(readFileSync(join(root, 'node_modules/@earendil-works', name, 'package.json'))).version, '1.12.0');
    const copy = file => cpSync(join(root,file), join(tmp,file), { recursive:true, verbatimSymlinks:true });
    copy('node_modules');
    patch(tmp);
    for (const file of ['updates','assistant/kurowire','assistant/plugin','assistant/broker/external','bridge','test/lead-window/worker.ts']) copy(file);
    cpSync(new URL('./authority.mjs',import.meta.url),join(tmp,'authority.mjs'));
    const read = path => readFileSync(new URL(path,import.meta.url),'utf8');
    let source = read('../lead-window/run.mjs');
    const start = source.indexOf('  if (negative) {');
    const end = source.indexOf('\n}\ntry {\n  await run();');
    assert.ok(start > 0 && end > start);
    source = source.slice(0,start) + read('./cases.txt') + source.slice(end);
    source = replace(source, "scope: 'MD', mode: 'rolling'", `scope: ${JSON.stringify(scope)}, mode: 'rolling'`);
    source = replace(source, "  async function restart() {", `  await (await import("../../authority.mjs")).initialize({identity,stock:[stock,altStock,sibling],ownerId:by.person,temp});
  async function restart() {`);
    source = replace(source, '    await f.submit({', `    if (options.syntheticNewTask) writeFileSync('facts.pending', JSON.stringify({
      session, owner:by.person, generation:1, conversation:1, request:'sessions:'+by.person+':'+mark, kind:'synthetic-new-task',
    }), {flag:'wx'});
    await f.submit({`);
    source = replace(source, "['retry', 'overflow'].includes(kind)", "['retry', 'overflow','denial'].includes(kind)");
    source = replace(source, "message: kind === 'overflow'", "message: kind === 'denial' ? 'Lead request withheld' : kind === 'overflow'");
    source = replace(source, "!payload.includes('DECISION_42')", "!payload.includes('OWNER_ORIGINAL')");
    source = replace(source, '    original\n      .replace(', `    original
      .replace('const plan = projectWindow(view, messages, run.first, previous, marks, model);',
        'const plan = projectWindow(view, messages, run.first, previous, marks, mode().small ? { contextWindow: 1100, maxTokens: 100 } : model);')
      .replace(`);
    const worker = join(tmp,'test/lead-window/worker.ts');
    writeFileSync(worker, replace(readFileSync(worker,'utf8'), "if (state().observerFault", `if (state().lateFault) throw Error('late hook fault');
              if (state().probe && session === state().binding.session) {
                const model = api.models.getModel(state().binding.provider, 'faux-1');
                const response = await api.models.completeSimple(model, {messages:[{role:'user', content:'REPLAY',timestamp:0}]},
                  {signal:new AbortController().signal,maxTokens:1});
                if (response.stopReason === 'error') record({kind:'replayDenied'});
              }
              if (state().observerFault`));
    writeFileSync(worker, replace(readFileSync(worker,'utf8'), `beforeProviderRequest: async ({ payload }) =>
              state().rewrite ? { payload: { ...payload, messages: [] } } : undefined,`,
      `beforeProviderRequest: async ({ payload }) => {
        if (state().pauseDispatch) {
          record({kind:'dispatchBarrier'});
          for (let i=0;i<200 && state().pauseDispatch;i++) await new Promise(resolve=>setTimeout(resolve,10));
          if (state().pauseDispatch) throw Error('Timed out waiting for withdrawal');
        }
        return state().rewrite ? {payload:{...payload,messages:[]}} : undefined;
      },`));
    writeFileSync(join(tmp,'test/lead-window/proof.mjs'),source);
    const child = spawnSync(process.execPath,['--import','@earendil-works/pi-roam/v1/testing/register','test/lead-window/proof.mjs','--negative'],{
      cwd:tmp, env:{ HOME:tmp, PATH:'/usr/bin:/bin', TMPDIR:tmp, XDG_RUNTIME_DIR:tmp }, timeout:120000, encoding:'utf8',
    });
    if (child.status !== 0) console.error('Host proof failed', scope, child.signal ?? child.status);
    assert.equal(child.status,0);
    assert.match(child.stdout,/PASS host/);
    console.log(scope, child.stdout.trim());
  } finally { rmSync(tmp,{recursive:true,force:true}); }
}
