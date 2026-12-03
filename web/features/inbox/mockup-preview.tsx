"use client";

// The Inbox mockup preview: a Task's static picture of a layout, drawn by this file and by nothing the Task sent.
//
// What arrives is data - labelled frames of a closed set of blocks (`preview-model.ts`) - and every block is built here as
// ordinary elements with the block's strings as text nodes. There is no HTML string, no `dangerouslySetInnerHTML`, no
// iframe, no `src`, `href`, `action` or `style` anywhere below, so there is nothing for a Task child's text to become: a
// string that looks like markup is drawn as the characters it is, exactly like a Task title. That is also why this is not
// a sandboxed frame: the workspace's CSP is `default-src 'none'`, so a `srcdoc` frame would inherit a policy that refuses
// the inline styling a drawn layout needs, while a second origin would add a URL and a credential surface for no gain. The
// safety property the frame would have bought - no script, no navigation, no forms, no remote loads - is a property of
// this renderer instead, and `test/next-workspace.test.mjs` checks it in a real browser: the opened preview adds no
// request and no element that can load, navigate or submit.
//
// The reference a card carries is only `{ version, frames, title? }`. The payload is read when the owner opens the
// disclosure, from the owner-scoped route, so an Inbox list or a Task detail never carries preview bytes.
//
// Disclosure, frame choice and reading order are the browser's own: `<details>`/`<summary>` for the open control, a native
// radio group for the frames (arrow keys move between them), and a `<figcaption>` that says what the picture is in words -
// the text alternative is the caption plus the blocks' own text, never an image description of something invisible.

import { useCallback, useId, useRef, useState } from "react";
import { failure } from "@/features/tasks/failure";
import {
  frameCountLabel,
  parsePreview,
  previewPath,
  type Preview,
  type PreviewBlock,
  type PreviewFrame,
  type PreviewSummary,
} from "@/features/inbox/preview-model";
import { isSignInExpired, SIGN_IN_EXPIRED, workspaceRequest } from "@/lib/workspace-api";

const PANEL_CLASS = "rounded-md border border-border bg-card px-2 py-2 text-card-foreground";
const BLOCK_TEXT_CLASS = "whitespace-pre-wrap break-words text-sm";
const BLOCK_LABEL_CLASS = "text-xs font-medium text-muted-foreground";

// One block, drawn. `button` is a `<span>`: a mockup's control-shaped label is a picture of a button, and a real `<button>`
// here would be a control the Task child invented and this workspace then made operable.
function Block({ block }: { block: PreviewBlock }) {
  switch (block.kind) {
    case "heading":
      return <p className="whitespace-pre-wrap break-words text-sm font-semibold">{block.text}</p>;
    case "text":
      return <p className={BLOCK_TEXT_CLASS}>{block.text}</p>;
    case "panel":
      return (
        <div className="flex flex-col gap-1 rounded-md border border-border bg-muted/40 px-2 py-1.5">
          {block.title ? <p className={BLOCK_LABEL_CLASS}>{block.title}</p> : null}
          <p className={BLOCK_TEXT_CLASS}>{block.text}</p>
        </div>
      );
    case "list":
      return (
        <ul className="flex list-disc flex-col gap-0.5 pl-5">
          {block.items.map((item, index) => (
            <li className={BLOCK_TEXT_CLASS} key={`${index}-${item}`}>
              {item}
            </li>
          ))}
        </ul>
      );
    case "button":
      return (
        <span className="inline-flex w-fit items-center rounded-md border border-border bg-secondary px-2 py-1 text-xs font-medium text-secondary-foreground">
          {block.label}
        </span>
      );
    default:
      return <hr className="border-border" />;
  }
}

function Frame({ frame, index }: { frame: PreviewFrame; index: number }) {
  return (
    // The frame is one group with its label as the accessible name; the blocks inside are plain text, so a reader hears the
    // layout in the order it is drawn.
    <div aria-label={`Frame ${index + 1}: ${frame.label}`} className={`flex flex-col gap-2 ${PANEL_CLASS}`} role="group">
      {frame.blocks.length === 0 ? (
        <p className="text-xs text-muted-foreground">This frame is empty.</p>
      ) : (
        frame.blocks.map((block, at) => <Block block={block} key={`${at}-${block.kind}`} />)
      )}
    </div>
  );
}

function PreviewFigure({ preview }: { preview: Preview }) {
  const captionId = useId();
  const groupId = useId();
  const [selected, setSelected] = useState(0);
  const index = preview.frames[selected] === undefined ? 0 : selected;
  const frame = preview.frames[index];
  const frames = preview.frames.length;
  return (
    <figure aria-labelledby={captionId} className="flex flex-col gap-2">
      <figcaption className="flex flex-col gap-0.5" id={captionId}>
        <span className="text-xs font-semibold">{preview.title ?? "Static preview"}</span>
        <span className="text-xs text-muted-foreground">
          A static layout the Task drew: text only, with {frameCountLabel(frames)} and nothing interactive to press, follow
          or load.{preview.caption ? ` ${preview.caption}` : ""}
        </span>
      </figcaption>
      {frames > 1 ? (
        <fieldset aria-describedby={captionId} className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <legend className="mb-1 text-xs font-medium text-muted-foreground">Frame</legend>
          {preview.frames.map((each, at) => (
            <label className="flex items-center gap-1.5 text-xs" key={`${at}-${each.label}`}>
              <input
                checked={at === index}
                className="size-3.5 accent-current"
                name={groupId}
                onChange={() => setSelected(at)}
                type="radio"
                value={at}
              />
              {each.label}
            </label>
          ))}
        </fieldset>
      ) : null}
      <Frame frame={frame} index={index} />
    </figure>
  );
}

type LoadState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "failed"; message: string }
  | { status: "ready"; preview: Preview };

// An expandable preview for one Task Inbox item. `summary` is the card's own reference; without one there is nothing to
// open, and the item's plain prompt is the whole item - which is also what an older pod's row, and every item written
// before this feature, looks like.
export function MockupPreview({ taskId, itemId, summary }: { taskId: string; itemId: string; summary: PreviewSummary }) {
  const [state, setState] = useState<LoadState>({ status: "idle" });
  // State is for rendering; the guards a handler reads are refs, so two quick opens cannot start two reads and the native
  // listener never reads a stale closure. A failure is not retried on its own: the next open re-reads it, because a preview
  // is a replay-safe read and retrying it says nothing about a response the owner may already have given.
  const reading = useRef(false);
  const status = useRef<LoadState["status"]>("idle");

  const load = useCallback(async () => {
    const path = previewPath(taskId, itemId);
    if (!path || reading.current) return;
    reading.current = true;
    status.current = "loading";
    setState({ status: "loading" });
    try {
      const payload = await workspaceRequest<{ preview?: unknown }>(path);
      status.current = "ready";
      setState({ status: "ready", preview: parsePreview((payload as { preview?: unknown }).preview) });
    } catch (error) {
      status.current = "failed";
      setState({
        status: "failed",
        message: isSignInExpired(error) ? SIGN_IN_EXPIRED : `${failure(error)} The item’s text above is the whole item.`,
      });
    } finally {
      reading.current = false;
    }
  }, [taskId, itemId]);

  // The disclosure's own event, attached to the element as soon as it is committed: `<details>` is the control, so opening
  // it is what asks for the preview, by mouse, Enter or Space alike, with no extra button and no synthetic click path to
  // keep in step. A callback ref rather than an effect, because the listener has to exist before the owner can open the
  // disclosure - an effect would leave a window in which the first open does nothing.
  const detach = useRef<(() => void) | null>(null);
  const attach = useCallback((node: HTMLDetailsElement | null) => {
    detach.current?.();
    detach.current = null;
    if (!node) return;
    const onToggle = () => {
      if (node.open && (status.current === "idle" || status.current === "failed")) void load();
    };
    node.addEventListener("toggle", onToggle);
    detach.current = () => node.removeEventListener("toggle", onToggle);
  }, [load]);

  return (
    <details
      className="rounded-md border border-border bg-muted/30"
      data-preview-frames={summary.frames}
      data-preview-state={state.status}
      ref={attach}
    >
      <summary className="cursor-pointer px-2 py-1.5 text-xs outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50">
        <span className="flex flex-wrap items-baseline gap-x-2">
          <span className="font-medium">Preview</span>
          <span className="text-muted-foreground">
            {frameCountLabel(summary.frames)}
            {summary.title ? ` · ${summary.title}` : ""}
          </span>
        </span>
      </summary>
      <div className="border-t border-border px-2 py-2">
        {state.status === "loading" ? (
          <p className="text-xs text-muted-foreground" role="status">
            Loading preview…
          </p>
        ) : null}
        {state.status === "failed" ? (
          <p className="text-xs text-muted-foreground" role="status">
            {state.message}
          </p>
        ) : null}
        {state.status === "ready" ? <PreviewFigure preview={state.preview} /> : null}
      </div>
    </details>
  );
}
