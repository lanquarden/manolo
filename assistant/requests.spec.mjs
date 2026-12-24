import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT as context, defineFacet, Workspace, withTicks } from '@earendil-works/pi-roam/v1';
import { workspaceServer } from '@earendil-works/pi-roam/v1/server';
import { SessionWorkspace } from '@earendil-works/pi-roam/v1/sessions';
import { kindServer, owner, person, runTool, toolNames } from '@earendil-works/pi-roam/v1/testing';
import { Feedback, needsFollowUp, prepared, alreadyResolved } from './plugin/requests.ts';
import { registerRequests } from './plugin/requests-server.ts';

const ask = 'manolo__assistant__feedback__ask';
const read = 'manolo__assistant__feedback__read';
const prompt = { question: 'Where?', choices: ['Here', 'There'] };

test('native feedback thing and worker: opt-in, local decisions and stale replies', async (t) => {
  // The stock test worker refuses config below a group/world-writable temp directory.
  const before = process.env.TMPDIR;
  const dir = mkdtempSync(join(import.meta.dirname, '.feedback-'));
  process.env.TMPDIR = dir;
  let world;
  t.after(async () => {
    await world?.close();
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
    rmSync(dir, { recursive: true, force: true });
  });
  // Use the real session workspace kind without starting the sessions plugin or a model.
  world = await kindServer(
    {
      name: 'manolo.assistant',
      root: join(import.meta.dirname, 'plugin'),
      server: defineFacet(registerRequests),
    },
    Feedback,
    context,
    [{ name: 'pi.sessions', facet: defineFacet((host) => workspaceServer(host, SessionWorkspace, {})) }],
  );
  const me = { ...(await owner(world, context)), signIn: 'test' };
  const session = await world.things.makeWorkspace(
    {
      workspace: world.pi,
      kind: SessionWorkspace.name,
      name: 'Example',
      input: {},
      by: { kind: 'person', person: me.person },
    },
    context,
  );
  const make = (principal, workspace = session) =>
    world.host.root(
      async (ctx) => {
        const place = await ctx.get(Workspace, { workspace });
        return withTicks(place, 'make').makeThing({ kind: Feedback.name, name: 'Feedback', input: {} }, ctx);
      },
      context,
      { principal },
    );
  const other = {
    ...(await person(world, { name: 'Admin', in: [session], role: 'admin' }, context)),
    signIn: 'test',
  };
  await assert.rejects(make(me, world.pi), /Only an owner/);
  await assert.rejects(make(other), /Only an owner/);
  const at = { session, workspace: session };
  await world.giving(at, [], async (part) => assert.deepEqual(toolNames(part), []));
  const { thing } = await make(me);
  const outsider = { kind: 'worker', session: 'other-session' };
  await world.role(session, thing, { kind: 'agent', session: outsider.session }, 'editor');
  const as = (principal, fn) =>
    world.holding(principal, session, thing, (ref, ctx) => fn(withTicks(ref, 'respondFeedback'), ctx));
  const peek = (principal) => as(principal, (access, ctx) => access.pending(ctx));
  const receipt = (principal) => as(principal, (access, ctx) => access.receipt(ctx));
  const respond = (id, index) => as(me, (access, ctx) => access.respond({ id, index }, ctx));
  await world.giving(at, [thing], async (part, ctx) => {
    assert.deepEqual(toolNames(part), [ask, read]);
    const call = async (name, args) => JSON.parse(await runTool(part, name, args, ctx));
    for (const choices of [
      [''],
      ['One'],
      ['One', 'one'],
      ['One', 'Two\u202e'],
      ['One', 'Two', '3', '4', '5', '6'],
    ]) {
      await assert.rejects(call(ask, { ...prompt, choices }));
    }
    const { id } = await call(ask, prompt);
    assert.deepEqual(await peek(me), { id, ...prompt });
    await world.holding(outsider, session, thing, async (ref, ctx) => {
      const access = withTicks(ref, 'askFeedback');
      await assert.rejects(access.ask(prompt, ctx), /Wrong session/);
      await assert.rejects(access.readDecision({ id }, ctx), /Wrong session/);
    });
    await assert.rejects(
      as(other, (access, ctx) => access.respond({ id, index: 0 }, ctx)),
      /original owner/,
    );
    await assert.rejects(peek(other), /original owner/);
    await assert.rejects(peek({ ...me, signIn: undefined }), /original owner/);
    await assert.rejects(call(ask, prompt), /pending/);
    assert.equal((await call(read, { id })).status, 'pending');
    await assert.rejects(respond(id, 2), /outdated/);
    await respond(id, 1);
    assert.deepEqual(await receipt(me), { question: prompt.question, choice: 'There' });
    await assert.rejects(receipt(other), /original owner/);
    await assert.rejects(receipt({ ...me, signIn: undefined }), /original owner/);
    await assert.rejects(respond(id, 0), /outdated/);
    assert.equal(await peek(me), null);
    assert.deepEqual(await call(read, { id }), { status: 'answered', choice: 'There' });
    const custom = await call(ask, prompt);
    const answer = (text, index = -1, who = me) => as(who, (access, ctx) =>
      access.respond({ ...custom, index, custom: text }, ctx));
    for (const bad of [' ', 'x'.repeat(401), 'one\ntwo', 'x\u202e']) await assert.rejects(answer(bad));
    await assert.rejects(answer('both', 0));
    await assert.rejects(answer('not mine', -1, other));
    await answer('  Somewhere else  ');
    assert.deepEqual(await call(read, custom), { status: 'answered', choice: 'Somewhere else', source: 'owner-custom' });
    await assert.rejects(answer('replace'));
    const next = await call(ask, prompt);
    await assert.rejects(respond(id, 0), /outdated/);
    await assert.rejects(call(read, { id }), /Unknown/);
    assert.equal(await receipt(me), null);
    await respond(next.id, -1);
    assert.equal(await receipt(me), null);
    assert.deepEqual(await call(read, next), { status: 'dismissed', choice: '' });
  });
});


test('v2 feedback receipts fold only known resolved outcomes', () => {
  for (const result of [undefined, alreadyResolved, prepared(1), prepared(12)]) assert.equal(needsFollowUp(result), false);
  for (const result of ['Clarify the task', 'Could not confirm', 'Prepared an unknown result']) {
    assert.equal(needsFollowUp(result), true);
  }
});
