// Which of a run's placed inputs is the user's own. A tool call's authority has always come from "the placed input of this
// exact run", but a run can now hold more than one: a Task update steered into a busy turn joins the same run, a steer this
// pod placed into a Task's live run joins it, and a queue that survived an abort is placed ahead of the next user input. So
// the question is no longer how many inputs a run has, it is which of them is the owner speaking.
//
// The answer is deliberately narrow. An input is ignored only when it is Pi's own record of a *placed* input in this
// conversation whose transcript entry is one of this pod's own machine kinds - a Task status update or a Task steer - and
// whose `eventId` is the canonical namespaced form of that same submission's request id. A malformed, unplaced, entry-less,
// differently-kinded, differently-scoped, or event/request-mismatched input is not recognized as internal: it stays a real
// input and must earn authority like any other - which usually means it earns none, because no owner's turn names it.
// Everything unknown or ambiguous fails closed: exactly one real input must remain, and a machine-only run has none.
import { TASK_UPDATE_KIND, taskUpdateRequestId } from './task-update.mjs';
import { TASK_STEER_KIND, isTaskSteerRequestId } from './task-steer.mjs';

// One placed input, read by identity: the record exists under the id it was asked for, it is an input of this conversation,
// and it is placed with the request id and entry the run names. Every caller's answer starts here, so no surface can widen
// what counts as a run's input by validating less than another.
async function placedInput(tx, conversationId, id) {
  const input = await tx.submission(id);
  if (input === undefined || input.id !== id || input.type !== 'input' || input.status !== 'placed' ||
      input.conversationId !== conversationId || typeof input.requestId !== 'string' || input.entry === undefined) {
    return undefined;
  }
  return input;
}

// True only for an internal machine input this pod placed: the submission's own entry, carrying one of this pod's
// application kinds, and an event id that is exactly the canonical request id of this submission. A steer is internal
// here for the same reason an update is: it is text this pod put in front of a model, not a turn anybody took, so it can
// never be a tool call's authority. Any error (a malformed event id, an event id from another event, a foreign entry)
// answers false, so the input is never ignored on a guess.
async function internalMachineInput(tx, conversationId, input) {
  const entry = await tx.entry(input.entry);
  if (entry?.conversationId !== conversationId) return false;
  if (entry.kind === TASK_UPDATE_KIND) {
    try { return taskUpdateRequestId(entry.data?.eventId) === input.requestId; } catch { return false; }
  }
  if (entry.kind === TASK_STEER_KIND) {
    return isTaskSteerRequestId(entry.data?.eventId) && entry.data.eventId === input.requestId;
  }
  return false;
}

// The single placed user submission this tool call may take its authority from, resolved by identity from the run's own
// inputs. Returns nothing when there is no input, when any input is not the placed input record it claims to be, when two
// real inputs compete, or when every input is an internal update - the last of which is a run no user asked for.
export async function placedUserInput(tx, conversationId, inputs) {
  if (!Array.isArray(inputs) || inputs.length === 0) return undefined;
  let user;
  for (const id of inputs) {
    const input = await placedInput(tx, conversationId, id);
    if (input === undefined) return undefined;
    if (await internalMachineInput(tx, conversationId, input)) continue;
    // Two inputs the owner wrote are two possible authorities, and a tool may not pick one.
    if (user !== undefined) return undefined;
    user = input;
  }
  return user;
}

// True only when a run's every placed input is positively verified as an internal machine input this pod placed (a Task
// status update or a Task steer). This is the machine-only run a durable steer can start with no user: it may compose a
// text answer, but nothing in it may borrow the tool configuration an earlier owner's run left on the conversation. A
// malformed, unplaced, entry-less, differently-kinded, differently-scoped, event/request-mismatched, or foreign input, an
// empty run, or a record read under the wrong id answers false, so this predicate never blocks a genuine owner, a Task
// execution, or a mixed owner-and-update run: it only adds a refusal where no real input exists. It grants nothing.
export async function machineUpdateOnlyRun(tx, conversationId, inputs) {
  if (!Array.isArray(inputs) || inputs.length === 0) return false;
  for (const id of inputs) {
    const input = await placedInput(tx, conversationId, id);
    if (input === undefined || !(await internalMachineInput(tx, conversationId, input))) return false;
  }
  return true;
}
