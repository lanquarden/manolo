// The prompt budget of one composition: what an instruction set and a tool loadout leave a model for history.
//
// A composition is the instructions section and the tool declarations a request would carry, plus the model it is sent to.
// The window is fixed by the model's catalog entry, so the only thing a prompt can do is spend it: instructions and tool
// declarations are paid for on every single request, whether or not the owner writes anything, and what is left is the
// history the product can promise. This module reports that split per layer, and refuses a composition that spends more
// than the promise it was reviewed under.
//
// Everything here is an estimate and says so. Pi measures a request with `estimateMessageTokens` (roughly 3.5 characters
// per token; tool declarations are measured as their JSON), and this module uses the same functions on the same bytes -
// the instructions section exactly as Pi renders it (`<instructions>\n...\n</instructions>`) and the declarations exactly
// as `toToolDeclaration` persists them. No provider is asked, no tokenizer is invented, and no number is presented as
// measured usage: a report built offline cannot know what a provider will bill.
//
// The trim target is the policy that acts on the window, not a preference:
//
//   - `context-cut` is the Conversation policy (`src/conversation-context.mjs`): the request is measured at `high` and
//     oldest complete runs are evicted until it is at or below `low`, both fractions of the usable input. Instructions and
//     tool declarations are carried by the cut's own marker and can never be evicted, so a composition whose fixed layers
//     exceed `low` has spent the target a cut is supposed to reach before the conversation has said anything.
//   - `pi-compaction` is Pi's own policy, which is what a Task execution keeps even on a large-window model
//     (`docs/conversation-context.md`): a summary starts at the window minus `reserveTokens`, runs in the background once
//     it is `backgroundTokens` past that, and keeps `keepRecentTokens` of the tail.
//
// A missing model is reported as unmeasured, never guessed: without a catalog entry there is no window to spend.
import { DEFAULT_COMPACTION_POLICY } from '@earendil-works/pi-durable';
import { estimateTextTokens } from '@earendil-works/pi-ai/utils/estimate';
import { toToolDeclaration } from '@earendil-works/pi-ai/utils/transcript';
import { CONVERSATION_CONTEXT_DEFAULTS, conversationContextBudget } from './conversation-context.mjs';

/** The policy that trims a request: the Conversation cut, or Pi's summarizing compaction. */
export const PROMPT_TRIM = Object.freeze({
  contextCut: 'context-cut',
  piCompaction: 'pi-compaction',
});

/**
 * Why a composition was refused, one code per promise. `trim-unavailable` and `unknown-model` are the report refusing to
 * read a number it cannot derive; the rest name a measured composition that spends more than it promised.
 */
export const PROMPT_FAULT = Object.freeze({
  unknownModel: 'unknown-model',
  trimUnavailable: 'trim-unavailable',
  instructionsOver: 'instructions-over-promise',
  toolsOver: 'tools-over-promise',
  fixedOverUsable: 'fixed-over-usable',
  fixedOverTrim: 'fixed-over-trim-target',
});

// The reserved section key of a Conversation's instructions (`INSTRUCTIONS_KEY` in Pi Durable). A section is tagged unless
// it says otherwise, and Pi renders a tagged section as `<key>\n...\n</key>` (`renderSections`), which is what the model
// reads and therefore what the estimate must cover. A test compares this with the section a real request carried.
const INSTRUCTIONS_KEY = 'instructions';

export function taggedInstructions(text) {
  return `<${INSTRUCTIONS_KEY}>\n${text}\n</${INSTRUCTIONS_KEY}>`;
}

const bytesOf = text => Buffer.byteLength(text, 'utf8');
const tokensOf = text => estimateTextTokens(text);
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
// A promise of zero is a promise: a shared room is offered no tool at all, and its budget has to be able to say so.
const nonNegativeInteger = value => Number.isSafeInteger(value) && value >= 0;

/**
 * The largest contributors to an excess, as many as it takes to account for it. Attribution is by size: when instructions
 * grow past a promise, the report names the biggest layers that together explain the overspend instead of blaming the last
 * one edited. Nothing is called an offender when the promise holds.
 */
function contributors(entries, excess) {
  const ordered = entries.filter(entry => entry.tokens > 0).sort((left, right) => right.tokens - left.tokens);
  const named = [];
  let covered = 0;
  for (const entry of ordered) {
    if (covered >= excess) break;
    named.push(entry.name);
    covered += entry.tokens;
  }
  return named;
}

/**
 * The budget of one composition.
 *
 * `layers` is the composition's ordered instruction layers (`[{layer, text}]`, concatenated in order); `tools` is the
 * canonical declaration list Pi resolved for the offered tools; `promise` is the reviewed ceiling
 * (`{instructions, tools}` in tokens) the composition is gated against. Every field of the report is an estimate over those
 * exact bytes - `estimateTextTokens` per layer, `toToolDeclaration` + JSON per tool - and `violations` is why a check would
 * fail, with the layers that explain each one.
 */
export function promptBudget({
  layers = [], tools = [], model, config = CONVERSATION_CONTEXT_DEFAULTS,
  trim = PROMPT_TRIM.contextCut, promise = {},
}) {
  const instructionsText = layers.map(entry => entry.text).join('');
  const renderedInstructions = taggedInstructions(instructionsText);
  const declarations = tools.map(toToolDeclaration);
  const instructionsTokens = tokensOf(renderedInstructions);
  // Pi's own estimate is zero for an empty loadout (`estimateToolsTokens`): a request with no tools carries no tools field
  // at all, so measuring the empty JSON array would charge a token for nothing.
  const declarationsText = declarations.length === 0 ? '' : JSON.stringify(declarations);
  const toolsTokens = declarations.length === 0 ? 0 : tokensOf(declarationsText);
  const fixedTokens = instructionsTokens + toolsTokens;
  const instructionLayers = layers.map(({ layer, text }) => ({
    layer, tokens: tokensOf(text), bytes: bytesOf(text),
  }));
  const declarationList = declarations.map(declaration => {
    const text = JSON.stringify(declaration);
    return { name: declaration.name, tokens: tokensOf(text), bytes: bytesOf(text) };
  });
  const violations = [];
  const window = positiveInteger(model?.contextWindow) ? model.contextWindow : undefined;
  const outputCeiling = positiveInteger(model?.maxTokens) ? model.maxTokens : undefined;
  if (window === undefined) {
    violations.push({ code: PROMPT_FAULT.unknownModel, detail: 'the model catalog names no context window, so no budget can be derived' });
  }
  // The policy that trims this composition. A policy the model is not eligible for is reported instead of silently swapped:
  // a Conversation on a 200k model is trimmed by Pi, and reading it as a cut would report a target nothing enforces.
  let reserve;
  let usable;
  let reserveSource;
  let trimTarget;
  if (window !== undefined) {
    if (trim === PROMPT_TRIM.contextCut) {
      const budget = conversationContextBudget(model, config);
      if (!budget.eligible) {
        violations.push({
          code: PROMPT_FAULT.trimUnavailable,
          detail: `the Conversation cut does not own a ${window}-token window, so this composition has no cut target`,
        });
      }
      else {
        reserve = budget.reserve;
        usable = budget.usable;
        // The policy module owns the rule; the report only reads its answer back. A reserve equal to the model's own output
        // ceiling came from the catalog, anything else from the configured fallback.
        reserveSource = reserve === outputCeiling ? 'model-output-ceiling' : 'context-prune-reserve';
        trimTarget = { policy: PROMPT_TRIM.contextCut, high: budget.high, low: budget.low };
      }
    }
    else if (trim === PROMPT_TRIM.piCompaction) {
      reserve = DEFAULT_COMPACTION_POLICY.reserveTokens;
      if (reserve >= window) {
        violations.push({
          code: PROMPT_FAULT.trimUnavailable,
          detail: `Pi's compaction reserve (${reserve}) leaves no input in a ${window}-token window`,
        });
      }
      else {
        usable = window - reserve;
        reserveSource = 'pi-compaction-reserve';
        trimTarget = {
          policy: PROMPT_TRIM.piCompaction,
          at: usable,
          background: usable - DEFAULT_COMPACTION_POLICY.backgroundTokens,
          keepRecent: DEFAULT_COMPACTION_POLICY.keepRecentTokens,
        };
      }
    }
    else {
      throw new Error(`Unknown trim policy ${trim}.`);
    }
  }
  const promisedInstructions = nonNegativeInteger(promise.instructions) ? promise.instructions : undefined;
  const promisedTools = nonNegativeInteger(promise.tools) ? promise.tools : undefined;
  if (promisedInstructions !== undefined && instructionsTokens > promisedInstructions) {
    const excess = instructionsTokens - promisedInstructions;
    violations.push({
      code: PROMPT_FAULT.instructionsOver,
      kind: 'instructions',
      tokens: instructionsTokens,
      ceiling: promisedInstructions,
      excess,
      layers: contributors(instructionLayers.map(entry => ({ name: entry.layer, tokens: entry.tokens })), excess),
    });
  }
  if (promisedTools !== undefined && toolsTokens > promisedTools) {
    const excess = toolsTokens - promisedTools;
    violations.push({
      code: PROMPT_FAULT.toolsOver,
      kind: 'tools',
      tokens: toolsTokens,
      ceiling: promisedTools,
      excess,
      layers: contributors(declarationList.map(entry => ({ name: entry.name, tokens: entry.tokens })), excess),
    });
  }
  if (usable !== undefined && fixedTokens > usable) {
    violations.push({
      code: PROMPT_FAULT.fixedOverUsable,
      kind: 'fixed',
      tokens: fixedTokens,
      ceiling: usable,
      excess: fixedTokens - usable,
      layers: contributors([
        ...instructionLayers.map(entry => ({ name: entry.layer, tokens: entry.tokens })),
        ...declarationList.map(entry => ({ name: entry.name, tokens: entry.tokens })),
      ], fixedTokens - usable),
    });
  }
  // The fixed layers are carried on every request and cannot be evicted by either policy, so spending the trim target on
  // them is a composition that no trim can rescue.
  if (trimTarget !== undefined && trim === PROMPT_TRIM.contextCut && fixedTokens > trimTarget.low) {
    violations.push({
      code: PROMPT_FAULT.fixedOverTrim,
      kind: 'fixed',
      tokens: fixedTokens,
      ceiling: trimTarget.low,
      excess: fixedTokens - trimTarget.low,
      layers: contributors([
        ...instructionLayers.map(entry => ({ name: entry.layer, tokens: entry.tokens })),
        ...declarationList.map(entry => ({ name: entry.name, tokens: entry.tokens })),
      ], fixedTokens - trimTarget.low),
    });
  }
  return {
    ok: violations.length === 0,
    model: {
      provider: model?.provider,
      modelId: model?.modelId ?? model?.id,
      window,
      outputCeiling,
    },
    window,
    reserve: reserve === undefined ? undefined : { tokens: reserve, source: reserveSource },
    usable,
    instructions: {
      tokens: instructionsTokens,
      bytes: bytesOf(renderedInstructions),
      layers: instructionLayers,
    },
    tools: {
      tokens: toolsTokens,
      bytes: bytesOf(declarationsText),
      count: declarations.length,
      declarations: declarationList,
    },
    fixed: { tokens: fixedTokens, bytes: bytesOf(renderedInstructions) + bytesOf(declarationsText) },
    // What the composition leaves for the transcript, and the floor its reviewed ceilings would still allow. A promise that
    // cannot be met shows here first: `promised` is below `floor`, and the violations name the layers responsible.
    history: usable === undefined ? undefined : {
      promised: usable - fixedTokens,
      // The floor needs both ceilings: a history promise derived from half a promise would be a number nobody made.
      floor: promisedInstructions === undefined || promisedTools === undefined
        ? undefined
        : usable - (promisedInstructions + promisedTools),
      share: (usable - fixedTokens) / usable,
    },
    trimTarget,
    promise: { instructions: promisedInstructions, tools: promisedTools },
    violations,
  };
}
