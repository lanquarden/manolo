import { Project } from "@earendil-works/pi-roam/v1/coding";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { reports } from "./contract.ts";

export const rows = reports.selection("subjects", {
	kinds: [Project, SessionWorkspace],
	depth: "everything",
	sort: [],
});
export const usageSelection = { screen: reports.id("directory"), selection: rows.name };
