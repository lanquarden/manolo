import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT as context, defineFacet, Workspace, withTicks } from '@earendil-works/pi-roam/v1';
import { workspaceServer } from '@earendil-works/pi-roam/v1/server';
import { SessionWorkspace } from '@earendil-works/pi-roam/v1/sessions';
import { kindServer, owner, person, runTool, toolNames } from '@earendil-works/pi-roam/v1/testing';
import { registerReports } from './plugin/reports-server.ts';
import { TaskReports } from './plugin/reports.ts';

const reportTool = 'manolo__assistant__task_reports__report';
const update = {
  requestId: 'finding-1',
  kind: 'progress',
  summary: 'Found two options.',
  detail: 'Details\nRecorded in Coding.',
};

test('native report capability binds authenticated owner and worker and requires a private task', async (t) => {
  const before = process.env.TMPDIR;
  const dir = mkdtempSync(join(import.meta.dirname, '.report-test-'));
  process.env.TMPDIR = dir;
  let world;
  t.after(async () => {
    try {
      await world?.close();
    } finally {
      if (before === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = before;
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const reports = [];
  const writes = new Map();
  world = await kindServer(
    {
      name: 'manolo.assistant',
      root: join(import.meta.dirname, 'plugin'),
      server: defineFacet((host) =>
        registerReports(host, ({ owner, session, report }, ctx) => {
          assert.deepEqual(ctx.principal, { kind: 'worker', session });
          if (report.id === 'refused') throw Error('Run not bound');
          const key = `${owner}:${session}:${report.id}`;
          const { at, ...payload } = report;
          const previous = writes.get(key);
          if (previous) assert.deepEqual(payload, previous);
          else writes.set(key, payload);
          reports.push({ owner, session, report });
        }),
      ),
    },
    TaskReports,
    context,
    [{ name: 'pi.sessions', facet: defineFacet((host) => workspaceServer(host, SessionWorkspace, {})) }],
  );
  const me = { ...(await owner(world, context)), signIn: 'test' };
  const makeSession = (name) =>
    world.things.makeWorkspace(
      {
        workspace: world.pi,
        kind: SessionWorkspace.name,
        name,
        input: {},
        by: { kind: 'person', person: me.person },
      },
      context,
    );
  const session = await makeSession('Task');
  const secondSession = await makeSession('Second task');
  const admin = {
    ...(await person(world, { name: 'Other admin', in: [session], role: 'admin' }, context)),
    signIn: 'test',
  };
  const make = (principal, workspace) =>
    world.host.root(
      async (ctx) => {
        const place = withTicks(await ctx.get(Workspace, { workspace }), 'make');
        return place.makeThing({ kind: TaskReports.name, name: 'Task reports', input: {} }, ctx);
      },
      context,
      { principal },
    );
  const privacy = (workspace, privateFlag) =>
    world.things.setPrivate({ workspace, private: privateFlag }, context);
  await assert.rejects(make(me, world.pi), /private session/);
  await assert.rejects(make(me, session), /private session/);
  await privacy(session, true);
  await assert.rejects(make(admin, session), /Only an owner/);
  await privacy(secondSession, true);
  const { thing } = await make(me, session);
  const at = { session, workspace: session };
  const other = { kind: 'worker', session: secondSession };
  await world.role(session, thing, { kind: 'agent', session: secondSession }, 'editor');
  const call = (principal, workspace, args = update) =>
    world.holding(principal, workspace, thing, (ref, ctx) => withTicks(ref, 'reportTask').report(args, ctx));
  await world.giving(at, [], async (part) => assert.deepEqual(toolNames(part), []));
  await world.giving(at, [thing], async (part, ctx) => {
    assert.deepEqual(toolNames(part), [reportTool]);
    const invoke = async (args) => JSON.parse(await runTool(part, reportTool, args, ctx));
    for (const bad of [
      { ...update, requestId: 'bad space' },
      { ...update, kind: 'please-wake' },
      { ...update, summary: ' ' },
      { ...update, summary: 'Two\nlines' },
      { ...update, detail: 'contain\u202ed' },
      { ...update, session: secondSession },
      { ...update, turn: { input: 1, call: 2 } },
    ])
      await assert.rejects(invoke(bad));
    assert.deepEqual(reports, []);
    await assert.rejects(invoke({ ...update, requestId: 'refused' }), /Run not bound/);
    assert.deepEqual(reports, []);
    assert.deepEqual(await invoke(update), { id: 'finding-1' });
    assert.deepEqual(await invoke(update), { id: 'finding-1' });
    assert.equal(writes.size, 1);
    assert.deepEqual(reports[0], {
      owner: me.person,
      session,
      report: {
        id: 'finding-1',
        at: reports[0].report.at,
        kind: update.kind,
        summary: update.summary,
        detail: update.detail,
      },
    });
    assert.ok(Number.isSafeInteger(reports[0].report.at));
    await assert.rejects(call(other, session), /Wrong session/);
    await assert.rejects(
      call(other, session, {
        ...update,
        suggestion: {
          goal: 'Check routes',
          project: 'home-ops',
          relationship: 'blocking',
          rationale: 'UI blocked',
        },
      }),
      /Wrong session/,
    );
    await privacy(session, false);
    await assert.rejects(invoke({ ...update, requestId: 'shared-task' }), /private session/);
    await privacy(session, true);
    await world.things.move({ from: session, workspace: secondSession, thing }, context);
    await assert.rejects(call(other, secondSession), /Wrong session/);
    await assert.rejects(invoke({ ...update, requestId: 'moved-task' }));
  });
  assert.equal(reports.length, 2);
});
