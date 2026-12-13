"use client";

import { ChevronRightIcon, RefreshCwIcon } from "lucide-react";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { workspaceRequest } from "@/lib/workspace-api";
import {
  capabilitiesMessage, readInventory, statusOf,
  type CapabilityBlueprint, type CapabilityInventory,
} from "./capabilities-model";
import {
  acceptableNewPath, bundleBytes, draftDirty, globalMessage, readFileMap, readGlobalState,
  MAX_GLOBAL_AGENTS_MD, type GlobalState,
} from "./global-context-model";
import {
  EMPTY, LEGEND, LEGEND_TEXT, OMITTED_NOTE, PROVENANCE_EXPLANATION, PROVENANCE_HINT, PROVENANCE_LABEL, UNPROVABLE,
  WORKER_INTRO, inventoryRows, rowBody, rowSummary, workerGroups,
  type Group, type Provenance, type RowContext, type WorkerGroup,
} from "./inventory-view";

// Root-relative on purpose: `basePath` moves the page, never the API.
const CAPABILITIES_PATH = "/api/capabilities";
const GLOBAL_CONTEXT_PATH = "/api/global-context";

const TAG = "inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-xs text-muted-foreground";
const NOTE = "text-xs text-muted-foreground";
const INPUT = "h-9 min-w-0 flex-1 rounded-md border border-input bg-transparent px-3 text-sm outline-none " +
  "focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50";

function Tag({ children }: { children: ReactNode }) {
  return <span className={TAG}>{children}</span>;
}

function firstPath(files: Map<string, string>): string {
  return [...files.keys()].sort()[0] ?? "";
}

/**
 * The provenance label. It is the only thing in the inventory allowed to make a claim about where a value came from, and a
 * field the payload does not carry gets "not listed" or "omitted" rather than an empty value.
 */
function ProvenanceLabel({ kind }: { kind: Provenance }) {
  const tone = kind === "resolved"
    ? "border-primary/50 text-primary"
    : kind === "omitted" ? "border-dashed border-destructive/60 text-destructive"
      : kind === "unlisted" ? "border-dashed text-muted-foreground"
        : "text-muted-foreground";
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2 text-[11px] leading-5 ${tone}`}
      data-provenance={kind}
      title={PROVENANCE_HINT[kind]}
    >
      <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-current opacity-70" />
      {PROVENANCE_LABEL[kind]}
    </span>
  );
}

/**
 * The one disclosure primitive, used for every Blueprint row, the label key and every worker-wide group. It is a native
 * `<details>`/`<summary>`: one focus stop, Enter and Space toggle it for free, and the browser exposes expanded state, so
 * there is no key handler here and no second implementation to drift.
 */
function Disclosure({
  summary,
  children,
  testId,
  focusOpen,
  highlight = false,
}: {
  summary: ReactNode;
  children: ReactNode;
  testId: string;
  focusOpen?: number;
  highlight?: boolean;
}) {
  const detailsRef = useRef<HTMLDetailsElement | null>(null);
  useEffect(() => {
    if (!focusOpen || !detailsRef.current) return;
    detailsRef.current.open = true;
    detailsRef.current.scrollIntoView?.({ block: "nearest" });
  }, [focusOpen]);
  return (
    <details
      className={`group rounded-md border bg-card ${highlight ? "border-primary/60" : ""}`}
      data-targeted-blueprint={highlight ? "true" : undefined}
      data-testid={testId}
      ref={detailsRef}
    >
      <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-1 rounded-md p-2 outline-none hover:bg-muted/40 focus-visible:ring-[3px] focus-visible:ring-ring/50 [&::-webkit-details-marker]:hidden">
        <ChevronRightIcon
          aria-hidden="true"
          className="size-3.5 shrink-0 text-muted-foreground transition-transform group-open:rotate-90"
        />
        {summary}
      </summary>
      <div className="border-t px-3 pt-3 pb-3">{children}</div>
    </details>
  );
}

function GroupBody({ group }: { group: Group }) {
  return (
    <div className="mt-4 first:mt-0">
      <h4 className="flex flex-wrap items-center gap-2 text-[11px] font-semibold text-muted-foreground">
        <span className="tracking-wide uppercase">{group.title}</span>
        {group.provenance ? <ProvenanceLabel kind={group.provenance} /> : null}
      </h4>
      {group.facts?.length ? (
        <dl className="mt-1.5 grid gap-x-4 gap-y-1 max-sm:gap-y-0.5 sm:grid-cols-[9rem_1fr]">
          {group.facts.map((fact) => (
            <Fragment key={fact.term}>
              <dt className={`${NOTE} max-sm:mt-2`}>{fact.term}</dt>
              <dd className="min-w-0 text-sm break-words">
                {fact.value}
                {fact.provenance ? (
                  <span className="ms-1.5 inline-block align-middle"><ProvenanceLabel kind={fact.provenance} /></span>
                ) : null}
              </dd>
            </Fragment>
          ))}
        </dl>
      ) : null}
      {group.names?.length ? (
        <div className="mt-1.5 flex flex-wrap gap-1">
          {group.names.map((name) => (
            <span className="rounded border bg-muted px-1.5 font-mono text-xs break-all" key={name}>{name}</span>
          ))}
        </div>
      ) : null}
      {group.files?.length ? (
        <ul className="mt-1.5 flex flex-col gap-1">
          {group.files.map((file) => (
            <li className="flex flex-wrap items-baseline gap-x-2 gap-y-1" key={file.path}>
              <span className="font-mono text-xs break-all">{file.path}</span>
              <span className="text-[11.5px] text-muted-foreground tabular-nums">{file.bytes} B</span>
            </li>
          ))}
        </ul>
      ) : null}
      {group.note ? <p className={`mt-1.5 ${NOTE} break-words`}>{group.note}</p> : null}
    </div>
  );
}

/**
 * One Blueprint row. Collapsed it is compact identity only (id, role, profile, tool count, repository, then the description
 * on one line); expanded it is every group that goes into that Blueprint, each with its provenance label, and the list of
 * what this payload cannot show.
 */
function BlueprintRow({
  row,
  context,
  target,
}: {
  row: CapabilityBlueprint;
  context: RowContext;
  target?: { blueprint?: string; revision?: string; nav: number };
}) {
  const summary = rowSummary(row);
  const body = rowBody(row, context);
  const isTarget = target?.blueprint === row.id;
  return (
    <Disclosure
      focusOpen={isTarget ? target.nav : undefined}
      highlight={isTarget}
      summary={(
        <>
          <span className="min-w-0 flex-1 truncate text-sm font-semibold" title={summary.id}>{summary.id}</span>
          <Tag>{summary.role}</Tag>
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground max-sm:basis-full max-sm:ps-5 sm:ms-auto">
            <Tag>{summary.profile ?? "no profile"}</Tag>
            <span>{summary.tools}</span>
            {summary.repository ? <Tag>{summary.repository}</Tag> : null}
            {summary.globalContext ? <Tag>global context</Tag> : null}
          </span>
          {summary.description ? (
            <span className="min-w-0 basis-full ps-5 text-xs break-words text-muted-foreground">
              {summary.description}
              {summary.descriptionClipped ? (
                <span className="ms-2 whitespace-nowrap italic">(at the 160-character cap — possibly clipped)</span>
              ) : null}
            </span>
          ) : null}
        </>
      )}
      testId={`capability-row-${row.id}`}
    >
      {isTarget && target?.revision ? (
        <p className="mb-3 rounded border bg-muted/40 px-2 py-1 text-xs text-muted-foreground" data-targeted-revision={target.revision}>
          {`Opened from Task pinned revision `}
          <span className="font-mono text-foreground" title={target.revision}>{target.revision.slice(0, 12)}</span>
          {". Catalog inventory below reflects this worker's current bundle."}
        </p>
      ) : null}
      {body.omitted ? <p className={`${NOTE} break-words`}>{OMITTED_NOTE}</p> : body.groups.map((group) => (
        <GroupBody group={group} key={group.key} />
      ))}
      <p className="mt-4 border-t border-dashed pt-2 text-xs break-words text-muted-foreground">{body.limits}</p>
    </Disclosure>
  );
}

function WorkerGroupBody({ group }: { group: WorkerGroup }) {
  return (
    <>
      <p className={`${NOTE} break-words`}>{group.note}</p>
      {group.text !== undefined ? (
        <pre className="mt-2 max-h-60 overflow-auto rounded-md bg-muted p-2 font-mono text-xs break-words whitespace-pre-wrap">
          {group.text || "(none)"}
        </pre>
      ) : null}
      {/* The runtime's own rules sit beside the operator's text: both are what every turn starts from, and neither is a
          Blueprint membership. */}
      {group.rules !== undefined ? (
        <>
          <h3 className="mt-3 text-xs font-semibold">Work session rules</h3>
          <pre className="mt-1.5 max-h-60 overflow-auto rounded-md bg-muted p-2 font-mono text-xs break-words whitespace-pre-wrap">
            {group.rules || "(none)"}
          </pre>
        </>
      ) : group.rulesUnlisted ? (
        // The budget drops the rules before it touches the operator's text, so their absence is stated where they would
        // otherwise simply vanish from a group that promises them.
        <>
          <h3 className="mt-3 text-xs font-semibold">Work session rules</h3>
          <p className={`mt-1.5 ${NOTE} break-words`} data-testid="worker-wide-rules-unlisted">
            Not listed in this response: this worker reports none, or the 8 KiB budget dropped them. That is not the same as
            no rules, and the note above says what the same budget can do to the instruction text.
          </p>
        </>
      ) : null}
      {group.items.length === 0 && group.text === undefined ? (
        <p className={`mt-2 ${NOTE}`}>{EMPTY[group.key]}</p>
      ) : (
        <ul className="mt-2 flex flex-col gap-1.5">
          {group.items.map((item) => (
            <li className="flex flex-wrap items-baseline gap-x-2 gap-y-1" key={`${group.key}:${item.primary}`}>
              <span className="font-mono text-xs break-all">{item.primary}</span>
              {item.tags.map((tag) => <Tag key={tag}>{tag}</Tag>)}
              {item.detail ? <span className={`basis-full ${NOTE} break-words`}>{item.detail}</span> : null}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/**
 * Where the worker-wide inventory lives. These are not memberships: a Blueprint selects a tool or a profile by name and
 * skills are discovered independently, so they are shown once, here, and never repeated inside a row.
 */
function WorkerWide({ inventory }: { inventory: CapabilityInventory }) {
  return (
    <section aria-labelledby="capability-worker-wide-heading" className="rounded-lg border bg-card p-4" data-testid="capability-worker-wide">
      <h2 className="text-base font-semibold" id="capability-worker-wide-heading">Worker-wide</h2>
      <p className="mt-1 text-sm text-muted-foreground">{WORKER_INTRO}</p>
      <div className="mt-3 flex flex-col gap-2">
        {workerGroups(inventory).map((group) => (
          <Disclosure
            key={group.key}
            summary={(
              <>
                <span className="min-w-0 flex-1 text-sm font-semibold">{group.title}</span>
                <Tag>{group.tag}</Tag>
                <span className="text-xs text-muted-foreground max-sm:basis-full max-sm:ps-5 sm:ms-auto">{group.count}</span>
              </>
            )}
            testId={`worker-wide-${group.key}`}
          >
            <WorkerGroupBody group={group} />
          </Disclosure>
        ))}
      </div>
    </section>
  );
}

function Inventory({
  inventory,
  revision,
  target,
}: {
  inventory: CapabilityInventory;
  revision: string | null | undefined;
  target?: { blueprint?: string; revision?: string; nav: number };
}) {
  const { conversation, tasks } = inventoryRows(inventory);
  const context: RowContext = { revision, skillCount: inventory.skills.length };
  const counts = `${conversation ? "1 conversation" : "no conversation"} · ${tasks.length} Task Blueprint${tasks.length === 1 ? "" : "s"}`;
  const targetMissing = Boolean(
    target?.blueprint &&
    conversation?.id !== target.blueprint &&
    !tasks.some((row) => row.id === target.blueprint),
  );
  return (
    <section aria-labelledby="capability-blueprints-heading" className="rounded-lg border bg-card p-4" data-testid="capability-blueprints">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold" id="capability-blueprints-heading">Blueprint inventory</h2>
          <p className="mt-1 max-w-prose text-sm text-muted-foreground">
            One row per Blueprint: the conversation Blueprint first, then the Task catalog{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">create_task</code> can pin. Open a row for its profile,
            tools, instruction files, Global context opt-in and repository; the labels say what this worker can prove.
          </p>
        </div>
        <span className="text-xs text-muted-foreground tabular-nums">{counts}</span>
      </div>

      <div aria-label="Provenance key" className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5">
        {LEGEND.map((kind) => (
          <span className="inline-flex items-center gap-1.5" key={kind}>
            <ProvenanceLabel kind={kind} />
            <span className="text-[11.5px] text-muted-foreground">{LEGEND_TEXT[kind]}</span>
          </span>
        ))}
      </div>

      <div className="mt-3">
        <Disclosure summary={<span className="min-w-0 flex-1 text-sm font-semibold">What this view can and cannot prove</span>} testId="capability-provenance-key">
          <ul className="flex list-disc flex-col gap-1.5 ps-4 text-xs text-muted-foreground">
            {PROVENANCE_EXPLANATION.map((entry) => (
              <li key={entry.kind}>
                <span className="font-semibold text-foreground">{PROVENANCE_LABEL[entry.kind]}</span> {entry.text}
              </li>
            ))}
            {UNPROVABLE.map((line) => <li key={line}>{line}</li>)}
          </ul>
        </Disclosure>
      </div>

      <div className="mt-3 flex flex-col gap-2">
        {targetMissing ? (
          <p className="rounded-md border border-dashed p-2 text-sm text-muted-foreground" data-testid="capability-blueprint-missing">
            {`Blueprint “${target?.blueprint}” is not in this worker's current catalog (it may be a legacy Blueprint or removed since this Task pinned it).`}
          </p>
        ) : null}
        {conversation ? (
          <BlueprintRow context={context} row={conversation} target={target} />
        ) : (
          <p className="rounded-md border border-dashed p-2 text-sm text-muted-foreground" data-testid="capability-conversation-missing">
            {EMPTY.conversation}
          </p>
        )}
        {tasks.length === 0 ? (
          <p className="rounded-md border border-dashed p-2 text-sm text-muted-foreground" data-testid="capability-tasks-empty">
            {EMPTY.tasks}
          </p>
        ) : tasks.map((row) => <BlueprintRow context={context} key={row.id} row={row} target={target} />)}
      </div>
    </section>
  );
}

export function CapabilitiesPanel({
  target,
}: {
  target?: { blueprint?: string; revision?: string; nav: number };
} = {}) {
  const [inventory, setInventory] = useState<CapabilityInventory | null>(null);
  const [inventoryStatus, setInventoryStatus] = useState("");
  const [inventoryLoading, setInventoryLoading] = useState(true);

  const [saved, setSaved] = useState<GlobalState | null>(null);
  const [draft, setDraft] = useState<Map<string, string>>(() => new Map());
  const [selected, setSelected] = useState("");
  const [globalStatus, setGlobalStatus] = useState("");
  const [globalLoading, setGlobalLoading] = useState(true);
  const [globalBusy, setGlobalBusy] = useState(false);
  const [discardPending, setDiscardPending] = useState(false);
  const [newPath, setNewPath] = useState("");
  const [importText, setImportText] = useState("");
  const [pendingImport, setPendingImport] = useState<Map<string, string> | null>(null);

  const inventoryRead = useRef(0);
  const globalRead = useRef(0);
  // `loadGlobal` must not erase an edit in progress, and it is stable across renders, so the dirty flag is mirrored in a
  // ref instead of being captured when the callback was created.
  const dirtyRef = useRef(false);

  const dirty = saved !== null && draftDirty(saved.files, draft);

  useEffect(() => {
    dirtyRef.current = dirty;
  }, [dirty]);

  const loadInventory = useCallback(async (signal?: AbortSignal) => {
    const request = ++inventoryRead.current;
    try {
      const value = await workspaceRequest<unknown>(CAPABILITIES_PATH, { signal });
      if (request !== inventoryRead.current || signal?.aborted) return;
      setInventory(readInventory(value));
      setInventoryStatus("");
    } catch (error) {
      if (request !== inventoryRead.current || signal?.aborted) return;
      setInventoryStatus(capabilitiesMessage(statusOf(error)));
    } finally {
      if (request === inventoryRead.current) setInventoryLoading(false);
    }
  }, []);

  const showGlobal = useCallback((state: GlobalState) => {
    setSaved(state);
    setDraft(new Map(state.files));
    setSelected((previous) => (state.files.has(previous) ? previous : firstPath(state.files)));
    setDiscardPending(false);
    setPendingImport(null);
  }, []);

  const loadGlobal = useCallback(async (options: { signal?: AbortSignal; force?: boolean } = {}) => {
    // Refreshing Capabilities must not erase a draft or silently change the revision it was based on.
    if (!options.force && dirtyRef.current) return;
    const request = ++globalRead.current;
    try {
      const value = await workspaceRequest<unknown>(GLOBAL_CONTEXT_PATH, { signal: options.signal });
      if (request !== globalRead.current || options.signal?.aborted) return;
      showGlobal(readGlobalState(value));
      setGlobalStatus(options.force ? "Saved files reloaded." : "");
    } catch (error) {
      if (request !== globalRead.current || options.signal?.aborted) return;
      setGlobalStatus(globalMessage(statusOf(error), dirtyRef.current));
    } finally {
      if (request === globalRead.current) setGlobalLoading(false);
    }
  }, [showGlobal]);

  useEffect(() => {
    const controller = new AbortController();
    // The inventory and the editable bundle are separate reads with separate status lines.
    void (async () => {
      await Promise.all([
        loadInventory(controller.signal),
        loadGlobal({ signal: controller.signal }),
      ]);
    })();
    return () => controller.abort();
  }, [loadInventory, loadGlobal]);

  async function saveGlobal() {
    if (!saved || !dirty || globalBusy) return;
    setGlobalBusy(true);
    setGlobalStatus("Saving Global context…");
    try {
      const value = await workspaceRequest<unknown>(GLOBAL_CONTEXT_PATH, {
        method: "PUT",
        body: { revision: saved.revision, files: Object.fromEntries(draft) },
      });
      showGlobal(readGlobalState(value));
      setGlobalStatus("Global context saved. New private turns use this revision.");
      void loadInventory();
    } catch (error) {
      setGlobalStatus(globalMessage(statusOf(error), dirtyRef.current));
    } finally {
      setGlobalBusy(false);
    }
  }

  async function rollbackGlobal() {
    if (!saved || saved.previous === null || dirty || globalBusy) return;
    setGlobalBusy(true);
    setGlobalStatus("Restoring the previous revision…");
    try {
      const value = await workspaceRequest<unknown>(`${GLOBAL_CONTEXT_PATH}/rollback`, {
        method: "POST",
        body: { revision: saved.revision, target: saved.previous },
      });
      showGlobal(readGlobalState(value));
      setGlobalStatus("Previous revision restored.");
      void loadInventory();
    } catch (error) {
      setGlobalStatus(globalMessage(statusOf(error), dirtyRef.current));
    } finally {
      setGlobalBusy(false);
    }
  }

  function discardChanges() {
    if (!saved) return;
    setDraft(new Map(saved.files));
    setSelected((previous) => (saved.files.has(previous) ? previous : firstPath(saved.files)));
    setDiscardPending(false);
    setPendingImport(null);
    setGlobalStatus("Unsaved changes discarded.");
  }

  function addFile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const path = newPath.trim();
    if (!acceptableNewPath(path)) {
      setGlobalStatus("Use AGENTS.md or .agents/skills/<skill>/<file> with a lower-case skill name.");
      return;
    }
    if (draft.has(path)) {
      setGlobalStatus("That file already exists.");
      return;
    }
    setDraft(new Map(draft).set(path, ""));
    setSelected(path);
    setNewPath("");
    setGlobalStatus("");
  }

  function removeFile() {
    if (!draft.has(selected)) return;
    const next = new Map(draft);
    next.delete(selected);
    setDraft(next);
    setSelected(firstPath(next));
    setGlobalStatus("");
  }

  function editFile(text: string) {
    if (!draft.has(selected)) return;
    setDraft(new Map(draft).set(selected, text));
  }

  function mergeImport(files: Map<string, string>) {
    const next = new Map(draft);
    for (const [path, text] of files) next.set(path, text);
    setDraft(next);
    setImportText("");
    setPendingImport(null);
    if (!next.has(selected)) setSelected(firstPath(next));
    setGlobalStatus("JSON imported into the draft. Save changes to publish.");
  }

  function importFiles() {
    let files: Map<string, string>;
    try {
      files = readFileMap(JSON.parse(importText) as unknown);
    } catch (error) {
      setGlobalStatus(error instanceof Error ? error.message : "Paste a JSON object mapping relative file paths to text.");
      return;
    }
    const conflicts = [...files].filter(([path, text]) => draft.has(path) && draft.get(path) !== text).length;
    if (conflicts > 0) {
      setPendingImport(files);
      setGlobalStatus(`Import will replace ${conflicts} file(s) already in the draft.`);
      return;
    }
    mergeImport(files);
  }

  const selectedText = draft.get(selected);
  const agentsText = draft.get("AGENTS.md");
  const agentsTooLong = agentsText !== undefined && agentsText.length > MAX_GLOBAL_AGENTS_MD;
  const globalControl = globalLoading || globalBusy;

  return (
    <div className="flex flex-col gap-4 pb-4" data-testid="capabilities-panel">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="max-w-prose text-sm text-muted-foreground">
            One list of Blueprints: open a row to see everything that goes into it. Global context is edited on this screen
            too, but as its own surface below.
          </p>
          <p className="mt-1 max-w-prose text-sm text-muted-foreground">
            Labels mark what this worker can prove: configured, resolved here, not listed, or omitted.
          </p>
        </div>
        <Button
          data-testid="capabilities-refresh"
          disabled={inventoryLoading || globalControl}
          onClick={() => { setInventoryLoading(true); if (!dirty) setGlobalLoading(true); void loadInventory(); void loadGlobal(); }}
          size="sm"
          type="button"
          variant="outline"
        >
          <RefreshCwIcon />
          Refresh
        </Button>
      </div>
      <p aria-live="polite" className="min-h-5 text-sm text-muted-foreground" data-testid="capabilities-status" role="status">
        {inventoryStatus || (inventoryLoading && !inventory ? "Loading capabilities…" : "")}
      </p>

      {/* The inventory reads the bundle; it never writes it. A load failure leaves the editor below exactly as it was.
          `saved` is absent until the Global context read answers, so an unread revision stays `undefined` - unknown to
          this screen - instead of being passed on as `null`, which would claim no revision is saved. */}
      {inventory ? <Inventory inventory={inventory} revision={saved?.revision} target={target} /> : null}
      {inventory ? <WorkerWide inventory={inventory} /> : null}

      <section aria-labelledby="global-context-heading" className="rounded-lg border bg-card p-4" data-testid="global-context">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold" id="global-context-heading">Global context</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Files for this agent&apos;s new private turns. Tasks can opt in through their Blueprint. Shared rooms don&apos;t
              use these files.
            </p>
          </div>
          <Tag>separate surface</Tag>
        </div>
        <p aria-live="polite" className="mt-2 min-h-5 text-sm text-muted-foreground" data-testid="global-context-status" role="status">
          {globalStatus || (globalLoading && !saved ? "Loading Global context…" : "")}
        </p>

        {saved ? (
          <div className="mt-2 flex flex-col gap-3">
            <div className="flex flex-col gap-1">
              <label className="text-sm font-medium" htmlFor="global-context-files">Files</label>
              <div className="flex flex-wrap items-center gap-2">
                <select
                  className="h-9 min-w-0 flex-1 rounded-md border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
                  data-testid="global-context-files"
                  disabled={draft.size === 0 || globalControl}
                  id="global-context-files"
                  onChange={(event) => setSelected(event.target.value)}
                  value={selected}
                >
                  {draft.size === 0 ? <option value="">No files</option> : [...draft.keys()].sort().map((path) => (
                    <option key={path} value={path}>{path}</option>
                  ))}
                </select>
                <Button
                  disabled={draft.size === 0 || !draft.has(selected) || globalControl}
                  onClick={removeFile}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  Remove file
                </Button>
              </div>
            </div>

            <div className="flex flex-col gap-1">
              <label className="text-sm font-medium" htmlFor="global-context-text">File contents</label>
              <Textarea
                className="font-mono text-xs"
                data-testid="global-context-text"
                disabled={selectedText === undefined || globalControl}
                id="global-context-text"
                onChange={(event) => editFile(event.target.value)}
                rows={8}
                spellCheck={false}
                value={selectedText ?? ""}
              />
              <p className={agentsTooLong ? "text-xs text-destructive" : NOTE}>
                {agentsText === undefined
                  ? "Select a file to edit its text."
                  : `AGENTS.md is ${agentsText.length} of ${MAX_GLOBAL_AGENTS_MD} characters.`}
              </p>
            </div>

            <form className="flex flex-wrap items-end gap-2" onSubmit={addFile}>
              <label className="flex min-w-40 flex-1 flex-col gap-1 text-sm font-medium" htmlFor="global-context-path">
                New file path
                <input
                  className={INPUT}
                  id="global-context-path"
                  onChange={(event) => setNewPath(event.target.value)}
                  placeholder="AGENTS.md or .agents/skills/foo/SKILL.md"
                  value={newPath}
                />
              </label>
              <Button disabled={globalControl} size="sm" type="submit" variant="outline">Add file</Button>
            </form>

            <details>
              <summary className="cursor-pointer text-sm font-medium">Import JSON</summary>
              <p className="mt-1 text-xs text-muted-foreground">
                Paste a seed bundle (<code className="rounded bg-muted px-1 py-0.5 text-xs">{'{ "files": { … } }'}</code>)
                {" "}or a file map such as{" "}
                <code className="rounded bg-muted px-1 py-0.5 text-xs">{'{ "AGENTS.md": "# Instructions" }'}</code>.
                Imports fill your draft; nothing is saved until you save changes.
              </p>
              <Textarea
                aria-label="JSON file map"
                className="mt-2 font-mono text-xs"
                onChange={(event) => setImportText(event.target.value)}
                rows={4}
                spellCheck={false}
                value={importText}
              />
              <Button
                className="mt-2"
                disabled={globalControl || importText.trim().length === 0}
                onClick={importFiles}
                size="sm"
                type="button"
                variant="outline"
              >
                Import into draft
              </Button>
              {pendingImport ? (
                <div className="mt-2 flex flex-col gap-2 rounded-md border border-destructive/40 bg-muted p-2">
                  <p className="text-sm">Import replaces the contents of matching files in your draft.</p>
                  <div className="flex flex-wrap gap-2">
                    <Button onClick={() => mergeImport(pendingImport)} size="sm" type="button">Replace and import</Button>
                    <Button
                      onClick={() => { setPendingImport(null); setGlobalStatus("Import cancelled."); }}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      Cancel
                    </Button>
                  </div>
                </div>
              ) : null}
            </details>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                data-testid="global-context-save"
                disabled={!dirty || globalBusy}
                onClick={() => void saveGlobal()}
                size="sm"
                type="button"
              >
                Save changes
              </Button>
              <Button
                data-testid="global-context-undo"
                disabled={dirty || saved.previous === null || globalBusy}
                onClick={() => void rollbackGlobal()}
                size="sm"
                type="button"
                variant="outline"
              >
                Restore previous revision
              </Button>
              {dirty ? (
                <Button
                  data-testid="global-context-discard"
                  disabled={globalBusy}
                  onClick={() => setDiscardPending(true)}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  Discard draft
                </Button>
              ) : null}
            </div>

            {discardPending ? (
              <div className="flex flex-col gap-2 rounded-md border border-destructive/40 bg-muted p-2">
                <p className="text-sm">Discard all unsaved changes and load the saved files?</p>
                <div className="flex flex-wrap gap-2">
                  <Button onClick={discardChanges} size="sm" type="button">Discard changes</Button>
                  <Button onClick={() => setDiscardPending(false)} size="sm" type="button" variant="outline">
                    Keep editing
                  </Button>
                </div>
              </div>
            ) : null}

            {/* A revision is 64 unbroken hex characters: it must wrap, or the workspace's one scroller scrolls sideways. */}
            <p className={`${NOTE} break-words`}>
              {dirty
                ? `Unsaved changes · ${draft.size} file(s) · ${bundleBytes(draft)} bytes of text.`
                : `Revision ${saved.revision ?? "none yet"}${saved.previous ? " · a previous revision can be restored." : ""}`}
            </p>
            <p className={`${NOTE} break-words`}>
              The inventory above only reads the opt-in flag and the active revision. It never writes this bundle.
            </p>
          </div>
        ) : null}
      </section>
    </div>
  );
}
