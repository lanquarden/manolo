// A disposable web-only plugin and an in-process testServer facet. Never packaged.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, copyFile, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { BACKGROUND_CONTEXT as ctx, defineFacet, forbidden, SIGN_IN_STORAGE, until, withAbortSignal } from '@earendil-works/pi-roam/v1';
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { admitOwner, callerKey, OwnerAccess } from '@earendil-works/pi-roam/v1/server';
import { testServer, person, thingsStore } from '@earendil-works/pi-roam/v1/testing';
import { mock } from '../inventory/mock.mjs';
import { assemble } from '../../kurowire/build.mjs';
import { askTrial, provisionAsk } from './ask.mjs';
import { editor } from './editor.mjs';
import { Secrets } from './contract.ts';

const cleanup = [];
const inventory = await mock({ after: fn => cleanup.unshift(fn) });
const { access } = inventory;
access.labels[`${access.shared[0]}/${'j'.repeat(26)}`] = 'Kitchen';
const base = join(import.meta.dirname, '../../../.check');
await mkdir(base, { recursive: true });
const temp = await mkdtemp(join(base, 'settings-'));
let server, browser, by, ask;
try {
  // Use the managed signed-owner check unchanged; its plugin import normally
  // comes from the managed build overlay, not this source directory.
  await copyFile(join(import.meta.dirname, '../../kurowire/managed/broker.ts'), join(temp, 'broker.ts'));
  await writeFile(join(temp, 'plugin.ts'), `import {plugin} from '@earendil-works/pi-roam/v1'; export const kurowirePlugin=plugin('manolo.kurowire');`);
  const { signedOwner } = await import(join(temp, 'broker.ts'));
  const dir = join(temp, 'manolo.secrets-trial');
  await mkdir(dir);
  for (const file of ['web.tsx', 'contract.ts']) await copyFile(join(import.meta.dirname, file), join(dir, file));
  await writeFile(join(dir, 'plugin.json'), JSON.stringify({ name: 'manolo.secrets-trial', version: '0.0.1', title: 'Secrets trial', description: 'Offline settings test' }));
  const pair = await assemble(join(temp, 'plugins'));
  for (const file of ['contract.ts', 'ask-view.tsx']) {
    await copyFile(join(import.meta.dirname, file), join(pair.app, file));
  }
  const web = join(pair.app, 'web.tsx');
  const source = await readFile(web, 'utf8');
  assert.equal(source.split('</header>').length, 2);
  await writeFile(web, `import { AskCard } from './ask-view.tsx';\n${source.replace('</header>', '</header><AskCard />')}`);
  const facet = defineFacet(host => host.serve(Secrets, (_, principal, _admitted, self) => {
    // A Chord admission loss retires this served instance, even when the
    // rejected RPC never reaches our method. Never share its previews.
    const admission = Symbol();
    const policy = editor(inventory.owner, actor => actor.person === by?.person && access.owner && access.ownership);
    const live = self.get(OwnerAccess, { callerKey: callerKey(principal) });
    const call = method => async (args, context) => {
      try {
        if (!live.owner.value || context.abortSignal?.aborted || !by ||
            !signedOwner(by.person, principal, context.principal)) throw Error();
        access.expires = Date.now() + 4900;
        const api = method === 'review' || method === 'decide' ? ask : policy;
        return await api[method](context.principal, args, () => live.owner.value && !context.abortSignal?.aborted, admission);
      } catch { throw forbidden('Secrets unavailable'); }
    };
    return { review: call('review'), decide: call('decide'), list: call('list'), preview: call('preview'), commit: call('commit') };
  }, { admit: admitOwner }));
  server = await testServer({ plugins: [dir, pair.grid, pair.app], facets: [{ name: 'manolo.secrets-trial', facet }] }, ctx);
  by = await person(server, { name: 'Trial owner' }, ctx);
  const store = await thingsStore(server.host, ctx);
  await store.setOwner({ person: by.person, owner: true }, ctx);
  const other = await person(server, { name: 'Other' }, ctx);
  const client = await server.client(other, ctx);
  await assert.rejects(async () => (await client.get(Secrets, {}, ctx)).list({}, ctx), /owner|denied|forbidden/i);
  await client.close(ctx);
  const a = await server.client(by, ctx);
  const b = await server.client(by, ctx);
  const first = await a.get(Secrets, {}, ctx);
  const second = await b.get(Secrets, {}, ctx);
  const { revision, choices } = await first.list({}, ctx);
  const { ticket } = await first.preview({ revision, ref: choices[1].ref, policy: 'Allow' }, ctx);
  await assert.rejects(second.commit({ ticket }, ctx), /unavailable|forbidden/i);
  await store.setOwner({ person: other.person, owner: true }, ctx);
  const wrong = await server.client(other, ctx);
  const wrongOwner = await wrong.get(Secrets, {}, ctx);
  await assert.rejects(wrongOwner.commit({ ticket }, ctx), /unavailable|forbidden/i);
  await wrong.close(ctx);
  await first.commit({ ticket }, ctx);
  await assert.rejects(first.commit({ ticket }, ctx), /unavailable|forbidden/i);
  const changed = await first.list({}, ctx);
  const clear = await first.preview({ revision: changed.revision, ref: choices[1].ref, policy: 'Inherit' }, ctx);
  await first.commit({ ticket: clear.ticket }, ctx);
  const beforeLoss = await first.list({}, ctx);
  const stale = await first.preview({ revision: beforeLoss.revision, ref: choices[1].ref, policy: 'Allow' }, ctx);
  await store.setOwner({ person: by.person, owner: false }, ctx);
  await assert.rejects(first.commit({ ticket: stale.ticket }, ctx));
  await store.setOwner({ person: by.person, owner: true }, ctx);
  const restored = first;
  await until(restored.state, s => s.kind === "live", withAbortSignal(AbortSignal.timeout(5000), ctx));
  assert.equal(restored.state.value.kind, "live");
  await assert.rejects(restored.commit({ ticket: stale.ticket }, ctx), /unavailable|forbidden/i);
  assert.equal((await restored.list({}, ctx)).choices[1].policy, 'Deny');
  console.log('PASS same signed client cannot revive a preview after native owner loss');
  await a.close(ctx);
  await b.close(ctx);
  browser = await chromium.launch({ executablePath: execFileSync('which', ['chrome-headless-shell'], {encoding:'utf8'}).trim() });
  const page = await (await browser.newContext()).newPage();
  page.setDefaultTimeout(45000);
  const origin = `http://127.0.0.1:${server.port}`;
  await page.goto(`${origin}/_pi-roam/signed-in`);
  const { token } = await server.host.root(async c => (await c.get(SignIns, {})).issue({ person: by.person, name: by.name, provider: "test", subject: by.person, label: "test", kind: "browser" }, c), ctx);
  await page.evaluate(([k,v]) => localStorage.setItem(k,v), [SIGN_IN_STORAGE, token]);
  await page.goto(`${origin}/w/${store.pi}/settings`);
  const row = page.locator('[data-things-this-pi] details').filter({ hasText: 'Secrets' });
  const click = name => row.getByText(name, { exact: true }).click();
  const expect = text => row.getByText(text, { exact: true }).waitFor();
  await click('Secrets');
  await click('Load policies');
  await expect('Effective: Deny (fallback)');
  async function change(index, policy, transition, effective) {
    await row.getByLabel('Vault or item').selectOption({ index });
    await row.getByLabel('New policy').selectOption(policy);
    await click('Preview change');
    await expect(transition);
    await click('Save policy');
    await expect('Policy saved.');
    await expect(`Effective: ${effective}`);
  }
  await change(0, 'Ask', 'Vault 1: Deny (fallback) → Ask (vault)', 'Ask (vault)');
  await change(1, 'Allow', 'Vault 1 / Office: Ask (vault) → Allow (item)', 'Allow (item)');
  await change(1, 'Inherit', 'Vault 1 / Office: Allow (item) → Ask (vault)', 'Ask (vault)');
  await change(1, 'Deny', 'Vault 1 / Office: Ask (vault) → Deny (item)', 'Deny (item)');
  access.expires = Date.now() + 4900;
  assert.deepEqual((await inventory.agent.list_secrets()).items.map(i => i.policy), ['Deny', 'Ask']);
  const file = join(temp, 'ask.sqlite');
  provisionAsk(file);
  const ref = (await inventory.agent.list_secrets()).items[1].ref;
  ask = askTrial({ file, inventory, ref, authority: () => ({
    owner: by.person, live: access.owner, home: access.home, generation: access.ownership,
    requester: 'Private project / Lead / task 7',
  }) });
  const today = await page.context().newPage();
  today.setDefaultTimeout(45000);
  await today.goto(`${origin}/?app=manolo.assistant.overview`);
  const card = today.locator('[data-manolo]').getByRole('region', { name: 'One-time secret use' });
  await card.getByText('Review one use').click();
  await card.getByText('Private project / Lead / task 7 requests Kitchen · version 1').waitFor();
  await card.getByText('GET https://status.invalid/v1/health · Parameters: None').waitFor();
  await card.getByText(/Result: Owner only/).waitFor();
  await card.getByText('Exact binding').click();
  await card.getByText(`Item ${ref}`).waitFor();
  assert.equal(ask.reads(), 0);
  await card.getByText('Approve once').click();
  await card.getByText('Simulated check completed once.').waitFor();
  assert.equal(ask.reads(), 1);
  assert.equal(ask.state(), 'done');
  await today.close();
  ask.close();
  // Distinct disposable action, never a retry. A restored owner must not
  // spend the review from their previous native admission.
  const secondFile = join(temp, 'revocation.sqlite');
  provisionAsk(secondFile);
  ask = askTrial({ file: secondFile, inventory, ref, authority: () => ({
    owner: by.person, live: access.owner, home: access.home, generation: access.ownership,
    requester: 'Private project / Lead / task 7',
  }) });
  const signed = await server.client(by, ctx);
  const rpc = await signed.get(Secrets, {}, ctx);
  const review = await rpc.review({}, ctx);
  const spend = () => rpc.decide({ review, decision: 'approve' }, ctx);
  await store.setOwner({ person: by.person, owner: false }, ctx);
  await assert.rejects(spend());
  await store.setOwner({ person: by.person, owner: true }, ctx);
  await until(rpc.state, s => s.kind === 'live', withAbortSignal(AbortSignal.timeout(5000), ctx));
  await assert.rejects(spend(), /unavailable|forbidden/i);
  assert.equal(ask.reads(), 0);
  await signed.close(ctx);
  console.log('PASS restored native admission cannot spend earlier Ask review');
  console.log('PASS disposable Today: Settings Ask → exact signed review → one simulated check');
  await page.reload();
  await click('Secrets');
  await click('Load policies');
  await click('Preview change');
  await expect('Save policy');
  await store.setOwner({ person: by.person, owner: false }, ctx);
  await row.waitFor({ state: 'detached' });
  assert.deepEqual(server.pageErrors, []);
  console.log('PASS stock Settings owner policy edits, inheritance, non-owner refusal and live demotion');
} finally {
  ask?.close();
  for (const fn of cleanup) fn();
  await browser?.close();
  await server?.close(ctx);
  await rm(temp, { recursive: true, force: true });
}
