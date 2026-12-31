import { atGate, finish, gate, workerModel } from './check-fences.mjs';
import { PI_WORKSPACE, callerKeyOf, withTicks } from '@earendil-works/pi-roam/v1';
import { RolePersons, SessionAccess } from '@earendil-works/pi-roam/v1/server';
import { AgentConversation, AgentKind, ROOT_MAIN } from '@earendil-works/pi-roam/v1/sessions';
import { callAnswer, person, testModelProvider } from '@earendil-works/pi-roam/v1/testing';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// Only --audit-fault modifies the disposable copy. Fail the second-page
// transaction after staging its write, not validation or projection.
export async function failReceipt(dir) {
  const path = join(dir, 'audit-receipts.ts');
  const src = await readFile(path, 'utf8');
  const marker = 'tx.put(table, { ...row, record });';
  assert.equal(src.split(marker).length, 2);
  await writeFile(path, src.replace(marker, marker + `if(op==='authorize'&&page===2)throw denied();`));
}

// Only in the disposable build: pause after the last worker proof, before
// synchronously checking live subscriptions and releasing a page.
export async function installAuditBarrier(dir, temp) {
  const path = join(dir, 'audit-server.ts');
  const src = await readFile(path, 'utf8');
  const marker = 'canRelease();';
  assert.equal(src.split(marker).length, 2);
  const wait = gate(temp, 600);
  await writeFile(
    path,
    `import {existsSync,writeFileSync} from 'node:fs';import {setTimeout as pause} from 'node:timers/promises';` +
      src.replace(marker, wait + marker),
  );
}

export async function checkAudit({
  dir,
  app,
  page,
  fault,
  barrier,
  server,
  client,
  by,
  ctx,
  lead,
  analyst,
  thing,
  grid,
  auditor,
  source,
  workspace,
}) {
  const { AuditOwner, Auditor } = await import(join(dir, 'auditor.ts'));
  const { Coordination, GridBridge } = await import(join(dir, 'coordination.ts'));
  const { project, scan } = await import(join(dir, 'audit-events.ts'));
  const owner = await client.get(AuditOwner, {}, ctx);
  const coord = await client.get(Coordination, {}, ctx);
  const worker = await server.client({ kind: 'worker', session: auditor }, ctx);
  const guest = await server.client(await person(server, { name: 'Guest' }, ctx), ctx);
  let primaryFailed = false;
  const undo = new Set();
  async function temporary(apply, restore) {
    undo.add(restore);
    await apply();
    return async () => {
      await restore();
      undo.delete(restore);
    };
  }
  try {
    await assert.rejects(worker.get(AuditOwner, {}, ctx));
    await assert.rejects(guest.get(AuditOwner, {}, ctx));
    await assert.rejects(client.get(Auditor, {}, ctx));
    await grid.updateAgent({ id: lead.id, operator: true }, ctx);
    async function script(session, name, script, waitForWorker = false) {
      const provider = await testModelProvider(server, { workspace, by, name, script }, ctx);
      const agentThing = await server.host.root(
        async (c) =>
          (
            await c.get(SessionAccess, {
              session,
              callerKey: callerKeyOf({ kind: 'person', person: by.person }),
            })
          ).answer.value.agentThing,
        ctx,
      );
      const controller = withTicks(
        await client.get(AgentKind.contract, { thing: agentThing, workspace: session }, ctx),
        'setModel',
      );
      if (name === 'Disposable handoff')
        await withTicks(
          await client.get(AgentKind.contract, { thing: agentThing, workspace: session }, ctx),
          'configure',
        ).setCompaction({ conversation: ROOT_MAIN, compaction: { keepRecentTokens: 1 } }, ctx);
      await controller.setModel(
        { conversation: ROOT_MAIN, model: { provider, model: 'faux-1', thinking: 'off' } },
        ctx,
      );
      if (waitForWorker) await workerModel(controller.conversations, provider, ctx);
    }
    const route = { source, agent: auditor, target: thing, operator: lead.id };
    await assert.rejects(
      owner.authorize(
        {
          ...route,
          conversation: ROOT_MAIN,
          start: Date.now() - 60000,
          end: Date.now(),
          expires: Date.now() + 10000,
          kinds: ['anchor'],
        },
        ctx,
      ),
    );
    await coord.setGrant({ ...route, delegate: true, remove: false }, ctx);
    await script(lead.id, 'Audit target', [
      'unused',
      'unused',
      'unused',
      callAnswer('assign_task', { tasks: [{ to: 'Analyst', title: 'SECRET', details: 'SECRET' }] }),
      'SECRET',
      'SECRET',
    ]);
    await script(analyst.id, 'Synthetic taker', ['SECRET']);
    const bridge = await worker.get(GridBridge, {}, ctx);
    await bridge.delegate({ grid: thing, request: 'example', task: 'SECRET' }, ctx);
    for (let i = 0; i < 180 && !grid.tasks.value.some((t) => t.title === 'SECRET' && t.state === 'done'); i++)
      await delay(100);
    assert.ok(grid.tasks.value.some((t) => t.title === 'SECRET' && t.state === 'done'));
    const targetFeed = withTicks(
      await client.get(AgentConversation, { session: lead.id, conversation: ROOT_MAIN }, ctx),
      'send',
    );
    const recent = async () => (await targetFeed.entries({ order: 'descending', limit: 100 }, ctx)).items;
    for (let i = 0; i < 180 && (await recent()).filter((e) => e.kind === 'pi.assistant').length < 6; i++)
      await delay(100);
    const prior = (await recent()).find(
      (e) => e.kind === 'pi.tool-result' && e.model[0].toolName === 'assign_task',
    );
    const n = (await recent()).filter((e) => e.kind === 'pi.assistant').length;
    await script(lead.id, 'Disposable handoff', [
      'AFTER_SECRET',
      ...Array(n - 1).fill('unused'),
      callAnswer('handoff', { text: 'HANDOFF_SECRET' }),
      'SECRET',
    ]);
    await targetFeed.submit(
      { parts: ['Please review the early steps.'], whenBusy: 'followUp', requestId: 'handoff' },
      ctx,
    );
    for (let i = 0; i < 100 && !(await recent()).some((e) => e.kind === 'pi.reset'); i++) await delay(100);
    const reset = (await recent()).find((e) => e.kind === 'pi.reset');
    assert.ok(reset?.id > prior.id, 'native handoff after task');
    const config = withTicks(
      await client.get(AgentConversation, { session: lead.id, conversation: ROOT_MAIN }, ctx),
      'configure',
    );
    for (let i = 0; i < 3; i++) {
      await targetFeed.submit(
        {
          parts: ['Synthetic turn ' + i + ' ' + 'padding '.repeat(400)],
          whenBusy: 'followUp',
          requestId: 'pad-user-' + i,
        },
        ctx,
      );
      for (
        let j = 0;
        j < 100 &&
        (await recent()).filter((e) => e.id > reset.id && e.kind === 'pi.assistant').length < i + 2;
        j++
      )
        await delay(60);
    }
    await config.compact({}, ctx);
    for (let i = 0; i < 50 && !(await recent()).some((e) => e.kind === 'pi.compaction'); i++)
      await delay(100);
    const compact = (await recent()).find((e) => e.kind === 'pi.compaction');
    assert.ok(compact?.id > reset.id);
    const input = (await recent()).find((e) => e.kind === 'pi.harness.input');
    assert.ok(input);
    if (process.argv.includes('--investigation')) {
      const { InvestigationOwner } = await import(join(dir, 'auditor.ts'));
      const { thingsStore } = await import('@earendil-works/pi-roam/v1/testing');
      const { inputAuthor } = await import('@earendil-works/pi-roam/v1/harness');
      const store = await thingsStore(server.host, ctx);
      await coord.setGrant({ ...route, delegate: true, remove: true }, ctx);
      for (const session of [lead.id, auditor])
        await store.setPrivate({ workspace: session, private: true }, ctx);
      const ctl = await client.get(InvestigationOwner, {}, ctx);
      const feed = withTicks(
        await client.get(AgentConversation, { session: auditor, conversation: ROOT_MAIN }, ctx),
        'send',
      );
      const submissions = async () => (await feed.entries({ order: 'descending', limit: 100 }, ctx)).items;
      const pauseUntil = async (fn, label) => {
        for (let i = 0; i < 200; i++) {
          const value = await fn();
          if (value) return value;
          await delay(60);
        }
        assert.fail(label);
      };
      // A submitted input or assistant entry is not a completed owner turn.
      // Match the native request first, then wait for its worker to settle
      // before replacing the scripted provider. No prompt or replay on timeout.
      const { Queue } = await import(join(dir, 'queue-contract.ts'));
      const finishedTurn = (requestId) =>
        server.host.root(async (c) => {
          const queue = await c.get(Queue, { session: auditor });
          const id = await pauseUntil(
            () =>
              queue.auditSubmission(
                { conversation: ROOT_MAIN, requests: [`sessions:${by.person}:${requestId}`] },
                c,
              ),
            'missing native owner input',
          );
          await pauseUntil(async () => !(await queue.context({}, c)).busy, 'owner turn still running');
          const rows = await submissions();
          const input = rows.find((e) => e.id === id);
          assert.equal(input?.kind, 'pi.harness.input');
          assert.equal(inputAuthor(input).person, by.person);
          const turn = rows.filter((e) => e.id > id);
          assert.ok(!turn.some((e) => e.kind === 'pi.harness.input'), 'unexpected later input');
          assert.ok(
            turn.some((e) => e.kind === 'pi.assistant'),
            'no response to owner turn',
          );
          return turn;
        }, ctx);
      await script(auditor, 'Investigation', ['Waiting']);
      await app.getByText('Session investigations', { exact: true }).click();
      await app.getByLabel('Auditor session', { exact: true }).selectOption(`${source}:${auditor}`);
      await app.getByLabel('Target session', { exact: true }).selectOption(`${thing}:${lead.id}`);
      await app.getByText(/A private project is not enough/).waitFor();
      assert.equal(await app.getByLabel('Investigation delegation').isChecked(), false);
      assert.equal(await app.getByLabel('Investigation return').isChecked(), false);
      assert.equal(
        await app
          .getByLabel('Target session', { exact: true })
          .locator(`option[value="${thing}:${analyst.id}"]`)
          .count(),
        0,
      );
      await app.getByRole('button', { name: /Whole Lead metadata/ }).click();
      assert.equal(await app.getByLabel('Investigation delegation').isChecked(), true);
      assert.equal(await app.getByLabel('Investigation return').isChecked(), true);
      await app.getByRole('button', { name: 'Grant & Run' }).click();
      const run = await pauseUntil(async () => (await ctl.progress({}, ctx))[0], 'no UI grant');
      assert.equal(run.range, 'whole');
      assert.ok(run.kinds.includes('delegation') && run.kinds.includes('return'));
      assert.equal(run.extended, false);
      assert.equal(run.operator, lead.id);
      assert.equal(run.contentEntry, undefined);
      const launch = await pauseUntil(
        async () =>
          (await submissions()).find(
            (e) => e.kind === 'pi.harness.input' && JSON.stringify(e.model).includes(run.grant),
          ),
        'no owner submit',
      );
      assert.equal(inputAuthor(launch).person, by.person);
      assert.equal(
        (await submissions()).filter(
          (e) => e.kind === 'pi.harness.input' && JSON.stringify(e.model).includes(run.grant),
        ).length,
        1,
      );
      await app.getByRole('button', { name: 'Cancel investigation' }).click();
      await pauseUntil(
        async () => (await ctl.progress({}, ctx))[0].reason === 'cancelled',
        'no cancellation',
      );
      await finishedTurn(run.grant);
      console.log('PASS signed Grant & Run submitted once from Today without a route, owner cancelled');
      const base = {
        ...route,
        conversation: ROOT_MAIN,
        range: 'whole',
        kinds: ['tool', 'delegation', 'return'],
      };
      await assert.rejects(guest.get(InvestigationOwner, {}, ctx));
      await assert.rejects(worker.get(InvestigationOwner, {}, ctx));
      const visitor = await person(server, { name: 'Visitor' }, ctx),
        party = { kind: 'person', person: visitor.person },
        agentParty = { kind: 'agent', session: analyst.id };
      const group = await store.makeGroup({ name: 'Trial group', managedBy: { kind: 'people' } }, ctx);
      const groupParty = { kind: 'group', group };
      const sourceOf = { kind: 'manual' };
      const role = (row, rung = 'viewer') =>
        store.setRole({ ...row, role: rung, source: sourceOf, by: sourceOf }, ctx);
      const elevate = (row) => store.elevate({ ...row, until: Date.now() + 60000, by: sourceOf }, ctx);
      const candidates = [
        { session: auditor, grid: source },
        { session: lead.id, grid: thing },
      ];
      const eligible = () => ctl.eligible({ candidates }, ctx);
      const listed = () =>
        server.host.root(async (c) => {
          const roster = await c.get(RolePersons, { workspace: PI_WORKSPACE });
          await roster.persons.watch(c);
          return roster.persons.value.includes(visitor.person);
        }, ctx);
      const refuse = async (label) => {
        assert.ok((await eligible()).length < 2, label);
        await assert.rejects(ctl.start(base, ctx), label);
      };
      const direct = { workspace: auditor, party };
      const inherited = { workspace, party: agentParty };
      const elevated = { workspace: lead.id, party: agentParty };
      if (!process.argv.includes('--investigation-fault')) {
        const ungrant = await temporary(
          () => coord.setGrant({ ...route, delegate: true, remove: false }, ctx),
          () => coord.setGrant({ ...route, delegate: true, remove: true }, ctx),
        );
        assert.equal((await eligible()).length, 2);
        await ungrant();
        const clear = await temporary(
          () => role({ workspace: analyst.id, party }),
          () => store.unsetRole({ workspace: analyst.id, party }, ctx),
        );
        assert.equal(await listed(), true);
        assert.equal((await eligible()).length, 2);
        await clear();
        const membership = { group, person: visitor.person, source: sourceOf };
        const leave = await temporary(
          () => store.addToGroup(membership, ctx),
          () => store.removeFromGroup(membership, ctx),
        );
        for (const [label, row, rung] of [
          ['direct reader', direct, 'viewer'],
          ['target group', { workspace: lead.id, party: groupParty }, 'viewer'],
          ['inherited admin', { workspace, party }, 'admin'],
          ['inherited agent', inherited, 'admin'],
          ['direct agent', { workspace: auditor, party: agentParty }, 'viewer'],
        ]) {
          const remove = await temporary(
            () => role(row, rung),
            () => store.unsetRole(row, ctx),
          );
          assert.equal(await listed(), row.party.kind !== 'agent', label);
          await refuse(label);
          await remove();
          assert.equal((await eligible()).length, 2, label);
        }
        const demote = await temporary(
          () => store.setOwner({ person: visitor.person, owner: true }, ctx),
          () => store.setOwner({ person: visitor.person, owner: false }, ctx),
        );
        assert.equal(await listed(), true);
        await refuse('co-owner');
        await demote();
        for (const row of [direct, elevated, { workspace: auditor, party: groupParty }]) {
          const revoke = await temporary(
            () => elevate(row),
            () => store.takeBack(row, ctx),
          );
          assert.equal(await listed(), false);
          await refuse('elevation only');
          await revoke();
          assert.equal((await eligible()).length, 2);
        }
        await leave();
        console.log(
          'PASS ordinary coordination preserves eligibility, direct/group/inherited/other owner/agent and elevation-only audience denied',
        );
      }
      const globalReader = { workspace: store.pi, party: agentParty };
      const inherit = () =>
        temporary(
          () => role(globalReader, 'admin'),
          () => store.unsetRole(globalReader, ctx),
        );
      const reviewed = async (scope) => {
        const { name, ...readerApproval } = await ctl.reviewReader(scope, ctx);
        assert.equal(readerApproval.reader, analyst.id);
        assert.ok(name);
        return { ...scope, readerApproval };
      };
      const runTool = async (job, code, requestId = job.grant) => {
        const before = await submissions(),
          n = before.filter((e) => e.kind === 'pi.assistant').length;
        await script(
          auditor,
          'Read ' + n,
          [...Array(n).fill('unused'), callAnswer('codemode', { code }), 'Done'],
          true,
        );
        await feed.submit({ parts: ['Investigate'], whenBusy: 'followUp', requestId }, ctx);
        const turn = await finishedTurn(requestId);
        const results = turn.filter((e) => e.kind === 'pi.tool-result');
        assert.equal(results.length, 1);
        const result = results[0].model[0];
        assert.equal(result.toolName, 'codemode');
        assert.ok(
          turn.some((e) => e.id > results[0].id && e.kind === 'pi.assistant'),
          'missing final answer',
        );
        assert.equal(result.isError, false);
        return JSON.parse(result.content.at(-1).text);
      };
      const tool = 'tools.manolo__kurowire__grid__investigate_session';
      if (process.argv.includes('--investigation-fault')) {
        console.log('audit phase: completion');
        const status = async (job) => (await ctl.progress({}, ctx)).find((row) => row.grant === job.grant);
        const read = (job, page = 1) =>
          `try{const p=await ${tool}({grant:'${job.grant}',page:${page}});return {scanned:p.scanned,more:p.more,upper:p.upper}}catch{return {denied:true}}`;
        for (const [kind, expected] of [
          ['handoff', 'awaiting'],
          ['usage', 'failed'],
        ]) {
          const scope = { ...base, kinds: [kind] };
          const job = await ctl.start(scope, ctx);
          const result = await runTool(job, read(job));
          if (kind === 'usage') assert.equal(result.denied, true);
          else assert.equal(result.more, false);
          assert.equal((await status(job)).reason, expected);
          await assert.rejects(ctl.start({ ...scope, range: 'since' }, ctx));
        }
        console.log(
          'PASS absent worker acknowledgment and failed receipt commit cannot establish a since baseline',
        );
        console.log('audit phase: audience');
        for (const [, add, remove] of [
          ['new person', () => role(direct), () => store.unsetRole(direct, ctx)],
          ['inherited agent', () => role(inherited, 'admin'), () => store.unsetRole(inherited, ctx)],
          [
            'group grant',
            () => role({ workspace: lead.id, party: groupParty }),
            () => store.unsetRole({ workspace: lead.id, party: groupParty }, ctx),
          ],
          ['temporary elevation', () => elevate(elevated), () => store.takeBack(elevated, ctx)],
          [
            'roster only',
            () => role({ workspace: analyst.id, party }),
            () => store.unsetRole({ workspace: analyst.id, party }, ctx),
          ],
        ]) {
          const scope = { ...base, kinds: ['anchor'] };
          const job = await ctl.start(scope, ctx);
          await atGate(dir, job.grant, () => runTool(job, read(job)), add, remove);
          assert.equal((await status(job)).reason, 'failed');
          await assert.rejects(ctl.start({ ...scope, range: 'since' }, ctx));
        }
        console.log('PASS final release blocks new roster, reader, inherited agent and temporary elevation');
        const removeInherited = await inherit();
        const timeoutPlan = await reviewed({ ...base, kinds: ['delegation'] });
        const beforeTimeout = (await ctl.progress({}, ctx)).length;
        await assert.rejects(ctl.start(timeoutPlan, ctx));
        assert.equal((await ctl.progress({}, ctx)).length, beforeTimeout);
        console.log('PASS ticket denied at exactly 120000 ms without issuing a grant');
        console.log('audit phase: reader');
        for (const [kind, add, remove] of [
          [
            'anchor',
            () => role({ workspace: lead.id, party: agentParty }, 'admin'),
            () => store.unsetRole({ workspace: lead.id, party: agentParty }, ctx),
          ],
          ['anchor', () => store.unsetRole(globalReader, ctx), () => role(globalReader, 'admin')],
          ['tool', () => role(direct), () => store.unsetRole(direct, ctx)],
        ]) {
          const scope = { ...base, kinds: [kind] };
          const job = await ctl.start(await reviewed(scope), ctx);
          await atGate(dir, job.grant, () => runTool(job, read(job)), add, remove);
          await assert.rejects(ctl.reviewReader({ ...scope, range: 'since' }, ctx));
        }
        await removeInherited();
        console.log('PASS approved-reader drift denied at release and acknowledgment');
        console.log('audit phase: expiry');
        const lateScope = { ...base, kinds: ['return'] };
        const late = await ctl.start(lateScope, ctx);
        assert.equal((await runTool(late, read(late))).denied, true);
        await assert.rejects(ctl.start({ ...lateScope, range: 'since' }, ctx));
        const ackScope = { ...base, kinds: ['compaction'] };
        const ackJob = await ctl.start(ackScope, ctx);
        const completed = await runTool(ackJob, read(ackJob));
        assert.equal(completed.more, false);
        assert.equal((await status(ackJob)).reason, 'exhausted');
        const since = await ctl.start({ ...ackScope, range: 'since' }, ctx);
        assert.equal((await status(since)).lower, completed.upper);
        console.log('PASS expiry after staging completion returns success and establishes matching since');
        console.log('audit phase: renewal');
        for (let i = 0; i < 105; i++)
          await targetFeed.submit(
            { parts: ['CHAT_SECRET'], whenBusy: 'followUp', to: 'people', requestId: 'expiry-' + i },
            ctx,
          );
        const revokeExpired = await inherit();
        const stopped = await ctl.start(await reviewed({ ...base, kinds: ['failure'] }), ctx);
        assert.equal((await runTool(stopped, read(stopped))).more, true);
        assert.equal((await status(stopped)).renewable, false);
        await assert.rejects(ctl.renew({ grant: stopped.grant }, ctx));
        await revokeExpired();
        const expired = await ctl.start({ ...base, kinds: ['failure'] }, ctx);
        const first = await runTool(expired, read(expired));
        assert.equal(first.scanned, 100);
        assert.equal(first.more, true);
        const p = await status(expired);
        assert.equal(p.reason, 'expired');
        assert.equal(p.renewable, true);
        await assert.rejects(ctl.resume({ grant: expired.grant }, ctx));
        await targetFeed.submit(
          { parts: ['LATE_SECRET'], whenBusy: 'followUp', to: 'people', requestId: 'late' },
          ctx,
        );
        const renewal = await ctl.renew({ grant: expired.grant }, ctx);
        assert.equal(renewal.upper, first.upper);
        assert.notEqual(renewal.grant, expired.grant);
        await assert.rejects(ctl.renew({ grant: expired.grant }, ctx));
        const result = await runTool(
          renewal,
          `let denied=false;try{await ${tool}({grant:'${expired.grant}',page:2})}catch{denied=true}const next=await ${tool}({grant:'${renewal.grant}',page:1});return {denied,scanned:next.scanned,upper:next.upper,more:next.more}`,
        );
        assert.equal(result.denied, true);
        assert.equal(result.upper, first.upper);
        assert.ok(result.scanned > 100);
        assert.equal(result.more, false);
        const feedRows = await targetFeed.entries(
          { order: 'descending', limit: 100, maxEntry: JSON.parse(p.summary).before - 1 },
          ctx,
        );
        assert.equal(result.scanned, 100 + feedRows.items.length);
        assert.equal((await status(renewal)).reason, 'exhausted');
        console.log(
          'PASS expired mid-scan, fresh approval retained cursor and frozen ceiling; old authority unusable',
        );
        return;
      }
      const endReview = await inherit();
      assert.equal((await eligible()).length, 0);
      assert.equal((await ctl.eligible({ candidates, includeInherited: true }, ctx)).length, 2);
      await assert.rejects(ctl.start(base, ctx));
      const grantButton = app.getByRole('button', { name: 'Grant & Run' });
      await app.getByLabel('Include sessions with one inherited Global Admin agent').check();
      await app.getByLabel('Auditor session', { exact: true }).selectOption(`${source}:${auditor}`);
      await app.getByLabel('Target session', { exact: true }).selectOption(`${thing}:${lead.id}`);
      assert.equal(await grantButton.isDisabled(), true);
      assert.equal(await app.getByLabel(/Allow later direct/).isDisabled(), true);
      assert.equal(await app.getByLabel(/Also share one/).isDisabled(), true);
      await app.getByRole('button', { name: 'Review inherited reader' }).click();
      await app.getByText(analyst.id, { exact: true }).first().waitFor();
      const confirm = app.getByLabel('I acknowledge this existing reader for this investigation only');
      assert.equal(await confirm.isChecked(), false);
      await confirm.check();
      assert.equal(await grantButton.isEnabled(), true);
      await app.getByLabel('Investigation return').uncheck();
      assert.equal(await grantButton.isDisabled(), true);
      await app.getByRole('button', { name: 'Review inherited reader' }).click();
      await confirm.check();
      await grantButton.click();
      const fromUI = await pauseUntil(
        async () => (await ctl.progress({}, ctx)).find((x) => x.reader === analyst.id),
        'no approved UI grant',
      );
      await pauseUntil(
        async () =>
          (await submissions()).some(
            (e) => e.kind === 'pi.harness.input' && JSON.stringify(e.model).includes(fromUI.grant),
          ),
        'no approved owner turn',
      );
      await ctl.cancel({ grant: fromUI.grant }, ctx);
      await finishedTurn(fromUI.grant);
      for (const mutate of [
        (p) => (p.readerApproval.ticket = 'x'.repeat(36)),
        (p) => (p.readerApproval.reader = lead.id),
        (p) => p.readerApproval.upper++,
        (p) => p.readerApproval.lower++,
        (p) => (p.extended = true),
        (p) => (p.content = { entry: 1, requestId: 'test', approvedText: 'test' }),
        (p) => (p.kinds = ['tool']),
        (p) => (p.operator = analyst.id),
        (p) => (p.conversation = '2'),
      ]) {
        const changed = await reviewed(base);
        mutate(changed);
        await assert.rejects(ctl.start(changed, ctx));
      }
      const stale = await reviewed(base);
      await targetFeed.submit(
        { parts: ['Another entry'], to: 'people', whenBusy: 'followUp', requestId: 'shift' },
        ctx,
      );
      await assert.rejects(ctl.start(stale, ctx));
      const unshare = await temporary(
        () => role(direct),
        () => store.unsetRole(direct, ctx),
      );
      await assert.rejects(ctl.reviewReader(base, ctx));
      await unshare();
      const takeBack = await temporary(
        () => elevate(elevated),
        () => store.takeBack(elevated, ctx),
      );
      await assert.rejects(ctl.reviewReader(base, ctx));
      await takeBack();
      const one = await reviewed(base);
      const granted = await ctl.start(one, ctx);
      await assert.rejects(ctl.start(one, ctx));
      await assert.rejects(ctl.resume({ grant: granted.grant }, ctx));
      const batch = await runTool(granted, `return await ${tool}({grant:'${granted.grant}',page:1})`);
      assert.equal(batch.upper, one.readerApproval.upper);
      assert.equal((await ctl.progress({}, ctx)).find((x) => x.grant === granted.grant).reason, 'exhausted');
      await endReview();
      console.log('PASS explicit one-use native Global Admin reader review');
      const full = await ctl.start(base, ctx);
      const status = await runTool(
        full,
        `const call=${tool};const grant='${full.grant}';const one=await call({grant,page:1,entry:${prior.id}});let page=2,out;do{out=await call({grant,page:page++})}while(out.more&&page<20);return {events:one.events,summary:JSON.parse(out.summary)}`,
      );
      assert.equal(status.summary.more, false);
      assert.ok(status.events.some((e) => e.entry === prior.id && e.tool === 'assign_task'));
      assert.equal(status.summary.totals.delegations, 2);
      assert.equal(status.summary.totals.returns, 2);
      const since = await ctl.start({ ...base, range: 'since' }, ctx);
      const delta = await runTool(since, `return await ${tool}({grant:'${since.grant}',page:1})`);
      assert.equal(delta.more, false);
      assert.equal(delta.scanned, 0);
      console.log('PASS scoped drill-down and exhausted matching since baseline, no double count');
      const text = 'Please review the early steps.';
      const input = (await recent()).find(
        (e) => e.kind === 'pi.harness.input' && JSON.stringify(e.model).includes(text),
      );
      const choice = { entry: input.id, requestId: 'handoff' };
      assert.equal(await ctl.preview({ ...route, conversation: ROOT_MAIN, ...choice }, ctx), text);
      const content = { ...choice, approvedText: text };
      await assert.rejects(ctl.start({ ...base, content, extended: true }, ctx));
      await assert.rejects(ctl.start({ ...base, content: { ...content, approvedText: 'Wrong' } }, ctx));
      const job = await ctl.start({ ...base, content }, ctx);
      const approved = await runTool(
        job,
        `const grant='${job.grant}';const first=await ${tool}({grant,page:1,entry:${choice.entry}});const repeat=await ${tool}({grant,page:2,entry:${choice.entry}});return [first,repeat]`,
      );
      assert.equal(approved[0].excerpt, text);
      assert.equal(approved[0].untrusted, true);
      assert.equal(approved[1].excerpt, undefined);
      assert.ok(!JSON.stringify(await ctl.progress({}, ctx)).includes(text));
      assert.ok(!JSON.stringify(await owner.history({}, ctx)).includes(text));
      console.log('PASS explicit exact recorded input released once only, never in receipts');
      return;
    }
    if (barrier) {
      const changes = [
        (enabled) => grid.setSettings({ frozen: enabled }, ctx),
        (enabled) => grid.updateAgent({ id: lead.id, operator: !enabled }, ctx),
        (enabled) => grid.setSettings({ hourly: enabled ? 1 : 0 }, ctx),
        async () => {},
      ];
      const refs = [];
      for (const change of changes) {
        const now = Date.now();
        refs.push(
          await owner.authorize(
            {
              ...route,
              conversation: ROOT_MAIN,
              start: now - 600000,
              end: now,
              expires: now + 240000,
              kinds: ['handoff'],
            },
            ctx,
          ),
        );
      }
      await script(
        auditor,
        'Board race',
        refs.flatMap(({ grant }, i) => [
          callAnswer('codemode', {
            code: `try{const p=await tools.manolo__kurowire__grid__audit_lead(${JSON.stringify({ grant, grid: thing, page: 1 })});return p.events.length?'allowed-${i}':'empty-${i}'}catch{return 'blocked-${i}'}`,
          }),
          `Finished ${i}`,
        ]),
      );
      const feed = withTicks(
        await client.get(AgentConversation, { session: auditor, conversation: ROOT_MAIN }, ctx),
        'send',
      );
      for (const [i, { grant }] of refs.entries()) {
        await feed.submit({ parts: ['Read markers'], whenBusy: 'followUp', requestId: 'race-' + i }, ctx);
        const flag = join(barrier, 'gate-' + grant) + '.wait';
        for (let n = 0; n < 200 && !existsSync(flag); n++) await delay(50);
        assert.ok(existsSync(flag), 'verified owner turn reached final release ' + i);
        const restore = await temporary(
          () => changes[i](true),
          () => changes[i](false),
        );
        await writeFile(join(barrier, 'gate-' + grant) + '.go', '');
        const answer = async () =>
          JSON.stringify(
            (await feed.entries({ order: 'descending', limit: 50 }, ctx)).items
              .flatMap((e) => e.model ?? [])
              .filter((m) => m.role === 'toolResult')
              .map((m) => m.content),
          );
        const expected = (i === 3 ? 'allowed-' : 'blocked-') + i;
        for (let n = 0; n < 150 && !(await answer()).includes(expected); n++) await delay(50);
        assert.ok((await answer()).includes(expected), expected);
        assert.ok(!existsSync(join(barrier, 'gate-' + grant) + '.timeout'));
        assert.ok(existsSync(join(barrier, 'gate-' + grant) + '.released'));
        await restore();
      }
      assert.ok((await owner.history({}, ctx)).every(({ record: r }) => r.authorized.length === 1));
      console.log('PASS after final proof: frozen, demoted, capped all blocked; unchanged control released');
      return;
    }
    for (let i = 0; i < 600; i++)
      await targetFeed.submit(
        { parts: ['CHAT_SECRET'], whenBusy: 'followUp', to: 'people', requestId: 'pad-' + i },
        ctx,
      );
    const end = Date.now();
    const scope = {
      ...route,
      conversation: ROOT_MAIN,
      start: end - 600000,
      end,
      expires: end + 120000,
      kinds: ['anchor', 'usage', 'tool', 'failure', 'handoff', 'compaction'],
    };
    const fixture = (kind, role, timestamp, extra = {}) => ({
      id: 7,
      conversationId: 1,
      kind,
      model: [{ role, timestamp, content: 'SECRET', ...extra }],
    });
    const rows = [
      fixture('pi.reset', 'user', end - 1),
      fixture('pi.compaction', 'user', scope.start),
      fixture('pi.compaction', 'user', undefined),
      fixture('pi.compaction', 'user', end),
      fixture('pi.tool-result', 'toolResult', end - 1, { toolName: 'SECRET', isError: true }),
      fixture('pi.assistant', 'assistant', end - 1, {
        stopReason: 'error',
        usage: { totalTokens: 24 },
        errorMessage: 'SECRET',
      }),
    ];
    const old = end - 2 * 86400000;
    const historic = { ...scope, historical: true, start: old - 60000, end: old };
    const entries = Array.from({ length: 701 }, (_, n) => ({
      ...fixture('pi.harness.input', 'user', n === 0 ? old - 1 : end - 1),
      id: n + 1,
    }));
    const read = async (before) => {
      const rows = entries.filter((e) => before === undefined || e.id < before);
      return { items: rows.slice(-100), more: rows.length > 100 };
    };
    const skipped = await scan(historic, 1, undefined, read);
    assert.deepEqual(skipped.events, []);
    assert.ok(skipped.more);
    const found = await scan(historic, 2, skipped.before, read);
    assert.deepEqual(found.events, [{ entry: 1, kind: 'anchor', anchor: 'input', at: old - 1 }]);
    assert.equal(found.more || found.gaps || found.truncated, false);
    const absent = await scan({ ...historic, kinds: ['handoff'] }, 1, 2, read);
    assert.equal(absent.events.length, 0);
    assert.equal(absent.gaps || absent.more || absent.truncated, false);
    const untimed = await scan(historic, 1, undefined, async () => ({
      items: [fixture('pi.reset', 'user', undefined)],
      more: false,
    }));
    assert.equal(untimed.gaps, true);
    assert.deepEqual(untimed.events, []);
    const limited = await scan(historic, 6, undefined, read);
    assert.equal(limited.truncated, true);
    assert.equal(limited.more, false);
    assert.deepEqual(
      project(scope, [fixture('pi.user', 'user', end - 1), fixture('pi.harness.input', 'user', end - 2)]).map(
        (e) => e.anchor,
      ),
      ['continuation', 'input'],
    );
    console.log(
      'PASS two-day-old incident behind 700 later inputs, bounded truncation, untimed gap vs no match',
    );
    const events = project(scope, rows);
    assert.deepEqual(
      events.map((e) => e.kind),
      ['handoff', 'compaction', 'failure', 'anchor', 'usage', 'failure'],
    );
    assert.equal(project({ ...scope, kinds: ['tool'] }, rows).length, 0);
    assert.doesNotMatch(JSON.stringify(events), /SECRET/);

    for (const patch of [
      { operator: auditor },
      { operator: analyst.id },
      { agent: analyst.id },
      { conversation: '2' },
      { start: end },
      { start: end - 900001 },
      { start: end - 8 * 86400000, end: end - 8 * 86400000 + 1 },
      { upper: input.id },
      { historical: true, upper: 0 },
      { historical: true, upper: reset.id, request: 'example', kinds: ['delegation'] },
      { expires: end + 360000 },
      { expires: end - 1 },
      { expires: end + 999999 },
      { kinds: [] },
    ])
      await assert.rejects(owner.authorize({ ...scope, ...patch }, ctx));
    await app.getByText('Cross-grid grants', { exact: true }).click();
    await app.getByText('Lead metadata audits', { exact: true }).click();
    await app.getByLabel('Auditor → Lead').selectOption({ index: 1 });
    await app.getByLabel('handoff', { exact: true }).check();
    const historical = app.getByLabel('Choose a past window');
    await historical.check();
    await app.getByLabel('End (UTC, exclusive)').fill(new Date(old).toISOString().slice(0, 16));
    await app.getByLabel('Minutes before end').fill('8');
    await app.getByLabel('Upper entry ID (optional)').fill(String(reset.id));
    await app.getByRole('button', { name: 'Grant five-minute audit' }).click();
    await app.getByText(/Tell Auditor/).waitFor();
    const ui = (await owner.history({}, ctx))[0].record;
    assert.deepEqual(ui.scope.kinds, ['handoff']);
    assert.equal(ui.scope.end, Math.floor(old / 60000) * 60000);
    assert.equal(ui.scope.end - ui.scope.start, 480000);
    assert.equal(ui.scope.upper, reset.id);
    assert.ok(ui.scope.expires > ui.issued + 270000);
    await historical.uncheck();
    await app.getByRole('button', { name: 'Revoke audit' }).click();
    await app
      .locator('[data-audit="' + ui.grant + '"]')
      .filter({ hasText: 'revoked' })
      .waitFor();
    assert.ok((await owner.history({}, ctx))[0].record.revoked);
    console.log('PASS signed Today audit grant and revoke');
    await app.getByRole('button', { name: 'Grant five-minute audit' }).click();
    await app.getByText(/Tell Auditor/).waitFor();
    const uiGrant = (await owner.history({}, ctx))[0].record.grant;
    assert.notEqual(uiGrant, ui.grant);
    const good = await owner.authorize(
      { ...scope, historical: true, request: 'example', kinds: [...scope.kinds, 'delegation', 'return'] },
      ctx,
    );
    const revoked = await owner.authorize(scope, ctx);
    await owner.revoke(revoked, ctx);
    const held = await worker.get(Auditor, {}, ctx);
    await assert.rejects(held.page({ ...good, grid: thing, page: 1, nonce: good.grant }, ctx));
    const first = { grant: uiGrant };
    const stale = await owner.authorize(scope, ctx);
    const pinned = await owner.authorize(
      { ...scope, historical: true, upper: reset.id, kinds: ['handoff', 'compaction'] },
      ctx,
    );
    const bounded = await owner.authorize(scope, ctx);
    const args = [revoked, { grant: crypto.randomUUID() }, good, good, first, stale].map((x) => ({
      ...x,
      grid: thing,
      page: 1,
    }));
    if (!fault) {
      args.push({ ...pinned, grid: thing, page: 1 });
      for (let page = 1; page <= 6; page++) args.push({ ...bounded, grid: thing, page });
    }
    args.push({ ...good, page: 2, grid: thing });
    const code = `const out=[];for(const arg of ${JSON.stringify(args)}){try{out.push(await tools.manolo__kurowire__grid__audit_lead(arg))}catch{out.push('denied')}}return out;`;
    await script(auditor, 'Auditor', [
      callAnswer('codemode', { code }),
      'Audit finished',
      callAnswer('codemode', {
        code: `try{return await tools.manolo__kurowire__grid__audit_lead(${JSON.stringify({ ...first, grid: thing, page: 2 })})}catch{return 'revocation confirmed'}`,
      }),
      'Done',
      callAnswer('codemode', {
        code: `try{return await tools.manolo__kurowire__grid__audit_lead(${JSON.stringify({ ...stale, grid: thing, page: 2 })})}catch{return 'restart refused'}`,
      }),
      'Restart done',
    ]);
    const feed = withTicks(
      await client.get(AgentConversation, { session: auditor, conversation: ROOT_MAIN }, ctx),
      'send',
    );
    await feed.submit({ parts: ['Read metadata'], whenBusy: 'followUp', requestId: 'audit-test' }, ctx);
    const transcript = async () =>
      JSON.stringify(
        (await feed.entries({ order: 'descending', limit: 20 }, ctx)).items
          .flatMap((e) => e.model ?? [])
          .filter((m) => m.role === 'toolResult')
          .map((m) => m.content),
      );
    for (let i = 0; i < 180 && (await transcript()) === '[]'; i++) await delay(100);
    const result = await transcript();
    const history = (await owner.history({}, ctx)).map((r) => r.record);
    if (fault) {
      assert.equal(history.find((r) => r.grant === good.grant).authorized.length, 1);
      assert.equal(JSON.parse(JSON.parse(result)[0].at(-1).text).at(-1), 'denied');
      assert.doesNotMatch(result, /assign_task|"anchor"|handoff|SECRET|nonce/);
      console.log('PASS page 2 receipt write failure rolled back, no page released');
      return;
    }
    assert.equal(history.find((r) => r.grant === good.grant).authorized.length, 2);
    assert.equal(history.find((r) => r.grant === revoked.grant).authorized.length, 0);
    assert.match(result, /assign_task/);
    assert.match(result, /handoff/);
    const pages = JSON.parse(JSON.parse(result)[0].at(-1).text);
    const pin = pages[6];
    assert.ok(pin.anchored);
    assert.deepEqual(
      pin.events.map((e) => e.entry),
      [reset.id],
    );
    assert.ok(pages.at(-2).truncated && !pages.at(-2).more && pages.at(-2).gaps);
    assert.deepEqual(
      pages.slice(7, 13).flatMap((p) => p.events),
      [],
    );
    const pageEvents = pages.at(-1).events;
    assert.ok(pageEvents.some((e) => e.entry === input.id && e.anchor === 'input'));
    console.log(
      'PASS six later native pages hid older events; historical scan and pinned ceiling recovered them',
    );

    assert.ok(pageEvents.some((e) => e.entry === prior.id && e.tool === 'assign_task'));
    assert.ok(
      pageEvents.some(
        (e) => e.entry === reset.id && e.kind === 'handoff' && e.at === reset.model[0].timestamp,
      ),
    );
    assert.ok(
      pageEvents.some(
        (e) => e.entry === compact.id && e.kind === 'compaction' && e.at === compact.model[0].timestamp,
      ),
    );
    console.log(
      'PASS exact pre-handoff task anchor and native reset and compaction times survived both context changes',
    );
    assert.match(result, /anchor/);
    assert.match(result, /delegation/);
    assert.match(result, /return/);
    assert.match(result, /done/);
    assert.equal(result.match(/denied/g)?.length, 3);
    assert.doesNotMatch(result, /\bcat\b|punctuation|Three letters|Delegated|Received|nonce|SECRET/);
    await owner.revoke(first, ctx);
    await feed.submit({ parts: ['Read next'], whenBusy: 'followUp', requestId: 'audit-second' }, ctx);
    for (let i = 0; i < 180 && !(await transcript()).includes('revocation confirmed'); i++) await delay(100);
    assert.match(await transcript(), /revocation confirmed/);
    const receipt = (await owner.history({}, ctx)).map((r) => r.record).find((r) => r.grant === first.grant);
    assert.equal(receipt.attempts, 2);
    assert.equal(receipt.authorized.length, 1);
    assert.equal(history.find((r) => r.grant === stale.grant).authorized.length, 1);
    await page.close();
    const next = await server.restart(ctx);
    try {
      const reader = await next.client(by, ctx);
      const after = await reader.get(AuditOwner, {}, ctx);
      const records = await after.history({}, ctx);
      assert.ok(records.every((r) => r.retired));
      assert.doesNotMatch(JSON.stringify(records), /SECRET|example|cat|nonce|Three letters/);
      assert.ok(records.find((r) => r.record.grant === first.grant).record.revoked);
      const resumed = withTicks(
        await reader.get(AgentConversation, { session: auditor, conversation: ROOT_MAIN }, ctx),
        'send',
      );
      await resumed.submit(
        { parts: ['Read next page'], whenBusy: 'followUp', requestId: 'audit-restart' },
        ctx,
      );
      const refused = async () =>
        JSON.stringify(
          (await resumed.entries({ order: 'descending', limit: 20 }, ctx)).items
            .flatMap((e) => e.model ?? [])
            .filter((m) => m.role === 'toolResult')
            .map((m) => m.content),
        ).includes('restart refused');
      for (let i = 0; i < 180 && !(await refused()); i++) await delay(100);
      assert.ok(await refused());
      assert.equal(
        (await after.history({}, ctx)).find((r) => r.record.grant === stale.grant).record.authorized.length,
        1,
      );
      console.log(
        'PASS durable redacted authorization receipts and stale Auditor page denied after server restart',
      );
    } catch (error) {
      primaryFailed = true;
      throw error;
    } finally {
      await finish(primaryFailed, { server: () => next.close(ctx) });
    }
    console.log(
      'PASS packaged Auditor → Lead metadata only, signed owner, route, time, self, scope, revocation, replay and direct RPC denial',
    );
  } catch (error) {
    primaryFailed = true;
    throw error;
  } finally {
    await finish(primaryFailed, [
      ...[...undo].reverse().map((restore) => ['restore', restore]),
      ['guest', () => guest.close(ctx)],
      ['worker', () => worker.close(ctx)],
    ]);
  }
}

// Change only the disposable package, after verifying the pristine artifact.
export async function investigationFaults(dir) {
  const patch = async (file, marker, replacement) => {
    const path = join(dir, file),
      text = await readFile(path, 'utf8');
    assert.equal(text.split(marker).length, 2, marker);
    await writeFile(
      path,
      text.replace(marker, () => replacement),
    );
  };
  const path = join(dir, 'audit-server.ts');
  await writeFile(
    path,
    `import {existsSync,writeFileSync} from 'node:fs';import {setTimeout as pause} from 'node:timers/promises';` +
      (await readFile(path, 'utf8')),
  );
  await patch(
    'audit-server.ts',
    'release();',
    `if(plan.kinds.length===1&&plan.kinds[0]==='anchor'){
    ${gate(dir)}
  }release();`,
  );
  await patch(
    'audit-server.ts',
    "await receipts.change({ owner: r.owner, grant, page, op: 'complete' }, root);",
    `if(r.plan.kinds[0]==='compaction')globalThis.testExpiry=()=>{r.deadline=0;r.progress.expires=epochNow()-1;};
  await receipts.change({ owner: r.owner, grant, page, op: 'complete' }, root);`,
  );
  await patch(
    'audit-receipts.ts',
    'const now = epochNow();',
    `const now = (op==='complete'&&record.scope.kinds[0]==='return')?record.scope.expires:epochNow();`,
  );
  // Fix both reads of the review clock in this one disposable scope.
  await patch(
    'audit-server.ts',
    'until: performance.now() + 120000,',
    "until: (p.kinds[0]==='delegation'?100:performance.now()) + 120000,",
  );
  await patch(
    'audit-server.ts',
    'review.until > performance.now()',
    'review.until > (p.kinds[0]==="delegation"?120100:performance.now())',
  );
  const ackMarker =
    'live();\n              check(active(r) && !ctx.abortSignal?.aborted && r.acknowledgement === nonce);';
  await patch(
    'audit-server.ts',
    ackMarker,
    `
    if(r.binding&&r.plan.kinds[0]==='tool'){
      ${gate(dir)}
    }${ackMarker}`,
  );
  // Expire only the first investigation after its first real native page.
  await patch(
    'audit-server.ts',
    'r.state = state;',
    `r.state=state;
    if(plan.kinds.length===1 && plan.kinds[0]==='failure' && page===1 && !progress.scanned){
      progress.expires=epochNow()-1; r.deadline=0;
    }`,
  );
  await patch(
    'coordination-tools.ts',
    'if (!result.more)',
    `if(!result.more && result.summary.includes('"handoffs":1'))return result;
    if (!result.more)`,
  );
  await patch(
    'audit-receipts.ts',
    'tx.put(table, { ...row, record });',
    `tx.put(table, { ...row, record });
    if(op==='complete'&&record.scope.kinds.includes('usage'))throw denied();
    if(op==='complete'&&record.scope.kinds[0]==='compaction')globalThis.testExpiry();`,
  );
}
