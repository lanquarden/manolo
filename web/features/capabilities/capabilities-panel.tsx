"use client";

import { RefreshCwIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { workspaceRequest } from "@/lib/workspace-api";
import {
  capabilitiesMessage, profileLabel, readInventory, statusOf,
  type CapabilityBlueprint, type CapabilityInventory,
} from "./capabilities-model";
import {
  acceptableNewPath, bundleBytes, draftDirty, globalMessage, readFileMap, readGlobalState,
  MAX_GLOBAL_AGENTS_MD, type GlobalState,
} from "./global-context-model";

// Root-relative on purpose: `basePath` moves the page, never the API.
const CAPABILITIES_PATH = "/api/capabilities";
const GLOBAL_CONTEXT_PATH = "/api/global-context";

const TAG = "rounded-full border px-2 py-0.5 text-xs text-muted-foreground";
const NOTE = "text-xs text-muted-foreground";
const INPUT = "h-9 min-w-0 flex-1 rounded-md border border-input bg-transparent px-3 text-sm outline-none " +
  "focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50";

function Tag({ children }: { children: ReactNode }) {
  return <span className={TAG}>{children}</span>;
}

function Field({ term, children }: { term: string; children: ReactNode }) {
  return (
    <>
      <dt className={NOTE}>{term}</dt>
      <dd className="text-sm break-words">{children}</dd>
    </>
  );
}

function firstPath(files: Map<string, string>): string {
  return [...files.keys()].sort()[0] ?? "";
}

function BlueprintRow({ blueprint }: { blueprint: CapabilityBlueprint }) {
  const { tools } = blueprint;
  return (
    <details className="rounded-md border p-2">
      <summary className="flex cursor-pointer flex-wrap items-center gap-2">
        <span className="text-sm font-medium break-words">{blueprint.id}</span>
        <Tag>{blueprint.role ?? "task"}</Tag>
        <Tag>{blueprint.profile?.id ? `profile ${blueprint.profile.id}` : "no profile"}</Tag>
      </summary>
      {blueprint.description ? (
        <p className="mt-2 text-sm break-words text-muted-foreground">{blueprint.description}</p>
      ) : null}
      {/* The payload drops the expanded detail before it drops a selectable Blueprint id; say so instead of implying empty. */}
      {tools === undefined ? (
        <p className={NOTE}>Configuration omitted to keep the panel within its size budget.</p>
      ) : (
        <dl className="mt-2 grid gap-x-4 gap-y-1 sm:grid-cols-[9rem_1fr]">
          <Field term="Role">{blueprint.role ?? "task"}</Field>
          {blueprint.globalContext ? <Field term="Global context">Pinned when a Task is created</Field> : null}
          {blueprint.profile ? (
            <>
              <Field term="Profile">{blueprint.profile.id}</Field>
              <Field term="Model">{blueprint.profile.model ?? "Not listed"}</Field>
              <Field term="Reasoning">{blueprint.profile.thinkingLevel ?? "Profile default"}</Field>
            </>
          ) : (
            <Field term="Profile">None (worker default)</Field>
          )}
          <Field term="Tools">
            {tools === null ? "Worker default tool set" : tools.length === 0 ? "No tools" : (
              <span className="flex flex-wrap gap-1">{tools.map((tool) => <Tag key={tool}>{tool}</Tag>)}</span>
            )}
          </Field>
          <Field term="Repository">
            {blueprint.repository ? (
              <span className="flex flex-wrap items-center gap-2">
                <span className="break-words">{blueprint.repository.name}</span>
                <Tag>base {blueprint.repository.base}</Tag>
              </span>
            ) : "None (pod workspace)"}
          </Field>
          <Field term="Instruction files">
            {blueprint.files === undefined || blueprint.files.length === 0 ? "No instruction files" : (
              <span className="flex flex-col gap-1">
                {blueprint.files.map((file) => (
                  <span className="flex flex-wrap items-center gap-2" key={file.path}>
                    <span className="text-xs break-all">{file.path}</span>
                    <Tag>{file.bytes} B</Tag>
                  </span>
                ))}
              </span>
            )}
          </Field>
        </dl>
      )}
    </details>
  );
}

export function CapabilitiesPanel() {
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
        <p className="max-w-prose text-sm text-muted-foreground">
          Review this agent&apos;s Task Blueprints, instructions and file inventory. Global context is the guidance and
          skills every new private turn starts from.
        </p>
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

      <section aria-labelledby="global-context-heading" className="rounded-lg border bg-card p-4" data-testid="global-context">
        <h2 className="text-base font-semibold" id="global-context-heading">Global context</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Files for this agent&apos;s new private turns. Tasks can opt in through their Blueprint. Shared rooms don&apos;t
          use these files.
        </p>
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

            <p className={NOTE}>
              {dirty
                ? `Unsaved changes · ${draft.size} file(s) · ${bundleBytes(draft)} bytes of text.`
                : `Revision ${saved.revision ?? "none yet"}${saved.previous ? " · a previous revision can be restored." : ""}`}
            </p>
          </div>
        ) : null}
      </section>

      {inventory ? (
        <>
          <section aria-labelledby="capability-blueprints-heading" className="rounded-lg border bg-card p-4" data-testid="capability-blueprints">
            <h2 className="text-base font-semibold" id="capability-blueprints-heading">Task Blueprints</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              The catalog <code className="rounded bg-muted px-1 py-0.5 text-xs">create_task</code> can pin. Each Task
              keeps the revision it was given. Open a row to see its configuration.
            </p>
            {inventory.blueprints.length === 0 ? (
              <p className="mt-3 text-sm text-muted-foreground">No blueprints configured.</p>
            ) : (
              <div className="mt-3 flex flex-col gap-2">
                {inventory.blueprints.map((blueprint) => <BlueprintRow blueprint={blueprint} key={blueprint.id} />)}
              </div>
            )}
          </section>

          <div className="grid gap-4 md:grid-cols-2">
            <section aria-labelledby="capability-tools-heading" className="rounded-lg border bg-card p-4" data-testid="capability-tools">
              <h2 className="text-base font-semibold" id="capability-tools-heading">Tools</h2>
              <p className="mt-1 text-sm text-muted-foreground">Tools this agent can call on its next turn.</p>
              {inventory.tools.length === 0 ? (
                <p className="mt-3 text-sm text-muted-foreground">No tools listed.</p>
              ) : (
                <ul className="mt-3 flex flex-col gap-2">
                  {inventory.tools.map((tool) => (
                    <li className="rounded-md border p-2" key={tool.name}>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium break-words">{tool.name}</span>
                        {tool.source ? <Tag>{tool.source}</Tag> : null}
                      </div>
                      {tool.description ? (
                        <p className="mt-1 text-xs break-words text-muted-foreground">{tool.description}</p>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section aria-labelledby="capability-profiles-heading" className="rounded-lg border bg-card p-4" data-testid="capability-profiles">
              <h2 className="text-base font-semibold" id="capability-profiles-heading">Model profiles</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                Ask Manolo to use a named profile when creating a Task. Existing Tasks keep their pinned selection.
              </p>
              {inventory.profiles.length === 0 ? (
                <p className="mt-3 text-sm text-muted-foreground">No named model profiles configured.</p>
              ) : (
                <ul className="mt-3 flex flex-col gap-2">
                  {inventory.profiles.map((profile) => (
                    <li className="rounded-md border p-2" key={profile.id}>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium break-words">{profile.id}</span>
                        <Tag>{profileLabel(profile)}</Tag>
                      </div>
                      {profile.description ? (
                        <p className="mt-1 text-xs break-words text-muted-foreground">{profile.description}</p>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section aria-labelledby="capability-instructions-heading" className="rounded-lg border bg-card p-4 md:col-span-2" data-testid="capability-instructions">
              <h2 className="text-base font-semibold" id="capability-instructions-heading">Instructions</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                The main agent is itself a blueprint: this is the text every turn starts from.
              </p>
              <pre className="mt-3 max-h-80 overflow-auto rounded-md bg-muted p-3 text-xs whitespace-pre-wrap break-words">
                {inventory.agent.instructions || "(none)"}
              </pre>
              {inventory.agent.workSessionRules ? (
                <>
                  <h3 className="mt-3 text-sm font-semibold">Work session rules</h3>
                  <pre className="mt-2 max-h-64 overflow-auto rounded-md bg-muted p-3 text-xs whitespace-pre-wrap break-words">
                    {inventory.agent.workSessionRules}
                  </pre>
                </>
              ) : null}
            </section>

            <section aria-labelledby="capability-skills-heading" className="rounded-lg border bg-card p-4" data-testid="capability-skills">
              <h2 className="text-base font-semibold" id="capability-skills-heading">Skills</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                Discovered from <code className="rounded bg-muted px-1 py-0.5 text-xs">.agents/skills</code> in the
                workspace or Global context.
              </p>
              {inventory.skills.length === 0 ? (
                <p className="mt-3 text-sm text-muted-foreground">No skills found.</p>
              ) : (
                <ul className="mt-3 flex flex-col gap-2">
                  {inventory.skills.map((skill) => (
                    <li className="rounded-md border p-2" key={skill.name}>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium break-words">{skill.name}</span>
                        <Tag>SKILL.md</Tag>
                        {skill.source === "global" ? <Tag>Global context</Tag> : null}
                        {skill.manual ? <Tag>/skill:{skill.name}</Tag> : null}
                      </div>
                      {skill.description ? (
                        <p className="mt-1 text-xs break-words text-muted-foreground">{skill.description}</p>
                      ) : null}
                      {skill.path ? (
                        <p className="mt-1 text-xs break-all text-muted-foreground">{skill.path}</p>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section aria-labelledby="capability-agents-heading" className="rounded-lg border bg-card p-4" data-testid="capability-agents-files">
              <h2 className="text-base font-semibold" id="capability-agents-heading">AGENTS.md</h2>
              <p className="mt-1 text-sm text-muted-foreground">Instruction files this agent reads, with their sizes.</p>
              {inventory.agentsFiles.length === 0 ? (
                <p className="mt-3 text-sm text-muted-foreground">No AGENTS.md found.</p>
              ) : (
                <ul className="mt-3 flex flex-col gap-2">
                  {inventory.agentsFiles.map((file) => (
                    <li className="flex flex-wrap items-center gap-2 rounded-md border p-2" key={file.path}>
                      <span className="text-xs break-all">{file.path}</span>
                      <Tag>{file.bytes} B</Tag>
                      {file.source === "global" ? <Tag>Global context</Tag> : null}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        </>
      ) : null}
    </div>
  );
}
