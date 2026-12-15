import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { validateToolArguments } from '@earendil-works/pi-ai/utils/validation';
import { defineExtension, defineTool, LiveDoc, UserEntry } from '@earendil-works/pi-durable';
import { MAX_PLAN_ASSIGNMENT, MAX_PLAN_NEEDS, REVIEW_VERDICTS } from './plan-declaration.mjs';
import { placedUserInput } from './run-inputs.mjs';

export const PLAN_EXTENSION = 'manolo-task-plan-proposal';

// One immutable slot per scoped turn. A replay, even with a new tool call ID, cannot fork or replace it.
export const conversationOfferId = origin =>
  createHash('sha256').update(JSON.stringify(['manolo.conversation-plan.v1', origin])).digest('hex');

function parameters(grant) {
  const key = { type: 'string', pattern: '^[a-z][a-z0-9_-]{0,63}$' };
  const step = {
    type: 'object', additionalProperties: false, required: ['key', 'blueprint', 'assignment'],
    properties: {
      key,
      blueprint: { type: 'string', enum: grant.allowedBlueprints },
      assignment: { type: 'string', minLength: 1, maxLength: MAX_PLAN_ASSIGNMENT },
      needs: { type: 'array', maxItems: MAX_PLAN_NEEDS, items: key },
      inputs: {
        type: 'object', additionalProperties: false, required: ['reviewOf'],
        properties: { reviewOf: { type: 'string', description: 'Exact handoff of a prerequisite, e.g. implement.handoff' } },
      },
      requires: {
        type: 'object', description: 'Prerequisite verdicts, e.g. {"review.verdict":["go","go_with_nits"]}',
        additionalProperties: { type: 'array', minItems: 1, items: { type: 'string', enum: REVIEW_VERDICTS } },
      },
    },
  };
  return {
    type: 'object', additionalProperties: false, required: ['tasks'],
    properties: { tasks: { type: 'array', minItems: 1, maxItems: grant.maxTasks, items: step } },
  };
}

const answer = (value, isError = false) => ({ output: [{ type: 'text', text: JSON.stringify(value) }], isError });

// Unlike the owner review route, the tool must be running on the exact *placed* input now.
// Machine updates may share the run but never supply its authority.
async function proposalOrigin(tx, api, Turns) {
  const live = await tx.doc(LiveDoc, api.conversationId);
  if (!live.tools?.some(slot => slot.taskId === api.taskId)) return;
  const input = await placedUserInput(tx, api.conversationId, live.run?.inputs);
  if (!input) return;
  const turn = await tx.doc(Turns, input.requestId, null);
  if (turn.submissionId !== input.id || turn.conversationId !== api.conversationId) return;
  const entry = await tx.entry(UserEntry, input.entry);
  if (entry?.id !== input.entry || entry.conversationId !== api.conversationId || !UserEntry.is(entry)) return;
  return { origin: input.requestId, turn: {
    conversationId: turn.conversationId, submissionId: turn.submissionId, sessionId: turn.sessionId,
    isRoom: turn.isRoom, workSessions: turn.workSessions,
  } };
}

export function conversationPlanExtension({ grant, Turns, policyFor, ledger }) {
  const tool = defineTool({
    name: 'propose_plan', callers: ['model'], replay: 'safe',
    description: 'Propose one private workflow for owner review. Give each Task a unique key; needs lists keys that must succeed first. Use inspect_manolo for Blueprint details. This saves one immutable proposal per turn and starts no work. Tell the owner to use Review private plan in Chat. A chat reply is not approval; do not launch the proposed Tasks yourself.',
    parameters: parameters(grant),
    // Pi normally repairs model arguments (even false -> "false" or a scalar -> [scalar]).
    // A repaired declaration must not consume this turn's one immutable offer slot.
    prepareArguments(args) {
      try {
        const checked = validateToolArguments(tool, { name: tool.name, arguments: args });
        if (isDeepStrictEqual(checked, args)) return args;
      } catch {
        // The validator includes the entire untrusted declaration in its error.
      }
      throw new Error('Invalid plan. Supply only tasks with string keys, Blueprints and assignments; use arrays for dependencies and verdicts.');
    },
    async execute({ tasks }, api, ctx) {
      const placed = await api.commit(tx => proposalOrigin(tx, api, Turns), ctx);
      if (!placed) return answer({ error: 'No placed private turn.' }, true);
      const { origin, turn } = placed;
      const offerId = conversationOfferId(origin);
      const declaration = { board: grant.board, idempotencyKey: offerId, tasks };
      const request = { offerId, declaration };
      if (Buffer.byteLength(JSON.stringify(request)) > 256 * 1024) return answer({ error: 'Plan too large.' }, true);
      try {
        // This is an in-pod ledger operation, not a worker HTTP admission. Only the offer crosses
        // this boundary; no signing key, approval, decision or plan filing operation is available.
        const input = policyFor(turn).offerInput(origin, request);
        ledger.offerPlan(input);
        return answer({ status: 'saved', review: 'Review private plan in Chat. No Tasks started by this proposal.' });
      } catch (error) {
        if (error?.code === 'offer_revision_mismatch') {
          return answer({ error: 'This turn already has a different proposal. Use a new turn for changes.' }, true);
        }
        if (error?.refusal || error instanceof TypeError) {
          return answer({ error: 'Plan refused. Check the assignments, dependencies and allowed Blueprints.' }, true);
        }
        return answer({ error: 'Could not confirm the proposal. Check Chat before proposing again.' }, true);
      }
    },
  });
  return defineExtension({ name: PLAN_EXTENSION, tools: [tool] });
}
