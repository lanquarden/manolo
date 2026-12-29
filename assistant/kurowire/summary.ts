import type { Sky, State } from './constellation.ts';

type Grid = {
  agents: readonly { id: string }[];
  runs: readonly { session: string; state: string }[];
  tasks: readonly { to: string; state: string }[];
  questions: readonly { session: string; closed: boolean }[];
  sectors: readonly { state: string; report: { state: string; over?: boolean } | null }[];
};

// Questions, open tasks and background jobs overlap. Count people-facing states
// once per session, and sector reports separately (they have no session ID).
export function summarize(grids: readonly Grid[], activity: ReadonlyMap<string, string>) {
  const members = new Set<string>(),
    asking = new Set<string>(),
    active = new Set<string>();
  let blocked = 0,
    review = 0;
  for (const grid of grids) {
    for (const agent of grid.agents) members.add(agent.id);
    for (const q of grid.questions) if (!q.closed) asking.add(q.session);
    for (const run of grid.runs) if (run.state === 'running') active.add(run.session);
    for (const task of grid.tasks) if (task.state === 'open') active.add(task.to);
    for (const sector of grid.sectors) {
      const report = sector.report?.over ? null : sector.report;
      if (sector.state === 'failed' || report?.state === 'blocked') blocked++;
      else if (report?.state === 'review') review++;
    }
  }
  const counts = { waiting: 0, running: 0, failed: 0, idle: 0, unknown: 0 };
  for (const id of members) {
    const run = activity.get(id);
    if (asking.has(id)) counts.waiting++;
    else if (active.has(id) || run === 'busy') counts.running++;
    else if (run === 'failed') counts.failed++;
    else if (run === 'idle' || run === 'stopped') counts.idle++;
    else counts.unknown++;
  }
  // Orbit has four seats. Each represents a category, not an arbitrary sample
  // of four sessions. Snapshot refreshes must never animate a new dispatch.
  const groups: [State, number][] = [
    ['blocked', blocked + counts.failed],
    ['waiting', counts.waiting],
    ['finished', review],
    ['running', counts.running],
    ['idle', counts.idle],
    ['unknown', counts.unknown],
  ];
  const stars = groups
    .filter(([, n]) => n > 0)
    .slice(0, 4)
    .map(([state]) => ({
      id: state,
      session: '',
      state,
      sent: false,
      serial: 0,
      answeredAt: 0,
      report: 0,
    }));
  const sky: Sky = { stars, total: stars.length, cursor: 0 };
  return { ...counts, agents: members.size, blocked, review, sky };
}
