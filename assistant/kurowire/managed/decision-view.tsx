import { QuestionAccess, QuestionHistory } from './question-access-view.tsx';
import type { SessionId, ThingId, WorkspaceId } from '@earendil-works/pi-roam/v1';
import { useHeld, useLinks, useRequest } from '@earendil-works/pi-roam/v1/web';
import { useMainConversation } from '@earendil-works/pi-roam/v1/web/sessions';
import { DecisionAccess, draftKey } from './decision.ts';
import { Asking } from './questions/asking-contract.ts';
import { MatterForm } from './questions/form.tsx';
import { type Matter, type OpenMatter, QuestionsRequest } from './questions/kept.ts';
import s from './today/web.module.css';

type Source = {
  workspace: WorkspaceId;
  project: string;
  thing: ThingId;
  name: string;
  data: {
    agents: readonly { id: SessionId; name: string }[];
    questions: readonly OpenMatter[];
    settings: { frozen: boolean };
  };
};

export function Decisions({
  grids,
  partial,
  activity,
}: {
  grids: Source[];
  partial: boolean;
  activity: Map<string, string>;
}) {
  const rows = grids
    .flatMap((grid) => grid.data.questions.filter((q) => !q.closed).map((q) => ({ grid, q })))
    .sort((a, b) => a.q.at - b.q.at || a.q.id.localeCompare(b.q.id));
  const limited = partial || grids.some((g) => g.data.questions.length >= 500);
  return (
    <section aria-label="Decision inbox" className={s.inbox}>
      <h2>Decisions · {rows.length}</h2>
      <QuestionHistory />
      {limited ? (
        <p>Partial view · check your grids for more questions.</p>
      ) : (
        !rows.length && <p>No open decisions</p>
      )}
      {!!rows.length && (
        <p>Send records your answer. Skip tells the agent you declined. Either can wake a stopped agent.</p>
      )}
      {rows.map(({ grid, q }) => {
        const member = grid.data.agents.find((a) => a.id === q.session);
        const key = [grid.workspace, grid.thing, q.session, q.id].join(':');
        return member ? (
          <Card
            key={key}
            grid={grid}
            q={q}
            agent={member.name}
            stopped={activity.get(q.session) === 'stopped'}
          />
        ) : (
          <p key={key}>Source unavailable</p>
        );
      })}
    </section>
  );
}

function Card({ grid, q, agent, stopped }: { grid: Source; q: OpenMatter; agent: string; stopped: boolean }) {
  const links = useLinks();
  const { workspace, thing } = grid;
  const { session } = q;
  const gate = useHeld(DecisionAccess, { project: workspace, grid: thing, session }, ['allowed', 'writable']);
  if (gate.kind !== 'ready' || !gate.held.data.allowed)
    return <p>{gate.kind === 'loading' ? 'Checking source…' : 'Source unavailable'}</p>;
  return (
    <article data-decision={q.id}>
      <div>
        <a href={links.href({ kind: 'workspace', workspace })}>{grid.project}</a> /{' '}
        <a href={links.href({ kind: 'thing', workspace, thing })}>{grid.name}</a> /{' '}
        <a href={links.href({ kind: 'workspace', workspace: session })}>{agent}</a>
      </div>
      <p>
        {q.waits ? 'Waiting for you' : 'Working meanwhile'}
        {stopped ? ' · Stopped' : ''}
      </p>
      {grid.data.settings.frozen || !gate.held.data.writable ? (
        <p>Frozen · unfreeze in the grid to answer here.</p>
      ) : (
        <Question grid={grid} q={q} />
      )}
    </article>
  );
}

function Question({ grid, q }: { grid: Source; q: OpenMatter }) {
  const { session, id } = q;
  const main = useMainConversation(session);
  const asking = useHeld(Asking, { session }, ['open', 'drafts', 'may']);
  const request = useRequest(id);
  const { view } = request;
  const data = asking.kind === 'ready' ? asking.held.data : undefined;
  const asked = data?.open.find((row) => row.id === id && row.session === session && row.grid === grid.thing);
  if (request.failed)
    return (
      <p>
        Read failed. <button onClick={request.retry}>Retry</button>
      </p>
    );
  if (view?.outcome) return <p>Closed in Pi</p>;
  if (
    !view?.available ||
    !request.supported ||
    !request.canAnswer ||
    view.request !== id ||
    view.type !== QuestionsRequest.name ||
    view.workspace !== session ||
    view.conversation?.session !== session ||
    main.kind !== 'ready' ||
    main.main !== view.conversation.key ||
    !data?.may ||
    !asked ||
    asked.closed ||
    !asked.left.length
  )
    return (
      <p>
        {!view && !request.unavailable
          ? 'Checking question…'
          : 'Question unavailable · check the source grid.'}
      </p>
    );
  return (
    <>
      <h3>{asked.about}</h3>
      <p>
        {asked.left.length} of {asked.all} open
        {asked.sendings.some((s) => !s.delivered) ? ' · Previous answer recorded, delivery pending' : ''}
      </p>
      <QuestionAccess
        key={JSON.stringify([asked.left, view.input])}
        project={grid.workspace}
        expected={{ id, session, grid: grid.thing, left: asked.left }}
        matter={view.input as Matter}
      />
      <MatterForm
        key={asked.left.join(',')}
        project={grid.workspace}
        asked={asked}
        matter={view.input as Matter}
        kept={data.drafts.find((d) => d.id === draftKey(id, asked.left))?.reply}
        may={true}
        others={[]}
        takesKeys={false}
        onSent={undefined}
      />
    </>
  );
}
