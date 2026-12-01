import { Button } from "@/components/ui/button";
import type { SessionSummary } from "@/features/sessions/session-list";

export function ChatSessionLinks({ related, onOpen }: {
  related: readonly SessionSummary[] | undefined;
  onOpen: ((summary: SessionSummary) => void) | undefined;
}) {
  if (!related?.length || !onOpen) return null;
  return <ul aria-label="Related sessions" className="chat-session-links flex max-w-[95%] flex-wrap gap-1.5">
    {related.map(summary => <li key={summary.id} className="min-w-0 max-w-full">
      <Button type="button" variant="outline" size="xs" data-chat-session-id={summary.id}
        className="h-auto min-h-6 max-w-full whitespace-pre-wrap wrap-anywhere text-start text-primary"
        onClick={() => onOpen(summary)}>
        {summary.title}
      </Button>
    </li>)}
  </ul>;
}
