// One disposable Roam process. No ingress, model calls, worker tool registry,
// confirmation, submission, stored browser token or recovery of an old witness.
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { proofBytes } from '../../bridge/deferred.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as same } from 'node:util';
import { BACKGROUND_CONTEXT as ctx, callerKeyOf, SIGN_IN_STORAGE, withTicks } from '@earendil-works/pi-roam/v1';
import { OwnerAccess } from '@earendil-works/pi-roam/v1/server';
import { SignIns } from '@earendil-works/pi-roam/v1/server/sign-in';
import { inputAuthor } from '@earendil-works/pi-roam/v1/harness';
import { AgentConversation, ROOT_MAIN } from '@earendil-works/pi-roam/v1/sessions';
import { owner, testServer, TEST_MODEL_PROVIDER } from '@earendil-works/pi-roam/v1/testing';
import { chromium } from 'playwright-core';
import { execFileSync } from 'node:child_process';
import { reopenScopedProof } from '../../assistant/initiative-collaboration.mjs';
import { deliverDeferred, settlementChannel } from '../../assistant/initiative-dm.mjs';
import { initiativeHome } from '../initiative-home/index.mjs';
import { outcomes } from '../initiative-routing/initiative.mjs';
import { bindWorkFixture } from './fixture.mjs';

assert.ok(process.connected && process.env.MANOLO_DM_DIR && process.env.MANOLO_STATUS_V1 === 'disabled',
  'Run only via the disposable restart driver');
process.umask(0o077);
const [dir, dataDir, key, stage] = process.argv.slice(2);
const policy = JSON.parse(readFileSync(join(process.env.MANOLO_DM_DIR, 'binding.json')));
const { home, channel, project: workspace } = policy;
const db = join(dataDir, 'initiative-home.sqlite');
function row(file, sql) {
  const reader = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = reader.prepare(sql).all();
    assert.ok(rows.length <= 1);
    return rows.length ? Object.freeze({ ...rows[0] }) : null;
  } finally { reader.close(); }
}
const refs = row(db, 'SELECT home,binding,generation,audience,thread,event,initiative FROM origins');
const task = row(db, 'SELECT grid,request,session,conversation,generation FROM tasks');
const status = () => row(db, "SELECT status, code FROM deliveries WHERE phase='result'");
const receipt = () => row(join(dataDir, 'personal-dm.sqlite'), 'SELECT generation,cursor FROM channel');
assert.equal(refs.home, home);
let sequence = 0;
const pending = new Map();
process.on('message', ({ id, answer }) => pending.get(id)?.(answer));
function rpc(method, value) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Gateway unavailable')), 5000);
    pending.set(id, answer => { clearTimeout(timer); resolve(answer); });
    process.send({ id, method, value });
  }).finally(() => pending.delete(id));
}
const fixture = bindWorkFixture(key);
const { PersonalDM, DMFence } = await import(join(dir, 'dm.ts'));
const { Work } = await import(join(dir, 'work.ts'));
const server = await testServer({ shipped: [TEST_MODEL_PROVIDER], plugins: [dir], dataDir }, ctx);
let ledger;
try {
  const by = await owner(server, ctx);
  assert.equal(by.person, policy.owner);
  const client = await server.client(by, ctx);
  const dm = await client.get(PersonalDM, {}, ctx);
  const recover = () => reopenScopedProof({ server, dir, workspace, by, client, refs, task });
  const proof = await recover();
  assert.deepEqual(Object.keys(proof).sort(), ['verifyOutcome', 'verifyTask']);
  async function current(r) {
    return same(r, refs) && (await rpc('current', r)) === true &&
      (await dm.review({}, ctx)).active && receipt().generation === r.generation;
  }
  async function verifyNative(r, n) {
    if (!await current(r)) return false;
    const conversation = ROOT_MAIN;
    const feed = withTicks(await client.get(AgentConversation, { session: channel, conversation }, ctx), 'read');
    const [entry] = (await feed.entries({ limit: 1, order: 'ascending' }, ctx)).items;
    const requestId = `personal-dm:${r.event}`;
    const name = inputAuthor(entry)?.name;
    // One sealed turn in this trial: the verified prior cursor was empty.
    const answer = await server.host.root(async root =>
      (await root.get(DMFence, { session: channel })).settled({ requestId, name, cursor: -1 }, root), ctx);
    return answer === receipt().cursor && same(n, { session: channel, conversation, entry: entry.id, answer, requestId });
  }
  const transport = settlementChannel({ peer: { send: delivery => rpc('result', delivery) } });
  ledger = initiativeHome({ home, db, ...proof, verifyNative, verifySettlement: transport.verifySettlement,
    authorize: current,
    async authorizeOwner(viewer, id, scope) {
      if (scope !== home || viewer.home !== home || !viewer.signIn || viewer.person !== by.person ||
          id !== refs.initiative || !await current(refs)) return false;
      return server.host.root(async root => {
        const access = await root.get(OwnerAccess, { callerKey: callerKeyOf(by) });
        return access.state.value.kind === 'live' && access.owner.value === true;
      }, ctx);
    },
  });
  fixture.bind(dataDir, { homeName: home, home: ledger });
  const work = await client.get(Work, {}, ctx);
  const list = () => work.list({}, ctx);
  // Use the full native/task/outcome verification path again after the claim.
  let claimed;
  async function permitted(r) {
    if (!await current(r)) return false;
    const code = await ledger.readVerifiedOutcome(r);
    return code !== null && (claimed === undefined || code === claimed);
  }
  // Test-only signer, trusted only on this child's inherited pipe. Never sign
  // a caller's bare refs, a completed/uncertain claim or a different result.
  async function revokeGrant() {
    const { Coordination } = await import(join(dir, 'coordination.ts'));
    const control = await client.get(Coordination, {}, ctx);
    const [grant] = control.grants.value;
    assert.equal(grant.target, task.grid);
    await control.setGrant({ ...grant, remove: true }, ctx);
    assert.ok(await current(refs));
    assert.equal(await ledger.readVerifiedOutcome(refs), null);
  }
  let proofs = 0;
  const signer = generateKeyPairSync('ed25519');
  process.on('message', async ({ challenge }) => {
    if (!challenge) return;
    let signature;
    try {
      assert.equal(challenge.role, 'home');
      assert.equal(challenge.revision, policy.revision);
      assert.equal(challenge.code, claimed);
      assert.ok(await permitted(challenge.refs));
      assert.deepEqual(status(), { status: 'claimed', code: claimed });
      signature = sign(null, proofBytes(challenge), signer.privateKey).toString('hex');
    } catch { /* deny */ }
    if (signature && ++proofs === 2) {
      if (stage === 'late-dm') {
        await dm.revoke({}, ctx);
        assert.equal(await current(refs), false);
      } else if (stage === 'late-grant') await revokeGrant();
      else if (stage.startsWith('late-endpoint-')) {
        const [, , side, fault] = stage.split('-');
        const { Coordination } = await import(join(dir, 'coordination.ts'));
        const { GridKind } = await import(join(dir, 'contract.ts'));
        const control = await client.get(Coordination, {}, ctx);
        const [grant] = control.grants.value;
        const grid = withTicks(await client.get(GridKind.contract, { workspace, thing:grant[side] }, ctx), 'edit');
        if (fault === 'operator') {
          const [agent] = grid.agents.value;
          await grid.updateAgent({ id:agent.id, operator:false }, ctx);
        } else await grid.setSettings(fault === 'freeze' ? { frozen:true } : { hourly:1 }, ctx);
        assert.ok(await current(refs));
        assert.equal(await ledger.readVerifiedOutcome(refs), null);
        assert.deepEqual(await list(), []);
      }
    }
    process.send({ method: 'proof', id: challenge.nonce, value: signature });
  });
  process.send({ method: 'pin', value: signer.publicKey.export({ type: 'spki', format: 'pem' }) });
  const send = () => deliverDeferred({ refs, permitted, channel: transport,
    async claimDeferredResult(r) {
      claimed = await ledger.claimDeferredResult(r);
      return claimed;
    },
    settleDelivery: (...args) => {
      if (stage === 'lost') throw Error('interrupted after acceptance');
      return ledger.settleDelivery(...args);
    },
  });
  for (const field of Object.keys(refs)) {
    const wrong = { ...refs, [field]: 'wrong' };
    assert.equal(await rpc('current', wrong), false);
    assert.equal(await ledger.claimDeferredResult(wrong), null);
  }
  if (stage === 'denied') {
    assert.equal(await current(refs), false);
    assert.deepEqual(await list(), []);
    await assert.rejects(send());
    assert.equal(status(), null);
  } else {
    assert.ok(await current(refs));
    const expected = home === 'h0' ? 'vpn.down' : 'vpn.ok';
    assert.equal(await ledger.readVerifiedOutcome(refs), expected);
    assert.deepEqual(await list(), [{ initiative: refs.initiative, operation: 'vpn.read', status: 'complete', outcome: expected }]);
    if (stage === 'web') {
      assert.equal(status().status, 'sent');
      await assert.rejects(send());
      const browser = await chromium.launch({ executablePath: execFileSync('which', [process.env.CHROMIUM_BIN], { encoding: 'utf8' }).trim() });
      const issued = await server.host.root(async root => (await root.get(SignIns, {})).issue({
        person: by.person, name: by.name, provider: 'test', subject: by.person, label: 'restart', kind: 'browser',
      }, root), ctx);
      try {
        const page = await browser.newPage();
        const origin = `http://127.0.0.1:${server.port}`;
        // Supply this process's fresh synthetic sign-in in memory, never save it.
        await page.addInitScript(([origin, key, token]) => {
          if (location.origin !== origin) return;
          const get = Storage.prototype.getItem;
          Storage.prototype.getItem = function (k) {
            return this === localStorage && k === key ? token : get.call(this, k);
          };
        }, [origin, SIGN_IN_STORAGE, issued.token]);
        await page.goto(`${origin}/?app=manolo.kurowire.overview`);
        const rows = page.locator('[data-manolo-work][data-work-state="ready"] li');
        await rows.first().waitFor({ timeout: 12000 });
        assert.deepEqual(await rows.allTextContents(), [outcomes[expected]]);
      } finally {
        await browser.close();
        await server.host.root(async root => (await root.get(SignIns, {})).revoke({
          person: by.person, signIn: issued.signIn,
        }, root), ctx);
      }
      // Even with a valid DM and completed ledger, losing the independent
      // diagnostic grant must disable both existing and newly opened proof.
      await revokeGrant();
      await assert.rejects(recover, /Diagnostic unavailable/);
      assert.equal(await ledger.readVerifiedOutcome(refs), null);
      assert.deepEqual(await list(), []);
    } else if (stage === 'uncertain') {
      assert.equal(status().status, 'claimed');
      await assert.rejects(send());
      assert.equal(await ledger.settleDelivery(refs, 'result', 'sent', expected), false);
      await ledger.settleDelivery(refs, 'result', 'uncertain', expected);
      assert.equal(status().status, 'uncertain');
      await assert.rejects(send());
    } else {
      assert.equal(status(), null);
      if (stage.startsWith('late-')) {
        await assert.rejects(send());
        assert.equal(proofs, 2);
        assert.equal(status().status, 'uncertain');
        await assert.rejects(send());
      } else if (stage === 'revoke') await dm.revoke({}, ctx);
      else if (stage === 'claim') assert.equal(await ledger.claimDeferredResult(refs), expected);
      else if (stage === 'lost') await assert.rejects(send(), /interrupted after acceptance/);
      else if (stage === 'send') await send();
      else assert.equal(stage, 'probe');
      if (stage === 'send') assert.equal(status().status, 'sent');
      if (['claim', 'lost'].includes(stage)) assert.equal(status().status, 'claimed');
    }
  }
} finally {
  fixture.close();
  ledger?.close();
  await server.stop(ctx);
}
process.send({ method: 'finished' });
process.disconnect();
