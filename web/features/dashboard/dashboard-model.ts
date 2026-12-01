// Pure dashboard wire helpers. No React, no imports: this module is imported by the panel and by a `node --test`
// unit test that runs the TypeScript directly through Node's type stripping. Keeping the confirmation and the state
// projection here means the publish/rollback binding is testable without a browser or a worker.

export const MAX_DASHBOARD_TITLE = 120;
export const MAX_DASHBOARD_TEXT = 2_000;
export const MAX_DASHBOARD_WIDGETS = 20;
const DIGEST = /^[a-f0-9]{64}$/;

export type DashboardWidget = { kind: "note" | "heading"; text: string };
export type DashboardSpec = { title: string; widgets: DashboardWidget[] };
export type DashboardVersion = { revision: number; spec: DashboardSpec; digest: string };
export type DashboardState = {
  current: DashboardVersion | null;
  draft: DashboardVersion | null;
  history: DashboardVersion[];
};

// Exactly the three fields `dashboardConfirmation` accepts on the relay, and no others.
export type DashboardConfirmation = { revision: number; digest: string; currentRevision: number | null };
export type DashboardOperation = "load" | "draft" | "publish" | "rollback";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isRevision = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

function readSpec(value: unknown): DashboardSpec {
  if (!isRecord(value)) throw new Error("Dashboard spec must be an object.");
  if (typeof value.title !== "string" || value.title.trim().length === 0) {
    throw new Error("Dashboard spec needs a title.");
  }
  if (value.title.length > MAX_DASHBOARD_TITLE) {
    throw new Error(`The title is limited to ${MAX_DASHBOARD_TITLE} characters.`);
  }
  if (!Array.isArray(value.widgets)) throw new Error("Dashboard spec needs a widgets array.");
  if (value.widgets.length > MAX_DASHBOARD_WIDGETS) {
    throw new Error(`A dashboard holds at most ${MAX_DASHBOARD_WIDGETS} widgets.`);
  }
  const widgets: DashboardWidget[] = value.widgets.map((widget, index) => {
    if (!isRecord(widget)) throw new Error(`Widget ${index + 1} must be an object.`);
    if (widget.kind !== "note" && widget.kind !== "heading") {
      throw new Error(`Widget ${index + 1} must be a note or a heading.`);
    }
    if (typeof widget.text !== "string" || widget.text.trim().length === 0) {
      throw new Error(`Widget ${index + 1} needs text.`);
    }
    if (widget.text.length > MAX_DASHBOARD_TEXT) {
      throw new Error(`Widget ${index + 1} is limited to ${MAX_DASHBOARD_TEXT} characters.`);
    }
    return { kind: widget.kind, text: widget.text };
  });
  return { title: value.title, widgets };
}

function readVersion(value: unknown): DashboardVersion {
  if (!isRecord(value) || !isRevision(value.revision) || typeof value.digest !== "string" || !DIGEST.test(value.digest)) {
    throw new Error("Unexpected dashboard revision.");
  }
  return { revision: value.revision, spec: readSpec(value.spec), digest: value.digest };
}

/**
 * Rebuild the relay's projection instead of trusting it. A field this panel dereferences is either present and the right
 * shape here, or the panel shows a response error rather than rendering `undefined`.
 */
export function readDashboardState(value: unknown): DashboardState {
  if (!isRecord(value)) throw new Error("Unexpected dashboard response.");
  try {
    const source = value;
    return {
      current: source.current === null ? null : readVersion(source.current),
      draft: source.draft === null ? null : readVersion(source.draft),
      history: Array.isArray(source.history) ? source.history.map(readVersion) : [],
    };
  } catch {
    throw new Error("Unexpected dashboard response.");
  }
}

/**
 * Turn the advanced editor's text into the exact `{title, widgets}` document `dashboard.draft` accepts. Unknown fields are
 * dropped rather than forwarded, so a pasted revision with extra metadata is saved instead of rejected for its extras.
 */
export function parseSpecText(text: string): DashboardSpec {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error("Enter valid JSON before saving the draft.");
  }
  try {
    return readSpec(parsed);
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : "Check the draft specification.");
  }
}

/**
 * The confirmation binds the revision, the digest of the exact preview that was rendered, and the publication it would
 * replace. `currentRevision` is read once, when the owner opens the confirmation, so a later publish cannot be replayed
 * against a dashboard that moved on.
 */
export function confirmationFor(version: DashboardVersion, currentRevision: number | null): DashboardConfirmation {
  return { revision: version.revision, digest: version.digest, currentRevision };
}

/** Read `WorkspaceRequestError.status` without importing the client, so this module stays runnable under `node --test`. */
export function statusOf(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" && Number.isInteger(status) ? status : undefined;
}

const UNAVAILABLE = "The agent's worker is unavailable. Try again in a moment.";
const UNREACHABLE = "Could not reach Manolo. Check the connection and try again.";

export function dashboardMessage(status: number | undefined, operation: DashboardOperation): string {
  if (status === undefined) return UNREACHABLE;
  if (status === 503) return UNAVAILABLE;
  if (status === 401) return "Your session ended. Sign in again.";
  if (operation === "load") {
    if (status === 404) return "The dashboard is unavailable on this worker.";
    return `Could not load the dashboard (${status}).`;
  }
  if (operation === "draft") {
    if (status === 400) {
      return "Draft rejected. Use a title (up to 120 characters), up to 20 note or heading widgets, plain text only, " +
        "and no links or HTML.";
    }
    if (status === 413) return "Draft is too large. Shorten the specification and try again.";
    if (status === 409) return "The dashboard changed or is busy. Refresh before retrying.";
    return `Could not save the draft (${status}).`;
  }
  if (operation === "rollback" && status === 404) return "That published revision is no longer available. Refresh.";
  if (status === 400) return "Refresh the dashboard before confirming a revision.";
  if (status === 409) return "The dashboard changed since the preview. Refresh before retrying.";
  return `Could not ${operation === "publish" ? "publish" : "restore"} the revision (${status}).`;
}
