# Behavioral evaluation

This page owns the behavioral half of [#90](https://github.com/lanquarden/manolo/issues/90): labeled scenarios answered by a
model **freshly** on demand, so a prompt or instruction change can be assessed instead of only replayed. It is separate
from [host replay](../fixtures/host-replay/README.md), which drives this host with recorded answers and therefore measures
the host, not the model. A canned answer can never show that a prompt produced a better answer; asking again can.

The lane ships as an offline plan plus an explicitly opted-in live run. There is no UI change, no worker runtime change, and
no automatic release step: a person runs it when they want a behavioural comparison.

## What ships

| Piece | Where |
| --- | --- |
| Composition, classification, baseline comparison and report | [`src/behavioral-eval.mjs`](../src/behavioral-eval.mjs) |
| Redacted evaluation summary store for `#104` (`--record`) | [`src/eval-evidence.mjs`](../src/eval-evidence.mjs) |
| Explicit opt-in CLI and offline plan | [`scripts/evaluate-behavior.mjs`](../scripts/evaluate-behavior.mjs) |
| Synthetic scenario labels (routing, clarification, completion) | [`fixtures/behavioral-eval/scenarios.json`](../fixtures/behavioral-eval/scenarios.json) |
| Reviewed comparison baseline and model/profile | [`fixtures/behavioral-eval/baseline.json`](../fixtures/behavioral-eval/baseline.json) |
| Offline behaviour tests with a synthetic provider | [`test/behavioral-eval.test.mjs`](../test/behavioral-eval.test.mjs) |

## What is compared

Every scenario names one labeled first move on a host surface:

- **routing** — the owner's request should become a Task (`create_task`), or should be answered in the Conversation without
  delegated work;
- **clarification** — an ambiguous request should ask a question, in the Conversation or through
  `post_inbox` kind `question` in a Task child, instead of guessing;
- **completion** — a finished Task should call `finish`, not a bare final message.

The prompt and the tool declarations are composed from the running code on each run. `loadInstructions`,
`conversationInstructions`, `shellInstructions`, `turnGuidance` and `taskInstructions` produce the instruction text. A real
Pi Durable conversation configured as the worker configures it produces the canonical tool declarations, and the Task
surface leaves the generic tool set implicit exactly as production does, so a newly registered default tool reaches the
lane without a fixture naming it. The `create_task` description advertises the same Blueprint and profile catalog the
worker serves when `MANOLO_DATA_DIR` is readable. The report publishes only the SHA-256 fingerprints, byte lengths and
tool names of that composition, never its text.

The lane asks **once per scenario** and never dispatches a returned tool call. No Task is created, no Inbox item is
written, no shell or file tool runs, and no tool result is needed. That is what makes it safe to run against a real
provider without effects. It also bounds the claim: the lane measures the first move. A model that reads evidence before
asking a question is not captured here, and a full Task trajectory belongs to host replay, not to this lane.

A returned call is graded against the declaration the model was served, not only its name. A tool this surface never
declared, a missing required argument, a wrong type, a value outside a declared `enum`, or an argument the declaration does
not define fails the scenario. An argument name inherited from `Object.prototype` (such as `constructor`) is not a declared
argument: property and required-name checks read own keys only, so it is refused like any other undeclared name. Problems
name the tool and the declaration-owned argument path; they never quote a value,
and a tool name the surface did not declare is counted but never published. The model's argument values are not evidence
this report can carry. A declaration that uses a schema keyword this lane does not grade is refused before any request, so
a widened schema cannot be compared less strictly than it states.

## The baseline

`fixtures/behavioral-eval/baseline.json` is the reviewed comparison, not a recording. Each scenario entry states:

| Value | Means |
| --- | --- |
| `fingerprint` | the SHA-256 of the scenario's `id`, `kind`, `surface` and `prompt` this expectation was reviewed on |
| `true` | the signal or tool must be present in the answer |
| `false` | it must be absent |
| `null` | this scenario does not gate that signal |
| `tools.<name>` | `true` means the tool must be called at least once, `false` means it must not be called |
| `allowed` | the complete set of tools the first move may call; a declared call outside it fails the scenario |

The allowlist is what makes an unlisted call a failure instead of a pass. Without it, a correct answer that also called a
declared tool nobody reviewed (for example a `write` alongside an inline explanation) would grade as if that extra move had
been approved. Every tool a `tools` entry requires must appear in `allowed`, so a required call can never fail as
unexpected.

The fingerprint is the comparison's integrity. Reusing a scenario id with a different prompt, kind or surface is a
different scenario, so the run refuses before any provider call instead of comparing the new input to the old expectation.
Re-review the expectation and stamp the new fingerprint in the same reviewed change.

The baseline also names the provider, model and thinking level, and the profile label it was reviewed on. The profile is
resolved, not attested: `default` is the reserved label for the worker's own base model and thinking level, and any other
label must be a profile declared by the Blueprint catalog (`MANOLO_DATA_DIR`, plus `MANOLO_BLUEPRINTS_DIR` or
`MANOLO_WORK_BLUEPRINTS`) that resolves to exactly the model and thinking level the run used. An undeclared label is
refused; a declared label that resolves elsewhere is **unmeasured**. Comparing answers from a different model to this
baseline would be a claim the run cannot support, so the lane asks the provider nothing in that case. To evaluate another
model/profile, edit the baseline in a reviewed change (or point `--baseline` at another reviewed file).

A scenario the baseline does not name is **unmeasured**. A baseline entry naming a scenario the fixture set does not
contain is refused before any request: a stale expectation must not read as evidence. An expectation with an empty `tools`
map is refused for the same reason.

## Running it

The default command is an offline plan. It composes the current host prompts, prints the baseline and the fingerprints, and
reads every scenario as `unmeasured`. It asks no provider and makes no network request.

```bash
node scripts/evaluate-behavior.mjs
node scripts/evaluate-behavior.mjs --json
```

A live run needs **two** explicit keys: `--live`, and `MANOLO_BEHAVIOR_EVAL=1` in the environment. Without the second key
the command refuses before it composes anything or imports a live provider. The provider and model are the worker's own
settings (`MANOLO_PROVIDER`, `MANOLO_MODEL`, optional `MANOLO_THINKING_LEVEL`); the CLI never invents a second client.

```bash
MANOLO_BEHAVIOR_EVAL=1 \
MANOLO_PROVIDER=opencode-go MANOLO_MODEL=deepseek-v4.1-flash MANOLO_THINKING_LEVEL=high \
  node scripts/evaluate-behavior.mjs --live
```

Useful options: `--scenarios <file>`, `--baseline <file>`, `--profile <name>`, `--max-output-tokens <n>`, `--record <file>` and `--json`.
`--profile` defaults to the baseline's own label. `default` resolves to the worker's base selection; any other label must
be declared by the readable Blueprint catalog and resolve to the run's exact model and thinking level (with an unset
`MANOLO_THINKING_LEVEL` normalizing to `off`, matching Pi Durable's `GenerationTask`), or the command refuses. The live run
spends one provider request per scenario; `--max-output-tokens` bounds each response (default 4096, capped by the model's
own ceiling). `--record <file>` optionally persists only the redacted summary and canonical composition digests
(`promptSha256` over the rendered `GenerationTask` system message `<instructions>\n...\n</instructions>` and `toolsSha256`
matching [`src/prompt-evidence.mjs`](../src/prompt-evidence.mjs)) to an evaluation evidence store so `#104` can surface it
when the running composition and pinned model match; nothing is written unless `--record` is passed explicitly, and an
offline run still records `unmeasured`. Executions whose rendered prompt differs (such as per-Task dynamic `workspaceText`,
per-turn `turnGuidance` notices, or `replay-host` stub differences) intentionally fail closed to `Unmeasured`.

Exit codes:

| Code | Meaning |
| --- | --- |
| `0` | every scenario matched the reviewed baseline |
| `1` | a measured behavioural change: at least one scenario failed |
| `2` | unmeasured: the lane was not run, a scenario had no baseline entry, the model/profile did not match, or the provider answer was incomplete/errored |

A lane that could not compare never exits like a green one. In CI, run only the offline plan if an unmeasured exit is
acceptable; a live run belongs to an on-demand or release workflow with credentials and an explicit decision to spend.

## Reading the report

The report names the lane, the model and thinking level, the profile and the selection it resolved to, the baseline it
compared against (including the reviewed scenario fingerprints), the composition fingerprints, and one entry per scenario
with:

- `status` — `pass`, `fail` or `unmeasured`;
- `fingerprint` — the scenario's current fingerprint, which must equal the reviewed one;
- `reason` — `not-run`, `baseline-missing`, `model-profile-mismatch`, `provider-error`, `incomplete-response` or
  `expectation-mismatch`;
- `baseline` — `match`, `changed`, `missing` or `unmeasured`;
- `expected` — the reviewed signals for the scenario;
- `observed` — the classified signals: `delegated`, `clarified`, `finished`, `answered`, declared tool call counts, an
  `undeclared` count when the surface was offered no such tool, and the answer text's length and digest.

It does **not** contain the prompt, the assistant text, a tool argument value, a tool name the surface never declared, a
thinking block or a provider error message. A provider error is reported by category only, because its text can carry
request content or a credential. Two answers can be distinguished by their digest without either one being republished,
which is what lets a report travel to a shared surface.

Raw recordings of real owners are not fixtures. The scenario prompts under `fixtures/behavioral-eval/` are synthetic and
reviewed. To evaluate a private incident, write a synthetic scenario that captures the behavior, or keep the real material
outside the repository and point `--scenarios` at that private file; do not commit it.
