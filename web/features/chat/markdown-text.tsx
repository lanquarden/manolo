"use client";

// A completed answer, rendered as Markdown by the engine in `markdown.ts`. The plain text is what the first paint and a
// missing engine both show, so an answer is never blank and never waits for the renderer to appear.
//
// The markup is produced by markdown-it with `html: false` and its output inserted here; the only styles it gets are the
// descendant utilities below. They live in the class attribute, not a `style` one, so the relay's `style-src 'self'`
// CSP holds.

import { useEffect, useMemo, useRef, useState } from "react";
import { MessageResponse } from "@/components/ai-elements/message";
import {
  existingMarkdownEngine,
  loadMarkdownEngine,
  type MarkdownEngine,
} from "@/features/chat/markdown";
import { enhanceMermaid } from "@/features/chat/mermaid";
import { cn } from "@/lib/utils";

const MARKDOWN_CLASSES = [
  "markdown max-w-full overflow-x-auto text-sm leading-relaxed break-words",
  "[&_a]:text-primary [&_a]:underline [&_a]:underline-offset-2",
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
  "[&_.md-image]:text-muted-foreground [&_.md-image]:italic",
  "[&_.md-image-url]:font-mono [&_.md-image-url]:text-[0.85em] [&_.md-image-url]:break-all",
  "[&_.md-diagram]:my-2 [&_.md-diagram]:grid [&_.md-diagram]:gap-1.5",
  "[&_.md-diagram_svg]:block [&_.md-diagram_svg]:h-auto [&_.md-diagram_svg]:max-w-full [&_.md-diagram_svg]:rounded-lg [&_.md-diagram_svg]:border [&_.md-diagram_svg]:border-border [&_.md-diagram_svg]:[background:var(--pele-bg)]",
  "[&_.md-diagram-source_summary]:cursor-pointer [&_.md-diagram-source_summary]:text-sm [&_.md-diagram-source_summary]:text-muted-foreground",
].join(" ");

export type MarkdownTextProps = {
  source: string;
  className?: string;
};

export function MarkdownText({ source, className }: MarkdownTextProps) {
  // `existingMarkdownEngine` is only consulted on the client: during the static export's prerender there is no engine, so
  // the first client render matches the server's plain text and hydration stays quiet.
  const [engine, setEngine] = useState<MarkdownEngine | null>(existingMarkdownEngine);

  useEffect(() => {
    if (engine) return;
    let live = true;
    void loadMarkdownEngine().then((found) => {
      if (live && found) setEngine(found);
    });
    return () => {
      live = false;
    };
  }, [engine]);

  const content = useRef<HTMLDivElement>(null);
  const html = useMemo(() => (engine ? engine.render(source) : ""), [engine, source]);
  // React owns this HTML boundary, not the children inserted by markdown-it. Keep the prop stable so unrelated
  // rerenders don't reset diagrams or close their source disclosure. A changed answer replaces all its Markdown.
  const markup = useMemo(() => ({ __html: html }), [html]);
  useEffect(() => {
    if (!content.current || !html) return;
    const controller = new AbortController();
    void enhanceMermaid(content.current, controller.signal);
    return () => controller.abort();
  }, [html]);

  if (!engine) return <MessageResponse className={className}>{source}</MessageResponse>;
  return (
    <div
      ref={content}
      className={cn(MARKDOWN_CLASSES, className)}
      // Only markdown-it output gets assigned as HTML (`html: false`, link and image rules above). SVGs are inserted
      // after that by the allowlisted DOM builder, never as a string.
      dangerouslySetInnerHTML={markup}
    />
  );
}
