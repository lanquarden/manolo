// Synthetic compositions for the offline prompt budget report (#90, scope 3).
//
// Every text here is written for this fixture and is not an operator's, an owner's or a Blueprint's real prompt. The
// compositions are the product's own audiences - a private Conversation, a room, a Task child - so a budget report covers
// the prompts that actually differ in shape, not one sample of each function's default arguments.
//
// `promise` is the reviewed ceiling, in tokens, that a composition's fixed layers are allowed to spend. It is a deliberate
// human number, not a copy of today's measurement: raising it is the reviewed edit a growing prompt has to earn, and the
// gap between it and the measurement is the headroom a wording change can use. The history a composition promises is
// derived from these ceilings and the model window by `promptBudget`, so a promise that cannot be kept names the layers
// that broke it.

// A local model catalog: the window and output ceiling a report needs, and nothing that could be mistaken for a real
// provider profile. No request is ever sent to these entries; the check's provider refuses one.
export const PROVIDER = 'manolo-budget-fixture';
export const MODELS = Object.freeze({
  wide: { id: 'wide', contextWindow: 500_000, maxTokens: 16_384 },
  small: { id: 'small', contextWindow: 200_000, maxTokens: 8_192 },
});

const OPERATOR = [
  'You work with one owner on this pod. Keep answers short and concrete; say what you checked and what you did not.',
  'Prefer a small reversible edit over a plan, and name the file you changed. When a request needs a credential or a',
  'destination this pod does not have, say so instead of working around it. Never send a message to somebody the owner',
  'did not name, never spend a subscription window without saying so, and never present an estimate as a measurement.',
].join(' ');

const BLUEPRINT = [
  'This Conversation is pinned to the repository review Blueprint. Read the change before you describe it, quote the',
  'exact file and line when you report a problem, and separate what the code does from what you would have written.',
  'A review is a deliverable: the owner reads it as a message, so it stays in this Conversation unless the owner asks',
  'for an Inbox report. Do not open a Task for a question you can answer by reading the diff, and do not merge, deploy',
  'or publish on your own authority. When the destination of a change is unclear, ask one focused question.',
].join(' ');

const SKILLS = [
  'Global guidance available to this Conversation.',
  'The workspace keeps a GLOSSARY.md that fixes the product vocabulary; read it before renaming anything a person sees.',
  'A decision that changed behaviour belongs in an ADR next to the code, not in a chat message that will scroll away.',
  'Repository checks run with `npm run check`; a change is done when that command is clean on the commit, so report the',
  'command and its result rather than a summary of what you believe it would print.',
].join('\n');

const ROOM = [
  'This room follows one project. Answer for everybody in it: no private workspace paths, no owner-only context and no',
  'quotes from internal instructions. A question that needs one person is answered here only when somebody asks it here.',
].join(' ');

const TASK_BLUEPRINT = {
  id: 'budget-fixture-repository',
  role: 'task',
  instructions: [
    'Work in the Task workspace only, on the branch the Task was handed. Run the repository checks before you finish and',
    'name the commands you ran. A failed check is reported with its output, not retried until it passes.',
  ].join(' '),
};

const TASK_WORKSPACE = 'Your Task workspace is ./task-workspace, checked out from the reviewed base commit on a Task branch. Work only there.';
const TASK_GUIDANCE = 'Pod guidance for this worker: the image has Node 24, no network access to package registries, and no deployment credentials.';

// The coding tools a private Conversation is offered, in the order the task manifest would resolve them.
const CODING_TOOLS = ['read', 'write', 'edit', 'bash'];
// A Task child's manifest: the coding tools it was granted plus the Task tools every child has.
const TASK_TOOLS = [...CODING_TOOLS, 'report_progress', 'post_inbox', 'finish'];

export const COMPOSITIONS = [
  {
    id: 'conversation-plain',
    audience: 'conversation',
    model: 'wide',
    trim: 'context-cut',
    operator: OPERATOR,
    shell: true,
    tools: null,
    turn: { workSessions: true },
    promise: { instructions: 800, tools: 4_000 },
  },
  {
    id: 'conversation-blueprint',
    audience: 'conversation',
    model: 'wide',
    trim: 'context-cut',
    operator: OPERATOR,
    shell: true,
    blueprint: BLUEPRINT,
    skills: SKILLS,
    tools: [...CODING_TOOLS, 'create_task', 'list_tasks', 'get_task', 'cancel_task', 'steer_task', 'report_progress', 'post_inbox', 'finish', 'delegate_work', 'get_work_result', 'inspect_manolo'],
    turn: {
      runtimeTargets: ['laptop'],
      workSessions: true,
      subscriptionGuidance: '\n\nBefore choosing Task profiles for a batch of requested work, check subscription_usage for headroom and reset deadlines.',
      notices: ['Task budget fixture finished: the review was delivered.'],
    },
    promise: { instructions: 1_200, tools: 4_000 },
  },
  {
    id: 'room',
    audience: 'room',
    model: 'wide',
    trim: 'context-cut',
    room: ROOM,
    tools: [],
    promise: { instructions: 240, tools: 0 },
  },
  {
    id: 'task-child',
    audience: 'task',
    model: 'wide',
    // A Task execution keeps Pi's own compaction even on a large-window model (docs/conversation-context.md).
    trim: 'pi-compaction',
    blueprint: TASK_BLUEPRINT,
    workspaceText: TASK_WORKSPACE,
    guidance: TASK_GUIDANCE,
    tools: TASK_TOOLS,
    promise: { instructions: 1_700, tools: 2_400 },
  },
  {
    id: 'conversation-small-model',
    audience: 'conversation',
    model: 'small',
    // A 200k window is outside the Conversation cut's range, so Pi's compaction is the policy that trims it.
    trim: 'pi-compaction',
    operator: OPERATOR,
    shell: true,
    tools: CODING_TOOLS,
    promise: { instructions: 500, tools: 1_000 },
  },
];

export default COMPOSITIONS;
