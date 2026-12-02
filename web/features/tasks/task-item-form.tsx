"use client";

// The response form for a Task's open inbox item: a question takes an answer, a report takes a review note, and either can
// be declined. It is one component because both surfaces post to the same route and must read the same receipt:
// `POST /api/tasks/{taskId}/inbox/{itemId}/respond` answers with `{ itemId, taskId, status, taskStatus }`.
//
// Two unhappy paths matter here and are not guessed at:
//   - a transport failure, a timeout or a 5xx says nothing about whether the response was recorded, so the message says the
//     ledger may already have it and asks for a refresh/re-read before a retry; the form does not replay the POST itself.
//   - a 409 is the ledger refusing a different judgement of an item it has already closed. The same rule applies: re-read,
//     do not retry blindly. 400 is the relay refusing a malformed body, and there a corrected retry is the right move.

import { useId, useState } from "react";
import type { FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { workspaceRequest } from "@/lib/workspace-api";
import { failure } from "@/features/tasks/failure";
import type { TaskItemKind, TaskRespondReceipt } from "@/features/tasks/model";

// The relay refuses a Task answer longer than 4000 UTF-16 units, and the worker input ceiling is the same.
const TASK_INPUT_LIMIT = 4000;

export type TaskItemTarget = {
  id: string;
  kind: TaskItemKind;
  prompt: string;
};

export type TaskItemFormProps = {
  taskId: string;
  item: TaskItemTarget;
  disabled?: boolean;
  // The panel owns the draft so that a re-read, a collapse or a receipt elsewhere in the Inbox cannot lose it. Without these
  // two the form keeps its own text, which is what the Task detail uses.
  value?: string;
  onValueChange?: (text: string) => void;
  onNotice: (message: string) => void;
  // The response is recorded; the caller re-reads the Task. A decline is reported too, because the Task is queued to
  // continue either way and the row that showed the item is about to disappear.
  onResponded: (declined: boolean) => void;
  // The response may or may not be recorded; the caller re-reads before offering another attempt.
  onFailed: () => void;
};

export function TaskItemForm({
  taskId,
  item,
  disabled = false,
  value,
  onValueChange,
  onNotice,
  onResponded,
  onFailed,
}: TaskItemFormProps) {
  const [ownNote, setOwnNote] = useState("");
  const [busy, setBusy] = useState(false);
  const inputId = useId();
  const isQuestion = item.kind === "question";
  const inactive = disabled || busy;
  const controlled = value !== undefined;
  const note = controlled ? value : ownNote;
  const setNote = (next: string) => {
    if (!controlled) setOwnNote(next);
    onValueChange?.(next);
  };

  const respond = async (decline: boolean) => {
    setBusy(true);
    onNotice(decline ? "Declining…" : "Sending…");
    try {
      const body = decline ? { decline: true } : { answer: note.trim() };
      const receipt = await workspaceRequest<TaskRespondReceipt>(
        `/api/tasks/${encodeURIComponent(taskId)}/inbox/${encodeURIComponent(item.id)}/respond`,
        { method: "POST", body }
      );
      if (
        !receipt ||
        receipt.itemId !== item.id ||
        (receipt.status !== "answered" && receipt.status !== "declined")
      ) {
        throw new Error("Unexpected task receipt");
      }
      onNotice(
        decline ? "Declined. The Task is queued to continue." : "Answer sent. The Task is queued to resume."
      );
      // The form stays disabled from here: the caller re-reads the Task and renders the closed item, so no second click can
      // race the receipt. There is deliberately no `finally` that re-enables it.
      onResponded(decline);
    } catch (error) {
      onNotice(`${failure(error)} Refresh to check the Task before retrying.`);
      // The caller re-reads so a resolved item is not offered again; this control is re-enabled in case it is still open.
      onFailed();
      setBusy(false);
    }
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (inactive) return;
    const text = note.trim();
    // A question needs an answer. A report's note is optional: the same route's `{decline:true}` is what an empty review
    // means, exactly as the legacy workspace sends it.
    if (!text && isQuestion) {
      onNotice("Enter an answer before sending.");
      return;
    }
    if (text.length > TASK_INPUT_LIMIT) {
      onNotice("This answer is too long. Shorten it and try again.");
      return;
    }
    void respond(!text);
  };

  return (
    <form className="flex flex-col gap-2" onSubmit={submit}>
      <div className="flex flex-col gap-1">
        <label className="text-xs text-muted-foreground" htmlFor={inputId}>
          {isQuestion ? "Your answer" : "Review note"}
        </label>
        <Textarea
          className="max-h-40 min-h-16 resize-none overflow-y-auto"
          disabled={inactive}
          id={inputId}
          maxLength={TASK_INPUT_LIMIT}
          onChange={(event) => setNote(event.target.value)}
          required={isQuestion}
          rows={2}
          value={note}
        />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button disabled={inactive} size="sm" type="submit">
          {isQuestion ? "Send answer" : "Send review"}
        </Button>
        <Button
          disabled={inactive}
          onClick={() => {
            if (inactive) return;
            void respond(true);
          }}
          size="sm"
          type="button"
          variant="outline"
        >
          Decline
        </Button>
      </div>
    </form>
  );
}
