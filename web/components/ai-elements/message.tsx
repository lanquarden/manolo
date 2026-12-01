"use client";

/*
 * Vendored from AI Elements `message` (https://registry.ai-sdk.dev/message.json,
 * https://github.com/vercel/ai-elements). Copyright 2023 Vercel, Inc. Apache-2.0: the full licence text is
 * `web/LICENSE-AI-ELEMENTS`.
 *
 * Trimmed for Manolo's CSP and for one small chat screen. Upstream imports the Vercel AI SDK for `UIMessage` and
 * `Streamdown` for markdown, which renders with client-side assets (KaTeX, Mermaid, Shiki) the relay does not serve and
 * is not needed here. `Message`, `MessageContent` and `MessageResponse` keep the upstream markup, props and Tailwind
 * classes; `MessageResponse` renders the turn's text verbatim with whitespace preserved. Branch, action, attachment and
 * tooltip parts are omitted because this screen does not use them.
 */

import type { HTMLAttributes } from "react";
import { memo } from "react";
import { cn } from "@/lib/utils";

export type MessageRole = "user" | "assistant" | "system";

export type MessageProps = HTMLAttributes<HTMLDivElement> & {
  from: MessageRole;
};

export const Message = ({ className, from, ...props }: MessageProps) => (
  <div
    className={cn(
      "group flex w-full max-w-[95%] flex-col gap-2",
      from === "user" ? "is-user ml-auto justify-end" : "is-assistant",
      className
    )}
    {...props}
  />
);

export type MessageContentProps = HTMLAttributes<HTMLDivElement>;

export const MessageContent = ({
  children,
  className,
  ...props
}: MessageContentProps) => (
  <div
    className={cn(
      "is-user:dark flex w-fit max-w-full min-w-0 flex-col gap-2 overflow-hidden text-sm",
      "group-[.is-user]:ml-auto group-[.is-user]:rounded-lg group-[.is-user]:bg-secondary group-[.is-user]:px-4 group-[.is-user]:py-3 group-[.is-user]:text-foreground",
      "group-[.is-assistant]:text-foreground",
      className
    )}
    {...props}
  >
    {children}
  </div>
);

export type MessageResponseProps = HTMLAttributes<HTMLDivElement>;

export const MessageResponse = memo(
  ({ className, children, ...props }: MessageResponseProps) => (
    <div
      className={cn(
        "size-full whitespace-pre-wrap break-words [&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
        className
      )}
      {...props}
    >
      {children}
    </div>
  ),
  (prevProps, nextProps) => prevProps.children === nextProps.children
);

MessageResponse.displayName = "MessageResponse";
