import { callerKeyOf, constant, deny, forbidden, Workspace } from '@earendil-works/pi-roam/v1';
import { Project } from '@earendil-works/pi-roam/v1/coding';
import {
  admitOwner,
  callerKey,
  Gives,
  OwnerAccess,
  ServerRuntime,
  Things,
} from '@earendil-works/pi-roam/v1/server';
import { SessionWorkspace, type SessionSummary } from '@earendil-works/pi-roam/v1/sessions';
import { blockers } from './lifecycle-evidence.ts';
import { Lifecycle } from './lifecycle.ts';
import { GridKind } from './contract.ts';
import { ordinary } from './coordination-store.ts';
import { KurowireStore, boardOf } from './store.ts';
import { AskedStore } from './questions/store.ts';
import { RunStore } from './runs/store.ts';
import { Traces, MAX_ACTIVE } from './trace-store.ts';
import type { PluginHost } from './root.ts';

function check(ok: unknown): asserts ok {
  if (!ok) throw forbidden('Sector unavailable');
}

// Read passive stores only. In particular no grid.inspect (may write Git
// objects), worker controls, transcript, queue/sweep, or delivery operations.
export function serveLifecycle(host: PluginHost) {
  host.serve(
    Lifecycle,
    ({ project, grid }, principal, _, self) => {
      const runtime = self.registry(ServerRuntime);
      const caller = callerKey(principal);
      const place = self.get(Workspace, { workspace: project });
      const rights = self.get(Gives, { callerKey: caller, workspace: project });
      const row = self.liveQuery(self.get(KurowireStore, {}).boards.one, { grid }, { first: 1 });
      const revision = self.derive([place.info, rights.answers, row], ([p, g, { rows }]) =>
        p.present &&
        p.private &&
        p.kind === Project.name &&
        g[project]?.ticks.includes('share') &&
        g[grid]?.depth === 0 &&
        g[grid]?.kind === GridKind.name &&
        g[grid].ticks.includes('edit') &&
        rows[0]?.place === project
          ? rows[0].revision
          : -1,
      );
      return {
        revision,
        preview: async ({ sector, revision: expected, members }, ctx) => {
          check(
            principal.kind === 'person' &&
              ctx.principal?.kind === 'person' &&
              ctx.principal.signIn &&
              principal.person === ctx.principal.person &&
              expected >= 0 &&
              expected === revision.value,
          );
          try {
            return await runtime.value.host.root(async (root) => {
              const things = await root.get(Things, {});
              const owner = await root.get(OwnerAccess, { callerKey: caller });
              const store = await root.get(KurowireStore, {});
              const { board } = await boardOf(grid, root);
              const target = board.sectors.find((s) => s.id === sector);
              check(target && board.sectors.filter((s) => s.id === sector).length === 1);
              const ids = board.agents.filter((a) => a.sector === sector).map((a) => a.id);
              const selected = new Set(ids);
              check(
                ids.length === members.length &&
                  selected.size === ids.length &&
                  ids.every((id, i) => members[i] === id),
              );
              const refs = await Promise.all(
                ids.map(async (session) => ({
                  session,
                  ws: await root.get(Workspace, { workspace: session }),
                  rights: await root.get(Gives, { workspace: session, callerKey: caller }),
                  agent: await root.get(Gives, {
                    workspace: session,
                    callerKey: callerKeyOf({ kind: 'agent', session }),
                  }),
                })),
              );
              async function guard() {
                const [current, archive, boards] = await Promise.all([
                  boardOf(grid, root),
                  things.archivedOf({ workspaces: [project, ...ids] }, root),
                  store.boards.all.page({}, 500, root),
                ]);
                check(
                  current.place === project &&
                    current.revision === expected &&
                    !boards.next &&
                    archive.length === 1 + ids.length &&
                    archive.every((r) => !r.archived),
                );
                const occurrences = boards.items.flatMap((b) => b.board.agents.filter((a) => selected.has(a.id)));
                check(
                  occurrences.length === ids.length &&
                    ids.every((id) => occurrences.filter((a) => a.id === id).length === 1),
                );
                await ordinary(root, ...ids);
                for (const { session, ws, rights, agent } of refs) {
                  const info = ws.info.value;
                  check(
                    ws.state.value.kind === 'live' &&
                      info.present &&
                      info.private &&
                      info.parent === project &&
                      info.kind === SessionWorkspace.name &&
                      rights.state.value.kind === 'live' &&
                      rights.answers.value[session]?.ticks.includes('rename') &&
                      agent.state.value.kind === 'live' &&
                      agent.answers.value[grid]?.kind === GridKind.name &&
                      agent.answers.value[grid]?.depth === 1 &&
                      agent.answers.value[grid]?.ticks.includes('use'),
                  );
                }
                check(
                  [owner, rights, place].every((r) => r.state.value.kind === 'live') &&
                    owner.owner.value &&
                    revision.value === expected &&
                    !ctx.abortSignal?.aborted,
                );
              }
              await guard();
              const [facts, tasks, questions, runs, traces] = await Promise.all([
                ids.length ? things.factsOf({ rows: ids }, root) : [],
                store.tasks.of.page({ grid }, 500, root),
                (await root.get(AskedStore, {})).asked.on.page({ grid, live: true }, 500, root),
                (await root.get(RunStore, {})).runs.of.page({ grid }, 500, root),
                (await root.get(Traces, {})).pending.all.page({}, MAX_ACTIVE, root),
              ]);
              const activity = ids.map((id) => facts.find((f) => f.row === id));
              const activityStates = activity.map((f) => {
                const summary = f?.summary as SessionSummary | null;
                if (f?.attention === 'working' || summary?.run === 'busy' || (summary?.busy ?? 0) > 0)
                  return 'working';
                if (
                  f?.attention === 'failed' ||
                  f?.attention === 'needs-you' ||
                  summary?.run === 'failed' ||
                  summary?.run === 'stopped'
                )
                  return 'attention';
                return summary?.run === 'idle' ? 'idle' : 'unknown';
              });
              const overlap =
                target.folder &&
                board.sectors.some(
                  (s) => s.id !== sector && (s.folder === target.folder || s.workdir === target.folder),
                );
              await guard();
              return {
                sampled: Date.now(),
                created: target.at,
                members: ids.length,
                working: activityStates.filter((s) => s === 'working').length,
                attention: activityStates.filter((s) => s === 'attention').length,
                unknownActivity: activityStates.filter((s) => s === 'unknown').length,
                ...blockers(ids, {
                  tasks: tasks.items.filter((t) => t.grid === grid),
                  questions: questions.items,
                  runs: runs.items,
                  daemons: board.daemons,
                  traces: traces.items,
                }),
                limited: [tasks, questions, runs, traces].some((p) => !!p.next),
                location:
                  target.kind !== 'worktree'
                    ? ('shared' as const)
                    : overlap
                      ? ('overlap' as const)
                      : ('unverified' as const),
              };
            }, ctx);
          } catch {
            throw forbidden('Sector unavailable');
          }
        },
      };
    },
    {
      admit: (args, p, self) =>
        p.kind === 'person' && p.signIn ? admitOwner(args, p, self) : constant(deny('Sign in first')),
    },
  );
}
