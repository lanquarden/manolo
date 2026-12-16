import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { failure, requestStatus } from "@/features/tasks/failure";
import { parseTaskExecution } from "@/features/tasks/model";
import { ExecutionTranscript } from "@/features/tasks/task-execution";
import { AGENT_WORKSPACE_PREFIX } from "@/lib/agent-workspace";
import { workspaceRequest } from "@/lib/workspace-api";

type Branch = {
  entryId: number;
  executionId: string;
  status: "published" | "cancelled";
  publishedAt: string | null;
  summary: string;
};
type Target = Pick<Branch, "entryId" | "executionId">;
type Result =
  | { error: string }
  | { branches: Branch[]; before?: number }
  | { branch: Branch; transcript: ReturnType<typeof parseTaskExecution> };

function isBranch(value: unknown): value is Branch {
  const row = value as Partial<Branch> | null;
  return !!row && typeof row.entryId === "number" && Number.isSafeInteger(row.entryId) && row.entryId > 0 &&
    typeof row.executionId === "string" && /^[a-f0-9]{64}$/.test(row.executionId) &&
    (row.status === "published" || row.status === "cancelled") && typeof row.summary === "string" &&
    (row.publishedAt === null || (typeof row.publishedAt === "string" && Number.isFinite(Date.parse(row.publishedAt))));
}

async function readBranches(signal: AbortSignal, before?: number, target?: Target): Promise<Result> {
  const path = target ? `/${target.entryId}` : before ? `?before=${before}` : "";
  const data = await workspaceRequest<Record<string, unknown>>(`${AGENT_WORKSPACE_PREFIX}/branches${path}`, { signal });
  if (target) {
    const { branch } = data;
    if (isBranch(branch) && branch.entryId === target.entryId && branch.executionId === target.executionId) {
      return { branch, transcript: parseTaskExecution(data) };
    }
  } else if (Array.isArray(data.branches) && data.branches.length <= 50 && data.branches.every(isBranch)) {
    const next = data.before;
    if (next === undefined || (typeof next === "number" && Number.isSafeInteger(next) && next > 0 && (!before || next < before))) {
      return { branches: data.branches, before: next };
    }
  }
  throw new Error("Invalid branch activity");
}

function BranchSummary({ branch }: { branch: Branch }) {
  return (
    <>
      <span className="font-medium wrap-anywhere">{branch.summary || "Quick branch"}</span>
      <span className="text-xs text-muted-foreground">
        {branch.status === "cancelled" ? "Cancelled · " : ""}{branch.publishedAt
          ? `Published ${new Date(branch.publishedAt).toLocaleString()}` : "Publication time not recorded"}
      </span>
    </>
  );
}

export function BranchActivity({ onBack }: { onBack: () => void }) {
  const [before, setBefore] = useState<number>();
  const [target, setTarget] = useState<Target>();
  const [refresh, setRefresh] = useState(0);
  const [status, setStatus] = useState("");
  const [since, setSince] = useState("");

  return (
    <section className="flex h-full min-w-0 flex-col gap-3">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-base font-semibold">Quick branches</h1>
        <Button type="button" variant="outline" size="sm" onClick={target ? () => setTarget(undefined) : onBack}>
          {target ? "Back to branches" : "Task activity"}
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={() => setRefresh(refresh + 1)}>Refresh</Button>
      </header>
      {!target && <>
        <p className="text-xs text-muted-foreground">
          Private Chat · Published traces only, newest first. Filters apply to this page of up to 50 Chat entries.
        </p>
        <div className="grid grid-cols-2 gap-2 text-xs text-muted-foreground">
          <label className="flex min-w-0 flex-col gap-1">
            Branch status
            <select className="h-10 rounded-md border bg-background px-2 text-sm text-foreground"
              value={status} onChange={(event) => setStatus(event.target.value)}>
              <option value="">All states</option>
              <option value="published">Published</option>
              <option value="cancelled">Cancelled</option>
            </select>
          </label>
          <label className="flex min-w-0 flex-col gap-1">
            Published since
            <input type="date" className="h-10 min-w-0 rounded-md border px-2 text-sm text-foreground"
              value={since} onChange={(event) => setSince(event.target.value)} />
          </label>
        </div>
      </>}
      {/* Discard both the previous list and any private transcript on navigation, Refresh or refusal. */}
      <BranchPage key={`${before}:${target?.entryId}:${refresh}`} before={before} target={target}
        status={status} since={since} open={setTarget} page={setBefore} />
    </section>
  );
}

export function BranchDetail({ target }: { target: Target }) {
  return <BranchPage target={target} />;
}

type ListControls = {
  before?: number;
  status: string;
  since: string;
  open: (target: Target) => void;
  page: (before?: number) => void;
};

function BranchPage(props: { target?: Target } & (ListControls | { target: Target })) {
  const { target } = props;
  const before = "before" in props ? props.before : undefined;
  const [result, setResult] = useState<Result>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void readBranches(signal, before, target).then(
      (answer) => { if (!signal.aborted) setResult(answer); },
      (error) => {
        if (!signal.aborted) setResult({ error: requestStatus(error) === 404
          ? (target ? "This trace is unavailable or access was withdrawn." : "Branch activity is unavailable.")
          : failure(error) });
      }
    );
    return () => controller.abort();
  }, [before, target]);

  if (!result) return <p role="status">Loading…</p>;
  if ("error" in result) return <p role="alert">{result.error}</p>;
  if ("branch" in result) {
    const { branch, transcript } = result;
    return (
      <article className="flex min-h-0 flex-col gap-2 overflow-y-auto text-sm">
        <BranchSummary branch={branch} />
        <p className="font-mono text-xs wrap-anywhere">Execution {branch.executionId}</p>
        <p className="text-xs text-muted-foreground">
          Includes inherited Chat history. Task evidence and images are unavailable for branches.
        </p>
        {transcript.truncated && <p role="status">Only recent execution history is shown.</p>}
        {transcript.entries.length ? <ExecutionTranscript entries={transcript.entries} /> : <p>No retained transcript rows.</p>}
      </article>
    );
  }
  if (!("open" in props)) return null;
  const { status, since, open, page } = props;
  const matches = result.branches.filter((branch) => (!status || branch.status === status) &&
    (!since || (branch.publishedAt && Date.parse(branch.publishedAt) >= Date.parse(`${since}T00:00`))));
  return (
    <div className="min-h-0 overflow-y-auto text-sm">
      {!matches.length && <p role="status">{result.branches.length
        ? "No branches match these filters on this page." : "No authorized branch traces on this page."}</p>}
      <ul className="flex flex-col gap-2">
        {matches.map((branch) => (
          <li key={branch.entryId}>
            <button type="button" className="flex w-full flex-col gap-1 rounded-md border p-3 text-left hover:bg-accent"
              onClick={() => open({ entryId: branch.entryId, executionId: branch.executionId })}>
              <BranchSummary branch={branch} />
            </button>
          </li>
        ))}
      </ul>
      <div className="mt-2 flex gap-2">
        {before && <Button type="button" variant="outline" onClick={() => page()}>Newest</Button>}
        {result.before && <Button type="button" variant="outline" onClick={() => page(result.before)}>Older entries</Button>}
      </div>
    </div>
  );
}
