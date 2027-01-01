// Fixture-only host bootstrap. Not shipped with or imported by the plugin.
import { evidence } from './evidence.mjs';
import { readFileSync, writeFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { initializeEnrollment, openEnrollment } from './lead-enrollment.ts';
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const dir = import.meta.dirname;
const home = 'fixture-home';
const principal = Symbol('synthetic owner');
function options({ identity, stock, ownerId }) {
  return {
    path: join(dir,'private','lead.sqlite'), home, ownerId, stock, targets:[identity], now: Date.now,
    live: session => session === identity.session ? read(join(dir,'live')) : null,
    owner: caller => caller === principal ? ownerId : null,
  };
}
export function initialize({identity, stock, temp, ownerId = 'synthetic-owner'}) {
  const roster = { identity, stock, temp, ownerId };
  mkdirSync(join(dir,'private'), {mode:0o700});
  writeFileSync(join(dir,'roster'),JSON.stringify(roster),{flag:'wx',mode:0o400});
  writeFileSync(join(dir,'live'),JSON.stringify({ ...identity, home, owner:ownerId, main:'1',
    operator:true, member:true, private:true, revision:'one' }),{flag:'wx'});
  writeFileSync(join(dir,'facts'),JSON.stringify({session:identity.session,sequence:0,completed:[],refused:[]}),{flag:'wx'});
  const db = initializeEnrollment(options(roster));
  try { db.enroll(principal,identity.session,0,Date.now()+600000); } finally { db.close(); }
}
export function withdraw() {
  const roster = read(join(dir,'roster'));
  const db = openEnrollment(options(roster));
  try { db.withdraw(principal,roster.identity.session,1); } finally { db.close(); }
}
export function openLeadAuthority() {
  const roster = read(join(dir,'roster'));
  const { identity, stock, temp, ownerId } = roster;
  const emit = kind => appendFileSync(join(temp,'events'), JSON.stringify({kind})+'\n');
  // Positively classified stock is independent of the target-only database.
  let db;
  return {
    ...evidence(join(dir,'facts'), identity.session, ownerId),
    stock: session => session !== identity.session && stock.includes(session),
    prepare(session, conversation) {
      db ??= openEnrollment(options(roster));
      const decision = db.prepare(session, conversation);
      if (decision.kind === 'target') emit('prepared');
      return decision;
    },
    dispatch(permit, route, start) {
      db.dispatch(permit, route, () => { start(); emit('started'); });
    },
  };
}
