// The pictures of an Inbox item's body, painted into the inert placeholders the Markdown profile left for them.
//
// The workspace is served under `default-src 'none'; img-src 'self'`, so a body picture cannot be a `blob:` or `data:` image
// URL, and the relay that sets that policy is not part of a UI update. It arrives as the bounded base64 envelope the
// delegated prefix carries (`body-image.ts`), the bytes are sniffed before anything is decoded, and the picture is drawn on
// a canvas this file owns. A canvas can load, navigate and run nothing.
//
// Three properties are the whole point:
//
//  - **Only validated ids are asked for.** The placeholder is looked up by the position the renderer minted, and the request
//    is built from the Task, the Inbox item and that placeholder's own asset id (`bodyAssetPath`) - never from the source
//    the Markdown wrote. A body naming a local path, a remote origin or an id the pod did not mint simply stays text; that
//    holds for the whole region even when the batch it came with was refused, because no picture here is derived from a
//    source at all.
//  - **Nothing outlives what it was drawn for.** One controller per region: closing the card, switching the item or a
//    re-render aborts a request in flight, closes a decoded bitmap exactly once, and removes what it inserted. A decode that
//    finishes after the abort is closed and never drawn.
//  - **A failure belongs to its picture.** It is worded in place, the alt text stays, and the item's text above it is still
//    the item; nothing throws into the Markdown that surrounds it.
//
// The number of pictures painted is bounded again here (`MAX_INBOX_PICTURES`): the renderer already stops naming pictures past
// that many, and this is the allocation gate, not just a display one - a caller handing over a longer list still decodes no
// more than the bound, and the rest keep the inert alt text their placeholders were given.

import { MAX_INBOX_PICTURES } from "@/features/chat/markdown";
import { parseBodyAsset, decodeBodyAsset } from "@/features/inbox/body-image";
import { bodyAssetPath } from "@/features/inbox/body-model";
import type { InboxMarkdownPicture } from "@/features/chat/markdown";
import { failure, requestStatus } from "@/features/tasks/failure";
import { isSignInExpired, SIGN_IN_EXPIRED, workspaceRequest } from "@/lib/workspace-api";

export const BODY_PICTURE_FAILED = "This picture could not be loaded. Its description stays above it.";
export const BODY_PICTURE_EXPIRED = "This picture has expired or is no longer available (past its retention window). Its description stays above it.";
export const BODY_PICTURE_UNAVAILABLE = "Worker unavailable — this picture could not be loaded right now. Its description stays above it.";
export const BODY_PICTURE_FORBIDDEN = "Access denied — you may not view this picture. Its description stays above it.";
const CANVAS_CLASS = "block max-w-full rounded-md border border-border bg-muted/40";
const CAPTION_CLASS = "text-xs text-muted-foreground";
const FAILURE_CLASS = "text-xs text-muted-foreground";

export type InboxPictureScope = {
  taskId: string;
  itemId: string;
  pictures: readonly InboxMarkdownPicture[];
};

// Paint every named picture of one rendered body. Without a signal the call is one-shot; with one, aborting it stops the
// requests and takes the drawings back out, which is what a closed card or a replaced item needs.
export function paintInboxPictures(container: HTMLElement, scope: InboxPictureScope, signal: AbortSignal): () => void {
  const stop = new AbortController();
  const abort = () => stop.abort();
  if (signal.aborted) stop.abort();
  else signal.addEventListener("abort", abort, { once: true });
  // The allocation bound, applied to what is actually painted: one decoded bitmap per picture, and never more than the bound
  // however long the list a caller passes. A picture without an asset was never a paint target.
  const paintable = scope.pictures.filter((picture) => picture.asset !== undefined).slice(0, MAX_INBOX_PICTURES);
  const undos = paintable.map((picture) => paintOne(container, scope, picture, stop.signal));
  return () => {
    signal.removeEventListener("abort", abort);
    stop.abort();
    for (const undo of undos) undo();
  };
}

function paintOne(container: HTMLElement, scope: InboxPictureScope, picture: InboxMarkdownPicture, signal: AbortSignal): () => void {
  const asset = picture.asset;
  // The one request this picture can make, built from the id alone. `bodyAssetPath` refuses anything that is not a 32-hex
  // asset id and the three ids are the ones the card was rendered for, so no path, scheme or origin in the Markdown can reach
  // this line - and the source is not even read here.
  const src = asset === undefined ? undefined : bodyAssetPath(scope.taskId, scope.itemId, asset);
  // The placeholder the renderer left, by the position it minted: nothing the body wrote is part of this lookup.
  const holder = container.querySelector<HTMLElement>(`[data-inbox-picture="${picture.index}"]`);
  if (!src || !holder) return () => {};
  const document = container.ownerDocument;
  const canvas = document.createElement("canvas");
  canvas.className = CANVAS_CLASS;
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", picture.alt);
  canvas.hidden = true;
  const caption = document.createElement("span");
  caption.className = CAPTION_CLASS;
  caption.textContent = picture.alt;
  holder.replaceChildren(canvas, caption);

  // The one decoded bitmap this picture can hold, and the only place it is closed. An abort cannot cancel a
  // `createImageBitmap` that is already decoding, so a decode can resolve after the teardown ran; every path that holds a
  // bitmap - drawn, refused, or arriving late - calls `release`, so each one is closed exactly once.
  let bitmap: ImageBitmap | undefined;
  let failed: HTMLElement | undefined;
  const release = () => {
    if (!bitmap) return;
    bitmap.close();
    bitmap = undefined;
  };
  const fail = (message: string) => {
    if (signal.aborted) return;
    // Only the canvas goes: the caption is what the message tells the owner is still there, and it is the picture's alt text.
    canvas.remove();
    if (!failed) {
      failed = document.createElement("span");
      failed.className = FAILURE_CLASS;
      holder.append(failed);
    }
    failed.textContent = message;
  };

  void (async () => {
    try {
      const payload = await workspaceRequest<{ asset?: unknown }>(src, { signal });
      if (signal.aborted) return;
      const envelope = parseBodyAsset(payload.asset);
      const bytes = decodeBodyAsset(envelope);
      bitmap = await createImageBitmap(new Blob([bytes], { type: envelope.mime }));
      if (signal.aborted) {
        release();
        return;
      }
      // The dimensions the pod read from the header are a claim until the decoder agrees.
      if (bitmap.width !== envelope.width || bitmap.height !== envelope.height) {
        throw new Error("Unexpected body picture: size");
      }
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Unexpected body picture: no surface");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      context.drawImage(bitmap, 0, 0);
      release();
      canvas.hidden = false;
    } catch (error) {
      release();
      if (signal.aborted) return;
      const status = requestStatus(error);
      if (status === 404 || status === 410) {
        holder.dataset.artifactState = "expired";
        fail(BODY_PICTURE_EXPIRED);
      } else if (status === 403) {
        holder.dataset.artifactState = "forbidden";
        fail(BODY_PICTURE_FORBIDDEN);
      } else if (status === 502 || status === 503) {
        holder.dataset.artifactState = "unavailable";
        fail(BODY_PICTURE_UNAVAILABLE);
      } else if (isSignInExpired(error)) {
        fail(SIGN_IN_EXPIRED);
      } else {
        holder.dataset.artifactState = "unavailable";
        fail(`${failure(error)} ${BODY_PICTURE_FAILED}`);
      }
    }
  })();

  return () => {
    release();
    canvas.remove();
    caption.remove();
    failed?.remove();
  };
}
