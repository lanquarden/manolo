"use client";

// An Inbox item's body: the lazy read of it, and the inert way it is drawn.
//
// The body is a read of its own (`GET …/inbox/{taskId}/body?item={itemId}`), made only while the surface showing the item is
// on screen: an Inbox card that is closed and a Task detail that is gone both cost nothing. A payload belongs to the pair of
// ids it was read for, never to the position in the tree this hook happens to hold, so a slow answer for the item the owner
// just left is dropped instead of being drawn under the next one. Closing a card aborts a read in flight and unmounts the
// drawing, which aborts the pictures too.
//
// What is drawn is the pinned markdown-it in its Inert Inbox profile (`features/chat/markdown.ts`): raw HTML is characters,
// a link is its label with no destination, an image is a placeholder this build fills only for an id the payload named, and
// a fenced `mermaid` block is drawn by the workspace's own allowlisted renderer, exactly as Chat draws one. Every block
// carries an inert `data-review-block` id so the report review outside it can quote a selected passage, a whole picture or a
// whole diagram; nothing in the body is focusable or operable.
//
// An item written before bodies existed has none. That is stated in bounded words - the item's title is the whole item - and
// never drawn as a blank, and the response form below it is untouched. A body that cannot be read, or one this build
// refuses, is the same kind of statement.

import { useEffect, useMemo, useRef, useState } from "react";
import {
  existingInboxMarkdownEngine,
  inboxDiagramId,
  inboxPictureId,
  loadInboxMarkdownEngine,
  type InboxMarkdownBlock,
  type InboxMarkdownEngine,
  type InboxMarkdownRender,
} from "@/features/chat/markdown";
import { enhanceMermaid } from "@/features/chat/mermaid";
import { bodyPath, parseInboxBody, type InboxBody } from "@/features/inbox/body-model";
import { paintInboxPictures } from "@/features/inbox/body-pictures";
import { failure, requestStatus } from "@/features/tasks/failure";
import { isSignInExpired, SIGN_IN_EXPIRED, workspaceRequest } from "@/lib/workspace-api";

// What the two surfaces say while a body is being read, when the item has none, and when it cannot be read. Each sentence
// points back at the title, which is the whole item either way, and none of them repeats anything the pod said.
export const BODY_LOADING = "Loading the item’s formatted text…";
export const BODY_MISSING =
  "This item has no body; its title is the whole item. You can still respond below.";
export const BODY_UNREADABLE = "This item’s formatted text could not be read. Its title is the whole item.";

// The Markdown wrapper's own styles. They are descendant utilities on this element, not a `style` attribute, so the relay's
// `style-src 'self'` holds; a body cannot add, replace or restyle any of them.
const BODY_CLASSES = [
  "markdown max-w-full overflow-x-auto text-sm leading-relaxed break-words",
  "[&_blockquote]:border-l-2 [&_blockquote]:border-border [&_blockquote]:pl-3 [&_blockquote]:text-muted-foreground",
  "[&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:[font-size:inherit]",
  "[&_h1]:mt-3 [&_h1]:text-lg [&_h1]:font-semibold",
  "[&_h2]:mt-3 [&_h2]:text-base [&_h2]:font-semibold",
  "[&_h3]:mt-2 [&_h3]:font-semibold [&_h4]:font-semibold [&_h5]:font-semibold [&_h6]:font-semibold",
  "[&_hr]:my-3 [&_hr]:border-border",
  "[&_li]:my-0.5 [&_ol]:list-decimal [&_ol]:pl-5 [&_ul]:list-disc [&_ul]:pl-5",
  "[&_p]:my-1",
  "[&_pre]:my-2 [&_pre]:overflow-x-auto [&_pre]:rounded [&_pre]:bg-muted [&_pre]:p-2 [&_pre]:[font-size:inherit]",
  "[&_pre_code]:bg-transparent [&_pre_code]:p-0",
  "[&_table]:w-full [&_table]:border-collapse [&_table]:text-xs",
  "[&_td]:border [&_td]:border-border [&_td]:px-2 [&_td]:py-1 [&_td]:align-top",
  "[&_th]:border [&_th]:border-border [&_th]:bg-muted [&_th]:px-2 [&_th]:py-1 [&_th]:text-left",
  "[&_.inbox-md-image]:inline-flex [&_.inbox-md-image]:max-w-full [&_.inbox-md-image]:flex-col [&_.inbox-md-image]:gap-1",
  "[&_.inbox-md-image]:align-middle [&_.inbox-md-image]:text-muted-foreground [&_.inbox-md-image]:italic",
  "[&_.inbox-md-image-source]:font-mono [&_.inbox-md-image-source]:text-[0.85em] [&_.inbox-md-image-source]:break-all",
  "[&_.inbox-md-diagram]:grid [&_.inbox-md-diagram]:gap-1.5",
  "[&_.md-diagram]:my-0 [&_.md-diagram]:grid [&_.md-diagram]:gap-1.5",
  "[&_.md-diagram_svg]:block [&_.md-diagram_svg]:h-auto [&_.md-diagram_svg]:max-w-full [&_.md-diagram_svg]:rounded-md",
  "[&_.md-diagram_svg]:border [&_.md-diagram_svg]:border-border [&_.md-diagram_svg]:[background:var(--pele-bg)]",
  "[&_.md-diagram-source_summary]:cursor-pointer [&_.md-diagram-source_summary]:text-xs",
  "[&_.md-diagram-source_summary]:text-muted-foreground",
].join(" ");

export type InboxBodyLoad =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "failed"; message: string }
  | { status: "ready"; body: InboxBody };

// Whether the one vendor script is on its way, has been drawn, or can never arrive. A body that parsed but whose renderer
// failed is *not* still loading: what there is to read is the source, and a review of it can be sent like any other.
export type InboxRenderStatus = "loading" | "ready" | "failed";

export type InboxBodyState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "failed"; message: string }
  | { status: "ready"; body: InboxBody; rendered: InboxMarkdownRender | null; render: InboxRenderStatus };

const IDLE: InboxBodyLoad = { status: "idle" };

// One body, read for one item, only while the surface showing it is enabled. The parsed body is kept for the item it was read
// for, so closing and reopening the same card redraws it without a second read; a failure is not kept, so reopening asks
// again - a body is a replay-safe read.
export function useInboxBody({
  taskId,
  itemId,
  enabled,
}: {
  taskId: string;
  itemId: string;
  enabled: boolean;
}): InboxBodyState {
  const identity = `${taskId}:${itemId}`;
  const [loaded, setLoaded] = useState<{ for: string; state: InboxBodyLoad }>({ for: identity, state: IDLE });
  const state: InboxBodyLoad = loaded.for === identity ? loaded.state : IDLE;
  // The one parsed body kept for an item. It is not shown for any other identity: the state above carries the identity it
  // belongs to, and this cache is only read back under the same pair.
  const cache = useRef<{ for: string; body?: InboxBody }>({ for: "" });
  // The engine only exists on the client; the first render is the plain source so the static export's prerender and the first
  // client render agree.
  const [engine, setEngine] = useState<InboxMarkdownEngine | null>(existingInboxMarkdownEngine);
  // A load that resolved null is terminal (the pinned bundle is broken or gone), so it is remembered as a failure rather than
  // left looking like a load that is still in flight. The surface used to treat that null as "not here yet" forever, and a
  // report with a perfectly readable source stayed unsendable because its renderer never arrived.
  const [engineFailed, setEngineFailed] = useState(false);

  useEffect(() => {
    if (engine) return undefined;
    let live = true;
    void loadInboxMarkdownEngine().then((found) => {
      if (!live) return;
      if (found) setEngine(found);
      else setEngineFailed(true);
    });
    return () => {
      live = false;
    };
  }, [engine]);

  useEffect(() => {
    if (!enabled) return undefined;
    const cached = cache.current.for === identity ? cache.current.body : undefined;
    if (cached) {
      // The same item, reopened: the payload already in hand is drawn, not read again.
      setLoaded({ for: identity, state: { status: "ready", body: cached } });
      return undefined;
    }
    const path = bodyPath(taskId, itemId);
    if (!path) {
      setLoaded({ for: identity, state: { status: "failed", message: BODY_UNREADABLE } });
      return undefined;
    }
    const controller = new AbortController();
    let live = true;
    setLoaded({ for: identity, state: { status: "loading" } });
    void (async () => {
      try {
        const payload = await workspaceRequest<{ body?: unknown }>(path, { signal: controller.signal });
        if (!live) return;
        // A row written before bodies existed answers with no body at all: that is a fact about the item, not a failed
        // read, and it is worded as one.
        if (!payload || (payload as { body?: unknown }).body === undefined) {
          setLoaded({ for: identity, state: { status: "failed", message: BODY_MISSING } });
          return;
        }
        let body: InboxBody;
        try {
          body = parseInboxBody((payload as { body?: unknown }).body);
        } catch {
          // A payload this build refuses is a failure with its own wording, never an error the payload's text leaks through.
          if (live) setLoaded({ for: identity, state: { status: "failed", message: BODY_UNREADABLE } });
          return;
        }
        if (!live) return;
        cache.current = { for: identity, body };
        setLoaded({ for: identity, state: { status: "ready", body } });
      } catch (error) {
        if (!live || controller.signal.aborted) return;
        // The pod's own 404 for an item with no body (an old row) is the same statement as a payload without one.
        if (requestStatus(error) === 404) {
          setLoaded({ for: identity, state: { status: "failed", message: BODY_MISSING } });
          return;
        }
        setLoaded({
          for: identity,
          state: {
            status: "failed",
            message: isSignInExpired(error) ? SIGN_IN_EXPIRED : `${failure(error)} Its title is the whole item.`,
          },
        });
      }
    })();
    return () => {
      live = false;
      controller.abort();
    };
  }, [identity, enabled, taskId, itemId]);

  // The rendered view is derived, not state: the same body and the same engine always produce the same picture and diagram
  // positions, and the ids a note is anchored to are those positions.
  const rendered = useMemo(() => {
    if (state.status !== "ready" || !engine) return null;
    return engine.render(state.body.markdown, state.body.images);
  }, [state, engine]);
  if (state.status === "ready") {
    return { status: "ready", body: state.body, rendered, render: engine ? "ready" : engineFailed ? "failed" : "loading" };
  }
  return state;
}

// A note target outside the body: a whole picture or diagram, with the label the Task wrote for it and the stable id the
// renderer minted. The review draws one control per target; nothing inside the body is made clickable.
export type InboxBodyTarget = { blockId: string; label: string; kind: "image" | "diagram" };

// No blocks at all: the body is plain text, absent, or not read yet. One shared value, so a surface that reads it as a render
// dependency does not re-measure on every render.
const NO_BLOCKS: readonly InboxMarkdownBlock[] = [];
// The block list is derived once per render, not once per render pass: a comment surface measures against it, and a fresh array
// on every keystroke would re-measure the whole body.
const BLOCK_CACHE = new WeakMap<InboxMarkdownRender, readonly InboxMarkdownBlock[]>();

// Every commentable block of the body as the renderer declared it: its place in the body's own block tree, which is what a
// review comment anchors to (never a screen position). Empty until the body is drawn.
export function bodyBlocks(state: InboxBodyState): readonly InboxMarkdownBlock[] {
  if (state.status !== "ready" || !state.rendered) return NO_BLOCKS;
  const cached = BLOCK_CACHE.get(state.rendered);
  if (cached) return cached;
  const blocks = state.rendered.blocks;
  BLOCK_CACHE.set(state.rendered, blocks);
  return blocks;
}

// What the body looks like right now, as one comparable token: the drawn HTML when there is one, the source when the engine has
// not arrived. A comment surface re-reads its blocks when this changes, so a body arriving, a picture painting and a plain-text
// body becoming Markdown all re-anchor the same drafts.
export function bodyToken(state: InboxBodyState): string {
  if (state.status !== "ready") return "";
  return state.rendered ? state.rendered.html : `plain:${state.body.markdown}`;
}

// Whether the body is still on its way. A read that has not landed, an engine that has not arrived and a body parsed but not
// yet drawn all draw no blocks, and a review over no blocks would resolve every comment to "no longer in the report" and send
// that sentence about text nobody has read. `failed` is not pending: the report has said what it is, and a comment on a body
// that cannot be read is a lost anchor, honestly named.
export function bodyPending(state: InboxBodyState): boolean {
  if (state.status === "failed") return false;
  if (state.status !== "ready") return true;
  // A renderer that failed is not a body that is still arriving: the source below is the fallback the owner can read, and
  // the review over it must be able to send a general note.
  return state.rendered === null && state.render !== "failed";
}

export function bodyTargets(state: InboxBodyState): InboxBodyTarget[] {
  if (state.status !== "ready" || !state.rendered) return [];
  const { pictures, diagrams } = state.rendered;
  return [
    ...pictures.map((picture) => ({ blockId: inboxPictureId(picture.index), label: picture.alt, kind: "image" as const })),
    ...diagrams.map((diagram) => ({
      blockId: inboxDiagramId(diagram.index),
      label: diagram.title ?? `Diagram ${diagram.index + 1}`,
      kind: "diagram" as const,
    })),
  ];
}

export function InboxBodyView({ state, taskId, itemId }: { state: InboxBodyState; taskId: string; itemId: string }) {
  if (state.status === "idle") return null;
  if (state.status === "loading") {
    return (
      <p className="text-xs text-muted-foreground" role="status">
        {BODY_LOADING}
      </p>
    );
  }
  if (state.status === "failed") {
    return (
      <p className="text-xs text-muted-foreground" data-inbox-body-failed="" role="status">
        {state.message}
      </p>
    );
  }
  return <InboxBodyMarkdown itemId={itemId} rendered={state.rendered} source={state.body.markdown} taskId={taskId} />;
}

// The drawn body. React owns the wrapper and the markup *string*; the two upgrades that need an element - the allowlisted
// diagram renderer and the picture painter - work inside it and take everything back out when this body is replaced or
// removed. Nothing here reads the body's payload into an element, an attribute this build did not mint, or a URL.
function InboxBodyMarkdown({
  taskId,
  itemId,
  rendered,
  source,
}: {
  taskId: string;
  itemId: string;
  rendered: InboxMarkdownRender | null;
  source: string;
}) {
  const content = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const node = content.current;
    if (!node || !rendered) return undefined;
    const controller = new AbortController();
    void enhanceMermaid(node, controller.signal);
    const undo = paintInboxPictures(node, { taskId, itemId, pictures: rendered.pictures }, controller.signal);
    return () => {
      controller.abort();
      undo();
    };
  }, [rendered, taskId, itemId]);
  // The engine has not arrived yet (or never will): the body's own source is still readable text, and never a blank.
  if (!rendered) {
    return (
      <div className="whitespace-pre-wrap break-words text-sm" data-inbox-body-plain="">
        {source}
      </div>
    );
  }
  return (
    <div
      className={BODY_CLASSES}
      data-inbox-body=""
      // Only the pinned engine's output is assigned as HTML, from the inert profile: `html: false`, no link destination, an
      // image as a placeholder. The diagram SVG is inserted afterwards by the allowlisted DOM builder, never as a string.
      dangerouslySetInnerHTML={{ __html: rendered.html }}
      ref={content}
    />
  );
}
