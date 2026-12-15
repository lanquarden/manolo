"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { documentVisible, useDocumentVisible } from "@/features/workspace/visibility";
import { requestStatus, signInExpired, streamDenied, workspaceRequest } from "@/lib/workspace-api";
import { ownerLinks, sharedFilter, sharedLink, sharedPath, sharedResponse, sharedTarget, states, type Card, type SharedTarget } from "./model";

type Navigate = (href: string) => void;

function WorkspaceLink({ href, navigate, children }: { href: string; navigate: Navigate; children: ReactNode }) {
  return <a className="font-medium text-primary underline underline-offset-4" href={href} onClick={event => {
    if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(href);
  }}>{children}</a>;
}

function Facts({ values }: { values: Record<string, string | number | null> }) {
  return <dl className="grid grid-cols-[repeat(auto-fit,minmax(min(8rem,100%),1fr))] gap-3 text-sm">
    {Object.entries(values).map(([label, value]) => (
      <div className="min-w-0 wrap-anywhere" key={label}>
        <dt className="text-muted-foreground">{label}</dt>
        <dd className="font-medium">{value ?? "Unknown"}</dd>
      </div>
    ))}
  </dl>;
}

function TaskFacts({ task, detail = false }: { task: Card; detail?: boolean }) {
  const { verified } = task;
  return <>
    <Facts values={{ State: task.state, Epoch: task.epoch, "Requested Blueprint": task.blueprint,
      Lead: task.lead, Assigned: task.assigned, Dependencies: task.needsCount ?? "Unavailable",
      ...(task.state === "blocked" && { "Reported Board hold": task.hold === "awaiting-decision" ? "Awaiting decision"
        : task.hold === "execution-hold" ? "Execution hold" : "Unknown" }) }} />
    {task.state === "completed" && <div className="space-y-3 border-t pt-3 text-sm">
      {verified ? <>
        <Facts values={{ "Worker-verified outcome": verified.outcome, "Pinned Blueprint": verified.blueprint }} />
        {task.blueprint && task.blueprint !== verified.blueprint &&
          <p>The requested label differs from the pinned Blueprint.</p>}
        {detail && <>
          <Facts values={{ Agent: verified.agent, "Board actor": verified.actor,
            "Inference profile": verified.profile, Model: verified.model }} />
          <Facts values={{ "Catalog revision": verified.catalogRevision, "Resolved revision": verified.revision }} />
        </>}
      </> : <>
        {task.outcome && <Facts values={{ "Reported Board outcome": task.outcome }} />}
        <p className="text-muted-foreground">Worker verification unavailable. The pinned Blueprint is unknown.</p>
      </>}
    </div>}
  </>;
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

  const { board, blueprint, state } = target;
  if (!result) return <p role="status">Loading shared work…</p>;
  if (typeof result === "string") return <p role="alert">{result}</p>;
  if ("task" in result) {
    if ("replies" in result) return <article className="space-y-4 rounded-lg border bg-card p-4">
      <h2 className="text-lg font-semibold">Thread activity for #{result.task.id}</h2>
      <WorkspaceLink href={sharedLink({ board, id: result.task.id })} navigate={navigate}>Back to task</WorkspaceLink>
      <p className="text-sm text-muted-foreground">Up to 25 recent replies. Message contents are hidden.
        Replies do not change the lead or approve work.</p>
      {!result.replies.length && <p>No visible replies.</p>}
      <ol className="divide-y text-sm">
        {result.replies.map(({ actor, at }, index) => <li key={index} className="flex flex-wrap justify-between gap-2 py-2">
          <span className="wrap-anywhere">{actor ?? "Unknown actor"} replied</span>
          <time dateTime={new Date(at).toISOString()}>{new Date(at).toLocaleString()}</time>
        </li>)}
      </ol>
    </article>;
    const links = ownerLinks(result);
    return <article className="space-y-4 rounded-lg border bg-card p-4">
      <h2 className="text-lg font-semibold">Board task #{result.task.id}</h2>
      <TaskFacts task={result.task} detail />
      <WorkspaceLink href={sharedLink({ board, id: result.task.id, thread: true })} navigate={navigate}>Open thread activity</WorkspaceLink>
      {links && <nav className="flex flex-wrap gap-4 text-sm" aria-label="Private workspace">
        <WorkspaceLink href={links.execution} navigate={navigate}>Open execution</WorkspaceLink>
        {links.blueprint && <WorkspaceLink href={links.blueprint} navigate={navigate}>Open Blueprint</WorkspaceLink>}
      </nav>}
    </article>;
  }

  const options = new Set(result.blueprints);
  if (blueprint) options.add(blueprint);
  function filter(key: "blueprint" | "state", value: string) {
    const next = sharedFilter(target, key, value);
    if (next) navigate(sharedLink(next));
  }
  return <>
    <div className="grid max-w-2xl gap-3 text-sm sm:grid-cols-2">
      <label className="grid min-w-0 gap-1">Blueprint
        <select name="blueprint" className="min-w-0 rounded-md border bg-background p-2" value={blueprint ?? ""}
          onChange={event => filter("blueprint", event.target.value)}>
          <option value="">All Blueprints</option>
          {[...options].map(name => <option key={name}>{name}</option>)}
        </select>
      </label>
      <label className="grid min-w-0 gap-1">State
        <select name="state" className="min-w-0 rounded-md border bg-background p-2" value={state ?? ""}
          onChange={event => filter("state", event.target.value)}>
          <option value="">All states</option>
          {states.map(name => <option key={name}>{name}</option>)}
        </select>
      </label>
    </div>
    {!result.tasks.length && <p>No visible Board tasks.</p>}
    <ul className="space-y-3">
      {result.tasks.map(task => <li className="space-y-3 rounded-lg border bg-card p-4" key={task.id}>
        <WorkspaceLink href={sharedLink({ board, id: task.id })} navigate={navigate}>Board task #{task.id}</WorkspaceLink>
        <TaskFacts task={task} />
      </li>)}
    </ul>
    <nav className="flex gap-4" aria-label="Shared pages">
      {target.after && <WorkspaceLink href={sharedLink({ board, blueprint, state })} navigate={navigate}>First page</WorkspaceLink>}
      {result.next && <WorkspaceLink href={sharedLink({ board, blueprint, state, after: result.next })} navigate={navigate}>Next page</WorkspaceLink>}
    </nav>
  </>;
}

export function SharedPanel({ boards, search, navigate }: { boards: string[]; search: string; navigate: Navigate }) {
  const visible = useDocumentVisible();
  const [revision, setRevision] = useState(0);
  const target = useMemo(() => sharedTarget(search, boards), [search, boards]);
  if (!visible) return null;
  return <div className="mx-auto max-w-5xl space-y-4">
    <p className="text-sm text-muted-foreground">Read only. The requested Blueprint is an editable Board label. Neither reported nor worker-verified outcomes are Manolo decisions.</p>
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
        {target.id && <WorkspaceLink href={sharedLink({ board: target.board })} navigate={navigate}>Back to Board</WorkspaceLink>}
      </div>
      <Reading key={revision + ":" + search} target={target} navigate={navigate} />
    </> : <p role="alert">Invalid or unavailable Board link.</p>}
  </div>;
}
