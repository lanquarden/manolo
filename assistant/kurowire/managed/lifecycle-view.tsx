import { Workspace, type WorkspaceId, type ThingId, type SessionId } from '@earendil-works/pi-roam/v1';
import { useAction, useHeld, useHeldEach } from '@earendil-works/pi-roam/v1/web';
import { useState } from 'react';
import { gitEvidence } from './lifecycle-evidence.ts';
import { Lifecycle, type Evidence } from './lifecycle.ts';
import type { Sector } from './shapes.ts';

type Source = {
  workspace: WorkspaceId;
  thing: ThingId;
  data: { sectors: readonly Sector[]; agents: readonly { id: SessionId; sector: string }[] };
};
export function LifecycleView({ grid }: { grid: Source }) {
  const [id, choose] = useState('');
  const sector = grid.data.sectors.find((s) => s.id === id);
  return (
    <details
      onToggle={(event) => {
        if (!event.currentTarget.open) choose('');
      }}
    >
      <summary>Sector retirement preview · read only</summary>
      <select
        aria-label="Sector to review"
        value={sector?.id ?? ''}
        onChange={(event) => choose(event.target.value)}
      >
        <option value="">Choose a sector</option>
        {grid.data.sectors.map((s) => (
          <option key={s.id} value={s.id}>
            {s.name} · {s.kind} · {s.id}
          </option>
        ))}
      </select>
      {sector && <Guard key={sector.id} grid={grid} sector={sector} />}
    </details>
  );
}
function Guard({ grid, sector }: { grid: Source; sector: Sector }) {
  const members = grid.data.agents.filter((a) => a.sector === sector.id).map((a) => a.id);
  const hold = useHeld(Lifecycle, { project: grid.workspace, grid: grid.thing }, ['revision']);
  const places = useHeldEach(
    Workspace,
    members.slice(0, 64).map((workspace) => ({ workspace })),
    ['info'],
  );
  if (
    hold.kind !== 'ready' ||
    hold.held.data.revision < 0 ||
    members.length > 64 ||
    places.some(
      (p) =>
        p.kind !== 'ready' ||
        !p.held.data.info.present ||
        !p.held.data.info.private ||
        p.held.data.info.parent !== grid.workspace,
    )
  )
    return <p>Source unavailable · evidence unknown</p>;
  return (
    <Preview
      key={JSON.stringify([hold.held.data.revision, members])}
      project={grid.workspace}
      grid={grid.thing}
      sector={sector}
      revision={hold.held.data.revision}
      members={members}
    />
  );
}
function Preview({
  project,
  grid,
  sector,
  members,
  revision,
}: {
  project: WorkspaceId;
  grid: ThingId;
  sector: Sector;
  members: SessionId[];
  revision: number;
}) {
  const hold = useHeld(Lifecycle, { project, grid }, ['revision']);
  const held = hold.kind === 'ready' ? hold.held : undefined;
  const action = useAction(held);
  const [e, set] = useState<Evidence>();
  if (!held || held.data.revision !== revision) return null;
  return (
    <div>
      <button
        disabled={action.pending}
        onClick={async () => {
          set(undefined);
          const r = await action.run((ctx) => held.plain.preview({ sector: sector.id, members, revision }, ctx));
          if (r.kind === 'done') set(r.value);
        }}
      >
        {action.pending ? 'Checking…' : e ? 'Refresh preview' : 'Check retirement blockers'}
      </button>
      {action.error && <p role="alert">Unavailable or changed. Evidence unknown; check the source.</p>}
      {e && (
        <article aria-label="Retirement evidence">
          <p>
            <strong>Not clearance to remove.</strong> Sampled {new Date(e.sampled).toLocaleString()}. Counts may
            change; refresh before review.
          </p>
          <p>
            {sector.kind} · {sector.state} · {e.members} assigned agents ·{' '}
            {e.created > 0 && e.sampled >= e.created
              ? `${Math.floor((e.sampled - e.created) / 60000)} min elapsed since sector creation`
              : 'Elapsed unknown'}
            .
          </p>
          <h4>Blockers to review</h4>
          {e.limited && <strong>Partial evidence. Counts are lower bounds; missing work is unknown.</strong>}
          <ul>
            <li>
              {e.location === 'shared'
                ? 'Shared project folder, not an isolated worktree'
                : e.location === 'overlap'
                  ? 'Another sector references this worktree'
                  : 'Worktree exclusivity unverified'}
              . Other grids, moved agents and outside users unknown.
            </li>
            <li>
              {e.working} working · {e.attention} stopped or need attention · {e.unknownActivity} activity unknown.
            </li>
            <li>
              {e.assignments} open assignments · {e.returns} pending returns · {e.delegations} unsettled cross-grid
              delegations.
            </li>
            <li>
              {e.decisions} open decisions · {e.answers} undelivered answers · {e.unseen} unseen closures.
            </li>
            <li>
              {e.jobs} running background jobs (including hidden) · {e.wakes} pending job notices · {e.daemons}{' '}
              enabled daemons.
            </li>
          </ul>
          <h4>Unknown · verify independently</h4>
          <p>
            Git not inspected. {gitEvidence()} A matching tree can follow a squash; it does not prove ancestry or
            authorize removal.
          </p>
          <p>
            Delivery, CI, signed release, deployment and running version each need separate evidence. A merge or
            status report proves none of the later gates.
          </p>
          <p>
            Active time, parallel effort, measured usage, cost and estimates unknown. Elapsed time is not effort.
          </p>
        </article>
      )}
    </div>
  );
}
