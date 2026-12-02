"use client";

// Inbox: notes from other agents, questions this owner's Chat turn asked, and the questions/reports a Task opened.
//
// The three lists come from one read, `GET /api/inbox`, exactly as the legacy workspace reads them. Two of them are
// optional in that payload (`questions`, `taskItems` are absent when the agent has no work sessions), and the sections are
// hidden rather than shown empty when so: "nothing to answer" and "this relay does not have that feature" must not look
// the same.
//
// The response routes are the ledger's and the inbox store's, and their receipts are the record:
//   - a Chat question answers with `{ id, status, continuationTurnId? }`; a continuation is a Chat turn this panel does not
//     own, so it says where it is instead of pretending to show it.
//   - a Task item answers with `{ itemId, taskId, status, taskStatus }` through the same form the Tasks detail uses.
// An uncertain failure (transport, timeout, 5xx, 404/408/409) disables the question controls until the Inbox is re-read,
// because the answer may already have been recorded and its continuation admitted. A 400 is about the body and can be
// corrected without a re-read. Nothing here replays a POST on its own.

import { RefreshCwIcon } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { formatTime, TASK_ID, type TaskItem } from "@/features/tasks/model";
import { TaskItemForm } from "@/features/tasks/task-item-form";
import { isSignInExpired, SIGN_IN_EXPIRED, workspaceRequest } from "@/lib/workspace-api";
import { failure, requestStatus } from "@/features/tasks/failure";

const INBOX_PATH = "/api/inbox";
// The worker's input ceiling for a continuation, in UTF-16 units (`MAX_INBOX_ANSWER` in the worker).
const WORKER_INPUT_LIMIT = 4000;

type AgentNote = { from: string; text: string; createdAt?: string };

type QuestionStatus = "open" | "answered" | "declined";

type Question = {
  id: string;
  parentTurnId: string;
  prompt: string;
  status: QuestionStatus;
  continuationTurnId?: string;
};

type QuestionReceipt = {
  id: string;
  status: QuestionStatus;
  continuationTurnId?: string;
};

type TaskInboxItem = TaskItem & { taskId: string; taskTitle: string };

export type InboxPanelProps = {
  // The shell owns tabs and detail: when it can open a Task, a Task item's title becomes a button. Without it the title is
  // plain text and the row still answers the item in place, so the panel is never a dead end.
  onOpenTask?: (taskId: string) => void;
  onOpenChat?: () => void;
};

const QUESTION_STATE: Record<QuestionStatus, string> = {
  open: "Awaiting a response",
  answered: "Answered",
  declined: "Declined",
};

const SELECT_SAFE_ID = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value !== "." && value !== "..";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseNotes(raw: unknown): AgentNote[] {
  if (!Array.isArray(raw)) throw new Error("Unexpected inbox");
  return raw.flatMap((note): AgentNote[] =>
    isObject(note) && typeof note.from === "string" && typeof note.text === "string"
      ? [
          {
            from: note.from,
            text: note.text,
            createdAt: typeof note.createdAt === "string" ? note.createdAt : undefined,
          },
        ]
      : []
  );
}

function parseQuestions(raw: unknown): Question[] {
  if (!Array.isArray(raw)) throw new Error("Unexpected inbox");
  return raw.flatMap((row): Question[] => {
    if (!isObject(row)) return [];
    const status =
      row.status === "open" || row.status === "answered" || row.status === "declined"
        ? row.status
        : undefined;
    if (
      !SELECT_SAFE_ID(row.id) ||
      !SELECT_SAFE_ID(row.parentTurnId) ||
      typeof row.prompt !== "string" ||
      !status ||
      (row.continuationTurnId !== undefined && !SELECT_SAFE_ID(row.continuationTurnId))
    ) {
      return [];
    }
    return [
      {
        id: row.id,
        parentTurnId: row.parentTurnId,
        prompt: row.prompt,
        status,
        continuationTurnId: SELECT_SAFE_ID(row.continuationTurnId)
          ? row.continuationTurnId
          : undefined,
      },
    ];
  });
}

function parseTaskItems(raw: unknown): TaskInboxItem[] {
  if (!Array.isArray(raw)) throw new Error("Unexpected inbox");
  return raw.flatMap((row): TaskInboxItem[] => {
    if (!isObject(row)) return [];
    if (
      typeof row.id !== "string" ||
      !TASK_ID.test(row.id) ||
      typeof row.taskId !== "string" ||
      !TASK_ID.test(row.taskId) ||
      (row.kind !== "question" && row.kind !== "report") ||
      typeof row.prompt !== "string" ||
      row.prompt.length === 0
    ) {
      return [];
    }
    return [
      {
        id: row.id,
        taskId: row.taskId,
        kind: row.kind,
        prompt: row.prompt,
        taskTitle: typeof row.taskTitle === "string" ? row.taskTitle : "Task",
        status: "open",
      },
    ];
  });
}

function parseInbox(payload: unknown): InboxData {
  if (!isObject(payload)) throw new Error("Unexpected inbox");
  return {
    notes: parseNotes(payload.messages),
    questions: payload.questions === undefined ? undefined : parseQuestions(payload.questions),
    taskItems: payload.taskItems === undefined ? undefined : parseTaskItems(payload.taskItems),
  };
}

type InboxData = {
  notes: AgentNote[];
  questions?: Question[];
  taskItems?: TaskInboxItem[];
};

// The continuation framing the worker counts against its input ceiling, so the browser and the worker agree on the budget.
// A question whose prompt is very long gets a smaller answer box rather than a refusal after typing.
function answerBudget(question: Question): number {
  const context =
    `Previous assistant context (original web turn ${question.parentTurnId}; inbox question ${question.id}):\n` +
    `${JSON.stringify(question.prompt)}\n\nOwner input (answer):\n`;
  return WORKER_INPUT_LIMIT - context.length;
}

function QuestionForm({
  question,
  disabled,
  onNotice,
  onRespond,
}: {
  question: Question;
  disabled: boolean;
  onNotice: (message: string) => void;
  onRespond: (body: { answer: string } | { decline: true }) => void;
}) {
  const [answer, setAnswer] = useState("");
  const inputId = useId();
  const budget = answerBudget(question);
  // The surrounding JSON quotes need two units of the worker's count.
  const maxLength = Math.max(0, budget - 2);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (disabled) return;
    const text = answer.trim();
    if (!text) {
      onNotice("Enter an answer before sending.");
      return;
    }
    if (JSON.stringify(text).length > budget) {
      onNotice("This answer is too long for the continuation. Shorten it and try again.");
      return;
    }
    onRespond({ answer: text });
  };

  return (
    <form className="flex flex-col gap-2" onSubmit={submit}>
      <div className="flex flex-col gap-1">
        <label className="text-xs text-muted-foreground" htmlFor={inputId}>
          Your answer
        </label>
        <Textarea
          className="max-h-40 min-h-16 resize-none overflow-y-auto"
          disabled={disabled}
          id={inputId}
          maxLength={maxLength}
          onChange={(event) => setAnswer(event.target.value)}
          required
          rows={2}
          value={answer}
        />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button disabled={disabled} size="sm" type="submit">
          Send answer
        </Button>
        <Button
          disabled={disabled}
          onClick={() => {
            if (!disabled) onRespond({ decline: true });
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

export function InboxPanel({ onOpenTask, onOpenChat }: InboxPanelProps) {
  const [notes, setNotes] = useState<AgentNote[]>([]);
  const [questions, setQuestions] = useState<Question[] | undefined>(undefined);
  const [taskItems, setTaskItems] = useState<TaskInboxItem[] | undefined>(undefined);
  const [status, setStatus] = useState("");
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [verify, setVerify] = useState(false);
  const [itemNotices, setItemNotices] = useState<Record<string, string>>({});

  const sequence = useRef(0);
  // State is for rendering; the guard a handler reads is the ref, because two clicks can arrive before a re-render.
  const verifyRef = useRef(false);
  const questionsHeadingId = useId();
  const tasksHeadingId = useId();

  // Applies one read. `silent` keeps a quiet re-read from overwriting the sentence that explains why it happened.
  const applyInbox = useCallback((inbox: InboxData, silent: boolean) => {
    setNotes(inbox.notes);
    setQuestions(inbox.questions);
    setTaskItems(inbox.taskItems);
    // A re-read is the truth about every row: a notice for a row that is gone is stale, and a notice for a row that is
    // still here (an uncertain response the ledger still holds open) is exactly what the owner needs to see.
    setItemNotices((current) => {
      if (inbox.taskItems === undefined) return {};
      const visible = new Set(inbox.taskItems.map((item) => item.id));
      return Object.fromEntries(Object.entries(current).filter(([id]) => visible.has(id)));
    });
    if (verifyRef.current) {
      verifyRef.current = false;
      setVerify(false);
      setStatus("Inbox refreshed. Check the question’s current status before retrying.");
    } else if (!silent) {
      setStatus("");
    }
    setLoading(false);
  }, []);

  const applyInboxError = useCallback((error: unknown) => {
    // An ended sign-in is not something a refresh can fix, so it is named once instead of being wrapped in a retry hint.
    setStatus(isSignInExpired(error) ? SIGN_IN_EXPIRED : `${failure(error)} Use “Refresh inbox” to try again.`);
    setLoading(false);
  }, []);

  const load = useCallback(async ({ silent = false }: { silent?: boolean } = {}) => {
    const seq = ++sequence.current;
    setLoading(true);
    if (!silent) setStatus("Loading inbox…");
    try {
      const payload = await workspaceRequest<unknown>(INBOX_PATH);
      if (sequence.current !== seq) return;
      applyInbox(parseInbox(payload), silent);
    } catch (error) {
      if (sequence.current !== seq) return;
      applyInboxError(error);
    }
  }, [applyInbox, applyInboxError]);

  // The mount read, wired the same way the list effect in `TasksPanel` is: the effect starts the request, and state is
  // applied in its continuation, never synchronously in the effect body.
  useEffect(() => {
    const controller = new AbortController();
    const seq = ++sequence.current;
    workspaceRequest<unknown>(INBOX_PATH, { signal: controller.signal })
      .then((payload) => {
        if (sequence.current !== seq) return;
        applyInbox(parseInbox(payload), false);
      })
      .catch((error: unknown) => {
        if (sequence.current !== seq || controller.signal.aborted) return;
        applyInboxError(error);
      });
    return () => controller.abort();
  }, [applyInbox, applyInboxError]);

  const respondQuestion = useCallback(
    async (question: Question, body: { answer: string } | { decline: true }) => {
      if (loading || pending || verifyRef.current) return;
      const decline = "decline" in body;
      setPending(true);
      setStatus(decline ? "Declining question…" : "Sending answer…");
      try {
        const receipt = await workspaceRequest<QuestionReceipt>(
          `/api/inbox/questions/${encodeURIComponent(question.id)}/respond`,
          { method: "POST", body }
        );
        if (!receipt || receipt.id !== question.id || receipt.status !== (decline ? "declined" : "answered")) {
          throw new Error("Unexpected question receipt");
        }
        setQuestions((current) =>
          current?.map((row) =>
            row.id === question.id
              ? { ...row, status: receipt.status, continuationTurnId: receipt.continuationTurnId }
              : row
          )
        );
        setStatus(decline ? "Question declined." : "Answer sent.");
      } catch (error) {
        const code = requestStatus(error);
        // A lost response or a conflict may mean the question is already resolved; so may a timeout or a 5xx. Only a
        // refusal of this body (400) is safe to retry without re-reading. An ended sign-in is the same uncertainty: the
        // answer may have been recorded before the session went, so the controls stay shut until the Inbox is re-read.
        const expired = isSignInExpired(error);
        const uncertain =
          expired || code === undefined || code >= 500 || code === 404 || code === 408 || code === 409;
        verifyRef.current = uncertain;
        setVerify(uncertain);
        setStatus(
          expired
            ? SIGN_IN_EXPIRED
            : uncertain
              ? `${failure(error)} Use “Refresh inbox” to check the question before retrying.`
              : `${failure(error)} Review your response and try again.`
        );
      } finally {
        setPending(false);
      }
    },
    [loading, pending]
  );

  const controlsDisabled = loading || pending || verify;

  return (
    <section className="flex min-h-0 flex-1 flex-col gap-3">
      <header className="flex items-center justify-between gap-3">
        <h1 className="text-base font-semibold tracking-tight">Inbox</h1>
        <Button
          aria-label="Refresh inbox"
          disabled={loading || pending}
          onClick={() => {
            void load();
          }}
          size="sm"
          type="button"
          variant="outline"
        >
          <RefreshCwIcon />
          <span>Refresh</span>
        </Button>
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto">
        <p className="min-h-4 text-xs text-muted-foreground" role="status">
          {status}
        </p>
        {questions !== undefined ? (
          <section className="flex flex-col gap-2" aria-labelledby={questionsHeadingId}>
            <h2 className="text-sm font-semibold" id={questionsHeadingId}>
              Questions
            </h2>
            <p className="text-xs text-muted-foreground">
              Answers are sent as text. They don’t change permissions.
            </p>
            {questions.length === 0 ? (
              <p className="text-xs text-muted-foreground">No questions yet.</p>
            ) : (
              <ul className="flex flex-col gap-3">
                {questions.map((question) => (
                  <li className="flex flex-col gap-1" key={question.id}>
                    <p className="whitespace-pre-wrap break-words text-sm">{question.prompt}</p>
                    <p className="text-xs text-muted-foreground">{QUESTION_STATE[question.status]}</p>
                    {question.status === "open" ? (
                      <QuestionForm
                        disabled={controlsDisabled}
                        onNotice={setStatus}
                        onRespond={(body) => {
                          void respondQuestion(question, body);
                        }}
                        question={question}
                      />
                    ) : question.continuationTurnId && onOpenChat ? (
                      <Button type="button" size="sm" variant="outline" onClick={onOpenChat}>Refresh and view in Chat</Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </section>
        ) : null}
        {taskItems !== undefined ? (
          <section className="flex flex-col gap-2" aria-labelledby={tasksHeadingId}>
            <h2 className="text-sm font-semibold" id={tasksHeadingId}>
              Task items
            </h2>
            <p className="text-xs text-muted-foreground">
              A Task is paused until you answer a question or review a report.
            </p>
            {taskItems.length === 0 ? (
              <p className="text-xs text-muted-foreground">No Task items.</p>
            ) : (
              <ul className="flex flex-col gap-3">
                {taskItems.map((item) => (
                  <li className="flex flex-col gap-1" key={item.id}>
                    <p className="text-xs text-muted-foreground">
                      {onOpenTask ? (
                        <button
                          className="rounded-sm font-medium underline-offset-4 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50"
                          onClick={() => onOpenTask(item.taskId)}
                          type="button"
                        >
                          {item.taskTitle}
                        </button>
                      ) : (
                        <span className="font-medium">{item.taskTitle}</span>
                      )}
                      {` · ${item.kind === "question" ? "question" : "report"}`}
                    </p>
                    <p className="whitespace-pre-wrap break-words text-sm">{item.prompt}</p>
                    <TaskItemForm
                      disabled={loading}
                      item={item}
                      key={item.id}
                      onFailed={() => {
                        // The ledger may already hold this response: re-read so a resolved item is not offered again.
                        void load({ silent: true });
                      }}
                      onNotice={(message) => {
                        setItemNotices((current) => ({ ...current, [item.id]: message }));
                      }}
                      onResponded={(declined) => {
                        // The receipt is the ledger's record: the item is no longer open, so it leaves this list. The next
                        // read confirms it; nothing is claimed about the Task beyond the receipt's own wording.
                        setTaskItems((current) =>
                          current?.filter((row) => row.id !== item.id)
                        );
                        setStatus(
                          declined
                            ? "Declined. The Task is queued to continue."
                            : "Answer sent. The Task is queued to resume."
                        );
                      }}
                      taskId={item.taskId}
                    />
                    <p className="min-h-4 text-xs text-muted-foreground" role="status">
                      {itemNotices[item.id] ?? ""}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </section>
        ) : null}
        <section className="flex flex-col gap-2" aria-label="Agent notes">
          <p className="text-xs text-muted-foreground">
            Notes from other agents. Reading a note won’t start a conversation or run a tool.
          </p>
          {notes.length === 0 ? (
            <p className="text-xs text-muted-foreground">No messages yet.</p>
          ) : (
            <ul className="flex flex-col gap-3">
              {notes.map((note, index) => (
                <li className="flex flex-col gap-0.5" key={`${index}-${note.createdAt ?? ""}`}>
                  <p className="flex flex-wrap items-baseline gap-2">
                    <strong className="text-sm font-medium">{note.from}</strong>
                    {note.createdAt ? (
                      <time className="text-xs text-muted-foreground" dateTime={note.createdAt}>
                        {formatTime(note.createdAt)}
                      </time>
                    ) : null}
                  </p>
                  <div className="whitespace-pre-wrap break-words text-sm">{note.text}</div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </section>
  );
}
