import { WorkspaceShell } from "@/components/workspace-shell";

// Workspace tabs are local React state; the signed artifact serves one static page and no Next routing payloads.
export default function Page() {
  return <WorkspaceShell />;
}
