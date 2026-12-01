"use client";

import { RefreshCwIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";

// The relay's owner-scoped desktop proxy (`src/browser-proxy.mjs`): a same-origin noVNC page, addressed as a constant so
// the page never builds a desktop URL from an agent name or anything else it read. Root-relative on purpose: the export's
// basePath moves the UI, never the proxy, and the desktop's own policy allows this origin to frame it.
const DESKTOP_PATH = "/desktop/";

export type BrowserPanelProps = {
  // Whether the relay gives this agent a desktop. The parent answers that from `/api/session` and hides the tab when it is
  // false, so the panel does not probe again; a caller that has already made the decision gets the same panel either way.
  available?: boolean;
};

export function BrowserPanel({ available = true }: BrowserPanelProps) {
  // A reload is a new element, not a new `src`: the previous frame is released (which ends its tunnel) as it unmounts,
  // and the replacement requests `/desktop/` again. That is the legacy Reload button, which reassigned the same `src`.
  const [reloads, setReloads] = useState(0);

  // The legacy workspace shows this sentence once `/api/session` reports a desktop, which is already true by the time the
  // tab can be opened; the relay does not report whether the desktop itself is up, so neither does this panel.
  const status = available
    ? "The agent and you share this window; activity appears on both."
    : "This agent has no desktop to show.";

  // The shell's view supplies the padding; this fills the height it gives the panel, as the legacy browser stage does.
  return <div className="flex h-full min-h-0 flex-col gap-2">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="rounded-full border border-border px-2 py-0.5 text-xs text-muted-foreground">Live desktop</span>
      <Button type="button" variant="ghost" size="sm" aria-label="Reload the desktop view" disabled={!available}
        onClick={() => setReloads((count) => count + 1)}>
        <RefreshCwIcon aria-hidden="true" /> Reload view
      </Button>
    </div>
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <p role="status" className="text-sm text-muted-foreground empty:hidden">{status}</p>
      {available ? <iframe key={reloads} src={DESKTOP_PATH}
        title="The agent's browser on its virtual desktop"
        className="h-full min-h-[28rem] w-full flex-1 rounded-lg border border-border bg-black" /> : null}
    </div>
  </div>;
}
