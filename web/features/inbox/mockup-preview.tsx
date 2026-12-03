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

import { useCallback, useEffect, useId, useRef, useState } from "react";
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

const IDLE: LoadState = { status: "idle" };

// An expandable preview for one Task Inbox item. `summary` is the card's own reference; without one there is nothing to
// open, and the item's plain prompt is the whole item - which is also what an older pod's row, and every item written
// before this feature, looks like.
//
// A payload belongs to the pair of ids it was read for, never to the position in the tree this component happens to hold.
// The same Task opens a new item when the owner answers the old one, and a Task can be left for another and returned to;
// a component instance that kept its state would draw the previous item's picture under the new item's reference, and a
// slow answer for the old item could land after the switch. So the state records the identity it belongs to (`taskId` and
// `itemId`) and is ignored the moment that identity differs, a read for another item is aborted and its answer dropped
// even if it arrives, and every call site also keys the component by the same pair - defence in depth, in that order.
export function MockupPreview({ taskId, itemId, summary }: { taskId: string; itemId: string; summary: PreviewSummary }) {
  const identity = `${taskId}:${itemId}`;
  const [loaded, setLoaded] = useState<{ for: string; state: LoadState }>({ for: identity, state: IDLE });
  // What is drawn is the state of *this* item; anything else is the same as nothing read yet, so a switch never flashes the
  // previous picture and never offers an old one as if it were this item's.
  const state = loaded.for === identity ? loaded.state : IDLE;
  // State is for rendering; the guards a handler reads are refs, so two quick opens cannot start two reads and the native
  // listener never reads a stale closure. A failure is not retried on its own: the next open re-reads it, because a preview
  // is a replay-safe read and retrying it says nothing about a response the owner may already have given. The ref records
  // the item its status belongs to, so a status left from a previous item can never be mistaken for this one's.
  const shown = useRef<{ for: string; status: LoadState["status"] }>({ for: identity, status: "idle" });
  const statusOf = useCallback(
    () => (shown.current.for === identity ? shown.current.status : "idle"),
    [identity]
  );
  // The read in flight, and the item it was started for. One at a time, and never one whose item is no longer shown.
  const read = useRef<{ for: string; controller: AbortController } | null>(null);
  const node = useRef<HTMLDetailsElement | null>(null);

  const load = useCallback(async () => {
    // One read per item at a time, and no second read of a payload already on screen: closing and reopening is a view of the
    // same item, not a reason to ask again.
    if (read.current?.for === identity || statusOf() === "ready") return;
    const path = previewPath(taskId, itemId);
    if (!path) return;
    // Another item's read is obsolete the moment this one starts; stopping it is what makes even a delayed answer moot.
    read.current?.controller.abort();
    const controller = new AbortController();
    read.current = { for: identity, controller };
    shown.current = { for: identity, status: "loading" };
    setLoaded({ for: identity, state: { status: "loading" } });
    try {
      const payload = await workspaceRequest<{ preview?: unknown }>(path, { signal: controller.signal });
      // `read.current` is this read only while this item is still the one on screen: a read for a previous item that
      // resolved late is dropped here instead of being drawn under the item that replaced it.
      if (read.current?.controller !== controller) return;
      read.current = null;
      const preview = parsePreview((payload as { preview?: unknown }).preview);
      shown.current = { for: identity, status: "ready" };
      setLoaded({ for: identity, state: { status: "ready", preview } });
    } catch (error) {
      if (read.current?.controller !== controller) return;
      read.current = null;
      shown.current = { for: identity, status: "failed" };
      setLoaded({
        for: identity,
        state: {
          status: "failed",
          message: isSignInExpired(error) ? SIGN_IN_EXPIRED : `${failure(error)} The item’s text above is the whole item.`,
        },
      });
    }
  }, [identity, taskId, itemId, statusOf]);

  // Leaving an item - a switch of item or Task, or unmounting - cancels its read, so an abandoned payload is not even
  // downloaded. The guard in `load` is what makes the answer irrelevant; this is what makes it stop.
  useEffect(() => () => {
    const current = read.current;
    if (!current) return;
    current.controller.abort();
    read.current = null;
  }, [identity]);

  // A disclosure that is already open when the identity changes (a call site that reuses this element instead of keying it)
  // is still the owner asking for *this* item's preview, so the open state is re-checked rather than left blank. Nothing is
  // read while the disclosure is closed, and a failed read is only retried by opening it again.
  useEffect(() => {
    if (node.current?.open && statusOf() === "idle") void load();
  }, [identity, state.status, load, statusOf]);

  // The disclosure's own event, attached to the element as soon as it is committed: `<details>` is the control, so opening
  // it is what asks for the preview, by mouse, Enter or Space alike, with no extra button and no synthetic click path to
  // keep in step. A callback ref rather than an effect, because the listener has to exist before the owner can open the
  // disclosure - an effect would leave a window in which the first open does nothing.
  const detach = useRef<(() => void) | null>(null);
  const attach = useCallback((element: HTMLDetailsElement | null) => {
    detach.current?.();
    detach.current = null;
    node.current = element;
    if (!element) return;
    const onToggle = () => {
      if (element.open && (statusOf() === "idle" || statusOf() === "failed")) void load();
    };
    element.addEventListener("toggle", onToggle);
    detach.current = () => element.removeEventListener("toggle", onToggle);
  }, [load, statusOf]);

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
