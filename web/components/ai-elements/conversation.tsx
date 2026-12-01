"use client";

/*
 * Vendored from AI Elements `conversation` (https://registry.ai-sdk.dev/conversation.json,
 * https://github.com/vercel/ai-elements). Copyright 2023 Vercel, Inc. Apache-2.0: the full licence text is
 * `web/LICENSE-AI-ELEMENTS`.
 *
 * Trimmed for Manolo's CSP. Upstream is built on `use-stick-to-bottom`, whose Content element renders inline style
 * properties (`height`, `width`, `scrollbar-gutter`); `style-src 'self'` refuses those, so the scroll container is a plain
 * element whose classes carry the same layout. The exported component names, props, `role="log"` and Tailwind classes are
 * kept. Reversing the scroll container's single child makes the latest end the natural scroll origin, without reversing
 * the messages' DOM or reading order.
 */

import { ArrowDownIcon } from "lucide-react";
import type { ComponentProps, ReactNode, RefObject } from "react";
import {
  createContext,
  useCallback,
  useContext,
  useRef,
  useState,
} from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

type ConversationContextValue = {
  isAtBottom: boolean;
  scrollToBottom: () => void;
  scrollRef: RefObject<HTMLDivElement | null>;
  handleScroll: () => void;
};

const ConversationContext = createContext<ConversationContextValue | null>(null);

const useConversation = () => {
  const context = useContext(ConversationContext);

  if (!context) {
    throw new Error("Conversation components must be used within Conversation");
  }

  return context;
};

export type ConversationProps = ComponentProps<"div">;

export const Conversation = ({ className, children, ...props }: ConversationProps) => {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [isAtBottom, setIsAtBottom] = useState(true);

  const scrollToBottom = useCallback(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, []);

  const handleScroll = useCallback(() => {
    const element = scrollRef.current;
    // A column-reverse scroller starts at 0 and uses negative offsets for older content.
    if (element) setIsAtBottom(element.scrollTop >= -8);
  }, []);

  return (
    <ConversationContext.Provider value={{ isAtBottom, scrollToBottom, scrollRef, handleScroll }}>
      <div
        className={cn("relative flex-1 overflow-y-hidden", className)}
        role="log"
        {...props}
      >
        {children}
      </div>
    </ConversationContext.Provider>
  );
};

export type ConversationContentProps = ComponentProps<"div"> & {
  scrollClassName?: string;
};

export const ConversationContent = ({
  className,
  children,
  scrollClassName,
  ...props
}: ConversationContentProps) => {
  const { handleScroll, scrollRef } = useConversation();

  return (
    <div
      className={cn(
        "flex h-full w-full flex-col-reverse overflow-y-auto [scrollbar-gutter:stable_both-edges]",
        scrollClassName
      )}
      onScroll={handleScroll}
      ref={scrollRef}
    >
      <div className={cn("flex min-h-full shrink-0 flex-col gap-8 p-4", className)} {...props}>
        {children}
      </div>
    </div>
  );
};

export type ConversationEmptyStateProps = ComponentProps<"div"> & {
  title?: string;
  description?: string;
  icon?: ReactNode;
};

export const ConversationEmptyState = ({
  className,
  title = "No messages yet",
  description = "Start a conversation to see messages here",
  icon,
  children,
  ...props
}: ConversationEmptyStateProps) => (
  <div
    className={cn(
      "flex size-full flex-col items-center justify-center gap-3 p-8 text-center",
      className
    )}
    {...props}
  >
    {children ?? (
      <>
        {icon && <div className="text-muted-foreground">{icon}</div>}
        <div className="space-y-1">
          <h3 className="font-medium text-sm">{title}</h3>
          {description && (
            <p className="text-muted-foreground text-sm">{description}</p>
          )}
        </div>
      </>
    )}
  </div>
);

export type ConversationScrollButtonProps = ComponentProps<typeof Button>;

export const ConversationScrollButton = ({
  className,
  ...props
}: ConversationScrollButtonProps) => {
  const { isAtBottom, scrollToBottom } = useConversation();

  const handleScrollToBottom = useCallback(() => {
    scrollToBottom();
  }, [scrollToBottom]);

  return (
    !isAtBottom && (
      <Button
        className={cn(
          "absolute bottom-4 left-[50%] translate-x-[-50%] rounded-full",
          className
        )}
        aria-label="Jump to latest messages"
        onClick={handleScrollToBottom}
        size="icon"
        type="button"
        variant="outline"
        {...props}
      >
        <ArrowDownIcon className="size-4" />
      </Button>
    )
  );
};
