"use client";

import { RefreshCwIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { workspaceRequest } from "@/lib/workspace-api";
import { RuntimesPanel } from "@/features/runtimes/runtimes-panel";
import {
  confirmationFor, dashboardMessage, parseSpecText, readDashboardState, statusOf,
  type DashboardSpec, type DashboardState, type DashboardVersion,
} from "./dashboard-model";
import { mcpMessage, readMcpState, type McpServer, type McpState } from "./mcp-model";

// Root-relative on purpose: `basePath` moves the page, never the API.
const DASHBOARD_PATH = "/api/dashboard";
const MCP_PATH = "/api/mcp";

// What the advanced editor starts with when the agent has never saved a draft. `dashboard.draft` never sends an empty
// document, so this sample is the only placeholder that can be saved.
const SAMPLE_DRAFT = JSON.stringify({
  title: "Manolo at home",
  widgets: [
    { kind: "heading", text: "Today" },
    { kind: "note", text: "Write a short update here." },
  ],
}, null, 2);
const EMPTY_MCP = '{\n  "mcpServers": {}\n}\n';

type PendingWrite = { operation: "publish" | "rollback"; version: DashboardVersion; currentRevision: number | null };

function VersionPreview({ version, empty }: { version: DashboardVersion | null; empty: string }) {
  if (!version) return <p className="text-sm text-muted-foreground">{empty}</p>;
  return (
    <div className="flex flex-col gap-2">
      <p className="text-xs tracking-wide text-muted-foreground uppercase">Revision {version.revision}</p>
      <h3 className="text-base font-semibold break-words">{version.spec.title}</h3>
      {version.spec.widgets.map((widget, index) =>
        widget.kind === "heading" ? (
          <h4 className="text-sm font-semibold break-words" key={index}>{widget.text}</h4>
        ) : (
          <p className="text-sm whitespace-pre-wrap break-words" key={index}>{widget.text}</p>
        )
      )}
    </div>
  );
}

export function DashboardPanel({ active = true }: { active?: boolean } = {}) {
  const [dashboard, setDashboard] = useState<DashboardState | null>(null);
  const [dashboardStatus, setDashboardStatus] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [draftText, setDraftText] = useState(SAMPLE_DRAFT);
  const [draftDirty, setDraftDirty] = useState(false);
  const [pending, setPending] = useState<PendingWrite | null>(null);

  const [mcp, setMcp] = useState<McpState | null>(null);
  const [mcpText, setMcpText] = useState(EMPTY_MCP);
  const [mcpStatus, setMcpStatus] = useState("");
  const [mcpDirty, setMcpDirty] = useState(false);
  const [mcpLoading, setMcpLoading] = useState(true);
  const [mcpBusy, setMcpBusy] = useState(false);

  // A refresh must not throw away an edit in progress. The refs are read inside callbacks that are stable across
  // renders, so the editor's state is never captured stale.
  const draftEdited = useRef(false);
  const mcpEdited = useRef(false);
  const dashboardRead = useRef(0);
  const mcpRead = useRef(0);

  const applyDashboard = useCallback((next: DashboardState) => {
    setDashboard(next);
    // A confirmation named a preview and the publication it replaces. Either may have moved, so it is discarded rather
    // than carried into the refreshed state; the owner opens a new one against what is actually rendered.
    setPending(null);
    if (!draftEdited.current && next.draft) {
      setDraftText(JSON.stringify(next.draft.spec, null, 2));
      setDraftDirty(false);
    }
  }, []);

  const loadDashboard = useCallback(async (signal?: AbortSignal) => {
    const request = ++dashboardRead.current;
    try {
      const value = await workspaceRequest<unknown>(DASHBOARD_PATH, { signal });
      if (request !== dashboardRead.current || signal?.aborted) return;
      applyDashboard(readDashboardState(value));
      setDashboardStatus("");
    } catch (error) {
      if (request !== dashboardRead.current || signal?.aborted) return;
      setDashboardStatus(dashboardMessage(statusOf(error), "load"));
    } finally {
      if (request === dashboardRead.current) setLoading(false);
    }
  }, [applyDashboard]);

  const loadMcp = useCallback(async (signal?: AbortSignal) => {
    const request = ++mcpRead.current;
    try {
      const value = await workspaceRequest<unknown>(MCP_PATH, { signal });
      if (request !== mcpRead.current || signal?.aborted) return;
      const next = readMcpState(value);
      setMcp(next);
      if (!mcpEdited.current) {
        setMcpText(next.config);
        setMcpDirty(false);
      }
      setMcpStatus(next.error ?? "");
    } catch (error) {
      if (request !== mcpRead.current || signal?.aborted) return;
      setMcpStatus(mcpMessage(statusOf(error)));
    } finally {
      if (request === mcpRead.current) setMcpLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    // Both reads start together and report into their own status line, so one failing section does not blank the other.
    void (async () => {
      await Promise.all([loadDashboard(controller.signal), loadMcp(controller.signal)]);
    })();
    return () => controller.abort();
  }, [loadDashboard, loadMcp]);

  function editDraft(value: string) {
    draftEdited.current = true;
    setDraftText(value);
    setDraftDirty(true);
  }

  function editMcp(value: string) {
    mcpEdited.current = true;
    setMcpText(value);
    setMcpDirty(true);
  }

  async function saveDraft(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    let spec: DashboardSpec;
    try {
      spec = parseSpecText(draftText);
    } catch (error) {
      setDashboardStatus(error instanceof Error ? error.message : "Check the draft JSON.");
      return;
    }
    setBusy(true);
    setDashboardStatus("Saving the draft…");
    try {
      const value = await workspaceRequest<unknown>(`${DASHBOARD_PATH}/draft`, { method: "PUT", body: spec });
      draftEdited.current = false;
      applyDashboard(readDashboardState(value));
      setDashboardStatus("Draft saved. Review the preview before publishing.");
    } catch (error) {
      setDashboardStatus(dashboardMessage(statusOf(error), "draft"));
    } finally {
      setBusy(false);
    }
  }

  // Nothing here publishes or rolls back on its own: the first click only opens a confirmation, and the request is sent
  // by the second one against the exact revision, digest and current publication shown in it.
  function requestWrite(operation: PendingWrite["operation"], version: DashboardVersion) {
    if (!dashboard || busy) return;
    setPending({ operation, version, currentRevision: dashboard.current?.revision ?? null });
    setDashboardStatus(
      operation === "publish" ? "Confirm publishing the draft." : `Confirm restoring revision ${version.revision}.`,
    );
  }

  async function writeConfirmed() {
    if (!pending || busy) return;
    const { operation, version, currentRevision } = pending;
    setBusy(true);
    setDashboardStatus(operation === "publish" ? "Publishing the draft…" : "Restoring the revision…");
    try {
      const value = await workspaceRequest<unknown>(`${DASHBOARD_PATH}/${operation}`, {
        method: "POST",
        body: confirmationFor(version, currentRevision),
      });
      if (operation === "publish") draftEdited.current = false;
      applyDashboard(readDashboardState(value));
      setDashboardStatus(
        operation === "publish" ? "Draft published." : `Revision ${version.revision} restored.`,
      );
    } catch (error) {
      // The approval is bound to the old preview, so it is not retried here: a fresh confirmation needs a refresh.
      setPending(null);
      setDashboardStatus(dashboardMessage(statusOf(error), operation));
    } finally {
      setBusy(false);
    }
  }

  async function saveMcp(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (mcpBusy) return;
    setMcpBusy(true);
    setMcpStatus("Saving mcp.json…");
    try {
      const value = await workspaceRequest<unknown>(`${MCP_PATH}/config`, { method: "PUT", body: { text: mcpText } });
      const next = readMcpState(value);
      mcpEdited.current = false;
      // The PUT answer carries the reconciled inventory, not another copy of the file; the editor keeps the text that was
      // accepted so the owner can see exactly what is stored.
      setMcp({ ...next, config: mcpText });
      setMcpDirty(false);
      setMcpStatus(next.error ?? "Applied. New tools are picked up on the next model request.");
    } catch (error) {
      setMcpStatus(mcpMessage(statusOf(error)));
    } finally {
      setMcpBusy(false);
    }
  }

  // An authorization page is opened only on this click. The URL is already http(s) (see `safeAuthUrl`); nothing here
  // starts, approves or completes a sign-in.
  function openAuthorization(server: McpServer) {
    if (!server.authUrl) return;
    window.open(server.authUrl, "_blank", "noopener,noreferrer");
    setMcpStatus(`Authorize ${server.name} in the new tab; refresh to see the result.`);
  }

  const control = loading || busy;

  return (
    <div className="flex flex-col gap-4 pb-4" data-testid="dashboard-panel">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-prose text-sm text-muted-foreground">
          Review the dashboard Manolo drafts for you. Saving a draft is yours; publishing it or restoring a past revision
          asks you to confirm the exact revision first.
        </p>
        <Button
          data-testid="dashboard-refresh"
          disabled={control}
          onClick={() => { setLoading(true); setMcpLoading(true); void loadDashboard(); void loadMcp(); }}
          size="sm"
          type="button"
          variant="outline"
        >
          <RefreshCwIcon />
          Refresh
        </Button>
      </div>
      <p aria-live="polite" className="min-h-5 text-sm text-muted-foreground" data-testid="dashboard-status" role="status">
        {dashboardStatus || (loading && !dashboard ? "Loading the dashboard…" : "")}
      </p>

      {dashboard ? (
        <>
          <div className="grid gap-4 md:grid-cols-2">
            <section aria-labelledby="published-heading" className="flex flex-col gap-3 rounded-lg border bg-card p-4">
              <h2 className="text-base font-semibold" id="published-heading">Published</h2>
              <div data-testid="dashboard-published">
                <VersionPreview empty="Nothing published yet." version={dashboard.current} />
              </div>
            </section>
            <section aria-labelledby="draft-heading" className="flex flex-col gap-3 rounded-lg border bg-card p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-base font-semibold" id="draft-heading">Draft preview</h2>
                <Button
                  data-testid="dashboard-publish"
                  disabled={!dashboard.draft || control}
                  onClick={() => { if (dashboard.draft) requestWrite("publish", dashboard.draft); }}
                  size="sm"
                  type="button"
                >
                  Publish draft
                </Button>
              </div>
              <div data-testid="dashboard-draft">
                <VersionPreview empty="No saved draft." version={dashboard.draft} />
              </div>
            </section>
          </div>

          {pending ? (
            <section
              aria-labelledby="dashboard-confirm-heading"
              className="flex flex-col gap-2 rounded-lg border border-destructive/40 bg-muted p-4"
              data-testid="dashboard-confirm"
            >
              <h2 className="text-sm font-semibold" id="dashboard-confirm-heading">
                Confirm {pending.operation === "publish" ? "publishing" : "restoring"} revision {pending.version.revision}
              </h2>
              <p className="text-sm text-muted-foreground">
                {pending.operation === "publish"
                  ? `Revision ${pending.version.revision} (“${pending.version.spec.title}”) becomes the published dashboard.`
                  : `Revision ${pending.version.revision} (“${pending.version.spec.title}”) becomes the published dashboard again.`}
                {" "}
                {pending.currentRevision === null
                  ? "Nothing is published yet, so nothing is replaced."
                  : `It replaces revision ${pending.currentRevision}.`}
              </p>
              <p className="text-xs break-all text-muted-foreground">
                Preview digest {pending.version.digest.slice(0, 16)}… · the worker refuses this confirmation if the
                revision or the publication changes first.
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                <Button data-testid="dashboard-confirm-write" disabled={busy} onClick={() => void writeConfirmed()} size="sm" type="button">
                  {pending.operation === "publish" ? "Confirm publish" : "Confirm restore"}
                </Button>
                <Button disabled={busy} onClick={() => { setPending(null); setDashboardStatus(""); }} size="sm" type="button" variant="outline">
                  Cancel
                </Button>
              </div>
            </section>
          ) : null}

          <details className="rounded-lg border bg-card p-4">
            <summary className="cursor-pointer text-base font-semibold">Advanced · Edit draft JSON</summary>
            <form className="mt-3 flex flex-col gap-2" onSubmit={(event) => void saveDraft(event)}>
              <label className="text-sm font-medium" htmlFor="dashboard-spec">Dashboard spec</label>
              <p className="text-xs text-muted-foreground" id="dashboard-spec-help">
                Use a title (up to 120 characters) and up to 20 note or heading widgets (up to 2,000 characters each). No
                links or HTML. Saving creates a new draft revision; it does not publish it.
              </p>
              <Textarea
                aria-describedby="dashboard-spec-help"
                className="font-mono text-xs"
                data-testid="dashboard-draft-editor"
                id="dashboard-spec"
                onChange={(event) => editDraft(event.target.value)}
                required
                rows={10}
                spellCheck={false}
                value={draftText}
              />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-muted-foreground">{draftDirty ? "Unsaved draft changes." : ""}</p>
                <Button data-testid="dashboard-save-draft" disabled={busy} size="sm" type="submit">
                  Save draft
                </Button>
              </div>
            </form>
          </details>

          <section aria-labelledby="revisions-heading" className="rounded-lg border bg-card p-4" data-testid="dashboard-history">
            <h2 className="text-base font-semibold" id="revisions-heading">Revision history</h2>
            <p className="mt-1 text-xs text-muted-foreground">
              Restoring a past revision publishes a copy of it. The draft you are editing is left alone.
            </p>
            {dashboard.history.length === 0 ? (
              <p className="mt-3 text-sm text-muted-foreground">No past publications yet.</p>
            ) : (
              <ul className="mt-3 flex flex-col gap-2">
                {dashboard.history.map((version) => (
                  <li className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-2" key={version.revision}>
                    <span className="text-sm break-words">
                      Revision {version.revision}: {version.spec.title}
                    </span>
                    <Button
                      disabled={control}
                      onClick={() => requestWrite("rollback", version)}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      Restore revision {version.revision}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      ) : null}

      <RuntimesPanel active={active} />

      <section aria-labelledby="mcp-heading" className="rounded-lg border bg-card p-4" data-testid="mcp-servers">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold" id="mcp-heading">MCP servers</h2>
          <Button disabled={mcpLoading || mcpBusy} onClick={() => { setMcpLoading(true); void loadMcp(); }} size="sm" type="button" variant="outline">
            <RefreshCwIcon />
            Refresh MCP
          </Button>
        </div>
        <p className="mt-1 text-sm text-muted-foreground">
          Tool servers this agent can use. The list lives in <code className="rounded bg-muted px-1 py-0.5 text-xs">mcp.json</code>{" "}
          on its volume, so changes apply without a restart.
        </p>
        {mcp === null ? (
          <p className="mt-3 text-sm text-muted-foreground">{mcpLoading ? "Loading MCP servers…" : "No MCP state loaded."}</p>
        ) : mcp.servers.length === 0 ? (
          <p className="mt-3 text-sm text-muted-foreground">No MCP servers configured.</p>
        ) : (
          <ul className="mt-3 flex flex-col gap-2">
            {mcp.servers.map((server) => (
              <li className="flex flex-wrap items-center gap-2 rounded-md border p-2" key={server.name}>
                <span className="text-sm font-medium break-words">{server.name}</span>
                <span className="rounded-full border px-2 py-0.5 text-xs text-muted-foreground">{server.state}</span>
                {server.kind ? <span className="text-xs text-muted-foreground">{server.kind}</span> : null}
                <span className="text-xs text-muted-foreground">
                  {server.tools} tool{server.tools === 1 ? "" : "s"}
                </span>
                {server.authUrl ? (
                  <Button onClick={() => openAuthorization(server)} size="xs" type="button" variant="outline">
                    Sign in
                  </Button>
                ) : null}
                {server.description ? (
                  <p className="w-full text-xs break-words text-muted-foreground">{server.description}</p>
                ) : null}
                {server.error ? <p className="w-full text-xs break-words text-destructive">{server.error}</p> : null}
              </li>
            ))}
          </ul>
        )}
        <p aria-live="polite" className="mt-2 min-h-5 text-sm text-muted-foreground" role="status">{mcpStatus}</p>
        <details className="mt-2">
          <summary className="cursor-pointer text-sm font-medium">Edit mcp.json</summary>
          <form className="mt-3 flex flex-col gap-2" onSubmit={(event) => void saveMcp(event)}>
            <label className="text-sm font-medium" htmlFor="mcp-config">mcp.json</label>
            <p className="text-xs text-muted-foreground" id="mcp-config-help">
              Use the shared <code className="rounded bg-muted px-1 py-0.5 text-xs">mcpServers</code> shape.{" "}
              <code className="rounded bg-muted px-1 py-0.5 text-xs">{"${NAME}"}</code> in{" "}
              <code className="rounded bg-muted px-1 py-0.5 text-xs">env</code> and{" "}
              <code className="rounded bg-muted px-1 py-0.5 text-xs">headers</code> comes from the worker environment.
            </p>
            <Textarea
              aria-describedby="mcp-config-help"
              className="font-mono text-xs"
              data-testid="mcp-config"
              id="mcp-config"
              onChange={(event) => editMcp(event.target.value)}
              rows={12}
              spellCheck={false}
              value={mcpText}
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs text-muted-foreground">{mcpDirty ? "Unsaved mcp.json changes." : ""}</p>
              <Button data-testid="mcp-save" disabled={mcpBusy} size="sm" type="submit">Save and apply</Button>
            </div>
          </form>
        </details>
      </section>
    </div>
  );
}
