// Deep link into Capabilities Blueprint detail: `/?section=capabilities&blueprint=<id>` (with optional `&revision=<sha256>`).
//
// Like `?task=` and `?inbox=`, the address names only a validated identifier; whether this worker still serves that
// Blueprint is answered by the authorized `/api/capabilities` read, never inferred from the URL.

export const SECTION_PARAM = "section";
export const CAPABILITIES_SECTION = "capabilities";
export const ACTIVITY_SECTION = "activity";
export const TASKS_SECTION = "tasks";
// The Inbox tab's own section. It names the surface and nothing in it: a URL cannot select an item the way `?inbox=` does,
// which is exactly what a link written for somebody else - `messaging.md#inbox-decisions-over-chat` - needs.
export const INBOX_SECTION = "inbox";
export const BLUEPRINT_PARAM = "blueprint";
export const REVISION_PARAM = "revision";

const BLUEPRINT_ID = /^[a-z][a-z0-9-]{0,31}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

export type CapabilitiesTarget = {
  blueprint?: string;
  revision?: string;
};

export type SectionTarget = "activity" | "tasks" | "inbox" | "capabilities";

export function sectionTarget(search: string): SectionTarget | undefined {
  const value = new URLSearchParams(search).get(SECTION_PARAM);
  if (value === ACTIVITY_SECTION || value === TASKS_SECTION || value === INBOX_SECTION ||
      value === CAPABILITIES_SECTION) return value;
  return undefined;
}

export function isBlueprintId(value: unknown): value is string {
  return typeof value === "string" && BLUEPRINT_ID.test(value);
}

export function capabilitiesTarget(search: string): CapabilitiesTarget | undefined {
  const params = new URLSearchParams(search);
  if (params.get(SECTION_PARAM) !== CAPABILITIES_SECTION) return undefined;
  const rawBlueprint = params.get(BLUEPRINT_PARAM);
  const rawRevision = params.get(REVISION_PARAM);
  return {
    ...(rawBlueprint !== null && BLUEPRINT_ID.test(rawBlueprint) && { blueprint: rawBlueprint }),
    ...(rawRevision !== null && SHA256_HEX.test(rawRevision) && { revision: rawRevision }),
  };
}

export function capabilitiesLink(blueprintId: string, revision?: string): string | undefined {
  if (!isBlueprintId(blueprintId)) return undefined;
  const params = new URLSearchParams({
    [SECTION_PARAM]: CAPABILITIES_SECTION,
    [BLUEPRINT_PARAM]: blueprintId,
  });
  if (typeof revision === "string" && SHA256_HEX.test(revision)) {
    params.set(REVISION_PARAM, revision);
  }
  return `?${params.toString()}`;
}
