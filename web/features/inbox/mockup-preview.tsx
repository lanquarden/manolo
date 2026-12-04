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
// disclosure, from the owner-scoped route, so an Inbox list or a Task detail never carries preview bytes - and it is drawn
// only while the disclosure is open. A `<details>` keeps its closed children in the document, so a payload that arrives
// after the owner closed it waits as state: no stage, no picture and no diagram renderer is mounted for a preview that is
// not on screen, and reopening draws the same payload without reading it again.
//
// Disclosure, frame choice and reading order are the browser's own: `<details>`/`<summary>` for the open control, a native
// radio group for the frames (arrow keys move between them), and a `<figcaption>` that says what the picture is in words -
// the text alternative is the caption plus the blocks' own text, never an image description of something invisible.

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { enhanceMermaid } from "@/features/chat/mermaid";
import { failure } from "@/features/tasks/failure";
import {
  frameCountLabel,
  imageRoleLabel,
  parsePreview,
  previewAssetPath,
  previewPath,
  stageSelector,
  type Preview,
  type PreviewBlock,
  type PreviewFrame,
  type PreviewImage,
  type PreviewImageRole,
  type PreviewSummary,
} from "@/features/inbox/preview-model";
import { isSignInExpired, SIGN_IN_EXPIRED, workspaceRequest } from "@/lib/workspace-api";

const PANEL_CLASS = "rounded-md border border-border bg-card px-2 py-2 text-card-foreground";
const BLOCK_TEXT_CLASS = "whitespace-pre-wrap break-words text-sm";
const BLOCK_LABEL_CLASS = "text-xs font-medium text-muted-foreground";
// The drawing and its source disclosure are the renderer's nodes, so their styles are descendant utilities on the host
// this component owns - the same rules Chat's Markdown wrapper applies, and the ones the source fence gets when the
// renderer is unavailable, refuses the source or never arrives.
const MERMAID_HOST_CLASS = [
  "flex flex-col gap-1.5",
  "[&_.md-diagram]:my-0 [&_.md-diagram]:grid [&_.md-diagram]:gap-1.5",
  "[&_.md-diagram_svg]:block [&_.md-diagram_svg]:h-auto [&_.md-diagram_svg]:max-w-full [&_.md-diagram_svg]:rounded-md",
  "[&_.md-diagram_svg]:border [&_.md-diagram_svg]:border-border [&_.md-diagram_svg]:[background:var(--pele-bg)]",
  "[&_.md-diagram-source_summary]:cursor-pointer [&_.md-diagram-source_summary]:text-xs",
  "[&_.md-diagram-source_summary]:text-muted-foreground",
  "[&_pre]:my-0 [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:border [&_pre]:border-border [&_pre]:bg-muted/40",
  "[&_pre]:px-2 [&_pre]:py-1.5 [&_pre]:text-xs",
].join(" ");

// A diagram, drawn in a subtree React does not reconcile.
//
// `enhanceMermaid` *replaces* the source fence with a sanitized SVG and a source disclosure, so a fence React also owned
// would be a tree React's record no longer matches: on the next stage React updates or removes nodes that are no longer
// where it left them, and the previous stage's drawing stays on screen. So React renders this host **empty** and owns only
// the host element; the fence, the drawing and the disclosure are the renderer's. The component is keyed by stage and
// source where it is used, so a different diagram gets a different element, and cleanup aborts an upgrade whose stage has
// gone and clears whatever it inserted.
function Mermaid({ block }: { block: Extract<PreviewBlock, { kind: "mermaid" }> }) {
  const host = useRef<HTMLDivElement | null>(null);
  const source = block.source;
  useEffect(() => {
    const element = host.current;
    if (!element) return undefined;
    const controller = new AbortController();
    // The fence is built here, in the renderer's own subtree - exactly the `pre > code.language-mermaid` a Chat answer
    // emits - and never as a React child. If the renderer is unavailable, fails or refuses the source, this fence is what
    // stays on screen, so the reader still has the whole diagram as text.
    const pre = element.ownerDocument.createElement("pre");
    const code = element.ownerDocument.createElement("code");
    code.className = "language-mermaid";
    code.textContent = source;
    pre.append(code);
    element.replaceChildren(pre);
    void enhanceMermaid(element, controller.signal);
    return () => {
      controller.abort();
      element.replaceChildren();
    };
  }, [source]);
  return (
    <div aria-label={block.title ?? "Diagram"} className="flex flex-col gap-1" role="group">
      {block.title ? <p className={BLOCK_LABEL_CLASS}>{block.title}</p> : null}
      <div className={MERMAID_HOST_CLASS} data-mermaid-host="" ref={host} />
    </div>
  );
}

// One block, drawn. `button` is a `<span>`: a mockup's control-shaped label is a picture of a button, and a real `<button>`
// here would be a control the Task child invented and this workspace then made operable.
function Block({ block, stage }: { block: PreviewBlock; stage: number }) {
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
    case "mermaid":
      // A diagram is drawn by the workspace's own bounded renderer in its own subtree (`Mermaid`), keyed by this stage and
      // this source, so two adjacent stages cannot share one drawing or keep the previous one.
      return <Mermaid block={block} key={`${stage}:${block.source}`} />;
    default:
      return <hr className="border-border" />;
  }
}

// One side of a stage's labelled pair. The picture is requested by the browser when this element is committed - which is
// when its stage is the one drawn - from the owner-scoped route, and it is the only kind of request an opened preview can
// make. A read that fails (another owner's id, an item that is gone, a picture the pod refused) leaves the stage's text
// intact and says so in words; nothing here invents a shape or swaps in a remote image.
//
// A failure belongs to the picture that failed, not to this position in the tree. The state records *which asset* failed,
// and every call site keys this component by the stage and the asset, so the healthy stage after a broken one - or the same
// stage revisited, or a picture whose error arrives after the reader moved on - draws its picture instead of inheriting a
// failure that was never its own.
function StageImage({ taskId, itemId, role, image }: { taskId: string; itemId: string; role: PreviewImageRole; image: PreviewImage }) {
  const [failedFor, setFailedFor] = useState<string | null>(null);
  const src = previewAssetPath(taskId, itemId, image.asset);
  const label = imageRoleLabel(role, image);
  const failed = src !== undefined && failedFor === image.asset;
  return (
    <figure className="flex min-w-0 flex-col gap-1" data-preview-image={role}>
      <figcaption className={BLOCK_LABEL_CLASS}>{label}</figcaption>
      {src && !failed ? (
        /* eslint-disable-next-line @next/next/no-img-element -- one owner-scoped, no-store capture from this origin; the
           Next image optimizer needs a server the static export and the relay do not provide. */
        <img
          alt={image.alt}
          className="w-full rounded-md border border-border bg-muted/40"
          decoding="async"
          loading="lazy"
          onError={() => setFailedFor(image.asset)}
          src={src}
        />
      ) : (
        <p className="rounded-md border border-border bg-muted/40 px-2 py-1.5 text-xs text-muted-foreground">
          This picture could not be loaded. The stage’s text above is the whole stage.
        </p>
      )}
    </figure>
  );
}

// A stage's before/after pair: side by side when there is room for two readable columns, stacked when there is not. The
// layout is the workspace's own and depends on the viewport only; nothing in the payload can choose it.
function StageImages({ taskId, itemId, images, stage }: {
  taskId: string;
  itemId: string;
  images: Record<PreviewImageRole, PreviewImage>;
  stage: number;
}) {
  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      {/* Keyed by the stage and the picture's own id: a new stage is a new pair, never the previous pair with a new source. */}
      <StageImage image={images.before} itemId={itemId} key={`${stage}:before:${images.before.asset}`} role="before" taskId={taskId} />
      <StageImage image={images.after} itemId={itemId} key={`${stage}:after:${images.after.asset}`} role="after" taskId={taskId} />
    </div>
  );
}

function Frame({ frame, index, taskId, itemId }: { frame: PreviewFrame; index: number; taskId: string; itemId: string }) {
  return (
    // The frame is one group with its label as the accessible name; the blocks inside are plain text, so a reader hears the
    // layout in the order it is drawn.
    <div aria-label={`Frame ${index + 1}: ${frame.label}`} className={`flex flex-col gap-2 ${PANEL_CLASS}`} role="group">
      {frame.images ? <StageImages images={frame.images} itemId={itemId} key={`stage-${index}`} stage={index} taskId={taskId} /> : null}
      {frame.blocks.length === 0 && !frame.images ? (
        <p className="text-xs text-muted-foreground">This frame is empty.</p>
      ) : (
        // The stage is part of every block's key: a block, its picture and its diagram belong to the stage they were drawn
        // for, so nothing a previous stage left behind can be reconciled as this stage's.
        frame.blocks.map((block, at) => <Block block={block} key={`${index}-${at}-${block.kind}`} stage={index} />)
      )}
    </div>
  );
}

// The stage the reader chose is the caller's, not this figure's: the figure is drawn only while the disclosure is open, so a
// selection that lived here would be thrown away by closing and reopening the same preview. `onSelect` reports the chosen
// stage and the caller hands it back.
function PreviewFigure({ preview, taskId, itemId, selected, onSelect }: {
  preview: Preview;
  taskId: string;
  itemId: string;
  selected: number;
  onSelect: (stage: number) => void;
}) {
  const captionId = useId();
  const groupId = useId();
  const index = preview.frames[selected] === undefined ? 0 : selected;
  const frame = preview.frames[index];
  const frames = preview.frames.length;
  return (
    // A picture can be loaded by this component and nothing else: every block is text, and the only request an opened
    // preview makes is the stage's own pictures from this origin. The reference is the pair of ids the card was rendered
    // for, so a payload cannot name another item's picture.
    <figure aria-labelledby={captionId} className="flex flex-col gap-2">
      <figcaption className="flex flex-col gap-0.5" id={captionId}>
        <span className="text-xs font-semibold">{preview.title ?? "Static preview"}</span>
        <span className="text-xs text-muted-foreground">
          A static layout the Task drew: text{frame.images ? " and screenshots" : ""}, with {frameCountLabel(frames)} and
          nothing interactive to press, follow or load.{preview.caption ? ` ${preview.caption}` : ""}
        </span>
      </figcaption>
      {frames > 1 ? (
        stageSelector(frames) === "radio" ? (
          <fieldset aria-describedby={captionId} className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <legend className="mb-1 text-xs font-medium text-muted-foreground">Frame</legend>
            {preview.frames.map((each, at) => (
              <label className="flex items-center gap-1.5 text-xs" key={`${at}-${each.label}`}>
                <input
                  checked={at === index}
                  className="size-3.5 accent-current"
                  name={groupId}
                  onChange={() => onSelect(at)}
                  type="radio"
                  value={at}
                />
                {each.label}
              </label>
            ))}
          </fieldset>
        ) : (
          // Sixteen stages do not fit a radio row: the same trusted control, drawn as a labelled native select. Arrow keys
          // move between its options, exactly as they move between radios.
          <p className="flex flex-col gap-1">
            <label className="text-xs font-medium text-muted-foreground" htmlFor={`${groupId}-stage`}>
              Stage
            </label>
            <select
              aria-describedby={captionId}
              className="w-fit rounded-md border border-border bg-card px-2 py-1 text-xs"
              id={`${groupId}-stage`}
              onChange={event => onSelect(Number(event.target.value))}
              value={index}
            >
              {preview.frames.map((each, at) => (
                <option key={`${at}-${each.label}`} value={at}>
                  {at + 1}. {each.label}
                </option>
              ))}
            </select>
          </p>
        )
      ) : null}
      {/* The stage is the frame: a new stage is a new subtree, never the previous one redrawn with new content. */}
      <Frame frame={frame} index={index} itemId={itemId} key={index} taskId={taskId} />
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
  // Whether the disclosure is open *now*. A `<details>` keeps its closed children in the document, so drawing a payload that
  // arrives while it is closed would mount the stage's picture and its diagram - and request the renderer - for a preview
  // nobody has on screen. The payload is kept (it is the item's own read, already made) but the figure is drawn only while
  // the owner has the disclosure open; reopening draws the same payload without reading it again.
  const [open, setOpen] = useState(false);
  // The stage the reader chose, kept beside the payload and for the same identity: it survives closing and reopening, and a
  // different item starts at its first stage.
  const [chosen, setChosen] = useState<{ for: string; stage: number }>({ for: identity, stage: 0 });
  const stage = chosen.for === identity ? chosen.stage : 0;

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
    // Every open and close, from the element itself, so what is drawn follows the disclosure the owner is looking at and
    // never the read that happened to finish while it was shut.
    const sync = () => setOpen(element.open);
    const onToggle = () => {
      sync();
      if (element.open && (statusOf() === "idle" || statusOf() === "failed")) void load();
    };
    element.addEventListener("toggle", onToggle);
    // A disclosure that is already open when this element is committed (a call site reusing the element) is open before any
    // toggle this listener would see.
    sync();
    detach.current = () => element.removeEventListener("toggle", onToggle);
  }, [load, statusOf]);

  return (
    <details
      className="rounded-md border border-border bg-muted/30"
      data-preview-frames={summary.frames}
      data-preview-images={summary.images ?? 0}
      data-preview-state={state.status}
      ref={attach}
    >
      <summary className="cursor-pointer px-2 py-1.5 text-xs outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50">
        <span className="flex flex-wrap items-baseline gap-x-2">
          <span className="font-medium">Preview</span>
          <span className="text-muted-foreground">
            {frameCountLabel(summary.frames)}
            {summary.images ? ` · ${summary.images === 1 ? "1 before/after pair" : `${summary.images} before/after pairs`}` : ""}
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
        {/* A payload that arrived while the disclosure was shut waits here rather than being drawn: the stage, its pictures
            and its diagram are mounted only while the owner has the preview open. */}
        {state.status === "ready" && open ? (
          <PreviewFigure
            itemId={itemId}
            onSelect={next => setChosen({ for: identity, stage: next })}
            preview={state.preview}
            selected={stage}
            taskId={taskId}
          />
        ) : null}
      </div>
    </details>
  );
}
