"use client";

// One transcript row and the details an owner can open on it: the prompt (with its images), the answer, the thinking and
// tool calls the relay streams while a turn runs, the settled tool log, and - on a finished turn - an optional Evidence
// disclosure that reads this turn's own execution detail when it is opened. The turn's own input and output tokens sit on
// its status line, from the aggregate its worker recorded when the turn settled, so a reload shows them with no disclosure
// to open and no per-turn request.
//
// Nothing here fetches the evidence eagerly: `TurnEvidence` is closed by default, its read happens on the open, and a turn
// that has not settled - or that the relay has not answered for at all - has no disclosure. A disclosure that is on screen
// while the Chat panel or the document is hidden drops what it holds, so it is never a reading the owner has left behind.
//
// Every value rendered here came from the relay's bounded projection. React escapes it, and no string is parsed as markup:
// the legacy workspace renders Markdown in a separate module, which this export does not ship.

import { ActivityLine } from "@/features/activity/line";
import { ArtifactImage } from "@/components/artifact-image";
import { Message, MessageContent } from "@/components/ai-elements/message";
import { Button } from "@/components/ui/button";
import { TURN_IMAGE_PATH, type ToolImage } from "@/features/chat/api";
import { foldActivity, type ActivityRow } from "@/features/activity/model";
import type { PromptImage } from "@/features/chat/attachments";
import { MarkdownText } from "@/features/chat/markdown-text";
import { evidenceOffered, planReviewHref, type Turn } from "@/features/chat/turn";
import { QuickBranch } from "@/features/chat/quick-branch";
import { TurnEvidence } from "@/features/chat/turn-evidence";

export type TurnViewProps = {
  turn: Turn;
  // Whether the panel that holds this row is the one on screen. The shell keeps a visited panel mounted behind another tab,
  // so the row is told rather than guessing, and the disclosure it draws drops its reading when this is false.
  visible: boolean;
  // While a submit, a poll or a check is in flight this screen is already watching the turn, and a status button that
  // cannot act is worse than no button.
  busy: boolean;
  onCheck: (turnId: string) => void;
};

export function TurnView({ turn, visible, busy, onCheck }: TurnViewProps) {
  const reviewHref = planReviewHref(turn);
  return (
    <div className="flex flex-col gap-3">
      <Message from="user">
        <MessageContent>
          <p className="text-sm whitespace-pre-wrap break-words">{turn.text}</p>
          {turn.images && turn.images.length > 0 ? (
            <PromptImages turnId={turn.id} images={turn.images} />
          ) : null}
        </MessageContent>
      </Message>
      <Message from="assistant">
        <MessageContent className="w-full">
          <p className="text-sm font-semibold">Manolo</p>
          <Answer turn={turn} />
          {turn.note ? <p className="text-xs text-muted-foreground">{turn.note}</p> : null}
          {visible && turn.relayConfirmed && turn.status === "done" && turn.planReports?.map(report => (
            <p key={report.revision} className="text-sm break-words">
              Plan step <strong>{report.step}</strong> blocked: {report.reasons.join(", ").replace("prerequisite_failed", "prerequisite failed")}.{" "}
              <a className="underline underline-offset-4" href={`/?task=${report.taskId}`}>Inspect task and decide what to do next</a>
            </p>
          ))}
          {reviewHref ? (
            <a className="inline-flex min-h-6 items-center text-sm font-medium underline underline-offset-4" href={reviewHref}>
              Review private plan
            </a>
          ) : null}
          {evidenceOffered(turn) ? <TurnEvidence turnId={turn.id} visible={visible} /> : null}
          {visible && turn.quickBranch === true && turn.status === "done" && evidenceOffered(turn) ? <QuickBranch key={turn.id} turnId={turn.id} /> : null}
          {turn.status === "pending" && !busy ? (
            <Button onClick={() => onCheck(turn.id)} size="sm" type="button" variant="outline">
              Check status
            </Button>
          ) : null}
        </MessageContent>
      </Message>
    </div>
  );
}

// The answer body: the turn's one status line, then the prose that belongs to it. The status line owns the state of the
// turn - queued, running, thinking, using tools, waiting on a retry, writing, done or failed - and never replaces the
// reply: the streamed text and the settled answer keep their own block below it. It also carries the turn's own recorded
// input and output tokens, on the same line as its call count and time, so the totals are readable without opening anything.
function Answer({ turn }: { turn: Turn }) {
  const live = turn.status === "pending" ? turn.live : undefined;
  const activity = foldActivity({
    status: turn.status,
    ...(turn.activity !== undefined && { activity: turn.activity }),
    ...(live !== undefined && { live }),
    ...(turn.tools !== undefined && { tools: turn.tools }),
    ...(turn.priorTools !== undefined && { priorTools: turn.priorTools }),
    ...(turn.lastRound !== undefined && { lastRound: turn.lastRound }),
    ...(turn.droppedTools !== undefined && { droppedTools: turn.droppedTools }),
    ...(turn.tokens !== undefined && { tokens: turn.tokens }),
  });
  const tools = turn.status === "pending" ? live?.tools : turn.tools;
  const renderImages = (row: ActivityRow) => tools?.[row.toolIndex]?.images?.map((image, position) => (
    <ToolImageBlock image={image} key={position} turnId={turn.id} />
  ));
  return (
    <>
      <ActivityLine activity={activity} renderImages={renderImages} />
      {live?.text ? <p className="text-sm whitespace-pre-wrap break-words">{live.text}</p> : null}
      {turn.status === "done" ? <MarkdownText source={turn.reply ?? "(No reply text.)"} /> : null}
      {turn.status === "failed" && turn.reply ? (
        <p className="text-sm whitespace-pre-wrap break-words">{turn.reply}</p>
      ) : null}
    </>
  );
}

// The prompt's images. A turn this page just sent holds bytes but no index the image route can serve, and this export's
// CSP (`img-src 'self'`) refuses a `data:` URL, so those are named and the picture appears once history carries the index.
function PromptImages({ turnId, images }: { turnId: string; images: PromptImage[] }) {
  const stored = images.filter((image) => Number.isSafeInteger(image.index));
  const pending = images.filter((image) => !Number.isSafeInteger(image.index));
  return (
    <>
      {stored.length > 0 ? (
        <ul className="flex flex-wrap gap-2">
          {stored.map((image, position) => (
            <li key={`${image.mimeType}-${image.index}-${position}`}>
              <ArtifactImage
                alt="Image attached to this message"
                className="max-h-40 w-auto rounded border"
                label="Attached image"
                src={`${TURN_IMAGE_PATH}/${encodeURIComponent(turnId)}/${image.index}`}
              />
            </li>
          ))}
        </ul>
      ) : null}
      {pending.length > 0 ? (
        <ul className="flex flex-wrap gap-1 text-xs text-muted-foreground">
          {pending.map((image, position) => (
            <li className="rounded border px-2 py-0.5" key={`${image.mimeType}-${position}`}>
              {image.name ?? "Image"} attached
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

// Only an image the turn store filed under this turn has a route to serve it. A live tool slot's inline base64 has none,
// and the page's CSP refuses a data URL, so it is left out rather than rendered as a broken frame.
function ToolImageBlock({ image, turnId }: { image: ToolImage; turnId: string }) {
  if (!Number.isSafeInteger(image.index)) return null;
  return (
    <figure>
      <ArtifactImage
        alt="Image returned by a tool"
        className="max-h-64 w-auto rounded border"
        label="Tool image"
        src={`${TURN_IMAGE_PATH}/${encodeURIComponent(turnId)}/${image.index}`}
      />
    </figure>
  );
}
