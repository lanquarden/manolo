"use client";

// One transcript row and the details an owner can open on it: the prompt (with its images), the answer, the thinking and
// tool calls the relay streams while a turn runs, the settled tool log, and that turn's own token ledger.
//
// Every value rendered here came from the relay's bounded projection. React escapes it, and no string is parsed as markup:
// the legacy workspace renders Markdown in a separate module, which this export does not ship.

import { useCallback, useRef, useState } from "react";
import { TurnStatusLine } from "@/components/activity-line";
import { Message, MessageContent } from "@/components/ai-elements/message";
import { Button } from "@/components/ui/button";
import { request, TURN_IMAGE_PATH, TURNS_PATH, type ToolImage, type TokenUsage, type TurnUsage } from "@/features/chat/api";
import { foldTurnActivity, type ActivityRow } from "@/features/chat/activity";
import type { PromptImage } from "@/features/chat/attachments";
import { stepText, usageText } from "@/features/chat/format";
import { MarkdownText } from "@/features/chat/markdown-text";
import type { Turn } from "@/features/chat/turn";
import { requestStatus } from "@/lib/workspace-api";

export type TurnViewProps = {
  turn: Turn;
  // While a submit, a poll or a check is in flight this screen is already watching the turn, and a status button that
  // cannot act is worse than no button.
  busy: boolean;
  onCheck: (turnId: string) => void;
};

export function TurnView({ turn, busy, onCheck }: TurnViewProps) {
  // One read of the turn's token ledger, shared by the status line and the Usage disclosure below it.
  const { state: usage, load: loadUsage } = useTurnUsage(turn);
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
          <Answer turn={turn} usage={usage.usage?.usage} />
          {turn.note ? <p className="text-xs text-muted-foreground">{turn.note}</p> : null}
          {turn.status === "pending" && !busy ? (
            <Button onClick={() => onCheck(turn.id)} size="sm" type="button" variant="outline">
              Check status
            </Button>
          ) : null}
          {turn.status === "pending" ? null : <UsageDetails state={usage} onOpen={loadUsage} />}
        </MessageContent>
      </Message>
    </div>
  );
}

// The answer body: the turn's one status line, then the prose that belongs to it. The status line owns the state of the
// turn - queued, running, thinking, using tools, waiting on a retry, writing, done or failed - and never replaces the
// reply: the streamed text and the settled answer keep their own block below it.
function Answer({ turn, usage }: { turn: Turn; usage?: TokenUsage }) {
  const live = turn.status === "pending" ? turn.live : undefined;
  const activity = foldTurnActivity({
    status: turn.status,
    ...(turn.activity !== undefined && { activity: turn.activity }),
    ...(live !== undefined && { live }),
    ...(turn.tools !== undefined && { tools: turn.tools }),
    ...(turn.priorTools !== undefined && { priorTools: turn.priorTools }),
    ...(usage !== undefined && { tokens: { input: usage.input, output: usage.output } }),
  });
  const tools = turn.status === "pending" ? live?.tools : turn.tools;
  const renderImages = (row: ActivityRow) => tools?.[row.toolIndex]?.images?.map((image, position) => (
    <ToolImageBlock image={image} key={position} turnId={turn.id} />
  ));
  return (
    <>
      <TurnStatusLine activity={activity} renderImages={renderImages} />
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
              {/* eslint-disable-next-line @next/next/no-img-element -- a static export with `images.unoptimized`; next/image needs a loader this page has no server for */}
              <img
                alt="Image attached to this message"
                className="max-h-40 w-auto rounded border"
                loading="lazy"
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
      {/* eslint-disable-next-line @next/next/no-img-element -- a static export with `images.unoptimized`; next/image needs a loader this page has no server for */}
      <img
        alt="Image returned by a tool"
        className="max-h-64 w-auto rounded border"
        loading="lazy"
        src={`${TURN_IMAGE_PATH}/${encodeURIComponent(turnId)}/${image.index}`}
      />
    </figure>
  );
}

type UsageState = { status: "idle" | "loading" | "loaded" | "missing" | "error"; usage?: TurnUsage };

// A settled turn's token ledger, read once per turn and shared by the status line and the Usage disclosure.
//
// The read stays on demand, where it has always been: the transcript can hold thirty turns, and reading thirty ledgers on
// every page load is a cost the line does not need. Until the ledger has been read the line carries the call count and the
// total time it can see for itself, and no token number at all - it never shows a count the relay has not reported. Opening
// Usage reads the ledger once; from then on the same turn's line shows the token count too.
function useTurnUsage(turn: Turn) {
  const [state, setState] = useState<UsageState>({ status: "idle" });
  const loading = useRef(false);
  const turnId = turn.id;

  const load = useCallback(async () => {
    if (loading.current || state.status === "loaded") return;
    loading.current = true;
    setState({ status: "loading" });
    try {
      const usage = await request<TurnUsage>(`${TURNS_PATH}/${encodeURIComponent(turnId)}/usage`);
      setState({ status: "loaded", usage });
    } catch (error) {
      setState({ status: requestStatus(error) === 404 ? "missing" : "error" });
    } finally {
      loading.current = false;
    }
  }, [state.status, turnId]);

  // A ledger the screen already read when the turn settled wins over an unread local state.
  const resolved: UsageState = state.status === "idle" && turn.usage ? { status: "loaded", usage: turn.usage } : state;
  return { state: resolved, load };
}

// The token ledger, by step, behind the same disclosure the screen has always had. A 404 is the relay saying it keeps no
// usage for this turn, which is information; a transport failure is retried by opening the details again.
function UsageDetails({ state, onOpen }: { state: UsageState; onOpen: () => void }) {
  const steps = state.usage?.steps ?? [];
  return (
    <details
      className="turn-usage text-xs"
      onToggle={(event) => {
        if (event.currentTarget.open) onOpen();
      }}
    >
      <summary aria-label="Turn token usage" className="ms-auto w-fit cursor-pointer text-[0.75rem] text-muted-foreground">
        Usage
      </summary>
      <div className="mt-1 flex flex-col gap-1">
        {state.status === "loading" ? <p className="text-muted-foreground">Loading token usage…</p> : null}
        {state.status === "missing" ? (
          <p className="text-muted-foreground">Token usage is unavailable for this turn.</p>
        ) : null}
        {state.status === "error" ? (
          <p className="text-muted-foreground">Could not load token usage. Reopen to retry.</p>
        ) : null}
        {state.status === "loaded" ? (
          <>
            <p className="text-muted-foreground">
              {`${state.usage?.truncated ? "Shown steps only" : "Model steps total"}: ${usageText(state.usage?.usage)}`}
            </p>
            {steps.length > 0 ? (
              <ol className="flex flex-col gap-0.5">
                {steps.map((step, position) => (
                  <li key={position}>{stepText(step)}</li>
                ))}
              </ol>
            ) : null}
          </>
        ) : null}
      </div>
    </details>
  );
}
