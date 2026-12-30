// A source-free interpretation, not a way to enter or persist evidence. Only
// isolated fixtures supply Git facts. Today deliberately calls this with none.
type GitFacts = { dirty?: number; ignored?: number; unique?: number; ancestor?: boolean; sameTree?: boolean };
export function gitEvidence(facts: GitFacts = {}) {
  const count = (n?: number) => (Number.isSafeInteger(n) && n! >= 0 ? String(n) : 'unknown');
  const answer = (b?: boolean) => (b === true ? 'yes' : b === false ? 'no' : 'unknown');
  return `Dirty or untracked paths: ${count(facts.dirty)}. Ignored files: ${count(facts.ignored)}. Unique commits: ${count(facts.unique)}. Sector tip is a target ancestor: ${answer(facts.ancestor)}. Exact tree match: ${answer(facts.sameTree)}.`;
}

// A sampled count is never a retirement verdict. Filter by current membership
// on both endpoints, including graph links on unsettled cross-grid returns.
type Sources = {
  tasks: readonly { task: { from: string; to: string; state: string }; delivered: boolean }[];
  questions: readonly {
    session: string;
    left: readonly number[];
    sendings: readonly { delivered: boolean }[];
    closed: { seen: boolean } | null;
  }[];
  runs: readonly { kept: { run: { session: string; state: string }; wake: boolean } }[];
  daemons: readonly { to: string; on: boolean }[];
  traces: readonly { agent: string; operator: string; graph: { links: readonly { session: string }[] } }[];
};
export function blockers(ids: readonly string[], rows: Sources) {
  const selected = new Set(ids);
  const work = rows.tasks.filter(({ task: t }) => selected.has(t.from) || selected.has(t.to));
  const matters = rows.questions.filter((q) => selected.has(q.session));
  const jobs = rows.runs.filter((r) => selected.has(r.kept.run.session));
  return {
    assignments: work.filter((w) => w.task.state === 'open').length,
    returns: work.filter((w) => w.task.state !== 'open' && !w.delivered).length,
    decisions: matters.filter((q) => q.left.length > 0).length,
    answers: matters.flatMap((q) => q.sendings.filter((s) => !s.delivered)).length,
    unseen: matters.filter((q) => q.closed?.seen === false).length,
    jobs: jobs.filter((j) => j.kept.run.state === 'running').length,
    wakes: jobs.filter((j) => j.kept.wake && j.kept.run.state !== 'running').length,
    daemons: rows.daemons.filter((d) => d.on && selected.has(d.to)).length,
    delegations: rows.traces.filter(
      (t) =>
        selected.has(t.agent) || selected.has(t.operator) || t.graph.links.some((l) => selected.has(l.session)),
    ).length,
  };
}
