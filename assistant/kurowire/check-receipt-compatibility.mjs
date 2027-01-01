// Real server, disposable homes only. Default offline replay changes only the
// fixture's table declaration. Optional historical artifacts are digest pinned.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { BACKGROUND_CONTEXT as ctx, withTicks, Workspace } from '@earendil-works/pi-roam/v1';
import { AgentConversation, ROOT_MAIN } from '@earendil-works/pi-roam/v1/sessions';
import {
  owner,
  person,
  testServer,
  thingsStore,
  TEST_MODEL_PROVIDER,
  testModelProvider,
} from '@earendil-works/pi-roam/v1/testing';
import { manifestDigest } from '../../updates/oci.mjs';
import { verifyArtifact } from '../../updates/release.mjs';
import { kurowireArtifact } from '../../updates/scripts/kurowire.mjs';
import { healthCheck } from '../../updates/controller.mjs';

const base = resolve(import.meta.dirname, '../..');
process.umask(0o077);
await mkdir(join(base, '.check'), { recursive: true });
const temp = await mkdtemp(join(base, '.check/mig-'));
process.env.MANOLO_AUDITOR_V1 = 'enabled';
process.env.MANOLO_STATUS_V1 = 'disabled';
for (const key of ['MANOLO_DISCORD_DIR', 'MANOLO_DM_DIR', 'MANOLO_STATUS_DIR'])
  process.env[key] = join(temp, 'missing');
const candidate = await kurowireArtifact(base);
const pins = {
  658: '59bf25a59831c3eb177f3dd38e9c93dd8572e26ab0ce6ff4001facb6c8fca94b',
  665: '79a8da39c87ce336765f24059e7d80bf8c1ada42e33ef5491b2dd1ef268fa848',
};
const dir = join(temp, 'contracts');
async function install(destination, seq, corrupt = false) {
  const exact = seq && !corrupt && process.argv[2];
  const a = exact ? JSON.parse(await readFile(join(process.argv[2], `${seq}.json`))) : candidate;
  if (exact) assert.equal(manifestDigest('artifact', a), 'sha256:' + pins[seq]);
  verifyArtifact(a);
  for (const file of a.files) {
    const path = join(destination, file.path);
    await mkdir(dirname(path), { recursive: true });
    let data = Buffer.from(file.content, 'base64');
    if (seq && !exact && file.path === 'audit-receipts.ts') {
      const marker = '    const original =';
      const text = data.toString();
      const start = text.indexOf(marker),
        end = text.indexOf('    const hasExtra =', start);
      assert.ok(start > 0 && end > start);
      data =
        text.slice(0, start) +
        `    const original = ${seq === 658 ? 'retained' : 'clean'};\n` +
        text.slice(end);
    }
    if (seq && !exact && file.path === 'audit-receipts.ts') {
      const start = data.indexOf('    const extra =');
      const end = data.indexOf('    const sources =', start);
      assert.ok(start > 0 && end > start);
      data = data.slice(0, start) + '    const extra = undefined;\n' + data.slice(end);
    }
    if (corrupt && file.path === 'audit-receipts.ts') {
      // Only in the disposable seed writer. The candidate must reject these
      // schema-valid cells through its real read, mutation and retention paths.
      const marker = 'tx.put(table, next);';
      data = data.toString();
      assert.equal(data.split(marker).length, 2);
      data = data.replace(
        marker,
        `tx.put(table, { grant, owner, issued,
        record: record.attempts===11 ? {...record,grant:'x'.repeat(36)} :
          record.attempts===12 ? {...record,issued:issued+1} : record });`,
      );
    }
    await writeFile(path, data, { flag: 'wx' });
  }
}
await install(dir);
const { AuditReceipts } = await import(join(dir, 'audit-receipts.ts'));
const { AuditOwner, InvestigationOwner, Investigation, Auditor } = await import(join(dir, 'auditor.ts'));
const { GridKind } = await import(join(dir, 'contract.ts'));
const key = 'manolo.kurowire.audit-receipts-store:manolo.kurowire.audit-receipts';
const expected = { 658: 'd5b42eaf7de3eb72', 665: '572ac6227b46db13' };
const side = key + '-extra';
async function run(seq, corrupt = false) {
  const root = await mkdtemp(join(temp, 'home-'));
  const plugin = join(root, candidate.name);
  await install(plugin, seq, corrupt);
  let server = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, ctx);
  try {
    const by = await owner(server, ctx),
      other = await person(server, { name: 'Other' }, ctx);
    let client = await server.client(by, ctx);
    const tools = await thingsStore(server.host, ctx);
    const top = withTicks(await client.get(Workspace, { workspace: tools.pi }, ctx), 'make');
    const { workspace } = await top.makeWorkspace(
      { kind: 'pi.coding.project', name: 'Private', input: { folder: root, private: true } },
      ctx,
    );
    const project = withTicks(await client.get(Workspace, { workspace }, ctx), 'make');
    const provider = await testModelProvider(
      server,
      { workspace, by, name: 'Unused', script: ['Unexpected prompt'] },
      ctx,
    );
    async function endpoint(name) {
      const { thing } = await project.makeThing({ kind: GridKind.name, name, input: {} }, ctx);
      const grid = withTicks(await client.get(GridKind.contract, { workspace, thing }, ctx), 'edit');
      const { id } = await grid.addAgent(
        { name, model: { provider, model: 'faux-1', thinking: 'off' } },
        ctx,
      );
      await tools.setPrivate({ workspace: id, private: true }, ctx);
      return { id, thing };
    }
    const a = await endpoint('Source'),
      b = await endpoint('Target');
    const pair = { agent: a.id, operator: b.id, source: a.thing, target: b.thing, conversation: ROOT_MAIN };
    const feed = withTicks(
      await client.get(AgentConversation, { session: b.id, conversation: ROOT_MAIN }, ctx),
      'send',
    );
    await feed.submit({ parts: ['Synthetic'], to: 'people', requestId: 'marker', whenBusy: 'followUp' }, ctx);
    const upper = (await feed.entries({ order: 'descending', limit: 1 }, ctx)).items[0].id;
    const now = Date.now();
    const receipt = (i, kind, revoked, completed = false) => ({
      grant: randomUUID(),
      issued: now - 1000 + i,
      scope: { ...pair, start: now - 2000, end: now - 1500, expires: now + 240000, upper, kinds: [kind] },
      authorized: [now],
      attempts: 1,
      revoked,
      ...(i
        ? {
            investigation: {
              range: 'whole',
              lower: 0,
              extended: false,
              batches: 1,
              scanned: 1,
              gaps: false,
              ...(completed ? { completed: now } : {}),
            },
          }
        : {}),
    });
    const legacy = receipt(0, 'usage', true),
      cancelled = receipt(1, 'tool', true),
      done = receipt(2, 'anchor', false, true),
      unfinished = receipt(3, 'return', false);
    let storeContract = (await import(join(plugin, 'audit-receipts.ts'))).AuditReceipts;
    let ownerContract = (await import(join(plugin, 'auditor.ts'))).AuditOwner;
    const seed = async (record, who = by) =>
      server.host.root(
        async (c) => (await c.get(storeContract, {})).issue({ owner: who.person, record }, c),
        ctx,
      );
    const list = async (who = client) => (await who.get(ownerContract, {}, ctx)).history({}, ctx);
    const swap = async (next, label) => {
      const fresh = join(root, `stage-${label}`);
      await install(fresh, next);
      await rename(plugin, join(root, `before-${label}`));
      await rename(fresh, plugin);
      await server.apply(ctx);
    };
    if (corrupt) {
      const fixture = seq === 658 ? legacy : done;
      const cases = [
        [by, 11, randomUUID()],
        [other, 12, randomUUID()],
      ];
      for (const [who, attempts, grant] of cases) await seed({ ...fixture, attempts, grant }, who);
      await swap(null, 'repair');
      await healthCheck(`http://127.0.0.1:${server.port}`, [candidate]);
      const store = await thingsStore(server.host, ctx);
      for (const [who, , grant] of cases) {
        if (who === other) await store.setOwner({ person: other.person, owner: true }, ctx);
        const signed = await server.client(who, ctx);
        await assert.rejects(list(signed), { code: 'forbidden' });
        const ctl = await signed.get(InvestigationOwner, {}, ctx);
        await assert.rejects(ctl.progress({}, ctx), { code: 'forbidden' });
        if (who === by && seq !== 658)
          await assert.rejects(ctl.start({ ...pair, kinds: ['anchor'], range: 'since' }, ctx));
        const owner = who.person;
        await server.host.root(async (c) => {
          const receipts = await c.get(AuditReceipts, {});
          for (const op of ['attempt', 'revoke'])
            await assert.rejects(receipts.change({ owner, grant, op, page: 0 }, c), { code: 'forbidden' });
          await assert.rejects(receipts.issue({ owner, record: { ...legacy, grant: randomUUID() } }, c), {
            code: 'forbidden',
          });
        }, ctx);
      }
      console.log('PASS inconsistent receipt grant and issue time refused', seq ?? 'current');
      return;
    }
    const rows = [legacy];
    await seed(legacy);
    const separate = receipt(0, 'failure', true);
    await seed(separate, other);
    if (seq !== 658)
      for (const item of [cancelled, done, unfinished]) {
        await seed(item);
        rows.unshift(item);
      }
    const retired = (record) => ({ record, retired: true });
    assert.deepEqual(await list(), rows.map(retired));
    // Fixture-only inspection of our table definition, never rows or private state.
    const table = (name = key) => server.host.store.table(name);
    const layout = () => {
      assert.equal(table()?.fingerprint, expected[seq]);
      assert.equal(table(side)?.fingerprint, seq === 665 ? undefined : expected[665]);
    };
    assert.equal(table()?.fingerprint, expected[seq]);
    const health = () => healthCheck(`http://127.0.0.1:${server.port}`, [candidate]);
    if (seq === 658) {
      await swap(665, 'broken');
      if (process.argv[2]) await health();
      else await assert.rejects(health());
      assert.ok(server.errors.some((x) => x.error?.object === AuditReceipts.name));
      assert.equal(table().fingerprint, expected[658]);
    }
    if (seq) await swap(null, 'repair');
    storeContract = AuditReceipts;
    ownerContract = AuditOwner;
    await health();
    layout();
    if (seq === 665) {
      // Reopen before reading any existing 0.16.0 receipt.
      server = await server.restart(ctx);
      client = await server.client(by, ctx);
      await health();
    }
    assert.deepEqual(await list(), rows.map(retired));
    const ctl = await client.get(InvestigationOwner, {}, ctx);
    assert.equal((await ctl.progress({}, ctx)).length, seq === 658 ? 0 : 3);
    const newRow = receipt(4, 'handoff', true);
    await seed(newRow);
    rows.unshift(newRow);
    // Reopen before touching the second owner's cells or rewriting any old cell.
    server = await server.restart(ctx);
    client = await server.client(by, ctx);
    await health();
    layout();
    assert.deepEqual(await list(), rows.map(retired));
    const investigation = await client.get(InvestigationOwner, {}, ctx);
    const worker = await server.client({ kind: 'worker', session: a.id }, ctx);
    const reader = await worker.get(Investigation, {}, ctx);
    const v1 = await worker.get(Auditor, {}, ctx);
    await assert.rejects(v1.page({ grant: legacy.grant, page: 1, nonce: legacy.grant, grid: b.thing }, ctx));
    const states = await investigation.progress({}, ctx);
    for (const row of rows.filter((r) => r.investigation)) {
      const { grant } = row;
      assert.equal(
        states.find((s) => s.grant === grant)?.reason,
        row.revoked ? 'cancelled' : row === done ? 'exhausted' : 'retired',
      );
      await assert.rejects(investigation.resume({ grant }, ctx));
      await assert.rejects(investigation.renew({ grant }, ctx));
      const args = { grant, page: 1, nonce: grant };
      await assert.rejects(reader.page(args, ctx));
      await assert.rejects(reader.acknowledge(args, ctx));
    }
    const since = (kind) => investigation.start({ ...pair, kinds: [kind], range: 'since' }, ctx);
    for (const kind of ['tool', 'return', 'usage', 'handoff']) await assert.rejects(since(kind));
    if (seq === 658) await assert.rejects(since('anchor'));
    else {
      const { grant } = await since('anchor');
      assert.equal((await investigation.progress({}, ctx)).find((s) => s.grant === grant).lower, upper);
      await investigation.cancel({ grant }, ctx);
    }
    if (seq === null) {
      // A fresh install has no historical table. A previous writer can
      // subsequently create either version-one definition. Its receipts
      // must not shadow the new history, nor may reactivation prune either.
      const existing = await list();
      const old = 665;
      await swap(old, 'prior-writer');
      const prior = join(root, 'prior-contracts');
      await install(prior, old);
      storeContract = (await import(join(prior, 'audit-receipts.ts'))).AuditReceipts;
      ownerContract = (await import(join(prior, 'auditor.ts'))).AuditOwner;
      server = await server.restart(ctx);
      client = await server.client(by, ctx);
      assert.deepEqual(await list(), []);
      const older = [];
      for (let i = 0; i < 129 - existing.length; i++) {
        const row = { ...legacy, grant: randomUUID(), issued: now - 5000 - i, revoked: false };
        await seed(row);
        older.push(row);
      }
      assert.deepEqual(await list(), older.map(retired));
      await swap(null, 'combined');
      storeContract = AuditReceipts;
      ownerContract = AuditOwner;
      await health();
      assert.equal(table().fingerprint, expected[old]);
      assert.equal(table(side).fingerprint, expected[665]);
      const all = [...existing, ...older.map(retired)];
      assert.equal(all.length, 129);
      assert.deepEqual(await list(), all);
      const reloaded = await client.get(InvestigationOwner, {}, ctx);
      await assert.rejects(reloaded.start({ ...pair, kinds: ['anchor'], range: 'whole' }, ctx), {
        code: 'forbidden',
        details: 'audit-receipt-capacity',
      });
      const otherRow = { ...separate, grant: randomUUID() };
      await seed(otherRow, other);
      await server.host.root(async (c) => {
        const store = await c.get(AuditReceipts, {});
        for (const target of [older[0], unfinished]) {
          await store.change({ owner: by.person, grant: target.grant, op: 'revoke', page: 0 }, c);
          all.find((x) => x.record.grant === target.grant).record.revoked = true;
        }
      }, ctx);
      assert.deepEqual(await list(), all);
      server = await server.restart(ctx);
      client = await server.client(by, ctx);
      assert.deepEqual(await list(), all);
      // The old writer does not know the side table. A collision, including
      // one belonging to a different owner, must fail closed on re-upgrade.
      await swap(old, 'prior-conflict');
      storeContract = (await import(join(prior, 'audit-receipts.ts'))).AuditReceipts;
      await seed({ ...legacy, grant: done.grant }, other);
      await swap(null, 'conflict');
      storeContract = AuditReceipts;
      await health();
      await assert.rejects(list(), { code: 'forbidden' });
      await server.host.root(async (c) => {
        const store = await c.get(AuditReceipts, {});
        for (const owner of [by.person, other.person]) {
          await assert.rejects(store.history({ owner }, c), { code: 'forbidden' });
          await assert.rejects(store.change({ owner, grant: done.grant, op: 'revoke', page: 0 }, c), {
            code: 'forbidden',
          });
        }
      }, ctx);
      console.log('PASS older writer, combined over-cap history and revocation, ambiguous grant refused');
      return;
    }
    const after = await thingsStore(server.host, ctx);
    await after.setOwner({ person: other.person, owner: true }, ctx);
    const second = await server.client(other, ctx);
    assert.deepEqual(await list(second), [retired(separate)]);
    assert.deepEqual(await (await second.get(InvestigationOwner, {}, ctx)).progress({}, ctx), []);
    assert.equal(server.errors.length, 0);
    console.log('PASS receipt history, isolation, restart and retired authority', seq ?? 'fresh');
  } finally {
    await server.close(ctx);
  }
}
try {
  for (const seq of [658, 665, null]) await run(seq, true);
  for (const seq of [658, 665, null]) await run(seq);
} finally {
  await rm(temp, { recursive: true, force: true });
}
