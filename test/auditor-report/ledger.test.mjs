import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { openLedger } from './ledger.mjs';

const owner=Object.freeze({home:'a',person:'owner',signIn:'browser'});
const denied=fn=>assert.throws(fn,/Report unavailable/);
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'issuer-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'private.sqlite');
  return {path,db:openLedger(path,owner.home,{create:true})};
}

test('exact issuer report, non-authorizing IDs and explicit retrieval after reopen',t=>{
  const {path,db}=fixture(t);
  const a=db.reserve(owner,'coverage'),b=db.reserve(owner,'failures');
  assert.equal(db.reserve(owner,'failures'),null);
  denied(()=>db.acknowledge(owner,a.ref,b.report));
  assert.throws(()=>db.acknowledge(owner,b.ref,{...b.report,gaps:true}),/invalid synthetic report/);
  denied(()=>db.retrieve(owner,b.ref));
  assert.equal(db.list(owner)[1].state,'pending');
  db.acknowledge(owner,b.ref,structuredClone(b.report));
  denied(()=>db.evidence(owner,b.ref,b.report.evidence[0]));
  db.close();
  denied(()=>openLedger(path,'wrong'));
  const opened=openLedger(path,owner.home);
  try {
    assert.equal(opened.list(owner)[1].state,'acknowledged');
    const ref=b.ref, [key]=b.report.evidence;
    for (const actor of [undefined,{...owner,home:'b'},{...owner,person:'guest'},{...owner,signIn:'later'}]) {
      denied(()=>opened.retrieve(actor,ref));
      denied(()=>opened.evidence(actor,ref,key));
    }
    assert.deepEqual(opened.retrieve(owner,ref),b.report);
    denied(()=>opened.evidence(owner,ref,a.report.reportId));
    assert.deepEqual(opened.evidence(owner,ref,key),{kind:'failure',label:'Synthetic worker failure'});
    opened.revoke(owner,ref);
  } finally {opened.close();}
  const revoked=openLedger(path,owner.home);
  try {
    denied(()=>revoked.retrieve(owner,b.ref));
    denied(()=>revoked.acknowledge(owner,b.ref,b.report));
    assert.equal(revoked.reserve(owner,'failures'),null);
    assert.equal(revoked.reserve(owner,'coverage'),null);
    denied(()=>revoked.retrieve(owner,a.ref));
  } finally {revoked.close();}
});

test('missing issuer storage does not create acceptance authority',t=>{
  const {path,db}=fixture(t);
  db.close();
  const missing=path+'.absent';
  denied(()=>openLedger(missing,owner.home));
  assert.equal(existsSync(missing),false);
});
