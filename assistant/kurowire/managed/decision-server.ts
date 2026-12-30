import {
  constant,
  deny,
  forbidden,
  Request,
  withTicks,
  Workspace,
  type WorkspaceId,
} from '@earendil-works/pi-roam/v1';
import { Project } from '@earendil-works/pi-roam/v1/coding';
import { admitOwner, callerKey, Gives, SessionAccess } from '@earendil-works/pi-roam/v1/server';
import { AgentKind } from '@earendil-works/pi-roam/v1/sessions';
import { KurowireStore } from './store.ts';
import { GridKind } from './contract.ts';
import { DecisionAccess, type Expected } from './decision.ts';
import { endpoint } from './coordination-server.ts';
import { QuestionsRequest, type Asked, type Matter } from './questions/kept.ts';
import type { PluginHost, Root } from './root.ts';

const denied = () => forbidden('Decision unavailable');

// No question content or write methods. Cut off the card when any source changes.
export function serveDecisions(host: PluginHost) {
  host.serve(
    DecisionAccess,
    ({ project, grid, session }, principal, _, self) => {
      const caller = callerKey(principal);
      const place = self.get(Workspace, { workspace: project });
      const agent = self.get(Workspace, { workspace: session });
      const board = self.liveQuery(self.get(KurowireStore, {}).boards.one, { grid }, { first: 1 });
      const rights = self.get(Gives, { callerKey: caller, workspace: project });
      const access = self.get(SessionAccess, { callerKey: caller, session });
      const allowed = self.derive(
        [place.info, agent.info, rights.answers, access.answer, board],
        ([p, s, grants, a, { rows }]) =>
          rows[0]?.place === project &&
          rows[0].board.agents.some((member) => member.id === session) &&
          p.present &&
          p.private &&
          p.kind === Project.name &&
          s.present &&
          s.parent === project &&
          grants[project]?.ticks.includes('share') === true &&
          grants[grid]?.kind === GridKind.name &&
          grants[grid].depth === 0 &&
          grants[grid].ticks.includes('edit') &&
          a?.ticks.includes('read') === true &&
          a.ticks.includes('send'),
      );
      return {
        allowed,
        writable: self.derive(
          [allowed, board],
          ([ok, { rows }]) => ok && rows[0]?.board.settings.frozen === false,
        ),
      };
    },
    {
      admit: (args, principal, self) =>
        principal.kind === 'person' && principal.signIn
          ? admitOwner(args, principal, self)
          : constant(deny('Sign in first')),
    },
  );
}

// Native Inbox and grid callers retain their session rights. Today additionally
// requires a signed private source. No caller can widen the native grant.
export async function decisionMatter(
  id: Asked['id'],
  expected: Expected,
  project: WorkspaceId | undefined,
  ctx: Root,
  root: Root,
) {
  const { session, grid } = expected;
  const p = ctx.principal;
  if (p?.kind !== 'person') throw denied();
  const access = await ctx.get(SessionAccess, { session, callerKey: callerKey(p) });
  const agentThing = access.answer.value?.agentThing;
  if (!agentThing) throw denied();
  const gate = project === undefined ? undefined : await ctx.get(DecisionAccess, { project, session, grid });
  const agent =
    project === undefined
      ? undefined
      : withTicks(await ctx.get(AgentKind.contract, { workspace: session, thing: agentThing }), 'read');
  if (
    project !== undefined &&
    (!p.signIn ||
      !gate?.writable.value ||
      !agent ||
      (await endpoint(p.person, grid, session, root)).place !== project)
  )
    throw denied();
  const view = await withTicks(await ctx.get(Request, { request: id }), 'view')?.read({}, ctx);
  const ticks = access.answer.value?.ticks;
  if (
    !view?.available ||
    !view.canAnswer ||
    view.outcome !== null ||
    view.request !== id ||
    view.type !== QuestionsRequest.name ||
    view.workspace !== session ||
    view.conversation?.session !== session ||
    access.state.value.kind !== 'live' ||
    !ticks?.includes('read') ||
    !ticks.includes('send') ||
    ctx.abortSignal?.aborted ||
    (project !== undefined &&
      (gate?.state.value.kind !== 'live' ||
        !gate.writable.value ||
        !agent ||
        agent.state.value.kind !== 'live' ||
        agent.main.value !== view.conversation.key))
  )
    throw denied();
  return view.input as Matter;
}
