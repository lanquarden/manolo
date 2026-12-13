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
//     ledger may already have it and the one read that follows (`verify`) is what decides whether the item is still open.
//     The form does not replay the POST itself, and it does not open again before that read lands.
//   - a 409 is the ledger refusing a different judgement of an item it has already closed. The same rule applies: re-read,
//     do not retry blindly. 400 is the relay refusing a malformed body, and there a corrected retry is the right move.

import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { workspaceRequest } from "@/lib/workspace-api";
import { failure } from "@/features/tasks/failure";
import type { ReviewAttemptClaim, ReviewAttemptToken } from "@/features/review/drafts";
import type { TaskItemChoice, TaskItemKind, TaskRespondReceipt } from "@/features/tasks/model";

// The relay refuses a Task answer longer than 4000 UTF-16 units, and the worker input ceiling is the same.
const TASK_INPUT_LIMIT = 4000;
// How the form waits for its one authoritative read. The first attempt is the read itself; a read that was **not applied** -
// it failed, it was skipped because the pane is behind another tab, or a newer read overtook it - says nothing about whether
// this item is still open, so the lock is kept and the read is tried again on a bounded backoff (0.5 s, 1 s, 2 s, then 4 s)
// for about twenty seconds. The caller's own read refuses to issue anything behind a hidden pane or an ended session, so a
// retry costs no request there.
const VERIFY_RETRY_MS = 500;
const VERIFY_RETRY_CAP_MS = 4_000;
const VERIFY_ATTEMPTS = 8;

export type TaskItemTarget = {
  id: string;
  kind: TaskItemKind;
  // The item's heading. The form does not read it; it is carried because a caller holds one row's worth of the item, and a
  // response is bound to the id and kind alone.
  title: string;
  choices?: TaskItemChoice[];
  offerRevision?: string;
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
  // Why Submit is not available right now, when the text is complete but the review is not ready to be composed (a report whose
  // blocks are still being measured has no places to name). The field stays usable: only the send waits.
  submitBlocked?: boolean;
  onNotice: (message: string) => void;
  // The response is recorded; the caller re-reads the Task. A decline is reported too, because the Task is queued to
  // continue either way and the row that showed the item is about to disappear.
  onResponded: (declined: boolean) => void;
  // The one re-read after a response - on a recorded receipt and on an unconfirmed one alike - and it is awaited **before**
  // this form gives up its lock, which is the difference between "the button is disabled while the POST is in flight" and
  // "the item decides". An outcome nobody could confirm re-enables nothing until the authoritative read has landed; the shared
  // per-item lock the caller keeps is held for the same window, so the other surface showing this item stays shut too. It is
  // handed this send's token, so the read it makes is stamped with *this* attempt: a read of an answered attempt can never
  // decide about the retry that replaced it.
  verify?: (token?: ReviewAttemptToken) => Promise<unknown> | void;
  // The moment the one POST begins: the caller acquires this item's shared attempt and answers its token. Atomic, so the
  // second of two clicks - in either surface, in one tick - is told it acquired nothing and posts nothing.
  onAttemptStart?: () => ReviewAttemptClaim | undefined;
  // The moment that one POST *answered*, before the verification read is dispatched. The shared per-item lock records it so
  // that only a read issued from this point on can open the item again: a read that was already in flight carries the
  // server's state from before the write and must not release a request that may have been recorded.
  onAttemptSettled?: (token: ReviewAttemptToken) => void;
  // This attempt is over (the receipt landed, or the form released it). Named by token, so a late completion of an older
  // attempt can never release the retry that replaced it.
  onAttemptEnd?: (token: ReviewAttemptToken) => void;
};

export function TaskItemForm({
  taskId,
  item,
  disabled = false,
  value,
  onValueChange,
  answerText,
  declineBlocked,
  submitBlocked = false,
  onNotice,
  onResponded,
  verify,
  onAttemptStart,
  onAttemptSettled,
  onAttemptEnd,
}: TaskItemFormProps) {
  const [ownNote, setOwnNote] = useState("");
  const offerKey = `${item.id}:${item.offerRevision ?? ""}`;
  const [selection, setSelection] = useState<{ key: string; choiceId: string }>({ key: offerKey, choiceId: "" });
  const selectedChoiceId = selection.key === offerKey ? selection.choiceId : "";
  const [busy, setBusy] = useState(false);
  // The guard a click reads is this ref, not `busy` state: two clicks can arrive in the same tick, before React has rendered
  // the disabled control, and the second one must not become a second POST of the same receipt.
  const busyRef = useRef(false);
  // A retry loop must not write to a form that is gone (the card closed, the owner left the Task).
  const mounted = useRef(true);
  // Whether the one POST itself is still in flight, as opposed to the verification that follows it. Only a request that has
  // not answered yet may keep the shared per-item lock past this form's life.
  const requesting = useRef(false);
  // This form is shut because nothing authoritative answered, waiting for the read that decides. The caller's own answer is
  // what reopens it: an authoritative read of an item that is still open takes the shared per-item flag off
  // (`inbox-panel.tsx`), and a form still waiting behind it must not stay shut on a read nobody is making any more.
  const waiting = useRef(false);
  // The three steps of the one send, kept in refs because a promise continuation must call the current one even when the
  // caller re-rendered mid-flight: acquiring the item's attempt, settling it, and ending it. All three name this send's own
  // token, so a late step of this form can never act on the retry that replaced it.
  const start = useRef(onAttemptStart);
  const settled = useRef(onAttemptSettled);
  const ended = useRef(onAttemptEnd);
  useEffect(() => {
    start.current = onAttemptStart;
    settled.current = onAttemptSettled;
    ended.current = onAttemptEnd;
  });
  useEffect(() => {
    if (!waiting.current || disabled || requesting.current) return;
    waiting.current = false;
    busyRef.current = false;
    setBusy(false);
    // `disabled` is the caller's answer, so this runs when that answer changes - not on every render.
  }, [disabled]);
  // Leaving this form does not release the lock it took. The verification cannot run against a form that is gone (`verified`
  // returns as soon as it sees that), so the item stays shut until an authoritative read decides - the owner was told to
  // refresh. The lock is *settled* by then (below), so that read opens it; releasing it here instead is how a review whose
  // 503 the ledger may already hold became a second POST of the same answer.
  useEffect(() => () => {
    mounted.current = false;
  }, []);
  const inputId = useId();
  const isQuestion = item.kind === "question";
  const choices = item.choices;
  const hasChoices = Array.isArray(choices) && choices.length > 0;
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

  // The one authoritative read after this response, waited for until it actually **lands**. `undefined` (no read to make) and
  // any answer other than `false` mean the tab now holds the item's state; `false` - a failed read, a read the pane refused
  // because it is not on screen, a read a newer one overtook, a payload nobody could parse - means it does not, and the lock
  // has to stay until one does. This is the difference between "the GET was dispatched" and "the form may open again".
  async function verified(token?: ReviewAttemptToken): Promise<boolean> {
    if (!verify) return true;
    for (let attempt = 0; attempt < VERIFY_ATTEMPTS; attempt++) {
      if (!mounted.current) return false;
      let applied: unknown = true;
      try { applied = await verify(token); } catch { applied = false; }
      if (applied !== false) return true;
      if (attempt === VERIFY_ATTEMPTS - 1) return false;
      await new Promise(resolve => setTimeout(resolve, Math.min(VERIFY_RETRY_CAP_MS, VERIFY_RETRY_MS * 2 ** attempt)));
    }
    return false;
  }

  const respond = async (decline: boolean) => {
    if (busyRef.current || disabled) return;
    // The item's one attempt is acquired **before** the request leaves. A caller that could not acquire it is looking at the
    // second click through a lock something else already holds (or a read opened one while that POST was still open): its
    // click is not a second write of the same review.
    const claim = start.current?.();
    if (claim && !claim.acquired) {
      onNotice("This item already has a response being checked. Refresh to see whether it was recorded before sending again.");
      return;
    }
    const token = claim?.token;
    busyRef.current = true;
    setBusy(true);
    onNotice(decline ? "Declining…" : "Sending…");
    let recorded: boolean | undefined;
    requesting.current = true;
    try {
      const body = decline
        ? hasChoices
          ? { decline: true, ...(item.offerRevision ? { offerRevision: item.offerRevision } : {}) }
          : { decline: true }
        : hasChoices
          ? {
              choiceId: selectedChoiceId,
              ...(item.offerRevision ? { offerRevision: item.offerRevision } : {}),
              ...(responseText ? { answer: responseText } : {}),
            }
          : { answer: responseText };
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
      recorded = true;
      onNotice(
        // The receipt is the record: the answer/review is stored, and the Task is queued to resume. Nothing here claims the
        // child has run, and nothing here claims delivery - that is the ledger's `deliveredAt`, shown in the detail.
        decline ? "Decline recorded. The Task is queued to continue." : "Answer recorded. The Task is queued to resume."
      );
      onResponded(decline);
    } catch (error) {
      recorded = false;
      onNotice(`${failure(error)} Refresh to check the Task before retrying.`);
      // This control is re-enabled only once the verification below has landed - a form that opened before that read
      // answered is exactly how a second submit races it.
    }
    // The request has answered; from here on what this form owns is only the verification, which a form that is gone
    // cannot run. The shared lock learns that the write has settled before the read below is dispatched: only a read issued
    // from here on can open the item, and this one is.
    requesting.current = false;
    if (token) settled.current?.(token);
    // The lock spans the verification, whichever way the POST went. The verification is the caller's read of this item, and
    // its **answer** is what decides: a read that did not land (see `verified`) is not a reason to hand the controls back,
    // because a form that opened before that read answered is exactly how a second submit races it.
    const applied = mounted.current ? await verified(token) : false;
    if (!mounted.current) {
      // The owner left this row while the request was in flight. The POST has now answered, so the shared lock is settled
      // and the next authoritative read of the item opens it - including a read the other surface makes. It is not released
      // here: nobody has asked the ledger whether that write was recorded, and a re-opened form would post the same review
      // a second time.
      return;
    }
    if (applied) {
      // A recorded response leaves the form shut for good: the caller re-renders the closed item, so there is no control left
      // to unlock. An unconfirmed one unlocks now - after the read that says whether the item is still open - and the shared
      // per-item flag is released at the same moment, so both surfaces open together or not at all. The release names this
      // attempt: a retry that began while this verification was in flight keeps its own lock.
      waiting.current = false;
      if (recorded === false) {
        busyRef.current = false;
        setBusy(false);
      }
      if (token) ended.current?.(token);
      return;
    }
    // Nothing authoritative has answered. Both surfaces stay shut - the shared per-item flag included - and the owner is told
    // what to do rather than being handed a button that would race the read it is waiting for. The shut form is *waiting*,
    // not wedged: the next read the caller lands that reports the item open reopens it.
    waiting.current = true;
    onNotice("This response could not be confirmed and the Task could not be re-read. Use “Refresh”, then check the item before retrying.");
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (inactive || busyRef.current) return;
    const text = responseText;
    if (hasChoices) {
      if (!selectedChoiceId) {
        onNotice("Select a choice before submitting.");
        return;
      }
    } else if (!text) {
      // Nothing to send is not a response. A question needs an answer, and a report needs a comment or a general note: an empty
      // review used to be sent as this route's `{decline:true}`, which is a decision the owner never made. Submit is disabled
      // with nothing to send, and Decline is the only decline.
      onNotice(isQuestion ? "Enter an answer before sending." : "Write what you want changed, or decline the report.");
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
    void respond(false);
  };

  return (
    <form className="flex flex-col gap-2" onSubmit={submit}>
      {hasChoices ? (
        <fieldset className="flex flex-col gap-1.5" data-choice-group="true" disabled={inactive}>
          <legend className="mb-1 text-xs font-medium text-muted-foreground">Choose an option</legend>
          {choices.map((choice) => (
            <label
              className="flex cursor-pointer items-center gap-2 rounded-md border px-2.5 py-2 text-sm has-[:checked]:border-primary has-[:checked]:bg-accent/40"
              data-choice-option={choice.id}
              key={choice.id}
            >
              <input
                checked={selectedChoiceId === choice.id}
                className="h-4 w-4 accent-primary"
                data-choice-input={choice.id}
                disabled={inactive}
                name={`choice-${inputId}`}
                onChange={() => setSelection({ key: offerKey, choiceId: choice.id })}
                type="radio"
                value={choice.id}
              />
              <span className="min-w-0 flex-1 break-words">{choice.label}</span>
              {choice.recommended ? (
                <span
                  className="shrink-0 rounded-full border border-border px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground"
                  data-choice-recommended="true"
                >
                  Recommended
                </span>
              ) : null}
            </label>
          ))}
        </fieldset>
      ) : null}
      <div className="flex flex-col gap-1">
        <label className="text-xs text-muted-foreground" htmlFor={inputId}>
          {hasChoices ? "Optional note" : isQuestion ? "Your answer" : "Review note"}
        </label>
        <Textarea
          className="max-h-40 min-h-16 resize-none overflow-y-auto"
          disabled={inactive}
          id={inputId}
          maxLength={TASK_INPUT_LIMIT}
          onChange={(event) => setNote(event.target.value)}
          required={isQuestion && !hasChoices}
          rows={2}
          value={note}
        />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {/* Nothing to send is not a response. A question keeps the control it always had - it refuses in words, so the
            owner is told why - while a report's Submit is disabled until there is a comment or a note, because an empty report
            review used to be posted as a decline nobody chose. */}
        <Button
          disabled={
            inactive ||
            overBy > 0 ||
            (hasChoices
              ? selectedChoiceId.length === 0 || submitBlocked
              : !isQuestion && (responseText.length === 0 || submitBlocked))
          }
          size="sm"
          type="submit"
        >
          {hasChoices ? "Submit decision" : isQuestion ? "Send answer" : "Submit review"}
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
