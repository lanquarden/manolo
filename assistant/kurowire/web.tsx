import { defineFacet, PI_WORKSPACE, ThingsList, Workspace, type SessionId } from '@earendil-works/pi-roam/v1';
import { CodingApp, Project } from '@earendil-works/pi-roam/v1/coding';
import { AgentConversation, type SessionSummary } from '@earendil-works/pi-roam/v1/sessions';
import {
  appView,
  homePath,
  useAction,
  useLinkHref,
  useHeld,
  useHeldEach,
  useLinks,
  useMe,
  useMessages,
  useRegistry,
  useRolePlaces,
} from '@earendil-works/pi-roam/v1/web';
import { type HomeTileProps, homePart, type PixelGlyph } from '@earendil-works/pi-roam/v1/web/home';
import { useMainConversation } from '@earendil-works/pi-roam/v1/web/sessions';
import { ComposerParts, Transcript, useMarkRead } from '@earendil-works/pi-roam/v1/web/transcript';
import { useLayoutEffect, useRef, useState } from 'react';
import { GridKind } from './grid.ts';
import { assistant } from './plugin.ts';
import { reconcile } from './constellation.ts';
import { FinishPicker, Orbit } from './orbit.tsx';
import type { Finish } from './satellites.ts';
import { ManoloIcon } from './pulse.tsx';
import { summarize } from './summary.ts';
import s from './web.module.css';

// The managed artifact supplies its own source-scoped native forms.
const centralDecisions = false;
const Overview = assistant.app('overview');
const labels = assistant.messages({ en: { app: 'Manolo' } }, 'today');
export default defineFacet((_host, self) => {
  appView(self, { id: Overview, title: labels.message('app'), component: Home, icon: ManoloIcon });
  homePart(self, { slot: 'tile', part: assistant.id('home-tile'), component: ManoloTile });
});
const MARK: PixelGlyph = {
  columns: 7,
  cells: [
    [0, 0, 'coral'],
    [0, 6, 'blue'],
    [1, 0, 'coral'],
    [1, 1, 'yellow'],
    [1, 5, 'yellow'],
    [1, 6, 'blue'],
    [2, 0, 'blue'],
    [2, 2, 'cyan'],
    [2, 4, 'cyan'],
    [2, 6, 'yellow'],
    [3, 0, 'blue'],
    [3, 6, 'yellow'],
    [4, 0, 'cyan'],
    [4, 6, 'cyan'],
  ],
};

/**
 * Manolo as Home's tile beside Coding (Home's one tile slot; the first tile part in plugin order
 * is drawn, and Manolo's Chord name sorts before onboarding's). Tells Home before the page
 * paints; only an owner sees it because the app admits owners only.
 */
function ManoloTile({ onTile }: HomeTileProps) {
  const { t } = useMessages(labels);
  const me = useMe();
  const shown = me?.kind === 'person' && me.owner;
  const title = t('app');
  useLayoutEffect(() => {
    onTile(shown ? { title, glyph: MARK, path: homePath([], Overview) } : null);
  }, [onTile, shown, title]);
  return null;
}
function Home() {
  const me = useMe();
  return me?.kind === 'person' && me.owner ? <Today key={me.person} /> : null;
}
const places = { containers: true } as const;
const fields = ['agents', 'tasks', 'runs', 'questions', 'settings', 'sectors'] as const;
const tiers = new Map();
function Today() {
  const links = useLinks();
  const href = useLinkHref();
  const [finish, change] = useState<Finish>('Jade');
  const [selected, select] = useState('');
  const catalog = useRolePlaces(PI_WORKSPACE, places);
  const candidates =
    catalog.kind === 'ready' ? catalog.rows.filter((p) => p.role === 'admin' && p.kind === Project.name) : [];
  const projects = useHeldEach(
    Workspace,
    candidates.map(({ workspace }) => ({ workspace })),
    ['info'],
  );
  const roots = candidates.filter((_, i) => {
    const h = projects[i];
    return h.kind === 'ready' && h.held.data.info.present && h.held.data.info.private;
  });
  const lists = useHeldEach(
    ThingsList,
    roots.map(({ workspace }) => ({ workspace, kind: GridKind.name, from: 'here' as const })),
    ['list'],
  );
  const targets = lists.flatMap((list, i) =>
    list.kind !== 'ready'
      ? []
      : list.held.data.list.rows
          .filter((row) => row.letIn && !row.hidden)
          .map(({ thing, name }) => ({ workspace: roots[i].workspace, project: roots[i].name, thing, name })),
  );
  const holds = useHeldEach(
    GridKind.contract,
    targets.map(({ workspace, thing }) => ({ workspace, thing })),
    fields,
  );
  const grids = holds.flatMap((hold, i) =>
    hold.kind === 'ready' && hold.held.can.read ? [{ ...targets[i], data: hold.held.data }] : [],
  );
  const agents = grids.flatMap((g) =>
    g.data.agents.map((a) => ({ ...a, grid: g, key: `${g.thing}:${a.id}` })),
  );
  const sessions = useHeldEach(
    Workspace,
    agents.map((a) => ({ workspace: a.id })),
    ['activity'],
  );
  const activity = new Map<string, string>();
  // Rebuild solely from current private grid and session holds. Never cache a
  // failure across revocation, open a transcript automatically or echo detail.
  const failures = new Map<SessionId, { agent: (typeof agents)[number]; model: boolean }>();
  sessions.forEach((h, i) => {
    if (h.kind !== 'ready' || !h.held.can.present) return;
    const summary = h.held.data.activity.summary as SessionSummary | null;
    const agent = agents[i];
    activity.set(agent.id, summary?.run ?? 'idle');
    if (summary?.run === 'failed') failures.set(agent.id, { agent, model: summary.reason === 'model_error' });
  });
  const total = summarize(
    grids.map((g) => g.data),
    activity,
  );
  const current = agents.find((a) => a.key === selected);
  const loading =
    catalog.kind === 'loading' || [...projects, ...lists, ...holds].some((h) => h.kind === 'loading');
  const partial =
    catalog.kind !== 'ready' ||
    [...projects, ...lists].some((h) => h.kind !== 'ready') ||
    grids.length !== targets.length;
  return (
    <main className={s.today} data-manolo="kurowire">
      <header>
        <h1>Today</h1>
        <FinishPicker finish={finish} change={change} />
      </header>
      {[...failures.values()].map(({ agent, model }) => (
        <section key={agent.id} role="alert" data-session-failure>
          <strong>{agent.grid.name} · {agent.name}: {model ? 'Model request failed.' : 'Session failed.'}</strong>
          <p>Work may already have run. Check the last turn and any tool results before sending more instructions.</p>
          <button onClick={() => links.open({ kind: 'workspace', workspace: agent.id })}>Inspect session ↗</button>
        </section>
      ))}
      <div className={s.orbit}>
        <Orbit
          finish={finish}
          tiers={tiers}
          scene={reconcile(undefined, total.sky, 0)}
          working={!!total.running}
          blocked={!!(total.blocked || total.failed)}
          waiting={!!(total.review || total.waiting)}
        />
      </div>
      <div role="status">
        {loading ? 'Connecting to Kurowire…' : partial ? 'Some grids unavailable — partial view' : null}
        <p>
          {total.agents} agents · {total.running} active · {total.waiting} need input · {total.idle} idle
        </p>
        {!!total.unknown && <p>{total.unknown} unknown</p>}
        <p>
          {total.blocked} blocked sectors · {total.review} for review
        </p>
      </div>
      {grids.map((g) => (
        <section key={g.thing}>
          <button onClick={() => links.open({ kind: 'thing', workspace: g.workspace, thing: g.thing })}>
            Open grid · {g.name} ↗
          </button>
          {g.data.settings.frozen && <strong> Frozen</strong>}
          {!centralDecisions && g.data.questions
            .filter((q) => !q.closed)
            .map((q) => (
              <button key={q.id} onClick={() => select(`${g.thing}:${q.session}`)}>
                Answer · {q.about}
              </button>
            ))}
          {g.data.sectors.map((sec) =>
            sec.report && !sec.report.over && ['blocked', 'review'].includes(sec.report.state) ? (
              <p key={sec.id}>
                {sec.name} · {sec.report.state}: {sec.report.text}
              </p>
            ) : null,
          )}
        </section>
      ))}
      {!loading && !grids.length && (
        <p>Create a Kurowire grid in your private Coding project to get started.</p>
      )}
      <a href={href(homePath([], CodingApp))}>Open Coding ↗</a>
      {!!agents.length && (
        <label>
          Send to{' '}
          <select value={current?.key ?? ''} onChange={(e) => select(e.target.value)}>
            <option value="">Choose an agent</option>
            {agents.map((a) => (
              <option key={a.key} value={a.key}>
                {a.grid.name} · {a.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {current && (
        <Conversation key={current.key} session={current.id} frozen={current.grid.data.settings.frozen} />
      )}
    </main>
  );
}
function Conversation({ session, frozen }: { session: SessionId; frozen: boolean }) {
  const main = useMainConversation(session);
  const conversation = main.kind === 'ready' ? main.main : undefined;
  const feed = useHeld(AgentConversation, conversation ? { session, conversation } : undefined, []);
  const access = feed.kind === 'ready' ? feed.held.can.send : undefined;
  const action = useAction(access);
  const part = useRegistry(ComposerParts)?.get('pasevin.kurowire.questions')?.value;
  const Questions = part?.slot === 'below' ? part.component : undefined;
  const { onShown } = useMarkRead(session);
  const [notice, set] = useState('');
  const busy = useRef(false);
  const draft = useRef<HTMLTextAreaElement>(null);
  if (!conversation || feed.kind !== 'ready' || !feed.held.can.read) return <p>Conversation unavailable</p>;
  return (
    <section>
      <div className={s.history}>
        <Transcript session={session} conversation={conversation} onShown={onShown} />
      </div>
      {!centralDecisions && Questions && (
        <Questions
          where={{ workspace: session, session, conversation }}
          insert={() => {}}
          focus={() => draft.current?.focus()}
        />
      )}
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          const input = draft.current;
          if (!input || !input.value.trim() || !access || busy.current || frozen) return;
          const text = input.value;
          busy.current = true;
          set('Sending…');
          try {
            const result = await action.run((ctx) =>
              access.submit({ parts: [text], requestId: crypto.randomUUID(), whenBusy: 'followUp' }, ctx),
            );
            if (result.kind !== 'done') throw Error();
            if (input.value === text) input.value = '';
            set('Sent');
            busy.current = false;
          } catch {
            set('Delivery uncertain. Check the conversation before sending again.');
          }
        }}
      >
        <textarea ref={draft} aria-label="Message" placeholder="What can I do for you?" />
        <button disabled={!access || frozen || busy.current}>Send</button> <span role="status">{notice}</span>
      </form>
    </section>
  );
}
