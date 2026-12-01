"use client";

// One transcript row and the details an owner can open on it: the prompt (with its images), the answer, the thinking and
// tool calls the relay streams while a turn runs, the settled tool log, and that turn's own token ledger.
//
// Every value rendered here came from the relay's bounded projection. React escapes it, and no string is parsed as markup:
// the legacy workspace renders Markdown in a separate module, which this export does not ship.

import { useRef, useState } from "react";
import { Message, MessageContent } from "@/components/ai-elements/message";
import { Button } from "@/components/ui/button";
import {
  request,
  statusOf,
  TURN_IMAGE_PATH,
  TURNS_PATH,
  type Tool,
  type ToolImage,
  type TurnUsage,
} from "@/features/chat/api";
import type { PromptImage } from "@/features/chat/attachments";
import { activityLabel, stepText, toolStatusLabel, usageText } from "@/features/chat/format";
import { MarkdownText } from "@/features/chat/markdown-text";
import type { Turn } from "@/features/chat/turn";

export type TurnViewProps = {
  turn: Turn;
  // While a submit, a poll or a check is in flight this screen is already watching the turn, and a status button that
  // cannot act is worse than no button.
  busy: boolean;
  onCheck: (turnId: string) => void;
};

export function TurnView({ turn, busy, onCheck }: TurnViewProps) {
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
          {turn.status === "pending" && !busy ? (
            <Button onClick={() => onCheck(turn.id)} size="sm" type="button" variant="outline">
              Check status
            </Button>
          ) : null}
          {turn.status === "pending" ? null : <UsageDetails turnId={turn.id} />}
        </MessageContent>
      </Message>
    </div>
  );
}

function Answer({ turn }: { turn: Turn }) {
  if (turn.status === "done") {
    return (
      <>
        {turn.tools && turn.tools.length > 0 ? <ToolList turnId={turn.id} tools={turn.tools} /> : null}
        {/* A completed answer is Markdown; a prompt and a failure line stay plain text, as in the legacy workspace. */}
        <MarkdownText source={turn.reply ?? "(No reply text.)"} />
      </>
    );
  }
  if (turn.status === "failed") {
    return (
      <>
        <p className="text-sm text-destructive">Turn failed.</p>
        {turn.reply ? <p className="text-sm whitespace-pre-wrap break-words">{turn.reply}</p> : null}
      </>
    );
  }
  const live = turn.live;
  return (
    <>
      <p className="text-sm text-muted-foreground">{activityLabel(turn.activity)}</p>
      {live?.thinking ? <Thinking text={live.thinking} /> : null}
      {live?.tools && live.tools.length > 0 ? <ToolList turnId={turn.id} tools={live.tools} /> : null}
      {live?.text ? <p className="text-sm whitespace-pre-wrap break-words">{live.text}</p> : null}
      {live?.retry ? <p className="text-sm text-muted-foreground">Retrying the model request…</p> : null}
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

function Thinking({ text }: { text: string }) {
  return (
    <details className="text-xs">
      <summary className="cursor-pointer text-muted-foreground">Thinking</summary>
      <p className="mt-1 text-muted-foreground whitespace-pre-wrap break-words">{text}</p>
    </details>
  );
}

function ToolList({ turnId, tools }: { turnId: string; tools: Tool[] }) {
  return (
    <ul className="flex flex-col gap-1.5">
      {tools.map((tool, position) => (
        <li key={`${tool.name}-${position}`}>
          <ToolCard turnId={turnId} tool={tool} />
        </li>
      ))}
    </ul>
  );
}

function ToolCard({ turnId, tool }: { turnId: string; tool: Tool }) {
  const images = tool.images ?? [];
  const preview = (tool.args ?? "").replace(/\s+/g, " ").trim();
  return (
    <details className="rounded border text-xs" data-status={tool.status} open={images.length > 0}>
      <summary className="flex cursor-pointer flex-wrap items-center gap-2 px-2 py-1">
        <span className="font-mono font-medium">{tool.name}</span>
        <span className="text-muted-foreground">{toolStatusLabel(tool.status)}</span>
        {preview ? <span className="min-w-0 flex-1 truncate text-muted-foreground">{preview.slice(0, 90)}</span> : null}
      </summary>
      <div className="flex flex-col gap-1.5 px-2 pb-2">
        {images.map((image, position) => (
          <ToolImageBlock image={image} key={position} turnId={turnId} />
        ))}
        {Number.isFinite(tool.durationMs) ? (
          <p className="text-muted-foreground">{tool.durationMs} ms</p>
        ) : null}
        {tool.args ? <CodeBlock label="Tool arguments" text={tool.args} /> : null}
        {tool.diff ? <CodeBlock label="Tool diff" text={tool.diff} /> : null}
        {tool.output ? <CodeBlock label="Tool output" text={tool.output} /> : null}
        {tool.droppedLines ? <p className="text-muted-foreground">{tool.droppedLines} earlier lines dropped.</p> : null}
        {tool.diagnostics && tool.diagnostics.length > 0 ? (
          <ul className="flex flex-col gap-0.5">
            {tool.diagnostics.map((note, position) => (
              <li className="text-muted-foreground" key={position}>
                {note.message}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </details>
  );
}

function CodeBlock({ label, text }: { label: string; text: string }) {
  return (
    <pre
      aria-label={label}
      className="max-h-56 overflow-auto rounded bg-muted p-2 font-mono text-sm leading-relaxed whitespace-pre-wrap break-words"
    >
      {text}
    </pre>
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

// A settled turn's token ledger, read only when the owner opens it. A 404 is the relay saying it keeps no usage for this
// turn, which is information; a transport failure is retried by opening the details again.
function UsageDetails({ turnId }: { turnId: string }) {
  const [state, setState] = useState<UsageState>({ status: "idle" });
  const loading = useRef(false);

  async function load() {
    if (loading.current || state.status === "loaded") return;
    loading.current = true;
    setState({ status: "loading" });
    try {
      const usage = await request<TurnUsage>(`${TURNS_PATH}/${encodeURIComponent(turnId)}/usage`);
      setState({ status: "loaded", usage });
    } catch (error) {
      setState({ status: statusOf(error) === 404 ? "missing" : "error" });
    } finally {
      loading.current = false;
    }
  }

  const steps = state.usage?.steps ?? [];
  return (
    <details
      className="turn-usage text-xs"
      onToggle={(event) => {
        if (event.currentTarget.open) void load();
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
