// What the sidebar says about the Tasks and Inbox tabs, in one pure function so the wording and the accessible label are
// tested rather than asserted by eye.
//
// Both chips of a view are always present once its counts are known: a real zero is a fact worth showing ("nothing is
// running"), it keeps the rail's layout from shifting as work starts and stops, and it is visibly different from the no-chip
// state that an outage or a relay without the feature produces. The badges are decorative (`aria-hidden` in the shell): the
// counts and their states are spelled out in a visually hidden span the tab owns, so a screen reader hears "Tasks, 3 running
// tasks, 1 paused task" instead of "Tasks 3 1".

import type { WorkspaceCounts } from "./counts";

export type SidebarView = "tasks" | "inbox";

export type SidebarBadge = {
  // Also the icon key the shell maps to a glyph, and the test id of the chip.
  key: "running" | "paused" | "questions" | "reports";
  count: number;
  // The state this chip counts, for the chip's own tooltip-free title and for tests.
  label: string;
};

export type SidebarBadgeSummary = {
  badges: SidebarBadge[];
  // Empty when the counts are unknown: the tab then claims nothing about them.
  description: string;
};

const EMPTY: SidebarBadgeSummary = { badges: [], description: "" };

function counted(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

export function sidebarBadges(view: SidebarView, counts: WorkspaceCounts | undefined): SidebarBadgeSummary {
  if (!counts) return EMPTY;
  if (view === "tasks") {
    const { running, paused } = counts.tasks;
    return {
      badges: [
        { key: "running", count: running, label: "running" },
        { key: "paused", count: paused, label: "paused" },
      ],
      // "Paused" is the ledger's own pair of states: waiting for the owner, or running with a recorded block.
      description: `${counted(running, "running task")}, ${counted(paused, "paused task")}`,
    };
  }
  const { questions, reports } = counts.inbox;
  return {
    badges: [
      { key: "questions", count: questions, label: "open questions" },
      { key: "reports", count: reports, label: "open reports" },
    ],
    description: `${counted(questions, "open question")}, ${counted(reports, "open report")}`,
  };
}
