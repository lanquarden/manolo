import { LeadNoticeView } from "./lead-notice-view.tsx";
import {AuditView, InvestigationView} from './audit-view.tsx';
import { DiscordView } from './discord-view.tsx';
import { StatusView } from './broker-view.tsx';
import { DMView } from './dm-view.tsx';
import type { SessionId, ThingId } from '@earendil-works/pi-roam/v1';
import { useAction, useHeld } from '@earendil-works/pi-roam/v1/web';
import { useId, useState } from 'react';
import { Coordination } from './coordination.ts';

type Grid = {
  thing: ThingId;
  name: string;
  workspace: string;
  data: {
    agents: readonly { id: SessionId; name: string; operator: boolean }[];
    settings: { frozen: boolean; hourly: number };
  };
};

const row = { display: 'flex', flexWrap: 'wrap', gap: '0.5rem', alignItems: 'center' } as const;
const control = {
  font: 'inherit',
  color: 'inherit',
  background: 'var(--semantic-color-background-canvas)',
  border: '1px solid color-mix(in srgb, currentColor 24%, transparent)',
  borderRadius: '0.5rem',
  padding: '0.45rem 0.65rem',
};
const key = (thing: string, agent: string) => `${thing}:${agent}`;

export function CoordinationView({ grids }: { grids: readonly Grid[] }) {
  const hold = useHeld(Coordination, {}, ['grants']);
  const held = hold.kind === 'ready' ? hold.held : undefined;
  const action = useAction(held);
  const id = useId();
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [milestoneWake, setMilestoneWake] = useState(false);
  const [questionWake, setQuestionWake] = useState(false);
  const [wake, setWake] = useState(false);
  const [delegate, setDelegate] = useState(false);
  if (!held) return <p>{hold.kind === 'loading' ? 'Loading grants…' : 'Cross-grid grants unavailable'}</p>;

  const { grants } = held.data;
  const { plain } = held;
  const agents = grids.flatMap((grid) =>
    grid.data.agents.map((agent) => ({
      grid,
      agent,
      key: key(grid.thing, agent.id),
      label: `${grid.name} · ${agent.name}`,
      frozen: grid.data.settings.frozen,
    })),
  );
  // Grid or agent names can contain our separator. Compare full display labels.
  const labels = Map.groupBy(agents, (a) => a.label);
  for (const group of labels.values()) {
    if (group.length > 1) for (const a of group) a.label += ` (${a.agent.id.slice(-8)})`;
  }
  const capped = (thing: string) => grids.some((g) => g.thing === thing && g.data.settings.hourly > 0);
  const members = new Map(agents.map((a) => [a.key, a]));
  const source = members.get(from);
  const operators = agents.filter((a) => source && a.grid.thing !== source.grid.thing && a.agent.operator);
  const target = operators.find((a) => a.key === to);
  const frozen = source?.frozen || target?.frozen;

  function name(thing: string, agent: string, operator = false) {
    const member = members.get(key(thing, agent));
    if (!member) return `${thing} · ${agent} (unavailable)`;
    if (operator && !member.agent.operator) return `${member.label} (no longer an operator)`;
    return member.frozen ? `${member.label} (frozen)` : member.label;
  }
  function option(a: (typeof agents)[number]) {
    return (
      <option key={a.key} value={a.key} disabled={a.frozen}>
        {name(a.grid.thing, a.agent.id)}
      </option>
    );
  }
  function reset(next = '') {
    setFrom(next);
    setTo('');
    setDelegate(false);
    setWake(false);
    setQuestionWake(false);
    setMilestoneWake(false);
  }
  async function change(grant: (typeof grants)[number], remove: boolean) {
    const result = await action.run((ctx) => plain.setGrant({ ...grant, remove }, ctx));
    if (result.kind === 'done') reset();
  }

  return (
    <section style={{ textAlign: 'start' }}>
      <StatusView />
      <DMView />
      <DiscordView />
      <LeadNoticeView name={name} />
      <InvestigationView agents={agents.map(({grid,agent,label})=>({grid:grid.thing,session:agent.id,label}))}/>
      <details>
        <summary style={{ cursor: 'pointer' }}>Cross-grid grants</summary>
        <p>
          The source agent can read the target grid’s summary. Delegation also lets it send work to the
          operator and read its replies and intermediate reports. Trust everyone who can direct either agent.
          Saving replaces any previous grant for this source and target grid and retires its receipts.
        </p>
        <form
          style={row}
          onSubmit={(e) => {
            e.preventDefault();
            if (!source || !target || frozen || action.pending) return;
            void change(
              {
                source: source.grid.thing,
                agent: source.agent.id,
                target: target.grid.thing,
                operator: target.agent.id,
                delegate,
                wake: delegate && wake,
                questionWake: delegate && wake && questionWake,
                milestoneWake: delegate && wake && milestoneWake,
              },
              false,
            );
          }}
        >
          <div style={{ flex: '1 1 14rem', minWidth: 0 }}>
            <label htmlFor={`${id}-from`}>Source agent</label>
            <select
              id={`${id}-from`}
              style={{ ...control, width: '100%' }}
              disabled={action.pending}
              value={source?.key ?? ''}
              onChange={(e) => reset(e.target.value)}
            >
              <option value="">Choose an agent</option>
              {agents.map(option)}
            </select>
          </div>
          <div style={{ flex: '1 1 14rem', minWidth: 0 }}>
            <label htmlFor={`${id}-to`}>Target operator</label>
            <select
              id={`${id}-to`}
              style={{ ...control, width: '100%' }}
              disabled={!source || action.pending}
              value={target?.key ?? ''}
              onChange={(e) => {
                setTo(e.target.value);
                setDelegate(false);
                setWake(false);
                setQuestionWake(false);
                setMilestoneWake(false);
              }}
            >
              <option value="">
                {source && !operators.length ? 'No operators on other grids' : 'Choose an operator'}
              </option>
              {operators.map(option)}
            </select>
          </div>
          <label style={{ flex: '1 0 100%' }}>
            <input
              type="checkbox"
              checked={delegate}
              disabled={!target || frozen || action.pending}
              onChange={(e) => {
                setDelegate(e.target.checked);
                setWake(false);
                setQuestionWake(false);
                setMilestoneWake(false);
              }}
            />{' '}
            Allow delegation (busy operators can start queued work later)
          </label>
          <label style={{ flex: '1 0 100%' }}>
            <input
              type="checkbox"
              checked={wake}
              disabled={!delegate || !target || frozen || action.pending}
              onChange={(e) => {
                setWake(e.target.checked);
                setQuestionWake(false);
                setMilestoneWake(false);
              }}
            />{' '}
            Wake source agent automatically (uses model calls). Blocking Lead questions and explicit Lead
            completion, blocker and follow-up reports and queue expiry start tool-free turns. Leave unchecked
            for manual tracking.
          </label>
          <label style={{ flex: '1 0 100%' }}>
            <input
              type="checkbox"
              checked={milestoneWake}
              disabled={!wake || !delegate || !target || frozen || action.pending}
              onChange={(e) => setMilestoneWake(e.target.checked)}
            />{' '}
            Also wake for Lead milestones (up to eight additional model calls per request).
          </label>
          <label style={{ flex: '1 0 100%' }}>
            <input
              type="checkbox"
              checked={questionWake}
              disabled={!wake || !delegate || !target || frozen || action.pending}
              onChange={(e) => setQuestionWake(e.target.checked)}
            />{' '}
            Also wake for nonblocking Lead questions (meanwhile). Uses additional model calls, even after a
            final report. No permission to answer.
          </label>
          <button style={control} disabled={!target || frozen || action.pending}>
            Save grant
          </button>
        </form>
        {action.error && <p role="alert">{action.error}</p>}
        <div aria-live="polite">
          {!grants.length && <p>No grants</p>}
          {grants.map((grant) => (
            <p key={`${key(grant.source, grant.agent)}:${key(grant.target, grant.operator)}`} style={row}>
              <span style={{ flex: '1 1 14rem' }}>
                {name(grant.source, grant.agent)} → {name(grant.target, grant.operator, true)}
              </span>
              <strong>
                {!grant.delegate
                  ? 'Read only'
                  : capped(grant.source) || capped(grant.target)
                    ? 'Delegation paused (hourly cap)'
                    : 'Read + delegate'}
              </strong>
              {grant.delegate && <span>{grant.wake ? 'Automatic wakeups enabled' : 'Manual tracking'}</span>}
              {grant.questionWake && <span>Nonblocking question wakeups enabled</span>}
              {grant.wake && <span>Milestones: {grant.milestoneWake ? 'automatic' : 'manual only'}</span>}
              <button style={control} disabled={action.pending} onClick={() => void change(grant, true)}>
                Revoke
              </button>
            </p>
          ))}
        </div>
        <AuditView grants={grants} name={name}/>
      </details>
    </section>
  );
}
