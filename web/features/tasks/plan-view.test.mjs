import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTaskDetail, parseTaskPlan } from "./model.ts";

const TASK_A = "a".repeat(32);
const TASK_B = "b".repeat(32);
const TASK_C = "c".repeat(32);
const BASE_SHA = "0".repeat(40);
const COMMIT_SHA = "1".repeat(40);
const REV = "d".repeat(64);

test("parseTaskPlan validates plan structure, bound handoff, conditions, and gate reasons", () => {
  const parsed = parseTaskPlan({
    planId: "plan-1",
    stepKey: "integration",
    board: "private/plan",
    steps: [
      {
        key: "impl-1",
        taskId: TASK_A,
        status: "done",
        blueprint: "impl",
        needs: [],
        inputs: {},
        requires: {},
        gateState: "terminal",
      },
      {
        key: "review-1",
        taskId: TASK_B,
        status: "done",
        blueprint: "review",
        blueprintRevision: REV,
        reviewVerdict: "no_go",
        needs: ["impl-1"],
        inputs: { reviewOf: "impl-1.handoff" },
        boundHandoff: {
          sourceKey: "impl-1",
          sourceTaskId: TASK_A,
          repository: "lanquarden/manolo",
          base: BASE_SHA,
          commit: COMMIT_SHA,
        },
        requires: {},
        gateState: "terminal",
      },
      {
        key: "integration",
        taskId: TASK_C,
        status: "waiting",
        blueprint: "integrate",
        needs: ["review-1"],
        inputs: {},
        requires: { "review-1.verdict": ["go", "go_with_nits"] },
        observedVerdicts: { "review-1": "no_go" },
        gateState: "blocked_condition",
        gateReason: {
          code: "verdict_rejected",
          message: 'Blocked on outcome condition(s): review-1.verdict observed "no_go" (allowed: go, go_with_nits).',
          blockingKeys: ["review-1"],
        },
      },
    ],
  });
  assert.ok(parsed);
  assert.equal(parsed.planId, "plan-1");
  assert.equal(parsed.stepKey, "integration");
  assert.equal(parsed.steps[1].boundHandoff?.commit, COMMIT_SHA);
  assert.equal(parsed.steps[2].gateReason?.code, "verdict_rejected");
  assert.deepEqual(parsed.steps[2].observedVerdicts, { "review-1": "no_go" });

  // Legacy/standalone task detail omits plan cleanly rather than inventing an empty plan.
  const standalone = parseTaskDetail({
    task: { id: TASK_A, title: "Legacy", status: "done", scheduled: false, input: "Do work", items: [], progress: [] },
    transcript: [],
  });
  assert.equal(standalone.task.plan, undefined);
});
