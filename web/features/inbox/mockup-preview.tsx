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
// A text block also carries one inert `data-review-block` id, so the report review outside the figure can quote the words a
// person selected there. It is the only attribute the review adds, it is a position in the payload rather than anything the
// Task wrote, and it makes nothing operable: the review's own controls are drawn outside the figure.
//
// The reference a card carries is only `{ version, frames, title? }`. The payload is read when the owner opens the
// disclosure, from the owner-scoped read, so an Inbox list or a Task detail never carries preview bytes - and it is drawn
// only while the disclosure is open. A `<details>` keeps its closed children in the document, so a payload that arrives
// after the owner closed it waits as state: no stage, no picture and no diagram renderer is mounted for a preview that is
// not on screen, and reopening draws the same payload without reading it again.
//
// Both optional additions travel the same way: the payload and one picture of it are read under
// `/api/agent-workspace/v1/…` - the delegated prefix a relay forwards without knowing its routes - as bounded JSON. The
// picture is a base64 envelope decoded to pixels on a canvas (`preview-image.ts`), because the workspace's own CSP
// (`img-src 'self'`) forbids a `blob:` or `data:` image and the relay that sets it is not part of a workspace update. The
// diagram is bounded source text drawn by the workspace's own Mermaid renderer from the pinned `/vendor/pele.js`, exactly
// as Chat draws one.
//
// Disclosure, frame choice and reading order are the browser's own: `<details>`/`<summary>` for the open control, a native
// radio group for the frames (arrow keys move between them), and a `<figcaption>` that says what the picture is in words -
// the text alternative is the caption plus the blocks' own text, never an image description of something invisible.

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { enhanceMermaid } from "@/features/chat/mermaid";
import { failure } from "@/features/tasks/failure";
import { decodePreviewAsset, parsePreviewAsset } from "@/features/inbox/preview-image";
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
// What a stage says when one of its pictures cannot be read or decoded. The stage's text is always drawn, so the sentence
// points at it rather than leaving a hole where a picture would have been.
const PICTURE_FAILED = "This picture could not be loaded. The stage’s text above is the whole stage.";
// The payload read is the item's own, but an answer this build cannot parse is not drawn and not left loading: the stage is
// replaced by this sentence, the item's text above stays, and reopening asks the pod again.
const PREVIEW_UNREADABLE = "This preview could not be read. The item’s text above is the whole item.";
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
//
// A text block also carries one inert `data-review-block` id naming the place it was drawn for - frame and position in the
// payload, never anything the Task wrote - so the report review outside this figure can quote the characters a person
// selected. Nothing here reads it, nothing here is focusable, and no control is added: the quoting buttons are the
// review's own and live outside the figure.
function Block({ block, stage, index }: { block: PreviewBlock; stage: number; index: number }) {
  const reviewBlock = `preview:${stage}:${index}`;
  switch (block.kind) {
    case "heading":
      return (
        <p className="whitespace-pre-wrap break-words text-sm font-semibold" data-review-block={reviewBlock}>
          {block.text}
        </p>
      );
    case "text":
      return (
        <p className={BLOCK_TEXT_CLASS} data-review-block={reviewBlock}>
          {block.text}
        </p>
      );
    case "panel":
      return (
        <div className="flex flex-col gap-1 rounded-md border border-border bg-muted/40 px-2 py-1.5">
          {block.title ? <p className={BLOCK_LABEL_CLASS}>{block.title}</p> : null}
          <p className={BLOCK_TEXT_CLASS} data-review-block={reviewBlock}>
            {block.text}
          </p>
        </div>
      );
    case "list":
      return (
        <ul className="flex list-disc flex-col gap-0.5 pl-5">
          {block.items.map((item, at) => (
            <li className={BLOCK_TEXT_CLASS} data-review-block={`${reviewBlock}:${at}`} key={`${at}-${item}`}>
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
// when its stage is the one drawn - from the owner-scoped read, and it is the only kind of request an opened preview can
// make. A read that fails (another owner's id, an item that is gone, a picture the pod refused) leaves the stage's text
// intact and says so in words; nothing here invents a shape or swaps in a remote image.
//
// The picture arrives as the bounded base64 envelope the delegated prefix carries (`preview-image.ts`), and it is drawn on
// a canvas this component owns. That is not a style choice: the workspace is served under `default-src 'none'; img-src
// 'self'`, which forbids a `blob:` or `data:` image URL, and the relay that sets that policy is not part of a UI update - so
// relaxing it is neither possible here nor wanted. Decoding to pixels needs no URL and no CSP exception: `createImageBitmap`
// over the validated bytes, a `drawImage`, and the browser has drawn the picture this origin already served as JSON. The
// canvas is the picture element: it carries the alt text as its accessible name, and it can load, navigate and run nothing.
//
// A failure belongs to the picture that failed, not to this position in the tree. The state records *which asset* it
// belongs to, and every call site keys this component by the stage and the asset, so the healthy stage after a broken one -
// or the same stage revisited, or a picture whose error arrives after the reader moved on - draws its picture instead of
// inheriting a failure that was never its own.
type PictureState =
  | { for: string; status: "loading" }
  | { for: string; status: "ready" }
  | { for: string; status: "failed"; message: string };

function StageImage({ taskId, itemId, role, image }: { taskId: string; itemId: string; role: PreviewImageRole; image: PreviewImage }) {
  const src = previewAssetPath(taskId, itemId, image.asset);
  const label = imageRoleLabel(role, image);
  // The read, the decode and the drawing are one effect, and its cleanup is what makes them the stage's own: an effect that
  // is torn down - a new stage, a new pair, a closed disclosure, an unmount - aborts a request in flight and closes a bitmap
  // it decoded, so nothing is left to draw into an element that is gone.
  const [state, setState] = useState<PictureState>({ for: image.asset, status: "loading" });
  // What this picture's state *is*: a read for this asset, or - the moment the ids stop naming a path this build can
  // build - a failure, without waiting for an effect to say so.
  const current: PictureState = src === undefined
    ? { for: image.asset, status: "failed", message: PICTURE_FAILED }
    : state.for === image.asset ? state : { for: image.asset, status: "loading" };
  const canvas = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    if (!src) return undefined;
    const controller = new AbortController();
    let live = true;
    // The one decoded bitmap this stage can hold, and the only place it is closed. An abort does not cancel a
    // `createImageBitmap` already decoding, so the teardown can run before there is anything to close and the decode can
    // still resolve afterwards: closing from the teardown alone would leak exactly that bitmap. Every path that ends with
    // a bitmap - drawn, refused, or arriving after the stage has gone - calls `release`, and it drops the bitmap as it
    // closes it, so each one is closed exactly once and a late decode is still closed on the way out.
    let bitmap: ImageBitmap | undefined;
    const release = () => {
      if (!bitmap) return;
      bitmap.close();
      bitmap = undefined;
    };
    void (async () => {
      try {
        const payload = await workspaceRequest<{ asset?: unknown }>(src, { signal: controller.signal });
        if (!live) return;
        const asset = parsePreviewAsset(payload.asset);
        const bytes = decodePreviewAsset(asset);
        bitmap = await createImageBitmap(new Blob([bytes], { type: asset.mime }));
        // The stage this decode belongs to may have been torn down while it decoded: the bitmap is closed, never drawn, and
        // its answer never becomes state on a component that is gone.
        if (!live) {
          release();
          return;
        }
        // The dimensions the pod read from the header are a claim until the decoder agrees: a picture whose pixels are not
        // the size the envelope declared is not drawn.
        if (bitmap.width !== asset.width || bitmap.height !== asset.height) throw new Error("Unexpected preview image: size");
        const target = canvas.current;
        const context = target?.getContext("2d");
        if (!target || !context) throw new Error("Unexpected preview image: no surface");
        target.width = bitmap.width;
        target.height = bitmap.height;
        context.drawImage(bitmap, 0, 0);
        release();
        setState({ for: image.asset, status: "ready" });
      } catch (error) {
        // Whatever failed - the read, the envelope, the decode, the size check or the drawing surface - the bytes that did
        // decode are closed exactly once, and only a stage that is still on screen hears about the failure.
        release();
        if (!live) return;
        setState({
          for: image.asset,
          status: "failed",
          message: isSignInExpired(error) ? SIGN_IN_EXPIRED : PICTURE_FAILED,
        });
      }
    })();
    return () => {
      live = false;
      controller.abort();
      release();
    };
  }, [image.asset, src]);

  return (
    <figure className="flex min-w-0 flex-col gap-1" data-preview-image={role}>
      <figcaption className={BLOCK_LABEL_CLASS}>{label}</figcaption>
      {/* The canvas is always the element that would hold the picture, and it is hidden until one is drawn, so the ref the
          decode writes into exists before the answer arrives. `role="img"` with the alt text as its accessible name is what
          the picture is to a reader who cannot see it. */}
      <canvas
        aria-label={image.alt}
        className="w-full rounded-md border border-border bg-muted/40"
        data-preview-picture={role}
        hidden={current.status !== "ready"}
        ref={canvas}
        role="img"
      />
      {current.status === "failed" ? (
        <p className="rounded-md border border-border bg-muted/40 px-2 py-1.5 text-xs text-muted-foreground">
          {current.message}
        </p>
      ) : null}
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
        frame.blocks.map((block, at) => <Block block={block} index={at} key={`${index}-${at}-${block.kind}`} stage={index} />)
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
//
// `active` is the enclosing card's own disclosure: an Inbox card keeps this whole subtree in the document when it is
// closed, so an open preview inside it would otherwise keep its stage drawn - the pictures fetched and decoded, the diagram
// mounted - behind a card nobody has on screen. The preview's own open state and its payload are kept, so reopening the
// card reveals the same preview again, at the stage the reader chose, without reading the payload a second time; what the
// card's close stops is the drawing and the picture and renderer work behind it.
export function MockupPreview({ taskId, itemId, summary, active = true }: {
  taskId: string;
  itemId: string;
  summary: PreviewSummary;
  active?: boolean;
}) {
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
  // the owner has the disclosure open *and* the card around it is open; reopening draws the same payload without reading it
  // again.
  const [open, setOpen] = useState(false);
  // The stage, its pictures and its diagram are on screen only when the disclosure is open inside an open card. The payload
  // and the chosen stage outlive a card close, so reveal-again is a redraw and not a second read.
  const drawing = active && open;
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
      // The read is cleared only once its answer has *parsed*. Clearing it first put a parse failure beyond the catch's
      // reach - the guard below could no longer recognise the read it came from - so a payload this build refuses left the
      // disclosure on "Loading preview…" for ever, with no failure to word and no way to ask again. A payload that does not
      // parse is a failure with its own wording, and it is retried by reopening, exactly like a read that failed.
      let preview: Preview;
      try {
        preview = parsePreview((payload as { preview?: unknown }).preview);
      } catch {
        read.current = null;
        shown.current = { for: identity, status: "failed" };
        setLoaded({ for: identity, state: { status: "failed", message: PREVIEW_UNREADABLE } });
        return;
      }
      read.current = null;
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
    if (active && node.current?.open && statusOf() === "idle") void load();
  }, [identity, state.status, active, load, statusOf]);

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
      // A card that is closed cannot be toggled by the owner, and a toggle replayed as it closes is not a reason to start a
      // read nobody would see: only an open card asks for its preview's payload.
      if (active && element.open && (statusOf() === "idle" || statusOf() === "failed")) void load();
    };
    element.addEventListener("toggle", onToggle);
    // A disclosure that is already open when this element is committed (a call site reusing the element) is open before any
    // toggle this listener would see.
    sync();
    detach.current = () => element.removeEventListener("toggle", onToggle);
  }, [active, load, statusOf]);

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
        {/* A payload that arrived while the disclosure or its card was shut waits here rather than being drawn: the stage,
            its pictures and its diagram are mounted only while the owner has the preview open inside an open card. */}
        {state.status === "ready" && drawing ? (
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
