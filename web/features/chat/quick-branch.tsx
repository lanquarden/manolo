import { useEffect, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { BranchDetail } from "@/features/tasks/branch-activity";
import { useDocumentVisible } from "@/features/workspace/visibility";
import {
  signInExpired, streamDenied, subscribeSignInExpired, subscribeStreamDenied, workspaceRequest,
} from "@/lib/workspace-api";

type View =
  | { state: "ready"; model: string; digest: string }
  | { state: "running"; executionId: string }
  | { state: "published"; executionId: string; entryId: number; summary: string }
  | { state: "failed" | "cancelled" | "busy" | "unavailable" };

const no = () => false;

export function QuickBranch({ turnId }: { turnId: string }) {
  const visible = useDocumentVisible();
  const expired = useSyncExternalStore(subscribeSignInExpired, signInExpired, no);
  const denied = useSyncExternalStore(subscribeStreamDenied, streamDenied, no);
  if (!visible || expired || denied) return null;
  return <BranchDisclosure path={`/api/turns/${encodeURIComponent(turnId)}/quick-branch`} />;
}

function BranchDisclosure({ path }: { path: string }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="min-w-0 text-sm" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer">Quick branch</summary>
      {open && <BranchControl path={path} />}
    </details>
  );
}

function BranchControl({ path }: { path: string }) {
  const [view, setView] = useState<View>();
  const [detail, setDetail] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void workspaceRequest<View>(path, { signal }).then(
      result => { if (!signal.aborted) setView(result); },
      () => { if (!signal.aborted) setView({ state: "unavailable" }); }
    );
    return () => controller.abort();
  }, [path]);

  async function request(action?: "authorize" | "revoke", digest?: string) {
    setView(undefined);
    setDetail(false);
    try {
      setView(await workspaceRequest<View>(path, action ? { method: "POST", body: { action, digest } } : {}));
    } catch {
      setView({ state: "unavailable" });
    }
  }

  if (!view) return <p role="status">Checking branch…</p>;
  if (view.state === "ready") return (
    <div className="space-y-2 py-2">
      <p>Ask {view.model} for one second opinion using private Chat history through this request.
        No tools or Task. Authorize a private trace in Chat and Activity.</p>
      <Button type="button" size="sm" onClick={() => request("authorize", view.digest)}>Authorize and run</Button>
    </div>
  );
  return (
    <div className="flex min-w-0 flex-col gap-2 py-2">
      {view.state === "published" ? detail ? <BranchDetail target={view} /> : (
        <Button type="button" variant="outline" className="h-auto whitespace-normal wrap-anywhere" onClick={() => setDetail(true)}>
          Open branch execution: {view.summary}
        </Button>
      ) : <p role="status">{view.state === "running" ? "Branch admitted. Refresh to check the result." :
        view.state === "busy" ? "No slot available. Refresh to try again." :
        view.state === "unavailable" ? "Branch unavailable or access withdrawn." : "Branch stopped without a result."}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" onClick={() => request()}>Refresh branch</Button>
        {(view.state === "published" || view.state === "running") && <Button type="button" size="sm" variant="outline"
          onClick={() => request("revoke", view.executionId)}>Revoke trace</Button>}
      </div>
    </div>
  );
}
