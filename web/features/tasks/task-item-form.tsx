"use client";

// The response form for a Task's open inbox item: a question takes an answer, a report takes a review note, and either can
// be declined. It is one component because both surfaces post to the same route and must read the same receipt:
// `POST /api/tasks/{taskId}/inbox/{itemId}/respond` answers with `{ itemId, taskId, status, taskStatus }`.
//
// A report's review can carry numbered notes on quoted passages, which the panel composes into the same single `{ answer }`
// (`answerText`). This component keeps the one route, the one receipt and the one ceiling: the composed text is checked
// against the ceiling whole and refused with its overage rather than cut, and a decline that would discard numbered notes is
// named instead of being taken.
//
// Two unhappy paths matter here and are not guessed at:
//   - a transport failure, a timeout or a 5xx says nothing about whether the response was recorded, so the message says the
//     ledger may already have it and asks for a refresh/re-read before a retry; the form does not replay the POST itself.
//   - a 409 is the ledger refusing a different judgement of an item it has already closed. The same rule applies: re-read,
//     do not retry blindly. 400 is the relay refusing a malformed body, and there a corrected retry is the right move.

import { useId, useRef, useState } from "react";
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
  // The item's heading. The form does not read it; it is carried because a caller holds one row's worth of the item, and a
  // response is bound to the id and kind alone.
  title: string;
};

export type TaskItemFormProps = {
  taskId: string;
  item: TaskItemTarget;
  disabled?: boolean;
  // The panel owns the draft so that a re-read, a collapse or a receipt elsewhere in the Inbox cannot lose it. Without these
  // two the form keeps its own text, which is what the Task detail uses.
  value?: string;
  onValueChange?: (text: string) => void;
  // The whole response text, when the caller composes it from more than this field: a report's general note plus its
  // numbered notes on quoted passages. The field still shows the general note; this is what `{ answer }` carries, and it is
  // what the ceiling is checked against. A question never passes one.
  answerText?: string;
  // Why this route's decline is not available right now, when declining would discard a number of notes the owner wrote.
  declineBlocked?: string;
  onNotice: (message: string) => void;
  // The response is recorded; the caller re-reads the Task. A decline is reported too, because the Task is queued to
  // continue either way and the row that showed the item is about to disappear.
  onResponded: (declined: boolean) => void;
  // The response may or may not be recorded; the caller re-reads before offering another attempt.
  onFailed: () => void;
  // The moment the one POST is in flight, so every surface showing this item holds its controls shut while it is real.
  onSendingChange?: (sending: boolean) => void;
};

export function TaskItemForm({
  taskId,
  item,
  disabled = false,
  value,
  onValueChange,
  answerText,
  declineBlocked,
  onNotice,
  onResponded,
  onFailed,
  onSendingChange,
}: TaskItemFormProps) {
  const [ownNote, setOwnNote] = useState("");
  const [busy, setBusy] = useState(false);
  // The guard a click reads is this ref, not `busy` state: two clicks can arrive in the same tick, before React has rendered
  // the disabled control, and the second one must not become a second POST of the same receipt.
  const busyRef = useRef(false);
  const inputId = useId();
  const isQuestion = item.kind === "question";
  const inactive = disabled || busy;
  const controlled = value !== undefined;
  const note = controlled ? value : ownNote;
  // The text this form answers with: the field itself, unless the caller composed it from more (a report's numbered notes).
  const responseText = answerText === undefined ? note.trim() : answerText.trim();
  const overBy = Math.max(0, responseText.length - TASK_INPUT_LIMIT);
  const setNote = (next: string) => {
    if (!controlled) setOwnNote(next);
    onValueChange?.(next);
  };

  const respond = async (decline: boolean) => {
    if (busyRef.current || disabled) return;
    busyRef.current = true;
    setBusy(true);
    onSendingChange?.(true);
    onNotice(decline ? "Declining…" : "Sending…");
    try {
      const body = decline ? { decline: true } : { answer: responseText };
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
        // The receipt is the record: the answer/review is stored, and the Task is queued to resume. Nothing here claims the
        // child has run, and nothing here claims delivery - that is the ledger's `deliveredAt`, shown in the detail.
        decline ? "Decline recorded. The Task is queued to continue." : "Answer recorded. The Task is queued to resume."
      );
      // The form stays disabled from here: the caller re-reads the Task and renders the closed item, so no second click can
      // race the receipt. There is deliberately no `finally` that re-enables it.
      onResponded(decline);
    } catch (error) {
      onNotice(`${failure(error)} Refresh to check the Task before retrying.`);
      // The caller re-reads so a resolved item is not offered again; this control is re-enabled in case it is still open.
      onFailed();
      busyRef.current = false;
      setBusy(false);
    } finally {
      // The request is over either way. The form's own disabled state on success is the receipt's business, not this guard's.
      onSendingChange?.(false);
    }
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (inactive || busyRef.current) return;
    const text = responseText;
    // A question needs an answer. A report's note is optional: the same route's `{decline:true}` is what an empty review
    // means, exactly as the legacy workspace sends it.
    if (!text && isQuestion) {
      onNotice("Enter an answer before sending.");
      return;
    }
    if (text.length > TASK_INPUT_LIMIT) {
      // Never a silent cut: the composed text is refused whole, with the number of characters over the ceiling.
      onNotice(
        `This ${isQuestion ? "answer" : "review"} is ${text.length - TASK_INPUT_LIMIT} characters over the ` +
          `${TASK_INPUT_LIMIT} the Task accepts. Shorten it and try again.`
      );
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
        <Button disabled={inactive || overBy > 0} size="sm" type="submit">
          {isQuestion ? "Send answer" : "Send review"}
        </Button>
        <Button
          disabled={inactive}
          onClick={() => {
            if (inactive || busyRef.current) return;
            // Declining is the owner's explicit "nothing to send". A numbered note is text this route would discard, so it
            // is named instead of being thrown away with the decline.
            if (declineBlocked) {
              onNotice(declineBlocked);
              return;
            }
            void respond(true);
          }}
          size="sm"
          type="button"
          variant="outline"
        >
          Decline
        </Button>
      </div>
      {overBy > 0 ? (
        <p className="text-xs text-muted-foreground" role="status">
          {`This ${isQuestion ? "answer" : "review"} is ${overBy} characters over the ${TASK_INPUT_LIMIT} the Task accepts. ` +
            "Shorten it and try again."}
        </p>
      ) : null}
    </form>
  );
}
