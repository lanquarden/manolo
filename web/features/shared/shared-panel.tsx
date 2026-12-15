"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { documentVisible, useDocumentVisible } from "@/features/workspace/visibility";
import { requestStatus, signInExpired, streamDenied, workspaceRequest } from "@/lib/workspace-api";
import { sharedLink, sharedPath, sharedResponse, sharedTarget, type Card, type SharedTarget } from "./model";

type Navigate = (href: string) => void;

function BoardLink({ target, navigate, children }: { target: SharedTarget; navigate: Navigate; children: ReactNode }) {
  const href = sharedLink(target);
  return <a className="font-medium text-primary underline underline-offset-4" href={href} onClick={event => {
    if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(href);
  }}>{children}</a>;
}

function Facts({ task }: { task: Card }) {
  return <dl className="grid grid-cols-[repeat(auto-fit,minmax(min(9rem,100%),1fr))] gap-3 text-sm">
    {Object.entries({ State: task.state, Epoch: task.epoch, "Requested Blueprint": task.blueprint,
      Lead: task.lead, Assigned: task.assigned, "Board outcome": task.outcome ?? task.state }).map(([label, value]) => (
      <div key={label}>
        <dt className="text-muted-foreground">{label}</dt>
        <dd className="wrap-anywhere font-medium">{value ?? "Unknown"}</dd>
      </div>
    ))}
  </dl>;
}

function refusal(error: unknown) {
  switch (requestStatus(error)) {
    case 400: return "Invalid shared work request.";
    case 403: return "You do not have access to this Board.";
    case 404: return "Board or task not found or not visible.";
    default: return "Shared work is unavailable.";
  }
}

// One mounted read per visible address. Leaving, hiding or changing it discards the entire response, filters included.
function Reading({ target, navigate }: { target: SharedTarget; navigate: Navigate }) {
  const [result, setResult] = useState<ReturnType<typeof sharedResponse> | string>(null);
  useEffect(() => {
    if (!documentVisible() || signInExpired() || streamDenied()) return;
    const controller = new AbortController();
    const { signal } = controller;
    workspaceRequest<unknown>(sharedPath(target), { signal }).then(value => {
      if (!signal.aborted) setResult(sharedResponse(value, target) ?? "Shared work is unavailable.");
    }).catch(error => {
      if (!signal.aborted) setResult(refusal(error));
    });
    return () => controller.abort();
  }, [target]);

  const { board, blueprint } = target;
  if (!result) return <p role="status">Loading shared work…</p>;
  if (typeof result === "string") return <p role="alert">{result}</p>;
  if ("task" in result) return <article className="space-y-4 rounded-lg border bg-card p-4">
    <h2 className="text-lg font-semibold">Board task #{result.task.id}</h2>
    <Facts task={result.task} />
  </article>;

  const options = new Set(result.blueprints);
  if (blueprint) options.add(blueprint);
  return <>
    <label className="grid max-w-sm gap-1 text-sm">Blueprint
      <select className="min-w-0 rounded-md border bg-background p-2" value={blueprint ?? ""}
        onChange={event => navigate(sharedLink({ board, blueprint: event.target.value }))}>
        <option value="">All Blueprints</option>
        {[...options].map(name => <option key={name}>{name}</option>)}
      </select>
    </label>
    {!result.tasks.length && <p>No visible Board tasks.</p>}
    <ul className="space-y-3">
      {result.tasks.map(task => <li className="space-y-3 rounded-lg border bg-card p-4" key={task.id}>
        <BoardLink target={{ board, id: task.id }} navigate={navigate}>Board task #{task.id}</BoardLink>
        <Facts task={task} />
      </li>)}
    </ul>
    <nav className="flex gap-4" aria-label="Shared pages">
      {target.after && <BoardLink target={{ board, blueprint }} navigate={navigate}>First page</BoardLink>}
      {result.next && <BoardLink target={{ board, blueprint, after: result.next }} navigate={navigate}>Next page</BoardLink>}
    </nav>
  </>;
}

export function SharedPanel({ boards, search, navigate }: { boards: string[]; search: string; navigate: Navigate }) {
  const visible = useDocumentVisible();
  const [revision, setRevision] = useState(0);
  const target = useMemo(() => sharedTarget(search, boards), [search, boards]);
  if (!visible) return null;
  return <div className="mx-auto max-w-5xl space-y-4">
    <p className="text-sm text-muted-foreground">Read only. The requested Blueprint is an editable Board label, not a pinned Blueprint. Board outcomes are not Manolo decisions.</p>
    <label className="grid max-w-sm gap-1 text-sm">Board
      <select className="min-w-0 rounded-md border bg-background p-2" value={target?.board ?? ""}
        onChange={event => navigate(sharedLink({ board: event.target.value }))}>
        {!target && <option value="" disabled>Choose a Board</option>}
        {boards.map(name => <option key={name}>{name}</option>)}
      </select>
    </label>
    {target ? <>
      <div className="flex items-center gap-4">
        <Button type="button" variant="outline" onClick={() => setRevision(current => current + 1)}>Refresh</Button>
        {target.id && <BoardLink target={{ board: target.board }} navigate={navigate}>Back to Board</BoardLink>}
      </div>
      <Reading key={revision + ":" + search} target={target} navigate={navigate} />
    </> : <p role="alert">Invalid or unavailable Board link.</p>}
  </div>;
}
